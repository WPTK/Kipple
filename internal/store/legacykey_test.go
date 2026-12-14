package store

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/fetch"
)

// atomEntry is one Atom entry: an empty id leaves the element out; href is written into the attribute as given.
type atomEntry struct{ id, title, href string }

// atomDoc writes an Atom feed by hand, without dates: the commit takes the last entry as the oldest.
func atomDoc(es ...atomEntry) []byte {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Feed</title><id>urn:feed</id>`)
	for _, x := range es {
		b.WriteString(`<entry>`)
		if x.id != "" {
			fmt.Fprintf(&b, `<id>%s</id>`, x.id)
		}
		fmt.Fprintf(&b, `<title>%s</title><link href="%s"/><summary>body %s</summary></entry>`, x.title, x.href, x.title)
	}
	b.WriteString(`</feed>`)
	return []byte(b.String())
}

const (
	six       = "https://ex.com/6"
	sixPadded = six + "  "     // what a feed writes; 1.7 trims it
	sixStored = six + "%20%20" // what 1.8.1 (gofeed 1.5) made of it, and stored
)

var sixKey = "l:" + fetch.H(sixStored) // the uid 1.8.1 stored it under

// seed18 stores the entry as 1.8.1 did: a document whose href is literally the escaped form gives exactly 1.8.1's
// key and url.
func (e *env) seed18(feedID int64, title string) int64 {
	e.t.Helper()
	require.Equal(e.t, 1, e.fetchBody(feedID, atomDoc(atomEntry{"", title, sixStored})).New)
	return scalar[int64](e.t, e.db.Reader(), "SELECT id FROM items WHERE feed_id = ? AND uid = ?", feedID, sixKey)
}

func (e *env) lastNote(feedID int64) string {
	e.t.Helper()
	return scalar[string](e.t, e.db.Reader(), "SELECT COALESCE(note,'') FROM fetch_log WHERE feed_id = ? ORDER BY id DESC LIMIT 1", feedID)
}

// An article stored on 1.x under a link 1.5 escaped is found under that key on 2.0 and kept: same id, same key, same
// read and starred state, the link corrected, and not marked changed.
func TestLegacyKeyKeepsArticle(t *testing.T) {
	t.Parallel()
	for _, v := range []struct {
		name          string
		read, starred int
	}{{"read", 1, 0}, {"unread", 0, 0}, {"starred", 1, 1}} {
		t.Run(v.name, func(t *testing.T) {
			e := newEnv(t)
			id := e.addFeed("http://a.example/feed")
			row := e.seed18(id, "Six")
			e.exec("UPDATE items SET read = ?, starred = ? WHERE id = ?", v.read, v.starred, row)
			e.clk.Advance(time.Hour)

			require.Equal(t, 0, e.fetchBody(id, atomDoc(atomEntry{"", "Six", sixPadded})).New)
			require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE feed_id = ?", id))
			require.Equal(t, 1, e.count(`SELECT count(*) FROM items WHERE id = ? AND uid = ? AND url = ? AND read = ? AND starred = ?
				AND content_changed_at IS NULL`, row, sixKey, six, v.read, v.starred))
			require.Contains(t, e.lastNote(id), "legacy_keys: 1")
		})
	}
}

// A trimmed article's tombstone under its 1.x key keeps it from coming back: with live rows in the feed, with every row
// trimmed, and after the feed's address was edited. The tombstone stays under the old key and is refreshed. The key
// here is a link and title key (link_title mode); a link key without the title is the entry's too, since Kipple reads
// from the document that its href really had the spaces 1.5 escaped.
func TestLegacyKeyTombstone(t *testing.T) {
	t.Parallel()
	keep := atomEntry{"urn:keep", "Keep", "https://ex.com/keep"}
	titledKey := "l:" + fetch.H(sixStored+"\x1f"+"Six")
	for _, v := range []struct {
		name     string
		withKeep bool
		urlEdit  bool
	}{{"live rows", true, false}, {"every row trimmed", false, false}, {"after an address edit", false, true}} {
		t.Run(v.name, func(t *testing.T) {
			e := newEnv(t)
			id := e.addFeed("http://a.example/feed")
			e.exec("UPDATE feeds SET dedup_mode = 'link_title' WHERE id = ?", id)
			var es []atomEntry
			if v.withKeep {
				es = append(es, keep)
			}
			require.Equal(t, len(es)+1, e.fetchBody(id, atomDoc(append(es, atomEntry{"", "Six", sixStored})...)).New)
			e.trimToTombstone(id, titledKey)
			if v.urlEdit {
				e.exec("UPDATE feeds SET url_succeeded = 0 WHERE id = ?", id)
			}
			e.clk.Advance(time.Hour)

			require.Equal(t, 0, e.fetchBody(id, atomDoc(append(es, atomEntry{"", "Six", sixPadded})...)).New)
			require.Equal(t, 1, e.count("SELECT count(*) FROM trimmed_items WHERE feed_id = ? AND uid = ? AND last_seen_at = ?",
				id, titledKey, e.clk.Now().Unix()))
			require.Equal(t, 1, e.count("SELECT count(*) FROM trimmed_items WHERE feed_id = ?", id), "the tombstone is not moved")
		})
	}
	t.Run("padded link key without the title", func(t *testing.T) {
		e := newEnv(t)
		id := e.addFeed("http://a.example/feed")
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", "Six", sixStored})).New)
		e.trimToTombstone(id, sixKey)
		e.clk.Advance(time.Hour)
		require.Equal(t, 0, e.fetchBody(id, atomDoc(atomEntry{"", "Six", sixPadded})).New)
		require.Equal(t, 1, e.count("SELECT count(*) FROM trimmed_items WHERE feed_id = ? AND uid = ? AND last_seen_at = ?",
			id, sixKey, e.clk.Now().Unix()))
	})
	// Many trimmed articles of a feed whose every href has spaces after it: none comes back.
	t.Run("every href padded", func(t *testing.T) {
		e := newEnv(t)
		id := e.addFeed("http://a.example/feed")
		var stored, padded []atomEntry
		for i := range 30 {
			u := fmt.Sprintf("https://ex.com/p/%d", i)
			stored = append(stored, atomEntry{"", fmt.Sprintf("Post %d", i), u + "%20"})
			padded = append(padded, atomEntry{"", fmt.Sprintf("Post %d", i), u + " "})
		}
		require.Equal(t, 30, e.fetchBody(id, atomDoc(stored...)).New)
		for i := range 30 {
			e.trimToTombstone(id, "l:"+fetch.H(fmt.Sprintf("https://ex.com/p/%d%%20", i)))
		}
		require.Equal(t, 0, e.fetchBody(id, atomDoc(padded...)).New)
	})
}

// A legacy key is not taken when it may name another article.
func TestLegacyKeyRefused(t *testing.T) {
	t.Parallel()
	t.Run("another entry of the document owns the key", func(t *testing.T) {
		e := newEnv(t)
		id := e.addFeed("http://a.example/feed")
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", "Six", six + "%20"})).New)
		row := scalar[int64](t, e.db.Reader(), "SELECT id FROM items WHERE feed_id = ?", id)
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", "Six", six + " "}, atomEntry{"", "Other", six + "%20"})).New)
		require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE id = ? AND uid = ?", row, "l:"+fetch.H(six+"%20")))
	})
	t.Run("stored url is neither the new nor the old", func(t *testing.T) {
		e := newEnv(t)
		id := e.addFeed("http://a.example/feed")
		row := e.seed18(id, "Six")
		e.exec("UPDATE items SET url = 'https://ex.com/elsewhere' WHERE id = ?", row)
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", "Six", sixPadded})).New)
		require.Contains(t, e.lastNote(id), "legacy_key_refused: 1")
	})
	t.Run("first adoption with another title", func(t *testing.T) {
		e := newEnv(t)
		id := e.addFeed("http://a.example/feed")
		row := e.seed18(id, "Old")
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", "New", sixPadded})).New)
		require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE id = ? AND title = 'Old' AND uid = ?", row, sixKey))
		require.Contains(t, e.lastNote(id), "legacy_key_refused: 1")
		require.Equal(t, 1, e.count("SELECT keep FROM fetch_log WHERE feed_id = ? ORDER BY id DESC LIMIT 1", id))
	})
	// An href ending in a no-break space: 1.8.1 stored .../6%C2%A0 for it, as 2.0 does, so .../6 is another article's
	// address, whatever its title.
	for _, title := range []string{"Other", "Six"} {
		t.Run("no-break space "+title, func(t *testing.T) {
			e := newEnv(t)
			id := e.addFeed("http://a.example/feed")
			require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", title, six})).New)
			require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", "Six", six + "&#160;"})).New)
			require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE feed_id = ? AND title = ? AND uid = ?", id, title, "l:"+fetch.H(six)))
		})
		t.Run("no-break space tombstone "+title, func(t *testing.T) {
			e := newEnv(t)
			id := e.addFeed("http://a.example/feed")
			require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", title, six})).New)
			e.trimToTombstone(id, "l:"+fetch.H(six))
			require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", "Six", six + "&#160;"})).New)
		})
	}
	// Line feeds round it: 1.5 could not read the href, kept it whole, and 1.8.1 trimmed the no-break space with the
	// line feeds, so it stored this very entry under .../6. A row there is taken as 1.8.1 would have taken it, under
	// the title rule of a link key; a tombstone there keeps the entry out.
	const nbspLF = "&#10;" + six + "&#160;&#10;"
	t.Run("no-break space in line feeds, row with the title", func(t *testing.T) {
		e := newEnv(t)
		id := e.addFeed("http://a.example/feed")
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", "Six", six})).New)
		require.Equal(t, 0, e.fetchBody(id, atomDoc(atomEntry{"", "Six", nbspLF})).New)
	})
	t.Run("no-break space in line feeds, row with another title", func(t *testing.T) {
		e := newEnv(t)
		id := e.addFeed("http://a.example/feed")
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", "Other", six})).New)
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", "Six", nbspLF})).New)
		require.Contains(t, e.lastNote(id), "legacy_key_refused: 1")
	})
	t.Run("no-break space in line feeds, tombstone", func(t *testing.T) {
		e := newEnv(t)
		id := e.addFeed("http://a.example/feed")
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", "Six", six})).New)
		e.trimToTombstone(id, "l:"+fetch.H(six))
		require.Equal(t, 0, e.fetchBody(id, atomDoc(atomEntry{"", "Six", nbspLF})).New)
	})
	// A page whose address really ends in %20, trimmed, then a new article at the address without it: an href with no
	// spaces after it has no padded key, so the tombstone is not looked at.
	t.Run("tombstone of a page ending in %20", func(t *testing.T) {
		e := newEnv(t)
		id := e.addFeed("http://a.example/feed")
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", "Old", six + "%20"})).New)
		e.trimToTombstone(id, "l:"+fetch.H(six+"%20"))
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", "Brand new", six})).New)
	})
	t.Run("row of a page ending in %20, another title", func(t *testing.T) {
		e := newEnv(t)
		id := e.addFeed("http://a.example/feed")
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", "Episode 5", six + "%20"})).New)
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", "Episode 6", six})).New)
	})
	t.Run("row of a page ending in %20, same title", func(t *testing.T) {
		e := newEnv(t)
		id := e.addFeed("http://a.example/feed")
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", "Episode", six + "%20"})).New)
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", "Episode", six})).New)
	})
}

// Once adopted, the row is found again on every fetch with nothing to change, and a later title edit updates it in
// place.
func TestLegacyKeyStable(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	row := e.seed18(id, "Six")
	require.Equal(t, 0, e.fetchBody(id, atomDoc(atomEntry{"", "Six", sixPadded})).New)
	for range 2 {
		e.clk.Advance(time.Hour)
		info := e.fetchBody(id, atomDoc(atomEntry{"", "Six", sixPadded}))
		require.Equal(t, 0, info.New)
		require.Equal(t, 0, info.Updated)
		require.Contains(t, e.lastNote(id), "legacy_keys: 1")
	}
	info := e.fetchBody(id, atomDoc(atomEntry{"", "Six, edited", sixPadded}))
	require.Equal(t, 0, info.New)
	require.Equal(t, 1, info.Updated)
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE feed_id = ?", id))
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE id = ? AND uid = ? AND title = 'Six, edited'", row, sixKey))
}

// The stored key is never renamed, so going back to 1.8.1 finds the article. An article first stored on 2.0 has no
// 1.x key, and 1.8.1 brings it in once more: the known limit of a rollback.
func TestLegacyKeyRollback(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	row := e.seed18(id, "Six")
	require.Equal(t, 0, e.fetchBody(id, atomDoc(atomEntry{"", "Six", sixPadded})).New)
	require.Equal(t, 0, e.fetchBody(id, atomDoc(atomEntry{"", "Six", sixStored})).New, "1.8.1's document")
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE id = ? AND uid = ? AND url = ?", row, sixKey, sixStored))

	fresh := e.addFeed("http://b.example/feed")
	require.Equal(t, 1, e.fetchBody(fresh, atomDoc(atomEntry{"", "Six", sixPadded})).New)
	require.Equal(t, 1, e.fetchBody(fresh, atomDoc(atomEntry{"", "Six", sixStored})).New)
}

// A re-key the owner asked for does not take a row a legacy key adopted in the same commit.
func TestLegacyKeyAdoptedRowNotRekeyed(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	row := e.seed18(id, "Six")
	e.exec("UPDATE feeds SET rekey_pending = 1 WHERE id = ?", id)
	// Both hrefs are padded alike: a link 1.7 gives with two different 1.5 forms would have none.
	require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", "Six", sixPadded}, atomEntry{"urn:guid", "Guid", sixPadded})).New)
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE id = ? AND uid = ? AND title = 'Six'", row, sixKey))
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE feed_id = ? AND uid = ? AND read = 1", id, "g:"+fetch.H("urn:guid")))
}

// A legacy key is found when its entry falls in the second chunk of a large document.
func TestLegacyKeyAcrossChunks(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id)
	filler := func(n int) []atomEntry {
		out := make([]atomEntry, n)
		for i := range out {
			out[i] = atomEntry{fmt.Sprintf("urn:u%d", i), fmt.Sprintf("u%d", i), fmt.Sprintf("https://ex.com/u%d", i)}
		}
		return out
	}
	row := e.seed18(id, "Six")
	e.exec("UPDATE items SET read = 1, starred = 1 WHERE id = ?", row)
	// No dates: the first entry of the document is the newest, so it is in the last chunk.
	doc := append([]atomEntry{{"", "Six", sixPadded}}, filler(510)...)
	require.Greater(t, len(doc), chunkThreshold)
	require.Equal(t, 510, e.fetchBody(id, atomDoc(doc...)).New)
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE id = ? AND uid = ? AND read = 1 AND starred = 1", row, sixKey))
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE title = 'Six'"))
}

// Two entries whose ids 1.5 made one (dot segments under xml:base) share one legacy key; 1.5 kept only the first. The
// tombstone under it keeps one of them out, also when they fall in different chunks of a large document: the other
// comes in as new.
func TestLegacyKeyTombstoneOncePerCommit(t *testing.T) {
	t.Parallel()
	const plain = "https://ids.ex.com/b"
	filler := func(n int) []atomEntry {
		out := make([]atomEntry, n)
		for i := range out {
			out[i] = atomEntry{fmt.Sprintf("urn:u%d", i), fmt.Sprintf("u%d", i), fmt.Sprintf("https://ex.com/u%d", i)}
		}
		return out
	}
	a := atomEntry{"https://ids.ex.com/x/../b", "A", "https://ex.com/a"}
	b := atomEntry{"https://ids.ex.com/y/../b", "B", "https://ex.com/b"}
	for _, v := range []struct {
		name    string
		fillers int
	}{{"one chunk", 0}, {"two chunks", 510}} {
		t.Run(v.name, func(t *testing.T) {
			e := newEnv(t)
			id := e.addFeed("http://a.example/feed")
			e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id)
			require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{plain, "A", "https://ex.com/a"})).New)
			e.trimToTombstone(id, "g:"+fetch.H(plain))
			// No dates: the first entry of the document is the newest, so a and b are in different chunks.
			doc := append(append([]atomEntry{a}, filler(v.fillers)...), b)
			require.Equal(t, v.fillers+1, e.fetchBody(id, atomDocBase("https://ex.com/", doc...)).New)
			require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE feed_id = ? AND title IN ('A', 'B')", id))
		})
	}
}

// 1.5 stored .../6%20 "Part 1" (since trimmed) and .../6 "Part 2"; 1.7 makes both links .../6. Which of the two
// entries had the space is not told by the link 1.7 gives, so neither gets a padded key, and Part 1 comes in once
// more (docs/design.md §4.8, not covered).
func TestLegacyKeyLinksBecomeEqual(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	require.Equal(t, 2, e.fetchBody(id, atomDoc(atomEntry{"", "Part 1", six + "%20"}, atomEntry{"", "Part 2", six})).New)
	e.trimToTombstone(id, "l:"+fetch.H(six+"%20"))
	require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"", "Part 1", six + " "}, atomEntry{"", "Part 2", six})).New)
}

// atomDocBase is atomDoc with an xml:base on the feed element, in scope for every entry.
func atomDocBase(base string, es ...atomEntry) []byte {
	const open = `<feed xmlns="http://www.w3.org/2005/Atom">`
	return []byte(strings.Replace(string(atomDoc(es...)), open, `<feed xmlns="http://www.w3.org/2005/Atom" xml:base="`+base+`">`, 1))
}

// An Atom id with dot segments that 1.5 resolved under xml:base is found under that form, even after the entry's link
// changed. Without a base 1.5 kept the id as written, so the form without dots is another entry's id, and a row under
// it is not taken.
func TestLegacyKeyIDDots(t *testing.T) {
	t.Parallel()
	const dotted, plain = "https://ids.ex.com/a/../b", "https://ids.ex.com/b"
	t.Run("under a base", func(t *testing.T) {
		e := newEnv(t)
		id := e.addFeed("http://a.example/feed")
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{plain, "Dots", "https://ex.com/one"})).New)
		row := scalar[int64](t, e.db.Reader(), "SELECT id FROM items WHERE feed_id = ?", id)
		require.Equal(t, 0, e.fetchBody(id, atomDocBase("https://ex.com/", atomEntry{dotted, "Dots", "two"})).New)
		require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE id = ? AND uid = ? AND url = 'https://ex.com/two'", row, "g:"+fetch.H(plain)))
	})
	t.Run("no base: another article's id", func(t *testing.T) {
		e := newEnv(t)
		id := e.addFeed("http://a.example/feed")
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"https://ex.com/b", "Old post", "https://ex.com/old"})).New)
		row := scalar[int64](t, e.db.Reader(), "SELECT id FROM items WHERE feed_id = ?", id)
		e.exec("UPDATE items SET read = 1, starred = 1 WHERE id = ?", row)
		info := e.fetchBody(id, atomDoc(atomEntry{"https://ex.com/x/../b", "New post", "/new"}))
		require.Equal(t, 1, info.New)
		require.Equal(t, 0, info.Updated)
		require.Equal(t, 1, e.count(`SELECT count(*) FROM items WHERE id = ? AND title = 'Old post' AND url = 'https://ex.com/old'
			AND read = 1 AND starred = 1`, row))
	})
	// 1.5 took an empty xml:base, or one with a line feed at either end that does not parse, as no base.
	for _, base := range []string{"", "&#10;https://ex.com/", "https://ex.com/&#10;"} {
		t.Run(fmt.Sprintf("base %q is no base: another article's id", base), func(t *testing.T) {
			e := newEnv(t)
			id := e.addFeed("http://a.example/feed")
			require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"https://ex.com/b", "Old post", "https://ex.com/old"})).New)
			row := scalar[int64](t, e.db.Reader(), "SELECT id FROM items WHERE feed_id = ?", id)
			e.exec("UPDATE items SET read = 1, starred = 1 WHERE id = ?", row)
			info := e.fetchBody(id, atomDocBase(base, atomEntry{"https://ex.com/x/../b", "New post", "https://ex.com/new"}))
			require.Equal(t, 1, info.New)
			require.Equal(t, 0, info.Updated)
			require.Equal(t, 1, e.count(`SELECT count(*) FROM items WHERE id = ? AND title = 'Old post' AND url = 'https://ex.com/old'
				AND read = 1 AND starred = 1`, row))
		})
	}
	t.Run("no base: a tombstone under the form without dots is not the entry's", func(t *testing.T) {
		e := newEnv(t)
		id := e.addFeed("http://a.example/feed")
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"https://ex.com/b", "Old post", "https://ex.com/old"})).New)
		e.trimToTombstone(id, "g:"+fetch.H("https://ex.com/b"))
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"https://ex.com/x/../b", "New post", "/new"})).New)
	})
}

// KnownItems, which full text and the filters' pre-evaluation use before the commit, knows an item by its legacy keys
// the way the commit does: a live row under any of them, a tombstone only under one marked Tomb.
func TestKnownItems(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	const seven, eight = "https://ex.com/7", "https://ex.com/8"
	const plain, dotted = "https://ids.ex.com/8", "https://ids.ex.com/x/../8"
	require.Equal(t, 3, e.fetchBody(id, atomDoc(
		atomEntry{"", "Six", sixStored}, atomEntry{"", "Seven", seven + "%20%20"}, atomEntry{plain, "Eight", eight})).New)
	e.trimToTombstone(id, "l:"+fetch.H(seven+"%20%20"))
	e.trimToTombstone(id, "g:"+fetch.H(plain))
	e.mkFilter(newFilter("mute", "nothing matches this"))

	res := e.okResult(e.snap(id), atomDoc(
		atomEntry{"", "Six", sixPadded},           // a live row under an exact legacy key
		atomEntry{"", "Seven", seven + "  "},      // a tombstone under a padded link key, the entry's own
		atomEntry{dotted, "Eight", eight},         // a tombstone under a key that is not Tomb (dot-free id, no base)
		atomEntry{"", "Nine", "https://ex.com/9"}, // unrelated
	))
	byTitle := map[string]string{}
	for _, it := range res.Feed.Items {
		byTitle[it.Title] = it.UID
	}
	known, err := e.db.KnownItems(e.ctx, id, res.Feed.Items)
	require.NoError(t, err)
	require.True(t, known[byTitle["Six"]])
	require.True(t, known[byTitle["Seven"]])
	require.False(t, known[byTitle["Eight"]])
	require.False(t, known[byTitle["Nine"]])

	p := e.db.preEvaluate(e.ctx, res, res.Feed.Items)
	require.NotNil(t, p)
	require.NotContains(t, p.results, byTitle["Six"])
	require.NotContains(t, p.results, byTitle["Seven"])
	require.Contains(t, p.results, byTitle["Eight"])
	require.Contains(t, p.results, byTitle["Nine"])
}

// KnownItems takes a row under a legacy key only where the commit would: a row the commit refuses (another title,
// another URL, a key another entry of the document owns) leaves the item new, so full text still picks it.
func TestKnownItemsRowChecks(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	const seven, eight = "https://ex.com/7", "https://ex.com/8"
	require.Equal(t, 3, e.fetchBody(id, atomDoc(
		atomEntry{"", "Episode 5", six + "%20"}, atomEntry{"", "Seven", seven + "%20"}, atomEntry{"", "Eight", eight + "%20"})).New)
	e.exec("UPDATE items SET url = 'https://ex.com/elsewhere' WHERE feed_id = ? AND title = 'Seven'", id)

	res := e.okResult(e.snap(id), atomDoc(
		atomEntry{"", "Episode 6", six},            // no spaces after it: no padded key
		atomEntry{"", "Seven", seven + " "},        // the row has another URL: refused
		atomEntry{"", "Eight", eight + " "},        // taken
		atomEntry{"", "Owner", "https://ex.com/9"}, // unrelated
	))
	byTitle := map[string]string{}
	for _, it := range res.Feed.Items {
		byTitle[it.Title] = it.UID
	}
	known, err := e.db.KnownItems(e.ctx, id, res.Feed.Items)
	require.NoError(t, err)
	require.False(t, known[byTitle["Episode 6"]])
	require.False(t, known[byTitle["Seven"]])
	require.True(t, known[byTitle["Eight"]])
	require.False(t, known[byTitle["Owner"]])

	// The key of Eight's row is the uid of another entry of the document: that entry owns it.
	res = e.okResult(e.snap(id), atomDoc(atomEntry{"", "Eight", eight + " "}, atomEntry{"", "Eight", eight + "%20"}))
	known, err = e.db.KnownItems(e.ctx, id, res.Feed.Items)
	require.NoError(t, err)
	for _, it := range res.Feed.Items {
		require.True(t, known[it.UID] == (it.UID == "l:"+fetch.H(eight+"%20")), it.UID)
	}
}
