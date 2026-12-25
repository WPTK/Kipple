package fetch

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/feedurl"
	"github.com/WPTK/kipple/internal/sanitize"
)

// withParts runs f with the parser given parts of this size.
func withParts(elements, bytes int, f func()) {
	e, b := maxPart, maxPartBytes
	defer func() { maxPart, maxPartBytes = e, b }()
	maxPart, maxPartBytes = elements, bytes
	f()
}

// asJSON is all of a feed that is stored, with the keys of its articles.
func asJSON(t *testing.T, body []byte) string {
	t.Helper()
	f, err := ParseFeed(body, ParseOptions{FeedURL: "https://example.com/feed", Content: sanitize.ContentIn})
	if err != nil {
		return "refused"
	}
	f.Updated = nil // of a JSON Feed read in parts it is not known, and nothing reads it
	out, err := json.MarshalIndent(f, "", " ")
	require.NoError(t, err)
	var keys strings.Builder
	for _, it := range f.Items {
		fmt.Fprintln(&keys, it.AltUID, it.Categories, it.WordCount, it.LegacyKeys())
	}
	return string(out) + keys.String()
}

// Documents whose structure is not simple. A part must start and end where the parser's own entries do.
var structures = map[string]string{
	"an element left open in an entry": rssFeed("", `<item><title>a<b></title><guid>1</guid></item><item><guid>2</guid><title>c</title><br></item><item><guid>3</guid></item>`),
	"an entry left open":               `<rss><channel><title>t</title><item><guid>1</guid><title>a</title><item><guid>2</guid></item></channel><channel><title>u</title><item><guid>3</guid><description>x</channel><item><guid>4</guid></item></rss>`,
	"an entry another's tag ends":      `<rss><channel><title>t</title><item><guid>1</guid><title>a<i></channel></rss>`,
	"a date left open":                 rssFeed("", `<item><guid>1</guid><pubDate>Mon, 02 Jan 2006 15:04:05 GMT</item><item><guid>2</guid><pubDate>Tue, 03 Jan 2006 15:04:05 GMT</pubDate></item>`),
	"several channels":                 `<rss><channel><title>a</title><item><guid>1</guid></item></channel><item><guid>2</guid></item><channel><title>b</title><item><guid>3</guid></item></channel><item><guid>4</guid></item></rss>`,
	"items beside the channel":         `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>t</title></channel><item><title>a</title><link>https://a.example/1</link><dc:date>2006-01-02T15:04:05Z</dc:date></item><item><title>b</title><link>https://a.example/2</link></item></rdf:RDF>`,
	"namespaces of the outer elements": `<rss xmlns:m="http://search.yahoo.com/mrss/" xmlns:c="http://purl.org/rss/1.0/modules/content/"><channel xmlns:d="http://purl.org/dc/elements/1.1/" xml:base="https://b.example/a/"><title>t</title><item><guid>1</guid><m:thumbnail url="i.png"/><d:creator>x</d:creator><c:encoded>&lt;p>a&lt;/p></c:encoded></item><item><guid>2</guid><link>l</link></item></channel></rss>`,
	"an entry in an entry":             atomFeed(`xml:base="https://b.example/"`, `<entry><id>1</id><entry><id>2</id></entry><source><entry><id>3</id></entry><title>s</title></source><link href="a"/></entry><entry><id>4</id></entry>`),
	"entries of another namespace":     atomFeed(`xmlns:x="urn:x"`, `<x:entry><id>1</id></x:entry><entry><id>2</id></entry><x:y><entry><id>3</id></entry></x:y>`),
	"a feed with a prefix":             `<a:feed xmlns:a="http://www.w3.org/2005/Atom" xml:base="https://b.example/"><a:title>t</a:title><a:entry><a:id>1</a:id><a:link href="x"/><a:content type="html">&lt;a href="y">z&lt;/a></a:content></a:entry><a:entry><a:id>2</a:id></a:entry></a:feed>`,
	"entries that are only a tag":      atomFeed("", `<entry/><entry><id>1</id></entry><entry />`),
	"comments and character data":      rssFeed("", `<!-- <item> --><item><guid>1</guid><description><![CDATA[</item><item>]]></description></item><?x <item>?><item><guid>2</guid></item>`),
	"marked texts in several entries":  atomFeed(`xml:base="https://b.example/"`, rep(`<entry><title type="html">&lt;b>a&lt;/b></title><author><name>n</name></author><content type="xhtml"><div>b <a href="c">d</a></div></content></entry>`, 3)),
	"a root in a namespace of its own": `<rss xmlns="https://a.example/ns" xmlns:b="https://b.example/ns"><channel><title>t</title><item><guid>1</guid><b:title>b</b:title></item><b:item><guid>2</guid></b:item><item><guid>3</guid></item></channel></rss>`,
	"a namespace as long as a page":    `<rss xmlns:m="https://a.example/` + rep("a", 999) + `"><channel xmlns:n='https://a.example/` + rep("a", 998) + `&#97;'><title>t</title><item><guid>1</guid><m:title>m</m:title></item><item xmlns=" ` + rep("b", 999) + `"><guid>2</guid></item><item><guid>3</guid></item></channel></rss>`,
	"no dates":                         rssFeed("", `<item><guid>1</guid><pubDate>`+rep("x", 999)+`</pubDate></item><item><guid>2</guid><pubDate>yesterday</pubDate></item><item><guid>3</guid><pubDate><![CDATA[Mon, 02 Jan 2006 15:04:05 GMT]]></pubDate></item><item><guid>4</guid><pubDate>`+rep(" ", 999)+`2006-01-02</pubDate></item>`),
	"JSON":                             `{"version":"https://jsonfeed.org/version/1.1","title":"t","authors":[{"name":"f"}],"items":[ {"id":"1","title":"a","tags":["x","y"],"attachments":[{"url":"https://a.example/m","mime_type":"audio/mpeg"}]} , {"id":"2","content_text":"b\n\nc"},{},{"id":"3","authors":[{"name":"g"}]}],"home_page_url":"https://h.example/"}`,
	"JSON, items first":                `{"items":[{"id":"1","url":"a"},{"id":2}],"version":"https://jsonfeed.org/version/1","home_page_url":"https://h.example/"}`,
	"JSON, items by another name":      `{"ITEMS":[{"id":"1"},{"id":"2"}],"x":{"items":[{"id":"3"}]}}`,
}

