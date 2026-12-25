package fetch

import (
	"fmt"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/sanitize"
)

// keptBytes is what the articles of a feed take until they are stored, besides the hashes.
func keptBytes(f *Feed) int {
	n := len(f.Description) + len(f.SiteURL)
	for _, it := range f.Items {
		src := it.legacy.src
		seen := []string{""}
		for _, s := range append([]string{it.GUID, it.RawLink, src.id, src.href, src.link, it.URL, it.Title, it.Author, it.ContentHTML,
			it.ContentText, it.ImageURL}, it.Categories...) {
			if !slices.Contains(seen, s) { // one string is enough
				seen = append(seen, s)
				n += len(s)
			}
		}
		for _, e := range it.Enclosures {
			n += len(e.URL) + len(e.Type) + len(e.Length) + enclosureSize
		}
	}
	return n
}

// skipLargeTest leaves out a test in which one goroutine reads large documents when the tests run under the race
// detector: it has nothing to find there, takes memory of its own, and makes them last minutes. CI runs them without it.
func skipLargeTest(t *testing.T) {
	t.Helper()
	if raceEnabled {
		t.Skip("run without the race detector")
	}
}

// inUse is the bytes of memory something still refers to.
func inUse() uint64 {
	var m runtime.MemStats
	runtime.GC()
	runtime.GC() // the second one ends what the first one left to do
	runtime.ReadMemStats(&m)
	return m.HeapAlloc
}

// Whatever part of an article it is that grows when it is written out, the articles of a document are kept within
// maxArticles. An address there is no room for is left out, and the article is still the same one.
func TestAllThatIsKeptOfTheArticlesIsCounted(t *testing.T) {
	skipLargeTest(t)
	const n = 1000
	e := func(count int) string { return rep("\x80", count) } // one byte, three in UTF-8 and nine in an address
	atom := func(entry string) string {
		return `<?xml version="1.0" encoding="windows-1252"?>` + atomFeed(`xml:base="http://a.example/"`, numbered(n, entry))
	}
	rss := func(item string) string {
		return `<?xml version="1.0" encoding="windows-1252"?>` + rssFeed(`xmlns:m="http://search.yahoo.com/mrss/"`, numbered(n, item))
	}
	for _, c := range []struct{ name, doc, key string }{ // key: what the uid is a hash of, "#" for the number of the entry
		{"links", atom(`<entry><link href="http://a.example/%d` + e(6000) + `"/></entry>`), "l:http://a.example/#" + rep("%E2%82%AC", 6000)},
		{"ids and links", atom(`<entry><id type="html">http://a.example/%[1]d` + rep("'", 2000) + `</id><link href="http://a.example/%[1]d` + e(6000) + `"/></entry>`),
			"g:http://a.example/#&#39;" + rep("&%2339;", 1999)},
		{"links of an RSS feed", rss(`<item><link>http://a.example/%d` + e(6000) + `</link></item>`), "l:http://a.example/#" + rep("€", 6000)},
		{"titles", atom(`<entry><id>%d</id><title type="html">` + rep("'", 9000) + `</title></entry>`), "g:http://a.example/#"},
		{"pictures and files", rss(`<item><guid>%[1]d</guid><m:thumbnail url="http://a.example/%[1]d` + e(3000) + `"/><enclosure url="http://a.example/e%[1]d` + e(3000) + `"/></item>`), "g:#"},
		{"files", rss(`<item><guid>%d</guid>` + numbered(150, `<enclosure url="http:a%[1]d"/><enclosure url="http:b%[1]d"/>`) + `</item>`), "g:#"},
		{"text", rss(`<item><guid>%d</guid><description><![CDATA[` + rep(`"'x`, 3000) + `]]></description></item>`), "g:#"},
	} {
		require.LessOrEqual(t, len(c.doc), maxBodyBytes, c.name)
		before := inUse()
		f, err := ParseFeed([]byte(c.doc), ParseOptions{FeedURL: "https://example.com/feed", Content: sanitize.ContentIn})
		require.NoError(t, err, c.name)
		require.Len(t, f.Items, n, c.name)
		if c.name == "text" { // the rest has limits of its own that are lower
			require.Greater(t, keptBytes(f), maxArticles/2, "%s: there is that much", c.name)
		}
		require.Less(t, keptBytes(f), maxArticles+1<<20, c.name)
		require.Less(t, inUse(), before+maxArticles*5/4, "%s: in memory, where a string takes whole pages", c.name)
		for i, it := range f.Items {
			require.Equal(t, c.key[:2]+H(strings.Replace(c.key[2:], "#", strconv.Itoa(i), 1)), it.UID, c.name)
		}
	}
}

