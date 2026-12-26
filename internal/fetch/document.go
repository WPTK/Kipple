package fetch

import (
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/mmcdole/gofeed"
	gatom "github.com/mmcdole/gofeed/atom"
	gjson "github.com/mmcdole/gofeed/json"

	"github.com/WPTK/kipple/internal/feedurl"
	"github.com/WPTK/kipple/internal/pace"
)

// The parser is given a large document a few entries at a time, and never anything it would build a page tree of or
// repeat a long address for. document is what scanXML found out about where the entries are.

// maxBuilt is the most elements and attributes the parser is asked to build things of at once. It spends up to a
// kilobyte on each, so this is what bounds its memory, whatever the document holds. An entry with more loses what is
// past it.
const (
	maxBuilt = 20_000
	// maxPartLinks is the most that resolving addresses may add to what the parser is given at once.
	maxPartLinks = 16 << 20
)

// maxPart and maxPartBytes are the elements and attributes, and the bytes, of the entries the parser is given at once,
// unless one alone has more. A document within both, with no more entries than Kipple keeps, is given to it whole.
// Tests make them small.
var maxPart, maxPartBytes = maxBuilt, 1 << 20

// kind is what the parser does with an element.
type kind uint8

const (
	holder  kind = iota // reads its children one by one: a feed, a channel, an entry, an Atom source
	person              // the same, whatever namespace its children are in: an author, an image
	text                // takes what is inside as text, or passes over it
	foreign             // keeps it and everything in it: an extension
)

type span struct{ from, to int32 }

// entry is where an entry is in the document. to is before the end tag when that tag is another element's.
type entry struct {
	span
	size  int32  // the elements and attributes the parser would build things of
	group int32  // the channel it is in (document.groups)
	inner int32  // where its start tag ends
	dates span   // its dates, in document.dates
	odd   bool   // it or one of its dates lacks an end tag
	close []byte // ends it and what is open in it, when it has no end tag of its own
}

// document is a feed as the scan read it: XML from its root element on (scanXML), or JSON (checkJSON).
type document struct {
	body    []byte
	atom    bool
	json    bool
	lists   []span  // the inside of a JSON Feed's items array. The key may repeat: entries are the last one's.
	bases   bool    // some element has an xml:base
	html    bool    // some Atom text is HTML, which the parser is not told, or has a type it is given without its parameters
	size    int     // elements and attributes in all
	space   string  // the root's namespace
	own     bool    // the parser takes that for RSS's own
	named   bool    // a prefix other than content stands for the namespace "content" somewhere
	root    []byte  // its start tag as every part has it (outerTag)
	channel []byte  // the last channel's
	groups  int32   // the channels there are
	all     []entry // in the order of the document
	entries []entry // as the parser lists them
	dates   []date  // the elements of the entries that hold their dates
	odd     int     // the dates in no usual form

	// gaps, in the order of the document, are what no parser is given: the rest of a text too long to be read whole, and
	// what is no date in an element that holds one. closers, by where a gap starts, end what is open there.
	gaps    []span
	closers map[int32][]byte
}

// date is an element that holds a date, and the elements and attributes the parser would build things of for it.
type date struct {
	span
	size int32
}

// Every token of a document is in memory several times over while it is read, by the parser too, and beside the articles
// made so far. So a document with one longer than this is written again without what is past it (shorten): a text or an
// attribute at maxTextSource, and a comment or instruction, which nothing reads, at maxNote.
//
// maxNamespace is the longest namespace read as it is written. The parser compares the namespaces in scope for every
// element, and those of real feeds are under a hundred bytes.
const (
	maxNote      = 64 << 10
	maxNamespace = 256
)

// errLongToken says that a document has one longer.
var errLongToken = errors.New("document has a token too long to be read as it is")

// tooLong reports whether shorten writes a token again. raw is how the document has it.
func tooLong(tok xml.Token, raw []byte) bool {
	switch t := tok.(type) {
	case xml.StartElement:
		if len(raw) > maxTextSource {
			if _, attrs := rawTag(raw); slices.ContainsFunc(attrs, func(a rawAttr) bool { return len(a.all) > maxTextSource }) {
				return true
			}
		}
		return slices.ContainsFunc(t.Attr, longNamespace)
	case xml.CharData:
		return len(raw) > maxTextSource
	case xml.Comment, xml.ProcInst, xml.Directive:
		return len(raw) > maxNote
	}
	return false
}

