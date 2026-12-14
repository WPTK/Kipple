package fetch

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/stretchr/testify/require"
)

// v181Record is what Kipple 1.8.1 (commit 432e3812, gofeed 1.5) made of an entry of a testdata/legacy-v1.8.1
// document, parsed with the feed address legacyV181FeedURL in the auto mode. records.json was made by a temporary test
// in an export of that commit, which ran its ParseFeed on each document; only the records are kept.
type v181Record struct {
	UID    string `json:"uid"`
	AltUID string `json:"alt_uid"`
	URL    string `json:"url"`
	Title  string `json:"title"`
}

const legacyV181FeedURL = "https://lf.example.net/feed"

// legacyV181NotCarried lists the entries of testdata/legacy-v1.8.1 whose 1.8.1 key is not among their keys on 1.7, by
// document and position, with the reason: the article comes in once more.
var legacyV181NotCarried = map[string]map[int]string{
	"atom-noncharacter.xml":  {0: "under xml:base its padded href and the next entry's href are one address on 1.7, stored differently by 1.8.1"},
	"atom-other-links.xml":   {0: "its padded href and the link in the next entry's atom:source are one address on 1.7, stored differently by 1.8.1"},
	"atom-xmlbase-blank.xml": {1: "a line feed href and the blank href before it both give the base on 1.7; 1.8.1 stored the base for one and no link for the other"},
}

// TestLegacyKeysMatchV181Records checks the legacy keys against what Kipple 1.8.1 itself stored for a small corpus of
// entity and xml:base cases (testdata/legacy-v1.8.1, records.json made by 1.8.1's ParseFeed): every exact key of an
// entry is a key 1.8.1 gave that very entry, and its 1.8.1 key is among its keys on 1.7 unless legacyV181NotCarried
// says why not.
func TestLegacyKeysMatchV181Records(t *testing.T) {
	dir := filepath.Join("testdata", "legacy-v1.8.1")
	raw, err := os.ReadFile(filepath.Join(dir, "records.json"))
	require.NoError(t, err)
	var records map[string][]v181Record
	require.NoError(t, json.Unmarshal(raw, &records))
	files, err := filepath.Glob(filepath.Join(dir, "*.xml"))
	require.NoError(t, err)
	require.Len(t, records, len(files), "records.json has one record per document")
	for _, file := range files {
		name := filepath.Base(file)
		t.Run(name, func(t *testing.T) {
			want, ok := records[name]
			require.True(t, ok, "no 1.8.1 record")
			body, err := os.ReadFile(file)
			require.NoError(t, err)
			f, err := ParseFeed(body, ParseOptions{FeedURL: legacyV181FeedURL})
			require.NoError(t, err)
			require.Len(t, f.Items, len(want))
			for i, it := range f.Items {
				w := want[i]
				require.Equal(t, w.Title, it.Title, "item %d", i)
				old := []string{w.UID, w.AltUID}
				keys := []string{it.UID, it.AltUID}
				for _, k := range it.LegacyKeys() {
					keys = append(keys, k.UID)
					if k.Exact {
						require.Contains(t, old, k.UID, "item %d (%s): an exact key 1.8.1 did not give it", i, w.Title)
					}
				}
				reason, skip := legacyV181NotCarried[name][i]
				if skip {
					require.NotContains(t, keys, w.UID, "item %d is carried: take it out of legacyV181NotCarried (%s)", i, reason)
					continue
				}
				require.True(t, slices.Contains(keys, w.UID), "item %d (%s): 1.8.1 key %s not among %v", i, w.Title, w.UID, keys)
			}
		})
	}
}
