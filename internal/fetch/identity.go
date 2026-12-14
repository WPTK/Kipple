package fetch

import (
	"bytes"
	"encoding/xml"
	"net/url"
	"strings"

	gatom "github.com/mmcdole/gofeed/atom"
	gjson "github.com/mmcdole/gofeed/json"
	grss "github.com/mmcdole/gofeed/rss"
)

// entryKeys are what an entry's stored identity (AssignUIDs) and content hash (ContentHash) are made from. Kipple reads
// them from the entry as the document writes it (the parser's format structs, KeepOriginalFeed) by the rules below,
// never from the parser's merged item, whose fallbacks change between releases. testdata/golden/identity holds them.
type entryKeys struct {
	guid, link, author string
	legacy             legacySource // what the gofeed 1.5 forms of the guid and link are rebuilt from (Item.LegacyKeys)
}

// legacySource is what an entry's gofeed 1.5 forms are rebuilt from, only when the store asks for them: the parse
// itself does none of that work.
type legacySource struct {
	rss  bool   // an RSS item: the link is its own link
	atom bool   // an Atom entry; neither for JSON Feed, which has no other forms
	id   string // the Atom id as the parser gave it
	href string // the Atom alternate href as the parser gave it
	base bool   // an xml:base was in scope for the Atom id (atomIDsUnderBase)
}

// oldGUID is the form gofeed 1.5 gave an entry's guid; exact as for oldLink.
type oldGUID struct {
	guid  string
	exact bool
}

// oldLink is one form gofeed 1.5 could have given an entry's link: link followed by pad escaped spaces (%20 each),
// kept apart so a padded form is never built unless its URL is asked for. exact: 1.5 gave this entry exactly this
// form, not only one that trims to it.
type oldLink struct {
	link  string
	pad   int
	exact bool
}

// String is the form as 1.8.1 stored it.
func (l oldLink) String() string {
	return l.link + strings.Repeat("%20", l.pad)
}

// shortcut: rows stored by Kipple 1.x (gofeed 1.5) are found for up to 16 trailing spaces; remove by the rule in
// docs/design.md (legacy keys).
const maxLegacyPad = 16

// maxLegacyLen is the longest link or id whose gofeed 1.5 forms are rebuilt. shortcut: a longer one has no legacy
// key, so a 1.x article under one comes in once more; it bounds the work a hostile feed can ask of every fetch.
const maxLegacyLen = 2048

// keysAt reads the keys of entry i of the parser's original feed. The merged items are built from the original
// entries one for one and in the same order, so position i is the same entry in both. ok is false when the original
// is of no known format or has no entry i.
func keysAt(orig any, i int) (entryKeys, bool) {
	switch f := orig.(type) {
	case *grss.Feed:
		if i < len(f.Items) && f.Items[i] != nil {
			return rssKeys(f.Items[i]), true
		}
	case *gatom.Feed:
		if i < len(f.Entries) && f.Entries[i] != nil {
			return atomKeys(f.Entries[i]), true
		}
	case *gjson.Feed:
		if i < len(f.Items) && f.Items[i] != nil {
			return jsonKeys(f.Items[i]), true
		}
	}
	return entryKeys{}, false
}

// rssKeys: the guid is the <guid> element; the parser marks one read from that element with its isPermaLink value,
// "true" when absent, and leaves the mark empty on one it derived from rdf:about. An RSS 1.0 item is therefore keyed by
// its <link>, as it always was. The link is the item's own <link>, never an atom:link.
func rssKeys(ri *grss.Item) entryKeys {
	k := entryKeys{link: strings.TrimSpace(ri.Link), author: rssAuthor(ri)}
	if ri.GUID != nil && ri.GUID.IsPermalink != "" {
		k.guid = ri.GUID.Value
	}
	k.legacy.rss = true
	return k
}