func longNamespace(a xml.Attr) bool { return declaresNamespace(a) && len(a.Value) > maxNamespace }

// Dates. The parser tries one it cannot read as every form it knows, a hundred and fifty of them. So it is given no
// text longer than any date, and of those in none of the usual forms (usualDate) the first maxOddDates of a document.
const (
	maxDateLen  = 256
	maxOddDates = 20_000
)

// maxKeywords is how much of an element of keywords is read. The parser makes a list of them, and Kipple keeps
// MaxCategories.
const maxKeywords = 16 << 10

// rssSpaces and atomSpaces are the namespaces the parser reads as the format's own.
var (
	rssSpaces = map[string]bool{"": true, "rss": true, "rdf": true, "http://www.w3.org/1999/02/22-rdf-syntax-ns#": true,
		"http://purl.org/rss/1.0/": true, "http://channel.netscape.com/rdf/simple/0.9/": true, "http://my.netscape.com/rdf/simple/0.9/": true}
	atomSpaces = map[string]bool{"": true, "http://www.w3.org/2005/Atom": true, "http://purl.org/atom/ns#": true}
	dateNames  = map[string]bool{"pubdate": true, "date": true, "published": true, "updated": true, "issued": true, "modified": true}
)

// usualDate reports a date in one of the forms nearly every feed writes, which the parser reads at once.
func usualDate(b []byte) bool {
	form := time.RFC3339
	if len(b) > 0 && isASCIILetter(b[0]) {
		if form = "Mon, 2 Jan 2006 15:04:05 MST"; b[len(b)-1] >= '0' && b[len(b)-1] <= '9' {
			form = "Mon, 2 Jan 2006 15:04:05 -0700"
		}
	}
	_, err := time.Parse(form, string(b))
	return err == nil
}

// checkDate leaves out the content of an element that holds a date when it is none, or one too many.
func (d *document) checkDate(from, to int64) {
	text := bytes.TrimSpace(d.body[from:to])
	if len(text) == 0 {
		return
	}
	if len(text) <= maxDateLen {
		if usualDate(text) {
			return
		}
		if d.odd++; d.odd <= maxOddDates {
			return
		}
	}
	for n := len(d.gaps); n > 0 && d.gaps[n-1].from >= int32(from); n-- {
		delete(d.closers, d.gaps[n-1].from)
		d.gaps = d.gaps[:n-1]
	}
	d.gaps = append(d.gaps, span{int32(from), int32(to)})
}

// native reports whether the parser reads an element of this namespace as the format's own.
func (d *document) native(space string) bool {
	if space = strings.TrimSpace(space); d.atom {
		return atomSpaces[space]
	}
	return rssSpaces[space] || d.own && space == d.space
}

// ownRoot reports whether the parser takes the namespace of an <rss> element for RSS's own, which it does unless it
// knows it as an extension's. The parser is asked: its list is long, and its own.
func ownRoot(space string) bool {
	var b strings.Builder
	b.WriteString(`<rss xmlns="`)
	_ = xml.EscapeText(&b, []byte(space))
	b.WriteString(`"><channel><title>x</title></channel></rss>`)
	f, err := parsePart([]byte(b.String()))
	return err == nil && f.Title == "x"
}

// kindOf is what the parser does with an element of this name and namespace inside one of kind in, at a depth.
func (d *document) kindOf(in kind, inName, name, space string, depth int) kind {
	switch in {
	case person, text:
		return text
	case foreign:
		return foreign
	}
	if !d.native(space) {
		if !d.atom && (depth == 1 || name == "encoded" && inName == "item" && d.isContent(space)) {
			return text
		}
		return foreign
	}
	if d.atom {
		switch name {
		case "entry":
			if depth == 1 {
				return holder
			}
		case "source":
			if inName == "entry" {
				return holder
			}
		case "author", "contributor":
			return person
		}
		return text
	}
	switch name {
	case "channel":
		if depth == 1 {
			return holder
		}
	case "item":
		if depth == 1 || inName == "channel" {
			return holder
		}
	case "image", "textinput":
		if inName != "item" {
			return person
		}
	}
	return text
}

