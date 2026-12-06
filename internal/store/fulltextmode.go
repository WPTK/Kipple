package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"sync"
	"time"
)

// Which text an article is read as: the feed's own, or the web page's (full text). The first of these
// that says decides (design section 7.5):
//
//  1. the article's own choice, items.fulltext_mode (1 web page, 0 feed text);
//  2. the feed's choice, when it has one: always the web page (feeds.fulltext = 1) or always the
//     feed's text (the feed is listed in SettingFeedTextOnly);
//  3. the global switch, fetch.fulltext_all: the web page;
//  4. otherwise the feed adapts: the web page when the entry looks cut short (LooksCutShort).
//
// Unless the choice is the article's own, a stored web page with fewer words than the feed's entry is
// not shown (showsWebSQL): a short or broken extraction never replaces a complete article.
//
// Both questions are answered in SQL (WantsWebSQL, showsWebSQL) so lists, reading-time filters, the
// article and the Reader API streams agree; do not spell the rules out by hand.

// SettingFulltextAll is the global full-text switch ("Fetch the full article for every feed"). Flipping
// it rewrites nothing: it changes what new fetches extract and what every read path shows from then on.
const SettingFulltextAll = "fetch.fulltext_all"

// SettingFeedTextOnly is library.feed_text_only: the ids of the feeds set to always show the feed's own
// text, a JSON array of numbers; no row when there are none. It is a setting and not a column value so
// that an earlier release still opens the database (to it, those feeds have full text off).
// SetFeedTextMode is its only writer besides a feed's deletion.
const SettingFeedTextOnly = "library.feed_text_only"

// A feed's full text choice.
const (
	TextAdapt = "adapt" // no choice: decided article by article
	TextWeb   = "web"   // always the web page; new items are extracted as they arrive
	TextFeed  = "feed"  // always the feed's own text
)

// The text on screen.
const (
	ShowingFeed = "feed"
	ShowingWeb  = "web"
)

// What decided an article's mode.
const (
	SourceArticle = "article"
	SourceFeed    = "feed"
	SourceSetting = "setting"
	SourceAdapt   = "adapt"
)

// textSource names what decided an article's mode.
func textSource(itemMode *int, feedMode string, all bool) string {
	switch {
	case itemMode != nil:
		return SourceArticle
	case feedMode != TextAdapt:
		return SourceFeed
	case all:
		return SourceSetting
	}
	return SourceAdapt
}

func showing(web int) string {
	if web == 1 {
		return ShowingWeb
	}
	return ShowingFeed
}

// feedTextOnlySQL is true when the feed whose id is feedID is set to always show the feed's text.
func feedTextOnlySQL(feedID string) string {
	return feedID + " IN (SELECT value FROM json_each((SELECT value FROM settings WHERE key = '" + SettingFeedTextOnly + "')))"
}

// FeedTextModeSQL is a feed's choice (TextAdapt, TextWeb or TextFeed). feeds names the feeds row.
func FeedTextModeSQL(feeds string) string {
	return "CASE WHEN " + feeds + ".fulltext = 1 THEN '" + TextWeb + "' WHEN " + feedTextOnlySQL(feeds+".id") + " THEN '" + TextFeed + "' ELSE '" + TextAdapt + "' END"
}

// feedQueuesSQL is 1 when a feed's new items are extracted as they arrive: the feed always shows the web
// page, or the global switch is on and the feed has no choice of its own. A feed that adapts fetches a page
// only when an article is opened.
func feedQueuesSQL(feeds string, all bool) string {
	if all {
		return "(" + feeds + ".fulltext = 1 OR NOT " + feedTextOnlySQL(feeds+".id") + ")"
	}
	return feeds + ".fulltext = 1"
}

