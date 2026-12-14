package fetch

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// acceptedSinceV15 is every field of the identity goldens that differs from the record made on gofeed 1.5.0, the
// parser version before the upgrade to 1.7.0, with the reason it was accepted. Each one is a change the parser makes
// before Kipple sees the value and that Kipple cannot undo by a rule of its own. TestIdentityGoldenAcceptedChanges
// fails if a golden differs from that record in any other field, or no longer differs in one listed here, so
// regenerating the goldens cannot quietly widen the list.
var acceptedSinceV15 = []struct {
	golden string // golden file name, without .json
	item   int    // position in items; feedFields for a field of the feed itself
	fields []string
	reason string
}{
	{"atom-hrefs", 1, []string{"uid", "alt_uid", "raw_link", "url", "link_hash", "content_hash"},
		"Atom href with spaces after the URL and no id: 1.5 kept the spaces (.../2%20%20, a broken link); 1.6 and later " +
			"trim them before Kipple reads the attribute. The link now works and the entry has a new uid; the stored " +
			"article is found under its 1.5 key and keeps its state; it does not come in again. A trimmed one comes in " +
			"once more: its tombstone has no title to tell it from a page whose address ends in %20."},
	{"atom-ids", 5, []string{"alt_uid", "raw_link", "url", "link_hash", "content_hash"},
		"Atom href with spaces after the URL, entry with an id: the same trim. The uid is kept; one silent update gives " +
			"the stored article a working link."},
	{"atom-xhtml", 0, []string{"content_html", "content_hash"},
		"Atom type=\"xhtml\" content is now read as XML: <br></br> is one line break, not two. Text unchanged; one silent update."},
	{"atom-xhtml", 1, []string{"content_html", "image_url", "content_hash"},
		"Atom type=\"xhtml\" content with prefixed XHTML elements (h:p, h:img) now keeps them as plain p and img, which " +
			"the sanitiser used to drop; the image becomes the lead picture. Text unchanged; one silent update."},
	{"atom-xhtml-escaped", 0, []string{"content_html", "content_text", "word_count", "content_hash", "text_hash"},
		"Atom type=\"xhtml\" content with escaped markup and a CDATA section: 1.5 turned &lt;code&gt; and the CDATA " +
			"text into live tags; they are now shown as the text they are. The text changes, so a Google Reader " +
			"compatible app may list the article as changed once."},

	// An RSS <link href="..."> was put through Go's URL parser by 1.5 (shared/xmlbase.go resolveAttrs, on every start
	// tag); 1.7 only trims it of XML whitespace.
	{"rss-link-href", 0, []string{"uid", "alt_uid", "raw_link", "url", "link_hash", "content_hash"},
		"RSS link href with spaces after the URL, no guid: 1.5 kept the spaces (.../1%20%20, a broken link); 1.7 trims " +
			"them. The link now works and the entry has a new uid; the stored article is found under its 1.5 key and " +
			"keeps its state; it does not come in again. A trimmed one comes in once more, as for Atom."},
	{"rss-link-href", 1, []string{"uid", "alt_uid", "raw_link"},
		"RSS link href with a space in the path, no guid: 1.5 keyed it by the escaped form (a%20b), 1.7 by the form as " +
			"written. The stored URL is the same and the entry has a new uid; the stored article is found under its 1.5 " +
			"key and keeps its state; it does not come in again."},
	{"rss-link-href", 2, []string{"uid", "alt_uid", "raw_link"},
		"RSS link href with an uppercase scheme, no guid: 1.5 keyed it with the scheme in lower case, 1.7 as written. " +
			"The stored URL is the same and the entry has a new uid; the stored article is found under its 1.5 key and " +
			"keeps its state; it does not come in again."},

	// xml:base now applies to RSS media URLs: shared/xmlbase.go lists url among the attributes it resolves.
	{"rss-enclosure-base", 0, []string{"uid", "guid", "enclosures"},
		"RSS item with only an enclosure, under xml:base: 1.5 left the enclosure URL relative and Kipple resolved it " +
			"against the feed address; 1.7 resolves it against the xml:base. The enclosure URL is the guid of such an " +
			"item, so it has a new uid and comes in once more. Podcast feeds that set xml:base are the ones affected."},
	{"rss-enclosure-base", 1, []string{"enclosures"},
		"RSS item with a guid and a relative enclosure, under xml:base: the same resolution. The uid and both hashes " +
			"are kept; a new article gets the enclosure URL under the xml:base, a stored one keeps the one it has."},

	// An Atom id that has a scheme is now kept as written under xml:base (shared/xmlbase.go ResolveIRIIfBase).
	{"atom-id-dots", 0, []string{"uid", "alt_uid", "guid"},
		"Atom id that is an absolute URL with dot segments (a/../b), under xml:base: 1.5 resolved it against the base, " +
			"which drops the dot segments, and kept it as written without a base; 1.7 keeps it as written in both. " +
			"The entry has a new uid; the stored article is found under its 1.5 key (the resolved form does not depend " +
			"on the base) and keeps its state; it does not come in again."},

	// Atom URI attributes are now trimmed of all XML whitespace before they are resolved (shared/xmlbase.go).
	{"atom-href-control", 0, []string{"uid", "alt_uid", "raw_link", "url", "link_hash", "content_hash"},
		"Atom relative href after a line feed, under xml:base, entry with no id: 1.5 could not read the address with " +
			"the line feed in it and left it unresolved, so the stored link ignored the xml:base (a broken link); 1.7 " +
			"trims it and resolves it. The link now works; the entry has a new uid and comes in once more."},
	{"atom-href-control", 1, []string{"uid", "alt_uid", "raw_link", "url", "link_hash", "content_hash"},
		"Atom relative href after a tab, under xml:base, entry with no id: the same as the line feed."},
	{"atom-href-control", 2, []string{"uid", "alt_uid", "raw_link", "url", "link_hash", "content_hash"},
		"Atom relative href after a carriage return, under xml:base, entry with no id: the same as the line feed."},

	// Comments and processing instructions are now dropped from element text (shared/parseutils.go StripXMLComments,
	// called from ParseText and the Atom text parser).
	{"rss-comments", feedFields, []string{"notes"},
		"Two RSS guids that differ only inside a comment (a<!--1-->b, a<!--2-->b) are now the same guid, ab, so the " +
			"feed notes a repeated guid."},
	{"rss-comments", 0, []string{"uid", "alt_uid", "guid"},
		"RSS guid with a comment in it: 1.5 kept the comment as text, 1.7 drops it. The entry has a new uid and comes " +
			"in once more. Its guid is now repeated in the document, so it is keyed on its guid and its link and stays " +
			"apart from the other entry."},
	{"rss-comments", 1, []string{"uid", "alt_uid", "guid"},
		"The second RSS guid with a comment: the same, and keyed on its guid and its link."},
	{"rss-comments", 2, []string{"uid", "alt_uid", "guid"},
		"RSS guid with a processing instruction in it: the instruction is dropped as a comment is. New uid; comes in once more."},
	{"rss-comments", 3, []string{"uid", "alt_uid", "raw_link", "url", "link_hash", "content_hash"},
		"RSS link with a comment in it, item with no guid: 1.5 kept the comment in the link (a broken link), 1.7 drops " +
			"it. The link now works; the entry has a new uid and comes in once more."},
	{"rss-comments", 4, []string{"author", "content_hash"},
		"RSS author with a comment in the name: 1.5 showed the comment's markup as part of the name, 1.7 drops it. " +
			"The uid and text are kept; one silent update."},
	{"atom-comments", 0, []string{"uid", "alt_uid", "guid"},
		"Atom id with a comment in it: the comment is dropped. New uid; comes in once more."},
	{"atom-comments", 1, []string{"uid", "alt_uid", "guid"},
		"Atom id with a processing instruction in it: the instruction is dropped. New uid; comes in once more."},
	{"atom-comments", 2, []string{"author", "content_hash"},
		"Atom author name with a comment in it: the comment is dropped from the name. The uid and text are kept; one " +
			"silent update."},

	// Atom XHTML content is now walked as XML, so an xml:base inside it applies (atom/parser.go).
	{"atom-xhtml-base", 0, []string{"content_html", "image_url", "content_hash"},
		"Atom type=\"xhtml\" content whose wrapper div sets its own xml:base: 1.5 resolved the links and pictures " +
			"inside against the entry's base only, 1.7 against the div's base too (dir/x.html becomes dir/sub/x.html). " +
			"The uid and text are kept; one silent update, and the lead picture moves with the base."},
}