// isContent reports whether the parser takes an <encoded> of this namespace for an entry's text. A prefix nobody declared
// is a namespace of that name. The parser goes by the prefix of a namespace it does not know, so "content" is one of an
// extension where another prefix stands for it.
func (d *document) isContent(space string) bool {
	space = strings.TrimSpace(space)
	return space == "http://purl.org/rss/1.0/modules/content/" || space == "content" && !d.named
}

// walker reads the elements of a document with a decoder set up as the parser's, and tells where they are.
type walker struct {
	d        *xml.Decoder
	tags     *onlyTags
	from, to int64 // the bytes of the last token
	endTag   int64 // where the last end tag there was starts
}

func newWalker(r io.Reader) *walker {
	w := &walker{d: xml.NewDecoder(r), tags: &onlyTags{}}
	w.d.Strict = false
	// It refuses the document where the parser's would change charset.
	w.d.CharsetReader = refuseCharset
	w.d.Entity = xml.HTMLEntity
	return w
}

// newTagWalker is for a document that scanXML has read to its end: only the tags are looked at again.
func newTagWalker(b []byte) *walker {
	tags := &onlyTags{Reader: bytes.NewReader(b), b: b}
	w := newWalker(tags)
	w.tags = tags
	return w
}

func (w *walker) next() (xml.Token, error) {
	w.tags.start = true
	at, passed := w.to, w.tags.passed
	tok, err := w.d.Token()
	w.from = at + w.tags.passed - passed
	w.to = w.d.InputOffset() + w.tags.passed
	if w.tags.b != nil {
		pace.Read(int(w.to - at))
	}
	if _, end := tok.(xml.EndElement); end && w.to > w.from {
		w.endTag = w.from
	}
	return tok, err
}

// onlyTags passes over the text, CDATA and comments between the tags, unless all is set.
type onlyTags struct {
	*bytes.Reader
	b      []byte
	start  bool // the next byte that is read is a token's first
	all    bool
	passed int64
}

func (o *onlyTags) ReadByte() (byte, error) {
	if o.start && !o.all {
		at := len(o.b) - o.Len()
		to := at + markupIn(o.b[at:])
		o.passed += int64(to - at)
		_, _ = o.Seek(int64(to), io.SeekStart)
	}
	o.start = false
	return o.Reader.ReadByte()
}

// markupIn is where the first tag or instruction is in b.
func markupIn(b []byte) int {
	for at := 0; ; {
		n := bytes.IndexByte(b[at:], '<')
		if n < 0 {
			return len(b)
		}
		at += n
		var end string
		switch {
		case bytes.HasPrefix(b[at:], []byte("<![CDATA[")):
			end = "]]>"
		case bytes.HasPrefix(b[at:], []byte("<!--")):
			at += len("<!--")
			end = "-->"
		default:
			return at
		}
		if n = bytes.Index(b[at:], []byte(end)); n < 0 {
			return len(b)
		}
		at += n + len(end)
	}
}

// ends is where the content of the element that just ended ends, and where the element does. inner is where its content
// starts. One end tag ends every element left open inside its own, one token each: only the last of them has it, and the
// others end where it starts.
func (w *walker) ends(body []byte, tag, inner int64) (content, end int64, own bool) {
	if w.to == w.from && w.to == inner && inner >= 2 && body[inner-2] == '/' { // <a/>
		return inner, inner, true
	}
	if w.endTag >= inner && bytes.Equal(rawName(body[w.endTag+2:w.to]), rawName(body[tag+1:inner])) {
		return w.endTag, w.to, true
	}
	return max(w.endTag, inner), max(w.endTag, inner), false
}

// rawName is the name at the start of a tag, after its "<" or "</".
func rawName(tag []byte) []byte {
	n := 0
	for n < len(tag) && (tag[n] >= 0x80 || nameByte[tag[n]]) {
		n++
	}
	return tag[:n]
}