// wantsWebSQL is the precedence above as SQL: 1 or 0. itemMode and feedID are column references and
// cutShort an expression that is 1 for an entry that looks cut short; none is user input. The switch is
// inlined as a literal so the planner sees a constant, and with it on no entry has to be read.
func wantsWebSQL(itemMode, feedID, cutShort string, all bool) string {
	if all {
		cutShort = "1"
	}
	return "CASE WHEN " + itemMode + " IS NOT NULL THEN " + itemMode +
		" WHEN (SELECT fulltext FROM feeds WHERE id = " + feedID + ") = 1 THEN 1" +
		" WHEN " + feedTextOnlySQL(feedID) + " THEN 0 ELSE " + cutShort + " END"
}

// WantsWebSQL is 1 when a live item is to be read as its web page, whether or not the page is stored
// yet. item prefixes the items row's columns ("i." or "items."). The entry is read by the item's id, so
// a query on items needs no column its index does not already carry.
func WantsWebSQL(item string, all bool) string {
	return wantsWebSQL(item+"fulltext_mode", item+"feed_id", cutShortSQL(item), all)
}

// cutShortSQL is LooksCutShort of a live item's entry, read by the item's id.
func cutShortSQL(item string) string {
	return "(SELECT " + cutShortFunc + "(xc.content_html, x.url, x.title, xf.site_url, xf.url, xc.enclosures_json)" +
		" FROM items x JOIN feeds xf ON xf.id = x.feed_id LEFT JOIN item_content xc ON xc.item_id = x.id WHERE x.id = " + item + "id)"
}

// shownTextSQL is the one statement of which text an article shows, the precedence above with the
// shorter-page rule, as a CASE that yields feed when it is the feed's text and page(cond) when it is the
// stored web page provided that page exists and cond holds of it (cond names the page's row "ft"). It
// decides from the items row and the feed's choice first, so an article on the feed's text never reads
// item_fulltext and one on the web page never reads its entry. agree, when not "", is a condition on ft
// under which either text does as well (a filter both counts pass or both fail): where it holds, an
// adapting article's entry is not read.
func shownTextSQL(item string, all bool, page func(cond string) string, feed, agree string) string {
	longer := "ft.word_count >= " + item + "word_count" // a shorter page never replaces the entry
	adapt := longer
	if !all {
		cut := cutShortSQL(item) + " = 1"
		if agree != "" {
			cut = "((" + agree + ") OR " + cut + ")"
		}
		adapt += " AND " + cut
	}
	return "CASE WHEN " + item + "fulltext_mode = 0 THEN " + feed +
		" WHEN " + item + "fulltext_mode = 1 THEN " + page("1") +
		" WHEN (SELECT fulltext FROM feeds WHERE id = " + item + "feed_id) = 1 THEN " + page(longer) +
		" WHEN " + feedTextOnlySQL(item+"feed_id") + " THEN " + feed +
		" ELSE " + page(adapt) + " END"
}

// showsWebSQL is 1 when the stored web page is the text on screen. The item's item_fulltext row is
// joined as "ft" (all NULL when it has none).
func showsWebSQL(item string, all bool) string {
	return shownTextSQL(item, all, func(cond string) string {
		return "CASE WHEN ft.content_html IS NOT NULL AND " + cond + " THEN 1 ELSE 0 END"
	}, "0", "")
}

// shownWordsSQL is the word count of the text an article shows (showsWebSQL): the stored page's while
// that is the text shown, else the entry's. agree is as for shownTextSQL.
func shownWordsSQL(item string, all bool, agree string) string {
	return shownTextSQL(item, all, func(cond string) string {
		return "COALESCE((SELECT ft.word_count FROM item_fulltext ft WHERE ft.item_id = " + item + "id AND ft.content_html IS NOT NULL AND " +
			cond + "), " + item + "word_count)"
	}, item+"word_count", agree)
}

// readFeedTextOnly is the stored list of SettingFeedTextOnly, empty when there is none.
func readFeedTextOnly(ctx context.Context, q Querier) ([]int64, error) {
	raw, ok, err := settingRawErr(ctx, q, SettingFeedTextOnly)
	if err != nil || !ok {
		return nil, err
	}
	var ids []int64
	if err := json.Unmarshal(raw, &ids); err != nil {
		return nil, fmt.Errorf("store: %s: %w", SettingFeedTextOnly, err)
	}
	return ids, nil
}

