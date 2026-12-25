package extract

import (
	"bytes"
	"fmt"
	"math/rand/v2"
	"net/url"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/go-shiori/dom"
	"github.com/stretchr/testify/require"
	"golang.org/x/net/html"
)

// outline writes a tree with a bracket for every element, without the formatting ones when plain, and joins texts.
func outline(n *html.Node, plain bool) string {
	var b strings.Builder
	var walk func(n *html.Node)
	walk = func(n *html.Node) {
		shown := n.Type == html.ElementNode && !(plain && formatting[n.Data])
		if shown {
			b.WriteString("<" + n.Data)
			for _, a := range n.Attr {
				b.WriteString(" " + a.Key + "=" + a.Val)
			}
			b.WriteString(">")
		} else if n.Type == html.TextNode {
			b.WriteString(n.Data)
		} else if n.Type == html.CommentNode {
			b.WriteString("<!" + n.Data + ">")
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
		if shown {
			b.WriteString("</>")
		}
	}
	walk(n)
	return b.String()
}

func trees(t *testing.T, page string) (got, want *html.Node) {
	got, err := parsePage([]byte(page))
	require.NoError(t, err, page)
	want, err = dom.Parse(strings.NewReader(page))
	require.NoError(t, err, page)
	return got, want
}

// Whatever is left open or closed out of turn, a page has the text and the blocks a browser gives it.
func TestATreeHasTheTextAndBlocksOfABrowser(t *testing.T) {
	r := rand.New(rand.NewPCG(1, 2))
	tags := []string{"<b>", "</b>", "<i>", "</i>", `<a href="x">`, "</a>", "<p>", "</p>", "<div>", "</div>", "<ul>", "<li>", "</li>", "</ul>", "<table>", "<tr><td>", "</table>", "<br>"}
	for range 5000 {
		page := ""
		for i := range 2 + r.IntN(12) {
			page += tags[r.IntN(len(tags))] + fmt.Sprint(i)
		}
		got, want := trees(t, page)
		require.Equal(t, outline(want, true), outline(got, true), page)
	}
}

// A page that closes what it opens has the very same tree, whatever its texts, attributes and scripts hold.
func TestATidyPageHasTheSameTree(t *testing.T) {
	for _, page := range []string{
		`<!doctype html><html lang="en"><head><title>a <b>b</b></title><meta name="x" content="<a>c</a>"></head><body class="d"><p>e</p></body></html>`,
		`<p><b>a <i>b</i></b> <A HREF="x">c</A><font size=1>d</font></p><strong>e</strong>`,
		`<a href="x"><div><h2>a</h2><p>b</p></div></a><a href="y">c</a>`,
		`<script>if (a<b && c>"<a href='x'>" + "</B></a >") {}</script><p>a</p><style>a>b{}</style>`,
		`<!-- <b>a</b> <a href="x">b</a> --><p title="<i>c</i> <a> </a>">d</p><textarea><u>e</u></textarea>`,
		`<svg><a href="x"><title>a</title></a></svg><p>b</p>`,
		`<table><tr><td><b>a</b><td><a name="n">b</a></table>`,
		`<abbr>a</abbr><blockquote>b</blockquote><in>c</in><bdo dir="rtl">d</bdo> 1 <2 a< b </ b`,
	} {
		got, want := trees(t, page)
		require.Equal(t, outline(want, false), outline(got, false), page)
		require.Equal(t, page, restore(string(plainFormatting([]byte(page), false))))
		require.Equal(t, page, restore(string(plainFormatting([]byte(page), true))))
	}
}

func TestFormattingClosedOutOfTurn(t *testing.T) {
	for page, want := range map[string]string{
		`<a name="n"><h2>a</a>b</h2><p>c</p>`:                 `<h2><a name=n>a</>b</><p>c</>`,
		`<font size="1"><p>a</p><p>b</font>c</p>d`:            `<font size=1><p>a</></><p><font size=1>b</>c</>d`,
		`<a href="x">a<a href="y">b</a>c`:                     `<a href=x>a</><a href=y>b</>c`,
		`<a href="x"><p>a</p><a href="y">b</a>`:               `<a href=x><p>a</></><a href=y>b</>`,
		`<b>a<div><p>b</b>c</p>d</div>e`:                      `<b>a</><div><p><b>b</>c</>d</>e`,
		`<p>a</b>b</p></i>`:                                   `<p>ab</>`,
		`a<noscript><a href="x"><img src="y"></a></noscript>`: `a<noscript></kpf-a><kpf-a href="x"><img src="y"></kpf-a></>`,
	} {
		doc, err := parsePage([]byte(page))
		require.NoError(t, err)
		require.Equal(t, `<html><head></><body>`+want+`</></>`, outline(doc, false), page)
	}
}

// formats writes the words and the pictures of a tree, each after the formatting it is in when that changes: the names, and
// the address of a link.
func formats(n *html.Node) string {
	var b strings.Builder
	last := "none"
	show := func(in []string, what string) {
		if now := fmt.Sprint(in); strings.TrimSpace(what) != "" && now != last {
			b.WriteString(now)
			last = now
		}
		b.WriteString(what)
	}
	var walk func(n *html.Node, in []string)
	walk = func(n *html.Node, in []string) {
		if n.Type == html.ElementNode && formatting[n.Data] {
			name := n.Data
			for _, a := range n.Attr {
				name += " " + a.Val
			}
			if in = append(slices.Clone(in), name); slices.Contains(in[:len(in)-1], name) {
				in = in[:len(in)-1]
			}
			slices.Sort(in)
		} else if n.Data == "img" {
			show(in, "(picture)")
		} else if n.Type == html.TextNode {
			show(in, n.Data)
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c, in)
		}
	}
	walk(n, nil)
	return b.String()
}

