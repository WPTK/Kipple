package store

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// fillFeeds leaves room places free in an empty library: one feed, whose site address takes all the others (FeedPlaces).
// Thousands of feeds do not go in within the 10 s of one write under the race detector.
func (e *env) fillFeeds(room int) {
	e.t.Helper()
	e.exec(`INSERT INTO feeds (folder_id, url, url_key, host, title, site_url, next_fetch_at)
		VALUES (1, 'https://f.example/', 'f.example/', 'f.example', 'F', 'https://f.example/' || hex(zeroblob(?1)), 4102444800)`, (MaxFeeds-room-1)*250)
}

// A library takes 10,000 feeds, fewer when their addresses are very long. What is there already can still be subscribed to.
func TestSubscribeStopsWhenTheLibraryIsFull(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	e.fillFeeds(10)
	for _, u := range []string{"https://long.example/" + strings.Repeat("x", 4_000), "https://last.example/"} { // nine places, and one
		_, err := e.db.Subscribe(e.ctx, SubscribeOpts{URL: u})
		require.NoError(t, err)
	}
	_, err := e.db.Subscribe(e.ctx, SubscribeOpts{URL: "https://none.example/"})
	var refused *InvalidURLError
	require.ErrorAs(t, err, &refused)
	require.Contains(t, refused.Reason, "10,000 feeds")
	_, err = e.db.Subscribe(e.ctx, SubscribeOpts{URL: "https://last.example/", Folder: "News"})
	require.NoError(t, err)
}

// A library takes 1,000 folders. One that has more keeps them, and they can still be renamed and moved.
func TestFoldersStopAtTheMost(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	e.exec(`INSERT INTO folders (name, position)
		WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 998) SELECT 'f' || i, i FROM k`)
	last, err := e.db.CreateFolder(e.ctx, "last", 0, -1)
	require.NoError(t, err)
	_, err = e.db.CreateFolder(e.ctx, "none", 0, -1)
	require.ErrorContains(t, err, "1,000 folders")
	require.True(t, FolderRefused(err))
	res, err := e.db.Subscribe(e.ctx, SubscribeOpts{URL: "https://a.example/", Folder: "none"})
	require.NoError(t, err, "the feed is taken, only its new folder is not")
	require.Error(t, res.FolderRefused)
	e.exec("INSERT INTO folders (name, position) VALUES ('over', 9999)")
	require.NoError(t, e.move(last.ID, e.resolve("over")))
}
