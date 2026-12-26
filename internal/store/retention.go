package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math/rand/v2"
	"strings"
	"time"
)

// trimBatch bounds the items one transaction trims (or deletes with a feed). A
// batch costs about 0.6 ms per item on a fast desktop with a local SSD, whatever
// the size of the library (the FTS delete trigger and the WAL writes
// of the commit dominate), so 2000 rows hold the writer a little over 1 s, well
// inside its 10 s deadline. The rest is left for the next batch. A variable so
// tests can shrink it.
var trimBatch = 2000

// batchText is the text after which a batch, or a chunk of a fetch commit, ends with the article it is at, whatever its
// rows: putting a text into the search index, or taking it out, costs what the text is long (up to 1 s for 1 MiB on that
// desktop). An article that an older release stored can have more than maxSearchText. A variable so tests can shrink it.
var batchText = 1 << 20

// trimFeedBatch applies design §5 to one feed inside a write transaction: keep the newest
// (sort_at DESC, id DESC) real items and the newest muted ones under the muted allowance
// (see mutedAllowance), tombstone everything else into trimmed_items (plus restore stubs when
// restore_days > 0) and delete it. N comes from the feed override or retention.default; N = 0 skips.
// neverShownFrom is the first id the surrounding fetch commit never showed (MaxInt64 when none; see
// commitState.neverShownFrom): unread items trimmed at or past it are not counted in trimmed_unread_count.
//
// At most limit items go per call, and no more once they have batchText of text, the oldest (sort_at ASC, id ASC) of the
// trim set first, so the transaction stays short on a feed with a huge backlog.
// Repeating the call converges on exactly the one-shot result: the kept items
// never enter the trim set, so the muted allowance recomputed from the smaller
// counts does not change. more reports a batch that ended at a limit, so another call may find
// more to trim (TrimOnly loops on it; a fetch commit reports it as
// CommitInfo.TrimPending and the scheduler queues a trim job for the feed).
//
// total is the feed's item count as the caller knows it inside tx, or -1 when it does not.
// A feed with at most N items has nothing to trim (the kept counts can only be smaller), so
// then the count and the trim-set window, which read every row of the feed, are skipped.
// N counts only the non-starred, non-held items, so after the count a feed whose real and muted
// items together are at most N also stops there: the trim-set window is not built.
func trimFeedBatch(ctx context.Context, tx *sql.Tx, feedID, now, neverShownFrom int64, limit, total int) (trimmed int64, more bool, err error) {
	var override sql.NullInt64
	if err := tx.QueryRowContext(ctx, "SELECT retention FROM feeds WHERE id = ?", feedID).Scan(&override); err != nil {
		return 0, false, fmt.Errorf("retention: read feed: %w", err)
	}
	n := int(override.Int64)
	if !override.Valid {
		var err error
		if n, err = retentionDefault(ctx, tx); err != nil {
			return 0, false, fmt.Errorf("retention: settings: %w", err)
		}
	}
	if n <= 0 || (total >= 0 && total <= n) {
		return 0, false, nil
	}

	var real, muted int
	if err := tx.QueryRowContext(ctx, `SELECT count(*) FILTER (WHERE muted_by IS NULL), count(*) FILTER (WHERE muted_by IS NOT NULL)
		FROM items WHERE feed_id = ?1 AND starred = 0 AND (retain_until IS NULL OR retain_until <= ?2)`, feedID, now).Scan(&real, &muted); err != nil {
		return 0, false, fmt.Errorf("retention: count: %w", err)
	}
	// N counts the non-starred, non-held items only. At most N of them leaves nothing to trim,
	// whatever the feed's total, so the trim-set window is not built.
	if real+muted <= n {
		return 0, false, nil
	}
	keepMuted := mutedAllowance(n, real, muted)

	stmts := []struct {
		sql  string
		args []any
	}{
		{`CREATE TEMP TABLE IF NOT EXISTS trim_set (id INTEGER PRIMARY KEY) STRICT`, nil},
		{`DELETE FROM temp.trim_set`, nil},
		{`INSERT INTO temp.trim_set(id)
		    SELECT id FROM (
		      SELECT id, sort_at, muted_by IS NOT NULL AS m,
		             row_number() OVER (PARTITION BY muted_by IS NOT NULL ORDER BY sort_at DESC, id DESC) AS rn
		      FROM items
		      WHERE feed_id = ?1 AND starred = 0 AND (retain_until IS NULL OR retain_until <= ?2))
		    WHERE rn > CASE WHEN m THEN ?3 ELSE ?4 END
		    ORDER BY sort_at ASC, id ASC LIMIT ?5`, []any{feedID, now, keepMuted, n - keepMuted, limit}},
	}
	for _, s := range stmts {
		if _, err := tx.ExecContext(ctx, s.sql, s.args...); err != nil {
			return 0, false, fmt.Errorf("retention: %w", err)
		}
	}
	var count, left int64
	if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM temp.trim_set").Scan(&count); err != nil {
		return 0, false, err
	}
	if count == 0 {
		return 0, false, nil
	}

	res, err := tx.ExecContext(ctx, cutTrimSetSQL, batchText)
	if err != nil {
		return 0, false, fmt.Errorf("retention: %w", err)
	}
	if left, err = res.RowsAffected(); err != nil {
		return 0, false, err
	}

	keepDays, err := restoreDaysErr(ctx, tx)
	if err != nil {
		return 0, false, fmt.Errorf("retention: settings: %w", err)
	}
	for i, args := range [][]any{{now}, {keepDays}, {feedID, neverShownFrom, now}} {
		if _, err := tx.ExecContext(ctx, trimSetSQL[i], args...); err != nil {
			return 0, false, fmt.Errorf("retention: %w", err)
		}
	}
	if res, err = tx.ExecContext(ctx, trimDeleteSQL); err != nil {
		return 0, false, fmt.Errorf("retention: delete: %w", err)
	}
	trimmed, err = res.RowsAffected()
	return trimmed, err == nil && (left > 0 || trimmed >= int64(limit)), err
}

