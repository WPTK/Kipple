package fetch

import (
	"fmt"
	"net/http"
	"runtime"
	"strings"
	"testing"
	"time"
	"unicode/utf16"

	"github.com/mmcdole/gofeed"
	"github.com/stretchr/testify/require"
)

// The pre-scan does not copy the body to find its type: reading a body of many small tokens allocates a small
// fraction of the body size.
func TestFeedBodyDoesNotCopyTheBody(t *testing.T) {
	skipLargeTest(t)
	body := []byte(`<rss version="2.0"><channel>` + strings.Repeat("<!--"+strings.Repeat("x", 2000)+"-->", 5_000) + `</channel></rss>`)
	require.Greater(t, len(body), 9<<20)
	before := allocated()
	require.NoError(t, scanErr(body))
	require.Less(t, allocated()-before, uint64(2<<20))
}

// scanErr is what feedBody answers for body.
func scanErr(body []byte) error {
	_, _, err := feedBody(body)
	return err
}

func parseErr(body string) error {
	_, err := ParseFeed([]byte(body), ParseOptions{FeedURL: "https://example.com/feed"})
	return err
}

// allocated is the total bytes allocated so far; it only grows.
func allocated() uint64 {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return m.TotalAlloc
}

// An instruction inside the root element is not rewritten by DecodeBody, and the parse refuses it: honouring it would
// convert bytes that are already converted, and each one wraps one more converter round the rest of the document.
func TestRefusesCharsetSwitchInsideTheDocument(t *testing.T) {
	pis := strings.Repeat(`<?xml encoding="windows-1252"?>`, 20)
	text := "<title>" + strings.Repeat("é", 64) + "</title></channel></rss>"
	for name, body := range map[string]string{
		"a stack":    `<rss version="2.0"><channel>` + pis + text,
		"one switch": `<rss version="2.0"><channel><?xml encoding="windows-1252"?>` + text,
	} {
		before := allocated()
		err := parseErr(body)
		require.ErrorIs(t, err, errCharsetSwitch, name)
		require.Less(t, allocated()-before, uint64(8<<20), name)
	}
}

// Every instruction before the root element is rewritten to utf-8 by DecodeBody, as the first one is, so none of them
// converts anything: the document parses, its text unchanged, however many there are.
func TestCharsetInstructionsBeforeTheRootAreRewritten(t *testing.T) {
	pis := strings.Repeat(`<?xml encoding="windows-1252"?>`, 20)
	rss := `<rss version="2.0"><channel><title>` + strings.Repeat("é", 64) + `</title></channel></rss>`
	for name, body := range map[string]string{
		"a stack before the root":    pis + rss,
		"after a declaration":        `<?xml version="1.0" encoding="utf-8"?>` + pis + rss,
		"a comment before it":        "<!-- generated -->\n" + `<?xml version="1.0" encoding="ISO-8859-1"?>` + rss,
		"a doubled header":           `<?xml version="1.0" encoding="UTF-8"?>` + "\n" + `<?xml version="1.0" encoding="ISO-8859-1"?>` + rss,
		"a BOM after whitespace":     "\r\n\xef\xbb\xbf" + `<?xml version="1.0" encoding="ISO-8859-1"?>` + rss,
		"a second label spelled out": `<?xml version="1.0" encoding="utf-8"?><?xml version="1.0" encoding="utf8"?>` + rss,
	} {
		before := allocated()
		f, err := ParseFeed([]byte(body), ParseOptions{FeedURL: "https://example.com/feed"})
		require.NoError(t, err, name)
		require.Equal(t, strings.Repeat("é", 64), f.Title, name)
		require.Less(t, allocated()-before, uint64(8<<20), name)
	}
	// A leading declaration is rewritten by DecodeBody and is not a switch.
	require.NoError(t, parseErr(`<?xml version="1.0" encoding="windows-1252"?><rss version="2.0"><channel><title>caf`+"\xe9"+`</title></channel></rss>`))
	require.NoError(t, parseErr(`<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>t</title></channel></rss>`))
}