// listFeedTextOnly puts a feed on the list or takes it off.
func listFeedTextOnly(ctx context.Context, tx *sql.Tx, feedID int64, on bool) error {
	ids, err := readFeedTextOnly(ctx, tx)
	if err != nil {
		return err
	}
	at, found := slices.BinarySearch(ids, feedID)
	switch {
	case on == found:
		return nil
	case on:
		ids = slices.Insert(ids, at, feedID)
	default:
		ids = slices.Delete(ids, at, at+1)
	}
	var v any = ids
	if len(ids) == 0 {
		v = nil // no row
	}
	return setSettingsTx(ctx, tx, map[string]any{SettingFeedTextOnly: v})
}

// SetFeedTextMode stores a feed's full text choice (TextAdapt, TextWeb or TextFeed): the one place that
// writes feeds.fulltext and the list together, so a feed is never both. It reports whether the choice
// changed. The feed must exist.
func SetFeedTextMode(ctx context.Context, tx *sql.Tx, feedID int64, mode string) (changed bool, err error) {
	var was string
	if err := tx.QueryRowContext(ctx, "SELECT "+FeedTextModeSQL("feeds")+" FROM feeds WHERE id = ?", feedID).Scan(&was); err != nil {
		return false, err
	}
	if was == mode {
		return false, nil
	}
	if _, err := tx.ExecContext(ctx, "UPDATE feeds SET fulltext = ?, updated_at = unixepoch() WHERE id = ?", boolInt(mode == TextWeb), feedID); err != nil {
		return false, err
	}
	return true, listFeedTextOnly(ctx, tx, feedID, mode == TextFeed)
}

// TextChoice is a choice made on an article: its own mode, its feed's, or both.
type TextChoice struct {
	SetMode bool
	Mode    *int   // items.fulltext_mode when SetMode; nil follows the feed
	Feed    string // the feed's choice (TextAdapt, TextWeb or TextFeed), "" to leave it
}

// TextStored is what SetTextChoice found.
type TextStored struct {
	Found bool  // the item exists
	Feed  int64 // the feed whose choice changed, 0 when none did (the archive feed and a feed being deleted keep theirs)
	// The article's own choice and its feed's as they were before, read in the same transaction.
	WasMode *int
	WasFeed string
}

// SetTextChoice stores a choice in one transaction.
func (d *DB) SetTextChoice(ctx context.Context, itemID int64, c TextChoice) (out TextStored, err error) {
	err = d.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		out = TextStored{}
		var feedID int64
		var url, was string
		var archive bool
		var mode sql.NullInt64
		err := tx.QueryRowContext(ctx, "SELECT f.id, f.url, f.disabled_reason IS 'archive', i.fulltext_mode, "+FeedTextModeSQL("f")+
			" FROM items i JOIN feeds f ON f.id = i.feed_id WHERE i.id = ?", itemID).Scan(&feedID, &url, &archive, &mode, &was)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		out.Found, out.WasFeed = true, was
		if mode.Valid {
			m := int(mode.Int64)
			out.WasMode = &m
		}
		if c.SetMode {
			var m any
			if c.Mode != nil {
				m = *c.Mode
			}
			if _, err := tx.ExecContext(ctx, "UPDATE items SET fulltext_mode = ? WHERE id = ?", m, itemID); err != nil {
				return err
			}
		}
		if c.Feed == "" || archive || isDeleting(url) {
			return nil
		}
		changed, err := SetFeedTextMode(ctx, tx, feedID, c.Feed)
		if changed {
			out.Feed = feedID
		}
		return err
	})
	return out, err
}

// boolCache holds one setting's value between changes. A load that raced an
// invalidate is discarded (generation check), so a stale value never outlives
// the PATCH that changed it.
type boolCache struct {
	mu  sync.Mutex
	gen uint64
	ok  bool
	val bool
}