// articleTextSQL is what an article c counts toward batchText when it goes: its text, which leaves the search index, and
// a 16th of its HTML and of its lists of files and categories, which are in none but have to be copied or freed.
// octet_length reads a size from the row and not the text.
const articleTextSQL = `octet_length(c.content_text) + (octet_length(c.content_html) +
	COALESCE(octet_length(c.enclosures_json), 0) + COALESCE(octet_length(c.categories_json), 0)) / 16`

// titleTextSQL is what else the search index has of an article i: its title and its author, 4 KiB at most unless an older
// release stored them.
const titleTextSQL = "octet_length(i.title) + octet_length(i.author)"

// cutTrimSetSQL leaves in temp.trim_set the oldest items, up to the one at which they reach batchText (articleTextSQL,
// titleTextSQL).
const cutTrimSetSQL = `DELETE FROM temp.trim_set WHERE id IN (
	SELECT id FROM (
	  SELECT t.id, sum(` + articleTextSQL + ` + ` + titleTextSQL + `) OVER (ORDER BY i.sort_at, i.id
	    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS before
	  FROM temp.trim_set t CROSS JOIN items i ON i.id = t.id CROSS JOIN item_content c ON c.item_id = t.id)
	WHERE before >= ?1)`

// trimSetSQL are the statements that tombstone the rows in temp.trim_set, keep their restore stubs
// and count the unread ones, in that order. Each walks trim_set and looks each row up in items by id:
// the CROSS JOIN fixes that order, so a trim costs what it trims. With a plain JOIN the planner picks
// the order from its row estimates, and temp.trim_set has no statistics: it chose to scan the whole
// of items instead (the restore stubs on any database, all three once ANALYZE or the nightly PRAGMA
// optimize has measured items), for every feed a fetch trims. trimDeleteSQL is the delete that
// follows them.
var trimSetSQL = [...]string{
	`INSERT INTO trimmed_items (id, feed_id, uid, read, trimmed_at, last_seen_at)
	    SELECT i.id, i.feed_id, i.uid, i.read, ?1, ?1
	    FROM temp.trim_set t CROSS JOIN items i ON i.id = t.id
	    WHERE true
	  ON CONFLICT (feed_id, uid) DO UPDATE SET
	    id = excluded.id, read = excluded.read, trimmed_at = excluded.trimmed_at, last_seen_at = excluded.last_seen_at`,
	`INSERT INTO trimmed_content (id, published_at, updated_at, sort_at, word_count, content_hash, text_hash,
	                              url, title, author, image_url, origin_title, fulltext_mode,
	                              content_html, content_text, enclosures_json, categories_json)
	    SELECT i.id, i.published_at, i.updated_at, i.sort_at, i.word_count, i.content_hash, i.text_hash,
	           i.url, i.title, i.author, i.image_url, i.origin_title, i.fulltext_mode,
	           c.content_html, c.content_text, c.enclosures_json, c.categories_json
	    FROM temp.trim_set t CROSS JOIN items i ON i.id = t.id CROSS JOIN item_content c ON c.item_id = i.id
	    WHERE ?1 > 0
	  ON CONFLICT (id) DO NOTHING`,
	`UPDATE feeds SET
	    trimmed_unread_count = trimmed_unread_count +
	      (SELECT count(*) FROM temp.trim_set t CROSS JOIN items i ON i.id = t.id WHERE i.read = 0 AND i.id < ?2),
	    trimmed_unread_since = COALESCE(trimmed_unread_since, ?3)
	  WHERE id = ?1 AND EXISTS (SELECT 1 FROM temp.trim_set t CROSS JOIN items i ON i.id = t.id WHERE i.read = 0 AND i.id < ?2)`,
}

