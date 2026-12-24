package store

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/WPTK/kipple/internal/fetch"
)

// TransientRetryAfter is how long a stored transient extraction failure is reported as is before opening
// the article tries again (design §7.5).
const TransientRetryAfter = time.Hour

// RetriesTransient reports a stored failure that opening the article fetches again: a transient one last
// attempted longer than TransientRetryAfter before now (unix s).
func RetriesTransient(transient bool, attemptedAt, now int64) bool {
	return transient && now-attemptedAt > int64(TransientRetryAfter/time.Second)
}

// FulltextItem is what POST /api/items/{id}/fulltext needs about an item and
// its feed (design §7.5).
type FulltextItem struct {
	ID, FeedID int64
	URL        string
	Mode       *int // items.fulltext_mode
	Effective  int  // WantsWebSQL: 1 when the article is to be read as its web page
	// Showing is the text on screen (ShowingFeed or ShowingWeb), FeedMode the feed's choice and
	// Source what decided Effective.
	Showing, FeedMode, Source string

	// UserAgent is resolved for the feed exactly as a feed fetch resolves it
	// (per-feed override, fetch.user_agent_mode, the remembered browser fallback,
	// custom fetch.user_agent); "" = Kipple's default. RetryUserAgent is tried
	// once after a 403/406 ("" = no retry).
	UserAgent, RetryUserAgent                  string
	AllowPrivateNet, AllowInsecureTLS, NoHTTP2 bool

	// Stored extraction, if any: HTML set means a success, Error set a failure.
	HasRow bool
	HTML   string
	Error  string
	Words  int64
	// ErrorTransient is set when the stored Error is a transient failure
	// (error_class = 'transient'); a NULL class, from before the column
	// existed, counts as permanent. AttemptedAt is the last attempt, unix s.
	ErrorTransient bool
	AttemptedAt    int64
}

// GetFulltextItem loads a live item (a trimmed stub has no row here).
func (d *DB) GetFulltextItem(ctx context.Context, id int64) (it FulltextItem, ok bool, err error) {
	var mode sql.NullInt64
	var ua, html, ferr, eclass sql.NullString
	var row, words, attempted sql.NullInt64
	var priv, insecure, noH2, uaFallback, shows int
	set := d.FetchSettings(ctx)
	err = d.reader.QueryRowContext(ctx, `SELECT i.id, i.feed_id, i.url, i.fulltext_mode, `+WantsWebSQL("i.", set.FulltextAll)+`,
			`+showsWebSQL("i.", set.FulltextAll)+`, `+FeedTextModeSQL("f")+`,
			f.user_agent, f.allow_private_net, f.allow_insecure_tls, f.disable_http2, f.ua_fallback,
			ft.item_id, ft.content_html, ft.error, ft.word_count, ft.error_class, ft.extracted_at
		FROM items i JOIN feeds f ON f.id = i.feed_id LEFT JOIN item_fulltext ft ON ft.item_id = i.id WHERE i.id = ?`, id).
		Scan(&it.ID, &it.FeedID, &it.URL, &mode, &it.Effective, &shows, &it.FeedMode, &ua, &priv, &insecure, &noH2, &uaFallback, &row, &html, &ferr, &words, &eclass, &attempted)
	if errors.Is(err, sql.ErrNoRows) {
		return it, false, nil
	}
	if err != nil {
		return it, false, err
	}
	if mode.Valid {
		m := int(mode.Int64)
		it.Mode = &m
	}
	it.Showing, it.Source = showing(shows), textSource(it.Mode, it.FeedMode, set.FulltextAll)
	it.UserAgent, it.RetryUserAgent = ResolveUserAgent(set, strings.TrimSpace(ua.String), uaFallback == 1)
	it.AllowPrivateNet, it.AllowInsecureTLS, it.NoHTTP2 = priv == 1, insecure == 1, noH2 == 1
	it.HasRow, it.HTML, it.Error, it.Words = row.Valid, html.String, ferr.String, words.Int64
	it.ErrorTransient, it.AttemptedAt = eclass.String == "transient", attempted.Int64
	return it, true, nil
}

// FulltextSave is one extraction outcome. Error non-empty stores a failure
// (content NULL).
type FulltextSave struct {
	HTML, Text, ImageURL, SourceURL string
	WordCount                       int
	Error                           string
	ErrorTransient                  bool // Error is worth retrying later
}

// errorClass is the item_fulltext.error_class value for a failure.
func errorClass(transient bool) string {
	if transient {
		return "transient"
	}
	return "permanent"
}

// SaveFulltext upserts the item's item_fulltext row. A failure never replaces a
// stored success (the earlier content stays readable and Error is only
// reported to the caller).
func (d *DB) SaveFulltext(ctx context.Context, id, now int64, s FulltextSave) error {
	_, err := d.saveFulltext(ctx, id, now, s, "")
	return err
}

// SaveFulltextIfURL is SaveFulltext for a background extraction: it writes only
// while the item still exists with the given URL and its effective full-text
// mode (WantsWebSQL) is still 1, checked in
// the same transaction as the write. A result for a page the item no longer
// points at, or for an item whose full text was switched off meanwhile, is
// dropped. It reports whether a row was written.
func (d *DB) SaveFulltextIfURL(ctx context.Context, id int64, url string, now int64, s FulltextSave) (bool, error) {
	return d.saveFulltext(ctx, id, now, s, url)
}

// itemStillWanted is the WHERE of a guarded save: the item exists and, when
// onlyURL is set, still has that URL and full text still on. ?N is the
// placeholder index of onlyURL.
func itemStillWanted(n string, all bool) string {
	return "EXISTS (SELECT 1 FROM items i WHERE i.id = ?1 AND (" + n + " = '' OR (i.url = " + n + " AND " + WantsWebSQL("i.", all) + " = 1)))"
}