// A processing instruction of another target, or an encoding that is not quoted, is not a declaration.
func TestRewritePrologLeavesOtherInstructionsAlone(t *testing.T) {
	for _, in := range []string{
		`<?xml-stylesheet encoding="x"?><rss/>`,
		`<?xml version="1.0" encoding=latin1?><rss/>`,
		`<?xml version="1.0"?><rss/>`,
		`<?xml version="1.0" encoding="utf-8"?><rss/>`,
		`<rss><?xml encoding="x"?></rss>`,
	} {
		require.Equal(t, in, string(rewritePrologCopy(in)), in)
	}
	require.Equal(t, `<!-- a --><?xml encoding="utf-8"?><rss/>`, string(rewritePrologCopy(`<!-- a --><?xml encoding="latin1"?><rss/>`)))
}

// An instruction that opens with "<?>" shares its question mark between the opener and the closer; it has no target and
// is left alone, and so is everything after it.
func TestRewritePrologIgnoresAnInstructionWithoutAnyBody(t *testing.T) {
	for _, in := range []string{`<?>`, `<?>x`, `<?><rss/>`} {
		require.NotPanics(t, func() { require.Equal(t, in, string(rewritePrologCopy(in)), in) })
	}
	require.Equal(t, `<??><?xml encoding="utf-8"?><rss/>`, string(rewritePrologCopy(`<??><?xml encoding="latin1"?><rss/>`)))
}

func rewritePrologCopy(s string) []byte { return rewriteProlog([]byte(s)) }

// Values inside the arrays of a JSON Feed item cost memory like entries do, and they are not entries.
func TestRefusesJSONFeedWithTooManyArrayValues(t *testing.T) {
	doc := func(field string, n int) string {
		return `{"version":"https://jsonfeed.org/version/1.1","title":"t","items":[{"id":"1","` + field + `":[` + strings.Repeat("{},", n-1) + `{}]}]}`
	}
	for _, field := range []string{"attachments", "authors"} {
		err := parseErr(doc(field, MaxElements+1))
		require.Error(t, err, field)
		require.Contains(t, err.Error(), "array values", field)
		require.NoError(t, parseErr(doc(field, 1000)), field)
	}
	tags := `{"version":"https://jsonfeed.org/version/1.1","title":"t","items":[{"id":"1","tags":[` + strings.Repeat(`"a",`, MaxElements) + `"a"]}]}`
	require.Error(t, parseErr(tags))
}

func TestRefusesDocumentWithTooManyAttributes(t *testing.T) {
	var b strings.Builder
	b.WriteString(`<rss version="2.0" xmlns:a="u"><channel><title>t</title>`)
	for range MaxAttributes/1000 + 1 {
		b.WriteString("<a:e")
		for i := range 1000 {
			fmt.Fprintf(&b, ` k%d="v"`, i)
		}
		b.WriteString("/>")
	}
	b.WriteString("</channel></rss>")
	err := parseErr(b.String())
	require.Error(t, err)
	require.Contains(t, err.Error(), "attributes")
}

func TestRefusesNamespaceFlood(t *testing.T) {
	doc := func(decls, depth int) string {
		var b strings.Builder
		b.WriteString(`<rss version="2.0"><channel`)
		for i := range decls {
			fmt.Fprintf(&b, ` xmlns:a%05d="u"`, i)
		}
		b.WriteString("><title>t</title>" + strings.Repeat("<x>", depth) + strings.Repeat("</x>", depth) + "</channel></rss>")
		return b.String()
	}
	err := parseErr(doc(3000, 500))
	require.Error(t, err)
	require.Contains(t, err.Error(), "namespace")
	require.NoError(t, parseErr(doc(MaxNamespaces, 400)))
	// Declarations spread over nested elements count where they are in scope.
	var b strings.Builder
	b.WriteString(`<rss version="2.0"><channel>`)
	for i := range MaxNamespaces + 1 {
		fmt.Fprintf(&b, `<x xmlns:a%d="u">`, i)
	}
	b.WriteString(strings.Repeat("</x>", MaxNamespaces+1) + "</channel></rss>")
	err = parseErr(b.String())
	require.Error(t, err)
	require.Contains(t, err.Error(), "namespace")
	// Each element costs the parser a copy of those in scope: a few, or few elements, are fine.
	many := func(decls, elements int) string {
		return strings.Replace(doc(decls, 0), "</channel>", strings.Repeat("<title/>", elements)+"</channel>", 1)
	}
	start := time.Now()
	err = parseErr(many(MaxNamespaces, maxBindings/MaxNamespaces+1))
	require.ErrorContains(t, err, "namespace declarations in scope of its elements together")
	if !raceEnabled {
		require.Less(t, time.Since(start), 3*time.Second)
	}
	require.NoError(t, parseErr(many(3, 200_000)))
	require.NoError(t, parseErr(many(MaxNamespaces, 10_000)))
}