// feedFields is the item value of an acceptedSinceV15 entry that lists fields of the feed, not of one of its items.
const feedFields = -1

func TestIdentityGoldenAcceptedChanges(t *testing.T) {
	dir := filepath.Join("testdata", "golden", "identity")
	recDir := filepath.Join("testdata", "golden", "identity-v1.5")

	// Every golden that is not listed is byte for byte what it was on 1.5.0.
	listed := map[string]bool{}
	for _, a := range acceptedSinceV15 {
		listed[a.golden] = true
	}
	sums := readSums(t, filepath.Join(recDir, "SHA256SUMS"))
	// Every golden has a 1.5.0 record: one added later without it would never be compared with 1.5.0.
	goldens, err := filepath.Glob(filepath.Join(dir, "*.json"))
	require.NoError(t, err)
	var names []string
	for _, g := range goldens {
		names = append(names, filepath.Base(g))
	}
	require.ElementsMatch(t, slices.Sorted(maps.Keys(sums)), names, "the goldens are exactly the files SHA256SUMS names")
	for name, sum := range sums {
		golden := strings.TrimSuffix(name, ".json")
		if listed[golden] {
			require.Equal(t, sum, fileSum(t, filepath.Join(recDir, name)), "the 1.5.0 record of %s is the one hashed", name)
			continue
		}
		require.Equal(t, sum, fileSum(t, filepath.Join(dir, name)), "%s differs from its 1.5.0 record and is not in acceptedSinceV15", name)
	}

	// A listed golden differs from its 1.5.0 record in exactly the listed fields.
	want := map[string][]string{}
	for _, a := range acceptedSinceV15 {
		for _, f := range a.fields {
			if a.item == feedFields {
				want[a.golden] = append(want[a.golden], f)
				continue
			}
			want[a.golden] = append(want[a.golden], fmt.Sprintf("items[%d].%s", a.item, f))
		}
	}
	for golden, fields := range want {
		old := readGolden(t, filepath.Join(recDir, golden+".json"))
		cur := readGolden(t, filepath.Join(dir, golden+".json"))
		slices.Sort(fields)
		require.Equal(t, fields, goldenDiff(old, cur), golden)
	}
}