var nameByte = func() (t [256]bool) {
	for _, c := range []byte("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_:.-") {
		t[c] = true
	}
	return t
}()

type openElement struct {
	name    string
	kind    kind
	from    int64 // where its start tag starts
	inner   int64 // and ends
	scope   int   // namespace declarations in scope
	base    baseURL
	written bool // a text the parser takes as written, or a tag in one
	html    bool // an Atom text in HTML
	inline  bool // XHTML as elements
	escaped bool // XHTML escaped, which is HTML
	mode    string
	href    string
	group   int32
	date    bool // it holds a date
}

// scanXML is feedBody's XML scan. root is the local name of the document's first element, "" before one is read. Text
// before it other than whitespace is not a feed.
func scanXML(body []byte) (doc *document, root string, err error) {
	w := newWalker(pace.NewReader(&tagGuard{r: bytes.NewReader(body)}))
	doc = &document{body: body, closers: map[int32][]byte{}}
	var open []openElement
	var cur *entry
	dateAt, dateSize := -1, int32(0) // the place in open of the date of an entry, and the entry's size before it
	elements, count, attrs, bindings := 0, 0, 0, 0
	var unclosed []byte                // end tags for the elements the last end tag ended without being theirs
	leaf, longest := -1, maxTextSource // the place in open of the element whose text the parser takes, and what it is read to
	cutting := false                   // the rest of that text is left out
	var at int64
	for {
		tok, err := w.next()
		if err == io.EOF {
			return doc, root, nil
		}
		if err != nil {
			return nil, root, err
		}
		if tooLong(tok, body[w.from:w.to]) {
			if t, ok := tok.(xml.StartElement); ok && root == "" {
				root = t.Name.Local
			}
			return nil, root, errLongToken
		}
		switch t := tok.(type) {
		case xml.StartElement:
			if len(open) == MaxNesting {
				return nil, root, errTooDeep
			}
			if elements++; elements > MaxElements {
				return nil, root, fmt.Errorf("document has more than %d elements", MaxElements)
			}
			name := strings.ToLower(t.Name.Local)
			if name == "item" || name == "entry" {
				if count++; count > MaxDocumentEntries {
					return nil, root, fmt.Errorf("document has more than %d entries", MaxDocumentEntries)
				}
			}
			if attrs += len(t.Attr); attrs > MaxAttributes {
				return nil, root, fmt.Errorf("document has more than %d attributes", MaxAttributes)
			}
			if len(open) == 0 {
				root = t.Name.Local
			}
			n := 0
			// A prefix declared again is counted again, though gofeed keeps one binding per prefix: that over-counts, and
			// only a document that repeats declarations on dozens of nested elements is refused for it.
			for _, a := range t.Attr {
				if declaresNamespace(a) {
					n++
					doc.named = doc.named || a.Name.Local != "content" && a.Name.Space != "" && strings.TrimSpace(a.Value) == "content"
				}
				doc.bases = doc.bases || a.Name.Local == "base" && a.Name.Space == xmlNS
			}
			e := openElement{name: name, from: w.from - at, inner: w.to - at}
			if len(open) > 0 {
				p := &open[len(open)-1]
				n += p.scope
				e.group = p.group
				e.kind = doc.kindOf(p.kind, p.name, name, t.Name.Space, len(open))
				before := int32(0)
				if cur != nil {
					before = cur.size
				}
				if p.kind != text {
					doc.size += 1 + len(t.Attr)
					if cur != nil {
						cur.size += int32(1 + len(t.Attr))
					}
				}
				if doc.atom && e.kind == text && p.kind != text && name != "link" && !doc.html {
					inline, html, _, _ := htmlType(t.Attr)
					_, long := shortType(t.Attr)
					doc.html = inline || html || long
				}
				if e.kind == holder {
					switch name {
					case "channel":
						doc.groups++
						e.group, doc.channel = doc.groups, outerTag(body[w.from:w.to], t.Attr)
					case "item", "entry":
						doc.all = append(doc.all, entry{span: span{from: int32(e.from)}, inner: int32(e.inner), group: e.group,
							size: int32(1 + len(t.Attr)), dates: span{from: int32(len(doc.dates))}})
						cur = &doc.all[len(doc.all)-1]
					}
				} else if p.kind == holder {
					e.date = dateNames[name] || name == "lastbuilddate"
					if cur != nil && (p.name == "item" || p.name == "entry") && dateNames[name] {
						dateAt, dateSize = len(open), before
					}
					if leaf < 0 && name == "keywords" {
						leaf, longest = len(open), maxKeywords
					}
				}
			} else {
				at = w.from
				doc.body = body[at:]
				doc.atom, doc.space = name == "feed", strings.TrimSpace(t.Name.Space)
				doc.own = !doc.atom && ownRoot(doc.space)
				e.from, e.inner = 0, w.to-at
				doc.root = outerTag(body[w.from:w.to], t.Attr)
			}
			if n > MaxNamespaces {
				return nil, root, fmt.Errorf("document has more than %d namespace declarations in scope", MaxNamespaces)
			}
			if bindings += n; bindings > maxBindings {
				return nil, root, fmt.Errorf("document has more than %d namespace declarations in scope of its elements together", maxBindings)
			}
			e.scope = n
			if leaf < 0 && e.kind == text {
				leaf, longest = len(open), maxTextSource
			}
			open = append(open, e)
		case xml.CharData:
			if root == "" {
				if len(bytes.TrimSpace(t)) > 0 {
					return nil, "", errNotAFeed
				}
				continue
			}
			if leaf < 0 || cutting || w.to-at-open[leaf].inner <= int64(longest) {
				continue
			}
			g, close := gapIn(doc.body, open[leaf].inner+int64(longest), w.from-at, w.to-at)
			for i := len(open) - 1; i > leaf; i-- {
				close = appendEnd(close, doc.body[open[i].from:])
			}
			doc.gaps = append(doc.gaps, g)
			doc.closers[g.from], cutting = close, true
		case xml.EndElement:
			e := open[len(open)-1]
			open = open[:len(open)-1]
			content, end, own := w.ends(body, e.from+at, e.inner+at)
			if w.to > w.from {
				unclosed = unclosed[:0]
			}
			if !own {
				unclosed = appendEnd(unclosed, doc.body[e.from:])
			}
			if leaf == len(open) {
				leaf = -1
				if cutting {
					cutting = false
					doc.gaps[len(doc.gaps)-1].to = int32(content - at)
				}
			}
			if e.date {
				doc.checkDate(e.inner, content-at)
			}
			if cur != nil && e.kind == holder && (e.name == "item" || e.name == "entry") {
				cur.to, cur.dates.to = int32(end-at), int32(len(doc.dates))
				if !own {
					cur.odd, cur.close = true, bytes.Clone(unclosed)
				}
				cur = nil
			} else if dateAt == len(open) {
				cur.odd = cur.odd || !own
				doc.dates = append(doc.dates, date{span{int32(e.from), int32(end - at)}, cur.size - dateSize})
				dateAt = -1
			}
			if len(open) == 0 {
				doc.body = body[at:]
				doc.order()
				return doc, root, nil
			}
		}
	}
}

