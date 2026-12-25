package fetch

import (
	"encoding/base64"
	"fmt"
	"strings"
	"testing"

	gatom "github.com/mmcdole/gofeed/atom"
	grss "github.com/mmcdole/gofeed/rss"
	"github.com/stretchr/testify/require"
)

// An Atom id the parser does not read as its plain text (Atom 0.3 mode, or a type that is not text, in any namespace)
// gives no id fact: its text in the document is not the id 1.7 gives, so a fact read from it could be another
// entry's. Here entry X's id is base64 for an id that entry Y writes under a base; 1.5 kept X's as written (no base in
// scope for X), so the form without dots is Y's (and a stored article's), never X's.
func TestLegacyIDFactsNeedPlainText(t *testing.T) {
	const dotted, dotFree = "https://ids.lk.example.org/a/../b", "https://ids.lk.example.org/b"
	enc := base64.StdEncoding.EncodeToString([]byte(dotted))
	y := `<title>Y</title><id xml:base="https://lk.example.net/">` + dotted + `</id><link href="https://lk.example.net/y"/>`
	for _, tc := range []struct{ name, id string }{
		{"mode base64", `<id mode="base64">` + enc + `</id>`},
		{"namespaced binary type", `<id xmlns:t="urn:t" t:type="image/png">` + enc + `</id>`},
		{"binary type", `<id type="application/octet-stream">` + enc + `</id>`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := legacyAtom("", `<title>X</title>`+tc.id+`<link href="https://lk.example.net/x"/>`, y)
			f, err := ParseFeed(body, ParseOptions{FeedURL: "https://lk.example.net/atom"})
			require.NoError(t, err)
			require.Len(t, f.Items, 2)
			k, ok := legacyKey(f.Items[0], "g:"+H(dotFree))
			require.True(t, ok, "the id 1.7 gives X has dot segments: %+v", f.Items[0].LegacyKeys())
			require.False(t, k.Exact, "X's id was not under a base")
			require.False(t, k.Tomb, "a tombstone under Y's form is not X's")
		})
	}
	// The facts themselves: any mode, or any type that is not text, drops every id fact of the document.
	for _, id := range []string{
		`<id mode="escaped">` + dotted + `</id>`,
		`<id xmlns:t="urn:t" t:type="html">` + dotted + `</id>`,
		`<id type="text" xmlns:t="urn:t" t:type="html">` + dotted + `</id>`,
		`<id type=" text">` + dotted + `</id>`,
		`<id MODE="BASE64">` + dotted + `</id>`,
	} {
		body := legacyAtom("https://lk.example.net/", `<title>X</title>`+id)
		require.Nil(t, readLegacyFacts(body, parsedAtom(t, body)).idBase, id)
	}
	for _, id := range []string{`<id>` + dotted + `</id>`, `<id type="text">` + dotted + `</id>`, `<id type="TEXT">` + dotted + `</id>`} {
		body := legacyAtom("https://lk.example.net/", `<title>X</title>`+id)
		require.Equal(t, map[string]bool{dotted: true}, readLegacyFacts(body, parsedAtom(t, body)).idBase, id)
	}
}

func parsedAtom(t *testing.T, body []byte) *gatom.Feed {
	t.Helper()
	f, err := (&gatom.Parser{}).Parse(strings.NewReader(string(body)))
	require.NoError(t, err)
	return f
}

// Under xml:base 1.7 gives an Atom href resolved, so escaped: an href written with a character reference to a
// noncharacter (F) and one written with its escapes and spaces after it (E) are one address. Both elements give that
// address, with different stored forms, so neither entry gets a padded form: the address does not tell which had the
// spaces. (Kipple once marked entities with these noncharacters, and F's element then gave no fact of its own.)
func TestLegacyLinkNoncharacterReferenceUnderBase(t *testing.T) {
	const esc = "https://lk.example.net/a%EF%B7%90nbsp%EF%B7%91b"
	body := legacyAtom("https://lk.example.net/",
		`<title>E</title><link href="`+esc+`  "/>`,
		`<title>F</title><link href="https://lk.example.net/a&#xFDD0;nbsp&#xFDD1;b"/>`)
	f, err := ParseFeed(body, ParseOptions{FeedURL: "https://lk.example.net/atom"})
	require.NoError(t, err)
	require.Len(t, f.Items, 2)
	for i := range f.Items {
		_, ok := legacyKey(f.Items[i], "l:"+H(esc+"%20%20"))
		require.False(t, ok, "item %d: %+v", i, f.Items[i].LegacyKeys())
	}
}