// A document reads the same whether the parser is given it whole or in parts. The parts are cut at the entries Kipple's
// own scan finds, so this guards that it finds the parser's: it is the test to look at when the parser is updated.
func TestADocumentReadsTheSameInParts(t *testing.T) {
	docs := map[string]string{}
	for name, d := range structures {
		docs[name] = d
	}
	for _, pattern := range []string{"testdata/*.xml", "testdata/*.json", "testdata/seeds/*", "testdata/identity/*", "../../testdata/feeds/*"} {
		files, _ := filepath.Glob(pattern)
		for _, f := range files {
			if b, err := os.ReadFile(f); err == nil {
				docs[f] = string(b)
			}
		}
	}
	require.Greater(t, len(docs), len(structures)+20)
	read := 0
	for name, doc := range docs {
		whole := asJSON(t, []byte(doc))
		if whole != "refused" {
			read++
		}
		for _, size := range [][2]int{{1, 1}, {15, 300}, {40, 2000}} {
			withParts(size[0], size[1], func() { require.Equal(t, whole, asJSON(t, []byte(doc)), "%s in parts of %v", name, size) })
		}
	}
	require.Greater(t, read, len(structures)+15)
	for name, d := range structures {
		require.NotEqual(t, "refused", asJSON(t, []byte(d)), name)
	}
}