// Words keep the link and the formatting a browser gives them when the end tags come out of turn.
func TestWordsKeepTheirFormatting(t *testing.T) {
	for _, page := range []string{
		`<a href="/x"><p><span>block link text</a></span></p>`,
		`<a href="/x"><p><span>block link text</a></span></p>after`,
		`<a href="/x"><div><h3>a <em>b</em></h3><p>c <cite><q>d</a> e</q> f</cite> g</p>h</div>i`,
		`<i><p><span>it</i> no</span></p>`,
		`<p><em>a <strong>b</em> c</strong> d</p>`,
		`<p><em>a <strong>b <a href="x">c</em> d</strong> e</a> f</p>`,
		`<p><span>a <a href="x">b</span> c</a> d</p>`,
		`<p><b>a <i>b</b> c <u>d</i> e</u> f</p>`,
		`<p><b>a <i>b</b> c<br>d <img src="x"> e</i> f</p>`,
		`<a href="/card"><div><h3>Title</h3><p>text <a href="/in">in</a> more</p></div></a><p>after</p>`,
		`<a href="/card"><div><h3>Title</h3><p>text <span>of it <a href="/in">in</a> more</span></p></div></a><p>after</p>`,
		`<ul><li><a href="1"><div><b>a</a></b></div><li><a href="2"><div>b</a></div></ul>`,
		`<a href="x"><table><tr><td>a</a>b</td></tr></table></a>c`,
		`<table><tr><td><b>a<td>b</b> c</table>`,
		`<p><a href="/x"><figure><img src="y"></figure></a></p>`,
		`<p><a href="/x"><figure><picture><source srcset="z"><img src="y"></picture><figcaption>a</figcaption></figure></a></p>`,
		`<p><a href="/x"><h3>A heading link</h3></a></p>`,
		`<p><a href="/x">One</p><p>two</a></p>`,
		`<p><a href="/x">One</p><p>two <span>three</a> four</span></p>`,
		`<p><a href="/x">One</p><p>two <a href="/y">three</a></p>`,
		`<p><i>a</p> <p>b, c.</i></p>d`,
		`<p><em>a <ul><li>b</li> <li><a href="/x">c</a> d</li></ul></em></p>e`,
		`<p><b>a</p><ul> <li>b <li>c<div>d</div></ul></b>e`,
		`<ul><li><b><i>a</li><li>b</b> c</i> d</li></ul>`,
		`<p><font size="1">a<font size="2">b</p><p>c</font>d</p><p>e</font>f</p>`,
		`<b>a<p><b>b</p>c</b>d</b>e`,
		`<p><b>a</p><table><tr><td>b</b> c</table>d</b> e`,
		`<p><b>a</p><script>b</script><style>c</style><textarea>d</textarea>e</b> f`,
	} {
		got, want := trees(t, page)
		require.Equal(t, formats(want), formats(got), page)
		require.LessOrEqual(t, len(dom.QuerySelectorAll(got, "a[href]")), len(dom.QuerySelectorAll(want, "a[href]")), "links of %s", page)
	}

	r := rand.New(rand.NewPCG(3, 4))
	names := []string{"b", "i", "strong", "a", "span", "q"}
	blocks := []string{"</p><p>", "</p> <p>", "<div>", "</div>", "<ul><li>", "</li> <li>", "</ul>", "<h3>", "</h3>", `<img src="y">`}
	for i := range 10000 {
		// How many blocks may still stand between a start and its end tag. A browser gives up on ending formatting that has
		// many in it, or that has more than three others in it.
		between := i / 5000 * 3
		page, open, n := "", []string{}, 0
		block := func(one int) {
			if between > 0 && r.IntN(one) == 0 {
				between--
				page += blocks[r.IntN(len(blocks))]
			}
		}
		start := func() {
			if name := names[r.IntN(len(names))]; !slices.Contains(open, name) && (i < 5000 || len(open) < 3) {
				open = append(open, name)
				page += "<" + name + ">"
			}
			n++
			page += fmt.Sprint(n, " ")
			block(2)
		}
		for range r.IntN(4) {
			start()
		}
		page += []string{"", "<p>", "<div><p>"}[r.IntN(3)]
		for range r.IntN(5) {
			start()
		}
		for len(open) > 0 {
			i := r.IntN(len(open))
			page += "</" + open[i] + ">"
			if open = slices.Delete(open, i, i+1); r.IntN(3) == 0 {
				start()
			} else {
				block(3)
			}
			n++
			page += fmt.Sprint(n, " ")
		}
		got, want := trees(t, page+"</p>")
		require.Equal(t, formats(want), formats(got), page)
	}
}

