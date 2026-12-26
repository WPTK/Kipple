package store

import (
	"context"
	"database/sql"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/fetch"
)

func (e *env) seedFetchLog(feedID int64, n int, startedAt func(i int) int64, outcome string, keep int) {
	e.t.Helper()
	for i := 0; i < n; i++ {
		e.exec(`INSERT INTO fetch_log (feed_id, trigger, started_at, duration_ms, outcome, keep)
			VALUES (?, 'scheduled', ?, 5, ?, ?)`, feedID, startedAt(i), outcome, keep)
	}
}

// The age cut deletes the rows past 14 days, keeps the 50 newest rows, the last
// 10 errors and every keep = 1 row, and reads only the expired rows plus the
// first one inside the limit, however long the rest of the history is.
func TestCapFetchLogReadsOnlyExpiredRows(t *testing.T) {
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	now := e.clk.Now().Unix()
	day := int64(86400)

	e.exec("DELETE FROM fetch_log WHERE feed_id = ?", id)
	e.seedFetchLog(id, 3, func(i int) int64 { return now - 30*day + int64(i) }, "ok", 0)   // expired
	e.seedFetchLog(id, 1, func(i int) int64 { return now - 29*day }, "error", 0)           // expired, but one of the last 10 errors
	e.seedFetchLog(id, 1, func(i int) int64 { return now - 28*day }, "ok", 1)              // expired, kept
	e.seedFetchLog(id, 400, func(i int) int64 { return now - 10*day + int64(i) }, "ok", 0) // inside the limit

	var last int64
	var read int
	require.NoError(t, e.db.WithWrite(e.ctx, func(ctx context.Context, tx *sql.Tx) error {
		var err error
		last, read, err = expiredFetchLogBound(ctx, tx, id, now-14*day)
		return err
	}))
	require.NotZero(t, last)
	require.Equal(t, 6, read, "five expired rows and the first row inside the limit")

	require.NoError(t, e.db.WithWrite(e.ctx, func(ctx context.Context, tx *sql.Tx) error {
		return capFetchLog(ctx, tx, id, now)
	}))
	require.Equal(t, 0, e.count("SELECT count(*) FROM fetch_log WHERE feed_id = ? AND outcome = 'ok' AND keep = 0 AND started_at < ?", id, now-14*day))
	require.Equal(t, 1, e.count("SELECT count(*) FROM fetch_log WHERE feed_id = ? AND outcome = 'error'", id))
	require.Equal(t, 1, e.count("SELECT count(*) FROM fetch_log WHERE feed_id = ? AND keep = 1", id))
	require.Equal(t, 400, e.count("SELECT count(*) FROM fetch_log WHERE feed_id = ? AND started_at >= ?", id, now-14*day))
}

// Nothing is read past the oldest row when it is inside the limit.
func TestCapFetchLogNothingExpired(t *testing.T) {
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	now := e.clk.Now().Unix()
	e.exec("DELETE FROM fetch_log WHERE feed_id = ?", id)
	e.seedFetchLog(id, 300, func(i int) int64 { return now - 5*86400 + int64(i) }, "ok", 0)
	var last int64
	var read int
	require.NoError(t, e.db.WithWrite(e.ctx, func(ctx context.Context, tx *sql.Tx) error {
		var err error
		last, read, err = expiredFetchLogBound(ctx, tx, id, now-14*86400)
		return err
	}))
	require.Zero(t, last)
	require.Equal(t, 1, read)
}

// The 50-row floor holds: a feed whose history is all past the limit keeps its
// newest 50 rows.
func TestCapFetchLogKeepsTheFloor(t *testing.T) {
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	now := e.clk.Now().Unix()
	e.exec("DELETE FROM fetch_log WHERE feed_id = ?", id)
	e.seedFetchLog(id, 80, func(i int) int64 { return now - 60*86400 + int64(i) }, "ok", 0)
	require.NoError(t, e.db.WithWrite(e.ctx, func(ctx context.Context, tx *sql.Tx) error {
		return capFetchLog(ctx, tx, id, now)
	}))
	require.Equal(t, 50, e.count("SELECT count(*) FROM fetch_log WHERE feed_id = ?", id))
	// The 50 that stay are the newest ones (rows 30 to 79 of the 80 written), not the oldest.
	base := now - 60*86400
	require.Equal(t, base+30, scalar[int64](t, e.db.Reader(), "SELECT min(started_at) FROM fetch_log WHERE feed_id = ?", id))
	require.Equal(t, base+79, scalar[int64](t, e.db.Reader(), "SELECT max(started_at) FROM fetch_log WHERE feed_id = ?", id))
}