// Of more entries than a fetch keeps, the newest are the same ones whether the parser reads all their dates at once or
// not, and those of the entries the scan cannot cut to their dates.
func TestTheNewestEntriesAreTheSameInParts(t *testing.T) {
	var b strings.Builder
	date := func(i int) string {
		return time.Date(2020, 1, 1, i*7919%4000, 0, 0, 0, time.UTC).Format(time.RFC1123Z)
	}
	for i := range MaxItemsPerFetch + 100 {
		switch {
		case i%50 == 3:
			fmt.Fprintf(&b, `<item><guid>%d</guid></item>`, i)
		case i%50 == 4:
			fmt.Fprintf(&b, `<item><guid>%d</guid><pubDate>%s</item>`, i, date(i))
		case i%50 == 5:
			fmt.Fprintf(&b, `<item><guid>%d</guid><dc:date>%s</dc:date><x><pubDate>%s</pubDate></x></item>`, i, date(i), date(1))
		default:
			fmt.Fprintf(&b, `<item><guid>%d</guid><title>t<b></title><pubDate>%s</pubDate></item>`, i, date(i))
		}
	}
	doc := []byte(`<rss xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>t</title>` + b.String() + `</channel></rss>`)
	body, d, err := feedBody(doc)
	require.NoError(t, err)

	// What the parser itself says of the dates, given everything.
	gf, err := parsePart(body)
	require.NoError(t, err)
	var want []*time.Time
	for _, it := range gf.Items {
		want = append(want, firstTime(it.PublishedParsed, it.UpdatedParsed))
	}
	for _, size := range [][2]int{{maxPart, maxPartBytes}, {40, 400}} {
		withParts(size[0], size[1], func() {
			room := 1 << 20
			var got []*time.Time
			_, err := d.newest(&room, func(dates []*time.Time) []int { got = dates; return nil })
			require.NoError(t, err)
			require.Equal(t, want, got)
		})
	}
	f, err := ParseFeed(doc, ParseOptions{FeedURL: "https://example.com/feed"})
	require.NoError(t, err)
	require.Len(t, f.Items, MaxItemsPerFetch)
}

// entryAlone is what the parser is given for one entry by itself.
func entryAlone(d *document, i int) []byte {
	return d.wrap(d.entries[i].group, 0, func(out []byte) []byte { return d.appendEntry(out, d.entries[i]) })
}

// The parser is never asked to build more than so many things at once, whatever the document is made of.
func TestAPartIsBounded(t *testing.T) {
	skipLargeTest(t)
	sizes := func(doc string) (most int) {
		body, d, err := feedBody([]byte(doc))
		require.NoError(t, err)
		room := 1 << 20
		require.NoError(t, d.parts(nil, &room, func(p part) error {
			n := 0
			for _, it := range p.gf.Items {
				for _, ns := range it.Extensions {
					for _, e := range ns {
						n += len(e)
					}
				}
			}
			for _, ns := range p.gf.Extensions {
				for _, e := range ns {
					n += len(e)
				}
			}
			most = max(most, n)
			return nil
		}))
		_ = body
		return most
	}
	x := rep(`<x:a/>`, 30_000)
	many := rep(`<item><guid>1</guid>`+rep(`<x:a/>`, 900)+`</item>`, 60)
	for name, doc := range map[string]string{"one entry": `<item>` + x + `</item>`, "the feed": x, "many entries": many} {
		n := sizes(`<rss xmlns:x="x"><channel><title>t</title>` + doc + `</channel></rss>`)
		require.LessOrEqual(t, n, maxBuilt, name)
		require.Greater(t, n, maxBuilt*9/10, name)
	}

	// What comes after an entry with too many is read, and what comes after them in it that is no extension.
	f := parseText(t, `<rss xmlns:x="x"><channel><item><guid>1</guid>`+x+`<title>a</title></item><item><guid>2</guid></item></channel></rss>`)
	require.Len(t, f.Items, 2)
	require.Equal(t, "a", f.Items[0].Title)

	// Elements of the format's own are cut off later: one keeps the last of each.
	body, d, err := feedBody([]byte(rssFeed("", `<item><guid>1</guid>`+rep(`<category>a</category>`, 100_000)+`</item>`)))
	require.NoError(t, err)
	room := 1
	out, _, err := d.prepare(body, &room)
	require.NoError(t, err)
	require.InDelta(t, 2*maxBuilt, strings.Count(string(out), "<category>"), 5)

	// JSON.
	list := func(n int) string { return `[{}` + rep(`,{}`, n-1) + `]` }
	_, d, err = feedBody([]byte(`{"version":"https://jsonfeed.org/version/1.1","authors":` + list(30_000) + `,"items":[{"id":"1","tags":["a"],"attachments":` + list(30_000) + `},{"id":"2"}]}`))
	require.NoError(t, err)
	require.InDelta(t, maxBuilt, strings.Count(string(d.head()), "{}"), 5)
	require.InDelta(t, maxBuilt, strings.Count(string(entryAlone(d, 0)), "{}"), 5)
	require.True(t, json.Valid(d.head()))
	require.True(t, json.Valid(entryAlone(d, 0)))
}

