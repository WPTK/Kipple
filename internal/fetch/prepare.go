package fetch

import (
	"bytes"
	"crypto/rand"
	"encoding/xml"
	"io"
	"mime"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"unicode"

	"github.com/mmcdole/gofeed"
	gatom "github.com/mmcdole/gofeed/atom"
	grss "github.com/mmcdole/gofeed/rss"
	xhtml "golang.org/x/net/html"

	"github.com/WPTK/kipple/internal/feedurl"
	"github.com/WPTK/kipple/internal/pace"
	"github.com/WPTK/kipple/internal/sanitize"
)

// The parser resolves addresses against xml:base and, to do that in an Atom text of HTML, builds a page tree of it. Both
// can cost it hundreds of times the document's size. So it is never shown an xml:base, nor told that a text is HTML
// or XHTML: prepare takes them out of what it is given, and Kipple does that work itself, in one pass over the text,
// counting what it adds as it adds it.

// baseURL is the xml:base in scope at an element, nil for none, and n its length written out. lost: there is one that is
// longer than any address Kipple keeps, so a relative address under it is dropped, never resolved against another.
type baseURL struct {
	u    *url.URL
	n    int
	lost bool
}

// resolve is address v as an element under the base gives it, ok false when it is relative and stays unresolved: it is
// longer than any address, or room, what addresses may still add to the document, is spent. v is trimmed as the parser
// trims it.
func (b baseURL) resolve(v string, room *int) (out string, ok bool) {
	v = strings.Trim(v, xmlSpace)
	if b.u == nil && !b.lost {
		return v, true
	}
	if len(v) > sanitize.MaxAddress {
		return v, hasScheme(v)
	}
	u, err := url.Parse(v)
	if err != nil {
		return v, true // no address: nothing takes it for one
	}
	if u.Scheme != "" {
		out = new(url.URL).ResolveReference(u).String()
		if grows := len(xhtml.EscapeString(out)) - len(v); grows > 0 {
			if *room < 0 {
				return v, true
			}
			*room -= grows
		}
		return out, true
	}
	if b.lost || *room < 0 {
		return v, false
	}
	out = b.u.ResolveReference(u).String()
	*room -= max(b.n, len(xhtml.EscapeString(out)))
	return out, true
}

// address is resolve for an attribute the parser is given, unread when it stays unresolved.
func (b baseURL) address(v, unread string, room *int) string {
	v, ok := b.resolve(v, room)
	if !ok {
		return unread
	}
	return v
}

// in is the base inside an element with these attributes, by the parser's rules (goxpp v2.0.0, pushBase): the first
// xml:base counts, when it is not empty and an address.
func (b baseURL) in(attrs []xml.Attr, room *int) baseURL {
	for _, a := range attrs {
		if a.Name.Local != "base" || a.Name.Space != xmlNS {
			continue
		}
		u, err := url.Parse(a.Value)
		if a.Value == "" || err != nil {
			return b
		}
		switch {
		case u.Scheme != "" && (b.u != nil || b.lost):
			u = new(url.URL).ResolveReference(u)
		case b.lost:
			return b
		case b.u != nil:
			if *room -= b.n; *room < 0 {
				return baseURL{lost: true}
			}
			u = b.u.ResolveReference(u)
		}
		n := len(u.String())
		if n > feedurl.MaxLen {
			return baseURL{lost: true}
		}
		return baseURL{u: u, n: n}
	}
	return b
}

// heldText is what the parser is not told about a text it is given: the text itself for XHTML written as elements, and
// for the others the base their addresses are relative to.
type heldText struct {
	base  baseURL
	html  bool // HTML: its links are resolved
	xhtml bool // text is the whole of it
	text  string
	id    bool   // an Atom id: an address with a scheme stays as written
	href  string // an RSS link's href, for when it has no text
}

// mark starts a text the parser is given in place of one in held: a noncharacter, which Unicode sets aside for a program's
// own use, and a secret of this process, so that a document cannot write one and have a long text read for it many times.
var mark = "\uFDD0" + rand.Text()

