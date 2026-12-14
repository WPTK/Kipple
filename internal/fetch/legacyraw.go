package fetch

import (
	"bytes"
	"encoding/xml"
	"net/url"
	"strings"
	"sync"

	gatom "github.com/mmcdole/gofeed/atom"
	grss "github.com/mmcdole/gofeed/rss"
)

// legacyFacts is what a second read of the document tells about its entries' gofeed 1.5 forms, which 1.7 leaves no
// trace of in what it gives Kipple (Item.LegacyKeys):
//   - idBase: per Atom entry id, by its text, whether an xml:base was in scope for it (oldGUIDs);
//   - links: per link value as 1.7 gives it (an Atom href, an RSS link), the link 1.8.1 stored for it.
//
// Both are keyed by value, never by position: an entry finds its fact by the id or link the parser gave it. Every
// element that can give an entry a link is read (every link element, at any depth, in any namespace), and a value
// two of them give with different facts has none. So an entry that matches no fact, or one whose fact Kipple could
// not work out, gets no form from here: a missing key, never another entry's.
type legacyFacts struct {
	idBase map[string]bool
	links  map[string]linkFact
}

// linkFact is the link 1.8.1 stored for a link value 1.7 gives; bad when two elements of the document give that value
// with different stored links.
type linkFact struct {
	old string
	bad bool
}

// maxFactBytes bounds the text the link facts of one document hold. shortcut: past it the document has no link facts
// (its padded links come in once more); it keeps a hostile document that resolves many short hrefs against a long
// xml:base from costing memory on every fetch, and is far above what a real feed holds.
const maxFactBytes = 4 << 20

// xmlSpace is what gofeed 1.7 trims from a URI attribute (shared/xmlbase.go).
const xmlSpace = " \t\r\n"

// entityMark brackets the name of an HTML entity the second read meets (entityMarks): gofeed 1.7's decoder replaces
// one with its character (xml.HTMLEntity) and 1.5's left it as written, and a link 1.8.1 stored was read the 1.5 way.
// The marks are noncharacters; a document that holds one is not read a second time.
const (
	markOpen  = "﷐"
	markClose = "﷑"
)

var entityMarks = sync.OnceValue(func() map[string]string {
	m := make(map[string]string, len(xml.HTMLEntity))
	for name := range xml.HTMLEntity {
		m[name] = markOpen + name + markClose
	}
	return m
})

// unmark is s with each marked entity as gofeed 1.7 read it (html) or as 1.5 did.
func unmark(s string, html bool) string {
	if !strings.Contains(s, markOpen) {
		return s
	}
	var b strings.Builder
	for {
		i := strings.Index(s, markOpen)
		if i < 0 {
			break
		}
		j := strings.Index(s[i:], markClose)
		if j < 0 {
			break
		}
		name := s[i+len(markOpen) : i+j]
		b.WriteString(s[:i])
		if html {
			b.WriteString(xml.HTMLEntity[name])
		} else {
			b.WriteString("&" + name + ";")
		}
		s = s[i+j+len(markClose):]
	}
	b.WriteString(s)
	return b.String()
}

// readLegacyFacts reads the document a second time for its legacy facts, only when one may matter: an Atom entry id
// whose 1.5 form differs, in a document that names xml:base; a link whose 1.5 form 1.7 does not show (linksDiffer).
// It runs after checkNesting, so the depth, the number of elements and the length of a tag are bounded, and reads
// with a decoder set up as gofeed's. A read that stops before the root element closes gives no facts: an element it
// did not reach could hold a link that makes another one's fact not hold.
func readLegacyFacts(body []byte, orig any) legacyFacts {
	var atom, ids bool
	switch f := orig.(type) {
	case *gatom.Feed:
		atom = true
		ids = atomIDsNeedBase(body, f.Entries)
	case *grss.Feed:
	default:
		return legacyFacts{}
	}
	links := linksDiffer(body)
	if (!ids && !links) || bytes.Contains(body, []byte(markOpen)) || bytes.Contains(body, []byte(markClose)) {
		return legacyFacts{}
	}
	r := factReader{atom: atom, ids: ids, links: links, budget: maxFactBytes}
	return r.read(body)
}

