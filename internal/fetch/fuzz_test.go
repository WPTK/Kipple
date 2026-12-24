package fetch

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"github.com/WPTK/kipple/internal/testseed"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"
)

// FuzzDecodeBody: charset repair never panics, always yields valid UTF-8 and a
// hash of exactly the bytes returned.
func FuzzDecodeBody(f *testing.F) {
	for _, s := range []string{
		"", `<?xml version="1.0" encoding="windows-1252"?><rss/>`, "\xef\xbb\xbf<rss/>", "\xff\xfe<\x00r\x00",
		"\xff\xfe\x00\x00<\x00\x00\x00", `<?xml encoding="x-bogus"?>`, "caf\xe9", `<?xml encoding='ISO-8859-1'?>caf` + "\xc3\xa9",
		`<?xml version="1.0" standalone="a>b" encoding = "iso-2022-jp"?><rss/>`, "\x00<?xml version=\"1.0\" encoding=\"iso-2022-jp\"?><rss/>",
	} {
		f.Add([]byte(s), "")
		f.Add([]byte(s), "shift_jis")
	}
	for _, cs := range testseed.Lines("testdata/seeds/charsets.txt") {
		f.Add([]byte(`<?xml version="1.0"?><rss/>`), cs)
		f.Add([]byte("café ÿþ"), cs)
	}
	for _, h := range testseed.Lines("../testseed/testdata/headers.txt") {
		f.Add([]byte(`<?xml version="1.0"?><rss/>`), h)
	}
	f.Fuzz(func(t *testing.T, body []byte, cs string) {
		d := DecodeBody(bytes.Clone(body), cs) // DecodeBody may modify its input; the engine's bytes stay intact
		if !utf8.Valid(d.Body) {
			t.Fatalf("output is not UTF-8 (source %q)", d.Source)
		}
		sum := sha256.Sum256(d.Body)
		if d.BodyHash != hex.EncodeToString(sum[:]) {
			t.Fatal("BodyHash does not match Body")
		}
		if l := parserLabel(d.Body); l != "" && l != "utf-8" {
			t.Fatalf("the parser would decode the body again from %q", l)
		}
	})
}

// FuzzParseFeed: arbitrary bodies never panic; every string of a parsed feed
// and its items is valid UTF-8; UIDs are unique and non-empty; categories are
// bounded.
func FuzzParseFeed(f *testing.F) {
	entries, _ := os.ReadDir("testdata")
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		if b, err := os.ReadFile(filepath.Join("testdata", e.Name())); err == nil && len(b) < 8<<10 {
			f.Add(b)
		}
	}
	f.Add([]byte(`<rss><channel><item><title>a</title></item><item><title>a</title></item></channel></rss>`))
	f.Add([]byte(`{"version":"https://jsonfeed.org/version/1.1","items":[{"id":"1","content_html":"<script>x</script>"}]}`))
	// Entries with 1.5 forms (Item.LegacyKeys): padded hrefs, ids with dot segments under xml:base, RSS link hrefs,
	// HTML entities in an href and a base, and a text link beside a padded href.
	f.Add(legacyAtom("https://ex.com/d/", `<title>T</title><id>https://ids.ex.com/a/../b</id><link href="p/6  "/>`,
		`<title>T</title><id>https://ids.ex.com/a/../b</id><link href="&#10;HTTPS://ex.com/6#f &#10;"/>`))
	f.Add(legacyAtom("", `<title>T</title><link href="https://ex.com/6  "/>`, `<title>U</title><link href="https://ex.com/6  "/>`))
	f.Add(legacyRSS(`<title>T</title><link href="https://ex.com/a b  "/>`, `<title>T</title><link>https://ex.com/1 </link>`))
	f.Add(legacyAtom("", `<title>T</title><link xml:base="https://ex.com/a&nbsp;b/" href="p&nbsp;q  "/>`,
		`<title>U</title><link href="&#10;post/6"/>`, `<title>V</title><link href="https://ex.com/6"/>`))
	f.Add(legacyRSSBase("https://ex.com/d/", `<title>T</title><link href="p  ">
	</link>`, `<title>U</title><link>https://ex.com/2?a=1&amp;b=2</link>`))
	for _, doc := range hostileFeedSeeds() {
		f.Add(doc)
	}
	for _, tok := range testseed.Lines("testdata/seeds/tokens-xml.txt") {
		f.Add([]byte(tok))
		f.Add([]byte(`<rss version="2.0"><channel><title>t</title><item>` + tok + `</item></channel></rss>`))
		f.Add([]byte(`<feed xmlns="http://www.w3.org/2005/Atom"><title>t</title><entry>` + tok + `</entry></feed>`))
	}
	f.Fuzz(func(t *testing.T, body []byte) {
		// The document as the parser is given it: a character it drops can stand between a link and the end of its quotes.
		read, _, refused := feedBody(trimLeadingBlank(DecodeBody(bytes.Clone(body), "").Body))
		for _, mode := range []string{"", DedupLink, DedupLinkTitle} {
			fd, err := ParseFeed(bytes.Clone(body), ParseOptions{FeedURL: "https://example.com/feed", DedupMode: mode})
			if err != nil {
				return
			}
			if refused != nil {
				t.Fatalf("a document that was read is refused by itself: %v (mode %q)", refused, mode)
			}
			if s, bad := firstInvalidUTF8(fd.Title, fd.Description, fd.SiteURL); bad {
				t.Fatalf("invalid UTF-8 in feed text %q (mode %q)", s, mode)
			}
			if len(fd.Items) > MaxItemsPerFetch {
				t.Fatalf("%d items kept, more than MaxItemsPerFetch (mode %q)", len(fd.Items), mode)
			}
			seen := map[string]bool{}
			for _, it := range fd.Items {
				if it.UID == "" || seen[it.UID] {
					t.Fatalf("empty or duplicate UID %q (mode %q)", it.UID, mode)
				}
				seen[it.UID] = true
				checkLegacyKeys(t, &it, mode, read)
				// it.GUID is not text: it is only hashed into the uid, so it stays as the parser returned it.
				strs := []string{it.RawLink, it.URL, it.Title, it.Author, it.ContentHTML, it.ContentText, it.ImageURL}
				strs = append(strs, it.Categories...)
				for _, e := range it.Enclosures {
					strs = append(strs, e.URL, e.Type)
				}
				if s, bad := firstInvalidUTF8(strs...); bad {
					t.Fatalf("invalid UTF-8 in item text %q (mode %q)", s, mode)
				}
				if len(it.Categories) > MaxCategories {
					t.Fatal("too many categories")
				}
			}
		}
	})
}

