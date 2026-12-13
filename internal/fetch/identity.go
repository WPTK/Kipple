package fetch

import (
	"net/url"
	"strings"

	gatom "github.com/mmcdole/gofeed/atom"
	gjson "github.com/mmcdole/gofeed/json"
	grss "github.com/mmcdole/gofeed/rss"
)

// entryKeys are what an entry's stored identity (AssignUIDs) and content hash (ContentHash) are made from. Kipple reads
// them from the entry as the document writes it (the parser's format structs, KeepOriginalFeed) by the rules below,
// never from the parser's merged item, whose fallbacks change between releases. testdata/golden/identity holds them.
type entryKeys struct{ guid, link, author string }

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
	k := entryKeys{guid: atomURI(e.ID)}
	for _, l := range e.Links {
		if l != nil && l.Rel == "alternate" {
			k.link = strings.TrimSpace(atomURI(l.Href))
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
