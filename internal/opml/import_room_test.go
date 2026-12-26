package opml

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/store"
)

// feedsFile is an OPML file with the feeds numbered from first, n of them. pad lengthens their addresses.
func feedsFile(first, n int, pad string) string {
	var b strings.Builder
	b.WriteString("<opml><body>")
	for i := range n {
		fmt.Fprintf(&b, `<outline xmlUrl="https://f%d.example/%s" htmlUrl="https://f%d.example/"/>`, first+i, pad, first+i)
	}
	b.WriteString("</body></opml>")
	return b.String()
}

// fill leaves room places free in an empty library: one feed, whose site address takes all the others (store.FeedPlaces).
// Thousands of feeds do not go in within the 10 s of one write under the race detector.
func fill(t *testing.T, db *store.DB, room int) {
	t.Helper()
	require.NoError(t, db.WithWrite(context.Background(), func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `INSERT INTO feeds (folder_id, url, url_key, host, title, site_url, next_fetch_at)
			VALUES (1, 'https://old.example/', 'old.example/', 'old.example', 'Old', 'https://old.example/' || hex(zeroblob(?1)), 4102444800)`,
			(store.MaxFeeds-room-1)*250)
		return err
	}))
}

func number(t *testing.T, db *store.DB, query string) (n int) {
	t.Helper()
	require.NoError(t, db.Reader().QueryRow(query).Scan(&n))
	return n
}

// A library grows to 10,000 feeds, however many files they come in. The report names every feed that found no room, and the
// feeds that are there already stay as they are.
func TestImportStopsWhenTheLibraryIsFull(t *testing.T) {
	db := openDB(t)
	fill(t, db, 10)
	r := importString(t, db, feedsFile(0, 9, ""), ImportOptions{})
	require.Equal(t, 9, r.FeedsAdded)
	require.Empty(t, r.Skipped)
	r = importString(t, db, feedsFile(5, 10, ""), ImportOptions{}) // four are there, one more fits
	require.Equal(t, 1, r.FeedsAdded)
	require.Len(t, r.FeedsExisting, 4)
	require.Len(t, r.Skipped, 5)
	require.Contains(t, r.Skipped[0].Reason, "10,000 feeds")
	require.Equal(t, 11, number(t, db, "SELECT count(*) FROM feeds"))
}

// A library over the limit keeps its feeds, and what is there is still recognized.
func TestImportIntoALibraryOverTheLimit(t *testing.T) {
	db := openDB(t)
	fill(t, db, -300)
	file := strings.Replace(feedsFile(0, 2, ""), "<body>", `<body><outline xmlUrl="https://old.example/"/>`, 1)
	r := importString(t, db, file, ImportOptions{})
	require.Zero(t, r.FeedsAdded)
	require.Len(t, r.FeedsExisting, 1)
	require.Len(t, r.Skipped, 2)
	require.Equal(t, 1, number(t, db, "SELECT count(*) FROM feeds"))
}

// The lists of feeds hold every address, so one with a very long address takes the room of several.
func TestLongAddressesTakeMoreRoom(t *testing.T) {
	db := openDB(t)
	fill(t, db, 20)
	r := importString(t, db, feedsFile(0, 3, strings.Repeat("x", 4_000)), ImportOptions{}) // nine places each
	require.Equal(t, 2, r.FeedsAdded)
	require.Len(t, r.Skipped, 1)
}

// A library grows to 1,000 folders. The feeds of a folder that finds no room go to the nearest folder above, as for any
// folder that cannot be made.
func TestImportStopsAtTheMostFolders(t *testing.T) {
	db := openDB(t)
	require.NoError(t, db.WithWrite(context.Background(), func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `INSERT INTO folders (name, position)
			WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 997) SELECT 'old' || i, i FROM k`)
		return err
	}))
	r := importString(t, db, `<opml><body><outline text="a"><outline xmlUrl="https://a.example/"/></outline>`+
		`<outline text="b"><outline text="c"><outline xmlUrl="https://c.example/"/></outline></outline></body></opml>`, ImportOptions{})
	require.Equal(t, 2, r.FoldersCreated)
	require.Len(t, r.FoldersRefused, 1)
	require.Contains(t, r.FoldersRefused[0].Reason, "1,000 folders")
	require.Equal(t, 1_000, number(t, db, "SELECT count(*) FROM folders"))
	require.Equal(t, "b", folderOf(t, db, "https://c.example/"))
}
