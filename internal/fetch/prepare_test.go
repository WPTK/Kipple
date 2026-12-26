package fetch

import (
	"encoding/xml"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/mmcdole/gofeed"
	"github.com/stretchr/testify/require"
	xhtml "golang.org/x/net/html"

	"github.com/WPTK/kipple/internal/sanitize"
)

var rep = strings.Repeat

// atomFeed is an Atom document with attrs on its root element.
func atomFeed(attrs, in string) string {
	return `<feed xmlns="http://www.w3.org/2005/Atom" ` + attrs + `><title>t</title>` + in + `</feed>`
}

func rssFeed(attrs, in string) string {
	return `<rss version="2.0"><channel ` + attrs + `><title>t</title>` + in + `</channel></rss>`
}

// parseText is what a fetch makes of a document.
func parseText(t *testing.T, doc string) *Feed {
	t.Helper()
	f, err := ParseFeed([]byte(doc), ParseOptions{FeedURL: "https://example.com/feed", Content: sanitize.ContentIn})
	require.NoError(t, err)
	return f
}

// links are the addresses in a piece of HTML, in order.
func links(html string) []string {
	var out []string
	z := xhtml.NewTokenizer(strings.NewReader(html))
	for z.Next() != xhtml.ErrorToken {
		for _, a := range z.Token().Attr {
			if a.Key == "href" || a.Key == "src" || a.Key == "cite" || a.Key == "srcset" {
				out = append(out, a.Key+" "+a.Val)
			}
		}
	}
	return out
}

// numbered is form n times, each with its number.
func numbered(n int, form string) string {
	var b strings.Builder
	for i := range n {
		fmt.Fprintf(&b, form, i)
	}
	return b.String()
}

// What reading a document allocates is in proportion to its size, whatever is in it. Each of these is one of the forms
// in which a few hundred kilobytes were worth hundreds of megabytes to the parser or to Kipple.
func TestReadingADocumentCostsInProportionToIt(t *testing.T) {
	skipLargeTest(t)
	entry := func(in string) string { return `<entry><id>1</id><title>t</title>` + in + `</entry>` }
	long := rep("é", 600)
	open := "&lt;p>"
	for i := range 400 {
		open += fmt.Sprintf("&lt;b id=%d&gt;", i)
	}
	open += rep("&lt;p&gt;x", 3000)
	base := `xml:base="https://e.example/` + long + `"`
	attrs := numbered(80_000, " a%d")
	for _, c := range []struct{ name, doc string }{
		{"formatting left open", atomFeed(`xml:base="https://e.example/"`, entry(`<content type="html">`+open+`</content>`))},
		{"formatting left open, no base", atomFeed("", entry(`<content type="xhtml" mode="escaped">&lt;div>`+open+`&lt;/div></content>`))},
		{"links under a long base", atomFeed(base, entry(rep(`<link href="a"/>`, 20000)))},
		{"links in a text under a long base", atomFeed(base, entry(`<content type="html">`+rep("&lt;a href=b&gt;", 20000)+`</content>`))},
		{"links in XHTML under a long base", atomFeed(base, entry(`<content type="xhtml"><div>`+rep(`<a href="b"/>`, 20000)+`</div></content>`))},
		{"extension attributes under a long base", atomFeed(base, entry(rep(`<x:a xmlns:x="x" href="b"/>`, 5000)))},
		{"nested bases", atomFeed(base, rep(rep(`<x xml:base="b/">`, 400)+rep(`</x>`, 400), 100))},
		{"bases in a text of no entry", atomFeed(base, `<content>`+rep(rep(`<x xml:base="b/">`, 400)+rep(`</x>`, 400), 100)+`</content>`)},
		{"bases in an enclosure", rssFeed(base, `<item><enclosure>`+rep(rep(`<x xml:base="b/">`, 400)+rep(`</x>`, 400), 100)+`</enclosure></item>`)},
		{"authors of an Atom feed", atomFeed("", rep("<author/>", 2000)+rep("<entry/>", 1900))},
		{"authors of a JSON Feed", `{"version":"https://jsonfeed.org/version/1.1","authors":[{}` + rep(",{}", 2000) + `],"items":[{}` + rep(",{}", 1900) + `]}`},
		{"srcset under a long address", rssFeed("", `<link>https://e.example/`+long+`</link><item><description>&lt;img srcset="`+rep("a 1x,", 20000)+`"&gt;</description></item>`)},
		{"article links under a long address", rssFeed("", `<link>https://e.example/`+long+`</link><item><description>`+rep("&lt;a href=b&gt;", 20000)+`</description></item>`)},
		{"elements of an extension", `<rss xmlns:x="x"><channel><item><title>t</title>` + rep("<x:a/>", 100000) + `</item></channel></rss>`},
		{"a namespace of its own", `<rss xmlns="https://e.example/ns"><channel><title>t</title>` + rep("<item><title>t</title></item>", 5000) + `</channel></rss>`},
		{"attributes of a tag in an article", rssFeed("", `<item><description>&lt;a`+attrs+`&gt;</description></item>`)},
		{"attributes of a tag in Atom HTML", atomFeed("", entry(`<content type="html">&lt;div`+attrs+`&gt;&lt;/div></content>`))},
		{"a type", atomFeed("", entry(`<content type="a/b`+numbered(150_000, ";a%d*0=b")+`">c</content>`))},
		{"keywords", `<rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><item><title>t</title><itunes:keywords>` + rep(",", 4<<20) + `</itunes:keywords></item></channel></rss>`},
	} {
		before := allocated()
		f := parseText(t, c.doc)
		require.Less(t, (allocated()-before)>>20, uint64(100), "%s: MB allocated", c.name)
		require.NotEmpty(t, f.Format, c.name)
	}
}