const trimDeleteSQL = "DELETE FROM items WHERE id IN (SELECT id FROM temp.trim_set)"

// What the trims of one feed leave behind is held to maxStubBytes of restore stubs and maxLedgerRows ledger rows: the days
// of retention.restore_days and LedgerDays limit its age, and these its size. The stubs trimmed first go first, and the
// ledger rows not seen for longest: those of the current document (MaxItemsPerFetch) are the last. A feed with 100 articles
// of 6 KB a day has 54 MB in 90 days and 18,000 rows in 180. Variables so tests can shrink them.
var maxStubBytes, maxLedgerRows = 64 << 20, 50_000

// The check of these limits (capLeftBehind) reads every row the feed has in the two tables, which can take a slow disk
// longer than a commit may take. So it comes after the trim's transaction and reads beside the writer: the fetch is
// committed whatever becomes of it. A trim that added leftBehindBytes or more always makes the check. One that added less
// makes it with the probability added/leftBehindBytes, so a feed passes the limits by about leftBehindBytes before the
// next check, whatever the size of its trims. One check deletes at most what was added and capBatchBytes more, and at most
// 2*trimBatch rows, so a feed far over the limits comes down over some fetches.
const (
	leftBehindBytes = 256 << 10
	leftBehindRow   = 512 // what one article costs in the two tables and their indexes besides its texts
	capBatchBytes   = 16 << 20
)

// stubBytesSQL is what a stub (c) holds. octet_length reads the size of a text from its row and not the text.
const stubBytesSQL = `512 + octet_length(c.content_html) + octet_length(c.content_text) + octet_length(c.url) + octet_length(c.title) +
	octet_length(c.author) + COALESCE(octet_length(c.image_url), 0) + COALESCE(octet_length(c.origin_title), 0) +
	COALESCE(octet_length(c.enclosures_json), 0) + COALESCE(octet_length(c.categories_json), 0)`