// checkLegacyKeys fails when an item's legacy keys break a rule the commit relies on: each is non-empty, neither the
// uid nor the other key, and not repeated; an exact key is a tombstone key; a counter key has none; they are the same
// on every making and on every call; a link form read from the document (legacyFacts) is there only when the
// document may hold a link 1.7 changes (linksDiffer), and every other form is one the parser's own values give; and the work they ask
// is bounded (keys times the text each one hashes), which a hostile feed would otherwise turn into a cost on every
// fetch.
func checkLegacyKeys(t *testing.T, it *Item, mode string, body []byte) {
	t.Helper()
	lk := it.LegacyKeys()
	if len(lk) > 2*(2*3-1) { // two keys for each pair of at most two guid forms and three link forms, but one
		t.Fatalf("%d legacy keys (mode %q)", len(lk), mode)
	}
	if it.legacy.counter && len(lk) > 0 {
		t.Fatalf("a counter key has %d legacy keys (mode %q)", len(lk), mode)
	}
	if again := it.makeLegacyKeys(); !slices.Equal(again, lk) || !slices.Equal(it.LegacyKeys(), lk) {
		t.Fatalf("legacy keys differ between two makings (mode %q)", mode)
	}
	src := it.legacy.src
	if src.hasOld && !linksDiffer(body) {
		t.Fatalf("a link form %q read from a document with no padded href (mode %q)", src.old, mode)
	}
	legacy := map[string]bool{}
	work := 0
	for _, k := range lk {
		if k.UID == "" || k.UID == it.UID || k.UID == it.AltUID || legacy[k.UID] {
			t.Fatalf("legacy key %q empty, the uid, the other key or repeated (mode %q)", k.UID, mode)
		}
		if k.Exact && !k.Tomb {
			t.Fatalf("legacy key %q is exact but not a tombstone key (mode %q)", k.UID, mode)
		}
		if !k.own && k.link != src.old && !(src.rss && k.link == strings.TrimSpace(atomURI(it.RawLink))) {
			t.Fatalf("legacy link form %q is neither read from the document nor the parsed RSS link (mode %q)", k.link, mode)
		}
		if !k.own && len(k.link) > maxLegacyLen {
			t.Fatalf("legacy link form of %d bytes (mode %q)", len(k.link), mode)
		}
		legacy[k.UID] = true
		work += len(it.legacy.guid) + len(k.link) + len(it.Title)
	}
	// Per key: a guid and a title of at most maxLegacyLen, and a link form of at most that or the entry's own link.
	if bound := len(lk) * (2*maxLegacyLen + max(maxLegacyLen, len(it.RawLink))); work > bound {
		t.Fatalf("legacy keys hash %d bytes, more than %d (mode %q)", work, bound, mode)
	}
}