// Of a long type only the parameters are left unread: the text is what the media type says, however long the type is.
func TestALongTypeIsStillItsMediaType(t *testing.T) {
	read := func(in string) Item {
		return parseText(t, atomFeed(`xml:base="https://e.example/base/dir/"`, `<entry><id>1</id><link href="/p/1"/>`+in+`</entry>`)).Items[0]
	}
	for _, n := range []int{maxType - 100, maxType + 1, 3000} {
		param := func(media string) string {
			p := media + `; profile="http://a/`
			return `type='` + p + rep("c", n-len(p)-1) + `"'`
		}
		for _, name := range []string{"content", "summary"} {
			at := fmt.Sprint(name, " ", n)
			it := read(`<` + name + ` ` + param("text/html") + `>&lt;a href="a.html"&gt;x&lt;/a&gt; &lt;img src="i.png"&gt;</` + name + `>`)
			require.Equal(t, []string{"href https://e.example/base/dir/a.html", "src https://e.example/base/dir/i.png"}, links(it.ContentHTML), at)
			require.Equal(t, "x", it.ContentText, at)

			it = read(`<` + name + ` ` + param("application/xhtml+xml") + `><div xmlns="http://www.w3.org/1999/xhtml">1 &lt; 2 &lt;b&gt; x <a href="a">y</a></div></` + name + `>`)
			require.Equal(t, "1 < 2 <b> x y", it.ContentText, at)
			require.Equal(t, []string{"href https://e.example/base/dir/a"}, links(it.ContentHTML), at)

			it = read(`<` + name + ` ` + param("text/plain") + `>1 &lt; 2 x</` + name + `>`)
			require.Equal(t, "1 < 2 x", it.ContentText, at)
			require.Equal(t, read(`<`+name+` type="text/plain">1 &lt; 2 x</`+name+`>`).ContentHTML, it.ContentHTML, at)
		}
	}
}

// A tag inside a text that is not escaped is part of the text, its xml:base too: an id is the same as ever with one, and
// an address is relative to the base of the element.
func TestATagInATextStaysAsWritten(t *testing.T) {
	const base, in = `xml:base="https://e.example/"`, `u<b xml:base="/x/">v</b>`
	atom := func(in string) Item {
		return parseText(t, atomFeed(base, `<entry><id>1</id><title>t</title>`+in+`</entry>`)).Items[0]
	}
	rss := func(in string) Item {
		return parseText(t, rssFeed(base, `<item><title>t</title>`+in+`</item>`)).Items[0]
	}
	require.Equal(t, in, parseText(t, atomFeed(base, `<entry><id>`+in+`</id></entry>`)).Items[0].GUID)
	require.Equal(t, in, rss(`<guid>`+in+`</guid>`).GUID)
	require.Equal(t, in, rss(`<link>`+in+`</link>`).RawLink)
	require.Equal(t, `<b><a href="https://e.example/q" rel="nofollow">w</a></b>`,
		atom(`<content type="html"><b xml:base="/x/"><a href="q">w</a></b></content>`).ContentHTML)
	require.Equal(t, in, atom(`<author><name type="html">`+in+`</name></author>`).Author)
}

// What is left out of a document is not looked for in every entry.
func TestManyListsLeftOutTakeLittleTime(t *testing.T) {
	doc := `{"version":"https://jsonfeed.org/version/1.1","b":[0` + rep(",0", maxBuilt) + `],` + rep(`"a":[0],`, 100_000) + `"items":[{}` + rep(",{}", 45_000) + `]}`
	start := time.Now()
	parseText(t, doc)
	require.Less(t, time.Since(start), 10*time.Second)
}