// capLeftBehind holds a feed to maxStubBytes and maxLedgerRows after a trim took count articles, at since or later.
func (d *DB) capLeftBehind(ctx context.Context, feedID, since, count int64) error {
	var added int64
	cctx, cancel := context.WithTimeout(ctx, DefaultCommitTimeout)
	defer cancel()
	// The + leaves the planner the index on trimmed_at alone: the rows of this trim, and not all of the feed.
	if err := d.reader.QueryRowContext(cctx, `SELECT COALESCE(sum(`+stubBytesSQL+`), 0)
		FROM trimmed_items t CROSS JOIN trimmed_content c ON c.id = t.id
		WHERE t.trimmed_at >= ?2 AND +t.feed_id = ?1`, feedID, since).Scan(&added); err != nil {
		return err
	}
	if added = max(added, count*leftBehindRow); added < leftBehindBytes && rand.Int64N(leftBehindBytes) >= added {
		return nil
	}
	d.leftBehind.Lock()
	defer d.leftBehind.Unlock()
	// drop deletes from table the rows that query finds, given the feed (?1), the most to find (?2) and args.
	drop := func(table, query string, args ...any) error {
		ctx, cancel := context.WithTimeout(ctx, DefaultCommitTimeout)
		defer cancel()
		ids, err := queryIDs(ctx, d.reader, query, append([]any{feedID, 2 * trimBatch}, args...)...)
		if err != nil || len(ids) == 0 {
			return err
		}
		b, err := jsonText(ids)
		if err != nil {
			return err
		}
		return d.gated(ctx, func(ctx context.Context, tx *sql.Tx) error {
			_, err := tx.ExecContext(ctx, "DELETE FROM "+table+" WHERE id IN (SELECT value FROM json_each(?))", b)
			return err
		})
	}
	// held is the bytes of a stub and all trimmed after it, total - held those of the ones trimmed before it. Each of the
	// two has a deadline of its own: with more stubs than can be read in time the ledger still comes down, and its rows
	// take their stubs along.
	return errors.Join(
		drop("trimmed_content", `SELECT id FROM (
		  SELECT id, sum(bytes) OVER (ORDER BY trimmed_at DESC, id DESC) AS held, sum(bytes) OVER () AS total FROM (
		    SELECT c.id, t.trimmed_at, `+stubBytesSQL+` AS bytes
		    FROM trimmed_items t CROSS JOIN trimmed_content c ON c.id = t.id
		    WHERE t.feed_id = ?1))
		WHERE held > ?3 AND total - held < ?4 ORDER BY held DESC LIMIT ?2`, maxStubBytes, added+capBatchBytes),
		drop("trimmed_items", `SELECT id FROM trimmed_items WHERE feed_id = ?1 ORDER BY last_seen_at, id
		LIMIT max(0, min(?2, (SELECT count(*) FROM trimmed_items WHERE feed_id = ?1) - ?3))`, maxLedgerRows))
}

// mutedAllowance is how many muted items a feed keeps under cap n, given its real and muted
// counts (starred and held items excluded). Muted items count against n, but they are kept
// separately from the real ones so noise cannot displace real items nor be trimmed the moment it
// arrives: the newest n/5 muted items are always kept, and more while the real items leave room
// (n - real). Real items get the rest, so a feed never keeps more than n of them together.
func mutedAllowance(n, real, muted int) int {
	return min(muted, max(n/5, n-real))
}

// TrimOnly runs the retention trim for one feed and logs one trim_only
// fetch_log row. It trims in batches of at most trimBatch items, each its own
// transaction behind the commit gate (like a fetch commit chunk), so fetch
// commits and edit-tags interleave and no single write nears the writer's
// deadline. The first batch writes the log row and each later one adds to it, so
// the row always matches what committed. Every batch is durable: when ctx ends
// between batches TrimOnly returns the items trimmed so far with ctx's error,
// and the next trim resumes where it stopped.
func (d *DB) TrimOnly(ctx context.Context, feedID int64, trigger string) (int64, error) {
	n, _, err := d.TrimOnlyBudget(ctx, feedID, trigger, TrimBudget{})
	return n, err
}

// TrimBudget bounds one trim job (TrimOnlyBudget).
type TrimBudget struct {
	// Total is the job's time budget: no batch starts once it is spent (the first
	// always runs). Zero means until done.
	Total time.Duration
	// PerBatch is each batch's own deadline, gate wait included. When set, a batch
	// is detached from ctx's cancellation (a started batch finishes, as a fetch
	// commit does at shutdown) and ctx is only checked between batches. Zero runs
	// each batch under ctx itself.
	PerBatch time.Duration
}

// TrimOnlyBudget is TrimOnly within a budget: it trims batch after batch until the
// feed is within its cap, ctx ends or the budget is spent, and reports in more
// whether it stopped with a full last batch (so more may be left: the scheduler
// queues another trim job). A ctx that ends between batches returns its error with
// more set when a batch already ran.
func (d *DB) TrimOnlyBudget(ctx context.Context, feedID int64, trigger string, b TrimBudget) (total int64, more bool, err error) {
	return d.trimBacklog(ctx, feedID, trigger, b, maxInt64)
}

