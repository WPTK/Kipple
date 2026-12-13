package fetch

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strconv"
	"strings"
	"sync"

	"github.com/WPTK/kipple/internal/sanitize"
)

// Dedup modes (feeds.dedup_mode).
const (
	DedupAuto      = "auto"
	DedupLink      = "link"
	DedupLinkTitle = "link_title"
)

const sep = "\x1f"

// H is sha256 truncated to 32 hex characters (design §4.8 h(x)).
func H(x string) string {
	sum := sha256.Sum256([]byte(x))
	return hex.EncodeToString(sum[:16])
}

// hashChunked is H for a long string, read in pieces so the string is not copied whole.
func hashChunked(x string) string {
	h := sha256.New()
	var buf [32 << 10]byte
	for len(x) > 0 {
		n := copy(buf[:], x)
		h.Write(buf[:n])
		x = x[n:]
	}
	return hex.EncodeToString(h.Sum(nil)[:16])
}

// hashParts is H of the parts written one after the other, without building that string: a legacy key is made of a
// link form that may be long (LegacyKeys).
func hashParts(parts ...string) string {
	h := sha256.New()
	var buf [512]byte
	for _, p := range parts {
		for len(p) > 0 {
			n := copy(buf[:], p)
			h.Write(buf[:n])
			p = p[n:]
		}
	}
	return hex.EncodeToString(h.Sum(nil)[:16])
}

// linkHash is H(guid + mark + link + post) for a link form, its escaped spaces included, without building it.
func linkHash(guid, mark string, link oldLink, post ...string) string {
	var a [5 + maxLegacyPad]string
	parts := append(a[:0], guid, mark, link.link)
	for range link.pad {
		parts = append(parts, "%20")
	}
	return hashParts(append(parts, post...)...)
}

// textFallbackUID is the last-resort uid: 'h:' + h(title 0x1f text).
func textFallbackUID(title, text string) string { return "h:" + H(title+sep+text) }

// fallbackUID is the last-resort uid of an entry with no guid and no link: its title and its text, and for an entry
// whose HTML was cut, a hash of the whole text before the cut, so two entries alike in the part that was kept stay two.
func (it *Item) fallbackUID() string {
	if it.cutKey == "" {
		return textFallbackUID(it.Title, it.ContentText)
	}
	return textFallbackUID(it.Title, it.ContentText+sep+it.cutKey)
}

// AssignUIDs sets Item.UID, Item.AltUID and Item.LinkHash for every item and
// applies the in-document duplicate rules. It returns the fetch notes
// (currently only "guid_duplicates: k/n") and the items to keep: an item whose
// uid repeats an earlier one in the same document is dropped, because
// (feed_id, uid) is unique in the store. In auto mode that only happens to
// entries nothing tells apart: a repeated guid is keyed by guid and link for
// every occurrence, and a link shared by several guid-less entries is keyed by
// link and title for every one of them (design §4.8). Each item keeps the
// repeat and shared state it was keyed in, from which Item.LegacyKeys rebuilds
// the keys a 1.x release stored it under.
//
// Items must already carry RawLink, GUID, Title and ContentText.
func AssignUIDs(items []Item, mode string) (kept []Item, notes []string) {
	if len(items) > 0 {
		kept = make([]Item, 0, len(items)) // at most every item is kept; an empty document still returns nil
	}
	seenUID := make(map[string]bool, len(items))
	guidTotal := make(map[string]int, len(items)) // occurrences per guid in the whole document
	linkTotal := make(map[string]int, len(items)) // occurrences per link among the guid-less items
	for i := range items {
		if g := strings.TrimSpace(items[i].GUID); g != "" {
			guidTotal[g]++
		} else if items[i].RawLink != "" {
			linkTotal[items[i].RawLink]++
		}
	}
	guidCount := make(map[string]int, len(items))
	badGUIDs, guided := 0, 0 // duplicated guids among the non-empty ones

	for i := range items {
		it := &items[i]
		guid := strings.TrimSpace(it.GUID)
		if guid != "" {
			guided++
			if guidCount[guid] > 0 {
				badGUIDs++
			}
		}

		n := guidCount[guid]
		uid, alt := keysFor(mode, guid, oldLink{link: it.RawLink}, it.Title, guidTotal[guid] > 1, linkTotal[it.RawLink] > 1, n, it.fallbackUID)
		counter := false
		if guid != "" && guidTotal[guid] > 1 && mode != DedupLink && mode != DedupLinkTitle {
			// Pathological: same guid and same link repeated. Keep
			// bumping the counter until the key is free.
			for k := n + 1; seenUID[uid]; k++ {
				uid = "g:" + H(guid+"|"+it.RawLink+"|"+strconv.Itoa(k))
				alt = "" // a counter key has no stable other form
				counter = true
			}
		}
		if guid != "" {
			guidCount[guid]++
		}

		if seenUID[uid] {
			continue // link and link_title modes; in auto mode the same link and title twice, or identical h: items
		}
		seenUID[uid] = true
		it.UID, it.AltUID = uid, alt
		it.legacyKeys = new(legacyKeys)
		l := &it.legacy
		l.mode, l.guid, l.guidRepeated, l.linkShared, l.n, l.counter = mode, guid, guidTotal[guid] > 1, linkTotal[it.RawLink] > 1, n, counter
		kept = append(kept, *it)
	}

	// Guid-less feeds (Atom without id, RSS without guid) are normal and key on
	// the link, so only repeated non-empty guids count, against the non-empty ones
	// (none counted means none repeated).
	if badGUIDs*100 > 5*guided {
		notes = append(notes, fmt.Sprintf("guid_duplicates: %d/%d", badGUIDs, guided))
	}
	return kept, notes
}

