package fetch

import (
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/sanitize"
)

var update = flag.Bool("update", false, "rewrite golden files")

const cafe = "Café ‘quoted’ – naïve €5"

func TestParseFeedGolden(t *testing.T) {
	cases := []struct {
		name, file, feedURL, httpCharset, mode string
	}{
		{"rss2", "rss2.xml", "https://example.com/feed.xml", "", ""},
		{"rss1", "rss1.xml", "https://rdf.example.org/index.rdf", "", ""},
		{"atom", "atom.xml", "https://atom.example.net/atom.xml", "", ""},
		{"jsonfeed", "jsonfeed.json", "https://json.example.com/feed.json", "", ""},
		{"missing-dates", "missing-dates.xml", "https://nodates.example.com/rss", "", ""},
		{"dup-guids-auto", "dup-guids.xml", "https://dup.example.com/rss", "", DedupAuto},
		{"dup-guids-link", "dup-guids.xml", "https://dup.example.com/rss", "", DedupLink},
		{"dup-guids-link-title", "dup-guids.xml", "https://dup.example.com/rss", "", DedupLinkTitle},
		{"charset-cp1252", "charset-cp1252.xml", "https://cs.example.com/", "", ""},
		{"charset-utf8-labelled-latin1", "charset-utf8-labelled-latin1.xml", "https://cs.example.com/", "", ""},
		{"charset-cp1252-labelled-utf8", "charset-cp1252-labelled-utf8.xml", "https://cs.example.com/", "windows-1252", ""},
		{"charset-undeclared-cp1252", "charset-undeclared-cp1252.xml", "https://cs.example.com/", "", ""},
		{"charset-shiftjis", "charset-shiftjis.xml", "https://cs.example.com/", "", ""},
		{"charset-utf16le-bom", "charset-utf16le-bom.xml", "https://cs.example.com/", "", ""},
		{"charset-utf8-bom", "charset-utf8-bom.xml", "https://cs.example.com/", "", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			body, err := os.ReadFile(filepath.Join("testdata", tc.file))
			require.NoError(t, err)
			f, err := ParseFeed(body, ParseOptions{FeedURL: tc.feedURL, HTTPCharset: tc.httpCharset, DedupMode: tc.mode})
			require.NoError(t, err)
			got, err := json.MarshalIndent(f, "", "  ")
			require.NoError(t, err)
			got = append(got, '\n')

			golden := filepath.Join("testdata", "golden", tc.name+".json")
			if *update {
				require.NoError(t, os.MkdirAll(filepath.Dir(golden), 0o755))
				require.NoError(t, os.WriteFile(golden, got, 0o644))
			}
			want, err := os.ReadFile(golden)
			require.NoError(t, err, "missing golden; run go test ./internal/fetch -update")
			require.Equal(t, string(want), string(got))
		})
	}
}