// readTexts are the elements whose text the parser takes as written, tags and all, and Kipple reads, by what they are in.
// It steps through the tags in any other element, and resolves the xml:base of each.
var readTexts = map[string][]string{
	"feed": {"title", "subtitle", "tagline", "id"}, "source": {"title", "subtitle", "tagline", "id"},
	"entry": {"title", "summary", "content", "id"}, "author": {"name"}, "contributor": {"name"},
	"channel": {"title", "description", "link"}, "image": {"title", "link"}, "textinput": {"title", "link"},
}

func asWritten(in, name string) bool {
	return in == "item" && name != "enclosure" || slices.Contains(readTexts[in], name)
}

// maxType is longer than any media type. Of the type of an Atom text that is longer only the media type itself is read,
// here and by the parser: reading its parameters can cost a thousand times their length, and nothing depends on them.
const maxType = 200

// shortType is the type of an Atom text without the parameters that are not read, and whether it had any.
func shortType(attrs []xml.Attr) (v string, cut bool) {
	v = attrValue(attrs, "type")
	if len(v) > maxType && strings.Contains(v, "/") {
		v, _, cut = strings.Cut(v, ";")
	}
	return v, cut
}

// htmlType reads the type and mode of an Atom text: whether it is XHTML written as elements, whether it is HTML in any
// other form, of which escaped is XHTML, and whether it is in base64.
func htmlType(attrs []xml.Attr) (inline, html, escaped, base64 bool) {
	short, _ := shortType(attrs)
	kind, mode := mediaType(short), strings.ToLower(attrValue(attrs, "mode"))
	x := strings.Contains(kind, "xhtml")
	inline = x && mode != "escaped"
	return inline, !inline && (x || kind == "html" || kind == "text/html"), x && !inline, mode == "base64"
}

// mediaType reads a type attribute as the parser does.
func mediaType(raw string) string {
	raw = strings.TrimSpace(raw)
	if strings.Contains(raw, "/") {
		if mt, _, err := mime.ParseMediaType(raw); err == nil {
			return mt
		}
	}
	return strings.ToLower(raw)
}

// attrValue is the attribute the parser takes for a name: the first without a prefix, else the first with one.
func attrValue(attrs []xml.Attr, name string) string {
	v, found := "", false
	for _, a := range attrs {
		if a.Name.Local == name {
			if a.Name.Space == "" {
				return a.Value
			}
			if !found {
				v, found = a.Value, true
			}
		}
	}
	return v
}

// prepared is a part of the document being written out for the parser.
type prepared struct {
	doc  *document
	part []byte
	out  []byte
	done int64 // the part is written up to here
	held []heldText
	left int // the XHTML that may still be written
	room *int
}

// upTo writes the part as it is up to an offset; to is where it goes on.
func (p *prepared) upTo(at, to int64) {
	p.out = append(p.out, p.part[p.done:at]...)
	p.done = to
}

func (p *prepared) hold(h heldText) {
	p.out = append(p.out, mark...)
	p.out = strconv.AppendInt(p.out, int64(len(p.held)), 10)
	p.out = append(p.out, ';')
	p.held = append(p.held, h)
}

