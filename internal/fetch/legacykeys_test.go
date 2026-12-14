package fetch

import (
	"fmt"
	"runtime"
	"slices"
	"strings"
	"testing"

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
		{name: "atom one trailing space", body: legacyAtom("", `<title>T</title><link href="`+six+pad(1)+`"/>`),
			// Not exact: 1.7 trimmed the spaces, so they may never have been there; a tombstone has no title to tell.
			wants: []want{{uid: "l:" + H(six+enc(1)), url: six + enc(1), exact: false, tomb: false, checkFlags: true}}},
		{name: "atom two trailing spaces", body: legacyAtom("", `<title>T</title><link href="`+six+pad(2)+`"/>`),
			wants: []want{
				{uid: "l:" + H(six+enc(2)), url: six + enc(2), exact: false, tomb: false, checkFlags: true},
				{uid: "l:" + H(six+enc(2)+sep+"T"), url: six + enc(2), exact: false, tomb: true, checkFlags: true},
			}},
		{name: "atom sixteen trailing spaces", body: legacyAtom("", `<title>T</title><link href="`+six+pad(16)+`"/>`),
			wants: []want{{uid: "l:" + H(six+enc(16)), url: six + enc(16)}}},
		{name: "atom seventeen trailing spaces is past the bound", body: legacyAtom("", `<title>T</title><link href="`+six+pad(17)+`"/>`),
			wants: []want{{uid: "l:" + H(six+enc(17)), absent: true}, {uid: "l:" + H(six+enc(16))}}},
		{name: "atom leading and trailing spaces", body: legacyAtom("", `<title>T</title><link href="  `+six+pad(2)+`"/>`),
			wants: []want{{uid: "l:" + H(six+enc(2)), url: six + enc(2)}}},
		{name: "atom spaces after a fragment", body: legacyAtom("", `<title>T</title><link href="`+six+`#part`+pad(2)+`"/>`),
			wants: []want{{uid: "l:" + H(six+"#part"+enc(2))}}},
		{name: "atom spaces after host slash", body: legacyAtom("", `<title>T</title><link href="https://lk.example.net/`+pad(2)+`"/>`),
			wants: []want{{uid: "l:" + H("https://lk.example.net/"+enc(2))}}},
		{name: "atom spaces after a non-ASCII path", body: legacyAtom("", `<title>T</title><link href="https://lk.example.net/café`+pad(2)+`"/>`),
			wants: []want{{uid: "l:" + H("https://lk.example.net/caf%C3%A9"+enc(2))}}},
		{name: "atom relative href and spaces under xml:base", body: legacyAtom("https://lk.example.net/dir/", `<title>T</title><link href="post/6`+pad(2)+`"/>`),
			wants: []want{{uid: "l:" + H("https://lk.example.net/dir/post/6"+enc(2)), url: "https://lk.example.net/dir/post/6" + enc(2)}}},
		{name: "atom line feeds round an uppercase scheme, no base", body: legacyAtom("", `<title>T</title><link href="&#10;HTTPS://lk.example.net/6&#10;"/>`),
			wants: []want{{uid: "l:" + H("HTTPS://lk.example.net/6"), url: six, exact: true, tomb: true, checkFlags: true}}},
		// 1.7 trims the line feeds, so this href looks like one without them, which 1.5 gave the form 2.0 gives: .../6 is
		// another page's address.
		{name: "atom no-break space inside line feeds", body: legacyAtom("", `<title>T</title><link href="&#10;`+six+`&#160;&#10;"/>`),
			wants: []want{{uid: "l:" + H(six), absent: true}}},
		{name: "atom spaces after a query", body: legacyAtom("", `<title>T</title><link href="https://lk.example.net/?p=6`+pad(2)+`"/>`), none: true},
		{name: "atom spaces after a bare host", body: legacyAtom("", `<title>T</title><link href="https://lk.example.net`+pad(2)+`"/>`), none: true},
		{name: "atom line feeds round a normal URL", body: legacyAtom("", `<title>T</title><link href="&#10;`+six+`&#10;"/>`),
			check: func(t *testing.T, it Item) {
				// Only the forms of trailing spaces 1.5 could have read: the line feeds themselves left no other form.
				require.Len(t, it.LegacyKeys(), 2*maxLegacyPad)
				for _, k := range it.LegacyKeys() {
					require.True(t, strings.HasPrefix(it.LegacyURL(k), six+"%20"), it.LegacyURL(k))
				}
			}},
		{name: "link mode with an id", mode: DedupLink, body: legacyAtom("", `<title>T</title><id>urn:lk:6</id><link href="`+six+pad(2)+`"/>`),
			wants: []want{{uid: "l:" + H(six+enc(2)), url: six + enc(2), exact: false, tomb: false, checkFlags: true}}},
		{name: "repeated id", item: 0, body: legacyAtom("",
			`<title>T</title><id>urn:lk:dup</id><link href="`+six+pad(2)+`"/>`,
			`<title>U</title><id>urn:lk:dup</id><link href="https://lk.example.net/7"/>`),
			wants: []want{{uid: "g:" + H("urn:lk:dup|"+six+enc(2)), exact: false, tomb: true, checkFlags: true}}},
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
			wants: []want{{uid: "l:" + H("https://lk.example.com/1%20%20"), url: "https://lk.example.com/1%20%20", exact: false, tomb: false, checkFlags: true}}},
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

// paddedLinksByParse is paddedLinks as first written, one parse per count: the reference the one-parse form must match.
func paddedLinksByParse(href, link string) []string {
	var out []string
	for n := 1; n <= maxLegacyPad; n++ {
		c := strings.TrimSpace(atomURI(href + strings.Repeat(" ", n)))
		if c == link {
			break
		}
		if !slices.Contains(out, c) {
			out = append(out, c)
		}
	}
	return out
}

// checkPaddedLinks fails when paddedLinks gives other forms than one parse per count, or its hashes differ from H of
// the built form.
func checkPaddedLinks(t *testing.T, href string) {
	t.Helper()
	link := strings.TrimSpace(atomURI(href))
	var got []string
	for _, l := range paddedLinks(href, link, nil) {
		s := l.String()
		if h, want := linkHash("p", "|", l, sep, "t"), H("p|"+s+sep+"t"); h != want {
			t.Fatalf("linkHash(%q) = %s, want %s", s, h, want)
		}
		got = append(got, s)
	}
	if want := paddedLinksByParse(href, link); !slices.Equal(got, want) {
		t.Fatalf("paddedLinks(%q) = %q, want %q", href, got, want)
	}
}

func TestPaddedLinksOneParse(t *testing.T) {
	for _, href := range []string{
		"https://lk.example.net/6", "https://lk.example.net/6#frag", "https://lk.example.net/?p=6", "https://lk.example.net",
		"https://lk.example.net/", "HTTPS://LK.example.net", "https://lk.example.net/café", "post/6", "mailto:a@b", "urn:x:y",
		"https://lk.example.net/6%", "https://lk.example.net/6%2", "https://lk.example.net/a b", "https://[::1", "", "#",
		"https://lk.example.net/6#", "https://lk.example.net/6\u00a0", "//host/p", "https://lk.example.net/6;x=1",
	} {
		checkPaddedLinks(t, href)
	}
}
