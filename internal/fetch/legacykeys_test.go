package fetch

import (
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
			wants: []want{{uid: "l:" + H(six+enc(1)), url: six + enc(1), exact: true, tomb: true, checkFlags: true}}},
		{name: "atom two trailing spaces", body: legacyAtom("", `<title>T</title><link href="`+six+pad(2)+`"/>`),
			wants: []want{
				{uid: "l:" + H(six+enc(2)), url: six + enc(2), exact: true, tomb: true, checkFlags: true},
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
		{name: "atom no-break space inside line feeds", body: legacyAtom("", `<title>T</title><link href="&#10;`+six+`&#160;&#10;"/>`),
			wants: []want{{uid: "l:" + H(six), exact: false, tomb: false, checkFlags: true}}},
		{name: "atom spaces after a query", body: legacyAtom("", `<title>T</title><link href="https://lk.example.net/?p=6`+pad(2)+`"/>`), none: true},
		{name: "atom spaces after a bare host", body: legacyAtom("", `<title>T</title><link href="https://lk.example.net`+pad(2)+`"/>`), none: true},
		{name: "atom line feeds round a normal URL", body: legacyAtom("", `<title>T</title><link href="&#10;`+six+`&#10;"/>`),
			check: func(t *testing.T, it Item) {
				// Only the forms of trailing spaces 1.5 could have read: the line feeds themselves left no other form.
				require.Len(t, it.LegacyKeys(), 2*maxLegacyPad)
				for _, k := range it.LegacyKeys() {
					require.True(t, strings.HasPrefix(k.URL, six+"%20"), k.URL)
				}
			}},
		{name: "link mode with an id", mode: DedupLink, body: legacyAtom("", `<title>T</title><id>urn:lk:6</id><link href="`+six+pad(2)+`"/>`),
			wants: []want{{uid: "l:" + H(six+enc(2)), url: six + enc(2), exact: true, tomb: true, checkFlags: true}}},
		{name: "repeated id", item: 0, body: legacyAtom("",
			`<title>T</title><id>urn:lk:dup</id><link href="`+six+pad(2)+`"/>`,
			`<title>U</title><id>urn:lk:dup</id><link href="https://lk.example.net/7"/>`),
			wants: []want{{uid: "g:" + H("urn:lk:dup|"+six+enc(2)), exact: true, tomb: true, checkFlags: true}}},
		{name: "id with dot segments under xml:base", body: legacyAtom("https://lk.example.net/d/",
			`<title>T</title><id>https://ids.lk.example.org/a/../b</id><link href="one.html"/>`),
			wants: []want{{uid: "g:" + H("https://ids.lk.example.org/b"), url: "https://lk.example.net/d/one.html", exact: true, tomb: true, checkFlags: true}}},
		{name: "rss link href with trailing spaces", body: legacyRSS(`<title>T</title><link href="https://lk.example.com/1  "/>`),
			wants: []want{{uid: "l:" + H("https://lk.example.com/1%20%20"), url: "https://lk.example.com/1%20%20", exact: true, tomb: true, checkFlags: true}}},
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
					require.Equal(t, w.url, k.URL)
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
