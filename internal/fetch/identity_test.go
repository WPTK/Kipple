package fetch

import (
	"testing"

	"github.com/mmcdole/gofeed"
	gatom "github.com/mmcdole/gofeed/atom"
	ext "github.com/mmcdole/gofeed/extensions"
	gjson "github.com/mmcdole/gofeed/json"
	grss "github.com/mmcdole/gofeed/rss"
	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/sanitize"
)

func TestRSSKeys(t *testing.T) {
	atomAuthor := func(children map[string][]ext.Extension) ext.Extensions {
		return ext.Extensions{"atom": {"author": {{Children: children}}}}
	}
	named := func(n string) map[string][]ext.Extension { return map[string][]ext.Extension{"name": {{Value: n}}} }
	for name, tc := range map[string]struct {
		item *grss.Item
		want entryKeys
	}{
		"a guid element":            {&grss.Item{GUID: &grss.GUID{Value: "g", IsPermalink: "true"}, Link: " https://x.example/a "}, entryKeys{guid: "g", link: "https://x.example/a"}},
		"an rdf:about guid":         {&grss.Item{GUID: &grss.GUID{Value: "https://x.example/a"}, Link: "https://x.example/a"}, entryKeys{link: "https://x.example/a"}},
		"no atom:link fallback":     {&grss.Item{Extensions: ext.Extensions{"atom": {"link": {{Attrs: map[string]string{"href": "https://x.example/l"}}}}}}, entryKeys{}},
		"email (name)":              {&grss.Item{Author: "a@x.example (Ann)"}, entryKeys{author: "Ann"}},
		"email only, then creator":  {&grss.Item{Author: "a@x.example", DublinCoreExt: &ext.DublinCoreExtension{Creator: []string{" ", "Bo"}}}, entryKeys{author: "Bo"}},
		"first dc:author decides":   {&grss.Item{DublinCoreExt: &ext.DublinCoreExtension{Author: []string{"", "Cy"}}}, entryKeys{}},
		"dc:author before creator":  {&grss.Item{DublinCoreExt: &ext.DublinCoreExtension{Author: []string{"Cy"}, Creator: []string{"Bo"}}}, entryKeys{author: "Cy"}},
		"blank dc:author, itunes":   {&grss.Item{DublinCoreExt: &ext.DublinCoreExtension{Author: []string{" "}}, ITunesExt: &ext.ITunesItemExtension{Author: "Di"}}, entryKeys{}},
		"itunes:author":             {&grss.Item{ITunesExt: &ext.ITunesItemExtension{Author: "Di"}}, entryKeys{author: "Di"}},
		"atom:author name as is":    {&grss.Item{Extensions: atomAuthor(named(" Gus <g@x.example> "))}, entryKeys{author: "Gus <g@x.example>"}},
		"atom:author with no name":  {&grss.Item{Extensions: atomAuthor(map[string][]ext.Extension{"uri": {{Value: "u"}}})}, entryKeys{}},
		"atom10 after a nameless":   {&grss.Item{Extensions: ext.Extensions{"atom": {"author": {{}}}, "atom10": {"author": {{Children: named("Hal")}}}}}, entryKeys{author: "Hal"}},
		"quoted display name":       {&grss.Item{Author: `"Ida Q" <i@x.example>`}, entryKeys{author: "Ida Q"}},
		"not valid UTF-8 is absent": {&grss.Item{Author: "\xff"}, entryKeys{}},
	} {
		require.Equal(t, tc.want, primaryKeys(rssKeys(tc.item)), name)
	}
}

func TestAtomKeys(t *testing.T) {
	for name, tc := range map[string]struct {
		entry *gatom.Entry
		want  entryKeys
	}{
		"id in URL form":         {&gatom.Entry{ID: "HTTPS://X.example/a b"}, entryKeys{guid: "https://X.example/a%20b"}},
		"id that does not parse": {&gatom.Entry{ID: "%zz"}, entryKeys{guid: "%zz"}},
		"tag id":                 {&gatom.Entry{ID: "tag:x.example,2026:1"}, entryKeys{guid: "tag:x.example,2026:1"}},
		"first alternate link": {&gatom.Entry{Links: []*gatom.Link{nil, {Rel: "self", Href: "s"}, {Rel: "alternate", Href: " https://x.example/1"}, {Rel: "alternate", Href: "https://x.example/2"}}},
			entryKeys{link: "https://x.example/1"}},
		"full IANA rel is not alternate": {&gatom.Entry{Links: []*gatom.Link{{Rel: "http://www.iana.org/assignments/relation/alternate", Href: "h"}}}, entryKeys{}},
		"first named author":             {&gatom.Entry{Authors: []*gatom.Person{nil, {Name: " "}, {Name: "\xff"}, {Name: " Dee "}, {Name: "Eli"}}}, entryKeys{author: "Dee"}},
		"source author never":            {&gatom.Entry{Source: &gatom.Source{Authors: []*gatom.Person{{Name: "S"}}}}, entryKeys{}},
	} {
		require.Equal(t, tc.want, primaryKeys(atomKeys(tc.entry)), name)
	}
}

