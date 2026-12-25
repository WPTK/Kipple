package fetch

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"hash"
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

// hashOf is a hash that has read the parts one after the other, and endHash is H of what one read and of more parts,
// without that string being built.
func hashOf(parts ...string) hash.Hash {
	h := sha256.New()
	addTo(h, parts)
	return h
}

func endHash(h hash.Hash, more ...string) string {
	addTo(h, more)
	return hex.EncodeToString(h.Sum(nil)[:16])
}

func addTo(h hash.Hash, parts []string) {
	var buf [512]byte
	for _, p := range parts {
		for len(p) > 0 {
			n := copy(buf[:], p)
			h.Write(buf[:n])
			p = p[n:]
		}
	}
}

// keySource is what an entry's keys are made of: its guid (trimmed), link and title. When one of them is not kept
// (Item.identify), long stands for all three.
type keySource struct {
	guid, link, title string
	long              *longKeys
}

// keyStart is what an entry's keys start with. All that a key may have after it is short, or the text.
type keyStart int

const (
	byGUID keyStart = iota
	byGUIDLink
	byLink
	byLinkTitle
	byTitle
	keyStarts
)

// longKeys are hashes that have read what the entry's keys start with, made when its whole guid, link and title were there.
type longKeys struct {
	begun            [keyStarts]hash.Hash
	oldGUIDLink      hash.Hash // byGUIDLink for the gofeed 1.5 form of the guid, when there is one
	hasGUID, hasLink bool
	noLegacy         bool // the guid or the title is longer than legacy keys are made of
}

func (it *Item) keySource() keySource {
	return keySource{strings.TrimSpace(it.GUID), it.RawLink, it.Title, it.long}
}

func (k keySource) hasGUID() bool { return k.guid != "" || k.long != nil && k.long.hasGUID }
func (k keySource) hasLink() bool { return k.link != "" || k.long != nil && k.long.hasLink }

// hash is a hash that has read one of the starts.
func (k keySource) hash(start keyStart) hash.Hash {
	if k.long != nil {
		h, _ := k.long.begun[start].(hash.Cloner).Clone() // crypto/sha256's never fails
		return h
	}
	switch start {
	case byGUID:
		return hashOf(k.guid)
	case byGUIDLink:
		return hashOf(k.guid, "|", k.link)
	case byLink:
		return hashOf(k.link)
	case byLinkTitle:
		return hashOf(k.link, sep, k.title)
	default:
		return hashOf(k.title)
	}
}

// begin makes the hashes that stand for k. old are the gofeed 1.5 forms of its guid, one at most.
func (k keySource) begin(old []oldGUID) *longKeys {
	l := &longKeys{hasGUID: k.hasGUID(), hasLink: k.hasLink(), noLegacy: len(k.guid) > maxLegacyLen || len(k.title) > maxLegacyLen}
	for start := range keyStarts {
		l.begun[start] = k.hash(start)
	}
	for _, g := range old {
		l.oldGUIDLink = hashOf(g.guid, "|", k.link)
	}
	return l
}

// withOldGUID is k with the gofeed 1.5 form of its guid.
func (k keySource) withOldGUID(g string) keySource {
	k.guid = g
	if k.long != nil {
		l := *k.long
		l.begun[byGUID], l.begun[byGUIDLink] = hashOf(g), l.oldGUIDLink
		k.long = &l
	}
	return k
}