// prepare writes a part of the document out as the parser is given it: no xml:base, the addresses Kipple reads resolved
// against theirs, no text that is HTML, and of an entry with more than maxBuilt elements and attributes of extensions, or
// twice that of the format's own, the first.
func (d *document) prepare(part []byte, room *int) ([]byte, []heldText, error) {
	p := prepared{doc: d, part: part, out: make([]byte, 0, len(part)+len(part)/8), room: room, left: 2 * maxTextBytes}
	w := newTagWalker(part)
	var open []openElement
	kept := map[kind]int{} // the elements and attributes written so far
	var x *xhtmlText       // the XHTML text the walk is inside
	depth := 0             // its element's place in open; and of one left out
	cut := false
	for {
		tok, err := w.next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, nil, err
		}
		switch t := tok.(type) {
		case xml.StartElement:
			e := openElement{name: strings.ToLower(t.Name.Local), from: w.from, inner: w.to}
			var in openElement
			if len(open) > 0 {
				in = open[len(open)-1]
				e.kind = d.kindOf(in.kind, in.name, e.name, t.Name.Space, len(open))
			}
			e.base = in.base
			if !cut {
				e.base = in.base.in(t.Attr, room)
			}
			open = append(open, e)
			top := &open[len(open)-1]
			switch {
			case cut:
			case x != nil:
				x.start(t, e.base)
			case len(open) > 1 && in.kind == text:
				if top.written = in.written; !top.written {
					p.tag(t, w, "", nil)
				}
			default:
				if e.kind != holder {
					of, most := text, 2*maxBuilt
					if e.kind == foreign {
						of, most = foreign, maxBuilt
					}
					if kept[of]+1+len(t.Attr) > most { // what is left out takes nothing from what comes after it
						p.upTo(w.from, w.from)
						cut, depth = true, len(open)
						continue
					}
					kept[of] += 1 + len(t.Attr)
				}
				top.written = e.kind == text && asWritten(in.name, e.name)
				var typed, long bool
				var short string
				if d.atom && e.kind == text && e.name != "link" {
					var b64 bool
					top.inline, top.html, top.escaped, b64 = htmlType(t.Attr)
					if typed = top.inline || top.html; b64 {
						top.mode = "base64"
					}
					short, long = shortType(t.Attr)
				}
				more := ""
				if typed && slices.ContainsFunc(t.Attr, func(a xml.Attr) bool { return a.Name.Local == "type" && declaresNamespace(a) }) {
					more = ` type="text"` // else the parser reads "xmlns:type", which stays, as the type
				}
				p.tag(t, w, more, func(a xml.Attr) (string, bool) {
					switch name := strings.ToLower(a.Name.Local); {
					case a.Name.Local == "type" && (typed || long):
						return short, !typed
					case e.base != baseURL{} && (name == "href" || name == "url"):
						if d.atom && e.kind == text && e.name == "link" {
							return e.base.address(a.Value, sanitize.NoBase, room), true
						}
						v := e.base.address(a.Value, "", room)
						if name == "href" && e.name == "link" && !d.atom {
							v = e.base.address(v, "", room) // the parser resolves an RSS link's a second time
							if a.Name.Local == "href" && (top.href == "" || a.Name.Space == "") {
								top.href = v
							}
						}
						return v, true
					}
					return a.Value, true
				})
				if top.inline {
					x, depth = &xhtmlText{room: room, most: min(maxTextBytes, p.left), full: p.left == 0}, len(open)
					w.tags.all = true
				}
			}
		case xml.CharData:
			if x != nil && !cut {
				x.chars(t)
			}
		case xml.EndElement:
			e := open[len(open)-1]
			content, end, _ := w.ends(part, e.from, e.inner)
			inside := len(open) > depth
			open = open[:len(open)-1]
			switch {
			case cut:
				if !inside {
					cut, p.done = false, end
				}
			case x != nil && inside:
				x.end()
			case x != nil:
				p.upTo(e.inner, content)
				h := heldText{html: true, xhtml: true, text: x.String()}
				p.left = max(p.left-len(h.text), 0)
				p.hold(h)
				x, w.tags.all = nil, false
			case e.kind == text && (e.base != baseURL{} || e.html) && len(open) > 0 && open[len(open)-1].kind != text:
				p.address(e, content)
			}
			if len(open) == 0 {
				p.upTo(int64(len(part)), int64(len(part)))
				return p.out, p.held, nil
			}
		}
	}
	return part, nil, nil
}

// address marks a text the parser would have written again: one under an xml:base, whose addresses it resolves, and HTML
// in a <div>, which it takes off. e is its element.
func (p *prepared) address(e openElement, content int64) {
	link := !p.doc.atom && e.name == "link"
	if !e.written || !link && (!p.doc.atom || !e.html && e.name != "id") {
		return
	}
	inner := p.part[e.inner:content]
	if e.html && e.mode == "base64" && !bytes.Contains(inner, []byte("<![CDATA[")) {
		return // the parser decodes it and reads no HTML in it
	}
	if e.base == (baseURL{}) && !wrapped(inner, e.escaped) {
		return
	}
	skip := blankLen(inner)
	if skip == len(inner) {
		return
	}
	p.upTo(e.inner+int64(skip), e.inner+int64(skip))
	p.hold(heldText{base: e.base, html: e.html, id: p.doc.atom && e.name == "id", href: e.href})
}