// rssAuthor is the item's own author. The first source present decides: <author>, then dc:author, then dc:creator,
// then itunes:author, each read as "name (email)", "email (name)", "name <email>" or a bare name, then the name of an
// atom:author. When that gives no name, the first dc:creator that is not blank does. The channel's author never counts:
// a fallback to it would change the content hash of every article of a feed that names one.
func rssAuthor(ri *grss.Item) string {
	dc, it := ri.DublinCoreExt, ri.ITunesExt
	var name string
	switch {
	case ri.Author != "":
		name = nameOf(ri.Author)
	case dc != nil && dc.Author != nil:
		name = nameOf(firstOf(dc.Author))
	case dc != nil && dc.Creator != nil:
		name = nameOf(firstOf(dc.Creator))
	case it != nil && it.Author != "":
		name = nameOf(it.Author)
	default:
		name = rssAtomAuthor(ri)
	}
	if name != "" {
		return name
	}
	if dc != nil {
		for _, c := range dc.Creator {
			if c = strings.TrimSpace(textOrNone(c)); c != "" {
				return c
			}
		}
	}
	return ""
}

// rssAtomAuthor is the name of the first atom:author of an RSS item that has one, in the atom, atom10 and atom03
// prefixes in that order, taken as written.
func rssAtomAuthor(ri *grss.Item) string {
	for _, prefix := range []string{"atom", "atom10", "atom03"} {
		authors := ri.Extensions[prefix]["author"]
		if len(authors) == 0 {
			continue
		}
		if names := authors[0].Children["name"]; len(names) > 0 {
			return strings.TrimSpace(textOrNone(names[0].Value))
		}
	}
	return ""
}

// atomKeys: the guid is the entry's id in the form Go's URL parser writes it, the link is the first link whose rel is
// exactly "alternate" (the parser gives a link without a rel that rel) in the same form, and the author is the first
// of the entry's own authors with a name. Neither the source's nor the feed's author counts.
func atomKeys(e *gatom.Entry) entryKeys {
	k := entryKeys{guid: atomURI(e.ID), legacy: legacySource{atom: true, id: e.ID}}
	for _, l := range e.Links {
		if l != nil && l.Rel == "alternate" {
			k.link = strings.TrimSpace(atomURI(l.Href))
			k.legacy.href = l.Href
			break
		}
	}
	for _, p := range e.Authors {
		if p == nil {
			continue
		}
		if n := strings.TrimSpace(textOrNone(p.Name)); n != "" {
			k.author = n
			break
		}
	}
	return k
}

// oldGUIDs is the form gofeed 1.5 gave an Atom id where 1.7 gives guid: 1.5 resolved an id with a scheme against an
// xml:base in scope, which drops its dot segments; 1.7 keeps it as written. The result does not depend on the base,
// but whether there was one does: without one, 1.5 kept the id as written too, and the form without dots is another
// entry's id. It is exact only when a base was in scope for this entry (legacySource.base); otherwise it is offered
// inexact, so the commit takes a row under it only with the entry's URL, and never takes a tombstone under it.
func (s legacySource) oldGUIDs(guid string) []oldGUID {
	if !s.atom || len(s.id) > maxLegacyLen {
		return nil
	}
	if c, ok := dotFreeID(s.id, guid); ok {
		return []oldGUID{{c, s.base}}
	}
	return nil
}

// dotFreeID is the form gofeed 1.5 gave an Atom id with a scheme under an xml:base, when it differs from guid.
func dotFreeID(id, guid string) (string, bool) {
	if u, err := url.Parse(strings.TrimLeft(id, " ")); err == nil && u.Scheme != "" {
		if c := new(url.URL).ResolveReference(u).String(); c != guid {
			return c, true
		}
	}
	return "", false
}

// xmlNS is the namespace of the xml: prefix as the decoder names it, which gofeed's parser compares xml:base with.
const xmlNS = "http://www.w3.org/XML/1998/namespace"