func TestJSONKeys(t *testing.T) {
	for name, tc := range map[string]struct {
		item *gjson.Item
		want entryKeys
	}{
		"id and url":          {&gjson.Item{ID: " j ", URL: " https://x.example/j "}, entryKeys{guid: " j ", link: "https://x.example/j"}},
		"author name address": {&gjson.Item{Author: &gjson.Author{Name: "Ann <a@x.example>"}}, entryKeys{author: "Ann"}},
		"author before list":  {&gjson.Item{Author: &gjson.Author{Name: "A"}, Authors: []*gjson.Author{{Name: "B"}}}, entryKeys{author: "A"}},
		"first named in list": {&gjson.Item{Author: &gjson.Author{Name: " "}, Authors: []*gjson.Author{nil, {Name: " "}, {Name: "Cal"}}}, entryKeys{author: "Cal"}},
	} {
		require.Equal(t, tc.want, jsonKeys(tc.item), name)
	}
}

// The guid, link and author come from the original entry, never from the parser's merged item: here the merged item
// carries an author inherited from the feed and a guid taken from rdf:about, and neither is used.
func TestConvertItemReadsTheOriginalEntry(t *testing.T) {
	merged := &gofeed.Item{GUID: "https://x.example/about", Link: "https://x.example/merged", Title: "T",
		Author: &gofeed.Person{Name: "Feed Author"}, Authors: []*gofeed.Person{{Name: "Feed Author"}}}
	content := func(raw string, _ *sanitize.Links) (string, string) { return raw, raw }
	room := maxArticles

	rss := &grss.Feed{Items: []*grss.Item{{GUID: &grss.GUID{Value: "https://x.example/about"}, Link: "https://x.example/a"}}}
	it, ok, _ := convertItem(0, merged, rss, "", "", ParseOptions{}, content, nil, new(int), &room)
	require.True(t, ok)
	require.Equal(t, entryKeys{link: "https://x.example/a"}, entryKeys{guid: it.GUID, link: it.RawLink, author: it.Author})

	atom := &gatom.Feed{Authors: []*gatom.Person{{Name: "Feed Author"}}, Entries: []*gatom.Entry{{ID: "urn:e", Links: []*gatom.Link{{Rel: "alternate", Href: "https://x.example/e"}}}}}
	it, ok, _ = convertItem(0, merged, atom, "", "", ParseOptions{}, content, nil, new(int), &room)
	require.True(t, ok)
	require.Equal(t, entryKeys{guid: "urn:e", link: "https://x.example/e"}, entryKeys{guid: it.GUID, link: it.RawLink, author: it.Author})

	json := &gjson.Feed{Author: &gjson.Author{Name: "Feed Author"}, Items: []*gjson.Item{{ID: "j"}}}
	it, ok, _ = convertItem(0, merged, json, "", "", ParseOptions{}, content, nil, new(int), &room)
	require.True(t, ok)
	require.Equal(t, entryKeys{guid: "j"}, entryKeys{guid: it.GUID, link: it.RawLink, author: it.Author})

	// An entry with no original is dropped, like a malformed one.
	_, ok, _ = convertItem(1, merged, json, "", "", ParseOptions{}, content, nil, new(int), &room)
	require.False(t, ok)
	_, ok, _ = convertItem(0, merged, nil, "", "", ParseOptions{}, content, nil, new(int), &room)
	require.False(t, ok)
}

// The parser marks a guid read from a <guid> element (isPermaLink, "true" when absent) and leaves the mark empty on one
// it derives from rdf:about; rssKeys tells the two apart by it. This fails if a parser version changes that.
func TestRSSGuidMark(t *testing.T) {
	parse := func(doc string) *grss.Item {
		t.Helper()
		fp := gofeed.NewParser()
		fp.KeepOriginalFeed = true
		gf, err := fp.ParseString(doc)
		require.NoError(t, err)
		rf, ok := gf.OriginalFeed().(*grss.Feed)
		require.True(t, ok)
		require.Len(t, rf.Items, 1)
		return rf.Items[0]
	}
	ri := parse(`<rss version="2.0"><channel><title>t</title><item><guid>x</guid></item></channel></rss>`)
	require.NotNil(t, ri.GUID)
	require.Equal(t, "x", ri.GUID.Value)
	require.NotEmpty(t, ri.GUID.IsPermalink)

	ri = parse(`<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/">` +
		`<channel rdf:about="https://x.example/"><title>t</title></channel>` +
		`<item rdf:about="https://x.example/a"><title>a</title><link>https://x.example/a</link></item></rdf:RDF>`)
	require.True(t, ri.GUID == nil || ri.GUID.IsPermalink == "", "an rdf:about guid carries no mark")
	require.Empty(t, rssKeys(ri).guid)
}

// Whitespace, NUL and byte order mark bytes before the first markup are dropped whatever their order.
func TestParsesAfterLeadingBlank(t *testing.T) {
	doc := `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel><title>t</title><item><guid>g</guid><title>i</title></item></channel></rss>`
	for _, lead := range []string{"", "\n  \xef\xbb\xbf", "\xef\xbb\xbf\n  ", "\r\n\t", "\x00\n"} {
		f, err := ParseFeed([]byte(lead+doc), ParseOptions{FeedURL: "https://x.example/rss"})
		require.NoError(t, err, "%q", lead)
		require.Equal(t, "t", f.Title)
		require.Len(t, f.Items, 1)
	}
	require.Equal(t, []byte("<a/>"), trimLeadingBlank([]byte(" \r\n\t\xfe\xff\x00\xef\xbb\xbf<a/>")))
	require.Equal(t, []byte("x "), trimLeadingBlank([]byte("x ")))
}

// primaryKeys is the guid, link and author of k, without the 1.5 forms (TestLegacyKeys covers those).
func primaryKeys(k entryKeys) entryKeys {
	return entryKeys{guid: k.guid, link: k.link, author: k.author}
}