// Nor does one tag with a great many attributes cost more in a title, or on a page Kipple looks for feeds on.
func TestATagOfManyAttributesCostsLittle(t *testing.T) {
	tag := "<a" + numbered(80_000, " a%d") + ">b"
	for name, read := range map[string]func(){
		"title": func() { require.True(t, strings.HasSuffix(itemTitle(tag), "b")) },
		"page": func() {
			page := []byte(tag + `<link rel="alternate" type="application/rss+xml" href="/feed">`)
			require.Len(t, FeedLinks(page, "https://e.example/"), 1)
		},
	} {
		before := allocated()
		read()
		require.Less(t, (allocated()-before)>>20, uint64(8), "%s: MB allocated", name)
	}
}

// The parser is never told what makes it build a page of an article or resolve an address: it gets no xml:base, and no
// text whose type is HTML.
func TestTheParserIsGivenNothingToResolve(t *testing.T) {
	doc := atomFeed(`xml:base="https://e.example/"`, `<title type="html">a</title><entry xml:base="b/"><id>i</id><link href="l"/>`+
		`<content type="text/html" xml:base="c/">&lt;a href="d">e&lt;/a></content>`+
		`<summary type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml" xml:base="f/"><a href="g">h</a></div></summary></entry>`)
	body, d, err := feedBody([]byte(doc))
	require.NoError(t, err)
	room := 1 << 20
	out, held, err := d.prepare(body, &room)
	require.NoError(t, err)
	require.NotContains(t, string(out), "xml:base")
	require.NotContains(t, string(out), "type=")
	require.Contains(t, string(out), `<link href="https://e.example/b/l"/>`)
	require.Len(t, held, 4) // the title, the id, the content and the summary
	require.Equal(t, `<a href="https://e.example/b/f/g">h</a>`, held[3].text)
}

// asBefore are articles as people publish them, tidy and not. An entry with neither an id nor a link is keyed by its
// text, so the text must be what the parser made of it when it built a page of it (releases up to 2.0.0).
var asBefore = map[string]string{
	"paragraphs":              `<p>a</p><p>b <b>c</b></p><p>d<br>e</p>`,
	"links":                   `<p><a href="x">a</a> <a href="/y?a=1&amp;b=2">b</a> <a href="https://abs.example/">c</a> <a href="#n">d</a> <img src="i.png" alt="i"> <blockquote cite="q">e</blockquote></p>`,
	"entities":                `<p>caf&eacute; &amp; &lt;b&gt; &#8217;x&nbsp;y &copy; "z" 'w'</p>`,
	"formatting left open":    `<p><b>a<p>b<p><i>c<p>d <a href="x">e</a>`,
	"font tags left open":     rep(`<p><font size="2" face="Verdana">a <a href="x">b</a></p>`, 40),
	"cells left open":         `<table>` + rep(`<tr><td><font size=1>a</td><td>b <a href="x">c</a></td></tr>`, 30) + `</table>`,
	"list left open":          `<b><ul>` + rep(`<li>a <a href="x">b</a>`, 30) + `</ul></b>`,
	"icons":                   rep(`<i class="fa"/> a `, 30),
	"an end tag of nothing":   `x</div>y z</span>w <p>a</p></p>b`,
	"a list in a paragraph":   `<p>x<dl><dt>y<dd>z</dl>w`,
	"a heading in a heading":  `<h1>a<h2>b</h2>c</h1>`,
	"a wrapping div":          `<div><p>a</p><p>b</p></div>`,
	"two divs":                `<div>a</div><div>b</div>`,
	"noscript":                `a<noscript><p>b</p></noscript>c<noscript><img src="i.png"></noscript>`,
	"a script":                `a<script>if (a<b) x("</p>");</script>b<style>p>a{}</style>c`,
	"a comment":               `a<!-- b -->c<!-- <p>d</p> --> e`,
	"svg with a style":        `<p>a</p><svg><style>.a{content:"b"}</style><path d="M0"/><text>c</text></svg><a href="x">d</a>`,
	"svg with character data": `<svg><text><![CDATA[a -> b]]></text></svg> <a href="x">c</a>`,
	"svg with a title":        `<svg><title>Fig 1</title><g><rect/></g></svg><img src="i.png">`,
	"code":                    "<pre><code>if a &lt; b {\n\treturn &amp;c\n}</code></pre>",
	"a full page":             `<html><head><title>t</title></head><body><p>a</p></body></html>`,
	"a figure":                `<figure><img src="i.png" srcset="i.png 1x, j.png 2x"><figcaption>a</figcaption></figure>b`,
	"a note in a table":       `<table><tr><td>a</td></tr>Note under the table<tr><td>c</td></tr></table>end`,
	"a picture in a table":    `<table><tr><td><img src="i28.png">a</td></tr><img src="i76.png">note under<tr><td>b</td></tr></table>`,
	"upper case":              `<P>a<BR>b <A HREF="x">c</A></P>`,
	"plain text":              `just words, a < b & c`,
}