func TestParseFeedFixtureFacts(t *testing.T) {
	load := func(t *testing.T, file string, o ParseOptions) *Feed {
		t.Helper()
		b, err := os.ReadFile(filepath.Join("testdata", file))
		require.NoError(t, err)
		f, err := ParseFeed(b, o)
		require.NoError(t, err)
		return f
	}

	t.Run("rss2", func(t *testing.T) {
		f := load(t, "rss2.xml", ParseOptions{FeedURL: "https://example.com/feed.xml"})
		require.Equal(t, "rss", f.Format)
		require.Equal(t, "Example Blog", f.Title)
		require.Len(t, f.Items, 4)
		// Tracking pixel skipped, hero image resolved against the item URL.
		require.Equal(t, "https://example.com/img/hero.jpg", f.Items[0].ImageURL)
		require.Equal(t, "Alice Author", f.Items[0].Author)
		// feedburner:origLink replaces the URL but not the uid inputs.
		require.Equal(t, "https://example.com/posts/story.html", f.Items[1].URL)
		require.Contains(t, f.Items[1].RawLink, "feedproxy.google.com")
		require.Equal(t, "https://cdn.example.com/thumb.jpg", f.Items[1].ImageURL)
		// Image enclosure, relative to the item's absolute link.
		require.Equal(t, "https://example.com/media/cover.png", f.Items[2].ImageURL)
		require.Equal(t, "https://example.com/posts/enclosure", f.Items[2].URL)
		require.Equal(t, "https://example.com/posts/photo.jpg", f.Items[3].ImageURL)
		// Dates.
		require.NotNil(t, f.Items[0].Published)
		require.Equal(t, "2026-09-21T12:30:00Z", f.Items[0].Published.Format("2006-01-02T15:04:05Z07:00"))
	})

	t.Run("atom date fallback and image", func(t *testing.T) {
		f := load(t, "atom.xml", ParseOptions{FeedURL: "https://atom.example.net/atom.xml"})
		require.Equal(t, "https://atom.example.net/entries/one", f.Items[0].URL)
		require.Equal(t, "https://atom.example.net/thumb-one.jpg", f.Items[0].ImageURL)
		require.Equal(t, "Carol", f.Items[0].Author)
		require.Equal(t, "", f.Items[1].Author) // no feed-level author fallback: it would churn content_hash
		// Item 2 has only <updated>: published falls back to it.
		require.NotNil(t, f.Items[1].Published)
		require.Equal(t, "2026-09-19T10:00:00Z", f.Items[1].Published.Format("2006-01-02T15:04:05Z07:00"))
	})

	t.Run("json content_text is escaped", func(t *testing.T) {
		f := load(t, "jsonfeed.json", ParseOptions{FeedURL: "https://json.example.com/feed.json"})
		require.Equal(t, "json", f.Format)
		require.Equal(t, "<p>Plain &lt;text&gt; &amp; more<br>second line</p>", f.Items[1].ContentHTML)
		require.Equal(t, "https://json.example.com/banner/2.png", f.Items[1].ImageURL)
	})

	t.Run("missing dates are nil, not now", func(t *testing.T) {
		f := load(t, "missing-dates.xml", ParseOptions{FeedURL: "https://nodates.example.com/rss"})
		require.Len(t, f.Items, 4)
		for _, it := range f.Items {
			require.Nil(t, it.Published, it.Title)
		}
		require.Nil(t, f.Updated)
		// Fourth item has no guid and no link: h: uid.
		require.Regexp(t, `^h:[0-9a-f]{32}$`, f.Items[3].UID)
		require.Equal(t, "", f.Items[3].URL)
	})

	t.Run("duplicate guids", func(t *testing.T) {
		f := load(t, "dup-guids.xml", ParseOptions{FeedURL: "https://dup.example.com/rss"})
		require.Len(t, f.Items, 5)
		require.Equal(t, "g:"+H("same|https://dup.example.com/a"), f.Items[0].UID, "every occurrence of a repeated guid is link-keyed")
		require.Equal(t, "g:"+H("same|https://dup.example.com/b"), f.Items[1].UID)
		require.Equal(t, "g:"+H("same|2"), f.Items[2].UID) // no link: occurrence index
		require.Equal(t, "l:"+H("https://dup.example.com/d"), f.Items[3].UID)
		require.Equal(t, "l:"+H("https://dup.example.com/a"), f.Items[4].UID)
		require.Equal(t, []string{"guid_duplicates: 2/3"}, f.Notes)
		seen := map[string]bool{}
		for _, it := range f.Items {
			require.False(t, seen[it.UID])
			seen[it.UID] = true
		}
	})

	t.Run("link mode drops in-document duplicates", func(t *testing.T) {
		f := load(t, "dup-guids.xml", ParseOptions{FeedURL: "https://dup.example.com/rss", DedupMode: DedupLink})
		// Third has no link (h: fallback, distinct); Fifth repeats First's link.
		require.Len(t, f.Items, 4)
	})
}