// atomIDsNeedBase reports whether an Atom entry has an id whose 1.5 form differs in a document that names xml:base.
func atomIDsNeedBase(body []byte, entries []*gatom.Entry) bool {
	if !bytes.Contains(body, []byte("xml:base")) && !bytes.Contains(body, []byte(xmlNS)) {
		return false
	}
	for _, e := range entries {
		if e != nil && len(e.ID) <= maxLegacyLen {
			if _, ok := dotFreeID(e.ID, atomURI(e.ID)); ok {
				return true
			}
		}
	}
	return false
}

// linksDiffer reports whether body may hold a link whose gofeed 1.5 form 1.7 does not show: an href attribute whose
// value starts or ends with XML whitespace, written as is or as a character reference (a value that starts with &
// or ends with ; counts), which 1.7 trims; or an href or xml:base attribute that holds an HTML entity (&nbsp;), which
// 1.7 reads as its character and 1.5 as written. It reads the bytes once and builds nothing.
func linksDiffer(body []byte) bool {
	return attrValues(body, "href", func(v []byte) bool {
		return padByte(v[0]) || v[0] == '&' || padByte(v[len(v)-1]) || v[len(v)-1] == ';' || htmlEntity(v)
	}) || attrValues(body, "base", htmlEntity)
}

// attrValues reports whether some value that is not empty of an attribute whose name ends in name (any prefix)
// satisfies f.
func attrValues(body []byte, name string, f func([]byte) bool) bool {
	for i := 0; ; {
		j := bytes.Index(body[i:], []byte(name))
		if j < 0 {
			return false
		}
		i += j + len(name)
		k := skipXMLSpace(body, i)
		if k >= len(body) || body[k] != '=' {
			continue
		}
		k = skipXMLSpace(body, k+1)
		if k >= len(body) || (body[k] != '"' && body[k] != '\'') {
			continue
		}
		end := bytes.IndexByte(body[k+1:], body[k])
		if end < 0 {
			return false
		}
		if v := body[k+1 : k+1+end]; len(v) > 0 && f(v) {
			return true
		}
		i = k + 1 + end
	}
}

// htmlEntity reports whether v holds a reference to an entity by a name other than XML's own five.
func htmlEntity(v []byte) bool {
	for {
		i := bytes.IndexByte(v, '&')
		if i < 0 {
			return false
		}
		v = v[i+1:]
		n := 0
		for n < len(v) && (v[n] >= 'a' && v[n] <= 'z' || v[n] >= 'A' && v[n] <= 'Z' || v[n] >= '0' && v[n] <= '9') {
			n++
		}
		if n > 0 && n < len(v) && v[n] == ';' {
			switch string(v[:n]) {
			case "amp", "lt", "gt", "quot", "apos":
			default:
				return true
			}
		}
	}
}

func padByte(b byte) bool { return strings.IndexByte(xmlSpace, b) >= 0 }

func skipXMLSpace(b []byte, i int) int {
	for i < len(b) && padByte(b[i]) {
		i++
	}
	return i
}

// factReader is one second read of a document (readLegacyFacts).
type factReader struct {
	atom, ids, links bool
	budget           int  // bytes the link facts may still hold
	idsBad, linksBad bool // a value was met that Kipple does not work out: no fact of that kind holds
	facts            legacyFacts
}

// frame is one open element of the second read.
type frame struct {
	name           string   // local name, in lower case as gofeed compares it
	base15, base17 *url.URL // the xml:base in scope inside it, as gofeed 1.5 and 1.7 read it
	start          int64    // where its content starts in the input
	hrefs          []string // a link element's href attributes, entities marked
}