// A character reference to a character Kipple could use as a mark is a character like any other: an href that holds
// one never held an entity, so it has no form 1.5 read differently.
func TestLegacyLinkCharacterReferenceIsNoEntity(t *testing.T) {
	for _, ref := range []string{`&#xFDD0;nbsp&#xFDD1;`, `&#64976;nbsp&#64977;`, `&#xfdd0;amp&#xfdd1;`} {
		t.Run(ref, func(t *testing.T) {
			body := legacyAtom("",
				`<title>F</title><link href="https://lk.example.net/a`+ref+`b"/>`,
				`<title>G</title><link href="https://lk.example.net/g  "/>`)
			f, err := ParseFeed(body, ParseOptions{FeedURL: "https://lk.example.net/atom"})
			require.NoError(t, err)
			require.Len(t, f.Items, 2)
			require.Empty(t, f.Items[0].LegacyKeys())
			// The document is still read: G's spaces were there.
			_, ok := legacyKey(f.Items[1], "l:"+H("https://lk.example.net/g%20%20"))
			require.True(t, ok, "%+v", f.Items[1].LegacyKeys())
		})
	}
}

// A control character, which both parsers drop before they read the document, hides no space: 1.5 stored the link with
// the space written before it.
func TestLegacyLinkSpaceBeforeAControlCharacter(t *testing.T) {
	const six = "https://lk.example.net/6"
	body := legacyAtom("", "<title>T</title><link href=\""+six+" \a\"/>")
	f, err := ParseFeed(body, ParseOptions{FeedURL: "https://lk.example.net/atom"})
	require.NoError(t, err)
	require.Len(t, f.Items, 1)
	require.Equal(t, six, f.Items[0].URL)
	_, ok := legacyKey(f.Items[0], "l:"+H(six+"%20"))
	require.True(t, ok, "%+v", f.Items[0].LegacyKeys())
}

// A link element anywhere in the document (an entry's atom:source, XHTML content) that 1.7 gives the same address as
// an entry's link, but that 1.5 stored differently, leaves the entry with no form: the address does not tell which
// element had the spaces.
func TestLegacyLinkFactsReadEveryLinkElement(t *testing.T) {
	const six = "https://lk.example.net/6"
	for _, tc := range []struct{ name, other string }{
		{"atom:source", `<title>U</title><source><id>urn:s</id><link href="` + six + `"/></source>`},
		{"XHTML content", `<title>U</title><content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><link href="` + six + `"/></div></content>`},
		{"foreign namespace", `<title>U</title><x:link xmlns:x="urn:x" href="` + six + `"/>`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, err := ParseFeed(legacyAtom("", `<title>T</title><link href="`+six+`  "/>`, tc.other), ParseOptions{FeedURL: "https://lk.example.net/atom"})
			require.NoError(t, err)
			require.Empty(t, f.Items[0].LegacyKeys())
		})
	}
}