// The parser refuses a page of more than 512 elements inside each other. Formatting that ends out of turn does not count.
func TestManyBlocksInFormattingAreRead(t *testing.T) {
	for _, unit := range []string{`<font size="1"><p>a</font></p>`, `<b><i><p>a</b>b</i></p>`, `<a href="x"><div>a</a></div>`} {
		got, want := trees(t, strings.Repeat(unit, 1000))
		require.Equal(t, formats(want), formats(got), unit)
	}
}

// A page is read however much there is in it that a browser would copy formatting into, move, or write an address out for:
// each of these is one that took gigabytes, or many seconds, or was refused for its copies.
func TestAPageCostsNoMoreThanItsMarkup(t *testing.T) {
	open, attrs := "", ""
	for i := range 400 {
		open += fmt.Sprintf("<b a%d>", i)
		attrs += fmt.Sprintf(" a%d", i)
	}
	rep := strings.Repeat
	read := func(page, address string) (Result, error) {
		u, err := url.Parse("https://example.com/" + address)
		require.NoError(t, err)
		return readable([]byte(page), u.String(), u)
	}
	for name, page := range map[string]struct{ html, address string }{
		"formatting left open":        {"<p>" + open + rep("<p>"+para, 200) + rep("<p>x", 3000), "a"},
		"in a noscript":               {rep("<p>"+para+"</p>", 200) + "<noscript><p>" + open + rep("<p>x", 3000) + "</noscript>", "a"},
		"formatting over many blocks": {"<p>" + open + rep("<p>"+para, 200) + rep("<p>x", 3000) + rep("</b>", 400), "a"},
		"a long link over many":       {`<p><a href="` + rep("a", 1<<20) + `">` + rep("<p>"+para, 200) + rep("<p>x", 3000) + "</a>", "a"},
		"an address that is long":     {rep("<p>"+para+rep("<a href=x>y</a>", 15)+"</p>", 200), rep("a", 100_000) + "/"},
	} {
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		res, err := read(page.html, page.address)
		runtime.ReadMemStats(&after)
		require.NoError(t, err, name)
		require.Equal(t, 200, strings.Count(res.Text+" ", para), name)
		require.Less(t, (after.TotalAlloc-before.TotalAlloc)>>20, uint64(96), "%s: MB allocated", name)
	}
	res, err := read("<p><i>"+rep("<p>"+para+"<br><br>", 15_000)+"</i>", "a")
	require.NoError(t, err, "as many elements with the copies as a page may have")
	require.Greater(t, strings.Count(res.HTML, "<i>"), 14_000)
	_, err = read("<p><i>"+rep("<p>"+para, maxElems-10)+"</i>", "a")
	require.NoError(t, err, "it has nearly as many without them")

	for name, page := range map[string]string{
		"ends in many blocks":  rep(`<b a="1" b="2">`, 200) + rep("<div>x", 200) + rep("</b>", 200),
		"ends in many inlines": rep(`<b a="1" b="2">`, 200) + rep(`<span c="3">x`, 200) + "<p>" + rep("</b>x", 200),
		"ends after many":      rep("<b>"+rep(`<span>x`, 100)+rep("</span>x", 100)+"</b>", 50),
		"ends before many":     rep("<b>", 480) + "<div>" + rep("</b>", 480) + "</div>" + rep("<br>", 50_000),
		"opens in many blocks": rep("<p>"+rep("<b>", 400)+"</p>", 20) + rep("<p>x", 20_000) + rep("</b>", 8000),
	} {
		doc, err := dom.Parse(bytes.NewReader(plainFormatting([]byte(page), false)))
		require.NoError(t, err, name)
		ends, left := findEnds(doc)
		nodes := left.steps / 10
		for _, e := range ends {
			e.apply(&left)
		}
		require.Greater(t, left.steps, -4*nodes, "%s: one end can take that much", name)
		require.LessOrEqual(t, len(dom.QuerySelectorAll(doc, "*")), maxElems, name)
	}
	for name, page := range map[string]string{
		"comments":                       rep("<!>", maxMarkup+1),
		"end tags that make an element":  rep("</p>", maxMarkup+1),
		"elements in what may be a text": "<svg><title>" + rep("<q></q>", maxMarkup/2),
		"attributes":                     rep("<q"+attrs+"></q>", maxAttrs/400+1),
		"attributes of the body":         rep("<body"+attrs+">", 101),
	} {
		_, err := read(page, "a")
		require.ErrorContains(t, err, "too large", name)
	}
}