func TestCharsetFixturesDecodeToSameText(t *testing.T) {
	files := []struct{ file, httpCharset, wantCharset string }{
		{"charset-cp1252.xml", "", "windows-1252"},
		{"charset-utf8-labelled-latin1.xml", "", "utf-8"},
		{"charset-cp1252-labelled-utf8.xml", "windows-1252", "windows-1252"},
		{"charset-undeclared-cp1252.xml", "", "windows-1252"},
		{"charset-utf16le-bom.xml", "", "utf-16le"},
		{"charset-utf8-bom.xml", "", "utf-8"},
	}
	for _, tc := range files {
		t.Run(tc.file, func(t *testing.T) {
			b, err := os.ReadFile(filepath.Join("testdata", tc.file))
			require.NoError(t, err)
			f, err := ParseFeed(b, ParseOptions{FeedURL: "https://cs.example.com/", HTTPCharset: tc.httpCharset})
			require.NoError(t, err)
			require.Equal(t, tc.wantCharset, f.Charset)
			require.Equal(t, "Café feed", f.Title)
			require.Equal(t, cafe, f.Items[0].Title)
			require.Equal(t, cafe, f.Items[0].ContentText)
		})
	}

	t.Run("shiftjis", func(t *testing.T) {
		b, err := os.ReadFile(filepath.Join("testdata", "charset-shiftjis.xml"))
		require.NoError(t, err)
		f, err := ParseFeed(b, ParseOptions{FeedURL: "https://cs.example.com/"})
		require.NoError(t, err)
		require.Equal(t, "日本語のフィード", f.Title)
		require.Equal(t, "こんにちは世界", f.Items[0].Title)
	})
}

func TestDecodeBodyRepairsAndHashes(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("testdata", "charset-utf8-labelled-latin1.xml"))
	require.NoError(t, err)
	d := DecodeBody(b, "")
	require.True(t, d.Repaired)
	require.Contains(t, string(d.Body), `encoding="utf-8"`)
	require.NotContains(t, string(d.Body), "iso-8859-1")
	require.Len(t, d.BodyHash, 64)
	require.Equal(t, d.BodyHash, DecodeBody(b, "").BodyHash)

	// An honest windows-1252 body is not "repaired": the label was true.
	b, err = os.ReadFile(filepath.Join("testdata", "charset-cp1252.xml"))
	require.NoError(t, err)
	require.False(t, DecodeBody(b, "").Repaired)
}

func TestUIDRules(t *testing.T) {
	items := []Item{
		{GUID: "  g1  ", RawLink: "https://x/a", Title: "T", ContentText: "body"},
		{RawLink: "https://x/b", Title: "T", ContentText: "body"},
		{Title: "T", ContentText: "body"},
	}
	kept, notes := AssignUIDs(append([]Item(nil), items...), DedupAuto)
	require.Equal(t, "g:"+H("g1"), kept[0].UID) // guid is trimmed
	require.Equal(t, "l:"+H("https://x/b"), kept[1].UID)
	require.Equal(t, "h:"+H("T\x1fbody"), kept[2].UID)
	require.Empty(t, notes, "guid-less items must not trip the duplicate note")

	_, notes = AssignUIDs([]Item{
		{GUID: "a", RawLink: "https://x/1"}, {GUID: "a", RawLink: "https://x/2"}, {RawLink: "https://x/3"}, {RawLink: "https://x/4"},
	}, DedupAuto)
	require.Equal(t, []string{"guid_duplicates: 1/2"}, notes, "only non-empty guids count")

	kept, _ = AssignUIDs(append([]Item(nil), items...), DedupLinkTitle)
	require.Equal(t, "l:"+H("https://x/a\x1fT"), kept[0].UID)
	require.Equal(t, "h:"+H("T\x1fbody"), kept[2].UID)

	// Below the 5% threshold no note is emitted.
	many := make([]Item, 40)
	for i := range many {
		many[i] = Item{GUID: string(rune('a'+i%26)) + string(rune('a'+i/26)), Title: "t"}
	}
	many[39].GUID = "" // 1/40 = 2.5%
	_, notes = AssignUIDs(many, DedupAuto)
	require.Empty(t, notes)
}