// CarriesTombstone reports whether a trimmed item's tombstone stored under AltUID can be taken to be this entry's:
// the key names the guid, or the link and the title. A link key without the title is shared by every entry of
// that page, so a tombstone under it may belong to another.
func (it Item) CarriesTombstone() bool {
	if strings.HasPrefix(it.AltUID, "g:") {
		return true
	}
	return it.AltUID != "" && it.AltUID == "l:"+H(it.RawLink+sep+it.Title)
}

// keysFor is an entry's uid and its other key (AltUID) in a dedup mode, from its guid (trimmed), link and title and
// from whether the guid is repeated, or the link shared by guid-less entries, in the document. n is how many entries
// with this guid came before it. AssignUIDs adds the counter key of a guid and link both repeated.
func keysFor(mode, guid string, link oldLink, title string, guidRepeated, linkShared bool, n int, fallback func() string) (uid, alt string) {
	hasLink := link.link != ""
	switch mode {
	case DedupLink:
		if hasLink {
			uid = "l:" + linkHash("", "", link)
		} else {
			uid = fallback()
		}
	case DedupLinkTitle:
		if hasLink {
			uid = "l:" + linkHash("", "", link, sep, title)
		} else {
			uid = fallback()
		}
	default: // auto
		switch {
		case guid != "":
			uid = "g:" + H(guid)
			if hasLink {
				alt = "g:" + linkHash(guid, "|", link)
			}
			if guidRepeated {
				// Every occurrence of a repeated guid is keyed by its link, so
				// a uid never depends on where the item sits in the document. It
				// does depend on whether the guid is repeated here: alt is the
				// key on the other side of that line, and the commit carries a
				// row stored under it over to uid.
				if hasLink {
					uid, alt = alt, uid
				} else {
					uid = "g:" + H(guid+"|"+strconv.Itoa(n))
				}
			}
		case linkShared:
			// Every guid-less entry that shares its link with another one (a feed
			// whose entries all point at one page) is keyed by link and title, the
			// link_title key, so none is dropped for its link and none replaces
			// another's row. Like a repeated guid, this depends on whether the
			// link is shared in this document; alt is the key on the other side.
			uid = "l:" + linkHash("", "", link, sep, title)
			alt = "l:" + linkHash("", "", link)
		case hasLink:
			uid = "l:" + linkHash("", "", link)
			alt = "l:" + linkHash("", "", link, sep, title)
		default:
			uid = fallback()
		}
	}
	return uid, alt
}