// wrapped reports whether a text is one <div>, by its ends. The parser looks for it in XHTML that is escaped, and in HTML
// that is not.
func wrapped(b []byte, escaped bool) bool {
	b = bytes.TrimSpace(b)
	ends := func(start, end string) bool {
		return bytes.HasPrefix(b, []byte(start)) && bytes.HasSuffix(b, []byte(end))
	}
	return ends("<div", "</div>") || escaped && (ends("&lt;div", "&lt;/div&gt;") || ends("&lt;div", "&lt;/div>"))
}

// blankLen is how much of a text's start the parser drops: white space, comments and instructions.
func blankLen(b []byte) int {
	n := 0
	for {
		n += len(b[n:]) - len(bytes.TrimLeftFunc(b[n:], unicode.IsSpace))
		for _, c := range [][2]string{{"<!--", "-->"}, {"<?", "?>"}} {
			if bytes.HasPrefix(b[n:], []byte(c[0])) {
				if end := bytes.Index(b[n+len(c[0]):], []byte(c[1])); end >= 0 {
					n += len(c[0]) + end + len(c[1])
					goto again
				}
			}
		}
		return n
	again:
	}
}

// tag writes a start tag again when it holds an xml:base or an attribute that change makes another, or gets one more.
// change says what an attribute is to be, and whether it stays. It is not asked about what declares a namespace, which can
// have any name ("xmlns:url"): the scan told the elements apart by it.
func (p *prepared) tag(t xml.StartElement, w *walker, more string, change func(xml.Attr) (string, bool)) {
	const same, other, gone = 0, 1, 2
	differs := more != ""
	var few [8]uint8
	what := append(few[:0], make([]uint8, len(t.Attr))...)
	for i := range t.Attr {
		a := &t.Attr[i]
		if a.Name.Local == "base" && a.Name.Space == xmlNS {
			what[i] = gone
		} else if change != nil && !declaresNamespace(*a) {
			if v, ok := change(*a); !ok {
				what[i] = gone
			} else if v != a.Value {
				what[i], a.Value = other, v
			}
		}
		differs = differs || what[i] != same
	}
	if !differs {
		return
	}
	tag := p.part[w.from:w.to]
	name, attrs := rawTag(tag)
	if len(attrs) != len(t.Attr) {
		attrs = nil // cannot be: both follow the decoder's rules. The element then goes without its attributes.
	}
	p.upTo(w.from, w.to)
	p.out = append(append(append(p.out, '<'), name...), more...)
	for i, a := range attrs {
		switch what[i] {
		case same: // as written: a long value would grow when it is escaped again
			p.out = append(append(p.out, ' '), a.all...)
		case other:
			p.out = append(append(append(p.out, ' '), a.name...), `="`...)
			p.out = append(appendEscaped(p.out, t.Attr[i].Value), '"')
		}
	}
	if tag[len(tag)-2] == '/' {
		p.out = append(p.out, '/')
	}
	p.out = append(p.out, '>')
}

func appendEscaped(b []byte, s string) []byte {
	buf := bytes.NewBuffer(b)
	_ = xml.EscapeText(buf, []byte(s))
	return buf.Bytes()
}

// rawAttr is an attribute as written: its name, which the decoder gives with its prefix resolved, all of it, and where it
// is in the tag.
type rawAttr struct {
	name, all []byte
	from      int
}