// notCarried lists the accepted uid changes whose 1.5 key Kipple cannot rebuild from what 1.7 gives it (LegacyKeys):
// the article comes in once more as new. TestLegacyKeysCoverAcceptedUIDChanges fails for any other uid change whose
// 1.5 key is not among the entry's keys, and for an entry listed here whose key is found after all.
var notCarried = []struct {
	golden string
	item   int
	reason string
}{
	{"atom-href-control", 0, "1.5 left the href with its line feed unresolved; the xml:base it ignored is not kept by 1.7"},
	{"atom-href-control", 1, "the same with a tab"},
	{"atom-href-control", 2, "the same with a carriage return"},
	{"rss-enclosure-base", 0, "the enclosure URL was resolved against the feed address; 1.7 does not keep the relative URL"},
	{"rss-comments", 0, "1.7 drops the comment inside the guid; its text is not kept"},
	{"rss-comments", 1, "the same"},
	{"rss-comments", 2, "1.7 drops the processing instruction inside the guid; its text is not kept"},
	{"rss-comments", 3, "1.7 drops the comment inside the link; its text is not kept"},
	{"atom-comments", 0, "1.7 drops the comment inside the id; its text is not kept"},
	{"atom-comments", 1, "1.7 drops the processing instruction inside the id; its text is not kept"},
}

// TestLegacyKeysCoverAcceptedUIDChanges: for every accepted change of an entry's uid, the key 1.5 stored the entry
// under is one of its keys on 1.7 (UID, AltUID or a legacy key), so the commit finds the stored article; or the entry
// is in notCarried.
func TestLegacyKeysCoverAcceptedUIDChanges(t *testing.T) {
	type at struct {
		golden string
		item   int
	}
	skip := map[at]bool{}
	for _, n := range notCarried {
		skip[at{n.golden, n.item}] = true
	}
	checked := map[at]bool{}
	for _, a := range acceptedSinceV15 {
		if a.item == feedFields || !slices.ContainsFunc(a.fields, func(f string) bool { return f == "uid" || f == "alt_uid" }) {
			continue
		}
		idx := slices.IndexFunc(identityCases, func(c struct{ name, file, feedURL, httpCharset, mode string }) bool {
			return c.name == a.golden
		})
		require.GreaterOrEqual(t, idx, 0, "%s is not an identity case", a.golden)
		tc := identityCases[idx]
		body, err := os.ReadFile(filepath.Join("testdata", filepath.FromSlash(tc.file)))
		require.NoError(t, err)
		f, err := parseForIdentity(body, tc.feedURL, tc.httpCharset, tc.mode)
		require.NoError(t, err)
		require.Greater(t, len(f.Items), a.item, a.golden)
		it := f.Items[a.item]
		keys := []string{it.UID, it.AltUID}
		for _, k := range it.LegacyKeys() {
			keys = append(keys, k.UID)
		}
		old := readGolden(t, filepath.Join("testdata", "golden", "identity-v1.5", a.golden+".json"))
		oldItem := old["items"].([]any)[a.item].(map[string]any)
		for _, field := range []string{"uid", "alt_uid"} {
			v, _ := oldItem[field].(string)
			if v == "" || !slices.Contains(a.fields, field) {
				continue
			}
			found := slices.Contains(keys, v)
			if skip[at{a.golden, a.item}] {
				require.False(t, found, "%s#%d %s is found on 1.7: take it out of notCarried", a.golden, a.item, field)
				continue
			}
			require.True(t, found, "%s#%d: the 1.5 %s %s is not among the entry's keys", a.golden, a.item, field, v)
		}
		checked[at{a.golden, a.item}] = true
	}
	for k := range skip {
		require.True(t, checked[k], "notCarried lists %s#%d, which has no accepted uid change", k.golden, k.item)
	}
}

