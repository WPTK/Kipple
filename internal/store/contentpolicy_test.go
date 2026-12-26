package store

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"math"
	"strconv"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"modernc.org/sqlite"

	"github.com/WPTK/kipple/internal/sanitize"
)

const hostileHTML = `<p onclick="x()">hi</p><script>alert(1)</script>`

const cleanedHTML = `<p>hi</p>` // hostileHTML once cleaned

// putHTML stores one article for every id, all with the same HTML.
func putHTML(t *testing.T, db *DB, html string, ids ...int64) {
	t.Helper()
	feed := seedFeed(t, db)
	require.NoError(t, db.WithWrite(context.Background(), func(ctx context.Context, tx *sql.Tx) error {
		for i, id := range ids {
			if _, err := tx.ExecContext(ctx, `INSERT INTO items (id, feed_id, published_at, sort_at, uid, content_hash, text_hash) VALUES (?, ?, 1, 1, 'u' || ?, 'c', 't')`, id, feed, i); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, `INSERT INTO item_content (item_id, content_html, content_text) VALUES (?, ?, 'old')`, id, html); err != nil {
				return err
			}
		}
		return nil
	}))
}

// putStub stores a trimmed article that can be put back, in the feed putHTML made, with a word count that is not its own.
func putStub(t *testing.T, db *DB, id int64, html string) {
	t.Helper()
	require.NoError(t, db.WithWrite(context.Background(), func(ctx context.Context, tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `INSERT INTO trimmed_items (id, feed_id, uid, read, trimmed_at, last_seen_at) SELECT ?1, id, 's' || ?1, 0, ?2, ?2 FROM feeds LIMIT 1`, id, time.Now().Unix()); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `INSERT INTO trimmed_content (id, published_at, sort_at, word_count, content_hash, text_hash, url, title, author, content_html, content_text)
			VALUES (?1, 1, 1, 99, 'c', 't', 'https://a/' || ?1, 't', 'a', ?2, 'old')`, id, html)
		return err
	}))
}

// seedStoredHTML stores article 7 with the same HTML from the feed and from its page.
func seedStoredHTML(t *testing.T, db *DB, html string) {
	t.Helper()
	putHTML(t, db, html, 7)
	require.NoError(t, db.WithWrite(context.Background(), func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `INSERT INTO item_fulltext (item_id, content_html, content_text, extracted_at) VALUES (7, ?, 'old', 1)`, html)
		return err
	}))
}

func TestStoredHTMLIsCleanedAgainUnderANewPolicyVersion(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, _ := openTest(t)
	seedStoredHTML(t, db, hostileHTML)

	n, err := db.EnsureContentPolicy(ctx)
	require.NoError(t, err)
	require.Equal(t, 2, n, "the article and its extracted text")
	require.Equal(t, `<p>hi</p>`, scalar[string](t, db.Reader(), "SELECT content_html FROM item_content WHERE item_id = 7"))
	require.Equal(t, `<p>hi</p>`, scalar[string](t, db.Reader(), "SELECT content_html FROM item_fulltext WHERE item_id = 7"))
	require.Equal(t, "hi", scalar[string](t, db.Reader(), "SELECT content_text FROM item_content WHERE item_id = 7"))
	require.Equal(t, strconv.Itoa(sanitize.PolicyVersion), scalar[string](t, db.Reader(), "SELECT value FROM settings WHERE key = ?", SettingContentPolicy))

	// Done for this version: stored HTML is not looked at again until the version changes or a restore clears the mark.
	require.NoError(t, db.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `UPDATE item_content SET content_html = ? WHERE item_id = 7`, hostileHTML)
		return err
	}))
	n, err = db.EnsureContentPolicy(ctx)
	require.NoError(t, err)
	require.Zero(t, n)
	require.Equal(t, hostileHTML, scalar[string](t, db.Reader(), "SELECT content_html FROM item_content WHERE item_id = 7"))

	require.NoError(t, db.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `DELETE FROM settings WHERE key = ?`, SettingContentPolicy)
		return err
	}))
	n, err = db.EnsureContentPolicy(ctx)
	require.NoError(t, err)
	require.Equal(t, 1, n)
}

func TestStoredHTMLCleaningCoversRestoreStubsAndRecountsWords(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, _ := openTest(t)
	putHTML(t, db, hostileHTML, 7)
	putStub(t, db, 8, hostileHTML)

	n, err := db.EnsureContentPolicy(ctx)
	require.NoError(t, err)
	require.Equal(t, 2, n)
	require.Equal(t, `<p>hi</p>`, scalar[string](t, db.Reader(), "SELECT content_html FROM trimmed_content WHERE id = 8"))
	require.Equal(t, "hi", scalar[string](t, db.Reader(), "SELECT content_text FROM trimmed_content WHERE id = 8"))
	require.EqualValues(t, 1, scalar[int64](t, db.Reader(), "SELECT word_count FROM trimmed_content WHERE id = 8"))
	require.EqualValues(t, 1, scalar[int64](t, db.Reader(), "SELECT word_count FROM items WHERE id = 7"))
}