// rawTag reads a start tag as written: the element's name and its attributes. It follows encoding/xml's rules for a
// decoder that is not strict: a value may lack its quotes, or be missing.
func rawTag(tag []byte) (name []byte, attrs []rawAttr) {
	i := 1
	space := func() {
		for i < len(tag) && padByte(tag[i]) {
			i++
		}
	}
	name = rawName(tag[i:])
	i += len(name)
	for {
		space()
		n, from := rawName(tag[i:]), i
		if len(n) == 0 {
			return name, attrs // "/>" or ">"
		}
		i += len(n)
		attrs = append(attrs, rawAttr{name: n, all: n, from: from})
		space()
		if i >= len(tag) || tag[i] != '=' {
			continue
		}
		i++
		space()
		if i < len(tag) && (tag[i] == '"' || tag[i] == '\'') {
			end := bytes.IndexByte(tag[i+1:], tag[i])
			if end < 0 {
				return name, attrs
			}
			i += end + 2
		} else {
			for i < len(tag) && nameByte[tag[i]] && tag[i] != '.' {
				i++
			}
		}
		attrs[len(attrs)-1].all = tag[from:i]
	}
}

// maxTextSource is how much of a text is read as the document has it, and maxTextBytes where writing it as HTML stops.
// Kipple cuts an article at sanitize.MaxItemHTMLBytes, 2 MiB, anyway: HTML of nothing but short tags is three times as
// long when it is escaped. XHTML is written before the parser is given the part, so all of a part's is in memory: it gets
// as much as two such texts.
const (
	maxTextSource = 6 << 20
	maxTextBytes  = 4 << 20
)

// linkAttrs are the attributes of HTML whose addresses are resolved against xml:base.
var linkAttrs = map[string]bool{"action": true, "background": true, "cite": true, "codebase": true, "data": true, "href": true,
	"poster": true, "profile": true, "scheme": true, "src": true, "uri": true, "usemap": true}

// voids are the elements that have no end tag.
var voids = map[string]bool{"area": true, "base": true, "br": true, "col": true, "embed": true, "hr": true, "img": true, "input": true,
	"link": true, "meta": true, "param": true, "source": true, "track": true, "wbr": true}

// rawTexts are the elements whose content is no markup and is written as it is.
var rawTexts = map[string]bool{"iframe": true, "noembed": true, "noframes": true, "noscript": true, "plaintext": true, "script": true, "style": true, "xmp": true}

// resolveHTML writes HTML with its addresses resolved against base, in the form HTML is written in. A relative address
// there is no room for is left out.
func resolveHTML(s string, base baseURL, room *int) string {
	s = sanitize.LimitTags(s)
	var b strings.Builder
	b.Grow(min(len(s)+len(s)/8, maxTextBytes))
	z := xhtml.NewTokenizer(pace.NewReader(strings.NewReader(s)))
	raw := "" // the element the walk is in when its content is no markup
	tags := openTags{b: &b}
	for b.Len() <= maxTextBytes {
		z.AllowCDATA(tags.top().drawn != "")
		switch tt := z.Next(); tt {
		case xhtml.ErrorToken:
			if raw != "plaintext" { // nothing ends it: a tag after it is text
				tags.endAll()
			}
			return tags.ordered(b.Len())
		case xhtml.TextToken:
			if rawTexts[raw] {
				b.Write(z.Raw())
				continue
			}
			text := z.Text()
			tags.text(len(bytes.Trim(text, " \t\r\n\f\x00")) == 0)
			writeEscaped(&b, text, xhtml.EscapeString)
		case xhtml.CommentToken:
			if c := z.Token(); len(c.Data) < maxTextBytes/4 { // nobody sees one, and escaped it can be five times as long
				b.WriteString(c.String())
			}
		case xhtml.StartTagToken, xhtml.SelfClosingTagToken:
			t := z.Token()
			at := b.Len()
			drawn := tags.draw(t.DataAtom, t.Data)
			if !drawn && !tags.start(t.DataAtom) {
				continue
			}
			attrs := t.Attr[:0]
			for _, a := range t.Attr {
				if linkAttrs[a.Key] {
					v, ok := base.resolve(a.Val, room)
					if !ok {
						continue
					}
					a.Val = v
				}
				attrs = append(attrs, a)
			}
			t.Attr, t.Type = attrs, xhtml.StartTagToken
			if voids[t.Data] {
				t.Type = xhtml.SelfClosingTagToken
			}
			if !writeTag(&b, t) {
				return tags.ordered(at)
			}
			switch {
			case !drawn && tt == xhtml.SelfClosingTagToken && sanitize.TextOnly[t.Data]:
				tags.end(t.DataAtom, t.Data)
				b.WriteString("</" + t.Data + ">")
				z.NextIsNotRawText()
			case !drawn:
				raw = t.Data
			case tt == xhtml.SelfClosingTagToken:
				tags.end(t.DataAtom, t.Data)
				fallthrough
			default:
				z.NextIsNotRawText() // it is what the name is in HTML that makes it raw
			}
		case xhtml.EndTagToken:
			t := z.Token()
			stray := t.Data != raw && (rawTexts[t.Data] || t.Data == "title")
			if raw = ""; tags.end(t.DataAtom, t.Data) && !stray {
				b.WriteString(t.String())
			}
		}
	}
	return tags.ordered(b.Len())
}