// TestTextsReadAsTheParserReadThem compares an entry as Kipple reads it with what the parser, given the same document as
// it is, makes of it: the same key, text and addresses. It guards the keys of stored articles, and is the test to look at
// when the parser is updated.
func TestTextsReadAsTheParserReadThem(t *testing.T) {
	forms := map[string]func(string) string{
		"escaped": func(s string) string { return `<content type="html">` + xhtml.EscapeString(s) + `</content>` },
		"cdata": func(s string) string {
			return `<content type="html"><![CDATA[` + strings.ReplaceAll(s, "]]>", "]]]]><![CDATA[>") + `]]></content>`
		},
		"summary, as XHTML": func(s string) string {
			return `<summary type="xhtml" mode="escaped">` + xhtml.EscapeString("<div>"+s+"</div>") + `</summary>`
		},
		"XHTML, no div": func(s string) string {
			return `<summary type="application/xhtml+xml" mode="escaped">` + xhtml.EscapeString(s) + `</summary>`
		},
	}
	for name, html := range asBefore {
		for form, write := range forms {
			for _, base := range []string{`xml:base="https://base.example/a/"`, ""} {
				doc := atomFeed(base, `<entry><title type="html">A &amp;lt;b> of `+name+`</title>`+write(html)+`</entry>`)
				gf, err := gofeed.NewParser().ParseString(doc)
				require.NoError(t, err)
				raw := gf.Items[0].Content + gf.Items[0].Description
				wantHTML, wantText := sanitize.Content(raw, "https://example.com/feed")
				got := parseText(t, doc).Items[0]
				where := fmt.Sprint(name, ", ", form, ", ", base)
				require.Equal(t, wantText, got.ContentText, where)
				require.Equal(t, "h:"+H(itemTitle(gf.Items[0].Title)+sep+wantText), got.UID, where)
				if name != "formatting left open" { // the page tree writes a link again for each paragraph
					require.Equal(t, links(wantHTML), links(got.ContentHTML), where)
				}
				require.Equal(t, sanitize.LeadImage(wantHTML), got.ImageURL, where)
			}
		}
	}
}

func TestXHTMLWrittenAsElementsReadsAsTheParserReadIt(t *testing.T) {
	for name, in := range map[string]string{
		"a div":          `<div xmlns="http://www.w3.org/1999/xhtml"><p>a <a href="x">b</a></p><img src="i.png"/><br/>c</div>`,
		"a prefix":       `<h:div xmlns:h="http://www.w3.org/1999/xhtml"><h:p>a <h:a href="x">b</h:a></h:p></h:div>`,
		"two divs":       `<div>a</div><div>b</div>`,
		"words beside":   `a <div>b</div>`,
		"no div":         `<p>a</p>`,
		"empty elements": `<div>a<td></td>b<script></script>c<b/>d</div>`,
		"entities":       `<div>&lt;p&gt; &amp;amp; &#169; &nbsp;"q" 'r'</div>`,
		"a base inside":  `<div xml:base="c/"><a href="x" title="&quot;&lt;">b</a><p xml:base="/d/"><img src="i.png"/></p></div>`,
	} {
		doc := atomFeed(`xml:base="https://base.example/a/"`, `<entry><content type="xhtml">`+in+`</content></entry>`)
		gf, err := gofeed.NewParser().ParseString(doc)
		require.NoError(t, err)
		wantHTML, wantText := sanitize.Content(gf.Items[0].Content, "https://example.com/feed")
		got := parseText(t, doc).Items[0]
		require.Equal(t, wantText, got.ContentText, name)
		require.Equal(t, links(wantHTML), links(got.ContentHTML), name)
	}
}

// An article keeps its links and pictures however much of its formatting is left open: nothing is guessed about what it
// would cost.
func TestALongUntidyArticleKeepsItsLinks(t *testing.T) {
	html := rep(`<p><font size="2" face="Verdana"><b>a <a href="x">b</a> <img src="i.png"></p>`, 3000)
	f := parseText(t, atomFeed(`xml:base="https://base.example/a/"`, `<entry><id>1</id><content type="html"><![CDATA[`+html+`]]></content></entry>`))
	require.Equal(t, 3000, strings.Count(f.Items[0].ContentHTML, `href="https://base.example/a/x"`))
	require.Equal(t, 3000, strings.Count(f.Items[0].ContentHTML, `src="https://base.example/a/i.png"`))
	require.Equal(t, "https://base.example/a/i.png", f.Items[0].ImageURL)
}