// trimBacklog is TrimOnlyBudget with the boundary for the trimmed-unread notice: neverShownFrom is the first id
// that was never shown (commitState.neverShownFrom; maxInt64 when every item was). A fetch commit that left a
// backlog passes its own, so the batches that finish it count the same items its own batch did.
func (d *DB) trimBacklog(ctx context.Context, feedID int64, trigger string, b TrimBudget, neverShownFrom int64) (total int64, more bool, err error) {
	started := d.clock.Now()
	wall := time.Now()
	var logID int64
	for batches := 0; ; batches++ {
		if err := ctx.Err(); err != nil {
			return total, batches > 0, err // the loop only goes on after a full batch
		}
		if b.Total > 0 && batches > 0 && time.Since(wall) >= b.Total {
			return total, true, nil
		}
		var newLogID int64
		bctx, cancel := ctx, context.CancelFunc(func() {})
		if b.PerBatch > 0 {
			bctx, cancel = context.WithTimeout(context.WithoutCancel(ctx), b.PerBatch)
		}
		trimmed, err := d.batch(bctx, func(ctx context.Context, tx *sql.Tx) (int64, error) {
			trimmed, m, err := trimFeedBatch(ctx, tx, feedID, started.Unix(), neverShownFrom, trimBatch, -1)
			if err != nil {
				return 0, err
			}
			more = m
			dur := d.clock.Now().Sub(started).Milliseconds()
			if logID != 0 {
				_, err := tx.ExecContext(ctx, `UPDATE fetch_log SET trimmed_items = trimmed_items + ?2, duration_ms = ?3
					WHERE id = ?1`, logID, trimmed, dur)
				return trimmed, err
			}
			res, err := tx.ExecContext(ctx, `INSERT INTO fetch_log (feed_id, trigger, started_at, duration_ms, outcome, trimmed_items)
				VALUES (?, ?, ?, ?, 'trim_only', ?)`, feedID, trigger, started.Unix(), dur, trimmed)
			if err != nil {
				return 0, err
			}
			if newLogID, err = res.LastInsertId(); err != nil {
				return 0, err
			}
			return trimmed, capFetchLog(ctx, tx, feedID, started.Unix())
		})
		cancel()
		if err != nil {
			return total, false, err
		}
		total += trimmed
		if logID == 0 {
			logID = newLogID
		}
		if trimmed > 0 {
			if err := d.capLeftBehind(ctx, feedID, started.Unix(), trimmed); err != nil && ctx.Err() == nil {
				d.log.Warn("store: limit on a feed's removed articles not applied, a later trim tries again", "feed", feedID, "err", err)
			}
		}
		if afterTrimBatch != nil {
			afterTrimBatch()
		}
		if !more {
			return total, false, nil
		}
	}
}

const maxInt64 = int64(^uint64(0) >> 1)

// A feed deletion runs in three steps so a large feed never needs one long
// transaction, and so an interruption can never leave a subscribed feed with its
// history gone:
//
//  1. markFeedsDeleting, one short transaction, disables the feed and moves its
//     fetch URL to deletingURLPrefix+id. The scheduler only picks enabled feeds,
//     and a fetch already in flight finds the URL changed under it, so its commit
//     (or error bookkeeping) is dropped as stale: nothing is fetched or stored for
//     the feed again. The Reader API id (feed/<id>) does not change, and the old
//     URL is free at once for a new subscription.
//  2. purgeFeedItems empties it in bounded batches.
//  3. removeFeed deletes the row in one short transaction.
//
// Interrupted anywhere (a client that gives up, a writer deadline, a restart),
// the feed stays marked, never fetched, and deleting it again (DeleteFeed, a
// Reader API unsubscribe) or ResumeFeedDeletes finishes the job. Without the mark
// the scheduler would have refetched the emptied feed and stored its whole
// document again as new unread items under new ids.
const deletingURLPrefix = "kipple:deleting:"

// notDeletingSQL keeps a feed marked for deletion out of every feed list and
// count (listedFeedSQL builds on it for the lists): it is gone
// as far as the reader is concerned while its items are purged. The feeds table
// is aliased f; NotDeletingSQL takes another alias. All three forms come from
// deletingFeedSQL, the one place the mark is tested in a query.
var notDeletingSQL = NotDeletingSQL("f")

// notDeletingItemSQL is the same rule for a count over the items table alone
// (its feed_id column): the unread total, the muted count.
var notDeletingItemSQL = "feed_id NOT IN (SELECT d.id FROM feeds d WHERE " + deletingFeedSQL("d") + ")"

// deletingItemSQL is its opposite, for subtracting a deleting feed's rows from
// a count a partial index answers on its own (MutedCount).
var deletingItemSQL = "feed_id IN (SELECT d.id FROM feeds d WHERE " + deletingFeedSQL("d") + ")"

