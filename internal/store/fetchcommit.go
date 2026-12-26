package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/WPTK/kipple/internal/feedurl"
	"github.com/WPTK/kipple/internal/fetch"
)

const (
	chunkThreshold = 500 // a fetch with more items than this is committed in chunks
	chunkSize      = 250
)

// maxSearchText is the most of an article's text that is stored, which is the text search looks in: a novel is as long.
// The search index keeps every different word of an article in memory until it has the whole article, outside the memory
// the collector counts.
const maxSearchText = 512 << 10

// searchText is as much of an article's text as is stored.
func searchText(s string) string {
	if len(s) <= maxSearchText {
		return s
	}
	n := maxSearchText
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

// CommitInfo summarizes one committed fetch.
type CommitInfo struct {
	// New counts NewIDs: the new items the feed still has. One that this fetch's own trim removed was never in a
	// list, so it is in Trimmed only (its fetch_log row keeps the number inserted).
	New     int
	Updated int
	Trimmed int64
	NewIDs  []int64 // ascending; muted ones included
	// MutedIDs are the new items a mute rule muted (already read, never queued for
	// full text, left out of the fetch.done new_item_ids). Muted, MarkedRead and Starred
	// count what the filters did to this fetch's new items (a match counts only when its
	// action took effect).
	MutedIDs   []int64
	Muted      int
	MarkedRead int
	Starred    int
	// Held maps the uid to the id of every inserted item that was in
	// res.HoldUIDs and not muted: each is marked pending (MarkFulltextPending)
	// from before its transaction committed. The caller owns the marks: it queues
	// the items for extraction or clears them. Only chunks that committed count.
	Held map[string]int64
	// Migrated is set when the commit rewrote feeds.url (design §4.7).
	Migrated bool
	// Retitled is set when the feed's display name (feedTitleSQL) changed: the first fetch naming a
	// new feed, or the feed renaming itself while it has no custom name.
	Retitled bool
	// TrimPending is set when the retention trim filled its bounded batch and the batches that finish it in
	// the commit stopped early, so the feed may still hold more than its cap; the scheduler queues a trim job for it.
	TrimPending bool
	// Stale is set when the feed's URL changed under the fetch and nothing (or,
	// for a chunked commit, only the chunks before the change) was
	// written.
	Stale bool
	// URL is the feed's URL after the commit ("" when nothing was written).
	URL string
	// MergedInto is set by CommitDiscovered when another feed already has the discovered URL: this
	// feed (never fetched successfully, so it held no items) was removed instead of becoming a
	// duplicate. Migrated is set with it.
	MergedInto int64
}

type commitState struct {
	migrated bool
	retitled bool
	before   int // items in the feed before the fetch
	// countsArrivals is set when the URL has had a successful fetch: the commit's unread new items are counted
	// in feed_daily_new (unreadNew). A subscription's first document, or the first after a URL edit, counts none.
	countsArrivals bool
	firstNewID     int64 // first id the whole commit inserted (maxInt64 until it inserts one)
	// chunkFirstID is the first id the current chunk inserted (maxInt64 until it inserts one).
	chunkFirstID int64
	firstID      int64
	lastID       int64
	newIDs       []int64
	unreadNew    []int64 // new ids counted in feed_daily_new (see addFeedDailyNew)
	day          string  // the local date the commit counts them on, fixed by the first chunk that adds items
	updated      int
	rekeyed      int
	initRead     int
	seenTomb     int
	trimmed      int64
	trimMore     bool // the trim filled its batch: more may be left to trim
	notes        []string
	mutedIDs     []int64
	held         []heldItem // marked pending, in insert order
	fMarked      int
	fStarred     int
	keep         bool
	begun        bool
	stale        bool            // the feed's URL changed under the fetch; nothing was written
	url          string          // the feed's URL as this commit leaves it
	docUIDs      map[string]bool // the document's keys, built by the first chunk that carries a row (carryOtherKeys)
	hasTomb      bool            // the feed has a tombstone; read only when it had no items before the fetch
	adopted      map[int64]bool  // rows found under a legacy key in this commit (carryOtherKeys); never re-keyed
	tombUsed     map[string]bool // tombstones that kept an entry out under a legacy key in this commit, across chunks
	legacy       int             // rows found under a legacy key
	refused      int             // entries a row under a legacy key was found for, but not taken
	rekeyKeys    map[string]int  // for a re-key in several chunks: how many new entries of the document have an address (rekey)
}

type heldItem struct {
	uid string
	id  int64
}

// neverShownFrom is the one rule for "was this item shown", read by the last chunk's trim (the trimmed-unread notice)
// and by the read rate's correction (dropTrimmedDailyNew): the ids from it on were never listed. When the commit
// counts its arrivals (the URL has had a successful fetch) that is the last chunk's first id, since an earlier chunk
// had committed, so been listed and openable, before the trim. A commit that counts none (a subscription's first
// document, or the first one after a URL edit) is a backlog nobody was shown, so all of it is hidden.
func (st *commitState) neverShownFrom() int64 {
	if st.countsArrivals {
		return st.chunkFirstID
	}
	return st.firstNewID
}

func (st *commitState) note(s string, keep bool) {
	st.notes = append(st.notes, s)
	st.keep = st.keep || keep
}

// noteAddress is an address as a note holds it: one word of plain ASCII. The notes of a fetch are joined with "; " and told
// apart by their codes, and the query of a stored address can have spaces.
func noteAddress(address string) string {
	var b strings.Builder
	for i := range len(address) {
		if c := address[i]; c > ' ' && c < 0x7F {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

// DefaultCommitTimeout bounds each chunk's transaction (gate wait included).
const DefaultCommitTimeout = 10 * time.Second

// CommitFetch applies a successful fetch (ok, unchanged or not_modified) in
// one transaction: items, retention trim, feed bookkeeping, fetch_log
// (design §4.8). More than 500 items are committed in chunks of 250, and a
// document of long texts in chunks of batchText (inChunks), the gate
// taken and released per chunk, with the trim and bookkeeping in the last one.
//
// Each chunk gets its own DefaultCommitTimeout; ctx should carry no deadline of
// its own (only cancellation). On a failed chunk the error comes back together
// with the CommitInfo of the chunks that did commit: those items are durable,
// so callers must still report them.
func (d *DB) CommitFetch(ctx context.Context, res *fetch.Result) (CommitInfo, error) {
	return d.CommitFetchTimeout(ctx, res, DefaultCommitTimeout)
}

// CommitFetchTimeout is CommitFetch with an explicit per-chunk deadline.
func (d *DB) CommitFetchTimeout(ctx context.Context, res *fetch.Result, perChunk time.Duration) (CommitInfo, error) {
	began := d.clock.Now().Unix()
	var items []fetch.Item
	if res.Outcome == fetch.OutcomeOK && res.Feed != nil {
		items = oldestFirst(res.Feed.Items)
	}
	chunks := [][]fetch.Item{items}
	if len(items) > 0 {
		cctx, cancel := context.WithTimeout(ctx, perChunk)
		defer cancel()
		work, err := d.indexWork(cctx, res.Snap.ID, items)
		if err != nil {
			return CommitInfo{}, fmt.Errorf("store: commit fetch of feed %d: %w", res.Snap.ID, err)
		}
		chunks = inChunks(items, work, res.Snap.RekeyPending)
	}

	st := &commitState{firstNewID: maxInt64, chunkFirstID: maxInt64, countsArrivals: res.Snap.URLSucceeded}
	defer func() {
		if v := recover(); v != nil {
			// A panic in a chunk skips the error path below (WithWrite has no
			// recover; its context's cancel rolls the transaction back) and the
			// caller gets no CommitInfo, so it can neither queue nor clear these
			// marks: drop every one this commit set, the committed chunks'
			// included (their items are then left to on-demand extraction, as on
			// a commit error), and let the panic reach the scheduler's recover.
			for _, h := range st.held {
				d.ClearFulltextPending(h.id)
			}
			panic(v)
		}
	}()
	info := func() CommitInfo {
		var held map[string]int64
		if len(st.held) > 0 {
			held = make(map[string]int64, len(st.held))
			for _, h := range st.held {
				held[h.uid] = h.id
			}
		}
		url := st.url
		if !st.begun {
			url = ""
		}
		return CommitInfo{New: len(st.newIDs), Updated: st.updated, Trimmed: st.trimmed, NewIDs: st.newIDs, Migrated: st.migrated, Retitled: st.retitled, Stale: st.stale, TrimPending: st.trimMore,
			MutedIDs: st.mutedIDs, Muted: len(st.mutedIDs), MarkedRead: st.fMarked, Starred: st.fStarred, Held: held,
			URL: url}
	}
	for i, ch := range chunks {
		last := i == len(chunks)-1
		if err := d.commitChunk(ctx, res, ch, last, st, perChunk); err != nil {
			return info(), fmt.Errorf("store: commit fetch of feed %d (chunk %d/%d): %w", res.Snap.ID, i+1, len(chunks), err)
		}
		if st.stale {
			break // the URL changed under the fetch: stop here and report what did commit
		}
	}
	if st.trimmed > 0 {
		if err := d.capLeftBehind(ctx, res.Snap.ID, began, st.trimmed); err != nil {
			// The fetch is committed; a later trim looks again.
			d.log.Warn("store: limit on a feed's removed articles not applied, a later trim tries again", "feed", res.Snap.ID, "err", err)
		}
	}
	if st.trimMore && !st.stale {
		// The commit trimmed one batch and more is over the cap: finish it here, in batches of their own like
		// the chunks, with this commit's boundary, which a trim job knows nothing of. A batch that fails leaves
		// it pending (CommitInfo.TrimPending) for the scheduler's trim job.
		n, more, err := d.trimBacklog(ctx, res.Snap.ID, fetch.TriggerRetention, TrimBudget{PerBatch: perChunk}, st.neverShownFrom())
		st.trimmed += n
		st.trimMore = more || err != nil
		// What the batches removed is read from the items themselves, so this is right however far they got.
		cctx, cancel := context.WithTimeout(ctx, perChunk)
		defer cancel()
		if cerr := d.gated(cctx, func(ctx context.Context, tx *sql.Tx) error {
			return dropTrimmedDailyNew(ctx, tx, res.Snap.ID, st, st.neverShownFrom())
		}); cerr != nil {
			// The fetch is committed; only the read rate keeps a few never-shown items, as a trim job would leave them.
			d.log.Warn("store: read rate correction after trim", "feed", res.Snap.ID, "err", cerr)
		}
	}
	if st.trimmed > 0 && len(st.newIDs) > 0 {
		cctx, cancel := context.WithTimeout(ctx, perChunk)
		defer cancel()
		if err := d.dropTrimmedNew(cctx, st); err != nil {
			// The fetch is committed; only its count of new items has the trimmed ones in it.
			d.log.Warn("store: new items after trim", "feed", res.Snap.ID, "err", err)
		}
	}
	return info(), nil
}

// indexWork is, for each item of a fetch, the bytes of text its commit puts into the search index and takes out of it:
// the item's own if it is new or has changed, and those of the article it replaces, which can be long when it is short.
// It is an estimate: an item that was trimmed counts as a new one, and an article a 1.x release stored under a key of that
// release is not looked for.
func (d *DB) indexWork(ctx context.Context, feedID int64, items []fetch.Item) ([]int, error) {
	keys := make([]string, 0, len(items))
	for i := range items {
		keys = append(keys, items[i].UID)
		if items[i].AltUID != "" {
			keys = append(keys, items[i].AltUID)
		}
	}
	b, err := jsonText(keys)
	if err != nil {
		return nil, err
	}
	rows, err := d.reader.QueryContext(ctx, `WITH u(uid) AS MATERIALIZED (SELECT value FROM json_each(?2))
		SELECT i.uid, i.content_hash, octet_length(c.content_text) + `+titleTextSQL+` FROM items i CROSS JOIN item_content c ON c.item_id = i.id
		WHERE i.feed_id = ?1 AND i.uid IN (SELECT uid FROM u)`, feedID, b)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type storedText struct {
		hash string
		size int
	}
	stored := map[string]storedText{}
	for rows.Next() {
		var uid string
		var s storedText
		if err := rows.Scan(&uid, &s.hash, &s.size); err != nil {
			return nil, err
		}
		stored[uid] = s
	}
	work := make([]int, len(items))
	for i := range items {
		it := &items[i]
		if old := stored[it.UID]; old.hash != it.ContentHash {
			work[i] = len(it.ContentText) + len(it.Title) + len(it.Author) + old.size + stored[it.AltUID].size
		}
	}
	return work, rows.Err()
}

// inChunks splits the items of a fetch into the transactions they are committed in: one up to chunkThreshold items, and
// for a re-key however many, else chunkSize in each, and either way a chunk ends with the item at which its work
// (indexWork) reaches batchText.
func inChunks(items []fetch.Item, work []int, rekey bool) [][]fetch.Item {
	size := chunkThreshold
	if rekey {
		size = len(items)
	} else if len(items) > chunkThreshold {
		size = chunkSize
	}
	var chunks [][]fetch.Item
	from, text := 0, 0
	for i := range items {
		if i-from == size || text >= batchText {
			chunks = append(chunks, items[from:i])
			from, text = i, 0
		}
		text += work[i]
	}
	return append(chunks, items[from:])
}

// dropTrimmedNew takes the items the trim removed out of the new ones the commit reports.
func (d *DB) dropTrimmedNew(ctx context.Context, st *commitState) error {
	b, err := jsonText(st.newIDs)
	if err != nil {
		return err
	}
	kept, err := queryIDs(ctx, d.reader, `SELECT j.value FROM json_each(?) j CROSS JOIN items i ON i.id = j.value`, b)
	if err != nil {
		return err
	}
	has := make(map[int64]bool, len(kept))
	for _, id := range kept {
		has[id] = true
	}
	gone := func(id int64) bool { return !has[id] }
	st.newIDs = slices.DeleteFunc(st.newIDs, gone)
	st.mutedIDs = slices.DeleteFunc(st.mutedIDs, gone)
	return nil
}

// commitChunkTestHook, when set (tests only), runs at the end of each chunk's
// transaction, before it commits.
var commitChunkTestHook func()

// commitChunk runs one chunk under its own bounded context.
//
// The filter rules are evaluated for the chunk's new items first, on the reader and
// outside the gate (preEvaluate); the transaction only applies those results.
func (d *DB) commitChunk(ctx context.Context, res *fetch.Result, ch []fetch.Item, last bool, st *commitState, perChunk time.Duration) error {
	var pre *preEval
	if !d.testNoPreEval {
		pre = d.preEvaluate(ctx, res, ch)
	}
	if h := d.testAfterPreEval; h != nil {
		h()
	}
	cctx, cancel := context.WithTimeout(ctx, perChunk)
	defer cancel()
	release, err := d.AcquireGate(cctx)
	if err != nil {
		return err
	}
	defer release()
	saved := *st
	err = d.WithWrite(cctx, func(ctx context.Context, tx *sql.Tx) error {
		if err := d.commitTx(ctx, tx, res, ch, last, st, pre); err != nil {
			return err
		}
		if commitChunkTestHook != nil {
			commitChunkTestHook()
		}
		return nil
	})
	if err != nil {
		// The transaction rolled back: its items never became visible, so drop
		// their pending marks, and forget what it collected.
		for _, h := range st.held[len(saved.held):] {
			d.ClearFulltextPending(h.id)
		}
		*st = saved
	}
	return err
}

// oldestFirst orders items by published ascending, ties by reverse document
// order; items without a date sort last (they are stamped with crawl time).
func oldestFirst(in []fetch.Item) []fetch.Item {
	idx := make([]int, len(in))
	for i := range idx {
		idx[i] = i
	}
	sort.SliceStable(idx, func(a, b int) bool {
		ia, ib := idx[a], idx[b]
		pa, pb := in[ia].Published, in[ib].Published
		switch {
		case pa == nil && pb == nil:
			return ia > ib
		case pa == nil:
			return false
		case pb == nil:
			return true
		case pa.Equal(*pb):
			return ia > ib
		}
		return pa.Before(*pb)
	})
	out := make([]fetch.Item, len(in))
	for i, j := range idx {
		out[i] = in[j]
	}
	return out
}

// existingRow is a stored article as the commit compares it with an entry. Of a text longer than the fetch keeps now,
// which older releases stored, it has no more than makes it differ from every one kept.
type existingRow struct {
	id                    int64
	contentHash, textHash string
	title, author, url    string
	imageURL              string
	wordCount             int
}

// existingCols are the columns of items for one, and storedWordsSQL and storedAddressSQL the part of a text it has.
var existingCols = "id, uid, content_hash, text_hash, " + storedWordsSQL("title") + ", " + storedWordsSQL("author") + ", " +
	storedAddressSQL("url") + ", COALESCE(" + storedAddressSQL("image_url") + ", ''), word_count"

func storedWordsSQL(col string) string {
	return cutSQL(col, fetch.MaxWords+1)
}
func storedAddressSQL(col string) string {
	return fmt.Sprintf("substr(%s, 1, %d)", col, feedurl.MaxLen+1)
}

// sameTitle and sameAddress compare a stored row (existingRow) with an entry. Of an address that was left out for its
// length only that is known, of the entry and of the row: it has none, or one as long from an older release. So the title
// stands for it: without that, one article would take the place, and the star, of another.
func sameTitle(it *fetch.Item, title string) bool { return fetch.CutWords(title) == it.Title }

func sameAddress(it *fetch.Item, url, title string) bool {
	if it.URLLeftOut {
		return (url == "" || len(url) > feedurl.MaxLen) && sameTitle(it, title)
	}
	return it.URL != "" && url == it.URL
}

func (d *DB) commitTx(ctx context.Context, tx *sql.Tx, res *fetch.Result, items []fetch.Item, last bool, st *commitState, pre *preEval) error {
	feedID := res.Snap.ID
	now := d.clock.Now().Unix()
	st.chunkFirstID = maxInt64
	// A URL edit that landed while this fetch was in flight makes its result
	// stale: the validators, redirect state and schedule belong to the old URL.
	// Drop this chunk and every later one (the trim, the bookkeeping and the log
	// row with them) and leave the feed row as PATCH set it. The check is per
	// chunk, so a URL edit that lands between chunks of a large fetch leaves the
	// earlier chunks' items durable; CommitInfo.Stale is set and NewIDs/New list
	// exactly what did commit, which callers use (the scheduler still queues
	// full-text extraction for those items).
	var curURL string
	if err := tx.QueryRowContext(ctx, "SELECT url FROM feeds WHERE id = ?", feedID).Scan(&curURL); err != nil {
		return err
	}
	if curURL != res.Snap.URL {
		st.stale = true
		return nil
	}
	first := !st.begun
	st.begun = true
	st.url = curURL

	if first {
		if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM items WHERE feed_id = ?", feedID).Scan(&st.before); err != nil {
			return err
		}
		if st.before == 0 {
			// A feed whose every row was trimmed still has their tombstones for carryOtherKeys to find.
			if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM trimmed_items WHERE feed_id = ?)", feedID).Scan(&st.hasTomb); err != nil {
				return err
			}
		}
	}

	if len(items) > 0 {
		if err := d.applyItems(ctx, tx, res, items, first && last, now, st, pre); err != nil {
			return err
		}
	}

	if !last {
		if len(st.newIDs) > 0 {
			return d.saveHighWater(ctx, tx)
		}
		return nil
	}

	// --- last chunk: trim, bookkeeping, log ---
	// One bounded batch; a larger backlog is finished by CommitFetchTimeout in batches of their own (and reported,
	// as CommitInfo.TrimPending, if they stop early) rather than holding the writer here.
	// The feed's item count is known when this transaction read it (a single-chunk commit): inserts
	// are the only rows a commit adds, and nothing else writes inside it. After earlier chunks
	// committed, another writer (a restore) may have added rows in between, so the trim counts.
	total := -1
	if first {
		total = st.before + len(st.newIDs)
	}
	var err error
	shownFrom := st.neverShownFrom()
	if st.trimmed, st.trimMore, err = trimFeedBatch(ctx, tx, feedID, now, shownFrom, trimBatch, total); err != nil {
		return err
	}
	// With a backlog left, the correction waits for the batches that finish it (CommitFetchTimeout), which
	// take the same items out of the same rows.
	if !st.trimMore {
		if err := dropTrimmedDailyNew(ctx, tx, feedID, st, shownFrom); err != nil {
			return err
		}
	}

	docSize := 0
	if res.Feed != nil {
		docSize = len(res.Feed.Items)
	}
	if n := len(st.newIDs); n >= 10 && n*10 >= docSize*8 && st.before >= 20 {
		st.note("guid_churn_suspected", true)
	}
	if st.initRead > 0 {
		st.note(fmt.Sprintf("initial_read: %d", st.initRead), false)
	}
	if len(st.mutedIDs)+st.fMarked+st.fStarred > 0 {
		st.note(fmt.Sprintf("filters: muted %d, marked_read %d, starred %d", len(st.mutedIDs), st.fMarked, st.fStarred), false)
	}
	if st.rekeyed > 0 || (res.Snap.RekeyPending && res.Outcome == fetch.OutcomeOK) {
		// Only a re-key the owner asked for is kept for good; a row carried to another key of the same entry is
		// logged like any fetch and ages out with the log cap.
		st.note(fmt.Sprintf("rekeyed: %d", st.rekeyed), res.Snap.RekeyPending)
	}
	if st.legacy > 0 {
		st.note(fmt.Sprintf("legacy_keys: %d", st.legacy), false)
	}
	if st.refused > 0 {
		// Kept: an article that came in once more because its 1.x row looked like another article's.
		st.note(fmt.Sprintf("legacy_key_refused: %d", st.refused), true)
	}

	if err := d.applyRedirect(ctx, tx, res, st); err != nil {
		return err
	}

	if res.Outcome == fetch.OutcomeOK && res.Feed != nil {
		f := res.Feed
		var before, after string
		nameSQL := "SELECT " + feedTitleSQL("feeds") + " FROM feeds WHERE id = ?"
		if err := tx.QueryRowContext(ctx, nameSQL, feedID).Scan(&before); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE feeds SET
			title = CASE WHEN ?2 != '' THEN ?2 ELSE title END,
			site_url = CASE WHEN ?3 != '' THEN ?3 ELSE `+AddressSQL("site_url")+` END, description = ?4,
			custom_title = CASE WHEN last_success_at IS NULL AND custom_title = ?2 THEN NULL ELSE custom_title END,
			rekey_pending = 0
			WHERE id = ?1`, feedID, f.Title, f.SiteURL, f.Description); err != nil {
			return err
		}
		if err := tx.QueryRowContext(ctx, nameSQL, feedID).Scan(&after); err != nil {
			return err
		}
		st.retitled = after != before
	}
	etag, lastModified := fetch.CleanValidators(res.ETag, res.LastModified) // the one place they are stored
	if _, err := tx.ExecContext(ctx, `UPDATE feeds SET
		etag = CASE WHEN ?2 THEN NULLIF(?3,'') ELSE etag END,
		last_modified = CASE WHEN ?2 THEN NULLIF(?4,'') ELSE last_modified END,
		body_hash = CASE WHEN ?5 != '' THEN ?5 ELSE body_hash END,
		initial_read_before = NULL,
		last_fetch_at = ?6, last_success_at = ?6, url_succeeded = 1, last_status = ?7,
		consecutive_failures = 0,
		next_fetch_at = ?8, current_delay_s = ?9, ttl_hint_s = ?10,
		last_new_items_at = CASE WHEN ?11 > 0 THEN ?6 ELSE last_new_items_at END,
		updated_at = ?6
		WHERE id = ?1`,
		feedID, res.SetValidators, etag, lastModified, res.BodyHash,
		now, res.Status, res.NextFetchAt.Unix(), res.CurrentDelayS, res.DocTTLS, len(st.newIDs)); err != nil {
		return err
	}
	if len(st.newIDs) > 0 {
		if err := d.saveHighWater(ctx, tx); err != nil {
			return err
		}
	}

	notes := append(append([]string(nil), res.Notes...), st.notes...)
	var firstID, lastID any
	if len(st.newIDs) > 0 {
		firstID, lastID = st.firstID, st.lastID
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO fetch_log
		(feed_id, trigger, started_at, duration_ms, outcome, http_status, new_items, updated_items, trimmed_items,
		 first_item_id, last_item_id, bytes, final_url, note, keep)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		feedID, res.Snap.Trigger, res.StartedAt.Unix(), res.Duration.Milliseconds(), res.Outcome, nullInt(res.Status),
		len(st.newIDs), st.updated, st.trimmed, firstID, lastID, res.Bytes, nullStr(res.FinalURL),
		nullStr(strings.Join(notes, "; ")), boolInt(st.keep)); err != nil {
		return err
	}
	if st.keep {
		if err := capKeptFetchLog(ctx, tx, feedID, now); err != nil {
			return err
		}
	}
	return capFetchLog(ctx, tx, feedID, now)
}

// applyItems classifies, updates and inserts one chunk of items.
func (d *DB) applyItems(ctx context.Context, tx *sql.Tx, res *fetch.Result, items []fetch.Item, single bool, now int64, st *commitState, pre *preEval) error {
	feedID := res.Snap.ID
	uids := make([]string, len(items))
	for i := range items {
		uids[i] = items[i].UID
	}
	uidJSON, err := jsonText(uids)
	if err != nil {
		return err
	}

	// One pass over the chunk's uids: live items (kind 0, with the columns updateItem
	// needs) and ledger tombstones (kind 1) come back together.
	existing := map[string]existingRow{}
	tomb := map[string]bool{}
	rows, err := tx.QueryContext(ctx, `WITH u(uid) AS MATERIALIZED (SELECT value FROM json_each(?2))
		SELECT 0, `+existingCols+`
		  FROM items WHERE feed_id = ?1 AND uid IN (SELECT uid FROM u)
		UNION ALL
		SELECT 1, 0, uid, '', '', '', '', '', '', 0
		  FROM trimmed_items WHERE feed_id = ?1 AND uid IN (SELECT uid FROM u)`, feedID, uidJSON)
	if err != nil {
		return err
	}
	for rows.Next() {
		var kind int
		var uid string
		var e existingRow
		if err := rows.Scan(&kind, &e.id, &uid, &e.contentHash, &e.textHash, &e.title, &e.author, &e.url, &e.imageURL, &e.wordCount); err != nil {
			rows.Close()
			return err
		}
		if kind == 1 {
			tomb[uid] = true
		} else {
			existing[uid] = e
		}
	}
	if err := rows.Close(); err != nil {
		return err
	}

	var fresh []fetch.Item
	var seenTomb []string
	for i := range items {
		it := &items[i]
		switch e, ok := existing[it.UID]; {
		case tomb[it.UID]:
			seenTomb = append(seenTomb, it.UID)
		case ok:
			if e.contentHash != it.ContentHash {
				if err := updateItem(ctx, tx, e, it, now); err != nil {
					return err
				}
				st.updated++
			}
		default:
			fresh = append(fresh, *it)
		}
	}

	var carriedTomb []string
	if fresh, carriedTomb, err = carryOtherKeys(ctx, tx, feedID, res, fresh, now, st); err != nil {
		return err
	}
	seenTomb = append(seenTomb, carriedTomb...)

	rekeyLeftover := map[string]bool{}
	if res.Snap.RekeyPending && res.Outcome == fetch.OutcomeOK {
		var err error
		if fresh, err = d.rekey(ctx, tx, feedID, res.Feed.Items, fresh, single, rekeyLeftover, st); err != nil {
			return err
		}
	}

	if len(fresh) > 0 {
		docTitle := ""
		if res.Feed != nil {
			docTitle = res.Feed.Title
		}
		fe, err := d.newIngestEval(ctx, tx, feedID, docTitle)
		if err != nil {
			return err
		}
		// The rules' results were computed before this transaction when they still hold
		// (preEval.usable); only an item they do not cover is matched here.
		preRes := pre.usable(fe)
		hits := map[int64]int{}
		insItem, err := tx.PrepareContext(ctx, `INSERT INTO items
			(id, feed_id, uid, url, title, author, image_url, word_count, content_hash, text_hash,
			 published_at, updated_at, sort_at, read, read_at, starred, starred_at, muted_by, muted_was_read)
			VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
		if err != nil {
			return err
		}
		defer insItem.Close()
		insContent, err := tx.PrepareContext(ctx,
			`INSERT INTO item_content (item_id, content_html, content_text, enclosures_json, categories_json) VALUES (?,?,?,?,?)`)
		if err != nil {
			return err
		}
		defer insContent.Close()

		counted, inserted := len(st.unreadNew), len(st.newIDs)
		for i := range fresh {
			it := &fresh[i]
			id := d.alloc.Next()
			crawl := id / 1_000_000
			pub := crawl
			if it.Published != nil {
				pub = it.Published.Unix()
			}
			sortAt := min(pub, crawl)
			read := 0
			if rekeyLeftover[it.UID] {
				read = 1
			} else if b := res.Snap.InitialReadBefore; b != 0 && pub < b {
				read = 1
				st.initRead++
			}
			var starred, mutedBy, mutedWasRead, starredAt any
			baseRead := read
			if fe != nil {
				r, ok := preRes[it.UID]
				if !ok {
					if h := d.testTxMatch; h != nil {
						h()
					}
					r = fe.match(it)
				}
				v := fe.apply(r, read == 1, hits)
				if v.read {
					read = 1
				}
				if v.starred {
					starred, starredAt = 1, now
					st.fStarred++
				} else {
					starred = 0
				}
				if v.mutedBy != 0 {
					mutedBy, mutedWasRead = v.mutedBy, baseRead
					st.mutedIDs = append(st.mutedIDs, id)
				}
				if v.marked {
					st.fMarked++
				}
			} else {
				starred = 0
			}
			var readAt, updatedAt any
			if read == 1 {
				readAt = now
			}
			if it.Updated != nil {
				updatedAt = it.Updated.Unix()
			}
			if _, err := insItem.ExecContext(ctx, id, feedID, it.UID, it.URL, it.Title, it.Author, nullStr(it.ImageURL),
				it.WordCount, it.ContentHash, it.TextHash, pub, updatedAt, sortAt, read, readAt, starred, starredAt, mutedBy, mutedWasRead); err != nil {
				return err
			}
			enc, err := optJSON(it.Enclosures, len(it.Enclosures) == 0)
			if err != nil {
				return err
			}
			cats, err := categoriesJSON(it.Categories)
			if err != nil {
				return err
			}
			if _, err := insContent.ExecContext(ctx, id, it.ContentHTML, searchText(it.ContentText), enc, cats); err != nil {
				return err
			}
			if res.HoldUIDs[it.UID] && mutedBy == nil {
				// Marked inside the transaction: the item is held from the moment it
				// becomes visible. commitChunk clears the mark if this rolls back.
				d.MarkFulltextPending(id)
				st.held = append(st.held, heldItem{uid: it.UID, id: id})
			}
			if st.firstNewID == maxInt64 {
				st.firstNewID = id
			}
			if st.chunkFirstID == maxInt64 {
				st.chunkFirstID = id
			}
			if len(st.newIDs) == 0 {
				st.firstID = id
			}
			st.lastID = id
			if read == 0 && mutedBy == nil && st.countsArrivals {
				st.unreadNew = append(st.unreadNew, id)
			}
			// Every row this commit adds is counted here: trimFeedBatch skips on st.before+len(newIDs).
			st.newIDs = append(st.newIDs, id)
		}
		if err := writeHits(ctx, tx, hits, now); err != nil {
			return err
		}
		// One day for the whole commit, so a commit that spans midnight adds to and takes from one row:
		// the first chunk that adds items fixes it.
		if st.day == "" {
			st.day = time.Unix(now, 0).In(Zone(ctx, tx)).Format("2006-01-02")
		}
		if err := addFeedDailyNew(ctx, tx, feedID, st.day, countRuns(st.newIDs[inserted:], st.unreadNew[counted:])); err != nil {
			return err
		}
	}

	if len(seenTomb) > 0 {
		b, err := jsonText(seenTomb)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `UPDATE trimmed_items SET last_seen_at = ? WHERE feed_id = ? AND uid IN (SELECT value FROM json_each(?))`,
			now, feedID, b); err != nil {
			return err
		}
		st.seenTomb += len(seenTomb)
	}
	return nil
}