func TestRefusesDocumentWithTooManyEntries(t *testing.T) {
	rss := func(n int) string {
		return `<rss version="2.0"><channel><title>t</title>` + strings.Repeat("<item/>", n) + `</channel></rss>`
	}
	atom := func(n int) string {
		return `<feed xmlns="http://www.w3.org/2005/Atom"><title>t</title>` + strings.Repeat("<entry/>", n) + `</feed>`
	}
	js := func(n int) string {
		return `{"version":"https://jsonfeed.org/version/1","title":"t","items":[` + strings.Repeat("{},", n-1) + `{}]}`
	}
	for name, mk := range map[string]func(int) string{"rss": rss, "atom": atom, "json": js} {
		err := parseErr(mk(MaxDocumentEntries + 1))
		require.Error(t, err, name)
		require.Contains(t, err.Error(), "entries", name)
		f, err := ParseFeed([]byte(mk(MaxDocumentEntries)), ParseOptions{FeedURL: "https://example.com/feed"})
		require.NoError(t, err, name)
		require.LessOrEqual(t, len(f.Items), MaxItemsPerFetch, name)
	}
	// A repeated "items" key: the longest one counts.
	err := parseErr(`{"version":"https://jsonfeed.org/version/1","items":[` + strings.Repeat("{},", MaxDocumentEntries) + `{}],"items":[{}]}`)
	require.Error(t, err)
	require.Contains(t, err.Error(), "entries")

	// A number too large for a float64 is one to the parser too, in what it does not read.
	const number = `{"x":[1e999,-1e999],"version":"https://jsonfeed.org/version/1.1","items":[{"id":"1","x":1e999}`
	require.ErrorContains(t, parseErr(number+strings.Repeat(",{}", MaxDocumentEntries)+`]}`), "entries")
	require.ErrorContains(t, parseErr(number+`,{"attachments":[{}`+strings.Repeat(",{}", MaxElements)+`]}]}`), "array values")
	f, err := ParseFeed([]byte(number+`]}`), ParseOptions{FeedURL: "https://example.com/feed"})
	require.NoError(t, err)
	require.Len(t, f.Items, 1)
}

func TestRefusesDocumentWithTooManyElements(t *testing.T) {
	err := parseErr(`<rss version="2.0" xmlns:a="u"><channel><title>t</title>` + strings.Repeat("<a:b/>", MaxElements) + `</channel></rss>`)
	require.Error(t, err)
	require.Contains(t, err.Error(), "elements")
}

// A legacy charset grows by up to half once converted: the cap on the converted body is twice the response limit, and
// every byte below 0x80 or in a three-byte character is within it.
func TestRefusesBodyOverTheCapOnceDecoded(t *testing.T) {
	head, tail := `<?xml version="1.0" encoding="windows-1252"?><rss version="2.0"><channel><title>`, `</title></channel></rss>`
	body := head + strings.Repeat("\x80", maxBodyBytes-len(head)-len(tail)) + tail // each byte becomes three
	require.Len(t, body, maxBodyBytes)
	require.ErrorIs(t, parseErr(body), ErrDecodedTooLarge)
	body = head + strings.Repeat("\xe9", maxBodyBytes-len(head)-len(tail)) + tail // each byte becomes two
	require.NoError(t, parseErr(body))
}

// Fetch applies the same cap to the response limit it enforces, so a small limit refuses a small body.
func TestFetchRefusesBodyOverTheCapOnceDecoded(t *testing.T) {
	body := `<?xml version="1.0" encoding="windows-1252"?><rss version="2.0"><channel><title>` + strings.Repeat("\x80", 800) + `</title></channel></rss>`
	srv, _ := feedServer(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/rss+xml")
		_, _ = w.Write([]byte(body))
	})
	require.LessOrEqual(t, len(body), 1024)
	res := doFetch(t, NewClient(ClientOptions{MaxResponseBody: 1024}), snapFor(srv.URL))
	require.Equal(t, ClassTooLarge, res.ErrClass, res.ErrMsg)
	res = doFetch(t, NewClient(ClientOptions{MaxResponseBody: 2048}), snapFor(srv.URL))
	require.NotEqual(t, ClassTooLarge, res.ErrClass, res.ErrMsg)
}