// deletingFeedSQL is true for a feeds row (under alias) marked for deletion.
func deletingFeedSQL(alias string) string {
	return alias + ".url LIKE '" + deletingURLPrefix + "%'"
}

// deletingFeedIDs lists the feeds marked for deletion, by id.
func deletingFeedIDs(ctx context.Context, q Querier) ([]int64, error) {
	return queryIDs(ctx, q, "SELECT d.id FROM feeds d WHERE "+deletingFeedSQL("d")+" ORDER BY d.id")
}

// NotDeletingSQL is the notDeletingSQL condition for the feeds table under
// alias, for queries outside the package (the OPML export).
func NotDeletingSQL(alias string) string {
	return "NOT (" + deletingFeedSQL(alias) + ")"
}

// listedFeedSQL is the one rule for which feeds a reader sees: an unsubscribed
// feed shows up nowhere. It is notDeletingSQL plus "not the archive feed", the
// pseudo-feed that only holds starred items of unsubscribed feeds (§6.9). It
// applies to every feed list and every per-feed or per-folder count (the web
// bootstrap and its folder counts, the counts event, Reader API
// subscription/list and unread-count, the OPML export). The archived items
// themselves stay reachable: Starred, the All and Unread lists, search, and the
// Reader API streams (under their origin_title). ListedFeedSQL takes another alias.
var listedFeedSQL = ListedFeedSQL("f")

// ListedFeedSQL is the listedFeedSQL condition for the feeds table under alias,
// for queries outside the package (the OPML export).
func ListedFeedSQL(alias string) string {
	return alias + ".disabled_reason IS NOT 'archive' AND " + NotDeletingSQL(alias)
}

// inFolderSQL scopes items (col is their feed_id column) to a folder (param is
// its bound parameter, used once): the items of the folder's own listed feeds, so
// its Reader API label stream, mark-all-as-read and unread-count row cover exactly
// the feeds a client files under that label (subscription/list gives each feed
// one label, its own folder's path). The archive feed sits in the default folder
// but is not one of its feeds; a feed being deleted is left to the caller.
func inFolderSQL(col, param string) string {
	return col + " IN (SELECT id FROM feeds WHERE folder_id = " + param + " AND disabled_reason IS NOT 'archive')"
}

// inFolderTreeSQL is inFolderSQL over the folder and all its subfolders: the web
// app's folder scope, so a folder list, its search and its mark-all-read cover
// exactly what its unread count (UIFolders, the subtree's) counts.
func inFolderTreeSQL(col, param string) string {
	return col + " IN (SELECT id FROM feeds WHERE folder_id IN (" + folderTreeSQL(param) + ") AND disabled_reason IS NOT 'archive')"
}

// markFeedsDeleting applies step 1 to ids inside tx. The archive feed (never
// fetched) and ids that are gone are left alone; a feed already marked stays
// marked.
func markFeedsDeleting(ctx context.Context, tx *sql.Tx, ids []int64, now int64) error {
	for _, id := range ids {
		if _, err := tx.ExecContext(ctx, `UPDATE feeds SET enabled = 0, disabled_reason = 'user',
			url = ?2 || id, url_key = ?2 || id, url_original = NULL, url_original_key = NULL,
			etag = NULL, last_modified = NULL, redirect_to = NULL, redirect_kind = NULL, redirect_count = 0,
			updated_at = ?3
			WHERE id = ?1 AND disabled_reason IS NOT 'archive' AND url NOT LIKE ?2 || '%'`, id, deletingURLPrefix, now); err != nil {
			return fmt.Errorf("store: mark feed %d for deletion: %w", id, err)
		}
	}
	return nil
}

// isDeleting reports whether a feed row is marked for deletion (step 1 ran).
func isDeleting(url string) bool { return strings.HasPrefix(url, deletingURLPrefix) }

// deleteBudget bounds a deletion that runs detached from its request (the UI
// delete, a Reader API unsubscribe) or from startup: at about 1 s per batch of
// trimBatch items it covers several hundred thousand items, and a deletion it
// cuts short is resumed by the next one.
const deleteBudget = 5 * time.Minute

// DeleteContext detaches ctx from its cancellation (a client that gives up must
// not cut a deletion between batches) and bounds it with deleteBudget.
func DeleteContext(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), deleteBudget)
}