func declaresNamespace(a xml.Attr) bool {
	return a.Name.Space == "xmlns" || a.Name.Space == "" && a.Name.Local == "xmlns"
}

// shorten writes a document again without what is past the longest token there may be. A namespace becomes a short one
// made from it, equal ones alike, so that the elements in it are told apart from others as before. It works in place, as
// cleanXML does.
func shorten(body []byte) []byte {
	w := newWalker(pace.NewReader(&tagGuard{r: bytes.NewReader(body)}))
	out, done := body[:0], int64(0)
	upTo := func(at, to int64) {
		out = append(out, body[done:at]...)
		done = to
	}
	for {
		tok, err := w.next()
		if err != nil {
			break // the scan says so
		}
		if !tooLong(tok, body[w.from:w.to]) {
			continue
		}
		const most = maxTextSource - len("]]>") // with what ends it
		t, ok := tok.(xml.StartElement)
		if _, text := tok.(xml.CharData); text {
			g, close := gapIn(body, w.from+int64(most), w.from, w.to)
			upTo(int64(g.from), int64(g.to))
			out = append(out, close...)
		} else if !ok {
			upTo(w.from, w.to)
			out = append(out, "<!---->"...) // the texts beside it stay two
		}
		if !ok {
			continue
		}
		_, attrs := rawTag(body[w.from:w.to])
		for i, a := range attrs {
			from, to := w.from+int64(a.from), w.from+int64(a.from+len(a.all))
			switch {
			case longNamespace(t.Attr[i]):
				name := H(t.Attr[i].Value)
				upTo(from+int64(len(a.name)), to)
				out = append(append(append(out, `="urn:`...), name...), '"')
			case len(a.all) > maxTextSource:
				g, _ := gapIn(body, from+int64(most), from, to)
				upTo(int64(g.from), to-1) // up to its closing quote, which one this long has
			}
		}
	}
	upTo(int64(len(body)), 0)
	for i := len(out); i < len(body); i++ {
		body[i] = ' '
	}
	return out
}