func TestHashesIgnoreDates(t *testing.T) {
	require.Equal(t, ContentHash("t", "u", "a", "<p>x</p>"), ContentHash("t", "u", "a", "<p>x</p>"))
	require.NotEqual(t, ContentHash("t", "u", "a", "<p>x</p>"), ContentHash("t", "u", "a", "<p>y</p>"))
	require.NotEqual(t, TextHash("ab", "c"), TextHash("a", "bc")) // separator prevents field bleed
}

func TestAssignUIDsSharedGUIDStableAcrossFetches(t *testing.T) {
	mk := func(link string) Item { return Item{GUID: "shared", RawLink: link, Title: link} }
	first, _ := AssignUIDs([]Item{mk("https://x.test/a"), mk("https://x.test/b")}, DedupAuto)
	second, _ := AssignUIDs([]Item{mk("https://x.test/c"), mk("https://x.test/a"), mk("https://x.test/b")}, DedupAuto)
	require.Len(t, first, 2)
	require.Len(t, second, 3)
	require.Equal(t, first[0].UID, second[1].UID, "a keeps its uid when c is prepended")
	require.Equal(t, first[1].UID, second[2].UID, "b keeps its uid when c is prepended")
	require.NotEqual(t, second[0].UID, second[1].UID)
}

// A guid's key changes form when the guid becomes, or stops being, repeated in the document. AltUID names the key
// on the other side, so the commit can carry the stored row over.
func TestAssignUIDsAltUIDAcrossRepeatState(t *testing.T) {
	mk := func(link string) Item { return Item{GUID: "shared", RawLink: link, Title: link} }
	one, _ := AssignUIDs([]Item{mk("https://x.test/a")}, DedupAuto)
	two, _ := AssignUIDs([]Item{mk("https://x.test/b"), mk("https://x.test/a")}, DedupAuto)
	require.Equal(t, "g:"+H("shared"), one[0].UID)
	require.Equal(t, "g:"+H("shared|https://x.test/a"), two[1].UID)
	require.Equal(t, two[1].UID, one[0].AltUID, "alone: the other key is the link-keyed one")
	require.Equal(t, one[0].UID, two[1].AltUID, "with a twin: the other key is the bare guid")
	require.Equal(t, one[0].UID, two[0].AltUID)

	// No other key: no link, a counter key, a link mode.
	noLink, _ := AssignUIDs([]Item{{GUID: "g"}}, DedupAuto)
	require.Empty(t, noLink[0].AltUID)
	same, _ := AssignUIDs([]Item{mk("https://x.test/a"), mk("https://x.test/a")}, DedupAuto)
	require.Equal(t, "g:"+H("shared"), same[0].AltUID)
	require.Empty(t, same[1].AltUID)
	byLink, _ := AssignUIDs([]Item{mk("https://x.test/a")}, DedupLink)
	require.Empty(t, byLink[0].AltUID)
}

// Guid-less entries that share a link (a feed whose entries all point at one page) are each kept, keyed by link
// and title; a link used once keeps the plain link key, and each names the other as its alternative.
func TestAssignUIDsSharedLinkWithoutGUID(t *testing.T) {
	const page = "https://x.test/news.html"
	mk := func(title string) Item { return Item{RawLink: page, Title: title, ContentText: title} }
	shared, notes := AssignUIDs([]Item{mk("Release 1.2"), mk("Release 1.1"), mk("Release 1.0")}, DedupAuto)
	require.Empty(t, notes)
	require.Len(t, shared, 3, "none is dropped for its link")
	require.Equal(t, "l:"+H(page+"\x1fRelease 1.2"), shared[0].UID)
	require.Equal(t, "l:"+H(page), shared[0].AltUID)
	require.NotEqual(t, shared[0].UID, shared[1].UID)

	// The first one keeps its row when its siblings are added or removed: only AltUID tells the two states apart.
	alone, _ := AssignUIDs([]Item{mk("Release 1.2")}, DedupAuto)
	require.Equal(t, "l:"+H(page), alone[0].UID)
	require.Equal(t, shared[0].UID, alone[0].AltUID)

	// The same link and title twice are one entry; a guid-less entry elsewhere is unaffected.
	twice, _ := AssignUIDs([]Item{mk("a"), mk("a"), {RawLink: "https://x.test/other", Title: "a"}}, DedupAuto)
	require.Len(t, twice, 2)
	require.Equal(t, "l:"+H("https://x.test/other"), twice[1].UID)

	// A guid-less entry sharing a link with a guided one is not counted as shared.
	mixed, _ := AssignUIDs([]Item{{GUID: "g", RawLink: page, Title: "x"}, mk("y")}, DedupAuto)
	require.Equal(t, "l:"+H(page), mixed[1].UID)

	// Link and link_title modes are unchanged.
	byLink, _ := AssignUIDs([]Item{mk("a"), mk("b")}, DedupLink)
	require.Len(t, byLink, 1)
	require.Empty(t, byLink[0].AltUID)
}