// A JSON document nests no deeper than an XML one may, counting objects as well as arrays: a body of unclosed objects
// far past the limit is refused at the limit, before the rest of it is read, and a feed nested exactly to the limit
// parses.
func TestRefusesJSONNestedTooDeep(t *testing.T) {
	deep := strings.Repeat(`{"":`, 200*MaxNesting)
	start := time.Now()
	err := scanErr([]byte(deep))
	require.ErrorContains(t, err, fmt.Sprintf("deeper than %d levels", MaxNesting))
	require.Less(t, time.Since(start), time.Second)

	// The feed object, its items array and the item are three levels.
	doc := func(depth int) string {
		return `{"version":"https://jsonfeed.org/version/1.1","title":"t","items":[{"id":"1","content_text":"x","_x":` +
			strings.Repeat(`{"a":`, depth-3) + `1` + strings.Repeat(`}`, depth-3) + `}]}`
	}
	require.NoError(t, parseErr(doc(MaxNesting)))
	require.ErrorContains(t, parseErr(doc(MaxNesting+1)), "deeper than")
	arrays := `{"version":"https://jsonfeed.org/version/1.1","items":[{"id":"1","_x":` + strings.Repeat("[", MaxNesting) + strings.Repeat("]", MaxNesting) + `}]}`
	require.ErrorContains(t, parseErr(arrays), "deeper than")
}

// A UTF-16 body without a byte order mark is refused with a plain message, in either byte order: DecodeBody converts
// UTF-16 only from its mark, so the limits above would read such a body's raw bytes, not the text a parser that
// recognises it by its zero bytes would read. With the mark it is converted and parses as before.
func TestRefusesUTF16WithoutByteOrderMark(t *testing.T) {
	doc := `<?xml version="1.0"?><rss version="2.0"><channel><title>Caf` + "\u00e9" + `</title><item><title>a</title><link>https://example.com/a</link></item></channel></rss>`
	le := utf16Bytes(doc, false)
	be := utf16Bytes(doc, true)
	for name, body := range map[string][]byte{
		"le": le, "be": be, "le after blanks": append([]byte(" \n"), le...), "be after blanks": append([]byte("\t"), be...),
	} {
		err := parseErr(string(body))
		require.ErrorIs(t, err, errUTF16WithoutMark, name)
		require.Contains(t, err.Error(), "byte order mark", name)
	}
	f, err := ParseFeed(append([]byte{0xFF, 0xFE}, le...), ParseOptions{FeedURL: "https://example.com/feed"})
	require.NoError(t, err)
	require.Equal(t, "Caf\u00e9", f.Title)
	require.Len(t, f.Items, 1)
	f, err = ParseFeed(append([]byte{0xFE, 0xFF}, be...), ParseOptions{FeedURL: "https://example.com/feed"})
	require.NoError(t, err)
	require.Equal(t, "Caf\u00e9", f.Title)
}

// utf16Bytes is s in UTF-16, without a byte order mark.
func utf16Bytes(s string, bigEndian bool) []byte {
	var out []byte
	for _, u := range utf16.Encode([]rune(s)) {
		if bigEndian {
			out = append(out, byte(u>>8), byte(u))
		} else {
			out = append(out, byte(u), byte(u>>8))
		}
	}
	return out
}

// The limits apply whatever the parser's own type detection makes of a document's first bytes: a control byte before
// the root (which XML does not allow and a parser may drop before it looks for the root) does not take a document past
// them. A document that opens with "{" is scanned as JSON, anything else as XML.
func TestLimitsDoNotDependOnTypeDetection(t *testing.T) {
	items := `<rss version="2.0"><channel><title>t</title>` + strings.Repeat("<item/>", MaxDocumentEntries+1) + `</channel></rss>`
	for _, lead := range []string{"\x01", "\x01\x02 ", "\x1f\x0b"} {
		require.ErrorContains(t, parseErr(lead+items), "entries", "%q", lead)
		require.ErrorContains(t, parseErr(lead+string(deepDoc("rss", MaxNesting+1))), "deeper than", "%q", lead)
		require.ErrorContains(t, parseErr(lead+string(deepDoc("atom", MaxNesting+1))), "deeper than", "%q", lead)
	}
}