// ResumeFeedDeletes finishes every feed deletion that was interrupted after its
// first step (see deletingURLPrefix): purge, then remove, starred items going to
// the archive feed (the safe choice: the original request's delete_starred is
// not stored). It returns the ids it removed. Call it at startup; deleting the
// feed again does the same for one feed.
func (d *DB) ResumeFeedDeletes(ctx context.Context) ([]int64, error) {
	ids, err := deletingFeedIDs(ctx, d.reader)
	if err != nil {
		return nil, err
	}
	var done []int64
	for _, id := range ids {
		if err := d.DeleteFeed(ctx, id, false); err != nil && !errors.Is(err, ErrFeedNotFound) {
			return done, err
		}
		done = append(done, id)
	}
	return done, nil
}

// purgeItemsSQL deletes at most ?3 items of feed ?1, and no more once they have ?4 of text; with ?2 the starred ones stay.
const purgeItemsSQL = `DELETE FROM items WHERE id IN (
		SELECT id FROM (
		  SELECT i.id, sum(COALESCE(` + articleTextSQL + `, 0) + ` + titleTextSQL + `) OVER (ORDER BY i.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS before
		  FROM (SELECT id, title, author FROM items WHERE feed_id = ?1 AND (starred = 0 OR NOT ?2) LIMIT ?3) i
		  LEFT JOIN item_content c ON c.item_id = i.id)
		WHERE COALESCE(before, 0) < ?4)`

// purgeFeedItems empties a feed that is about to be removed (removeFeed), in
// transactions of at most trimBatch rows (and batchText) each behind the commit gate: first its
// items (the FTS delete trigger makes these the expensive rows), then its
// trimmed ledger rows (their stubs cascade). What is left for removeFeed's own
// transaction is then small however large the feed was. With archiveStarred
// starred items are left alone for removeFeed to re-parent, and the archive feed
// itself is not touched (removeFeed decides whether it may go, and refuses with
// nothing changed while it holds starred items). The caller marks the feed first
// (markFeedsDeleting), so it is never fetched again while it is emptied. Each
// batch is durable and a feed that is gone ends the purge, so an interrupted
// delete simply resumes on retry.
// afterPurgeBatch and afterTrimBatch, when set (tests only), run after each
// committed purge or TrimOnly batch.
var afterPurgeBatch, afterTrimBatch func()

func (d *DB) purgeFeedItems(ctx context.Context, id int64, archiveStarred bool) error {
	for _, q := range []string{
		purgeItemsSQL,
		`DELETE FROM trimmed_items WHERE id IN (
			SELECT id FROM (
			  SELECT t.id, sum(octet_length(c.content_html) + octet_length(c.content_text)) OVER (ORDER BY t.id
			    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS before
			  FROM (SELECT id FROM trimmed_items WHERE feed_id = ?1 LIMIT ?3) t
			  LEFT JOIN trimmed_content c ON c.id = t.id)
			WHERE COALESCE(before, 0) < 64 * ?4)`, // a stub is in no index
	} {
		for {
			n, err := d.batch(ctx, func(ctx context.Context, tx *sql.Tx) (int64, error) {
				var reason sql.NullString
				switch err := tx.QueryRowContext(ctx, "SELECT disabled_reason FROM feeds WHERE id = ?", id).Scan(&reason); {
				case errors.Is(err, sql.ErrNoRows):
					return 0, nil
				case err != nil:
					return 0, err
				}
				if archiveStarred && reason.String == "archive" {
					return 0, nil
				}
				res, err := tx.ExecContext(ctx, q, id, archiveStarred, trimBatch, batchText)
				if err != nil {
					return 0, fmt.Errorf("store: purge feed %d: %w", id, err)
				}
				return res.RowsAffected()
			})
			if err != nil {
				return err
			}
			if afterPurgeBatch != nil {
				afterPurgeBatch()
			}
			if n == 0 { // batchText may have ended a batch before trimBatch
				break
			}
		}
	}
	return nil
}

// keptFetchLogRows is how many keep = 1 rows of one feed's fetch_log outlast the 14 days. The age limit does not reach
// them, so their number has a limit of its own.
const keptFetchLogRows = 50