func updateItem(ctx context.Context, tx *sql.Tx, e existingRow, it *fetch.Item, now int64) error {
	sets := []string{"content_hash = ?", "text_hash = ?"}
	args := []any{it.ContentHash, it.TextHash}
	if it.Title != e.title {
		sets, args = append(sets, "title = ?"), append(args, it.Title)
	}
	if it.Author != e.author {
		sets, args = append(sets, "author = ?"), append(args, it.Author)
	}
	if it.URL != e.url {
		sets, args = append(sets, "url = ?"), append(args, it.URL)
	}
	if it.ImageURL != e.imageURL {
		sets, args = append(sets, "image_url = ?"), append(args, nullStr(it.ImageURL))
	}
	if it.WordCount != e.wordCount {
		sets, args = append(sets, "word_count = ?"), append(args, it.WordCount)
	}
	textChanged := e.textHash != it.TextHash
	if it.Updated != nil {
		sets, args = append(sets, "updated_at = ?"), append(args, it.Updated.Unix())
	}
	if textChanged {
		sets, args = append(sets, "content_changed_at = ?"), append(args, now)
	}
	args = append(args, e.id)
	if textChanged && (it.Title != e.title || it.Author != e.author) {
		// The search index takes the whole article out and in again for a new title, so the old text goes first.
		if _, err := tx.ExecContext(ctx, "UPDATE item_content SET content_text = '' WHERE item_id = ?", e.id); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, "UPDATE items SET "+strings.Join(sets, ", ")+" WHERE id = ?", args...); err != nil {
		return err
	}
	enc, err := optJSON(it.Enclosures, len(it.Enclosures) == 0)
	if err != nil {
		return err
	}
	if textChanged {
		_, err = tx.ExecContext(ctx, `UPDATE item_content SET content_html = ?, content_text = ?, enclosures_json = ? WHERE item_id = ?`,
			it.ContentHTML, searchText(it.ContentText), enc, e.id)
		return err
	}
	_, err = tx.ExecContext(ctx, `UPDATE item_content SET content_html = ?, enclosures_json = ? WHERE item_id = ?`,
		it.ContentHTML, enc, e.id)
	return err
}

