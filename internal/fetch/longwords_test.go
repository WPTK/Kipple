package fetch

import (
	"strconv"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/feedurl"
)

// A list holds a page of articles, so what each is listed with is short whatever the feed gives it. Its keys and its text
// hash still go by all of what the feed gave.
func TestWhatAnArticleIsListedWithIsShort(t *testing.T) {
	skipLargeTest(t)
	t.Parallel()
	const long = 50_000 // three times that in UTF-8, nine in an address
	one := func(title, author, link, image string) (*Feed, Item) {
		f := parseText(t, `<?xml version="1.0" encoding="windows-1252"?>`+rssFeed(`xmlns:dc="http://purl.org/dc/elements/1.1/"`,
			`<link>http://a.example/`+link+`</link><description>`+title+`</description><item><title>`+title+`</title><dc:creator>`+author+
				`</dc:creator><link>http://a.example/`+link+`</link><description>&lt;img src="http://a.example/`+image+`"> &lt;img src="http://b.example/2.png"> words</description></item>`))
		require.Len(t, f.Items, 1)
		return f, f.Items[0]
	}
	w := rep("\x80", long)
	f, it := one(w, w, w, w)
	euros := rep("€", long)
	for _, s := range []string{it.Title, it.Author, f.Description} {
		require.LessOrEqual(t, len(s), MaxWords)
		require.Greater(t, len(s), MaxWords-3)
		require.True(t, utf8.ValidString(s))
		require.True(t, strings.HasPrefix(euros, strings.TrimSuffix(s, "…")))
		require.True(t, strings.HasSuffix(s, "€…"))
	}
	require.Empty(t, it.URL)
	require.Empty(t, f.SiteURL)
	require.True(t, strings.HasSuffix(it.ImageURL, "/2.png"), "the next picture leads")
	address := "http://a.example/" + rep("%E2%82%AC", long)
	require.Equal(t, H(address), it.LinkHash)
	require.Equal(t, "l:"+H("http://a.example/"+euros), it.UID)
	require.Equal(t, TextHash(euros, it.ContentText), it.TextHash)
	_, changed := one(w+"!", w, w, w)
	require.Equal(t, it.Title, changed.Title)
	require.NotEqual(t, it.TextHash, changed.TextHash)

	const host = len("http://a.example/")
	words, path := rep("x", MaxWords), rep("p", feedurl.MaxLen-host)
	f, it = one(words, words, path, path)
	require.Equal(t, []string{words, words, words}, []string{it.Title, it.Author, f.Description}, "the longest there may be")
	require.Equal(t, []int{feedurl.MaxLen, feedurl.MaxLen}, []int{len(it.URL), len(it.ImageURL)})
	require.Empty(t, f.SiteURL)
	f, _ = one(words, words, path[:feedurl.MaxGiven-host], path)
	require.Len(t, f.SiteURL, feedurl.MaxGiven, "the site link has a limit of its own")
	f, it = one(words+"x", words, path+"p", path+"p")
	require.Len(t, it.Title, MaxWords)
	require.Equal(t, []string{"", ""}, []string{it.URL, f.SiteURL})
	require.True(t, strings.HasSuffix(it.ImageURL, "/2.png"))

	j := parseText(t, `{"version":"https://jsonfeed.org/version/1.1","title":"t","items":[{"id":"1","title":"a","external_url":"https://b.example/`+rep("p", feedurl.MaxLen)+`"}]}`)
	require.Empty(t, j.Items[0].URL)
	require.True(t, j.Items[0].URLLeftOut)

	// SQLite takes a NUL for the end of a text.
	j = parseText(t, `{"version":"https://jsonfeed.org/version/1.1","title":"t","items":[{"id":"1","title":"a\u0000b","authors":[{"name":"c\u0000d"}]}]}`)
	require.Equal(t, []string{"ab", "cd"}, []string{j.Items[0].Title, j.Items[0].Author})
	require.False(t, j.Items[0].URLLeftOut, "it has none")
}

// A site address too long to keep is still what the links of an entry without an address are relative to.
func TestALongSiteAddressStillResolvesLinks(t *testing.T) {
	t.Parallel()
	site := "http://a.example/" + rep("p", feedurl.MaxLen) + "/"
	for i, f := range []*Feed{
		parseText(t, rssFeed("", `<link>`+site+`</link><item><guid isPermaLink="false">1</guid><description>&lt;a href="x">y&lt;/a></description></item>`)),
		parseText(t, `{"version":"https://jsonfeed.org/version/1.1","title":"t","home_page_url":"`+site+`","items":[{"id":"1","content_html":"<a href='x'>y</a>"}]}`),
	} {
		require.Empty(t, f.SiteURL)
		require.Contains(t, f.Items[0].ContentHTML, `x`, strconv.Itoa(i))
	}
}

// A file's name in an address can hold bytes that are no text ("%80"): the title made of it has a mark for them, and the
// article keeps the key it had in 2.0.1, which stored the bytes.
func TestATitleMadeOfAnAddressIsText(t *testing.T) {
	doc := `<rss version="2.0"><channel><title>t</title><item><enclosure url="https://ex.com/a/b%80c.mp3" type="audio/mpeg"/></item></channel></rss>`
	for mode, uid := range map[string]string{
		"":             "g:f5805e5797aaeaa4fafc510b8b28e3ab",
		DedupLink:      "h:788c5f063f754b98334d3e587803b31f",
		DedupLinkTitle: "h:788c5f063f754b98334d3e587803b31f",
	} {
		fd, err := ParseFeed([]byte(doc), ParseOptions{FeedURL: "https://ex.com/feed", DedupMode: mode})
		require.NoError(t, err)
		require.Len(t, fd.Items, 1)
		require.Equal(t, "b\uFFFDc.mp3", fd.Items[0].Title)
		require.Equal(t, uid, fd.Items[0].UID, "mode %q", mode)
	}
}

func TestCutWordsIsTextOfALimitedLength(t *testing.T) {
	long := strings.Repeat("a", MaxWords-3)
	for _, c := range []struct{ name, in, want string }{
		{"short", "a é", "a é"},
		{"no text", "a\x80\x81b", "a\uFFFDb"},
		{"as long as may be", long + "bcd", long + "bcd"},
		{"too long", long + "bcde", long + "…"},
		{"a letter across the cut", long[1:] + "€€", long[1:] + "…"},
		{"longer with the marks", strings.Repeat("a\x80", MaxWords/2), strings.Repeat("a\uFFFD", (MaxWords-3)/4) + "a…"},
		{"shorter with the marks", strings.Repeat("\x80", MaxWords+1), "\uFFFD…"},
	} {
		got := CutWords(c.in)
		require.Equal(t, c.want, got, c.name)
		require.LessOrEqual(t, len(got), MaxWords, c.name)
		require.Equal(t, got, CutWords(got), c.name)
	}
}