func TestDecodeBodyCharsetEdgeCases(t *testing.T) {
	t.Run("utf-16 label without BOM is ignored", func(t *testing.T) {
		b := []byte(`<?xml version="1.0" encoding="UTF-16"?><rss><t>café</t></rss>`)
		d := DecodeBody(b, "")
		require.Equal(t, "utf-8", d.Source)
		require.Contains(t, string(d.Body), "café")
		d = DecodeBody([]byte(`<rss><t>café</t></rss>`), "utf-16")
		require.Equal(t, "utf-8", d.Source)
		require.Contains(t, string(d.Body), "café")
	})

	t.Run("every UTF-16 and UTF-32 BOM decodes", func(t *testing.T) {
		const doc = `<?xml version="1.0"?><rss><t>café €</t></rss>`
		rs := []rune(doc)
		build := func(bom []byte, size int, be bool) []byte {
			out := append([]byte{}, bom...)
			for _, r := range rs {
				var u []byte
				if size == 4 {
					u = []byte{byte(r >> 24), byte(r >> 16), byte(r >> 8), byte(r)}
				} else {
					u = []byte{byte(r >> 8), byte(r)}
				}
				if !be {
					for i, j := 0, len(u)-1; i < j; i, j = i+1, j-1 {
						u[i], u[j] = u[j], u[i]
					}
				}
				out = append(out, u...)
			}
			return out
		}
		cases := []struct {
			name string
			body []byte
		}{
			{"utf-16le", build([]byte{0xFF, 0xFE}, 2, false)},
			{"utf-16be", build([]byte{0xFE, 0xFF}, 2, true)},
			{"utf-32le", build([]byte{0xFF, 0xFE, 0x00, 0x00}, 4, false)},
			{"utf-32be", build([]byte{0x00, 0x00, 0xFE, 0xFF}, 4, true)},
		}
		for _, c := range cases {
			d := DecodeBody(c.body, "")
			require.Equal(t, c.name, d.Source, c.name)
			require.Contains(t, string(d.Body), "café €", c.name)
		}
	})

	t.Run("invalid UTF-8 after a UTF-8 BOM falls back to windows-1252", func(t *testing.T) {
		b := append([]byte{0xEF, 0xBB, 0xBF}, []byte("<rss><t>caf\xe9</t></rss>")...)
		d := DecodeBody(b, "")
		require.True(t, d.Repaired)
		require.Equal(t, "windows-1252", d.Source)
		require.Contains(t, string(d.Body), "café")
		require.NotEqual(t, byte(0xEF), d.Body[0], "BOM stripped")
	})

	t.Run("any single-byte label carrying valid multibyte UTF-8 is treated as UTF-8", func(t *testing.T) {
		for _, label := range []string{"iso-8859-2", "windows-1251", "koi8-r", "iso-8859-15"} {
			b := []byte(`<?xml version="1.0" encoding="` + label + `"?><rss><t>Zażółć</t></rss>`)
			d := DecodeBody(b, "")
			require.Equal(t, "utf-8", d.Source, label)
			require.True(t, d.Repaired, label)
			require.Contains(t, string(d.Body), "Zażółć", label)
		}
		// A genuine single-byte body is still decoded with its label.
		d := DecodeBody([]byte("<?xml version=\"1.0\" encoding=\"iso-8859-2\"?><rss><t>\xb1</t></rss>"), "")
		require.Equal(t, "iso-8859-2", d.Source)
		require.Contains(t, string(d.Body), "ą")
	})
}

