package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/WPTK/kipple/internal/feedurl"
	"github.com/WPTK/kipple/internal/fetch"
)

// NewFeed describes a subscription to insert. Only URL is required.
type NewFeed struct {
	URL             string
	FolderID        int64 // 0 = default folder
	IntervalMinutes int   // 0 = inherit
	Retention       *int  // nil = inherit
	DedupMode       string
	AllowPrivateNet bool
	NextFetchAt     int64 // 0 = now
}

// AddFeed inserts a feed due immediately (next_fetch_at = now unless set).
func (d *DB) AddFeed(ctx context.Context, f NewFeed) (int64, error) {
	key, norm, err := feedurl.KeyAndNormalize(f.URL)
	if err != nil {
		return 0, fmt.Errorf("store: add feed: %w", err)
	}
	host, _ := feedurl.Host(norm)
	if f.FolderID == 0 {
		f.FolderID = 1
	}
	if f.DedupMode == "" {
		f.DedupMode = fetch.DedupAuto
	}
	next := f.NextFetchAt
	if next == 0 {
		next = d.clock.Now().Unix()
	}
	var interval, retention any
	if f.IntervalMinutes > 0 {
		interval = f.IntervalMinutes
	}
	if f.Retention != nil {
		retention = *f.Retention
	}
	var id int64
	err = d.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `INSERT INTO feeds
			(folder_id, url, url_key, host, interval_minutes, retention, dedup_mode, allow_private_net, next_fetch_at)
			VALUES (?,?,?,?,?,?,?,?,?)`,
			f.FolderID, norm, key, host, interval, retention, f.DedupMode, boolInt(f.AllowPrivateNet), next)
		if err != nil {
			return err
		}
		id, err = res.LastInsertId()
		return err
	})
	return id, err
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// FindFeedByURL matches a URL against url_key and url_original_key (so http and
// https variants and pre-migration URLs collide). found is false when no feed
// matches. The key is feedurl.StoredKey, so a feed saved before the host-name length rule is still found.
func FindFeedByURL(ctx context.Context, q Querier, u string) (id int64, found bool, err error) {
	key, err := feedurl.StoredKey(u)
	if err != nil {
		return 0, false, err
	}
	err = q.QueryRowContext(ctx,
		"SELECT id FROM feeds WHERE url_key = ?1 OR url_original_key = ?1 LIMIT 1", key).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, false, nil
	}
	return id, err == nil, err
}

// SubscribedURLs reports, in one query, which of urls match a feed the way
// FindFeedByURL does (url_key or url_original_key). A URL whose key cannot be
// computed is not subscribed.
func SubscribedURLs(ctx context.Context, q Querier, urls []string) (map[string]bool, error) {
	out := make(map[string]bool, len(urls))
	byKey := make(map[string][]string, len(urls))
	keys := make([]string, 0, len(urls))
	for _, u := range urls {
		k, err := feedurl.Key(u)
		if err != nil {
			continue
		}
		if _, seen := byKey[k]; !seen {
			keys = append(keys, k)
		}
		byKey[k] = append(byKey[k], u)
	}
	if len(keys) == 0 {
		return out, nil
	}
	b, err := json.Marshal(keys)
	if err != nil {
		return nil, err
	}
	rows, err := q.QueryContext(ctx, `SELECT k.value FROM json_each(?) AS k
		WHERE EXISTS (SELECT 1 FROM feeds WHERE url_key = k.value OR url_original_key = k.value)`, string(b))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var k string
		if err := rows.Scan(&k); err != nil {
			return nil, err
		}
		for _, u := range byKey[k] {
			out[u] = true
		}
	}
	return out, rows.Err()
}

const snapshotCols = `id, url, host, enabled, etag, last_modified, body_hash, user_agent, http_auth,
	ignore_http_cache, disable_http2, allow_insecure_tls, allow_private_net, dedup_mode, rekey_pending,
	interval_minutes, retention, redirect_to, redirect_kind, redirect_count,
	consecutive_failures, initial_read_before, last_success_at, ua_fallback, url_original IS NOT NULL, url_succeeded,
	coalesce(ttl_hint_s, 0)`