// What is left out of an entry takes nothing from what comes after it: the entry is keyed by its guid or its link.
func TestWhatIsLeftOutCostsNoKey(t *testing.T) {
	x := rep(`<x:a b="c"/>`, 2*maxBuilt)
	it := parseText(t, `<rss xmlns:x="x"><channel><item>`+x+`<guid>g</guid><link>https://a.example/</link></item></channel></rss>`).Items[0]
	require.Equal(t, "g", it.GUID)
	require.Equal(t, "https://a.example/", it.RawLink)
	it = parseText(t, atomFeed(`xmlns:x="x"`, `<entry>`+x+`<id>g</id><link href="https://a.example/"/></entry>`)).Items[0]
	require.Equal(t, "g", it.GUID)
	require.Equal(t, "https://a.example/", it.RawLink)
}

// The parser compares the namespaces in scope for every element, so it is given none that is long.
func TestNamespacesAreShort(t *testing.T) {
	doc := `<rss xmlns:m="` + rep("a", 999) + `" xmlns:n=` + rep("a", 999) + ` xmlns:o='` + rep("b", 999) + `' k="v"><channel xmlns:m="c"/></rss>  `
	body, _, err := feedBody([]byte(doc))
	require.NoError(t, err)
	a, b := `"urn:`+H(rep("a", 999))+`"`, `"urn:`+H(rep("b", 999))+`"`
	require.Equal(t, `<rss xmlns:m=`+a+` xmlns:n=`+a+` xmlns:o=`+b+` k="v"><channel xmlns:m="c"/></rss>`, strings.TrimSpace(string(body)))
}