// Rows stored under an older word counter are counted again even though their HTML is already clean, and only
// those are written.
func TestStoredRowsAreRecountedUnderANewPolicyVersion(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, _ := openTest(t)
	seedStoredHTML(t, db, `<p>日本語の文章</p>`)
	require.NoError(t, db.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		for _, q := range []string{
			`UPDATE item_content SET content_text = '日本語の文章' WHERE item_id = 7`,
			`UPDATE item_fulltext SET content_text = '日本語の文章', word_count = 1 WHERE item_id = 7`,
			`UPDATE items SET word_count = 1 WHERE id = 7`,
		} {
			if _, err := tx.ExecContext(ctx, q); err != nil {
				return err
			}
		}
		return nil
	}))

	n, err := db.EnsureContentPolicy(ctx)
	require.NoError(t, err)
	require.Equal(t, 2, n, "the article's count and its page's")
	require.EqualValues(t, 6, scalar[int64](t, db.Reader(), "SELECT word_count FROM items WHERE id = 7"))
	require.EqualValues(t, 6, scalar[int64](t, db.Reader(), "SELECT word_count FROM item_fulltext WHERE item_id = 7"))
	require.Equal(t, `<p>日本語の文章</p>`, scalar[string](t, db.Reader(), "SELECT content_html FROM item_content WHERE item_id = 7"))

	require.NoError(t, db.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `DELETE FROM settings WHERE key = ?`, SettingContentPolicy)
		return err
	}))
	n, err = db.EnsureContentPolicy(ctx)
	require.NoError(t, err)
	require.Zero(t, n, "counted rows are not written again")
}

// A pass that has recounted only the pages (still running, or stopped there) keeps a stored page
// shown: the page's count rises before the entry's, so it is never read as shorter than its teaser.
func TestRecountStoppedAfterThePagesKeepsTheStoredPageShown(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, _ := openTest(t)
	seedStoredHTML(t, db, `<p>日本語の文章</p>`)
	require.NoError(t, db.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		// Counted by the earlier counter, which saw each run without spaces as one word.
		for _, q := range []string{
			`UPDATE item_content SET content_text = '日本語' WHERE item_id = 7`,
			`UPDATE item_fulltext SET content_text = '日本語の文章', word_count = 1 WHERE item_id = 7`,
			`UPDATE items SET word_count = 1 WHERE id = 7`,
		} {
			if _, err := tx.ExecContext(ctx, q); err != nil {
				return err
			}
		}
		_, err := SetFeedTextMode(ctx, tx, scalar[int64](t, db.Reader(), "SELECT feed_id FROM items WHERE id = 7"), TextWeb)
		return err
	}))
	showing := func() string {
		det, ok, err := db.GetItem(ctx, 7, 1)
		require.NoError(t, err)
		require.True(t, ok)
		return det.Fulltext.Showing
	}
	require.Equal(t, ShowingWeb, showing())

	for _, ct := range contentTables {
		_, _, _, err := db.cleanBatch(ctx, ct.table, ct.idCol, ct.extra, ct.count, ct.words, 0)
		require.NoError(t, err)
		if ct.table == "item_fulltext" || ct.table == "item_content" {
			break // stopped after the first of the two
		}
	}
	require.EqualValues(t, 6, scalar[int64](t, db.Reader(), "SELECT word_count FROM item_fulltext WHERE item_id = 7"))
	require.Equal(t, ShowingWeb, showing(), "after recounting the pages only")

	_, err := db.EnsureContentPolicy(ctx)
	require.NoError(t, err)
	require.Equal(t, ShowingWeb, showing())
}

// The pass over the stored HTML goes up to the highest row id there can be.
func TestStoredHTMLIsCleanedUpToTheHighestRowID(t *testing.T) {
	t.Parallel()
	db, _ := openTest(t)
	ids := []int64{7, math.MaxInt64}
	putHTML(t, db, hostileHTML, ids...)

	n, err := db.EnsureContentPolicy(context.Background())
	require.NoError(t, err)
	require.Equal(t, len(ids), n)
	for _, id := range ids {
		require.Equal(t, cleanedHTML, scalar[string](t, db.Reader(), "SELECT content_html FROM item_content WHERE item_id = ?", id), "id %d", id)
	}
}