// LegacyKeys are the keys a 1.x release (gofeed 1.5) stored this entry under where they differ from UID and AltUID:
// the keys of every pair of a guid form and a link form, the current ones and the 1.5 ones, but the current pair, in
// the repeat and shared state of the document AssignUIDs keyed it in. A key that is UID or AltUID, or repeats an
// earlier one, is left out; a counter key has none. Exact and Tomb are as LegacyKey says: only the primary key of an
// exact link form is exact, and a tombstone is the entry's under a guid key or a link and title key, as for AltUID
// (CarriesTombstone). They are made on the first call, which the store makes only for an entry it did not find under
// UID, and shared by every copy of the item after that, so the parse does none of this work and a fetch does it once.
// The work per entry is bounded: no form of a link or id longer than maxLegacyLen, at most maxLegacyPad padded
// forms, each hashed without being built; the URL of a form is only made when the store asks (LegacyURL).
func (it *Item) LegacyKeys() []LegacyKey {
	if it.legacyKeys == nil {
		return it.makeLegacyKeys()
	}
	c := it.legacyKeys
	c.once.Do(func() { c.keys = it.makeLegacyKeys() })
	return c.keys
}

// legacyKeys holds an item's legacy keys once made; AssignUIDs gives each kept item one, which its copies share.
type legacyKeys struct {
	once sync.Once
	keys []LegacyKey
}

// makeLegacyKeys makes the keys LegacyKeys returns.
func (it *Item) makeLegacyKeys() []LegacyKey {
	l := &it.legacy
	// Every key hashes the guid and the title too: past maxLegacyLen there is none, so the work stays bounded.
	if l.counter || it.UID == "" || len(l.guid) > maxLegacyLen || len(it.Title) > maxLegacyLen {
		return nil
	}
	var oldGUIDs []oldGUID
	if l.mode != DedupLink && l.mode != DedupLinkTitle {
		oldGUIDs = l.src.oldGUIDs(it.GUID) // the link modes key by the link alone
	}
	oldLinks := l.src.oldLinks(it.RawLink)
	if len(oldGUIDs) == 0 && len(oldLinks) == 0 {
		return nil
	}
	guids := append([]oldGUID{{guid: l.guid, exact: true}}, oldGUIDs...)
	links := append([]oldLink{{link: it.RawLink, exact: true}}, oldLinks...)
	var out []LegacyKey
	have := map[string]bool{it.UID: true, it.AltUID: true, "": true}
	add := func(k LegacyKey) {
		if !have[k.UID] {
			have[k.UID] = true
			out = append(out, k)
		}
	}
	for gi, g := range guids {
		for li, ol := range links {
			if gi == 0 && li == 0 {
				continue
			}
			lu, la := keysFor(l.mode, g.guid, ol, it.Title, l.guidRepeated, l.linkShared, l.n, it.fallbackUID)
			titled := "l:" + linkHash("", "", ol, sep, it.Title)
			own := li == 0
			// A guid key names the entry only when the guid form is its own; a link key does not depend on the guid.
			named := func(k string) bool { return (g.exact && strings.HasPrefix(k, "g:")) || k == titled }
			exact := g.exact && ol.exact
			add(LegacyKey{UID: lu, Exact: exact, Tomb: exact || named(lu), link: ol, own: own})
			add(LegacyKey{UID: la, Tomb: named(la), link: ol, own: own})
		}
	}
	return out
}

// LegacyURL is the url 1.8.1 stored with the entry under k: the entry's own URL for a key of its current link, else
// feedburner:origLink when there is one, as now, else that form of the link resolved against the feed address.
func (it *Item) LegacyURL(k LegacyKey) string {
	switch {
	case k.own:
		return it.URL
	case it.legacy.origURL != "":
		return it.legacy.origURL
	}
	return sanitize.ResolveURL(k.link.String(), it.legacy.feedURL)
}

// ContentHash is h(title | url | author | sanitized content_html). Fields are
// joined with 0x1f. Dates are excluded so a re-dated item is not "changed".
func ContentHash(title, url, author, sanitizedHTML string) string {
	return H(title + sep + url + sep + author + sep + sanitizedHTML)
}

// TextHash is h(title | content_text).
func TextHash(title, contentText string) string {
	return H(title + sep + contentText)
}