const rssWithBadEntries = `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title><link>https://e.example/</link>
<item><title>Good one</title><link>https://e.example/1</link><guid>g1</guid><description>hello there</description>
  <enclosure url="https://e.example/a.mp3" type="audio/mpeg" length="1"/>
  <enclosure url="https://e.example/a.mp3" type="audio/mpeg" length="1"/>
  <enclosure url="/b.mp3" type="audio/mpeg" length="2"/>
  <enclosure url="https://e.example/b.mp3" type="audio/mpeg" length="2"/></item>
<item></item>
<item><title>Explodes</title><link>https://e.example/3</link><guid>g3</guid><description>BOOM</description></item>
<item><title>Good two</title><link>https://e.example/4</link><guid>g4</guid><description>fine</description></item>
</channel></rss>`

// One unusable entry (empty, or one that panics in conversion) is dropped and
// counted; the rest of the document still commits (design §4.8, parse-time behavior).
func TestParseFeedSkipsMalformedItems(t *testing.T) {
	content := func(raw string, _ *sanitize.Links) (string, string) {
		if raw == "BOOM" {
			panic("hostile markup")
		}
		return raw, raw
	}
	f, err := ParseFeed([]byte(rssWithBadEntries), ParseOptions{FeedURL: "https://e.example/feed", Content: content})
	require.NoError(t, err)
	require.Len(t, f.Items, 2)
	require.Equal(t, "Good one", f.Items[0].Title)
	require.Equal(t, "Good two", f.Items[1].Title)
	require.Contains(t, f.Notes, "skipped_malformed_items: 2/4")

	// A clean document has no note.
	clean, err := ParseFeed([]byte(strings.Replace(rssWithBadEntries, "<item></item>", "", 1)), ParseOptions{FeedURL: "https://e.example/feed", Content: func(raw string, _ *sanitize.Links) (string, string) { return raw, raw }})
	require.NoError(t, err)
	require.Len(t, clean.Items, 3)
	for _, n := range clean.Notes {
		require.NotContains(t, n, "skipped_malformed_items")
	}
}

// An Atom text construct with a binary media type (or mode="base64") is base64-decoded by the parser; when the bytes
// are not UTF-8 the value is binary data and is treated as absent, so the usual fallbacks apply. The entry's id is the
// exception: it is not text, only hashed into the uid, so it is kept as the parser returned it.
func TestParseFeedAtomBinaryText(t *testing.T) {
	const bin = "/wD+"            // base64 of 0xff 0x00 0xfe: not UTF-8
	const binRaw = "\xff\x00\xfe" // what the parser decodes bin to
	atom := func(head, entry string) string {
		return `<feed xmlns="http://www.w3.org/2005/Atom"><title>F</title>` + head + `<entry>` + entry + `</entry></feed>`
	}
	const linked = `<link href="https://e.example/a"/><title>T</title><content>body</content>`
	cases := []struct {
		name, doc   string
		items       int
		guid        string
		uid         string // the first entry's uid, when the case checks it
		notUID      string // a uid the first entry must not have, when the case checks it
		title, text string
		note        string
	}{
		{name: "binary content beside a summary uses the summary",
			doc:   atom(``, `<id>urn:1</id><title>T</title><summary>plain summary</summary><content type="image/png">`+bin+`</content>`),
			items: 1, guid: "urn:1", title: "T", text: "plain summary"},
		{name: "binary content alone drops the entry",
			doc:  atom(``, `<content type="image/png">`+bin+`</content>`),
			note: "skipped_malformed_items: 1/1"},
		{name: "binary title is no title",
			doc:   atom(``, `<id>urn:1</id><title type="image/png">`+bin+`</title><content>body</content>`),
			items: 1, guid: "urn:1", text: "body"},
		{name: "binary content in Atom 0.3 base64 mode is no text",
			doc:   atom(``, `<id>urn:1</id><title>T</title><content mode="base64">`+bin+`</content>`),
			items: 1, guid: "urn:1", title: "T"},
		{name: "binary subtitle is no feed description",
			doc:   atom(`<subtitle type="image/png">`+bin+`</subtitle>`, `<id>urn:1</id><title>T</title><content>body</content>`),
			items: 1, guid: "urn:1", title: "T", text: "body"},
		{name: "binary id is kept as returned and keys the uid, not the link",
			doc:   atom(``, `<id type="image/png">`+bin+`</id>`+linked),
			items: 1, guid: binRaw, uid: "g:" + H(binRaw), notUID: firstUID(t, atom(``, linked)),
			title: "T", text: "body"},
		{name: "base64 content that is text is kept",
			doc:   atom(``, `<id>urn:1</id><title>T</title><content type="image/png">aGVsbG8gd29ybGQ=</content>`),
			items: 1, guid: "urn:1", title: "T", text: "hello world"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f, err := ParseFeed([]byte(tc.doc), ParseOptions{FeedURL: "https://e.example/feed"})
			require.NoError(t, err)
			require.Empty(t, f.Description, "no case has a text description")
			require.Len(t, f.Items, tc.items)
			if tc.items > 0 {
				it := f.Items[0]
				require.Equal(t, tc.guid, it.GUID)
				require.Equal(t, tc.title, it.Title)
				require.Equal(t, tc.text, it.ContentText)
				if tc.uid != "" {
					require.Equal(t, tc.uid, it.UID)
				}
				if tc.notUID != "" {
					require.NotEqual(t, tc.notUID, it.UID)
				}
			}
			if tc.note != "" {
				require.Contains(t, f.Notes, tc.note)
			}
		})
	}
}