func (r *factReader) read(body []byte) legacyFacts {
	src := body
	if bytes.IndexFunc(body, func(c rune) bool { return c < 0x20 && c != '\t' && c != '\n' && c != '\r' }) >= 0 {
		// The bytes gofeed reads (xmlFilter), copied so the offsets below index them.
		var b bytes.Buffer
		_, _ = b.ReadFrom(xmlFilter{bytes.NewReader(body)})
		src = b.Bytes()
	}
	d := xml.NewDecoder(bytes.NewReader(src))
	d.Strict = false
	d.CharsetReader = refuseCharset
	d.Entity = entityMarks()
	if r.ids {
		r.facts.idBase = map[string]bool{}
	}
	if r.links {
		r.facts.links = map[string]linkFact{}
	}
	var open []frame
	for {
		at := d.InputOffset()
		tok, err := d.Token()
		if err != nil {
			return legacyFacts{} // the root element never closed
		}
		switch t := tok.(type) {
		case xml.StartElement:
			f := frame{name: strings.ToLower(t.Name.Local), start: d.InputOffset()}
			var parent15, parent17 *url.URL
			if n := len(open); n > 0 {
				parent15, parent17 = open[n-1].base15, open[n-1].base17
			}
			f.base15 = xmlBase(parent15, t.Attr, func(s string) string { return unmark(s, false) })
			f.base17 = xmlBase(parent17, t.Attr, func(s string) string { return unmark(s, true) })
			if r.links && f.name == "link" {
				for _, a := range t.Attr {
					if a.Name.Local == "href" {
						f.hrefs = append(f.hrefs, a.Value)
					}
				}
			}
			if r.ids && f.name == "id" && len(open) > 0 && open[len(open)-1].name == "entry" && !plainID(t.Attr) {
				r.idsBad = true // the parser's text for it is not the text below
			}
			open = append(open, f)
		case xml.EndElement:
			n := len(open)
			if n == 0 {
				return legacyFacts{} // an end tag the decoder did not match; it stops gofeed's parser too
			}
			f := open[n-1]
			content := src[min(f.start, at):at]
			if r.links && f.name == "link" {
				r.link(f, content)
			}
			if r.ids && f.name == "id" && n > 1 && open[n-2].name == "entry" {
				r.id(f, content)
			}
			if open = open[:n-1]; len(open) == 0 {
				return r.done() // the root element closed: gofeed reads no further
			}
		}
	}
}

// plainID reports whether gofeed 1.5 and 1.7 read an Atom id with these attributes as the text it holds: it has no
// Atom 0.3 mode (base64 is decoded, escaped is not) and no type other than text, in any namespace and of any case
// (1.5 takes the last type attribute of any namespace, 1.7 the first without one and else the first with one; a binary
// media type is base64, html and xhtml are markup).
func plainID(attrs []xml.Attr) bool {
	for _, a := range attrs {
		switch {
		case strings.EqualFold(a.Name.Local, "mode"):
			return false
		case strings.EqualFold(a.Name.Local, "type") && !strings.EqualFold(a.Value, "text"):
			return false
		}
	}
	return true
}

func (r *factReader) done() legacyFacts {
	if r.idsBad {
		r.facts.idBase = nil
	}
	if r.linksBad {
		r.facts.links = nil
	}
	return r.facts
}

// id records an Atom entry id read as its content, trimmed, when that is plain text (no entity, no markup, no mode or
// type that makes the parser read it otherwise: plainID): an id is under a base only if every one with its text is.
func (r *factReader) id(f frame, content []byte) {
	if bytes.ContainsAny(content, "&<") {
		r.idsBad = true // the parser's text for it is not worked out here, so it could be any id
		return
	}
	id := string(bytes.TrimSpace(content))
	under, seen := r.facts.idBase[id]
	r.facts.idBase[id] = f.base15 != nil && (under || !seen)
}