// A page that shows its pictures with a script has them in a <noscript> too, often in a link.
func TestAPictureInANoscriptIsShown(t *testing.T) {
	u, err := url.Parse("https://example.com/story")
	require.NoError(t, err)
	const placeholder = `<img class="lazy" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">`
	res, err := readable([]byte(article("<figure>"+placeholder+`<noscript><img src="/real.jpg?x=<b>"></noscript></figure>`+longBody())), u.String(), u)
	require.NoError(t, err)
	require.Equal(t, "https://example.com/real.jpg?x=<b>", res.ImageURL, "and an address is as the page has it")
	for _, in := range []string{
		`<noscript><img src="/real.jpg"></noscript>`,
		placeholder + `<noscript><img src="/real.jpg"></noscript>`,
		`<noscript><a href="/full"><img src="/real.jpg"></a></noscript>`,
		placeholder + `<noscript><a href="/full"><img src="/real.jpg"></a></noscript>`,
		placeholder + `<noscript><div><strong><img src="/real.jpg"></strong></div></noscript>`,
	} {
		res, err := readable([]byte(article("<figure>"+in+"</figure>"+longBody())), u.String(), u)
		require.NoError(t, err, in)
		require.Equal(t, "https://example.com/real.jpg", res.ImageURL, in)
		require.Contains(t, res.HTML, `src="https://example.com/real.jpg"`, in)
		require.NotContains(t, res.HTML, other, in)
		if strings.Contains(in, placeholder) && strings.Contains(in, "<a ") {
			require.Contains(t, res.HTML, `href="https://example.com/full"`, in)
		}
	}
}
