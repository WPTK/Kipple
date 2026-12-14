package fetch

import (
	"bytes"
	"fmt"
	"runtime"
	"strings"
	"testing"

	gatom "github.com/mmcdole/gofeed/atom"
	"github.com/stretchr/testify/require"
)

// legacyAtom is an Atom document with one entry per body given, each written into <entry> as is, under an optional
// feed-level xml:base.
func legacyAtom(base string, entries ...string) []byte {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"`)
	if base != "" {
		b.WriteString(` xml:base="` + base + `"`)
	}
	b.WriteString(`><title>Legacy keys</title><id>urn:lk</id><updated>2026-09-20T10:00:00Z</updated>`)
	for _, e := range entries {
		b.WriteString(`<entry><updated>2026-09-20T10:00:00Z</updated>` + e + `</entry>`)
	}
	b.WriteString(`</feed>`)
	return []byte(b.String())
}

// legacyAtomAttrs is legacyAtom with attrs written into the feed element as given.
func legacyAtomAttrs(attrs string, entries ...string) []byte {
	const open = `<feed xmlns="http://www.w3.org/2005/Atom"`
	return []byte(strings.Replace(string(legacyAtom("", entries...)), open, open+" "+attrs, 1))
}

// legacyRSSBase is legacyRSS with an xml:base on the channel.
func legacyRSSBase(base string, items ...string) []byte {
	return []byte(strings.Replace(string(legacyRSS(items...)), "<channel>", `<channel xml:base="`+base+`">`, 1))
}

// onlyKeys checks that an item's legacy keys are exactly uids, in any order.
func onlyKeys(uids ...string) func(*testing.T, Item) {
	return func(t *testing.T, it Item) {
		var got []string
		for _, k := range it.LegacyKeys() {
			got = append(got, k.UID)
		}
		require.ElementsMatch(t, uids, got)
	}
}

func legacyRSS(items ...string) []byte {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>Legacy keys</title>` +
		`<link>https://lk.example.com/</link><description>d</description>`)
	for _, it := range items {
		b.WriteString(`<item>` + it + `</item>`)
	}
	b.WriteString(`</channel></rss>`)
	return []byte(b.String())
}

// bytesAllocated is the bytes f allocates.
func bytesAllocated(f func()) uint64 {
	var a, b runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&a)
	f()
	runtime.ReadMemStats(&b)
	return b.TotalAlloc - a.TotalAlloc
}

// A hostile feed (long hrefs, ids with dot segments, new ids on every fetch) makes every entry a candidate on every
// fetch, and three callers ask for its legacy keys (full text, the filters, the commit). The work per entry stays
// bounded whatever the link's length, and the keys are made once.
func TestLegacyKeysBoundedWork(t *testing.T) {
	const n = 200
	for _, tc := range []struct {
		name  string
		href  string
		limit uint64 // bytes for all entries, three callers
	}{
		{"href far past the bound", "https://ex.com/" + strings.Repeat("a", 4<<10), 1 << 20},
		{"href at the bound", "https://ex.com/" + strings.Repeat("a", maxLegacyLen-20), 8 << 20},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var entries []string
			for i := range n {
				entries = append(entries, fmt.Sprintf(`<title>T%d</title><id>https://ex.com/x/../%d</id><link href="%s%d  "/>`, i, i, tc.href, i))
			}
			f, err := ParseFeed(legacyAtom("https://ex.com/", entries...), ParseOptions{FeedURL: "https://ex.com/feed"})
			require.NoError(t, err)
			require.Len(t, f.Items, n)
			got := bytesAllocated(func() {
				for range 3 {
					for i := range f.Items {
						_ = f.Items[i].LegacyKeys()
					}
				}
			})
			t.Logf("%d bytes for %d entries", got, n)
			require.LessOrEqual(t, got, tc.limit, "%d bytes for %d entries", got, n)
		})
	}
}