// The second read's work is bounded, not only what it keeps: past maxFactBytes of link forms made the document has no
// link facts and the read stops, and a link under an xml:base longer than maxLegacyLen is not resolved at all.
func TestLegacyFactsBoundedWork(t *testing.T) {
	links := func(n int, href string) string {
		var b strings.Builder
		for i := range n {
			fmt.Fprintf(&b, `<entry><title>T%d</title><link href="%s"/></entry>`, i, href)
		}
		return b.String()
	}
	for _, tc := range []struct {
		name string
		body []byte
		ids  bool // the id facts still hold
	}{
		// One relative href, given many times, against a base at the bound: each makes its forms anew.
		{name: "one href many times", body: atomRaw(`xml:base="https://lk.example.net/`+strings.Repeat("a", maxLegacyLen-40)+`/"`,
			links(20000, "p/6  "))},
		// Relative hrefs against a base far past the bound: none is resolved.
		{name: "long base", body: atomRaw(`xml:base="https://lk.example.net/`+strings.Repeat("a", 256<<10)+`/"`,
			links(2000, "p/6  "))},
		// The id facts are still read when the link facts are spent.
		{name: "long base, ids", ids: true, body: atomRaw(`xml:base="https://lk.example.net/`+strings.Repeat("a", 256<<10)+`/"`,
			links(2000, "p/6  ")+`<entry><title>I</title><id>https://ids.lk.example.org/a/../b</id></entry>`)},
		// Many short hrefs against a base just under the bound: each form is short, but making it walks the whole base,
		// so what is charged is the cost of making a form, not the length of what it makes.
		{name: "short hrefs, base at the bound", body: atomRaw(`xml:base="https://lk.example.net/`+strings.Repeat("a", maxLegacyLen-40)+`/b/"`,
			`<entry><title>S</title>`+strings.Repeat(`<link href="../../../ "/>`, 90000)+`</entry>`)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			orig := parsedAtom(t, tc.body)
			var facts legacyFacts
			got := bytesAllocated(func() { facts = readLegacyFacts(tc.body, orig) })
			t.Logf("%d bytes for a %d-byte document", got, len(tc.body))
			require.Nil(t, facts.links)
			if tc.ids {
				require.Equal(t, map[string]bool{"https://ids.lk.example.org/a/../b": true}, facts.idBase)
			}
			require.LessOrEqual(t, got, workBound(len(tc.body)), "the read made more than the document and its budget")
		})
	}
	// An RSS document is bounded alike.
	var items strings.Builder
	for i := range 20000 {
		fmt.Fprintf(&items, `<item><title>T%d</title><link href="p/6  "/></item>`, i)
	}
	body := []byte(`<?xml version="1.0"?><rss version="2.0"><channel xml:base="https://lk.example.net/` + strings.Repeat("a", maxLegacyLen-40) +
		`/"><title>R</title>` + items.String() + `</channel></rss>`)
	var facts legacyFacts
	got := bytesAllocated(func() { facts = readLegacyFacts(body, &grss.Feed{}) })
	require.Nil(t, facts.links)
	require.LessOrEqual(t, got, workBound(len(body)))
}

// workBound is the most a second read of an n-byte document may allocate: the decoders' share of the document, and the
// link forms up to maxFactBytes, each made through Go's URL parser a few times. Without the bound the cases above make
// several hundred megabytes and more.
func workBound(n int) uint64 { return uint64(3*n) + 32*maxFactBytes }

// atomRaw is an Atom document with attrs on the feed element and entries written as given.
func atomRaw(attrs, entries string) []byte {
	return []byte(`<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom" ` + attrs +
		`><title>Bounded</title><id>urn:b</id><updated>2026-09-20T10:00:00Z</updated>` + entries + `</feed>`)
}

// A base with a host (//host/p) does not use its parent's path, so under a parent base past the bound it is resolved as
// goxpp resolves it, and the links under it keep their facts.
func TestLegacyFactsSchemeRelativeBaseUnderLongBase(t *testing.T) {
	body := atomRaw(`xml:base="https://lk.example.net/`+strings.Repeat("a", 2*maxLegacyLen)+`/"`,
		`<entry xml:base="//lk.example.org/p/"><title>S</title><link href="q  "/></entry>`)
	facts := readLegacyFacts(body, parsedAtom(t, body))
	require.Equal(t, linkFact{old: "https://lk.example.org/p/q%20%20"}, facts.links["https://lk.example.org/p/q"], "%+v", facts.links)
	// A relative base under it is still not resolved, and the document has no link facts.
	body = atomRaw(`xml:base="https://lk.example.net/`+strings.Repeat("a", 2*maxLegacyLen)+`/"`,
		`<entry xml:base="p/"><title>S</title><link href="q  "/></entry>`)
	require.Nil(t, readLegacyFacts(body, parsedAtom(t, body)).links)
}