// FeedSnapshots runs a snapshot query (`where` is appended after FROM feeds,
// e.g. "WHERE id = ?") on the reader pool and resolves the settings-dependent
// fields: the effective interval, User-Agent and TTL flag.
func (d *DB) feedSnapshots(ctx context.Context, set FetchSettings, where string, args ...any) ([]fetch.Snapshot, error) {
	rows, err := d.reader.QueryContext(ctx, "SELECT "+snapshotCols+", "+feedQueuesSQL("feeds", set.FulltextAll)+" FROM feeds "+where, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []fetch.Snapshot
	for rows.Next() {
		var s fetch.Snapshot
		var etag, lm, bh, ua, auth, rto, rkind sql.NullString
		var interval, retention, irb, lsa sql.NullInt64
		var enabled, ignore, h2, insecure, private, rekey, uaFallback, changed, urlOK int
		if err := rows.Scan(&s.ID, &s.URL, &s.Host, &enabled, &etag, &lm, &bh, &ua, &auth,
			&ignore, &h2, &insecure, &private, &s.DedupMode, &rekey,
			&interval, &retention, &rto, &rkind, &s.Redirect.Count,
			&s.ConsecutiveFailures, &irb, &lsa, &uaFallback, &changed, &urlOK, &s.DocTTLS, &s.Fulltext); err != nil {
			return nil, err
		}
		s.Enabled = enabled == 1
		s.ETag, s.LastModified, s.BodyHash, s.HTTPAuth = etag.String, lm.String, bh.String, auth.String
		s.IgnoreHTTPCache, s.DisableHTTP2, s.AllowInsecureTLS, s.AllowPrivateNet = ignore == 1, h2 == 1, insecure == 1, private == 1
		s.RekeyPending = rekey == 1
		s.Redirect.To, s.Redirect.Kind = rto.String, rkind.String
		s.IntervalMinutes = int(interval.Int64)
		s.Retention = -1
		if retention.Valid {
			s.Retention = int(retention.Int64)
		}
		s.InitialReadBefore, s.LastSuccessAt, s.URLChanged, s.URLSucceeded = irb.Int64, lsa.Int64, changed == 1, urlOK == 1
		iv := set.IntervalMinutes
		if s.IntervalMinutes > 0 {
			iv = s.IntervalMinutes
		}
		s.IntervalS = fetch.IntervalSeconds(iv)
		s.UAFallback = uaFallback == 1
		s.UserAgent, s.RetryUserAgent = ResolveUserAgent(set, strings.TrimSpace(ua.String), s.UAFallback)
		s.HonorTTL, s.SlotSalt = set.HonorTTL, set.SlotSalt
		out = append(out, s)
	}
	return out, rows.Err()
}

// maxPlan is more seconds ahead than a feed is ever planned: the longest interval is a week, and such a feed is planned one
// and a half of them ahead at most (fetch.NextOnSuccess). One planned later came so with a restored library, or from a
// clock that was wrong: it is due.
const maxPlan = 14 * 86400

// DueFeeds returns enabled feeds with next_fetch_at <= now, or later than any plan, oldest first.
func (d *DB) DueFeeds(ctx context.Context, set FetchSettings, now int64, limit int) ([]fetch.Snapshot, error) {
	return d.DueFeedsExcept(ctx, set, now, limit, nil, nil)
}

// DueFeedsExcept is DueFeeds without the feeds on skipHosts or with an id in
// skipIDs. The scheduler passes the hosts under a Retry-After hold and the feeds
// it cannot start now (in flight, backed off): filtering them in the query, not
// after the LIMIT, keeps a large batch of blocked feeds (hundreds of channels on
// one held host) from filling every page and starving the rest.
func (d *DB) DueFeedsExcept(ctx context.Context, set FetchSettings, now int64, limit int, skipHosts []string, skipIDs []int64) ([]fetch.Snapshot, error) {
	if len(skipHosts) == 0 && len(skipIDs) == 0 {
		return d.feedSnapshots(ctx, set, "WHERE enabled = 1 AND (next_fetch_at <= ? OR next_fetch_at > ?) ORDER BY next_fetch_at LIMIT ?", now, now+maxPlan, limit)
	}
	if skipHosts == nil {
		skipHosts = []string{}
	}
	if skipIDs == nil {
		skipIDs = []int64{}
	}
	hosts, err := json.Marshal(skipHosts)
	if err != nil {
		return nil, err
	}
	ids, err := json.Marshal(skipIDs)
	if err != nil {
		return nil, err
	}
	return d.feedSnapshots(ctx, set, `WHERE enabled = 1 AND (next_fetch_at <= ? OR next_fetch_at > ?)
		AND host NOT IN (SELECT value FROM json_each(?))
		AND id NOT IN (SELECT value FROM json_each(?))
		ORDER BY next_fetch_at LIMIT ?`, now, now+maxPlan, string(hosts), string(ids), limit)
}

// EnabledFeeds returns every enabled feed, the soonest due first and by id among equals (for refresh-all and
// retention runs).
func (d *DB) EnabledFeeds(ctx context.Context, set FetchSettings) ([]fetch.Snapshot, error) {
	return d.feedSnapshots(ctx, set, "WHERE enabled = 1 ORDER BY next_fetch_at, id")
}

// FeedSnapshot returns one feed regardless of enabled; ok is false when it does not exist.
func (d *DB) FeedSnapshot(ctx context.Context, set FetchSettings, id int64) (fetch.Snapshot, bool, error) {
	l, err := d.feedSnapshots(ctx, set, "WHERE id = ?", id)
	if err != nil || len(l) == 0 {
		return fetch.Snapshot{}, false, err
	}
	return l[0], true, nil
}

// FetchSettings loads the fetch settings on the reader pool.
func (d *DB) FetchSettings(ctx context.Context) FetchSettings {
	return LoadFetchSettings(ctx, d.reader)
}

// BrowserUA is the browser User-Agent for requests that Kipple's own is
// refused on: the custom fetch.user_agent setting, else fetch.BrowserUserAgent.
// Feed fetches, article extraction and the image proxy's hotlink retries all
// take it from here.
func BrowserUA(set FetchSettings) string {
	if set.UserAgent != "" {
		return set.UserAgent
	}
	return fetch.BrowserUserAgent
}

// ResolveUserAgent picks the User-Agent for a fetch and the one to retry with
// on a 403/406 ("" = no retry). The per-feed override beats everything and never
// retries. Otherwise the mode decides: default = Kipple's UA (custom setting is
// only used in place of the browser string); browser_always = browser UA;
// browser_on_failure = Kipple's UA until a retry as a browser worked for this feed.
func ResolveUserAgent(set FetchSettings, feedUA string, uaFallback bool) (ua, retry string) {
	if feedUA != "" {
		return feedUA, ""
	}
	browser := BrowserUA(set)
	switch set.UAMode {
	case UAModeAlways:
		return browser, ""
	case UAModeDefault:
		return "", ""
	default: // browser_on_failure, and anything unrecognized
		if uaFallback {
			return browser, ""
		}
		return "", browser
	}
}

// MoveNextFetch sets a feed's next fetch to `to` when it lies between from and until, or later than any plan made then
// (maxPlan), and reports whether it did.
func (d *DB) MoveNextFetch(ctx context.Context, feedID, from, until, to int64) (moved bool, err error) {
	err = d.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		r, err := tx.ExecContext(ctx, "UPDATE feeds SET next_fetch_at = ? WHERE id = ? AND (next_fetch_at BETWEEN ? AND ? OR next_fetch_at > ?)",
			to, feedID, from, until, until+maxPlan)
		if err != nil {
			return err
		}
		n, err := r.RowsAffected()
		moved = n > 0
		return err
	})
	return moved, err
}

// SetFeedUAFallback remembers that a feed needs the browser User-Agent. It is
// bound to the URL the fetch used (or, when that very commit migrated the feed
// after a permanent redirect, the URL it moved to; "" otherwise): a URL edit
// between the commit and this write must not mark the new URL, which was never tried.
func (d *DB) SetFeedUAFallback(ctx context.Context, feedID int64, fetchedURL, migratedTo string) error {
	return d.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, "UPDATE feeds SET ua_fallback = 1 WHERE id = ? AND (url = ? OR url = NULLIF(?, ''))", feedID, fetchedURL, migratedTo)
		return err
	})
}