// firstUID is the uid ParseFeed gives the first entry of doc.
func firstUID(t *testing.T, doc string) string {
	t.Helper()
	f, err := ParseFeed([]byte(doc), ParseOptions{FeedURL: "https://e.example/feed"})
	require.NoError(t, err)
	require.NotEmpty(t, f.Items)
	return f.Items[0].UID
}

// The same file listed twice (also once relative, once absolute) is one enclosure (design §4.8, parse-time behavior).
func TestParseFeedDedupesEnclosuresByURL(t *testing.T) {
	f, err := ParseFeed([]byte(rssWithBadEntries), ParseOptions{FeedURL: "https://e.example/feed", Content: func(raw string, _ *sanitize.Links) (string, string) { return raw, raw }})
	require.NoError(t, err)
	var urls []string
	for _, e := range f.Items[0].Enclosures {
		urls = append(urls, e.URL)
	}
	require.Equal(t, []string{"https://e.example/a.mp3", "https://e.example/b.mp3"}, urls)
}

// Enclosure-only entries (podcast or photo feeds without text) are kept, named
// after their file; a truly empty entry is still dropped.
func TestEnclosureOnlyItemsAreKept(t *testing.T) {
	body := []byte(`<?xml version="1.0"?><rss version="2.0"><channel><title>Pod Feed</title><link>https://p.example/</link>
<item><enclosure url="https://cdn.example/audio/ep%201.mp3" type="audio/mpeg" length="5"/></item>
<item><enclosure url="https://cdn.example/audio/ep2.mp3" type="audio/mpeg" length="5"/></item>
<item><enclosure url="https://cdn.example/" type="audio/mpeg" length="5"/></item>
<item></item>
</channel></rss>`)
	f, err := ParseFeed(body, ParseOptions{FeedURL: "https://p.example/feed.xml"})
	require.NoError(t, err)
	require.Len(t, f.Items, 3)
	require.Equal(t, "ep 1.mp3", f.Items[0].Title)
	require.Equal(t, "ep2.mp3", f.Items[1].Title)
	require.Equal(t, "Pod Feed", f.Items[2].Title, "no file name: the feed title")
	require.Len(t, f.Items[0].Enclosures, 1)
	require.NotEqual(t, f.Items[0].UID, f.Items[1].UID)
	require.Contains(t, strings.Join(f.Notes, ";"), "skipped_malformed_items: 1/4")
}