// A base longer than any address Kipple keeps resolves nothing, and nothing is resolved against another in its place.
func TestABaseTooLongDropsTheLinks(t *testing.T) {
	entry := `<entry><id>rel</id><link href="l"/><link rel="enclosure" href="e"/><content type="html">` +
		`&lt;a href="r">a&lt;/a>&lt;a href="https://abs.example/z">b&lt;/a></content>` +
		`<x xml:base="https://other.example/"/></entry>`
	base := func(n int) string {
		b := "https://base.example/"
		return `xml:base="` + b + rep("a", n-len(b)-1) + `/"`
	}
	it := parseText(t, atomFeed(base(4096), entry)).Items[0]
	longest := strings.TrimSuffix(strings.TrimPrefix(base(4096), `xml:base="`), `"`)
	require.Equal(t, H(longest+"l"), it.LinkHash)
	require.Equal(t, "g:"+H(longest+"rel"), it.UID)
	require.Len(t, it.Enclosures, 1)
	require.Len(t, links(it.ContentHTML), 2)

	it = parseText(t, atomFeed(base(4097), entry)).Items[0]
	require.Empty(t, it.RawLink)
	require.Equal(t, "rel", it.GUID, "an id stays as written: it still tells the entry from others")
	require.Empty(t, it.Enclosures)
	require.Equal(t, []string{"href https://abs.example/z"}, links(it.ContentHTML))

	// Nor against the site's or the feed's in place of the entry's own, which is as unread: no address of a picture's set
	// is resolved before the cleaner reads it.
	set := `<content type="html">&lt;img src="i.png" srcset="i.png 1x, j.png 2x">a</content>`
	for _, link := range []string{`<link href="l"/>`, `<link rel="alternate" href="l"/><link rel="enclosure" type="image/png" href="e.png"/>`} {
		f := parseText(t, atomFeed("", `<link href="https://site.example/"/><entry `+base(4097)+`><id>1</id>`+link+set+`</entry>`))
		require.Equal(t, "https://site.example/", f.SiteURL)
		require.Empty(t, links(f.Items[0].ContentHTML), link)
		require.Empty(t, f.Items[0].ImageURL, link)
		require.Empty(t, f.Items[0].Enclosures, link)
		f = parseText(t, atomFeed(base(4097), `<link href="s"/><entry><id>1</id>`+set+`</entry>`))
		require.Empty(t, f.SiteURL)
		require.Empty(t, links(f.Items[0].ContentHTML), link)
	}

	// Inside another, a relative one is as lost, and an absolute one counts.
	it = parseText(t, atomFeed(base(4097), strings.Replace(entry, "<entry>", `<entry xml:base="b/">`, 1))).Items[0]
	require.Equal(t, []string{"href https://abs.example/z"}, links(it.ContentHTML))
	it = parseText(t, atomFeed(base(4097), strings.Replace(entry, "<entry>", `<entry xml:base="https://in.example/">`, 1))).Items[0]
	require.Equal(t, []string{"href https://in.example/r", "href https://abs.example/z"}, links(it.ContentHTML))
}

// No address of a document that is too long to be one is written out again.
func TestAnAddressTooLongIsNoAddress(t *testing.T) {
	skipLargeTest(t)
	long := "https://e.example/" + rep(`"`, sanitize.MaxAddress)
	esc := strings.ReplaceAll(long, `"`, "&quot;")
	for _, attrs := range []string{"", `xml:base="https://base.example/"`} {
		f := parseText(t, rssFeed(attrs, `<item><title>a</title><enclosure url="`+esc+`"/><enclosure url="https://abs.example/m.mp3"/></item>`+
			`<item><title>b</title><link>`+esc+`</link><description>&lt;a href="r">b&lt;/a></description></item>`))
		require.Equal(t, []Enclosure{{URL: "https://abs.example/m.mp3"}}, f.Items[0].Enclosures)
		require.Empty(t, f.Items[1].URL)
		require.Equal(t, "l:"+H(long), f.Items[1].UID, "the entry is keyed by it as written")
		require.Empty(t, links(f.Items[1].ContentHTML), "not resolved against the site or the feed")
	}
	f := parseText(t, rssFeed("", `<link>`+esc+`</link><item><title>a</title><description>&lt;a href="r">b&lt;/a></description></item>`))
	require.Empty(t, f.SiteURL)
	require.Empty(t, links(f.Items[0].ContentHTML), "not resolved against the feed")

	room := 1 << 20
	out, ok := baseURL{lost: true}.resolve(rep("a", sanitize.MaxAddress+1), &room)
	require.False(t, ok)
	require.Equal(t, 1<<20, room)
	require.NotEmpty(t, out)
}