// writeTag writes a start tag as xhtml.Token.String does, and reports false once maxTextBytes is reached. The article then
// ends before the tag.
func writeTag(b *strings.Builder, t xhtml.Token) bool {
	b.WriteString("<" + t.Data)
	for _, a := range t.Attr {
		b.WriteString(" " + a.Key + `="`)
		writeEscaped(b, a.Val, xhtml.EscapeString)
		b.WriteByte('"')
	}
	if t.Type == xhtml.SelfClosingTagToken {
		b.WriteByte('/')
	}
	b.WriteByte('>')
	return b.Len() <= maxTextBytes
}

// writeEscaped writes a text piece by piece, up to maxTextBytes: escaped it can be six times as long.
func writeEscaped[T string | []byte](b *strings.Builder, t T, escape func(string) string) {
	for len(t) > 0 && b.Len() <= maxTextBytes {
		n := min(len(t), 64<<10) // cutting a character in two is no harm: none of its bytes are escaped
		b.WriteString(escape(string(t[:n])))
		t = t[n:]
	}
}

// xhtmlText writes an XHTML text given as XML elements out as HTML, without the <div> Atom asks for around it.
type xhtmlText struct {
	b        strings.Builder
	room     *int
	open     []string // the elements open, as written
	tag      bool     // the last start tag still lacks its ">"
	wrap     int      // 0: nothing but space so far; 1: one <div>; 2: something else
	from, to int      // what is inside that <div>
	most     int
	full     bool // more than that is written: the text ends at size
	size     int
}

// cut ends the text at an offset once it is too long.
func (x *xhtmlText) cut(at int) {
	if !x.full && x.b.Len() > x.most {
		x.full, x.size, x.tag = true, at, false
	}
}

func (x *xhtmlText) closeTag() {
	if x.tag {
		x.b.WriteByte('>')
		x.tag = false
		if len(x.open) == 1 {
			x.from = x.b.Len()
		}
	}
}

func (x *xhtmlText) start(t xml.StartElement, base baseURL) {
	x.closeTag()
	space := strings.TrimSpace(t.Name.Space)
	if len(x.open) == 0 {
		if x.wrap++; x.wrap > 1 || t.Name.Local != "div" || space != "" && space != "http://www.w3.org/1999/xhtml" {
			x.wrap = 2
		}
	}
	x.open = append(x.open, t.Name.Local)
	if x.full {
		return
	}
	at := x.b.Len()
	x.b.WriteByte('<')
	x.b.WriteString(t.Name.Local)
	for _, a := range t.Attr {
		v, ok := a.Value, true
		switch {
		case a.Name.Space == "xmlns", a.Name.Space == "" && a.Name.Local == "xmlns", a.Name.Space == xmlNS && a.Name.Local == "base":
			continue
		case a.Name.Space == "" && base != baseURL{} && linkAttrs[strings.ToLower(a.Name.Local)]:
			if v, ok = base.resolve(v, x.room); !ok {
				continue
			}
		}
		x.b.WriteByte(' ')
		if a.Name.Space == xmlNS {
			x.b.WriteString("xml:")
		}
		x.b.WriteString(a.Name.Local)
		x.b.WriteString(`="`)
		writeEscaped(&x.b, v, escapeAttr.Replace)
		x.b.WriteByte('"')
	}
	x.tag = true
	x.cut(at)
}

