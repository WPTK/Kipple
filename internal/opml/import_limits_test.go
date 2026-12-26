package opml

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// The import report lists at most maxReportedFolders refused folders and counts the rest.
func TestImportReportCountsRefusedFoldersBeyondTheList(t *testing.T) {
	db := openDB(t)
	var b strings.Builder
	b.WriteString(`<opml><body><outline text="a"><outline xmlUrl="https://a.test/f"/>`)
	for i := range maxReportedFolders + 50 {
		b.WriteString(`<outline text="x` + strconv.Itoa(i) + `&#127;"/>`)
	}
	b.WriteString(`</outline></body></opml>`)
	r := importString(t, db, b.String(), ImportOptions{})
	require.Len(t, r.FoldersRefused, maxReportedFolders)
	require.Equal(t, 50, r.FoldersRefusedMore)
}

// The import report lists a thousand attributes it could not use, each line cut like an address, and counts the rest.
func TestImportReportCountsInvalidAttributesBeyondTheList(t *testing.T) {
	db := openDB(t)
	var b strings.Builder
	b.WriteString(`<opml xmlns:kipple="https://kipple.invalid/opml/1"><body><outline xmlUrl="https://a.test/` + strings.Repeat("f", 1000) + `"`)
	for i := range 1500 {
		fmt.Fprintf(&b, ` kipple:x%d="1"`, i)
	}
	b.WriteString(`/></body></opml>`)
	r := importString(t, db, b.String(), ImportOptions{})
	require.Equal(t, 1, r.FeedsAdded)
	require.Len(t, r.InvalidAttrs, 1001)
	require.Equal(t, "and 500 more", r.InvalidAttrs[1000])
	require.Less(t, len(r.InvalidAttrs[0]), 300)
}

// Import keeps what it knows of a chain once per level, not once per folder: thousands of folders under
// a refused name cost no more than their own names, however long the name is.
func TestImportFoldersUnderRefusedChainCostOncePerLevel(t *testing.T) {
	db := openDB(t)
	name := strings.Repeat("a", 64<<10) // over store.MaxFolderNameRunes: the writer refuses it before any query
	doc := &Doc{Feeds: []Feed{{URL: "https://a.test/f", Folder: []string{name, "1"}}}}
	for i := range 1500 {
		doc.Folders = append(doc.Folders, []string{name, strconv.Itoa(i)})
	}
	var r Result
	n := allocated(func() {
		var err error
		r, err = Import(context.Background(), db, doc, ImportOptions{})
		require.NoError(t, err)
	})
	require.Equal(t, 1, r.FeedsAdded)
	require.Len(t, r.FoldersRefused, 1, "the refused name is reported once, at its top")
	require.Equal(t, "Uncategorized", folderOf(t, db, "https://a.test/f"))
	require.Less(t, n, uint64(16<<20), "bytes allocated for 1500 folders under a 64 KiB name")
}