// What resolving adds is counted as it is added, for the document and for what the parser is given at once. Past it a
// relative address is dropped, and an absolute one is kept.
func TestADocumentHasRoomForSoManyLinks(t *testing.T) {
	skipLargeTest(t)
	t.Parallel()
	// In what the parser is given.
	attrs := `xml:base="https://e.example/` + rep("a", 4000) + `/"`
	f := parseText(t, rssFeed(attrs, `<item><title>a</title>`+rep(`<enclosure url="e"/>`, 9999)+`<enclosure url="last"/><enclosure url="https://abs.example/z"/></item>`))
	var enc []string
	for _, e := range f.Items[0].Enclosures {
		enc = append(enc, e.URL)
	}
	require.Len(t, enc, 2, "the first, and the absolute one: the last did not fit")
	require.Equal(t, "https://abs.example/z", enc[1])

	body, d, err := feedBody([]byte(rssFeed(attrs, `<item>`+rep(`<enclosure url="e"/>`, 9999)+`</item>`)))
	require.NoError(t, err)
	room := 1 << 30
	require.NoError(t, d.parse(body, d.size, &room, func(part) error { return nil }))
	require.InDelta(t, 1<<30-maxPartLinks, room, 5000)

	// An entry's own link that found no room leaves the addresses in its article unresolved, for which there is some.
	f = parseText(t, atomFeed(attrs, `<link href="https://site.example/"/><!--`+rep("x", 5<<20)+`--><entry><id>1</id>`+rep(`<category href="c"/>`, 5000)+
		`<link href="l"/><content type="html">&lt;img srcset="i.png 1x, j.png 2x">a</content></entry>`))
	require.Empty(t, f.Items[0].URL)
	require.Empty(t, links(f.Items[0].ContentHTML))

	// An address that is whole already takes what it grows by when it is written out, and then stays as it is written.
	link := "https://abs.example/" + rep("é", 100)
	body, d, err = feedBody([]byte(atomFeed(`xml:base="https://e.example/"`, `<entry>`+rep(`<link href="`+link+`"/>`, 10)+`</entry>`)))
	require.NoError(t, err)
	room = 1000
	out, _, err := d.prepare(body, &room)
	require.NoError(t, err)
	require.Equal(t, 1000-3*(3*2-2)*100, room)
	require.Equal(t, 3, strings.Count(string(out), `%C3%A9"`))
	require.Equal(t, 7, strings.Count(string(out), link))

	// In the articles, together and one by one.
	item := func(i int) string {
		return fmt.Sprintf(`<item><link>https://e.example/%d%s/</link><description>&lt;p&gt;t&lt;/p&gt;%s&lt;a href="https://abs.example/z">z&lt;/a></description></item>`,
			i, rep("a", 4000), rep(`&lt;a href=x>y&lt;/a>`, 1000))
	}
	var b strings.Builder
	for i := range 20 {
		b.WriteString(item(i))
	}
	doc := rssFeed("", b.String())
	f = parseText(t, doc)
	total := 0
	for _, it := range f.Items {
		total += len(it.ContentHTML)
		require.Contains(t, it.ContentHTML, `href="https://abs.example/z"`)
		require.NotContains(t, it.ContentHTML, `href="https://example.com`)
	}
	require.Contains(t, f.Items[0].ContentHTML, "aaa/x")
	require.NotContains(t, f.Items[19].ContentHTML, "aaa/x")
	require.Less(t, total, linkRoomFactor*len(doc)+linkRoomBase+2*len(doc))

	one := parseText(t, `<rss><channel><!--`+rep("x", 4<<20)+`--><item><link>https://e.example/`+rep("a", 4000)+`/</link><description>`+
		rep(`&lt;a href=x>y&lt;/a>`, 10000)+`</description></item></channel></rss>`)
	require.Less(t, len(one.Items[0].ContentHTML), sanitize.MaxLinkGrowth+1<<20)
	require.Greater(t, len(one.Items[0].ContentHTML), sanitize.MaxLinkGrowth/2)

	// The links do not take the room of the picture that leads the article.
	one = parseText(t, rssFeed("", `<item><link>https://e.example/`+rep("a", 4000)+`/</link><description>`+
		rep(`&lt;a href=x>y&lt;/a>`, 10000)+`&lt;img src="i.png"></description></item>`))
	require.True(t, strings.HasSuffix(one.Items[0].ImageURL, "aaa/i.png"))
}

