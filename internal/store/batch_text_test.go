package store

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/fetch"
)

// longSpecs are n articles, the first the oldest, of size bytes of text each.
func longSpecs(n, size int) []spec {
	out := numbered(n)
	for i := range out {
		out[i].body = "<p>" + strings.Repeat("word ", size/5) + "</p>"
	}
	return out
}

// However few articles a document has, a chunk of its commit ends with the one at which the texts reach batchText. A
// short article that takes the place of a long one counts for the long one, whose text leaves the search index.
func TestCommitChunksEndAtBatchText(t *testing.T) {
	shrink(t, &batchText, 1<<10)
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	chunks := 0
	commitChunkTestHook = func() { chunks++ }
	t.Cleanup(func() { commitChunkTestHook = nil })
	fetched := func(specs []spec) (CommitInfo, int) {
		chunks = 0
		info := e.fetchBody(id, rss(specs...))
		return info, chunks
	}

	long := longSpecs(6, 400)
	info, n := fetched(long)
	require.Equal(t, 6, info.New)
	require.Equal(t, 2, n, "three articles of 400 bytes are past 1 KiB")
	_, n = fetched(long)
	require.Equal(t, 1, n, "nothing changed")
	info, n = fetched(numbered(6))
	require.Equal(t, 6, info.Updated)
	require.Equal(t, 2, n)
	require.Equal(t, 6, e.count("SELECT count(*) FROM item_content WHERE octet_length(content_text) < 20"))
	require.Equal(t, 1, e.count("SELECT count(*) FROM fetch_log WHERE new_items = 6"), "one log row for a commit in chunks")
	e.exec("INSERT INTO items_fts(items_fts) VALUES('integrity-check')")
}

// A trim, and each step of a feed's deletion, ends with the article at which the texts reach batchText, however few
// articles that are.
func TestTrimAndDeleteEndABatchAtBatchText(t *testing.T) {
	shrink(t, &batchText, 1<<10)
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id)
	recent := numbered(50)
	for i := range recent {
		recent[i].guid, recent[i].age = "recent-"+recent[i].guid, -time.Hour
	}
	e.fetchBody(id, rss(append(longSpecs(12, 400), recent...)...))
	var left []int
	note := func() { left = append(left, e.count("SELECT count(*) FROM items WHERE feed_id = ?", id)) }
	afterTrimBatch, afterPurgeBatch = note, note
	t.Cleanup(func() { afterTrimBatch, afterPurgeBatch = nil, nil })

	e.exec("UPDATE feeds SET retention = 50 WHERE id = ?", id)
	n, err := e.db.TrimOnly(e.ctx, id, fetch.TriggerRetention)
	require.NoError(t, err)
	require.EqualValues(t, 12, n)
	require.Subset(t, left, []int{59, 56, 53, 50})
	require.Equal(t, 12, e.count("SELECT count(*) FROM trimmed_items"))
	require.Equal(t, 1, e.count("SELECT count(*) FROM fetch_log WHERE outcome = 'trim_only' AND trimmed_items = 12"))

	id, left = e.addFeed("http://b.example/feed"), nil
	e.fetchBody(id, rss(longSpecs(7, 400)...))
	require.NoError(t, e.db.DeleteFeed(e.ctx, id, true))
	require.Subset(t, left, []int{4, 1, 0})
	require.Equal(t, 50, e.count("SELECT count(*) FROM items"))

	// Markup counts a 16th, without a word in it too, and so does a list of files: 20 articles with 4 KiB are more than one batch.
	for i, set := range []string{"content_html = replace(hex(zeroblob(2 << 10)), '00', 'xx')", `enclosures_json = '["' || hex(zeroblob(2 << 10)) || '"]'`} {
		id, left = e.addFeed(fmt.Sprintf("http://c%d.example/feed", i)), nil
		e.fetchBody(id, rss(numbered(20)...))
		e.exec("UPDATE item_content SET content_text = '', "+set+" WHERE item_id IN (SELECT id FROM items WHERE feed_id = ?)", id)
		require.NoError(t, e.db.DeleteFeed(e.ctx, id, true))
		require.Subset(t, left, []int{4, 0})
	}
	e.exec("INSERT INTO items_fts(items_fts) VALUES('integrity-check')")
}