// atomIDsUnderBase reads an Atom document's entry ids, by their text, trimmed, and reports for each whether an
// xml:base was in scope for it on every entry that has it: gofeed 1.7 keeps no trace of the base (oldGUIDs). In scope
// is decided as gofeed 1.5 did (baseInScope). It reads only when an entry has an id whose 1.5 form differs and the
// document names xml:base at all. The read uses a decoder set up as gofeed's; one it cannot finish gives what it read
// before, and an id it did not read, or read once with a base and once without, counts as having no base, so its 1.5
// form is not exact: the safe side.
func atomIDsUnderBase(body []byte, ids []string) map[string]bool {
	need := false
	for _, id := range ids {
		if len(id) <= maxLegacyLen {
			if _, ok := dotFreeID(id, atomURI(id)); ok {
				need = true
				break
			}
		}
	}
	if !need || !(bytes.Contains(body, []byte("xml:base")) || bytes.Contains(body, []byte(xmlNS))) {
		return nil
	}
	d := xml.NewDecoder(xmlFilter{bytes.NewReader(body)})
	d.Strict = false
	d.CharsetReader = refuseCharset
	out := map[string]bool{}
	var base []bool    // per open element: an xml:base is in scope inside it
	var names []string // per open element: its local name
	var text []byte    // the text of the entry id being read
	inID := false
	for {
		tok, err := d.Token()
		if err != nil {
			return out
		}
		switch t := tok.(type) {
		case xml.StartElement:
			b := (len(base) > 0 && base[len(base)-1]) || baseInScope(t.Attr)
			inID = t.Name.Local == "id" && len(names) > 0 && names[len(names)-1] == "entry"
			text = text[:0]
			base, names = append(base, b), append(names, t.Name.Local)
		case xml.EndElement:
			if len(names) == 0 {
				return out
			}
			if inID {
				id := strings.TrimSpace(string(text))
				under, seen := out[id]
				out[id] = base[len(base)-1] && (under || !seen)
				inID = false
			}
			base, names = base[:len(base)-1], names[:len(names)-1]
		case xml.CharData:
			if inID && len(text) <= maxLegacyLen {
				text = append(text, t...)
			}
		}
	}
}

// baseInScope reports whether an element's own attributes set an xml:base, as goxpp v2.0.0 (gofeed 1.5's pull parser,
// pushBase) decides it: the first xml:base attribute counts, as written, and only when it is not empty and Go's URL
// parser reads it; otherwise the element keeps its parent's base. A value with a tab or line feed at either end, or a
// space before its scheme, does not parse.
func baseInScope(attrs []xml.Attr) bool {
	for _, a := range attrs {
		if a.Name.Space == xmlNS && a.Name.Local == "base" {
			if a.Value == "" {
				return false
			}
			_, err := url.Parse(a.Value)
			return err == nil
		}
	}
	return false
}

// oldLinks are the forms gofeed 1.5 could have given an entry's link where 1.7 gives link.
func (s legacySource) oldLinks(link string) []oldLink {
	if link == "" || (!s.rss && !s.atom) || len(link) > maxLegacyLen || len(s.href) > maxLegacyLen {
		return nil
	}
	var out []oldLink
	if s.rss {
		// gofeed 1.5 put a <link href> through Go's URL parser; 1.7 keeps it as written. A text link was kept as
		// written by both, and its parsed form names the same page, so it is a safe candidate either way.
		if a := strings.TrimSpace(atomURI(link)); a != link {
			out = append(out, oldLink{link: a, exact: true})
		}
		return paddedLinks(link, link, out)
	}
	// gofeed 1.5 left an href padded with a tab, carriage return or line feed unparsed, and 1.8.1 trimmed it; 1.7
	// trims the padding first and parses. When TrimSpace would take Unicode spaces too (a no-break space at the end),
	// there is no such form: 1.5 gave an href without the line feeds the form of this link, and the trimmed form is
	// another page's address that only an href 1.7 cannot show us had.
	if h := strings.TrimSpace(s.href); h != link && h == s.href {
		out = append(out, oldLink{link: h, exact: true})
	}
	return paddedLinks(s.href, link, out)
}