// order lists the entries as the parser does: it reads an RSS document with several channels as its last one, and the
// items outside any come after that one's.
func (d *document) order() {
	d.entries = d.all
	if d.groups == 0 {
		return
	}
	d.entries = make([]entry, 0, len(d.all))
	for _, group := range []int32{d.groups, 0} {
		for _, e := range d.all {
			if e.group == group {
				d.entries = append(d.entries, e)
			}
		}
	}
}

// whole reports whether the parser may have the document at once.
func (d *document) whole() bool {
	return len(d.gaps) == 0 && d.size <= maxPart && len(d.entries) <= MaxItemsPerFetch && (len(d.body) <= maxPartBytes || len(d.all) <= 1)
}

// gapIn is the part past at of a run of text, from..to, and what ends the text there. It splits no character and no
// reference.
func gapIn(body []byte, at, from, to int64) (g span, close []byte) {
	at = max(at, from)
	if bytes.HasPrefix(body[from:to], []byte("<![CDATA[")) {
		at = max(at, from+int64(len("<![CDATA[")))
		close = []byte("]]>")
	} else if i := bytes.LastIndexByte(body[max(from, at-maxReference):at], '&'); i >= 0 {
		at = max(from, at-maxReference) + int64(i)
	}
	for at > from && !utf8.RuneStart(body[at]) {
		at--
	}
	return span{int32(at), int32(to)}, close
}

// maxReference is longer than any character reference.
const maxReference = 40

// longString is a gap for what is past maxTextSource of a JSON string, the inside of which is from..to. It splits no
// character and no escape.
func longString(body []byte, from, to int64) (g span, ok bool) {
	if to-from <= maxTextSource {
		return g, false
	}
	at := from
	for at-from < maxTextSource {
		switch {
		case body[at] != '\\':
			at++
		case body[at+1] == 'u':
			at += 6
		default:
			at += 2
		}
	}
	for at < to && !utf8.RuneStart(body[at]) {
		at++
	}
	return span{int32(at), int32(to)}, at < to
}

// appendSpan adds the bytes of a span, but for the gaps in it.
func (d *document) appendSpan(out []byte, s span) []byte {
	i := sort.Search(len(d.gaps), func(i int) bool { return d.gaps[i].from >= s.from })
	for ; i < len(d.gaps) && d.gaps[i].from < s.to; i++ {
		g := d.gaps[i]
		out = append(append(out, d.body[s.from:g.from]...), d.closers[g.from]...)
		s.from = g.to
	}
	return append(out, d.body[s.from:s.to]...)
}

// appendEnd adds the end tag of the element whose start tag tag starts with.
func appendEnd(out, tag []byte) []byte {
	return append(append(append(out, "</"...), rawName(tag[1:])...), '>')
}