var (
	escapeText = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")
	escapeAttr = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;")
)

func (x *xhtmlText) chars(t []byte) {
	x.closeTag()
	if len(x.open) == 0 && len(bytes.TrimSpace(t)) > 0 {
		x.wrap = 2
	}
	if !x.full {
		writeEscaped(&x.b, t, escapeText.Replace)
		x.cut(x.b.Len())
	}
}

func (x *xhtmlText) end() {
	name := x.open[len(x.open)-1]
	void := x.tag && voids[strings.ToLower(name)]
	if !void {
		x.closeTag()
	}
	x.open = x.open[:len(x.open)-1]
	if len(x.open) == 0 && x.wrap == 1 {
		x.to = x.b.Len()
	}
	x.tag = false
	if x.full {
		return
	}
	if void {
		x.b.WriteString("/>")
	} else {
		x.b.WriteString("</" + name + ">")
	}
}

func (x *xhtmlText) String() string {
	s := x.b.String()
	if x.full {
		s, x.to = s[:x.size], min(x.to, x.size)
	}
	if x.wrap == 1 {
		s = s[min(x.from, x.to):x.to]
	}
	return strings.TrimSpace(s)
}

// fill puts the feed's own texts and the addresses the parser was not given where it put their marks, and fillItem does
// it for the texts of an entry, once they are needed: resolved they can be many times what the document holds.
func (p part) fill() {
	if len(p.held) == 0 {
		return
	}
	gf := p.gf
	gf.Title, gf.Description, gf.Link = p.read(gf.Title), p.read(gf.Description), p.read(gf.Link) // the link may be NoBase
	switch f := gf.OriginalFeed().(type) {
	case *gatom.Feed:
		for _, e := range f.Entries {
			for _, l := range e.Links {
				if l.Href == sanitize.NoBase { // the entry's own is still so in gf.Items
					l.Href = ""
				}
			}
			e.ID = p.read(e.ID)
			for _, a := range e.Authors {
				a.Name = p.read(a.Name)
			}
		}
	case *grss.Feed:
		for i, it := range f.Items {
			if it.Link = p.read(it.Link); it.Link == sanitize.NoBase {
				it.Link, gf.Items[i].Link = "", sanitize.NoBase
			}
		}
	}
}

func (p part) fillItem(gi *gofeed.Item) {
	if len(p.held) > 0 && gi != nil {
		gi.Title, gi.Description, gi.Content = p.read(gi.Title), p.read(gi.Description), p.read(gi.Content)
	}
}

// read is a text of the parser's, with what its mark stands for.
func (p part) read(s string) string {
	rest, ok := strings.CutPrefix(s, mark)
	if !ok {
		return s
	}
	num, rest, _ := strings.Cut(rest, ";")
	i, err := strconv.Atoi(num)
	if err != nil || i < 0 || i >= len(p.held) {
		return s
	}
	h := p.held[i]
	switch {
	case h.xhtml:
		return h.text
	case h.html:
		rest = resolveHTML(rest, h.base, p.room)
		if !h.id {
			return rest
		}
	case rest == "":
		return h.href
	}
	if h.id {
		if !hasScheme(rest) {
			rest, _ = h.base.resolve(rest, p.room) // left as written it still tells the entry from others
		}
		return rest
	}
	rest, ok = h.base.resolve(rest, p.room) // an RSS link
	if !ok {
		return sanitize.NoBase
	}
	return rest
}

// hasScheme reports whether an id starts with a scheme ("urn:"), which the parser then leaves as it is.
func hasScheme(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c == ':':
			return i > 0
		case isASCIILetter(c):
		case i > 0 && (c >= '0' && c <= '9' || c == '+' || c == '-' || c == '.'):
		default:
			return false
		}
	}
	return false
}

func isASCIILetter(c byte) bool { return c|0x20 >= 'a' && c|0x20 <= 'z' }