// capKeptFetchLog deletes a feed's keep = 1 rows that are older than 14 days and not among its newest keptFetchLogRows. It
// runs only after one was written.
func capKeptFetchLog(ctx context.Context, tx *sql.Tx, feedID, now int64) error {
	_, err := tx.ExecContext(ctx, `DELETE FROM fetch_log WHERE feed_id = ?1 AND keep = 1 AND started_at < ?3
	  AND id <= (SELECT id FROM fetch_log WHERE feed_id = ?1 AND keep = 1 ORDER BY id DESC LIMIT 1 OFFSET ?2)`,
		feedID, keptFetchLogRows, now-14*86400)
	return err
}

// capFetchLog applies the fetch_log retention: 14 days with a 50-row floor,
// keeping the last 10 error rows and the keep = 1 rows (capKeptFetchLog). Rows are written in
// time order, so the rows past the age limit are the oldest ones: the delete is
// bounded to them (expiredFetchLogBound) instead of reading the feed's whole
// history to find the one row that has just expired.
func capFetchLog(ctx context.Context, tx *sql.Tx, feedID, now int64) error {
	last, _, err := expiredFetchLogBound(ctx, tx, feedID, now-14*86400)
	if err != nil || last == 0 {
		return err
	}
	_, err = tx.ExecContext(ctx, `DELETE FROM fetch_log WHERE feed_id = ?1 AND keep = 0
	  AND id <= ?2
	  AND id < (SELECT id FROM fetch_log WHERE feed_id = ?1 ORDER BY id DESC LIMIT 1 OFFSET 49)
	  AND id NOT IN (SELECT id FROM fetch_log WHERE feed_id = ?1 AND outcome = 'error' ORDER BY id DESC LIMIT 10)`,
		feedID, last)
	return err
}

// expiredFetchLogBound walks a feed's fetch_log oldest first and returns the id
// of the last row of the unbroken run of rows started before cutoff, and how
// many rows it read: one more than the rows in that run. 0 means the oldest row
// is still inside the limit.
//
// The walk stops at the first row inside the limit. A row behind it with an older
// started_at (the clock was stepped back between two fetches) is not deleted until
// the rows in front of it pass the limit too: it stays at most as long as the
// step, then goes with them. Deleting every row past the limit wherever it sits
// would need the whole history read again.
func expiredFetchLogBound(ctx context.Context, tx *sql.Tx, feedID, cutoff int64) (last int64, read int, err error) {
	rows, err := tx.QueryContext(ctx, `SELECT id, started_at FROM fetch_log WHERE feed_id = ?1 ORDER BY id`, feedID)
	if err != nil {
		return 0, 0, err
	}
	defer rows.Close()
	for rows.Next() {
		var id, started int64
		if err := rows.Scan(&id, &started); err != nil {
			return 0, read, err
		}
		read++
		if started >= cutoff {
			break
		}
		last = id
	}
	return last, read, rows.Err()
}

// RetentionPreview is what a trim would remove, counted the way the trim does (starred and held articles stay, feeds that
// are off or being deleted are not trimmed), except that it ignores the muted allowance, so the figure is "about".
// keep < 0 is "Apply retention now": every feed against its own cap, or the saved default where it has none. keep >= 0
// (0 is unlimited) is a change of the default: only the feeds that follow the default are measured against keep, as the
// trim that follows such a change touches only them.
func (d *DB) RetentionPreview(ctx context.Context, keep int) (articles, feeds int64, err error) {
	cap, onlyDefault := keep, 1
	if keep < 0 {
		cap, onlyDefault = LoadFetchSettings(ctx, d.reader).RetentionDefault, 0
	}
	err = d.reader.QueryRowContext(ctx, `WITH c AS (
		SELECT count(*) AS n, COALESCE(f.retention, ?1) AS cap
		FROM feeds f JOIN items i ON i.feed_id = f.id
		WHERE f.enabled = 1 AND f.url NOT LIKE '`+deletingURLPrefix+`%' AND (?3 = 0 OR f.retention IS NULL)
		  AND i.starred = 0 AND (i.retain_until IS NULL OR i.retain_until <= ?2)
		GROUP BY f.id)
		SELECT COALESCE(sum(n - cap), 0), count(*) FROM c WHERE cap > 0 AND n > cap`, cap, d.clock.Now().Unix(), onlyDefault).Scan(&articles, &feeds)
	return articles, feeds, err
}