// fallbackUID is the last-resort uid of an entry with no guid and no link: 'h:' + h(title 0x1f text), and for an entry
// whose HTML was cut, a hash of the whole text before the cut, so two entries alike in the part that was kept stay two.
func (it *Item) fallbackUID() string {
	h := it.keySource().hash(byTitle)
	if it.cutKey == "" {
		return "h:" + endHash(h, sep, it.ContentText)
	}
	return "h:" + endHash(h, sep, it.ContentText, sep, it.cutKey)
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
// Items must already carry RawLink, GUID, Title and ContentText, or what stands for them (Item.identify).
func AssignUIDs(items []Item, mode string) (kept []Item, notes []string) {
	if len(items) > 0 {
		kept = make([]Item, 0, len(items)) // at most every item is kept; an empty document still returns nil
	}
	seenUID := make(map[string]bool, len(items))
	guids, links := make([]string, len(items)), make([]string, len(items)) // hashes of them, "" for none
	guidTotal := make(map[string]int, len(items))                          // occurrences per guid in the whole document
	linkTotal := make(map[string]int, len(items))                          // occurrences per link among the guid-less items
	for i := range items {
		k := items[i].keySource()
		if k.hasLink() {
			links[i] = endHash(k.hash(byLink))
		}
		if k.hasGUID() {
			guids[i] = endHash(k.hash(byGUID))
			guidTotal[guids[i]]++
		} else if links[i] != "" {
			linkTotal[links[i]]++
		}
	}
	guidCount := make(map[string]int, len(items))
	badGUIDs, guided := 0, 0 // duplicated guids among the non-empty ones

	for i := range items {
		it := &items[i]
		source, guid := it.keySource(), guids[i]
		repeated, shared := guidTotal[guid] > 1, linkTotal[links[i]] > 1
		if guid != "" {
			guided++
			if guidCount[guid] > 0 {
				badGUIDs++
			}
		}

		n := guidCount[guid]
		uid, alt := keysFor(mode, source, repeated, shared, n, it.fallbackUID)
		counter := false
		if repeated && mode != DedupLink && mode != DedupLinkTitle {
			// Pathological: same guid and same link repeated. Keep
			// bumping the counter until the key is free.
			for k := n + 1; seenUID[uid]; k++ {
				uid = "g:" + endHash(source.hash(byGUIDLink), "|", strconv.Itoa(k))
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
		l.mode, l.guid, l.guidRepeated, l.linkShared, l.n, l.counter = mode, source.guid, repeated, shared, n, counter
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
	return it.AltUID != "" && it.AltUID == "l:"+endHash(it.keySource().hash(byLinkTitle))
}

// keysFor is an entry's uid and its other key (AltUID) in a dedup mode, from its guid, link and title and from
// whether the guid is repeated, or the link shared by guid-less entries, in the document. n is how many entries
// with this guid came before it. AssignUIDs adds the counter key of a guid and link both repeated.
func keysFor(mode string, k keySource, guidRepeated, linkShared bool, n int, fallback func() string) (uid, alt string) {
	hasLink := k.hasLink()
	switch mode {
	case DedupLink:
		if hasLink {
			uid = "l:" + endHash(k.hash(byLink))
		} else {
			uid = fallback()
		}
	case DedupLinkTitle:
		if hasLink {
			uid = "l:" + endHash(k.hash(byLinkTitle))
		} else {
			uid = fallback()
		}
	default: // auto
		switch {
		case k.hasGUID():
			uid = "g:" + endHash(k.hash(byGUID))
			if hasLink {
				alt = "g:" + endHash(k.hash(byGUIDLink))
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
					uid = "g:" + endHash(k.hash(byGUID), "|", strconv.Itoa(n))
				}
			}
		case linkShared:
			// Every guid-less entry that shares its link with another one (a feed
			// whose entries all point at one page) is keyed by link and title, the
			// link_title key, so none is dropped for its link and none replaces
			// another's row. Like a repeated guid, this depends on whether the
			// link is shared in this document; alt is the key on the other side.
			uid = "l:" + endHash(k.hash(byLinkTitle))
			alt = "l:" + endHash(k.hash(byLink))
		case hasLink:
			uid = "l:" + endHash(k.hash(byLink))
			alt = "l:" + endHash(k.hash(byLinkTitle))
		default:
			uid = fallback()
		}
	}
	return uid, alt
}

// LegacyKeys are the keys a 1.x release (gofeed 1.5) stored this entry under where they differ from UID and AltUID:
// the keys of every pair of a guid form and a link form, the current ones and the 1.5 ones, but the current pair, in
// the repeat and shared state of the document AssignUIDs keyed it in. A key that is UID or AltUID, or repeats an
// earlier one, is left out; a counter key has none. Exact and Tomb are as LegacyKey says: the primary key of an exact
// guid form is exact (every link form is the one 1.8.1 stored for this entry), and a tombstone is the entry's under
// an exact key, a guid key of an exact guid form or a link and title key, as for AltUID (CarriesTombstone). They are
// made on the first call, which the store makes only for an entry it did not find under UID, and shared by every
// copy of the item after that, so a fetch does this work once. The work per entry is bounded: at most two guid forms
// and three link forms, none longer than maxLegacyLen; the URL of a form is only made when the store asks
// (LegacyURL).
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
	if l.counter || it.UID == "" || len(l.guid) > maxLegacyLen || len(it.Title) > maxLegacyLen || it.long != nil && it.long.noLegacy {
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
	links := append([]string{it.RawLink}, oldLinks...)
	sources := make([]keySource, len(links)) // of the entry with each link form, and its link and title key, which no guid form changes
	titled := make([]string, len(links))
	for li, ol := range links {
		if sources[li] = (keySource{guid: l.guid, link: ol, title: it.Title}); li == 0 {
			sources[li].long = it.long
		}
		titled[li] = "l:" + endHash(sources[li].hash(byLinkTitle))
	}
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
			k := sources[li]
			if gi > 0 {
				k = k.withOldGUID(g.guid)
			}
			lu, la := keysFor(l.mode, k, l.guidRepeated, l.linkShared, l.n, it.fallbackUID)
			// A guid key names the entry only when the guid form is its own; a link key does not depend on the guid.
			named := func(k string) bool { return (g.exact && strings.HasPrefix(k, "g:")) || k == titled[li] }
			own := li == 0
			add(LegacyKey{UID: lu, Exact: g.exact, Tomb: g.exact || named(lu), link: ol, own: own})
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
	return sanitize.ResolveURL(k.link, it.legacy.feedURL)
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

// textHash is the item's TextHash, of the whole title also when only its first part is kept (CutWords).
func (it *Item) textHash() string {
	return endHash(it.keySource().hash(byTitle), sep, it.ContentText)
}