// A long id or title is hashed into every key of the entry: past the bound the entry has no legacy key.
func TestLegacyKeysBoundedByIDAndTitle(t *testing.T) {
	const n = 200
	long := strings.Repeat("x", 64<<10)
	for _, tc := range []struct{ name, id, title string }{
		{"long id", "urn:" + long, "T"},
		{"long title", "urn:id", long},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var entries []string
			for i := range n {
				entries = append(entries, fmt.Sprintf(`<title>%s%d</title><id>%s%d</id><link href="https://ex.com/%d  "/>`, tc.title, i, tc.id, i, i))
			}
			f, err := ParseFeed(legacyAtom("", entries...), ParseOptions{FeedURL: "https://ex.com/feed", DedupMode: DedupAuto})
			require.NoError(t, err)
			require.Len(t, f.Items, n)
			got := bytesAllocated(func() {
				for i := range f.Items {
					_ = f.Items[i].LegacyKeys()
				}
			})
			t.Logf("%d bytes for %d entries", got, n)
			require.LessOrEqual(t, got, uint64(1<<20))
			require.Empty(t, f.Items[0].LegacyKeys())
		})
	}
}

func legacyKey(it Item, uid string) (LegacyKey, bool) {
	for _, k := range it.LegacyKeys() {
		if k.UID == uid {
			return k, true
		}
	}
	return LegacyKey{}, false
}

