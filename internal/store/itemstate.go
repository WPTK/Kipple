package store

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
)

// The functions here are the only paths that change read and starred state.
// They take a transaction and no client or stats argument, so they cannot
// record reading stats (design §8, structural rule 1).

// StateResult reports what a state change did.
type StateResult struct {
	// Changed are the item ids whose flag flipped (including restored ones).
	Changed []int64
	// Restored are ids that came back from the retention ledger.
	Restored []int64
	// LedgerRead are trimmed-ledger ids a scope mark flipped to read. They are not
	// items, so they are not in Changed; a client keeps them for undo
	// (UnreadLedger), since the Reader API still reports the ledger.
	LedgerRead []int64
	// MadeUnread are the ids among Changed that an un-mute (DeleteFilter, unmute=unread) turned
	// back to unread; the rest keep the read state they had before the mute.
	MadeUnread []int64
	// Kept are the ids an undo (UndoMarkRead, UndoUnstar) left as they were: muted since, or trimmed since.
	Kept []int64
}

// jsonText is the one way this package encodes a value for a JSON column or a
// json_each() argument. It returns the marshal error: a value that cannot be
// encoded must fail the write with that error, not be stored as "" and trip the
// json_valid CHECK with a confusing constraint failure.
func jsonText(v any) (string, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return "", fmt.Errorf("store: encode json: %w", err)
	}
	return string(b), nil
}

// optJSON is jsonText for a nullable column: NULL (nil) when empty is true.
func optJSON(v any, empty bool) (any, error) {
	if empty {
		return nil, nil
	}
	return jsonText(v)
}

func idsJSON(ids []int64) (string, error) { return jsonText(ids) }