// wrap puts entries, which write adds, inside the start tags of their group. size is about what they take.
func (d *document) wrap(group int32, size int, write func(out []byte) []byte) []byte {
	if d.json { // each closed by a comma
		out := write(append(make([]byte, 0, size+16), `{"items":[`...))
		return append(bytes.TrimSuffix(out, []byte(",")), "]}"...)
	}
	out := append(make([]byte, 0, size+2*len(d.root)+2*len(d.channel)), d.root...)
	if group > 0 {
		out = append(out, d.channel...)
	}
	out = write(out)
	if group > 0 {
		out = appendEnd(out, d.channel)
	}
	return appendEnd(out, d.root)
}

// outerTag is a start tag with only what matters to the elements inside, as it is written around every part: the
// namespaces, and the xml:base that counts, the first. One longer than any address is replaced by one no more use, and
// still too long.
func outerTag(tag []byte, attrs []xml.Attr) []byte {
	name, raw := rawTag(tag)
	if len(raw) != len(attrs) {
		attrs = nil // cannot be (prepared.tag)
	}
	out := append([]byte{'<'}, name...)
	based := false
	for i, a := range attrs {
		name, v := []byte("xml:base"), a.Value
		switch {
		case declaresNamespace(a):
			name = raw[i].name // as written: where a prefix q stands for "xmlns", q:a="b" declares nothing, and xmlns:a="b" would
		case based || a.Name.Space != xmlNS || a.Name.Local != "base":
			continue
		default:
			if based = true; len(v) > feedurl.MaxLen {
				v = "urn:" + strings.Repeat("x", feedurl.MaxLen)
			}
		}
		out = append(append(append(out, ' '), name...), `="`...)
		out = append(appendEscaped(out, v), '"')
	}
	return append(out, '>')
}

// appendEntry adds an entry as the document has it, closed.
func (d *document) appendEntry(out []byte, e entry) []byte {
	return append(d.appendSpan(out, e.span), e.close...)
}

// head is the document without its entries.
func (d *document) head() []byte {
	out, from := make([]byte, 0, 4096), int32(0)
	if d.json {
		for _, l := range d.lists {
			out, from = d.appendSpan(out, span{from, l.from}), l.to
		}
	} else {
		for _, e := range d.all {
			out, from = d.appendSpan(out, span{from, e.from}), e.to
		}
	}
	return d.appendSpan(out, span{from, int32(len(d.body))})
}

// parts gives the parser the document, whole or in parts, and hands on what it makes of each: first of the feed itself,
// then of the entries at the positions keep, all when nil. An entry longer than maxPartBytes comes before the others,
// while no article is kept beside what is made of it: part.at says which is which.
func (d *document) parts(keep []int, room *int, each func(p part) error) error {
	if d.whole() {
		return d.parse(d.body, d.size, room, each)
	}
	if err := d.parse(d.head(), d.size, room, each); err != nil {
		return err
	}
	if keep == nil {
		keep = make([]int, len(d.entries))
		for i := range keep {
			keep[i] = i
		}
	}
	type run struct{ from, to, size, long int }
	var runs []run
	for from := 0; from < len(keep); {
		n, size, long := together(len(keep)-from, func(i int) (int32, int, int) {
			e := d.entries[keep[from+i]]
			return e.group, int(e.size), int(e.to - e.from)
		})
		runs = append(runs, run{from, from + n, size, long})
		from += n
	}
	slices.SortStableFunc(runs, func(a, b run) int { return max(b.long, maxPartBytes) - max(a.long, maxPartBytes) })
	for _, r := range runs {
		b := d.wrap(d.entries[keep[r.from]].group, r.long, func(out []byte) []byte {
			for _, i := range keep[r.from:r.to] {
				out = d.appendEntry(out, d.entries[i])
			}
			return out
		})
		if err := d.parse(b, r.size, room, func(p part) error { p.at = r.from; return each(p) }); err != nil {
			return err
		}
	}
	return nil
}

// maxPartEntries is the most entries the parser is given at once: it spends some kilobytes on an empty one.
const maxPartEntries = 500

// together is how many of n entries go to the parser at once, one at least, and the elements and attributes and the
// bytes in them. of is the group and the same of one.
func together(n int, of func(i int) (group int32, size, long int)) (count, size, long int) {
	group, size, long := of(0)
	for i := 1; i < n; i++ {
		g, s, l := of(i)
		if i == maxPartEntries || g != group || size+s > maxPart || long+l > maxPartBytes {
			return i, size, long
		}
		size, long = size+s, long+l
	}
	return n, size, long
}

