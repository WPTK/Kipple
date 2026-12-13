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
	item   int    // position in items
	fields []string
	reason string
}{
	{"atom-hrefs", 1, []string{"uid", "alt_uid", "raw_link", "url", "link_hash", "content_hash"},
		"Atom href with spaces after the URL and no id: 1.5 kept the spaces (.../2%20%20, a broken link); 1.6 and later " +
			"trim them before Kipple reads the attribute. The link now works; the entry has a new uid and comes in once more."},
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
}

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