// link records what a link element gives. In Atom the parser reads only its href. In RSS it reads the content, and
// the href only when the content is empty; content with an entity, a comment or markup is not worked out here, and
// as it could be any link, the document then has no link facts.
func (r *factReader) link(f frame, content []byte) {
	if r.atom {
		for _, h := range f.hrefs {
			r.add(newURI(f.base17, unmark(h, true)), strings.TrimSpace(oldURI(f.base15, unmark(h, false))))
		}
		return
	}
	switch text := bytes.TrimSpace(content); {
	case bytes.ContainsAny(text, "&<"):
		r.linksBad = true
	case len(text) > 0:
		// 1.5 and 1.7 read plain text alike; 1.8.1 trimmed it.
		r.add(resolveIfBase17(f.base17, string(text)), strings.TrimSpace(resolveIfBase15(f.base15, string(text))))
	default:
		for _, h := range f.hrefs {
			v17 := newURI(f.base17, unmark(h, true))
			if v17 != "" {
				v17 = resolveIfBase17(f.base17, v17)
			}
			r.add(v17, strings.TrimSpace(resolveIfBase15(f.base15, oldURI(f.base15, unmark(h, false)))))
		}
	}
}

// add records that a link element gives the value v (as 1.7 gives it) and 1.8.1 stored old for it.
func (r *factReader) add(v, old string) {
	if v == "" || len(v) > maxLegacyLen {
		return // no entry looks up a fact for such a link (oldLinks)
	}
	if f, ok := r.facts.links[v]; ok {
		if f.old != old {
			r.facts.links[v] = linkFact{bad: true}
		}
		return
	}
	if r.budget -= len(v) + len(old); r.budget < 0 {
		r.linksBad = true
		return
	}
	r.facts.links[v] = linkFact{old: old}
}

// xmlBase is the base in scope inside an element whose parent has parent in scope, as goxpp v2.0.0 (the pull parser
// of gofeed 1.5 and 1.7, pushBase) makes it: the first xml:base attribute counts, its value as written (value gives
// it as one gofeed version decoded it), and only when it is not empty and Go's URL parser reads it, resolved against
// the parent's; otherwise the element keeps its parent's. A value with a tab or line feed at either end, or a space
// before its scheme, does not parse.
func xmlBase(parent *url.URL, attrs []xml.Attr, value func(string) string) *url.URL {
	for _, a := range attrs {
		if a.Name.Local == "base" && a.Name.Space == xmlNS {
			raw := value(a.Value)
			if raw == "" {
				return parent
			}
			u, err := url.Parse(raw)
			if err != nil {
				return parent
			}
			if parent != nil {
				u = parent.ResolveReference(u)
			}
			return u
		}
	}
	return parent
}

// newURI is a URI attribute as gofeed 1.7 gives it (shared/xmlbase.go resolveAttrs): trimmed of XML whitespace and,
// under a base, resolved against it when Go's URL parser reads it.
func newURI(base *url.URL, s string) string {
	v := strings.Trim(s, xmlSpace)
	if base != nil {
		if u, err := url.Parse(v); err == nil {
			v = base.ResolveReference(u).String()
		}
	}
	return v
}

// resolveIfBase17 is gofeed 1.7's shared.ResolveURLIfBase, which its RSS parser applies to an item's link.
func resolveIfBase17(base *url.URL, s string) string {
	if base == nil || s == "" {
		return s
	}
	if u, err := url.Parse(strings.Trim(s, xmlSpace)); err == nil {
		return base.ResolveReference(u).String()
	}
	return s
}

// resolveIfBase15 is gofeed 1.5's shared.ResolveURLIfBase, which its RSS parser applies to an item's link.
func resolveIfBase15(base *url.URL, s string) string {
	if base == nil || s == "" {
		return s
	}
	return oldURI(base, s)
}

// apply gives an entry its facts: whether its Atom id was under a base, and the link 1.8.1 stored for its link, when
// the document gave that link with one stored form only.
func (f legacyFacts) apply(s *legacySource) {
	s.base = f.idBase[strings.TrimSpace(s.id)]
	v := s.link
	if s.atom {
		v = s.href
	}
	if lf, ok := f.links[v]; ok && !lf.bad {
		s.old, s.hasOld = lf.old, true
	}
}