// Titles and authors are in the search index too, so articles that have little else end a chunk and a batch as well.
func TestTitlesCountTowardBatchText(t *testing.T) {
	shrink(t, &batchText, 64<<10)
	e := newEnv(t)
	specs := numbered(90)
	for i := range specs {
		specs[i].title = strings.Repeat("t", fetch.MaxWords)
	}
	doc := strings.Replace(string(rss(specs...)), "<rss ", `<rss xmlns:dc="http://purl.org/dc/elements/1.1/" `, 1)
	doc = strings.ReplaceAll(doc, "<guid>", "<dc:creator>"+strings.Repeat("a", fetch.MaxWords)+"</dc:creator><guid>")
	chunks := 0
	var left []int
	id := e.addFeed("http://a.example/feed")
	note := func() { left = append(left, e.count("SELECT count(*) FROM items WHERE feed_id = ?", id)) }
	commitChunkTestHook, afterTrimBatch, afterPurgeBatch = func() { chunks++ }, note, note
	t.Cleanup(func() { commitChunkTestHook, afterTrimBatch, afterPurgeBatch = nil, nil, nil })

	e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id)
	e.fetchBody(id, []byte(doc))
	require.Equal(t, 90, e.count("SELECT count(*) FROM items WHERE octet_length(title) + octet_length(author) = 4096"))
	require.Equal(t, 6, chunks, "16 titles and authors of 2 KiB each are 64 KiB")

	e.exec("UPDATE feeds SET retention = 50 WHERE id = ?", id)
	n, err := e.db.TrimOnly(e.ctx, id, fetch.TriggerRetention)
	require.NoError(t, err)
	require.EqualValues(t, 40, n)
	require.Greater(t, left[0], 50, "more than one batch")

	e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id)
	id, left = e.addFeed("http://b.example/feed"), nil
	e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id)
	e.fetchBody(id, []byte(doc))
	require.NoError(t, e.db.DeleteFeed(e.ctx, id, true))
	require.Greater(t, left[0], 0, "more than one batch")
	require.Zero(t, e.count("SELECT count(*) FROM items WHERE feed_id = ?", id))
	e.exec("INSERT INTO items_fts(items_fts) VALUES('integrity-check')")
}

// A re-key of the feed after a new duplicate detection setting goes in chunks too: in every chunk an article keeps its row,
// and only an entry that has none is inserted, as read.
func TestRekeyInChunks(t *testing.T) {
	shrink(t, &batchText, 1<<10)
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.fetchBody(id, rss(numbered(6)...))
	e.exec("UPDATE items SET starred = 1 WHERE title IN ('title g0', 'title g5')")
	ids := func() []int64 {
		out, err := queryIDs(e.ctx, e.db.Reader(), "SELECT id FROM items WHERE title != 'title g6' ORDER BY title")
		require.NoError(t, err)
		return out
	}
	before := ids()
	chunks := 0
	commitChunkTestHook = func() { chunks++ }
	t.Cleanup(func() { commitChunkTestHook = nil })

	doc := strings.ReplaceAll(string(rss(longSpecs(7, 400)...)), "<guid>", "<guid>new-") // the same addresses
	e.exec("UPDATE feeds SET rekey_pending = 1 WHERE id = ?", id)
	info := e.fetchBody(id, []byte(doc))
	require.Greater(t, chunks, 1)
	require.Equal(t, 1, info.New, "only the entry that no row has the address of")
	require.Equal(t, before, ids())
	require.Equal(t, 2, e.count("SELECT count(*) FROM items WHERE starred = 1"))
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE title = 'title g6' AND read = 1"))
	require.Zero(t, e.count("SELECT rekey_pending FROM feeds WHERE id = ?", id))
	require.Equal(t, 1, e.count("SELECT count(*) FROM fetch_log WHERE keep = 1 AND note LIKE '%rekeyed: 6%'"))

	info = e.fetchBody(id, []byte(strings.ReplaceAll(doc, "word word", "word sword"))) // the texts come with the next change
	require.Equal(t, 0, info.New)
	require.Equal(t, 7, info.Updated)
	e.exec("INSERT INTO items_fts(items_fts) VALUES('integrity-check')")
}