// A page that is not a feed still reports as not a feed, also when the scan meets more than it would allow in a feed
// or markup it cannot read: those limits are about what a feed parser builds, and a page that is not a feed is never
// parsed.
func TestPageThatIsNotAFeedReportsAsNotAFeed(t *testing.T) {
	for name, body := range map[string]string{
		"html":          "<!doctype html><html><body><p>hi</p></body></html>",
		"html deep":     "<!doctype html><html><body>" + strings.Repeat("<div>", MaxNesting+5) + "x" + strings.Repeat("</div>", MaxNesting+5) + "</body></html>",
		"html script":   "<html><head><script>if (a < b && c) {}</script></head><body></body></html>",
		"html many":     "<html><body>" + strings.Repeat("<br/>", MaxElements+1) + "</body></html>",
		"control html":  "\x01<html><body>" + strings.Repeat("<div>", MaxNesting+5) + "</body></html>",
		"plain text":    "hello, this is not a feed",
		"text with tag": "a < b and <c",
		"xml not feed":  `<?xml version="1.0"?><urlset>` + strings.Repeat("<url/>", MaxElements+1) + `</urlset>`,
	} {
		err := parseErr(body)
		require.ErrorIs(t, err, gofeed.ErrFeedTypeNotDetected, name)
		if strings.Contains(name, "html") {
			require.ErrorContains(t, err, "got an HTML document, not a feed", name)
		}
	}
	// Deep nesting past the end of the type-detection window of the parser is scanned too.
	pad := `<?xml version="1.0"?><!--` + strings.Repeat("x", 8192) + `-->`
	require.ErrorContains(t, scanErr([]byte(pad+string(deepDoc("rss", MaxNesting+1))[len(`<?xml version="1.0"?>`):])), "deeper than")
}

// The scan and the parser read the same bytes: a noncharacter inside the end of an instruction or a comment, which the
// parser drops, does not make the scan read past a document that is over a limit, on to a small one behind it.
func TestScanReadsWhatTheParserReads(t *testing.T) {
	skipLargeTest(t)
	items := func(n int) string {
		return `<rss version="2.0"><channel><title>t</title>` + strings.Repeat("<item/>", n) + `</channel></rss>`
	}
	over := items(MaxDocumentEntries + 5)
	for name, lead := range map[string][2]string{
		"instruction U+FFFE": {"<?x ?\uFFFE>", "<?y ?>"},
		"instruction U+FFFF": {"<?x ?\uFFFF>", "<?y ?>"},
		"comment U+FFFE":     {"<!-- -\uFFFE->", "<!-- -->"},
		"comment U+FFFF":     {"<!-- --\uFFFF>", "<!-- -->"},
	} {
		require.ErrorContains(t, parseErr(lead[0]+over+lead[1]+items(1)), "entries", name)
	}
	// Inside the root element as well, where the parser goes on reading.
	inside := `<rss version="2.0"><channel><title>t</title><?x ?` + "\uFFFE" + `>` + strings.Repeat("<item/>", MaxDocumentEntries+5) + `<?y ?></channel></rss>`
	require.ErrorContains(t, parseErr(inside), "entries")
	// A noncharacter in text is dropped, as the parser drops it, and the document reads as before.
	f, err := ParseFeed([]byte(`<rss version="2.0"><channel><title>a`+"\uFFFE"+`b</title><item><title>c`+"\uFFFF"+`d</title></item></channel></rss>`), ParseOptions{})
	require.NoError(t, err)
	require.Equal(t, "ab", f.Title)
	require.Equal(t, "cd", f.Items[0].Title)
}

// Text before the root is not a feed, and a comment, a declaration or a doctype before it, of any length, is no part of
// what the parser reads.
func TestWhatMayComeBeforeTheRoot(t *testing.T) {
	rss := `<rss version="2.0"><channel><title>t</title><item><title>a</title></item></channel></rss>`
	for name, lead := range map[string]string{
		"text": "x", "text after a comment": "<!-- c -->x", "text after a declaration": `<?xml version="1.0"?> x `,
	} {
		require.ErrorIs(t, parseErr(lead+rss), errNotAFeed, name)
	}
	for name, lead := range map[string]string{
		"blanks":         " \r\n\t",
		"a long comment": "<!--" + strings.Repeat("x", 100_000) + "-->",
		"a doctype":      `<!DOCTYPE rss [<!ENTITY nbsp "&#160;"><!-- ' --><!ENTITY hearts "&#9829;">]>`,
		"all of them":    `<?xml version="1.0"?><!-- a --><!DOCTYPE rss><?xml-stylesheet href="a>b"?>` + "\n",
	} {
		require.NoError(t, parseErr(lead+rss), name)
	}
}