// rekey re-keys rows of this feed that are missing from the document by uid
// but whose URL uniquely matches exactly one new item, keeping their state.
// Unmatched new items are inserted read. It returns the items still to insert.
// A document of long texts comes in several chunks (inChunks), and fresh are the new items of one: how many have an
// address is then counted over the document once, before the first is stored.
func (d *DB) rekey(ctx context.Context, tx *sql.Tx, feedID int64, doc, fresh []fetch.Item, single bool, leftover map[string]bool, st *commitState) ([]fetch.Item, error) {
	inDoc := make(map[string]bool, len(doc))
	for _, it := range doc {
		inDoc[it.UID] = true
	}
	// An address that was left out for its length does not tell articles apart: the title and the text stand for it.
	key := func(leftOut bool, url, textHash string) string {
		if leftOut {
			return "text " + textHash // no address has a space
		}
		return url
	}
	wanted := make(map[string]bool, len(fresh))
	for i := range fresh {
		wanted[key(fresh[i].URLLeftOut, fresh[i].URL, fresh[i].TextHash)] = true
	}
	rows, err := tx.QueryContext(ctx, "SELECT id, uid, "+storedAddressSQL("url")+
		", CASE WHEN url = '' OR "+longAddressSQL("url")+" THEN text_hash ELSE '' END FROM items WHERE feed_id = ?", feedID)
	if err != nil {
		return nil, err
	}
	stored := map[string]bool{}
	cand := map[string][]int64{} // at most two for each key of a new item: enough to see that the key is not unique
	for rows.Next() {
		var id int64
		var uid, url, textHash string
		if err := rows.Scan(&id, &uid, &url, &textHash); err != nil {
			rows.Close()
			return nil, err
		}
		if inDoc[uid] {
			stored[uid] = true
		} else if k := key(textHash != "", url, textHash); k != "" && wanted[k] && len(cand[k]) < 2 && !st.adopted[id] {
			cand[k] = append(cand[k], id)
		}
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	newByURL := st.rekeyKeys
	if newByURL == nil {
		newByURL = map[string]int{}
		all := fresh
		if !single {
			all = doc
			st.rekeyKeys = newByURL
		}
		for i := range all {
			if k := key(all[i].URLLeftOut, all[i].URL, all[i].TextHash); k != "" && !stored[all[i].UID] {
				newByURL[k]++
			}
		}
	}
	var out []fetch.Item
	for _, it := range fresh {
		if k := key(it.URLLeftOut, it.URL, it.TextHash); len(cand[k]) == 1 && newByURL[k] == 1 {
			if _, err := tx.ExecContext(ctx, "UPDATE items SET uid = ? WHERE id = ?", it.UID, cand[k][0]); err != nil {
				return nil, err
			}
			st.rekeyed++
			continue
		}
		leftover[it.UID] = true
		out = append(out, it)
	}
	return out, nil
}

// carryOtherKeys keeps one row for an entry stored under another key than its uid, in two passes. It returns the
// items still to insert and the tombstone keys it found for entries (refreshed with the chunk's own).
//
// Pass 1, the other key of this document (fetch.Item.AltUID): the entry's key changed form because its guid became,
// or stopped being, repeated in the document, or because the link of a guid-less entry became, or stopped being,
// shared. A row stored under the entry's other key, with the same URL (and, for a link key, the same title) and
// claimed by no entry of this document, is re-keyed to the entry's uid and updated in place, so it keeps its id,
// dates and read and starred state. A trimmed item's tombstone under that key moves to the new uid the same way
// (only for a key that names the entry: a guid key or a link-and-title key), so the entry is not inserted again as
// new. Each carried row counts in the fetch note "rekeyed: k".
//
// Pass 2, the keys a 1.x release stored the entry under (fetch.Item.LegacyKeys), for entries pass 1 did not keep. A
// row under one, claimed by no entry of this document and not already found for another entry, is adopted when
// legacyRowFits accepts it: it keeps its key (so a rollback to 1.x still finds it), and is updated in place. A row
// legacyRowFits refuses leaves the entry to be inserted. A tombstone under a key marked Tomb keeps the entry out and
// is refreshed, not moved. The fetch notes count "legacy_keys: k" and "legacy_key_refused: k".
func carryOtherKeys(ctx context.Context, tx *sql.Tx, feedID int64, res *fetch.Result, fresh []fetch.Item, now int64, st *commitState) ([]fetch.Item, []string, error) {
	if (st.before == 0 && !st.hasTomb) || res.Feed == nil || res.Outcome != fetch.OutcomeOK {
		return fresh, nil, nil // nothing stored yet to carry
	}
	var keys []string
	legacy := map[string][]fetch.LegacyKey{} // per uid, which is unique in the document
	for i := range fresh {
		it := &fresh[i]
		if it.AltUID != "" {
			keys = append(keys, it.AltUID)
		}
		if lk := it.LegacyKeys(); len(lk) > 0 {
			legacy[it.UID] = lk
			for _, k := range lk {
				keys = append(keys, k.UID)
			}
		}
	}
	if len(keys) == 0 {
		return fresh, nil, nil
	}
	keyJSON, err := jsonText(keys)
	if err != nil {
		return nil, nil, err
	}
	rows, err := tx.QueryContext(ctx, `WITH a(uid) AS MATERIALIZED (SELECT value FROM json_each(?2))
		SELECT 0, `+existingCols+`
		  FROM items WHERE feed_id = ?1 AND uid IN (SELECT uid FROM a)
		UNION ALL
		SELECT 1, 0, uid, '', '', '', '', '', '', 0
		  FROM trimmed_items WHERE feed_id = ?1 AND uid IN (SELECT uid FROM a)`, feedID, keyJSON)
	if err != nil {
		return nil, nil, err
	}
	stored := map[string]existingRow{}
	tomb := map[string]bool{}
	for rows.Next() {
		var kind int
		var uid string
		var e existingRow
		if err := rows.Scan(&kind, &e.id, &uid, &e.contentHash, &e.textHash, &e.title, &e.author, &e.url, &e.imageURL, &e.wordCount); err != nil {
			rows.Close()
			return nil, nil, err
		}
		if kind == 1 {
			tomb[uid] = true
		} else {
			stored[uid] = e
		}
	}
	if err := rows.Close(); err != nil {
		return nil, nil, err
	}
	if len(stored) == 0 && len(tomb) == 0 {
		return fresh, nil, nil
	}
	if st.docUIDs == nil { // the document's keys, built once for all chunks
		st.docUIDs = make(map[string]bool, len(res.Feed.Items))
		for _, it := range res.Feed.Items {
			st.docUIDs[it.UID] = true
		}
	}
	if st.adopted == nil {
		st.adopted = map[int64]bool{}
		st.tombUsed = map[string]bool{}
	}

	// Pass 1: the other key of this document.
	left := make([]fetch.Item, 0, len(fresh))
	for _, it := range fresh {
		if it.AltUID == "" || st.docUIDs[it.AltUID] {
			left = append(left, it) // no other key, or another entry of this document owns it
			continue
		}
		if e, ok := stored[it.AltUID]; ok && !st.adopted[e.id] {
			// A link key names the page and the title, so a row under it is only the same entry when the title agrees.
			if !sameAddress(&it, e.url, e.title) || (strings.HasPrefix(it.AltUID, "l:") && !sameTitle(&it, e.title)) {
				left = append(left, it)
				continue
			}
			delete(stored, it.AltUID) // one row is carried to one entry
			if _, err := tx.ExecContext(ctx, "UPDATE items SET uid = ? WHERE id = ?", it.UID, e.id); err != nil {
				return nil, nil, err
			}
			st.rekeyed++
			if e.contentHash != it.ContentHash {
				if err := updateItem(ctx, tx, e, &it, now); err != nil {
					return nil, nil, err
				}
				st.updated++
			}
			continue
		}
		if tomb[it.AltUID] && it.CarriesTombstone() && !st.tombUsed[it.AltUID] {
			delete(tomb, it.AltUID)
			if _, err := tx.ExecContext(ctx, "UPDATE trimmed_items SET uid = ?, last_seen_at = ? WHERE feed_id = ? AND uid = ?",
				it.UID, now, feedID, it.AltUID); err != nil {
				return nil, nil, err
			}
			st.rekeyed++
			continue
		}
		left = append(left, it)
	}

	// Pass 2: the keys a 1.x release stored the entry under.
	out := make([]fetch.Item, 0, len(left))
	var seen []string
	for _, it := range left {
		done, hit, err := adoptLegacy(ctx, tx, &it, legacy[it.UID], stored, tomb, now, st)
		if err != nil {
			return nil, nil, err
		}
		if done.tomb != "" {
			seen = append(seen, done.tomb)
		}
		if done.ok {
			continue
		}
		if hit {
			st.refused++
		}
		out = append(out, it)
	}
	return out, seen, nil
}

// legacyRowFits reports whether a live row with url and title, found under the entry's legacy key k, may be the
// entry's (carryOtherKeys, pass 2; KnownItems). Not when the entry has no address; not when the row's URL is neither the
// entry's (sameAddress) nor the one 1.8.1 stored under k, which is not known of an address that was left out, unless k is
// an exact guid key, which 1.8.1 gave this very entry; and for a link key, not when the title differs, unless the row was
// already adopted: it has the entry's URL, which 1.8.1 stored under k only for this very entry (an exact key) or never (it
// stored another URL under k).
func legacyRowFits(it *fetch.Item, k fetch.LegacyKey, url, title string) bool {
	if it.URL == "" && !it.URLLeftOut {
		return false
	}
	same := sameAddress(it, url, title)
	if !(k.Exact && strings.HasPrefix(k.UID, "g:")) && !same && (it.URLLeftOut || url != it.LegacyURL(k)) {
		return false
	}
	if strings.HasPrefix(k.UID, "l:") && !sameTitle(it, title) {
		return same && (k.Exact || it.LegacyURL(k) != it.URL)
	}
	return true
}

// legacyHit is what adoptLegacy did with an entry: ok when it is kept (a row adopted or a tombstone found), and the
// tombstone's key when that is how.
type legacyHit struct {
	ok   bool
	tomb string
}

// adoptLegacy tries the entry's legacy keys in order (carryOtherKeys, pass 2). hit reports a row found under one of
// them but refused.
func adoptLegacy(ctx context.Context, tx *sql.Tx, it *fetch.Item, keys []fetch.LegacyKey, stored map[string]existingRow, tomb map[string]bool, now int64, st *commitState) (done legacyHit, hit bool, err error) {
	for _, k := range keys {
		if st.docUIDs[k.UID] {
			continue // another entry of this document owns the key
		}
		if e, ok := stored[k.UID]; ok && !st.adopted[e.id] {
			if !legacyRowFits(it, k, e.url, e.title) {
				hit = true
				continue
			}
			delete(stored, k.UID) // one row is adopted by one entry
			st.adopted[e.id] = true
			st.legacy++
			if e.contentHash != it.ContentHash {
				if err := updateItem(ctx, tx, e, it, now); err != nil {
					return legacyHit{}, false, err
				}
				st.updated++
			}
			return legacyHit{ok: true}, hit, nil
		}
		if tomb[k.UID] && k.Tomb && !st.tombUsed[k.UID] {
			st.tombUsed[k.UID] = true // one tombstone keeps out one entry, in every chunk of the commit
			return legacyHit{ok: true, tomb: k.UID}, hit, nil
		}
	}
	return legacyHit{}, hit, nil
}

// applyRedirect persists the §4.7 decision for a successful fetch.
func (d *DB) applyRedirect(ctx context.Context, tx *sql.Tx, res *fetch.Result, st *commitState) error {
	feedID := res.Snap.ID
	dec := res.Redirect
	if dec.Action != fetch.RedirectClear && dec.Kind == redirectPermKind {
		kept, err := keptRedirect(ctx, tx, feedID, dec.To)
		if err != nil {
			return err
		}
		if kept {
			// Accepted: it is recorded as no redirect at all, which also ends an older pending one.
			dec = fetch.RedirectDecision{Action: fetch.RedirectClear}
		}
	}
	switch dec.Action {
	case fetch.RedirectSet:
		_, err := tx.ExecContext(ctx, `UPDATE feeds SET redirect_to = ?, redirect_kind = ?, redirect_count = ? WHERE id = ?`,
			dec.To, dec.Kind, dec.Count, feedID)
		return err
	case fetch.RedirectMigrate:
		other, found, err := FindFeedByURL(ctx, tx, dec.To)
		if err != nil {
			return err
		}
		if found && other != feedID {
			st.note(fmt.Sprintf("redirect_target_owned_by_feed %d", other), false)
			_, err := tx.ExecContext(ctx, `UPDATE feeds SET redirect_to = ?, redirect_kind = 'permanent', redirect_count = ? WHERE id = ?`,
				dec.To, min(dec.Count, 2), feedID)
			return err
		}
		key, kerr := feedurl.Key(dec.To)
		host, herr := feedurl.Host(dec.To)
		if kerr != nil || herr != nil {
			return nil
		}
		// The credentials and the network exceptions were granted for the old
		// host. A move inside the same site (example.com -> www.example.com, a LAN
		// name gaining its domain: nas -> nas.lan) keeps them. A move to another
		// site would have to drop them (so a publisher's redirect cannot collect
		// the password or reach a private address), which silently breaks the
		// feed; so while any is set the move is not made automatically: the
		// redirect stays pending with a note, and the user accepts it by editing
		// the URL (api PATCH, which drops them the same way).
		oldHost, oerr := feedurl.Host(res.Snap.URL)
		moved := oerr != nil || !fetch.SameSite(oldHost, host)
		if moved {
			var held bool
			if err := tx.QueryRowContext(ctx, `SELECT COALESCE(http_auth, '') != '' OR allow_insecure_tls = 1 OR allow_private_net = 1
				FROM feeds WHERE id = ?`, feedID).Scan(&held); err != nil {
				return err
			}
			if held {
				st.note(fmt.Sprintf("redirect_held_new_site: %s is on another site; the feed's HTTP credentials or network exceptions apply only to %s, so the move is not automatic: edit the feed URL to accept it (they are then cleared unless the edit keeps them on)", noteAddress(dec.To), oldHost), false)
				_, err := tx.ExecContext(ctx, `UPDATE feeds SET redirect_to = ?, redirect_kind = 'permanent', redirect_count = ? WHERE id = ?`,
					dec.To, min(dec.Count, 2), feedID)
				return err
			}
		}
		if _, err := tx.ExecContext(ctx, `UPDATE feeds SET url_original = COALESCE(url_original, url),
			url_original_key = COALESCE(url_original_key, url_key),
			url = ?2, url_key = ?3, host = ?4, redirect_to = NULL, redirect_kind = NULL, redirect_count = 0, redirect_ack = NULL,
			http_auth = CASE WHEN ?5 THEN NULL ELSE http_auth END,
			allow_insecure_tls = CASE WHEN ?5 THEN 0 ELSE allow_insecure_tls END,
			allow_private_net = CASE WHEN ?5 THEN 0 ELSE allow_private_net END
			WHERE id = ?1`, feedID, dec.To, key, host, moved); err != nil {
			return err
		}
		st.note(fmt.Sprintf("redirect_migrated: %s -> %s", noteAddress(res.Snap.URL), noteAddress(dec.To)), true)
		st.migrated, st.url = true, dec.To
		return nil
	default: // clear
		_, err := tx.ExecContext(ctx, `UPDATE feeds SET redirect_to = NULL, redirect_kind = NULL, redirect_count = 0
			WHERE id = ? AND redirect_to IS NOT NULL`, feedID)
		return err
	}
}

// keptRedirect reports whether the user chose to keep this feed next to the feed that already owns the
// address its permanent redirect leads to (KeepRedirect). Such a redirect is not recorded again, so the
// choice holds through every later fetch. When the other feed is gone the choice no longer applies.
func keptRedirect(ctx context.Context, tx *sql.Tx, feedID int64, to string) (bool, error) {
	var ack sql.NullString
	if err := tx.QueryRowContext(ctx, "SELECT redirect_ack FROM feeds WHERE id = ?", feedID).Scan(&ack); err != nil {
		return false, err
	}
	if !ack.Valid || ack.String != to {
		return false, nil
	}
	other, found, err := FindFeedByURL(ctx, tx, to)
	return found && other != feedID, err
}

// FeedSnapshotsByID loads the snapshots of the given feeds (enabled or not) in
// one query, in the order of ids; unknown ids are left out. An import run uses it
// for its new feeds.
func (d *DB) FeedSnapshotsByID(ctx context.Context, set FetchSettings, ids []int64) ([]fetch.Snapshot, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	b, err := jsonText(ids)
	if err != nil {
		return nil, err
	}
	snaps, err := d.feedSnapshots(ctx, set, "WHERE id IN (SELECT value FROM json_each(?))", b)
	if err != nil {
		return nil, err
	}
	byID := make(map[int64]fetch.Snapshot, len(snaps))
	for _, s := range snaps {
		byID[s.ID] = s
	}
	out := make([]fetch.Snapshot, 0, len(snaps))
	for _, id := range ids {
		if s, ok := byID[id]; ok {
			out = append(out, s)
			delete(byID, id) // a repeated id is loaded once
		}
	}
	return out, nil
}

// countRuns splits the ids one chunk inserted, in allocation order, into runs of counted ones: an id
// that is not counted ends a run.
func countRuns(inserted []int64, counted []int64) []countRun {
	is := make(map[int64]bool, len(counted))
	for _, id := range counted {
		is[id] = true
	}
	var runs []countRun
	open := false
	for _, id := range inserted {
		switch {
		case !is[id]:
			open = false
		case open:
			runs[len(runs)-1].last = id
			runs[len(runs)-1].n++
		default:
			runs, open = append(runs, countRun{first: id, last: id, n: 1}), true
		}
	}
	return runs
}

// countRun is a run of counted items: the first and last id and how many.
type countRun struct {
	first, last int64
	n           int
}

// addFeedDailyNew adds a chunk's runs of counted items (countRuns) to the feed's rows for day (the read
// rate's new items, migrations 0017 and 0018). A run extends the day's latest row of the feed when no
// item of the feed came in between (in items or trimmed_items: an item that arrived read or muted, a
// URL edit's first document), else it starts a row; so the ids of the feed inside a row are exactly the
// ones it counted. Each chunk adds the items it inserted unread and not muted, in its own transaction,
// so the rows commit or roll back with them. The first successful fetch at a URL adds nothing
// (url_succeeded 0: a new subscription, or a URL edit): that document is a backlog, not arrivals.
func addFeedDailyNew(ctx context.Context, tx *sql.Tx, feedID int64, day string, runs []countRun) error {
	for i, r := range runs {
		// Only the chunk's first run can join a row: countRuns ended each earlier run at an uncounted item.
		between := true
		var first int64
		if i == 0 {
			var last int64
			err := tx.QueryRowContext(ctx, `SELECT first_item, last_item FROM feed_daily_new
				WHERE local_date = ?1 AND feed_id = ?2 ORDER BY first_item DESC LIMIT 1`, day, feedID).Scan(&first, &last)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			if err == nil {
				if err := tx.QueryRowContext(ctx, sqlItemBetween, last, r.first, feedID).Scan(&between); err != nil {
					return err
				}
			}
		}
		var err error
		if !between {
			_, err = tx.ExecContext(ctx, `UPDATE feed_daily_new SET last_item = ?4, new_items = new_items + ?5
				WHERE local_date = ?1 AND feed_id = ?2 AND first_item = ?3`, day, feedID, first, r.last, r.n)
		} else {
			_, err = tx.ExecContext(ctx, `INSERT INTO feed_daily_new (local_date, feed_id, first_item, last_item, new_items)
				VALUES (?,?,?,?,?)`, day, feedID, r.first, r.last, r.n)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

// sqlItemBetween reports whether any item of the feed (?3), kept or trimmed, has an id strictly
// between ?1 and ?2. The unary + on feed_id keeps the planner off the feed_id-leading indexes
// (idx_items_feed_sort, trimmed_items' UNIQUE (feed_id, uid)), which would walk all the feed's items
// and its ledger when there is no such item. The id range is the inserts of every feed since the feed's
// last counted item that day: under 1 ms for a fetch interval, about 21 ms for a whole day of 250,000
// (TestFeedDailyNewBetweenPerf).
const sqlItemBetween = `SELECT EXISTS (SELECT 1 FROM items WHERE id > ?1 AND id < ?2 AND +feed_id = ?3)
	OR EXISTS (SELECT 1 FROM trimmed_items WHERE id > ?1 AND id < ?2 AND +feed_id = ?3)`

// dropTrimmedDailyNew takes back, in the last chunk after the trim, the counted items this chunk both
// inserted and trimmed, from the rows that hold them: they were never visible (neverShownFrom), so never opened or
// restored. Invariant: their ids stay unreachable. They keep a ledger row and a restore stub inside a
// row's span, so a star or mark-unread by one of those ids (restoreTrimmed) and then an open would count
// a read that is not among the new items; no list, stream or UI path returns them. Counted items of earlier
// chunks stay counted even when this trim removes them: they were visible between the chunks and may have been
// opened. A row that would reach 0 is deleted (new_items > 0). A row's ids are left as they are, which adds no
// read inside them.
func dropTrimmedDailyNew(ctx context.Context, tx *sql.Tx, feedID int64, st *commitState, shownFrom int64) error {
	// unreadNew ascends (IDAlloc only increases, and a commit inserts in order), so the ids from shownFrom on are its tail.
	i := len(st.unreadNew)
	for i > 0 && st.unreadNew[i-1] >= shownFrom {
		i--
	}
	mine := st.unreadNew[i:]
	if len(mine) == 0 || st.trimmed == 0 {
		return nil
	}
	b, err := jsonText(mine)
	if err != nil {
		return err
	}
	var gone string
	if err := tx.QueryRowContext(ctx, `SELECT json_group_array(j.value) FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM items WHERE id = j.value)`,
		b).Scan(&gone); err != nil {
		return err
	}
	if gone == "[]" {
		return nil
	}
	const inRow = `(SELECT count(*) FROM json_each(?3) j WHERE j.value BETWEEN first_item AND last_item)`
	if _, err := tx.ExecContext(ctx, `DELETE FROM feed_daily_new WHERE local_date = ?2 AND feed_id = ?1 AND new_items <= `+inRow,
		feedID, st.day, gone); err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `UPDATE feed_daily_new SET new_items = new_items - `+inRow+` WHERE local_date = ?2 AND feed_id = ?1 AND `+inRow+` > 0`,
		feedID, st.day, gone)
	return err
}

func (d *DB) saveHighWater(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx, `INSERT INTO settings(key, value) VALUES('sys.id_high_water', ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = unixepoch()
		WHERE CAST(excluded.value AS INTEGER) > CAST(settings.value AS INTEGER)`, fmt.Sprint(d.alloc.Last()))
	return err
}

// CommitFetchError is the error bookkeeping transaction: failure counters,
// the backoff schedule, the 410 disable, and the fetch_log row.
func (d *DB) CommitFetchError(ctx context.Context, res *fetch.Result) error {
	now := d.clock.Now().Unix()
	return d.gated(ctx, func(ctx context.Context, tx *sql.Tx) error {
		feedID := res.Snap.ID
		upd, err := tx.ExecContext(ctx, `UPDATE feeds SET
			consecutive_failures = consecutive_failures + 1,
			last_error = ?2, last_error_class = ?3, last_error_at = ?4, last_status = ?5, last_fetch_at = ?4,
			next_fetch_at = ?6, current_delay_s = ?7, updated_at = ?4,
			enabled = CASE WHEN ?8 THEN 0 ELSE enabled END,
			disabled_reason = CASE WHEN ?8 THEN 'gone' ELSE disabled_reason END
			WHERE id = ?1 AND url = ?9`,
			feedID, res.ErrMsg, res.ErrClass, now, nullInt(res.Status), res.NextFetchAt.Unix(), res.CurrentDelayS, res.Gone, res.Snap.URL)
		if err != nil {
			return err
		}
		if n, _ := upd.RowsAffected(); n == 0 {
			return nil // the URL was edited while this fetch ran: the error is about the old URL
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO fetch_log
			(feed_id, trigger, started_at, duration_ms, outcome, http_status, error_class, error, bytes, final_url, note)
			VALUES (?,?,?,?,'error',?,?,?,?,?,?)`,
			feedID, res.Snap.Trigger, res.StartedAt.Unix(), res.Duration.Milliseconds(), nullInt(res.Status),
			res.ErrClass, res.ErrMsg, res.Bytes, nullStr(res.FinalURL), nullStr(strings.Join(res.Notes, "; "))); err != nil {
			return err
		}
		return capFetchLog(ctx, tx, feedID, now)
	})
}

// CommitSkip writes a `skipped` fetch_log row and leaves the schedule alone.
func (d *DB) CommitSkip(ctx context.Context, snap fetch.Snapshot, note string) error {
	now := d.clock.Now().Unix()
	return d.gated(ctx, func(ctx context.Context, tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, `INSERT INTO fetch_log (feed_id, trigger, started_at, duration_ms, outcome, note)
			VALUES (?,?,?,0,'skipped',?)`, snap.ID, snap.Trigger, now, note); err != nil {
			return err
		}
		return capFetchLog(ctx, tx, snap.ID, now)
	})
}

func nullStr(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func nullInt(n int) any {
	if n == 0 {
		return nil
	}
	return n
}