// firstInvalidUTF8 returns the first of ss that is not valid UTF-8 and true, or "" and false when all are valid.
func firstInvalidUTF8(ss ...string) (string, bool) {
	for _, s := range ss {
		if !utf8.ValidString(s) {
			return s, true
		}
	}
	return "", false
}

// hostileFeedSeeds are documents written to stress the parser's limits: nesting at and past MaxNesting, more items
// than one fetch keeps, entity and DTD tricks, control bytes before and inside the markup, and tag-like text where
// plain text belongs. Each is small enough for the fuzzer to mutate.
func hostileFeedSeeds() [][]byte {
	rssItems := func(n int) string {
		return `<rss version="2.0"><channel><title>t</title>` + strings.Repeat(`<item><title>i</title></item>`, n) + `</channel></rss>`
	}
	return [][]byte{
		deepDoc("rss", MaxNesting+88),
		deepDoc("atom", MaxNesting+88),
		deepDoc("rss+nul", MaxNesting+88),
		deepDoc("atom+ctl", MaxNesting+88),
		[]byte(string(deepDoc("rss", MaxNesting-8)) + strings.Repeat("</x:a>", MaxNesting-8) + `</item></channel></rss>`),
		[]byte(`<?xml version="1.0"?><rss version="2.0"><channel><title>t</title><item><title>i</title>` +
			strings.Repeat("<b>", MaxNesting+88) + `</item></channel></rss>`),
		[]byte(rssItems(MaxItemsPerFetch + 100)),
		[]byte(`<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">` +
			`<!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;">]><rss version="2.0"><channel><title>&c;</title>` +
			`<item><title>&c;</title><description>&c;</description></item></channel></rss>`),
		[]byte(`<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY x SYSTEM "file:///etc/passwd">]>` +
			`<rss version="2.0"><channel><title>&x;</title><item><title>&x;</title></item></channel></rss>`),
		[]byte(`<?xml version="1.0"?><!DOCTYPE feed [<!ENTITY % p SYSTEM "http://127.0.0.1:1/p.dtd">%p;]>` +
			`<feed xmlns="http://www.w3.org/2005/Atom"><title>t</title><entry><title>e</title><id>1</id></entry></feed>`),
		[]byte("\x00" + rssItems(2)),
		[]byte("<?x ?\uFFFE>" + rssItems(3) + "<?y ?>" + rssItems(1)),
		[]byte("<!-- -\uFFFE->" + rssItems(3) + "<!-- -->" + rssItems(1)),
		[]byte(`<rss version="2.0"><channel xml:base="https://ex.com/` + strings.Repeat("a", 200) + `/"><title>t</title>` +
			strings.Repeat(`<item><link>x</link><enclosure url="y"/><description>&lt;a href=z&gt;</description></item>`, 10) + `</channel></rss>`),
		[]byte(`<feed xmlns="http://www.w3.org/2005/Atom" xml:base="https://ex.com/"><title>t</title><entry xml:base="b/">` +
			`<content type="xhtml"><div xml:base="c/"><a href="d">e</a>&LT;a href&equals;f&GT;</div></content></entry></feed>`),
		[]byte(`<rss version="2.0"><channel><title>t</title><item><link>https://ex.com/` + strings.Repeat("a", 5000) +
			`/</link><description><![CDATA[<a href=x><img srcset="a, b 2x, c">]]></description></item></channel></rss>`),
		[]byte(`<rss version="2.0"><channel><title>t</title><item><title>` + "\x01\x02<i>a</i>\x7f" + `</title></item></channel></rss>`),
		[]byte(`<rss version="2.0"><channel><title><![CDATA[<script>alert(1)</script>]]></title>` +
			`<item><title>&lt;img src=x onerror=alert(1)&gt;</title><author>&lt;b&gt;x&lt;/b&gt;</author>` +
			`<category><![CDATA[<svg onload=alert(1)>]]></category></item></channel></rss>`),
		[]byte(`{"version":"https://jsonfeed.org/version/1.1","title":"<script>x</script>","items":[` +
			`{"id":"1","title":"<img src=x onerror=alert(1)>","authors":[{"name":"<b>x</b>"}],"tags":["<svg onload=1>"]}]}`),
	}
}
