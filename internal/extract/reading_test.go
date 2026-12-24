package extract

import (
	"fmt"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func readPage(t *testing.T, page string) (Result, error) {
	t.Helper()
	u, err := url.Parse("https://example.com/story")
	require.NoError(t, err)
	return readable([]byte(page), u.String(), u)
}

// A page that readability would be at for minutes or longer is refused, whatever makes it so. Each of these is small, and
// not what the counts of tags and attributes are for.
func TestAPageThatTakesTooLongToReadIsRefused(t *testing.T) {
	rep := strings.Repeat
	words := rep("a ", 200_000)
	headings := func(n int) string { return rep("<h2>b</h2>", n) }
	attrs := func(blocks, each int, name, value string) string {
		var b strings.Builder
		for i := range blocks {
			b.WriteString("<" + name)
			for j := range each {
				fmt.Fprintf(&b, ` d%d-%d="%s"`, i, j, value)
			}
			b.WriteString(">")
		}
		return b.String()
	}
	for name, p := range map[string]struct{ head, body string }{
		"a long title and headings":          {"<title>" + words + "</title>", headings(1000)},
		"a long title in a meta tag":         {`<meta property="og:title" content="` + words + `">`, headings(1000)},
		"by another name":                    {`<meta name="Twitter : Title" content="` + words + `">`, headings(1000)},
		"a long heading that is the title":   {"<title>News</title>", "<h1>" + words + "</h1>" + headings(1000)},
		"a title and very many headings":     {"<title>" + rep("a ", 1000) + "</title>", headings(50_000)},
		"headings in each other":             {"", rep("<h2><div>", 240) + words},
		"text in many blocks":                {"", rep("<div>", 480) + rep(para, 20_000)},
		"attributes of blocks in each other": {"", attrs(400, 990, "div", "x") + para},
		"many attributes of nested figures":  {"", attrs(100, 900, "figure", "http://a/b.jpg") + rep("<i>x</i>", 25_000)},
		"of a few with much in them":         {"", attrs(5, 990, "figure", "http://a/b.jpg") + rep("<i>x</i>", 25_000)},
	} {
		start := time.Now()
		_, err := readPage(t, "<html><head>"+p.head+"</head><body>"+p.body+"<p>"+rep(para, 20)+"</p></body></html>")
		require.ErrorContains(t, err, "document too large", name)
		require.Less(t, time.Since(start), 10*time.Second, name)
	}
	// Long, and like an article.
	res, err := readPage(t, "<html><head><title>"+rep("word ", 100)+"</title></head><body>"+rep("<div>", 20)+
		rep("<section><h2>One of the parts of it</h2><p>"+rep(para, 4)+"</p></section>", 2000)+"</body></html>")
	require.NoError(t, err)
	require.Equal(t, 8000, strings.Count(res.Text, "quick brown fox"))
}

// JSON-LD can say who wrote a page, and then the name in its text stays. One that is long, or that the headings make long, is
// not read, and the page is.
func TestJSONLDIsReadUpToALength(t *testing.T) {
	rep := strings.Repeat
	read := func(title, more, body string) string {
		res, err := readPage(t, `<html><head><title>Story</title><script type="application/ld+json">{"@context":"https://schema.org","@type":"Article",`+
			`"headline":"`+title+`","author":{"name":"Jane Doe"},"x":[0`+more+`]}</script></head><body><article>`+body+
			`<p>Written by <span class="author">Jane Doe</span> for the paper.</p>`+longBody()+`</article></body></html>`)
		require.NoError(t, err)
		require.Contains(t, res.Text, "quick brown fox")
		return res.Text
	}
	const name = "Written by Jane Doe for the paper."
	require.Contains(t, read("Story", "", ""), name)
	require.Contains(t, read("Story", rep(`,{"":0}`, 30_000), ""), name)
	require.NotContains(t, read("Story", rep(`,{"":0}`, 40_000), ""), name)
	start := time.Now()
	require.NotContains(t, read(rep("a ", 100_000), "", rep("<h2>b</h2>", 5000)), name)
	require.Less(t, time.Since(start), 10*time.Second)
}

// A page that shows its pictures with a script has them in a <noscript> too, often in a link.
func TestAPictureInANoscriptIsShown(t *testing.T) {
	const placeholder = `<img class="lazy" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">`
	for _, in := range []string{
		`<noscript><img src="/real.jpg"></noscript>`,
		placeholder + `<noscript><img src="/real.jpg"></noscript>`,
		`<noscript><a href="/full"><img src="/real.jpg"></a></noscript>`,
		placeholder + `<noscript><a href="/full"><img src="/real.jpg"></a></noscript>`,
		placeholder + `<noscript><div><strong><img src="/real.jpg"></strong></div></noscript>`,
	} {
		res, err := readPage(t, article("<figure>"+in+"</figure>"+longBody()))
		require.NoError(t, err, in)
		require.Equal(t, "https://example.com/real.jpg", res.ImageURL, in)
		require.Contains(t, res.HTML, `src="https://example.com/real.jpg"`, in)
		if strings.Contains(in, placeholder) && strings.Contains(in, "<a ") {
			require.Contains(t, res.HTML, `href="https://example.com/full"`, in)
		}
	}
}