// The parser tries a text that is no date in every form it knows, so it is given only so many, and no long ones. Dates in
// the usual forms are not counted.
func TestSoManyTextsAreTriedAsDates(t *testing.T) {
	skipLargeTest(t)
	item := func(date string) string { return `<item><pubDate>` + date + `</pubDate></item>` }
	for _, usual := range []string{"Mon, 02 Jan 2006 15:04:05 GMT", "Mon, 2 Jan 2006 15:04:05 +0100", " Mon, 02 Jan 2006 15:04:05 EST\n", "2006-01-02T15:04:05Z", "2006-01-02T15:04:05.123+01:00"} {
		require.NotNil(t, parseText(t, rssFeed("", `<item><title>t</title>`+item(usual)[len("<item>"):])).Items[0].Published, usual)
		_, d, err := feedBody([]byte(rssFeed("", item(usual)+item("")+item(" "))))
		require.NoError(t, err)
		require.Zero(t, d.odd, usual)
	}
	odd := item("2006-01-02")
	_, d, err := feedBody([]byte(rssFeed("", rep(odd, maxOddDates)+item("2006-01-02T15:04:05Z"))))
	require.NoError(t, err)
	require.Empty(t, d.gaps)
	_, d, err = feedBody([]byte(rssFeed("", rep(odd, maxOddDates+2)+item("2006-01-02T15:04:05Z"))))
	require.NoError(t, err)
	require.Len(t, d.gaps, 2)
	require.Contains(t, string(entryAlone(d, maxOddDates-1)), "2006-01-02")
	require.Contains(t, string(entryAlone(d, maxOddDates)), "<pubDate></pubDate>")
	require.Contains(t, string(entryAlone(d, maxOddDates+2)), "2006-01-02T15:04:05Z")

	// A long one is left out with the elements and the character data in it, and where a text is cut anyway.
	for _, long := range []string{rep("x", 300), "<![CDATA[" + rep("x", 300) + "]]>", rep("<b>x</b>", 99), rep("x", maxTextSource+99)} {
		_, d, err = feedBody([]byte(rssFeed("", item(long)+item("2006-01-02"))))
		require.NoError(t, err)
		require.Equal(t, `<rss version="2.0"><channel>`[:4]+`><channel><item><pubDate></pubDate></item></channel></rss>`, string(entryAlone(d, 0)))
	}

	// As many as an entry has are counted, also when the entries are given to the parser as their dates alone.
	_, d, err = feedBody([]byte(`<rss xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><item><title>t</title><dc:date a="b"/><dc:date><x/></dc:date></item></channel></rss>`))
	require.NoError(t, err)
	require.Len(t, d.dates, 2)
	require.EqualValues(t, 2, d.dates[0].size)
	require.EqualValues(t, 2, d.dates[1].size)

	// JSON.
	_, d, err = feedBody([]byte(`{"version":"https://jsonfeed.org/version/1.1","items":[{"id":"1","date_published":"` + rep("x", 300) + `","date_modified" : "2006-01-02T15:04:05Z"}]}`))
	require.NoError(t, err)
	require.Equal(t, `{"items":[{"id":"1","date_published":"","date_modified" : "2006-01-02T15:04:05Z"}]}`, string(entryAlone(d, 0)))
}

// A large document of small entries is given in parts of so many bytes, and one of few elements too.
func TestPartsAreCutByBytesToo(t *testing.T) {
	item := `<item><guid>1</guid><description>` + rep("x", 100_000) + `</description></item>`
	_, d, err := feedBody([]byte(rssFeed("", rep(item, 50))))
	require.NoError(t, err)
	room, parts := 1, 0
	require.NoError(t, d.parts(nil, &room, func(p part) error {
		parts++
		n := 0
		for _, it := range p.gf.Items {
			n += len(it.Description)
		}
		require.LessOrEqual(t, n, maxPartBytes)
		return nil
	}))
	require.Equal(t, 6, parts)
}

// The start tags around the entries are written for every part, so nothing the entries do not need is written with them,
// and nothing long.
func TestOuterTagIsShort(t *testing.T) {
	skipLargeTest(t)
	outer := func(tag string) string {
		_, d, err := feedBody([]byte(strings.Replace(rssFeed("", ""), "<rss version=\"2.0\">", tag, 1)))
		require.NoError(t, err)
		return string(d.root)
	}
	require.Equal(t, `<rss xmlns:a="u" xmlns="" xml:base="c">`, outer(`<rss version="2.0" xmlns:a="u" xmlns='' z="`+rep("z", 9999)+`" b:base="b" xml:base="c" xml:base="d">`))
	require.Equal(t, `<rss xmlns:q="http://www.w3.org/XML/1998/namespace" xml:base="">`, outer(`<rss xmlns:q="http://www.w3.org/XML/1998/namespace" q:base="">`))
	many := ""
	for i := range 1000 {
		many += fmt.Sprintf(` a%d:base="https://e.example/%d"`, i, i)
	}
	require.Less(t, len(outer(`<rss`+many+` xmlns:a="`+rep("u", 1<<20)+`" xml:base="https://e.example/`+rep("b", 1<<20)+`">`)), 3*feedurl.MaxLen)

	// The entries read as they do inside the tag as it is.
	doc := []byte(rssFeed(`xmlns:a="`+rep("u", 9999)+`" xml:base="https://e.example/`+rep("b", 9999)+`"`,
		rep(`<item><title>t</title><a:x>y</a:x><link>rel</link><enclosure url="https://abs.example/m"/><description>&lt;a href="r">x&lt;/a></description></item>`, 3)))
	whole := asJSON(t, bytes.Clone(doc))
	require.Contains(t, whole, "https://abs.example/m")
	require.NotContains(t, whole, "href", "the link of the item is not known, so nothing is relative to it")
	withParts(1, 1, func() { require.Equal(t, whole, asJSON(t, bytes.Clone(doc))) })
}