// get returns the cached value, loading it on a miss. A load that fails is not
// cached: the caller gets the (default) value for this call only and the next
// call tries again.
func (c *boolCache) get(load func() (bool, error)) bool {
	c.mu.Lock()
	if c.ok {
		v := c.val
		c.mu.Unlock()
		return v
	}
	g := c.gen
	c.mu.Unlock()
	v, err := load()
	c.mu.Lock()
	if err == nil && c.gen == g {
		c.val, c.ok = v, true
	}
	c.mu.Unlock()
	return v
}

func (c *boolCache) invalidate() {
	c.mu.Lock()
	c.gen++
	c.ok = false
	c.mu.Unlock()
}

// FulltextAll reports fetch.fulltext_all (default false), cached until
// SetSettings changes it.
func (d *DB) FulltextAll(ctx context.Context) bool {
	return d.ftAll.get(func() (bool, error) {
		// The value is shared by every request, so the load must not die with
		// the (possibly cancelled) request that happened to miss the cache.
		lctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		return settingBoolErr(lctx, d.reader, SettingFulltextAll, false)
	})
}

// txFulltextAll reads the switch inside a transaction (no cache: it must agree
// with the rest of that transaction).
func txFulltextAll(ctx context.Context, tx *sql.Tx) (bool, error) {
	return settingBoolErr(ctx, tx, SettingFulltextAll, false)
}

// ftPending is the set of items the ingest extraction pool has queued or is
// running (design §6.5): the only items the Reader API holds back. It is process
// memory on purpose: a queue does not survive a restart, so neither does the
// hold, and an item the pool never accepted (over the per-fetch cap, queue
// full, shutdown) is served at once with the feed's own content instead of
// waiting out the hold window for text that is not coming.
type ftPending struct {
	mu  sync.Mutex
	ids map[int64]struct{}
}

// MarkFulltextPending records that the pool has queued these items.
func (d *DB) MarkFulltextPending(ids ...int64) {
	d.ftPend.mu.Lock()
	defer d.ftPend.mu.Unlock()
	if d.ftPend.ids == nil {
		d.ftPend.ids = make(map[int64]struct{}, len(ids))
	}
	for _, id := range ids {
		d.ftPend.ids[id] = struct{}{}
	}
}

// ClearFulltextPending forgets an item once its extraction has finished or been
// abandoned (or its queueing failed).
func (d *DB) ClearFulltextPending(ids ...int64) {
	d.ftPend.mu.Lock()
	defer d.ftPend.mu.Unlock()
	for _, id := range ids {
		delete(d.ftPend.ids, id)
	}
}

// HoldPending is the pending set as a JSON array, the value bound as :pending
// next to :hold_cut for HeldSQL. Callers of MarkAllReadBatched with a HoldCut fill
// MarkScope.HoldPending with it.
func (d *DB) HoldPending() string {
	d.ftPend.mu.Lock()
	defer d.ftPend.mu.Unlock()
	if len(d.ftPend.ids) == 0 {
		return "[]"
	}
	// Sorted, so the encoding is deterministic (map order is not). Built by hand: a []int64
	// cannot fail to encode, so there is no error to drop.
	ids := make([]int64, 0, len(d.ftPend.ids))
	for id := range d.ftPend.ids {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	b := append(make([]byte, 0, len(ids)*8), '[')
	for i, id := range ids {
		if i > 0 {
			b = append(b, ',')
		}
		b = strconv.AppendInt(b, id, 10)
	}
	return string(append(b, ']'))
}

// holdArgs are the named arguments HeldSQL needs.
func (d *DB) holdArgs(holdCut int64) []any {
	return []any{sql.Named("hold_cut", holdCut), sql.Named("pending", d.HoldPending())}
}

// FeedFulltextNow reports whether the feed's new items are to be extracted right now: from its current
// choice and the current switch, not what a fetch snapshotted earlier.
func (d *DB) FeedFulltextNow(ctx context.Context, feedID int64) (bool, error) {
	var on bool
	err := d.reader.QueryRowContext(ctx, "SELECT "+feedQueuesSQL("feeds", d.FulltextAll(ctx))+" FROM feeds WHERE id = ?", feedID).Scan(&on)
	return on, err
}
