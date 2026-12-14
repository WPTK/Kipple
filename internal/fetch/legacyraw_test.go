package fetch

import (
	"encoding/base64"
	"strings"
	"testing"

	gatom "github.com/mmcdole/gofeed/atom"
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