// Until the pass has finished, an article is cleaned as it is read: for the app, for a trimmed article that can still be
// restored, and for a sync app. Here a trigger refuses the writes, so the pass cannot finish.
func TestStoredHTMLIsCleanedAsItIsReadUntilThePassIsDone(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, path := openTest(t)
	putHTML(t, db, hostileHTML, 7)
	putStub(t, db, 8, hostileHTML)
	require.NoError(t, db.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `CREATE TRIGGER refuse BEFORE UPDATE ON item_content BEGIN SELECT RAISE(ABORT, 'refused'); END`)
		return err
	}))
	require.NoError(t, db.Close())
	db, err := Open(ctx, Options{Path: path})
	require.NoError(t, err)
	t.Cleanup(func() { _ = db.Close() })
	read := func(when string) {
		t.Helper()
		for _, id := range []int64{7, 8} {
			det, ok, err := db.GetItem(ctx, id, 1)
			require.NoError(t, err)
			require.True(t, ok)
			require.Equal(t, cleanedHTML, det.ContentHTML, "item %d, %s", id, when)
		}
		require.NoError(t, db.StreamItems(ctx, []int64{7}, false, 0, func(r *ContentRow) error {
			require.Equal(t, cleanedHTML, r.HTML, when)
			return nil
		}))
	}
	read("before the pass")
	_, err = db.EnsureContentPolicy(ctx)
	require.Error(t, err)
	read("after a pass that failed")
	require.NoError(t, db.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `DROP TRIGGER refuse`)
		return err
	}))
	_, err = db.EnsureContentPolicy(ctx)
	require.NoError(t, err)
	require.Equal(t, cleanedHTML, scalar[string](t, db.Reader(), "SELECT content_html FROM item_content WHERE item_id = 7"))
	read("after the pass")
}

func init() {
	sqlite.MustRegisterScalarFunction("test_sleep_ms", 1, func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
		ms, _ := args[0].(int64)
		time.Sleep(time.Duration(ms) * time.Millisecond)
		return ms, nil
	})
}

// Rows that take long to write do not all go into one transaction, which would hold the writer until the last of them and
// could run into the time limit of a write: one asked for meanwhile gets its turn between two of them.
func TestCleaningLetsOtherWritesInBetween(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, _ := openTest(t)
	putHTML(t, db, hostileHTML, 1, 2, 3, 4, 5, 6, 7, 8)
	require.NoError(t, db.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `CREATE TRIGGER slow AFTER UPDATE ON item_content BEGIN SELECT test_sleep_ms(300); END`)
		return err
	}))
	done := make(chan error, 1)
	go func() { _, err := db.EnsureContentPolicy(ctx); done <- err }()
	require.Eventually(t, func() bool { return db.holder.Load() != nil }, time.Minute, time.Millisecond, "the pass is writing")
	var left int
	require.NoError(t, db.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		return tx.QueryRowContext(ctx, `SELECT count(*) FROM item_content WHERE content_html <> ?`, cleanedHTML).Scan(&left)
	}))
	require.Positive(t, left, "the other write waited for every row")
	require.NoError(t, <-done)
	require.Zero(t, scalar[int](t, db.Reader(), `SELECT count(*) FROM item_content WHERE content_html <> ?`, cleanedHTML))
}

// Starring a trimmed article puts it back from its stub. Done between any two tables of the pass, it comes back cleaned.
func TestAnArticlePutBackDuringThePassIsCleaned(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	db, _ := openTest(t)
	putHTML(t, db, hostileHTML, 7)
	for at := range contentTables {
		id := int64(10 + at)
		putStub(t, db, id, hostileHTML)
		for i, ct := range contentTables {
			if i == at {
				require.NoError(t, db.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
					res, err := SetStarred(ctx, tx, []int64{id}, true, time.Now().Unix())
					require.Equal(t, []int64{id}, res.Restored)
					return err
				}))
			}
			_, _, _, err := db.cleanBatch(ctx, ct.table, ct.idCol, ct.extra, ct.count, ct.words, 0)
			require.NoError(t, err)
		}
		require.Equal(t, cleanedHTML, scalar[string](t, db.Reader(), "SELECT content_html FROM item_content WHERE item_id = ?", id), "put back before table %d", at)
	}
}

// One step of the pass that cleans stored articles reads no more rows once those it has are contentBytes long, however
// few they are; the next step goes on after the last one.
func TestCleanBatchIsBoundedInBytes(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.seedItems(id, 1, 5, 0)
	e.exec(`INSERT INTO item_content (item_id, content_html, content_text)
		SELECT id, '<p>' || replace(hex(zeroblob(400 << 10)), '00', 'ab') || '</p>', 'x' FROM items`)
	for _, table := range contentTables {
		if table.table != "item_content" {
			continue
		}
		var steps []int64
		for from := int64(0); ; {
			_, last, done, err := e.db.cleanBatch(e.ctx, table.table, table.idCol, table.extra, table.count, table.words, from)
			require.NoError(t, err)
			if steps = append(steps, last); done {
				break
			}
			from = last + 1
		}
		require.Equal(t, []int64{2, 4, 5}, steps, "two articles of 800 KiB are past 1 MiB")
	}
}