// scanIDs drains and closes rows of (id, feed_id) before the next statement.
func scanIDs(rows *sql.Rows) ([]int64, error) {
	defer rows.Close()
	var out []int64
	for rows.Next() {
		var id, feed int64
		if err := rows.Scan(&id, &feed); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// queryIDs runs a query that selects one integer column (scanIDs reads (id, feed_id) pairs).
func queryIDs(ctx context.Context, q Querier, query string, args ...any) ([]int64, error) {
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []int64
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// SetRead marks ids read or unread (design §6.7, §5). Unknown ids are ignored.
// Marking read also updates the retention ledger; marking unread restores a
// trimmed item from its stub when one exists, else clears the ledger flag.
// The WHERE guards make replays no-ops.
func SetRead(ctx context.Context, tx *sql.Tx, ids []int64, read bool, now int64) (StateResult, error) {
	return setRead(ctx, tx, ids, read, now, false)
}

// UndoMarkRead is the web app's undo of a mark read: SetRead(false) on the stored articles, except that one muted
// since stays muted and read (Kept lists those). An undo reverses what the person did and never un-mutes
// (design §7.11). It leaves the retention ledger alone: a trimmed row keeps no mute, so restoring one could bring
// back an article a filter muted before it was trimmed. An article trimmed since is in Kept too.
func UndoMarkRead(ctx context.Context, tx *sql.Tx, ids []int64, now int64) (StateResult, error) {
	return setRead(ctx, tx, ids, false, now, true)
}

// undoWhere is the extra condition of an undo's UPDATE: it leaves muted articles alone.
func undoWhere(undo bool) string {
	if undo {
		return " AND muted_by IS NULL"
	}
	return ""
}

// kept lists the ids an undo left as they were: every one that is not a stored, unmuted article (muted since, or
// trimmed since, which the undo does not restore).
func kept(ctx context.Context, tx *sql.Tx, js string) ([]int64, error) {
	return queryIDs(ctx, tx, `SELECT value FROM json_each(?1)
		WHERE value NOT IN (SELECT id FROM items WHERE id IN (SELECT value FROM json_each(?1)) AND muted_by IS NULL) ORDER BY value`, js)
}

func setRead(ctx context.Context, tx *sql.Tx, ids []int64, read bool, now int64, undo bool) (StateResult, error) {
	var res StateResult
	if len(ids) == 0 {
		return res, nil
	}
	js, err := idsJSON(ids)
	if err != nil {
		return res, err
	}
	if read {
		rows, err := tx.QueryContext(ctx, `UPDATE items SET read = 1, read_at = ?1, state_changed_at = ?1
			WHERE id IN (SELECT value FROM json_each(?2)) AND read = 0 RETURNING id, feed_id`, now, js)
		if err != nil {
			return res, err
		}
		if res.Changed, err = scanIDs(rows); err != nil {
			return res, err
		}
		_, err = tx.ExecContext(ctx, `UPDATE trimmed_items SET read = 1
			WHERE id IN (SELECT value FROM json_each(?1)) AND read = 0`, js)
		return res, err
	}
	// Marking unread is also the un-mute: muted_by is cleared in the same UPDATE (design 5.2a).
	rows, err := tx.QueryContext(ctx, `UPDATE items SET read = 0, read_at = NULL, muted_by = NULL, muted_was_read = NULL, state_changed_at = ?2
		WHERE id IN (SELECT value FROM json_each(?1)) AND (read = 1 OR muted_by IS NOT NULL)`+undoWhere(undo)+` RETURNING id, feed_id`, js, now)
	if err != nil {
		return res, err
	}
	if res.Changed, err = scanIDs(rows); err != nil {
		return res, err
	}
	if undo {
		res.Kept, err = kept(ctx, tx, js)
		return res, err
	}
	restored, err := restoreTrimmed(ctx, tx, ids, "unread", now, now)
	if err != nil {
		return res, err
	}
	res.Restored = restored
	res.Changed = append(res.Changed, restored...)
	// Ledger ids with no stub: only the flag can change.
	_, err = tx.ExecContext(ctx, `UPDATE trimmed_items SET read = 0
		WHERE id IN (SELECT value FROM json_each(?1)) AND read = 1`, js)
	return res, err
}

// SetStarred stars or unstars ids. Starring a trimmed id restores it from its
// stub (a ledger id without a stub cannot be starred and is ignored).
func SetStarred(ctx context.Context, tx *sql.Tx, ids []int64, starred bool, now int64) (StateResult, error) {
	return SetStarredAt(ctx, tx, ids, starred, now, now)
}

// SetStarredAt is SetStarred with the star time (starred_at, and the restore time of a restored
// item) given apart from now, for a client queue that replays a star made offline. state_changed_at
// is always now, when the server applied the change: that is what a sync app passing ot has missed.
func SetStarredAt(ctx context.Context, tx *sql.Tx, ids []int64, starred bool, at, now int64) (StateResult, error) {
	return setStarred(ctx, tx, ids, starred, at, now, false)
}

// UndoUnstar is the web app's undo of an unstar: SetStarred(true) on the stored articles, except that one muted since
// stays muted and unstarred (Kept lists those, with any trimmed since), since a star is also the un-mute (design §7.11). Like
// UndoMarkRead it restores nothing from the retention ledger.
func UndoUnstar(ctx context.Context, tx *sql.Tx, ids []int64, at, now int64) (StateResult, error) {
	return setStarred(ctx, tx, ids, true, at, now, true)
}

func setStarred(ctx context.Context, tx *sql.Tx, ids []int64, starred bool, at, now int64, undo bool) (StateResult, error) {
	var res StateResult
	if len(ids) == 0 {
		return res, nil
	}
	js, err := idsJSON(ids)
	if err != nil {
		return res, err
	}
	if !starred {
		rows, err := tx.QueryContext(ctx, `UPDATE items SET starred = 0, starred_at = NULL, state_changed_at = ?2
			WHERE id IN (SELECT value FROM json_each(?1)) AND starred = 1 RETURNING id, feed_id`, js, now)
		if err != nil {
			return res, err
		}
		res.Changed, err = scanIDs(rows)
		return res, err
	}
	// A manual star also un-mutes (star beats mute); the item stays read.
	rows, err := tx.QueryContext(ctx, `UPDATE items SET starred = 1, starred_at = ?1, state_changed_at = ?3, muted_by = NULL, muted_was_read = NULL
		WHERE id IN (SELECT value FROM json_each(?2)) AND (starred = 0 OR muted_by IS NOT NULL)`+undoWhere(undo)+` RETURNING id, feed_id`, at, js, now)
	if err != nil {
		return res, err
	}
	if res.Changed, err = scanIDs(rows); err != nil {
		return res, err
	}
	if undo {
		res.Kept, err = kept(ctx, tx, js)
		return res, err
	}
	restored, err := restoreTrimmed(ctx, tx, ids, "star", at, now)
	if err != nil {
		return res, err
	}
	res.Restored = restored
	res.Changed = append(res.Changed, restored...)
	return res, nil
}

// restoreTrimmed puts trimmed items that still have a restore stub back into
// items and item_content with their original id, uid and sort_at (design §5).
// Only ledger rows trimmed within retention.restore_days qualify: the nightly
// purge deletes older stubs, but until it runs a stub can outlive the window,
// and a restore must not depend on when the purge last ran. mode is "star" or
// "unread". now stamps starred_at (a replayed star passes the time it was made); changedAt is the real
// time of the change: it decides the restore window, so a star replayed late cannot reach a stub the
// window has already closed on, and it is the state_changed_at and read_at of the restored rows. It returns the ids actually restored (inserted into items).
func restoreTrimmed(ctx context.Context, tx *sql.Tx, ids []int64, mode string, now, changedAt int64) ([]int64, error) {
	if mode != "star" && mode != "unread" {
		return nil, fmt.Errorf("store: restore mode %q", mode)
	}
	js, err := idsJSON(ids)
	if err != nil {
		return nil, err
	}
	set, err := LoadFetchSettingsErr(ctx, tx)
	if err != nil {
		return nil, fmt.Errorf("restore: settings: %w", err)
	}
	cutoff := changedAt - int64(set.RestoreDays)*86400
	rows, err := tx.QueryContext(ctx, `SELECT t.id, t.feed_id FROM trimmed_items t JOIN trimmed_content c ON c.id = t.id
		WHERE t.id IN (SELECT value FROM json_each(?1)) AND t.trimmed_at >= ?2`, js, cutoff)
	if err != nil {
		return nil, err
	}
	restorable, err := scanIDs(rows)
	if err != nil || len(restorable) == 0 {
		return nil, err
	}
	rjs, err := idsJSON(restorable)
	if err != nil {
		return nil, err
	}
	rows, err = tx.QueryContext(ctx, `INSERT INTO items (id, feed_id, uid, read, starred, read_at, starred_at, state_changed_at, retain_until, fulltext_mode,
		                   published_at, updated_at, sort_at, word_count, content_hash, text_hash,
		                   url, title, author, image_url, origin_title)
		  SELECT t.id, t.feed_id, t.uid,
		         CASE WHEN ?1 = 'unread' THEN 0 ELSE t.read END,
		         CASE WHEN ?1 = 'star' THEN 1 ELSE 0 END,
		         CASE WHEN ?1 = 'unread' THEN NULL WHEN t.read = 1 THEN ?4 END,
		         CASE WHEN ?1 = 'star' THEN ?2 END,
		         ?4,
		         CASE WHEN ?1 = 'unread' THEN ?2 + 7*86400 END,
		         c.fulltext_mode, c.published_at, c.updated_at, c.sort_at, c.word_count, c.content_hash, c.text_hash,
		         c.url, c.title, c.author, c.image_url, c.origin_title
		  FROM trimmed_items t JOIN trimmed_content c ON c.id = t.id
		  WHERE t.id IN (SELECT value FROM json_each(?3))
		ON CONFLICT DO NOTHING RETURNING id, feed_id`, mode, now, rjs, changedAt)
	if err != nil {
		return nil, fmt.Errorf("store: restore trimmed: %w", err)
	}
	inserted, err := scanIDs(rows)
	if err != nil {
		return nil, fmt.Errorf("store: restore trimmed: %w", err)
	}
	stmts := []string{
		`INSERT INTO item_content (item_id, content_html, content_text, enclosures_json, categories_json)
		  SELECT c.id, c.content_html, c.content_text, c.enclosures_json, c.categories_json FROM trimmed_content c
		  WHERE c.id IN (SELECT value FROM json_each(?3)) AND EXISTS (SELECT 1 FROM items i WHERE i.id = c.id)
		ON CONFLICT DO NOTHING`,
		`DELETE FROM trimmed_items WHERE id IN (SELECT value FROM json_each(?3)) AND id IN (SELECT id FROM items)`,
	}
	for _, s := range stmts {
		if _, err := tx.ExecContext(ctx, s, mode, now, rjs); err != nil {
			return nil, fmt.Errorf("store: restore trimmed: %w", err)
		}
	}
	return inserted, nil
}

// RestoreParts splits the ids of an edit that can bring trimmed articles back (a star, a mark unread) into the
// transactions to make it in: each ends with the id at which what comes back reaches batchText. An article counts as when
// it went, with its title and author, which the search index takes too, and leftBehindRow for its row.
func (d *DB) RestoreParts(ctx context.Context, ids []int64) (parts [][]int64, err error) {
	js, err := idsJSON(ids)
	if err != nil {
		return nil, err
	}
	rows, err := d.reader.QueryContext(ctx, `SELECT COALESCE(`+articleTextSQL+` + octet_length(c.title) + octet_length(c.author) + ?2, 0)
		FROM json_each(?1) j LEFT JOIN trimmed_content c ON c.id = j.value ORDER BY j.key`, js, leftBehindRow)
	if err != nil {
		return nil, fmt.Errorf("store: restore parts: %w", err)
	}
	defer rows.Close()
	from, text := 0, 0
	for i := 0; rows.Next(); i++ {
		var n int
		if err := rows.Scan(&n); err != nil {
			return nil, fmt.Errorf("store: restore parts: %w", err)
		}
		if text += n; text >= batchText {
			parts = append(parts, ids[from:i+1])
			from, text = i+1, 0
		}
	}
	if from < len(ids) {
		parts = append(parts, ids[from:])
	}
	return parts, rows.Err()
}

// MarkScope selects what MarkAllReadBatched (the Reader API) or MarkScopeRead and MarkLongScope (the web app) touch. The
// zero value is every item. Each side has a folder scope of its own and refuses the other's.
type MarkScope struct {
	FeedID int64
	// FolderID is a Reader API label: the folder's own feeds (inFolderSQL). MarkAllReadBatched only.
	FolderID int64
	// FolderTreeID is the web app's folder scope: the folder and its subfolders (inFolderTreeSQL).
	// MarkScopeRead and MarkLongScope only.
	FolderTreeID int64
	Starred      bool // starred items only; the ledger is skipped (starred items are never in it)
	Muted        bool // muted items only (view=muted); the ledger is skipped
	// HoldCut > 0 leaves out items held back from the Reader API (HeldSQL): a client
	// cannot have seen them, so its mark-all must not read them.
	HoldCut int64
	// HoldPending is DB.HoldPending() taken when HoldCut is set; empty means nothing is pending.
	HoldPending string
}

// MarkAllBatch bounds the rows one batch of a mark-all-read changes in each table, so a write
// transaction stays short (as AutoReadBatch and trimBatch).
const MarkAllBatch = 2000

// MarkAllReadBatched marks unread items with id <= maxID read inside scope, and the matching ledger rows
// (design §6.8), in batches of at most MarkAllBatch rows per table, each its own
// transaction behind the commit gate (like a retention trim), so the writer is never held for the
// whole scope and fetch commits interleave. It returns the number of items changed. The cutoff is
// fixed before the first batch and clamped to the highest committed id (ids are allocated inside the
// commit transaction, so nothing committed later is at or below it), which makes the result the same
// as one transaction. Every batch is durable: when one fails the earlier ones stay committed and the
// count so far is returned with the error.
func (d *DB) MarkAllReadBatched(ctx context.Context, scope MarkScope, maxID, now int64) (int64, error) {
	top, err := d.MaxCommittedID(ctx)
	if err != nil {
		return 0, err
	}
	return d.markAllReadBatched(ctx, scope, maxID, top, now, nil)
}

// markAllReadBatched is MarkAllReadBatched with the committed maximum id given; between, when set, runs
// after each batch that left more to do.
func (d *DB) markAllReadBatched(ctx context.Context, scope MarkScope, maxID, top, now int64, between func()) (int64, error) {
	maxID = min(maxID, top)
	var total int64
	for {
		var more bool
		n, err := d.batch(ctx, func(ctx context.Context, tx *sql.Tx) (int64, error) {
			var n int64
			var err error
			n, more, err = markAllReadBatch(ctx, tx, scope, maxID, now, MarkAllBatch)
			return n, err
		})
		if err != nil {
			return total, err // a failed batch rolled back: its rows are not counted
		}
		total += n
		if !more {
			return total, nil
		}
		if between != nil {
			between()
		}
	}
}

// markAllSQL builds the two statements of a mark-all-read batch and their arguments. fulltextAll is
// the fetch.fulltext_all setting, which HeldSQL needs when the scope has a HoldCut. The ledger
// statement is "" for a starred scope (starred items are never in the ledger).
func markAllSQL(scope MarkScope, fulltextAll bool, maxID, now int64, limit int) (itemSQL string, itemArgs []any, ledgerSQL string, ledgerArgs []any, err error) {
	if scope.FolderTreeID != 0 {
		return "", nil, "", nil, errors.New("store: MarkAllReadBatched takes a label's FolderID, not the web app's FolderTreeID")
	}
	where, feedWhere := "", ""
	args := []any{sql.Named("ts", maxID), sql.Named("now", now), sql.Named("batch", limit)}
	switch {
	case scope.FeedID != 0:
		feedWhere = " AND feed_id = :feed"
		args = append(args, sql.Named("feed", scope.FeedID))
	case scope.FolderID != 0:
		feedWhere = " AND " + inFolderSQL("feed_id", ":folder")
		args = append(args, sql.Named("folder", scope.FolderID))
	case scope.Starred:
		where = " AND starred = 1"
	}
	if !scope.Starred {
		// A feed being deleted is out of the streams and unread-count the client saw (a starred scope keeps
		// its items, which move to the archive feed).
		feedWhere += " AND " + notDeletingItemSQL
	}
	itemArgs, held := args, ""
	if scope.HoldCut > 0 {
		held = " AND NOT " + HeldSQL(fulltextAll)
		itemArgs = append(append([]any{}, args...), sql.Named("hold_cut", scope.HoldCut), sql.Named("pending", cmp.Or(scope.HoldPending, "[]")))
	}
	itemSQL = "UPDATE items SET read = 1, read_at = :now, state_changed_at = :now WHERE id IN (SELECT id FROM items WHERE read = 0 AND id <= :ts" + where + feedWhere + held + " LIMIT :batch)"
	if !scope.Starred {
		ledgerSQL = "UPDATE trimmed_items SET read = 1 WHERE id IN (SELECT id FROM trimmed_items WHERE read = 0 AND id <= :ts" + feedWhere + " LIMIT :batch)"
	}
	return itemSQL, itemArgs, ledgerSQL, args, nil
}

// markAllReadBatch marks at most limit unread items, and at most limit ledger rows (which ones is up to the planner).
// more is true when either table may hold more.
func markAllReadBatch(ctx context.Context, tx *sql.Tx, scope MarkScope, maxID, now int64, limit int) (n int64, more bool, err error) {
	all := false
	if scope.HoldCut > 0 {
		if all, err = txFulltextAll(ctx, tx); err != nil {
			return 0, false, err
		}
	}
	itemSQL, itemArgs, ledgerSQL, ledgerArgs, err := markAllSQL(scope, all, maxID, now, limit)
	if err != nil {
		return 0, false, err
	}
	res, err := tx.ExecContext(ctx, itemSQL, itemArgs...)
	if err != nil {
		return 0, false, err
	}
	if n, err = res.RowsAffected(); err != nil {
		return 0, false, err
	}
	more = n == int64(limit)
	if ledgerSQL != "" {
		res, err = tx.ExecContext(ctx, ledgerSQL, ledgerArgs...)
		if err != nil {
			return n, false, err
		}
		ln, err := res.RowsAffected()
		if err != nil {
			return n, false, err
		}
		more = more || ln == int64(limit)
	}
	return n, more, nil
}

// MaxCommittedID is the highest committed item or ledger id, read on the
// reader pool (never the allocator, which can be ahead of visible rows). It is
// the default mark-all-as-read cutoff.
func (d *DB) MaxCommittedID(ctx context.Context) (int64, error) {
	var id int64
	err := d.reader.QueryRowContext(ctx, `SELECT max(COALESCE((SELECT max(id) FROM items), 0),
		COALESCE((SELECT max(id) FROM trimmed_items), 0))`).Scan(&id)
	return id, err
}

// UnreadLedger flips ledger rows back to unread without restoring any stub: the
// undo of a bulk mark-read, whose ledger rows were only ever flag-flipped.
// Live items are untouched. It returns the ids that changed.
func UnreadLedger(ctx context.Context, tx *sql.Tx, ids []int64) ([]int64, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	js, err := idsJSON(ids)
	if err != nil {
		return nil, err
	}
	rows, err := tx.QueryContext(ctx, `UPDATE trimmed_items SET read = 0
		WHERE id IN (SELECT value FROM json_each(?1)) AND read = 1
		  AND id NOT IN (SELECT id FROM items) RETURNING id, feed_id`, js)
	if err != nil {
		return nil, err
	}
	return scanIDs(rows)
}