// A text is read up to maxTextSource, whatever it is written as, and the document goes on after it.
func TestATextIsReadSoFar(t *testing.T) {
	skipLargeTest(t)
	t.Parallel()
	const more = maxTextSource + 1<<20
	next := `<item><guid>2</guid><title>next</title></item>`
	for name, text := range map[string]string{
		"plain":          rep("é", more/2),
		"references":     rep("&amp;", more/5),
		"character data": "<![CDATA[" + rep("x", more) + "]]>",
		"in elements":    "<b><i>" + rep("x", more) + "</i>y</b>z",
		"in pieces":      rep("<![CDATA["+rep("x", 1<<20)+"]]>", 7),
	} {
		body, d, err := feedBody([]byte(rssFeed("", `<item><guid>1</guid><description>`+text+`</description><title>a</title></item>`+next)))
		require.NoError(t, err)
		n := len(body)
		room := 1
		var titles []string
		require.NoError(t, d.parts(nil, &room, func(p part) error {
			for _, it := range p.gf.Items {
				require.LessOrEqual(t, len(it.Description), maxTextSource+len("</i></b>"), name)
				require.NotContains(t, it.Description, "\uFFFD", name)
				titles = append(titles, it.Title)
			}
			return nil
		}), name)
		require.Equal(t, []string{"a", "next"}, titles, name)
		require.Equal(t, n, len(body))
	}
	_, d, err := feedBody([]byte(rssFeed("", `<item><guid>1</guid><description>`+rep("x", maxTextSource)+`</description></item>`)))
	require.NoError(t, err)
	require.Empty(t, d.gaps)
}