// The links of the last article there is room for take no more than is left beside its words.
func TestLinksTakeOnlyTheRoomThatIsLeft(t *testing.T) {
	skipLargeTest(t)
	amps := func(items, count int) string {
		return numbered(items, `<item><guid>%d-`+strconv.Itoa(count)+`</guid><description><![CDATA[`+rep("&", count)+`]]></description></item>`)
	}
	last := func(link string) string {
		return `<item><guid>last</guid><link>http://a.example/` + link + `/</link><description><![CDATA[` + rep("<a href=x>y</a> ", 100) + `]]></description></item>`
	}
	const full = sanitize.MaxItemHTMLBytes * 2 / 5 // kept with six times that
	doc := rssFeed("", amps(maxArticles/(6*full), full)+amps(1, maxArticles%(6*full)/6-100_000)+last(rep("a", 100_000)))
	f, err := ParseFeed([]byte(doc), ParseOptions{FeedURL: "https://example.com/feed", Content: sanitize.ContentIn})
	require.NoError(t, err)
	require.Len(t, f.Items, maxArticles/(6*full)+2)
	it := f.Items[len(f.Items)-1]
	require.Equal(t, "last", it.GUID)
	require.Contains(t, it.ContentHTML, "aaa/x")
	require.Equal(t, 100, strings.Count(it.ContentText, "y"))
	require.LessOrEqual(t, keptBytes(f), maxArticles+100_100) // one link too many shows that there is no more room
}

// The keys of an entry are the same whether its guid, link and title are kept or only what the keys are made of.
func TestTheKeysAreTheSameWhateverIsKept(t *testing.T) {
	long := rep("x", 3*maxLegacyLen)
	type entry struct{ guid, link, title string }
	docs := [][]entry{}
	for _, l := range []string{"", long} {
		guid, link, title := "https://ex.com/a/../"+l, "https://ex.com/l"+l, "T"+l
		docs = append(docs,
			[]entry{{guid, link, title}, {guid + "2", link + "2", title}},                        // told apart by their guids
			[]entry{{guid, link, title}, {guid, link + "2", title}, {guid, "", title}},           // one guid
			[]entry{{guid, link, title}, {guid, link, title + "2"}, {guid, link, title + "3"}},   // one guid and link
			[]entry{{"", link, title}, {"", link + "2", title}},                                  // no guid
			[]entry{{"", link, title}, {"", link, title + "2"}, {"", link, title + "2"}},         // one link
			[]entry{{"", "", title}, {"", "", title + "2"}},                                      // neither
			[]entry{{guid, "https://ex.com/1", title}, {"https://ex.com/a/../b", link, "short"}}, // one of them long
			[]entry{{"https://ex.com/a/../b", "https://ex.com/1", title}, {rep(" ", 3000) + "a", link, "short"}},
		)
	}
	for _, mode := range []string{DedupAuto, DedupLink, DedupLinkTitle} {
		for i, doc := range docs {
			var whole []Item
			var kept [3][]Item
			for _, e := range doc {
				k := entryKeys{guid: e.guid, link: e.link, legacy: legacySource{atom: true, id: e.guid, href: e.link, base: true}}
				text := "text of " + e.title
				whole = append(whole, Item{GUID: e.guid, RawLink: e.link, Title: e.title, ContentText: text, legacy: legacyState{src: k.legacy}})
				for j, room := range []int{maxArticles, 0, -1000} {
					it := Item{ContentText: text}
					it.identify(k, e.title, &room)
					kept[j] = append(kept[j], it)
				}
			}
			whole, notes := AssignUIDs(whole, mode)
			for j := range kept {
				got, gotNotes := AssignUIDs(kept[j], mode)
				require.Equal(t, notes, gotNotes)
				require.Len(t, got, len(whole))
				for n := range got {
					at := fmt.Sprintf("%s, document %d, entry %d, room %d", mode, i, n, j)
					require.Equal(t, whole[n].UID, got[n].UID, at)
					require.Equal(t, whole[n].AltUID, got[n].AltUID, at)
					require.Equal(t, whole[n].CarriesTombstone(), got[n].CarriesTombstone(), at)
					require.Equal(t, len(whole[n].LegacyKeys()), len(got[n].LegacyKeys()), at)
					for l, want := range whole[n].LegacyKeys() {
						have := got[n].LegacyKeys()[l]
						require.Equal(t, [3]any{want.UID, want.Exact, want.Tomb}, [3]any{have.UID, have.Exact, have.Tomb}, at)
					}
				}
			}
		}
	}
}

// What an article keeps is a copy: a short string cut from a long one does not keep the long one in memory.
func TestAnArticleDoesNotKeepWhatItsPartsWereCutFrom(t *testing.T) {
	skipLargeTest(t)
	const n = 200
	long := rep("c", 40_000)
	before := inUse()
	f := parseText(t, rssFeed("", numbered(n, `<item><guid>%d</guid><category>`+long+`</category><title>t</title></item>`)))
	after := inUse()
	require.Len(t, f.Items, n)
	require.Len(t, f.Items[0].Categories, 1)
	require.Less(t, after, before+n*40_000/2)
}