// TestLegacyKeys pins the keys Kipple 1.8.1 (gofeed 1.5.0) stored an entry under, where 1.7 gives the entry another
// uid. The oracle is the literal link or id 1.8.1 stored, hashed the way AssignUIDs does.
func TestLegacyKeys(t *testing.T) {
	pad := func(n int) string { return strings.Repeat(" ", n) }
	enc := func(n int) string { return strings.Repeat("%20", n) }
	const six = "https://lk.example.net/6"
	type want struct {
		uid, url    string
		exact, tomb bool
		checkFlags  bool
		absent      bool
	}
	const dotsEntry = `<title>T</title><id>https://ids.lk.example.org/a/../b</id><link href="https://lk.example.net/one.html"/>`
	dotsInexact := want{uid: "g:" + H("https://ids.lk.example.org/b"), exact: false, tomb: false, checkFlags: true}
	cases := []struct {
		name  string
		body  []byte
		mode  string
		item  int
		wants []want
		none  bool                   // no legacy key at all
		check func(*testing.T, Item) // extra checks
	}{
		// The spaces were really there (the document is read a second time for what 1.7 trims): the key is the one
		// 1.8.1 gave this very entry, so it is exact and a tombstone under it is the entry's.
		{name: "atom one trailing space", body: legacyAtom("", `<title>T</title><link href="`+six+pad(1)+`"/>`),
			wants: []want{{uid: "l:" + H(six+enc(1)), url: six + enc(1), exact: true, tomb: true, checkFlags: true}}},
		{name: "atom two trailing spaces", body: legacyAtom("", `<title>T</title><link href="`+six+pad(2)+`"/>`),
			check: onlyKeys("l:"+H(six+enc(2)), "l:"+H(six+enc(2)+sep+"T")),
			wants: []want{
				{uid: "l:" + H(six+enc(2)), url: six + enc(2), exact: true, tomb: true, checkFlags: true},
				{uid: "l:" + H(six+enc(2)+sep+"T"), url: six + enc(2), exact: false, tomb: true, checkFlags: true},
			}},
		{name: "atom sixteen trailing spaces", body: legacyAtom("", `<title>T</title><link href="`+six+pad(16)+`"/>`),
			wants: []want{{uid: "l:" + H(six+enc(16)), url: six + enc(16)}, {uid: "l:" + H(six+enc(15)), absent: true}}},
		{name: "atom forty trailing spaces", body: legacyAtom("", `<title>T</title><link href="`+six+pad(40)+`"/>`),
			wants: []want{{uid: "l:" + H(six+enc(40)), url: six + enc(40), exact: true, tomb: true, checkFlags: true}}},
		{name: "atom spaces written as character references", body: legacyAtom("", `<title>T</title><link href="`+six+`&#32;&#x20;"/>`),
			wants: []want{{uid: "l:" + H(six+enc(2)), url: six + enc(2), exact: true, tomb: true, checkFlags: true}}},
		{name: "atom leading and trailing spaces", body: legacyAtom("", `<title>T</title><link href="  `+six+pad(2)+`"/>`),
			wants: []want{{uid: "l:" + H(six+enc(2)), url: six + enc(2)}}},
		{name: "atom leading spaces only", body: legacyAtom("", `<title>T</title><link href="  `+six+`"/>`), none: true},
		{name: "atom no spaces: no padded form", body: legacyAtom("", `<title>T</title><link href="`+six+`"/>`), none: true},
		{name: "atom spaces after a fragment", body: legacyAtom("", `<title>T</title><link href="`+six+`#part`+pad(2)+`"/>`),
			wants: []want{{uid: "l:" + H(six+"#part"+enc(2))}}},
		{name: "atom spaces after host slash", body: legacyAtom("", `<title>T</title><link href="https://lk.example.net/`+pad(2)+`"/>`),
			wants: []want{{uid: "l:" + H("https://lk.example.net/"+enc(2))}}},
		{name: "atom spaces after a non-ASCII path", body: legacyAtom("", `<title>T</title><link href="https://lk.example.net/café`+pad(2)+`"/>`),
			wants: []want{{uid: "l:" + H("https://lk.example.net/caf%C3%A9"+enc(2))}}},
		{name: "atom relative href and spaces under xml:base", body: legacyAtom("https://lk.example.net/dir/", `<title>T</title><link href="post/6`+pad(2)+`"/>`),
			wants: []want{{uid: "l:" + H("https://lk.example.net/dir/post/6"+enc(2)), url: "https://lk.example.net/dir/post/6" + enc(2), exact: true, tomb: true, checkFlags: true}}},
		{name: "atom empty fragment and spaces under xml:base", body: legacyAtom("https://lk.example.net/dir/", `<title>T</title><link href="post/6#`+pad(2)+`"/>`),
			wants: []want{{uid: "l:" + H("https://lk.example.net/dir/post/6#"+enc(2)), exact: true, tomb: true, checkFlags: true}}},
		// 1.5 read the base and the href with the entity as written (&nbsp;), 1.7 as a no-break space.
		{name: "atom HTML entity in the base and the href", body: legacyAtom("",
			`<title>T</title><link xml:base="https://lk.example.net/a&nbsp;b/" href="p&nbsp;q`+pad(2)+`"/>`),
			wants: []want{{uid: "l:" + H("https://lk.example.net/a&nbsp;b/p&nbsp;q"+enc(2)), exact: true, tomb: true, checkFlags: true}}},
		{name: "atom HTML entity in the href, no spaces", body: legacyAtom("", `<title>T</title><link href="https://lk.example.net/a&nbsp;b"/>`),
			wants: []want{{uid: "l:" + H("https://lk.example.net/a&nbsp;b"), exact: true, tomb: true, checkFlags: true}}},
		{name: "atom XML entity in the href", body: legacyAtom("", `<title>T</title><link href="https://lk.example.net/?a=1&amp;b=2"/>`), none: true},
		// An href of nothing but spaces under xml:base: 1.7 gives the base, 1.5 stored no link and keyed the entry by
		// its title and text.
		{name: "atom blank href under xml:base", body: legacyAtom("https://lk.example.net/dir/", `<title>T</title><link href=" &#10;"/><summary>S</summary>`),
			wants: []want{{uid: textFallbackUID("T", "S"), url: "", exact: true, tomb: true, checkFlags: true}}},
		// An empty fragment with spaces: 1.7 gives no link at all, 1.5 stored #%20%20.
		{name: "atom empty fragment and spaces, no base", body: legacyAtom("", `<title>T</title><link href="#  "/>`),
			wants: []want{{uid: "l:" + H("#%20%20"), exact: true, tomb: true, checkFlags: true}}},
		{name: "atom relative href after a line feed under xml:base", body: legacyAtom("https://lk.example.net/dir/", `<title>T</title><link href="&#10;post/6"/>`),
			// 1.5 could not read it and left it unresolved; 1.8.1 resolved what it stored against the feed address.
			wants: []want{{uid: "l:" + H("post/6"), url: "https://lk.example.net/post/6", exact: true, tomb: true, checkFlags: true}}},
		{name: "atom spaces after the URL under a base that does not parse", body: legacyAtomAttrs(`xml:base="&#10;https://lk.example.net/dir/"`,
			`<title>T</title><link href="post/6`+pad(2)+`"/>`),
			wants: []want{{uid: "l:" + H("post/6"+enc(2)), url: "https://lk.example.net/post/6" + enc(2), exact: true, tomb: true, checkFlags: true}}},
		{name: "atom line feeds round an uppercase scheme, no base", body: legacyAtom("", `<title>T</title><link href="&#10;HTTPS://lk.example.net/6&#10;"/>`),
			wants: []want{{uid: "l:" + H("HTTPS://lk.example.net/6"), url: six, exact: true, tomb: true, checkFlags: true}}},
		// 1.5 could not read the href for its line feeds and kept it whole; 1.8.1 trimmed the no-break space with them.
		{name: "atom no-break space inside line feeds", body: legacyAtom("", `<title>T</title><link href="&#10;`+six+`&#160;&#10;"/>`),
			wants: []want{{uid: "l:" + H(six), url: six, exact: true, tomb: true, checkFlags: true}}},
		{name: "atom bare no-break space", body: legacyAtom("", `<title>T</title><link href="`+six+`&#160;"/>`), none: true},
		{name: "atom spaces after a query", body: legacyAtom("", `<title>T</title><link href="https://lk.example.net/?p=6`+pad(2)+`"/>`), none: true},
		{name: "atom spaces after a bare host", body: legacyAtom("", `<title>T</title><link href="https://lk.example.net`+pad(2)+`"/>`), none: true},
		{name: "atom line feeds round a normal URL", body: legacyAtom("", `<title>T</title><link href="&#10;`+six+`&#10;"/>`), none: true},
		{name: "atom spaces then a tab", body: legacyAtom("", "<title>T</title><link href=\""+six+pad(2)+"\t\"/>"), none: true},
		// Two links that 1.7 makes one address, one written with spaces and one without: which entry had the spaces is
		// not told by the address, so neither gets a padded form.
		{name: "atom the same address with and without spaces", body: legacyAtom("",
			`<title>T</title><link href="`+six+pad(2)+`"/>`, `<title>U</title><link href="`+six+`"/>`), none: true},
		{name: "atom the same address with spaces in two entries", item: 1, body: legacyAtom("",
			`<title>T</title><link href="`+six+pad(2)+`"/>`, `<title>U</title><link href="`+six+pad(2)+`"/>`),
			wants: []want{{uid: "l:" + H(six+enc(2)+sep+"U"), exact: true, tomb: true, checkFlags: true}}},
		{name: "atom the same address with one and two spaces", body: legacyAtom("",
			`<title>T</title><link href="`+six+pad(2)+`"/>`, `<title>U</title><link rel="related" href="`+six+pad(1)+`"/>`), none: true},
		// A noncharacter in the document is a character like any other: it is read a second time.
		{name: "atom document holding a noncharacter", body: legacyAtom("", "<title>T\ufdd0</title><link href=\""+six+pad(2)+"\"/>"),
			wants: []want{{uid: "l:" + H(six+enc(2)), url: six + enc(2), exact: true, tomb: true, checkFlags: true}}},
		{name: "link mode with an id", mode: DedupLink, body: legacyAtom("", `<title>T</title><id>urn:lk:6</id><link href="`+six+pad(2)+`"/>`),
			wants: []want{{uid: "l:" + H(six+enc(2)), url: six + enc(2), exact: true, tomb: true, checkFlags: true}}},
		{name: "repeated id", item: 0, body: legacyAtom("",
			`<title>T</title><id>urn:lk:dup</id><link href="`+six+pad(2)+`"/>`,
			`<title>U</title><id>urn:lk:dup</id><link href="https://lk.example.net/7"/>`),
			wants: []want{{uid: "g:" + H("urn:lk:dup|"+six+enc(2)), exact: true, tomb: true, checkFlags: true}}},
		{name: "id with dot segments under xml:base", body: legacyAtom("https://lk.example.net/d/",
			`<title>T</title><id>https://ids.lk.example.org/a/../b</id><link href="one.html"/>`),
			wants: []want{{uid: "g:" + H("https://ids.lk.example.org/b"), url: "https://lk.example.net/d/one.html", exact: true, tomb: true, checkFlags: true}}},
		{name: "id with dot segments, no base: not exact, no tombstone", body: legacyAtom("",
			`<title>T</title><id>https://ids.lk.example.org/a/../b</id><link href="https://lk.example.net/one.html"/>`),
			wants: []want{{uid: "g:" + H("https://ids.lk.example.org/b"), url: "https://lk.example.net/one.html", exact: false, tomb: false, checkFlags: true}}},
		{name: "id with dot segments, a base only on another entry", item: 1, body: legacyAtom("",
			`<title>S</title><id xml:base="https://lk.example.net/">https://ids.lk.example.org/c/../d</id><link href="https://lk.example.net/s"/>`,
			`<title>T</title><id>https://ids.lk.example.org/a/../b</id><link href="https://lk.example.net/one.html"/>`),
			wants: []want{{uid: "g:" + H("https://ids.lk.example.org/b"), exact: false, tomb: false, checkFlags: true}}},
		{name: "id with dot segments, the base on the id itself", body: legacyAtom("",
			`<title>T</title><id xml:base="https://lk.example.net/">https://ids.lk.example.org/a/../b</id><link href="https://lk.example.net/one.html"/>`),
			wants: []want{{uid: "g:" + H("https://ids.lk.example.org/b"), exact: true, tomb: true, checkFlags: true}}},
		// gofeed 1.5 (goxpp v2.0.0 pushBase) takes the first xml:base of an element, as written: an empty one, or one
		// that does not parse (a tab or line feed at either end, a space before a scheme), is no base, and the element
		// keeps its parent's.
		{name: "id with dot segments, an empty xml:base", body: legacyAtomAttrs(`xml:base=""`, dotsEntry),
			wants: []want{dotsInexact}},
		{name: "id with dot segments, an empty xml:base on the id", body: legacyAtom("",
			`<title>T</title><id xml:base="">https://ids.lk.example.org/a/../b</id><link href="https://lk.example.net/one.html"/>`),
			wants: []want{dotsInexact}},
		{name: "id with dot segments, a line feed before the base", body: legacyAtomAttrs(`xml:base="&#10;https://lk.example.net/"`, dotsEntry),
			wants: []want{dotsInexact}},
		{name: "id with dot segments, a line feed after the base", body: legacyAtomAttrs(`xml:base="https://lk.example.net/&#10;"`, dotsEntry),
			wants: []want{dotsInexact}},
		{name: "id with dot segments, a tab before the base", body: legacyAtomAttrs("xml:base=\"\thttps://lk.example.net/\"", dotsEntry),
			wants: []want{dotsInexact}},
		{name: "id with dot segments, a space before the base", body: legacyAtomAttrs(`xml:base=" https://lk.example.net/"`, dotsEntry),
			wants: []want{dotsInexact}},
		{name: "id with dot segments, the first of two bases empty", body: legacyAtomAttrs(
			`xmlns:x="http://www.w3.org/XML/1998/namespace" x:base="" xml:base="https://lk.example.net/"`, dotsEntry),
			wants: []want{dotsInexact}},
		{name: "id with dot segments, the first of two bases set", body: legacyAtomAttrs(
			`xmlns:x="http://www.w3.org/XML/1998/namespace" x:base="https://lk.example.net/" xml:base=""`, dotsEntry),
			wants: []want{{uid: dotsInexact.uid, exact: true, tomb: true, checkFlags: true}}},
		{name: "id with dot segments, an empty base inside a set one", body: legacyAtom("https://lk.example.net/",
			`<title>T</title><id xml:base="">https://ids.lk.example.org/a/../b</id><link href="https://lk.example.net/one.html"/>`),
			wants: []want{{uid: dotsInexact.uid, exact: true, tomb: true, checkFlags: true}}},
		{name: "id with dot segments, the same id with and without a base", item: 1, body: legacyAtom("",
			`<title>S</title><id xml:base="https://lk.example.net/">https://ids.lk.example.org/a/../b</id><link href="https://lk.example.net/s"/>`,
			`<title>T</title><id>https://ids.lk.example.org/a/../b</id><link href="https://lk.example.net/one.html"/>`),
			wants: []want{dotsInexact}},
		{name: "rss link href with trailing spaces", body: legacyRSS(`<title>T</title><link href="https://lk.example.com/1  "/>`),
			wants: []want{{uid: "l:" + H("https://lk.example.com/1%20%20"), url: "https://lk.example.com/1%20%20", exact: true, tomb: true, checkFlags: true}}},
		{name: "rss link href with spaces under xml:base", body: legacyRSSBase("https://lk.example.com/d/", `<title>T</title><link href="p/1  "/>`),
			wants: []want{{uid: "l:" + H("https://lk.example.com/d/p/1%20%20"), exact: true, tomb: true, checkFlags: true}}},
		// 1.x only trimmed a text link: it has no other form.
		{name: "rss text link with trailing spaces", body: legacyRSS(`<title>T</title><link>https://lk.example.com/1  </link>`), none: true},
		{name: "rss text link wins over a padded href", body: legacyRSS(`<title>T</title><link href="https://lk.example.com/1  ">https://lk.example.com/1</link>`), none: true},
		{name: "rss padded href, empty text", body: legacyRSS(`<title>T</title><link href="https://lk.example.com/1  ">
			</link>`),
			wants: []want{{uid: "l:" + H("https://lk.example.com/1%20%20"), exact: true, tomb: true, checkFlags: true}}},
		{name: "rss padded href and a text link to the same page", body: legacyRSS(
			`<title>T</title><link href="https://lk.example.com/1  "/>`, `<title>U</title><link>https://lk.example.com/1</link>`), none: true},
		// A text link whose value Kipple does not work out (an entity, a comment, markup inside): it may be any page,
		// so no link of the document gets a form read from it.
		{name: "rss padded href beside a text link with an entity", body: legacyRSS(
			`<title>T</title><link href="https://lk.example.com/1  "/>`, `<title>U</title><link>https://lk.example.com/2?a=1&amp;b=2</link>`), none: true},
		{name: "rss padded href beside a text link with a comment", body: legacyRSS(
			`<title>T</title><link href="https://lk.example.com/1  "/>`, `<title>U</title><link>https://lk.example.com/<!--x-->1</link>`), none: true},
		{name: "rss padded href beside a plain text link", body: legacyRSS(
			`<title>T</title><link href="https://lk.example.com/1  "/>`, `<title>U</title><link>https://lk.example.com/2</link>`),
			wants: []want{{uid: "l:" + H("https://lk.example.com/1%20%20"), exact: true, tomb: true, checkFlags: true}}},
		{name: "rss link href with a space in the path", body: legacyRSS(`<title>T</title><link href="https://lk.example.com/a b"/>`),
			wants: []want{{uid: "l:" + H("https://lk.example.com/a%20b"), url: "https://lk.example.com/a%20b", exact: true, tomb: true, checkFlags: true}}},
		{name: "counter key", item: 2, body: legacyAtom("",
			`<title>T</title><id>urn:lk:c</id><link href="`+six+`"/>`,
			`<title>T</title><id>urn:lk:c</id><link href="`+six+`"/>`,
			`<title>T</title><id>urn:lk:c</id><link href="`+six+`"/>`), none: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f, err := ParseFeed(tc.body, ParseOptions{FeedURL: "https://lk.example.net/atom", DedupMode: tc.mode})
			require.NoError(t, err)
			require.Greater(t, len(f.Items), tc.item)
			it := f.Items[tc.item]
			if tc.none {
				require.Empty(t, it.LegacyKeys())
			}
			for _, w := range tc.wants {
				k, ok := legacyKey(it, w.uid)
				if w.absent {
					require.False(t, ok, "key %s is past the bound", w.uid)
					continue
				}
				require.True(t, ok, "missing legacy key %s in %+v", w.uid, it.LegacyKeys())
				if w.url != "" {
					require.Equal(t, w.url, it.LegacyURL(k))
				}
				if w.checkFlags {
					require.Equal(t, w.exact, k.Exact, "Exact")
					require.Equal(t, w.tomb, k.Tomb, "Tomb")
				}
			}
			if tc.check != nil {
				tc.check(t, it)
			}
		})
	}
}

// A second read that stops before the root element closes gives no facts: an element it did not reach could hold a
// link that makes another one's fact not hold.
func TestLegacyFactsNeedTheWholeRoot(t *testing.T) {
	whole := legacyAtom("", `<title>T</title><link href="https://ex.com/6  "/>`, `<title>U</title><link href="https://ex.com/6"/>`)
	cut := whole[:bytes.LastIndex(whole, []byte(`<entry>`))]
	f := readLegacyFacts(cut, &gatom.Feed{})
	require.Empty(t, f.links)
	f = readLegacyFacts(whole, &gatom.Feed{})
	require.True(t, f.links["https://ex.com/6"].bad, "the two links give one address with two stored forms")
	// What follows the root element is not read, as gofeed does not read it.
	f = readLegacyFacts(append(legacyAtom("", `<title>T</title><link href="https://ex.com/6  "/>`), `<link href="https://ex.com/6"/><x>`...), &gatom.Feed{})
	require.Equal(t, linkFact{old: "https://ex.com/6%20%20"}, f.links["https://ex.com/6"])
}