// Nor is anything else longer than that given to it, and nothing at all that is long and no part of a feed. What is beside
// it reads as ever.
func TestNoTokenIsTooLong(t *testing.T) {
	skipLargeTest(t)
	t.Parallel()
	const more = maxTextSource + 1<<20
	note := rep("x", maxNote)
	for name, c := range map[string]struct {
		in   string
		size int
	}{
		"a comment":              {`<!--` + note + `-->`, 0},
		"an instruction":         {`<?x ` + note + `?>`, 0},
		"a directive":            {`<!x ` + note + `>`, 0},
		"text of no element":     {rep("x", more), maxTextSource},
		"an extension":           {`<x:a>` + rep("x", more) + `</x:a>`, maxTextSource},
		"an attribute":           {`<x:a b="c" d='` + rep("x", more) + `' e="f"/>`, maxTextSource},
		"references in one":      {`<x:a d="` + rep("&quot;", more/6) + `"/>`, maxTextSource},
		"characters in one":      {`<x:a d="` + rep("é", more/2) + `"/>`, maxTextSource},
		"attributes of one tag":  {`<x:a b="` + rep("x", maxTextSource/2) + `" c="` + rep("x", maxTextSource*2/3) + `"/>`, maxTextSource * 7 / 6},
		"text beside a comment":  {`<x:a>` + rep("x", maxTextSource/2) + `<!--` + note + `-->` + rep("x", maxTextSource*2/3) + `</x:a>`, maxTextSource * 7 / 6},
		"a comment in character": {`<x:a><![CDATA[<!--` + note + `-->]]></x:a>`, maxNote},
	} {
		doc := []byte(rssFeed(`xmlns:x="x"`, `<item><guid>1</guid><title>a</title>`+c.in+`<link>https://e.example/</link></item><item><guid>2</guid></item>`))
		body, d, err := feedBody(doc)
		require.NoError(t, err, name)
		require.InDelta(t, c.size, len(body), 1000, name)
		require.Len(t, d.entries, 2, name)
		w := newWalker(bytes.NewReader(body))
		for {
			tok, err := w.next()
			if err == io.EOF {
				break
			}
			require.NoError(t, err, name)
			require.False(t, tooLong(tok, body[w.from:w.to]), name)
		}
		f := parseText(t, string(body))
		require.Equal(t, "https://e.example/", f.Items[0].URL, name)
		require.Equal(t, "a", f.Items[0].Title, name)
		require.Equal(t, "2", f.Items[1].GUID, name)
	}

	text := `"content_text":"%s","title":"a"`
	for _, c := range [][2]string{{text, "x"}, {text, `\\`}, {text, `\u00e9`}, {text, "é"}, {`"%s":0,"title":"a"`, "x"}, {`"title":"a","x":{"y":["%s"]}`, "x"}} {
		doc := `{"version":"https://jsonfeed.org/version/1.1","items":[{"id":"1",` + strings.Replace(c[0], "%s", rep(c[1], more/len(c[1])), 1) + `},{"id":"2"}]}`
		_, d, err := feedBody([]byte(doc))
		require.NoError(t, err)
		require.True(t, json.Valid(entryAlone(d, 0)), c)
		require.InDelta(t, maxTextSource, len(entryAlone(d, 0)), 1000, c)
		f := parseText(t, doc)
		require.Equal(t, "a", f.Items[0].Title, c)
		require.Equal(t, "2", f.Items[1].GUID, c)
	}
}

// A long entry goes to the parser first, before there are articles beside it, and has its place among them after it.
func TestLongEntriesAreReadFirst(t *testing.T) {
	skipLargeTest(t)
	item := func(i, n int) string {
		return fmt.Sprintf(`<item><guid>%d</guid><description>%s</description></item>`, i, rep("x", n))
	}
	doc := rssFeed("", item(0, 10)+item(1, maxPartBytes)+item(2, 10)+item(3, 10)+item(4, 2*maxPartBytes)+item(5, 10))
	_, d, err := feedBody([]byte(doc))
	require.NoError(t, err)
	room := 1
	var at []int
	require.NoError(t, d.parts(nil, &room, func(p part) error {
		if len(p.gf.Items) > 0 {
			at = append(at, p.at)
		}
		return nil
	}))
	require.Equal(t, []int{4, 1, 0, 2, 5}, at)
	var ids []string
	for _, it := range parseText(t, doc).Items {
		ids = append(ids, it.GUID)
	}
	require.Equal(t, []string{"0", "1", "2", "3", "4", "5"}, ids)
}

// The parser takes any case of "items", so the entries of each count.
func TestJSONItemsByAnotherNameCount(t *testing.T) {
	for _, key := range []string{"items", "Items", "ITEMS"} {
		err := parseErr(`{"version":"https://jsonfeed.org/version/1.1","` + key + `":[1` + rep(",1", MaxDocumentEntries) + `]}`)
		require.ErrorContains(t, err, "entries", key)
	}
}

// Every entry without an author would be given a copy of all the feed's.
func TestTheParserIsNotToldOfTheFeedsAuthors(t *testing.T) {
	for _, doc := range []string{
		atomFeed("", `<author><name>f</name></author><entry><id>1</id></entry><entry><id>2</id><author><name>g</name></author></entry>`),
		`{"version":"https://jsonfeed.org/version/1.1","author":{"name":"f"},"authors":[{"name":"f"}],"items":[{"id":"1"},{"id":"2","authors":[{"name":"g"}]}]}`,
	} {
		gf, err := parsePart([]byte(doc))
		require.NoError(t, err)
		require.Empty(t, gf.Items[0].Authors)
		require.Len(t, gf.Items[1].Authors, 1)
		f := parseText(t, doc)
		require.Equal(t, []string{"", "g"}, []string{f.Items[0].Author, f.Items[1].Author})
	}
}

