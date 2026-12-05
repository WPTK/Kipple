package store

import (
	"context"
	"database/sql"
	"strconv"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/sanitize"
)

const hostileHTML = `<p onclick="x()">hi</p><script>alert(1)</script>`

func seedStoredHTML(t *testing.T, db *DB, html string) (item int64) {
	t.Helper()
	feed := seedFeed(t, db)
	require.NoError(t, db.WithWrite(context.Background(), func(ctx context.Context, tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `INSERT INTO items (id, feed_id, published_at, sort_at, uid, content_hash, text_hash)
			VALUES (7, ?, 1, 1, 'u7', 'c', 't')`, feed); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO item_content (item_id, content_html, content_text) VALUES (7, ?, 'old')`, html); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `INSERT INTO item_fulltext (item_id, content_html, content_text, extracted_at) VALUES (7, ?, 'old', 1)`, html)
		return err
	}))
	return 7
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
	feed := seedFeed(t, db)
	require.NoError(t, db.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `INSERT INTO items (id, feed_id, published_at, sort_at, uid, content_hash, text_hash, word_count)
			VALUES (7, ?, 1, 1, 'u7', 'c', 't', 99)`, feed); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO item_content (item_id, content_html, content_text) VALUES (7, ?, 'old')`, hostileHTML); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO trimmed_items (id, feed_id, uid, read, trimmed_at, last_seen_at) VALUES (8, ?, 'u8', 0, 1, 1)`, feed); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, `INSERT INTO trimmed_content (id, published_at, sort_at, word_count, content_hash, text_hash, url, title, author, content_html, content_text)
			VALUES (8, 1, 1, 99, 'c', 't', 'https://a/8', 't', 'a', ?, 'old')`, hostileHTML)
		return err
	}))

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

// A pass that has recounted only the first table (still running, or stopped there) keeps a stored page
// shown: the page's count rises before the entry's, so it is never read as shorter than its teaser.
func TestRecountStoppedAfterTheFirstTableKeepsTheStoredPageShown(t *testing.T) {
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

	first := contentTables[0]
	for after := int64(0); ; {
		_, last, done, err := db.cleanBatch(ctx, first.table, first.idCol, first.extra, first.count, first.words, after)
		require.NoError(t, err)
		if after = last; done {
			break
		}
	}
	require.Equal(t, ShowingWeb, showing(), "after recounting %s only", first.table)

	_, err := db.EnsureContentPolicy(ctx)
	require.NoError(t, err)
	require.Equal(t, ShowingWeb, showing())
}