// The rows a feed's log keeps past the age limit have a limit of their own: the newest keptFetchLogRows of them stay.
func TestKeptFetchLogRowsAreCapped(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	old := e.clk.Now().Unix() - 100*86400
	e.seedFetchLog(id, 80, func(i int) int64 { return old + int64(i) }, "ok", 1)

	// Two documents that share no guid: the second is logged as guid_churn_suspected, which is such a row.
	e.fetchBody(id, rss(numbered(25)...))
	second := numbered(25)
	for i := range second {
		second[i].guid = "other-" + second[i].guid
	}
	e.fetchBody(id, rss(second...))
	require.Equal(t, 1, e.count("SELECT count(*) FROM fetch_log WHERE note LIKE '%guid_churn_suspected%' AND keep = 1"))
	require.Equal(t, 50, e.count("SELECT count(*) FROM fetch_log WHERE feed_id = ? AND keep = 1", id))
	require.Equal(t, old+31, scalar[int64](t, e.db.Reader(), "SELECT min(started_at) FROM fetch_log WHERE feed_id = ?", id), "the oldest go first")

	// Those of the last 14 days all stay.
	busy := e.addFeed("http://b.example/feed")
	e.seedFetchLog(busy, 80, func(i int) int64 { return e.clk.Now().Unix() - 3600 + int64(i) }, "ok", 1)
	e.fetchBody(busy, rss(numbered(25)...))
	e.fetchBody(busy, rss(second...))
	require.Equal(t, 81, e.count("SELECT count(*) FROM fetch_log WHERE feed_id = ? AND keep = 1", busy))
}

// The log of a feed lists as many of those rows, the newest, and all rows of the last 14 days.
func TestFetchLogListsTheNewestKeptRows(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id, other := e.addFeed("http://a.example/feed"), e.addFeed("http://b.example/feed")
	now := e.clk.Now().Unix()
	e.seedFetchLog(id, 80, func(i int) int64 { return now - 100*86400 + int64(i) }, "ok", 1)
	e.seedFetchLog(id, 60, func(i int) int64 { return now - 3600 + int64(i) }, "ok", 0)
	e.seedFetchLog(other, 60, func(i int) int64 { return now - 3600 + int64(i) }, "ok", 1)
	rows, found, err := e.db.FetchLog(e.ctx, id)
	require.NoError(t, err)
	require.True(t, found)
	require.Len(t, rows, 60+50)
	require.Equal(t, now-100*86400+30, rows[109].StartedAt)
	rows, _, err = e.db.FetchLog(e.ctx, other)
	require.NoError(t, err)
	require.Len(t, rows, 60, "all of the last 14 days")
}

// A row from an older release can hold the words of a failure whole, so they are cut when read too.
func TestLongWordsOfOldFailuresAreCut(t *testing.T) {
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	words := strings.Repeat("a", 400_000)
	e.seedFetchLog(id, 1, func(int) int64 { return e.clk.Now().Unix() }, "error", 0)
	e.exec("UPDATE fetch_log SET error = ? WHERE feed_id = ?", words, id)
	e.exec("UPDATE feeds SET last_error = ?, last_error_class = 'connect', consecutive_failures = 1 WHERE id = ?", words, id)

	log, found, err := e.db.FetchLog(e.ctx, id)
	require.NoError(t, err)
	require.True(t, found)
	health, err := e.db.FeedHealth(e.ctx)
	require.NoError(t, err)
	feeds, err := e.db.UIFeeds(e.ctx, StatusEnv{})
	require.NoError(t, err)
	for _, got := range []*string{log[0].Error, health[0].LastError, feeds[0].LastError} {
		require.NotNil(t, got)
		require.Len(t, *got, fetch.MaxWords)
	}
}

// The log of a feed in a restored library can hold rows of any length: the newest are given, up to maxFetchLogBytes.
func TestFetchLogIsBounded(t *testing.T) {
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	for range 20 {
		e.exec(`INSERT INTO fetch_log (feed_id, trigger, started_at, duration_ms, outcome, note)
			VALUES (?, 'scheduled', ?, 5, 'ok', printf('%.*c', 500000, 'n'))`, id, e.clk.Now().Unix())
	}
	last := scalar[int64](t, e.db.Reader(), "SELECT max(id) FROM fetch_log WHERE feed_id = ?", id)

	log, _, err := e.db.FetchLog(e.ctx, id)
	require.NoError(t, err)
	require.Equal(t, last, log[0].ID)
	require.Len(t, log, maxFetchLogBytes/500_000+1)
}