func TestPartsPassOnAnError(t *testing.T) {
	_, d, err := feedBody([]byte(structures["several channels"]))
	require.NoError(t, err)
	stop, room := errors.New("stop"), 1
	withParts(1, 1, func() {
		n := 0
		require.ErrorIs(t, d.parts(nil, &room, func(part) error {
			if n++; n == 2 {
				return stop
			}
			return nil
		}), stop)
		require.Equal(t, 2, n)
	})
	require.Equal(t, `<rss><channel>x</channel></rss>`, string(d.wrap(1, 0, func(out []byte) []byte { return append(out, 'x') })))
}

// What one part may hold is shared by the entries in it, so a part ends before they are more than that: every entry of a
// large document keeps its picture, and is known by its date.
func TestEntriesOfALargeDocumentLoseNothing(t *testing.T) {
	skipLargeTest(t)
	more := rep(`<x:a/>`, 300)
	entries := ""
	for i := range 100 {
		entries += fmt.Sprintf(`<item><title>%d</title>%s<media:thumbnail url="https://e.example/%d.png"/></item>`, i, more, i)
	}
	f := parseText(t, `<rss xmlns:x="x" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>t</title>`+entries+`</channel></rss>`)
	require.Len(t, f.Items, 100)
	for i, it := range f.Items {
		require.Equal(t, fmt.Sprintf("https://e.example/%d.png", i), it.ImageURL)
	}

	// The oldest are the ones left out. A date that lacks its end tag has its entry read whole.
	entries = ""
	for i := range MaxItemsPerFetch + 5 {
		at := time.Date(2025, 1, 1, -i, 0, 0, 0, time.UTC).Format(time.RFC1123Z)
		entries += fmt.Sprintf(`<item><title>%d</title>%s<pubDate>%s</item>`, i, more[:6*100], at)
	}
	f = parseText(t, `<rss xmlns:x="x"><channel><title>t</title>`+entries+`</channel></rss>`)
	require.Len(t, f.Items, MaxItemsPerFetch)
	require.Equal(t, "1999", f.Items[MaxItemsPerFetch-1].Title)
}

// The parser is given entries together up to a number of them, of what is in them and of bytes, all of one channel.
func TestTogether(t *testing.T) {
	type entry struct {
		group      int32
		size, long int
	}
	for name, c := range map[string]struct {
		one  entry
		n    int
		want int
	}{
		"few":         {entry{0, 1, 100}, 7, 7},
		"many":        {entry{0, 0, 13}, 5000, maxPartEntries},
		"of elements": {entry{0, maxPart / 4, 13}, 9, 4},
		"over them":   {entry{0, maxPart/4 + 1, 13}, 9, 3},
		"of bytes":    {entry{0, 1, maxPartBytes / 4}, 9, 4},
		"over that":   {entry{0, 1, maxPartBytes/4 + 1}, 9, 3},
		"one alone":   {entry{0, 2 * maxPart, 2 * maxPartBytes}, 9, 1},
	} {
		n, size, long := together(c.n, func(int) (int32, int, int) { return c.one.group, c.one.size, c.one.long })
		require.Equal(t, c.want, n, name)
		require.Equal(t, n*c.one.size, size, name)
		require.Equal(t, n*c.one.long, long, name)
	}
	n, _, _ := together(9, func(i int) (int32, int, int) { return int32(i / 3), 1, 1 })
	require.Equal(t, 3, n, "another channel")
	require.Equal(t, 20_000, maxPart)
	require.Equal(t, 1<<20, maxPartBytes)
}