// TestV15RecordsMatchV181: the 1.5 records (testdata/golden/identity-v1.5) were made by Kipple's own code on gofeed
// 1.5, not by the release people ran. For every golden with an accepted uid change, the record Kipple 1.8.1 (commit
// 432e3812, gofeed 1.5) made of the same fixture with the same feed address (testdata/golden/identity-v1.8.1) agrees
// with it, item by item, in every field the stored article's key, address and hashes are made from. The legacy keys
// rebuild what these records hold.
func TestV15RecordsMatchV181(t *testing.T) {
	dir := filepath.Join("testdata", "golden", "identity-v1.8.1")
	var want []string
	for _, a := range acceptedSinceV15 {
		if a.item != feedFields && slices.ContainsFunc(a.fields, func(f string) bool { return f == "uid" || f == "alt_uid" }) &&
			!slices.Contains(want, a.golden+".json") {
			want = append(want, a.golden+".json")
		}
	}
	sums := readSums(t, filepath.Join(dir, "SHA256SUMS"))
	require.ElementsMatch(t, want, slices.Collect(maps.Keys(sums)), "SHA256SUMS names one record per golden with a uid change")
	files, err := filepath.Glob(filepath.Join(dir, "*.json"))
	require.NoError(t, err)
	require.Len(t, files, len(want), "the records are exactly the files SHA256SUMS names")
	for name, sum := range sums {
		require.Equal(t, sum, fileSum(t, filepath.Join(dir, name)), name)
		v181 := readGolden(t, filepath.Join(dir, name))["items"].([]any)
		v15 := readGolden(t, filepath.Join("testdata", "golden", "identity-v1.5", name))["items"].([]any)
		require.Len(t, v181, len(v15), name)
		for i := range v15 {
			a, b := v15[i].(map[string]any), v181[i].(map[string]any)
			for _, f := range []string{"uid", "guid", "raw_link", "url", "title", "text_hash", "content_hash"} {
				// 1.8.1 leaves an empty guid or raw_link out of its JSON; the 1.5 record writes it empty.
				av, _ := a[f].(string)
				bv, _ := b[f].(string)
				require.Equal(t, av, bv, "%s items[%d].%s", name, i, f)
			}
		}
	}
}

func readSums(t *testing.T, path string) map[string]string {
	t.Helper()
	raw, err := os.ReadFile(path)
	require.NoError(t, err)
	out := map[string]string{}
	sc := bufio.NewScanner(bytes.NewReader(raw))
	for sc.Scan() {
		sum, name, ok := strings.Cut(sc.Text(), "  ")
		require.True(t, ok, sc.Text())
		out[name] = sum
	}
	require.NotEmpty(t, out)
	return out
}

// fileSum is the SHA-256 of a file with CRLF read as LF, so a checkout that converts line endings still matches.
func fileSum(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	require.NoError(t, err)
	sum := sha256.Sum256(bytes.ReplaceAll(raw, []byte("\r\n"), []byte("\n")))
	return hex.EncodeToString(sum[:])
}

func readGolden(t *testing.T, path string) map[string]any {
	t.Helper()
	raw, err := os.ReadFile(path)
	require.NoError(t, err)
	var v map[string]any
	require.NoError(t, json.Unmarshal(raw, &v))
	return v
}

// goldenDiff lists, sorted, the feed fields and item fields (items[i].name) that differ between two identity records.
func goldenDiff(a, b map[string]any) []string {
	var out []string
	for _, k := range unionKeys(a, b) {
		if k != "items" && !reflect.DeepEqual(a[k], b[k]) {
			out = append(out, k)
		}
	}
	ai, _ := a["items"].([]any)
	bi, _ := b["items"].([]any)
	if len(ai) != len(bi) {
		out = append(out, "items")
	}
	for i := range min(len(ai), len(bi)) {
		x, _ := ai[i].(map[string]any)
		y, _ := bi[i].(map[string]any)
		for _, k := range unionKeys(x, y) {
			if !reflect.DeepEqual(x[k], y[k]) {
				out = append(out, fmt.Sprintf("items[%d].%s", i, k))
			}
		}
	}
	slices.Sort(out)
	return out
}

func unionKeys(a, b map[string]any) []string {
	var keys []string
	for k := range a {
		keys = append(keys, k)
	}
	for k := range b {
		if _, ok := a[k]; !ok {
			keys = append(keys, k)
		}
	}
	return keys
}