// dated reports whether an entry can be cut to its dates: nothing says what they are inside when it, or one, is left open.
func (e entry) dated() bool { return !e.odd && e.inner != e.to }

// newest are the positions of the entries one fetch keeps, by their dates, which the parser reads: it is given the
// entries with nothing else in them.
func (d *document) newest(room *int, pick func(dates []*time.Time) []int) ([]int, error) {
	dates := make([]*time.Time, 0, len(d.entries))
	for left := d.entries; len(left) > 0; {
		n, size, long := together(len(left), func(i int) (int32, int, int) {
			e := left[i]
			if !e.dated() {
				return e.group, int(e.size), int(e.to - e.from)
			}
			size, long := 0, int(e.inner-e.from)
			for _, t := range d.dates[e.dates.from:e.dates.to] {
				size, long = size+int(t.size), long+int(t.to-t.from)
			}
			return e.group, size, long
		})
		b := d.wrap(left[0].group, long, func(out []byte) []byte {
			for _, e := range left[:n] {
				if !e.dated() {
					out = d.appendEntry(out, e)
					continue
				}
				tag := d.body[e.from:e.inner]
				out = append(out, tag...)
				for _, t := range d.dates[e.dates.from:e.dates.to] {
					out = d.appendSpan(out, t.span)
				}
				out = appendEnd(out, tag)
			}
			return out
		})
		if err := d.parse(b, size, room, func(p part) error {
			for i := range n {
				var t *time.Time
				if len(p.gf.Items) == n && p.gf.Items[i] != nil {
					t = firstTime(p.gf.Items[i].PublishedParsed, p.gf.Items[i].UpdatedParsed)
				}
				dates = append(dates, t)
			}
			return nil
		}); err != nil {
			return nil, err
		}
		left = left[n:]
	}
	return pick(dates), nil
}

func parsePart(b []byte) (*gofeed.Feed, error) {
	fp := gofeed.NewParser()
	fp.KeepOriginalFeed = true
	// The default RSS translator runs a full HTML parse per item to find an
	// image; we do our own pick (with tracker filtering and the base chain).
	fp.RSSTranslator = &gofeed.DefaultRSSTranslator{DisableContentImageScan: true}
	fp.AtomTranslator, fp.JSONTranslator = atomTranslator{}, jsonTranslator{}
	return fp.Parse(pace.NewReader(bytes.NewReader(b)))
}

// atomTranslator and jsonTranslator are the parser's, not told of the feed's own authors. It copies all of them into every
// entry that names none, so a thousand of each would be a million, and Kipple does not read them.
type (
	atomTranslator struct{ gofeed.DefaultAtomTranslator }
	jsonTranslator struct{ gofeed.DefaultJSONTranslator }
)

func (t atomTranslator) Translate(feed any) (*gofeed.Feed, error) {
	f := *feed.(*gatom.Feed)
	f.Authors = nil
	return t.DefaultAtomTranslator.Translate(&f)
}

func (t jsonTranslator) Translate(feed any) (*gofeed.Feed, error) {
	f := *feed.(*gjson.Feed)
	f.Author, f.Authors = nil, nil
	return t.DefaultJSONTranslator.Translate(&f)
}

// part is what the parser made of a part of the document, and the texts it was not told of.
type part struct {
	gf   *gofeed.Feed
	held []heldText
	room *int
	at   int // the place of its first entry among those that are read
}

// parse gives the parser a part of the document and hands on what it makes of it.
func (d *document) parse(b []byte, size int, room *int, each func(p part) error) error {
	p := part{room: room}
	if !d.json && (d.bases || d.html || size > maxBuilt) {
		own := min(*room, maxPartLinks)
		*room -= own
		var err error
		b, p.held, err = d.prepare(b, &own)
		if *room += own; err != nil {
			return err
		}
	}
	var err error
	if p.gf, err = parsePart(b); err != nil {
		return err
	}
	p.fill()
	return each(p)
}