func (d *DB) saveFulltext(ctx context.Context, id, now int64, s FulltextSave, onlyURL string) (written bool, err error) {
	err = d.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		all, err := txFulltextAll(ctx, tx) // read in the same transaction as the guarded write
		if err != nil {
			return err
		}
		var res sql.Result
		if s.Error != "" {
			res, err = tx.ExecContext(ctx, `INSERT INTO item_fulltext (item_id, extracted_at, error, error_class)
				SELECT ?1, ?2, ?3, ?4 WHERE `+itemStillWanted("?5", all)+`
				ON CONFLICT (item_id) DO UPDATE SET error = excluded.error, extracted_at = excluded.extracted_at, error_class = excluded.error_class
				WHERE item_fulltext.content_html IS NULL`, id, now, s.Error, errorClass(s.ErrorTransient), onlyURL)
		} else {
			res, err = tx.ExecContext(ctx, `INSERT INTO item_fulltext (item_id, content_html, content_text, word_count, image_url, source_url, extracted_at, error, error_class)
				SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, NULL WHERE `+itemStillWanted("?8", all)+`
				ON CONFLICT (item_id) DO UPDATE SET content_html = excluded.content_html, content_text = excluded.content_text,
					word_count = excluded.word_count, image_url = excluded.image_url, source_url = excluded.source_url,
					extracted_at = excluded.extracted_at, error = NULL, error_class = NULL`,
				id, s.HTML, s.Text, s.WordCount, nullStr(s.ImageURL), nullStr(s.SourceURL), now, onlyURL)
		}
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		written = n > 0
		return err
	})
	return written, err
}

// KnownItems returns, by uid, which of the items the feed already has as the reader sees them: a live row or a
// trimmed tombstone under the item's uid, a live row under one of its legacy keys (fetch.Item.LegacyKeys) that the
// commit's row checks accept (legacyRowFits), or a tombstone under a legacy key marked Tomb; a key that is the uid of
// another of the items is that item's, as in the commit. Full text uses it to pick the new items worth extracting
// before the commit (design §4.3), and the filters to pre-evaluate only new items; the commit itself stays the
// authority on what is new (it also takes one row for one entry only). A stale answer only moves work. Legacy keys are
// looked up only for items the uids did not find, and only when the feed has a row or a tombstone.
func (d *DB) KnownItems(ctx context.Context, feedID int64, items []fetch.Item) (map[string]bool, error) {
	known := map[string]bool{}
	if len(items) == 0 {
		return known, nil
	}
	uids := make([]string, len(items))
	inDoc := make(map[string]bool, len(items))
	for i := range items {
		uids[i] = items[i].UID
		inDoc[items[i].UID] = true
	}
	if err := d.knownKeys(ctx, feedID, uids, func(r knownRow) { known[r.uid] = true }); err != nil {
		return nil, err
	}
	if len(known) == 0 {
		// Nothing found by uid: a feed with no row and no tombstone has nothing a legacy key could find either, so
		// its items' keys are not made at all (a new feed, or one whose entries all have new ids).
		var has bool
		if err := d.reader.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM items WHERE feed_id = ?1)
			OR EXISTS(SELECT 1 FROM trimmed_items WHERE feed_id = ?1)`, feedID).Scan(&has); err != nil {
			return nil, err
		}
		if !has {
			return known, nil
		}
	}
	type holder struct {
		it *fetch.Item     // the item that has the key
		k  fetch.LegacyKey // the key, as that item has it
	}
	var keys []string
	holders := map[string][]holder{} // legacy key -> the items that have it
	for i := range items {
		it := &items[i]
		if known[it.UID] {
			continue
		}
		for _, k := range it.LegacyKeys() {
			if inDoc[k.UID] {
				continue // another item owns the key
			}
			if _, ok := holders[k.UID]; !ok {
				keys = append(keys, k.UID)
			}
			holders[k.UID] = append(holders[k.UID], holder{it, k})
		}
	}
	if len(keys) == 0 {
		return known, nil
	}
	err := d.knownKeys(ctx, feedID, keys, func(r knownRow) {
		for _, h := range holders[r.uid] {
			if r.tomb && h.k.Tomb || !r.tomb && legacyRowFits(h.it, h.k, r.url, r.title) {
				known[h.it.UID] = true
			}
		}
	})
	if err != nil {
		return nil, err
	}
	return known, nil
}

// knownRow is a live row (tomb false, with its URL and title, as existingRow has them) or a tombstone (tomb true) knownKeys found under uid.
type knownRow struct {
	uid, url, title string
	tomb            bool
}

// knownKeys calls found for each of keys the feed has a live row or a tombstone under.
func (d *DB) knownKeys(ctx context.Context, feedID int64, keys []string, found func(knownRow)) error {
	b, err := jsonText(keys)
	if err != nil {
		return err
	}
	rows, err := d.reader.QueryContext(ctx, `WITH u(uid) AS MATERIALIZED (SELECT value FROM json_each(?2))
		SELECT 0, uid, `+storedAddressSQL("url")+`, `+storedWordsSQL("title")+` FROM items WHERE feed_id = ?1 AND uid IN (SELECT uid FROM u)
		UNION ALL
		SELECT 1, uid, '', '' FROM trimmed_items WHERE feed_id = ?1 AND uid IN (SELECT uid FROM u)`, feedID, b)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var kind int
		var r knownRow
		if err := rows.Scan(&kind, &r.uid, &r.url, &r.title); err != nil {
			return err
		}
		r.tomb = kind == 1
		found(r)
	}
	return rows.Err()
}