// The room is counted from what a server sent: a document that is longer once it is in UTF-8 gets no more.
func TestTheRoomForLinksIsOfWhatWasReceived(t *testing.T) {
	skipLargeTest(t)
	doc := rssFeed("", "<!--"+rep("\x93", 900_000)+"-->"+
		numbered(10, `<item><link>https://e.example/%d`+rep("a", 4000)+`/</link><description>`+rep(`&lt;a href=x>y&lt;/a>`, 500)+`</description></item>`))
	dec := DecodeBody([]byte(doc), "windows-1252")
	require.Equal(t, len(doc), dec.Size)
	require.Greater(t, len(dec.Body), 2*len(doc))
	f, err := ParseDecoded(dec, ParseOptions{FeedURL: "https://example.com/feed", Content: sanitize.ContentIn})
	require.NoError(t, err)
	total := 0
	for _, it := range f.Items {
		total += strings.Count(it.ContentHTML, "href=")
	}
	require.InDelta(t, (linkRoomFactor*len(doc)+linkRoomBase)/4000, total, 100)
}

// All articles of a document are in memory at once, so they are cut where they are too much together.
func TestTheArticlesOfADocumentAreBoundedTogether(t *testing.T) {
	skipLargeTest(t)
	item := `<item><guid>%d</guid><description><![CDATA[<p>` + rep(`"`, 1_000_000) + `</p>]]></description></item>` // five times as long as HTML
	f := parseText(t, rssFeed("", numbered(9, item)))
	require.Len(t, f.Items, 9)
	total := 0
	for i, it := range f.Items {
		total += len(it.ContentHTML) + len(it.ContentText)
		if i < 7 {
			require.Greater(t, len(it.ContentHTML), 4_000_000)
		}
	}
	require.Less(t, total, maxArticles+1000)
	require.Greater(t, total, maxArticles*3/4)
	require.Less(t, len(f.Items[8].ContentHTML), 3_000_000)
}

// What the links of a document may add leaves room for its words: a link is dropped before a word is.
func TestLinksDoNotTakeTheRoomOfTheWords(t *testing.T) {
	skipLargeTest(t)
	t.Parallel()
	line := `&lt;a href=l>word &lt;/a>` + rep("x", 80) + "\n"
	f := parseText(t, rssFeed("", numbered(200, `<item><link>https://e.example/%d`+rep("a", 450)+`/</link><description>`+rep(line, 300)+`the end</description></item>`)))
	links := 0
	for i, it := range f.Items {
		require.Equal(t, 300, strings.Count(it.ContentText, "word"), i)
		require.True(t, strings.HasSuffix(it.ContentText, "the end"), i)
		links += strings.Count(it.ContentHTML, "href=")
	}
	require.Greater(t, links, 200*300*3/4)
	require.Less(t, links, 200*300)
}

// Text a document writes that looks like one of Kipple's marks is text.
func TestADocumentCannotWriteAMark(t *testing.T) {
	f := parseText(t, atomFeed(`xml:base="https://e.example/"`, `<entry><id>1</id><title>`+"\uFDD0"+`0;a</title><content type="xhtml"><div>secret</div></content></entry>`+
		`<entry><id>2</id><title>&#xFDD0;1;b</title><content type="html">`+"\uFDD0"+`0;c</content></entry>`))
	require.Equal(t, []string{"\uFDD00;a", "\uFDD01;b"}, []string{f.Items[0].Title, f.Items[1].Title})
	require.Equal(t, "secret", f.Items[0].ContentText)
	require.Equal(t, "\uFDD00;c", f.Items[1].ContentText)
	require.Greater(t, len(mark), len("\uFDD0")+16)
	p := part{held: []heldText{{xhtml: true, text: "a"}}}
	for _, s := range []string{mark, mark + "x;", mark + "1;", mark + "-1;"} {
		require.Equal(t, s, p.read(s))
	}
}