// paddedLinks appends what gofeed 1.5 made of href followed by 1..maxLegacyPad spaces, as 1.8.1 stored it: 1.5
// escaped the spaces (%20), 1.7 trims them. None is exact: 1.7 trims the spaces before Kipple sees the href, so
// whether there were any is unknown, and the same form is the address of a page that really ends in %20 (for RSS
// also because a text link and an href look the same in the parser's item). One parse is enough: a space added at the end of an address that parses
// is escaped where it stands, so n spaces give the form of one followed by n-1 more %20. None when the spaces were
// trimmed away (after a query, a bare host, an opaque address); one form for every count when the padded address
// does not parse and 1.8.1 stored it trimmed, as written.
func paddedLinks(href, link string, out []oldLink) []oldLink {
	c := strings.TrimSpace(atomURI(href + " "))
	if c == link {
		return out
	}
	if base, ok := strings.CutSuffix(c, "%20"); ok {
		for n := 1; n <= maxLegacyPad; n++ {
			out = append(out, oldLink{link: base, pad: n})
		}
		return out
	}
	return append(out, oldLink{link: c})
}

// atomURI is an Atom id or href as Go's URL parser writes it, or as written when it does not parse. Articles stored
// from Atom feeds are keyed by this form: the feed parser wrote every id and href this way up to gofeed 1.5.
func atomURI(s string) string {
	if u, err := url.Parse(strings.TrimLeft(s, " ")); err == nil {
		return u.String()
	}
	return s
}

// jsonKeys: the guid is the item's id, the link its url, and the author the first name that is not blank of its
// author and then its authors list. The feed's author never counts.
func jsonKeys(ji *gjson.Item) entryKeys {
	k := entryKeys{guid: ji.ID, link: strings.TrimSpace(ji.URL)}
	for _, a := range append([]*gjson.Author{ji.Author}, ji.Authors...) {
		if a == nil {
			continue
		}
		if n := nameOf(a.Name); n != "" {
			k.author = n
			break
		}
	}
	return k
}

func firstOf(s []string) string {
	if len(s) == 0 {
		return ""
	}
	return s[0]
}

// nameOf is the name part of a free-form author text, trimmed.
func nameOf(s string) string {
	name, _ := splitNameAddress(textOrNone(s))
	return strings.TrimSpace(name)
}

// splitNameAddress, isEmailAddress and unquoteName are a copy of gofeed v1.5.0's ParseNameAddress and its helpers
// (internal/shared/parseutils.go, MIT licence, listed in THIRD_PARTY_NOTICES.md), kept here so that how an author's
// name is read does not change with the parser. splitNameAddress splits an author text into a name and an email
// address. It recognizes "email (Name)", "Name (email)", "Name <email>", "<email>" and a bare email; any other text
// is returned whole as the name.
func splitNameAddress(nameAddressText string) (name string, address string) {
	text := strings.TrimSpace(nameAddressText)
	if text == "" {
		return
	}

	switch text[len(text)-1] {
	case '>':
		if i := strings.LastIndexByte(text, '<'); i >= 0 {
			if addr := strings.TrimSpace(text[i+1 : len(text)-1]); isEmailAddress(addr) {
				return unquoteName(strings.TrimSpace(text[:i])), addr
			}
		}
	case ')':
		if i := strings.IndexByte(text, '('); i > 0 {
			if addr := strings.TrimSpace(text[:i]); isEmailAddress(addr) {
				return strings.TrimSpace(text[i+1 : len(text)-1]), addr
			}
		}
		if i := strings.LastIndexByte(text, '('); i > 0 {
			if addr := strings.TrimSpace(text[i+1 : len(text)-1]); isEmailAddress(addr) {
				return strings.TrimSpace(text[:i]), addr
			}
		}
	}

	if isEmailAddress(text) {
		return "", text
	}
	return text, ""
}

// isEmailAddress reports whether s looks like a single email address: one '@' with text on both sides and no
// whitespace or mailbox punctuation.
func isEmailAddress(s string) bool {
	at := strings.IndexByte(s, '@')
	if at <= 0 || at == len(s)-1 || strings.IndexByte(s[at+1:], '@') >= 0 {
		return false
	}
	return !strings.ContainsAny(s, " \t\r\n<>()\",")
}

// unquoteName strips the double quotes around an RFC 5322 display name.
func unquoteName(name string) string {
	if len(name) >= 2 && name[0] == '"' && name[len(name)-1] == '"' {
		return strings.TrimSpace(name[1 : len(name)-1])
	}
	return name
}