// Writing an article out stops at maxTextBytes, wherever that is: in text, in one attribute, or in a comment.
func TestWritingAnArticleStops(t *testing.T) {
	skipLargeTest(t)
	const n = maxTextBytes
	room := 1 << 30
	base := baseURL{}.in([]xml.Attr{{Name: xml.Name{Space: xmlNS, Local: "base"}, Value: "https://e.example/"}}, &room)
	for name, c := range map[string]struct {
		html string
		size int
	}{
		"text":         {"<p>a</p>" + rep(`"`, n), n},
		"an attribute": {`<p>a</p><p title='` + rep(`"`, n) + `'>b</p>`, len("<p>a</p>")},
		"attributes":   {`<p>a</p><p ` + `title='` + rep(`"`, n/8) + `' alt='` + rep(`"`, n/8) + `'>b</p>`, len("<p>a</p>")},
		"a comment":    {"<p>a</p><!--" + rep("&", n) + "-->b", len("<p>a</p>b")},
		"tags":         {"<p>a</p>" + rep("<b>", n), n},
		"links":        {"<p>a</p>" + rep("<a href=b>", n/10), n},
		"comments":     {"<p>a</p>" + rep("<!--"+rep("x", 1000)+"-->", n/800), n},
	} {
		before := allocated()
		out := resolveHTML(c.html, base, &room)
		require.InDelta(t, c.size, len(out), 1<<19, name)
		require.True(t, strings.HasPrefix(out, "<p>a</p>"), name)
		require.Less(t, allocated()-before, uint64(120<<20), name)
	}

	for name, c := range map[string]struct {
		in   string
		size int
	}{
		"text":         {`<div><p>a</p>` + rep(`&gt;`, n/2) + `</div>`, n},
		"an attribute": {`<div><p>a</p><p title='` + rep(`"`, n) + `'>b</p></div>`, len("<p>a</p>")},
		"its own div":  {`<div title='` + rep(`"`, n) + `'><p>b</p></div>`, 0},
		"elements":     {`<div><p>a</p>` + rep(`<bbbbbbbbbbbb/>`, n/16) + `</div>`, n},
	} {
		body, d, err := feedBody([]byte(atomFeed("", `<entry><content type="xhtml">`+strings.Replace(c.in, "<div", `<div xmlns="http://www.w3.org/1999/xhtml"`, 1)+`</content></entry>`)))
		require.NoError(t, err)
		_, held, err := d.prepare(body, &room)
		require.NoError(t, err)
		require.Len(t, held, 1)
		require.InDelta(t, c.size, len(held[0].text), 1<<19, name)
		require.True(t, c.size == 0 || strings.HasPrefix(held[0].text, "<p>a</p>"), name)
	}
}

// A long attribute goes to the parser as the document has it: escaped again it would be five times as long.
func TestAttributesThatStayAreNotWrittenAgain(t *testing.T) {
	quotes := rep(`"`, 100)
	body, d, err := feedBody([]byte(rssFeed("", `<item><q xml:base="b/" a='`+quotes+`' b=c d e = 'f' href="x"/></item>`)))
	require.NoError(t, err)
	room := 1 << 20
	out, _, err := d.prepare(body, &room)
	require.NoError(t, err)
	require.Contains(t, string(out), `<q a='`+quotes+`' b=c d e = 'f' href="/b/x"/>`)
}

// "<iframe ... />", as XHTML writes it, has nothing in it: what follows stays the article's, whatever the feed's form.
func TestATagThatClosesItselfSwallowsNothing(t *testing.T) {
	const rest = `&lt;p>after &lt;a href="/x">link&lt;/a>&lt;/p>&lt;img src="/a.png">`
	for tag := range sanitize.TextOnly {
		text := `&lt;p>before&lt;/p>&lt;` + tag + `/>` + rest
		entry := `<entry><id>1</id><link href="https://example.com/1"/><content type="html">` + text + `</content></entry>`
		for form, doc := range map[string]string{
			"RSS":               rssFeed("", `<item><guid>1</guid><link>https://example.com/1</link><description>`+text+`</description></item>`),
			"Atom":              atomFeed("", entry),
			"Atom under a base": atomFeed(`xml:base="https://example.com/"`, entry),
		} {
			it := parseText(t, doc).Items[0]
			require.Equal(t, "before after link", it.ContentText, "%s, %s", form, tag)
			require.Contains(t, it.ContentHTML, `<p>before</p><p>after <a href="https://example.com/x"`, "%s, %s", form, tag)
			require.Equal(t, "https://example.com/a.png", it.ImageURL, "%s, %s", form, tag)
		}
	}
}

func TestRawTag(t *testing.T) {
	name, attrs := rawTag([]byte(`<a:b c="d>" e='f' g=h i  j = "k"/>`))
	require.Equal(t, "a:b", string(name))
	var got []string
	for _, a := range attrs {
		got = append(got, string(a.name)+"|"+string(a.all))
	}
	require.Equal(t, []string{`c|c="d>"`, `e|e='f'`, `g|g=h`, `i|i`, `j|j = "k"`}, got)
}
