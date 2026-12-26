package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/clock"
	"github.com/WPTK/kipple/internal/fetch"
	"github.com/WPTK/kipple/internal/sanitize"
)

var base = time.Date(2026, 9, 24, 12, 0, 0, 0, time.UTC)

type env struct {
	t   testing.TB
	db  *DB
	clk *clock.Fake
	ctx context.Context
}

func newEnv(t *testing.T) *env {
	t.Helper()
	clk := clock.NewFake(base)
	db, err := Open(context.Background(), Options{Path: filepath.Join(t.TempDir(), "kipple.db"), Clock: clk})
	require.NoError(t, err)
	t.Cleanup(func() { _ = db.Close() })
	return &env{t: t, db: db, clk: clk, ctx: context.Background()}
}

func (e *env) exec(q string, args ...any) {
	e.t.Helper()
	require.NoError(e.t, e.db.WithWrite(e.ctx, func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, q, args...)
		return err
	}))
}

func (e *env) count(q string, args ...any) int {
	e.t.Helper()
	return scalar[int](e.t, e.db.Reader(), q, args...)
}

func (e *env) addFeed(url string) int64 {
	e.t.Helper()
	id, err := e.db.AddFeed(e.ctx, NewFeed{URL: url, AllowPrivateNet: true})
	require.NoError(e.t, err)
	return id
}

func (e *env) snap(id int64) fetch.Snapshot {
	e.t.Helper()
	s, ok, err := e.db.FeedSnapshot(e.ctx, e.db.FetchSettings(e.ctx), id)
	require.NoError(e.t, err)
	require.True(e.t, ok)
	s.Trigger = fetch.TriggerScheduled
	return s
}

type spec struct {
	guid, title, body string
	age               time.Duration // published = base - age
	noDate            bool
}

func rss(specs ...spec) []byte {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title><link>https://ex.com/</link>`)
	for _, s := range specs {
		if s.title == "" {
			s.title = "title " + s.guid
		}
		if s.body == "" {
			s.body = "<p>body " + s.guid + "</p>"
		}
		fmt.Fprintf(&b, `<item><guid>%s</guid><title>%s</title><link>https://ex.com/%s</link><description><![CDATA[%s]]></description>`,
			s.guid, s.title, s.guid, s.body)
		if !s.noDate {
			fmt.Fprintf(&b, `<pubDate>%s</pubDate>`, base.Add(-s.age).Format(time.RFC1123Z))
		}
		b.WriteString(`</item>`)
	}
	b.WriteString(`</channel></rss>`)
	return []byte(b.String())
}

// numbered makes n items g0..g(n-1); g0 is the oldest, published one minute apart.
func numbered(n int) []spec {
	out := make([]spec, n)
	for i := range out {
		out[i] = spec{guid: fmt.Sprintf("g%d", i), age: time.Duration(n-i) * time.Minute}
	}
	return out
}

func (e *env) okResult(snap fetch.Snapshot, body []byte) *fetch.Result {
	e.t.Helper()
	feed, err := fetch.ParseFeed(body, fetch.ParseOptions{FeedURL: snap.URL, DedupMode: snap.DedupMode, Content: sanitize.ContentIn})
	require.NoError(e.t, err)
	now := e.clk.Now()
	return &fetch.Result{
		Snap: snap, StartedAt: now, Outcome: fetch.OutcomeOK, Status: 200, Feed: feed, FinalURL: snap.URL,
		SetValidators: true, ETag: `"e1"`, LastModified: "Wed, 01 Jan 2025 10:00:00 GMT", BodyHash: "bh1",
		Redirect: fetch.RedirectDecision{Action: fetch.RedirectClear}, TTLHintS: 0,
		NextFetchAt: now.Add(30 * time.Minute), CurrentDelayS: 1800, Notes: feed.Notes,
	}
}

func (e *env) commit(res *fetch.Result) CommitInfo {
	e.t.Helper()
	info, err := e.db.CommitFetch(e.ctx, res)
	require.NoError(e.t, err)
	return info
}

func (e *env) fetchBody(id int64, body []byte) CommitInfo {
	return e.commit(e.okResult(e.snap(id), body))
}

func TestCommitInsertUpdateAndOrdering(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")

	info := e.fetchBody(id, rss(
		spec{guid: "newest", age: time.Hour}, spec{guid: "oldest", age: 3 * time.Hour}, spec{guid: "mid", age: 2 * time.Hour}))
	require.Equal(t, 3, info.New)
	// ids ascend with publication order regardless of document order
	require.Equal(t, []string{"oldest", "mid", "newest"}, func() []string {
		rows, err := e.db.Reader().Query(`SELECT i.title FROM items i ORDER BY id`)
		require.NoError(t, err)
		defer rows.Close()
		var out []string
		for rows.Next() {
			var s string
			require.NoError(t, rows.Scan(&s))
			out = append(out, strings.TrimPrefix(s, "title "))
		}
		return out
	}())
	require.Equal(t, 3, e.count("SELECT count(*) FROM items_fts WHERE items_fts MATCH 'body'"), "FTS rows follow the inserts")

	// feed bookkeeping
	require.Equal(t, "Feed", scalar[string](t, e.db.Reader(), "SELECT title FROM feeds WHERE id=?", id))
	require.Equal(t, "https://ex.com/", scalar[string](t, e.db.Reader(), "SELECT site_url FROM feeds WHERE id=?", id))
	require.Equal(t, `"e1"`, scalar[string](t, e.db.Reader(), "SELECT etag FROM feeds WHERE id=?", id))
	require.Equal(t, base.Add(30*time.Minute).Unix(), scalar[int64](t, e.db.Reader(), "SELECT next_fetch_at FROM feeds WHERE id=?", id))
	require.Equal(t, base.Unix(), scalar[int64](t, e.db.Reader(), "SELECT last_new_items_at FROM feeds WHERE id=?", id))
	require.Equal(t, 1, e.count("SELECT count(*) FROM fetch_log WHERE outcome='ok' AND new_items=3 AND first_item_id IS NOT NULL"))
	require.Equal(t, info.NewIDs[0], scalar[int64](t, e.db.Reader(), "SELECT first_item_id FROM fetch_log"))
	require.Equal(t, info.NewIDs[2], scalar[int64](t, e.db.Reader(), "SELECT last_item_id FROM fetch_log"))
	require.Equal(t, info.NewIDs[2], scalar[int64](t, e.db.Reader(), "SELECT CAST(value AS INTEGER) FROM settings WHERE key='sys.id_high_water'"))

	// user state survives a content update; an identical refetch does nothing
	e.exec("UPDATE items SET read=1, starred=1 WHERE title='title mid'")
	info = e.fetchBody(id, rss(spec{guid: "newest", age: time.Hour}, spec{guid: "oldest", age: 3 * time.Hour}, spec{guid: "mid", age: 2 * time.Hour}))
	require.Zero(t, info.New+info.Updated)

	e.clk.Advance(time.Hour)
	info = e.fetchBody(id, rss(
		spec{guid: "newest", age: time.Hour}, spec{guid: "oldest", age: 3 * time.Hour},
		spec{guid: "mid", age: 2 * time.Hour, title: "renamed", body: "<p>entirely new text</p>"}))
	require.Equal(t, 1, info.Updated)
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE title='renamed' AND read=1 AND starred=1 AND content_changed_at=?", e.clk.Now().Unix()))
	require.Equal(t, 1, e.count("SELECT count(*) FROM items_fts WHERE items_fts MATCH 'entirely'"))
	require.Equal(t, 0, e.count("SELECT count(*) FROM items_fts WHERE items_fts MATCH 'renamed' AND 0"))
	e.exec("INSERT INTO items_fts(items_fts) VALUES('integrity-check')")
}

// What an entry says of its files is stored as JSON, in which a character can take six bytes, by a database whose memory
// the collector does not count: it is held to a length for each part and for the list.
func TestTheListOfAnEntrysFilesIsBounded(t *testing.T) {
	const limit = 256 << 10
	long := strings.Repeat("&lt;", 300_000)
	for name, in := range map[string]string{
		"a type":         `<enclosure url="https://e.example/a.mp3" type="` + long + `" length="1"/>`,
		"a length":       `<enclosure url="https://e.example/a.mp3" type="audio/mpeg" length="` + long + `"/>`,
		"many files":     numberedText(20_000, `<enclosure url="https://e.example/%d.mp3" type="audio/mpeg" length="1"/>`),
		"long addresses": numberedText(10, `<enclosure url="https://e.example/%d?`+strings.Repeat("&amp;", 40_000)+`"/>`),
	} {
		e := newEnv(t)
		id := e.addFeed("https://e.example/feed")
		e.fetchBody(id, []byte(`<rss version="2.0"><channel><title>t</title><item><guid>1</guid><title>a</title>`+in+`</item></channel></rss>`))
		stored := scalar[string](t, e.db.Reader(), `SELECT enclosures_json FROM item_content`)
		require.LessOrEqual(t, len(stored), limit, name)
		var files []fetch.Enclosure
		require.NoError(t, json.Unmarshal([]byte(stored), &files), name)
		require.NotEmpty(t, files, name)
		require.True(t, strings.HasPrefix(files[0].URL, "https://e.example/"), name)
	}
}

func numberedText(n int, format string) string {
	var b strings.Builder
	for i := range n {
		fmt.Fprintf(&b, format, i)
	}
	return b.String()
}

func TestMissingDateUsesCrawlTimeAndClampsFuture(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.fetchBody(id, rss(
		spec{guid: "undated", noDate: true},
		spec{guid: "future", age: -400 * 24 * time.Hour},
		spec{guid: "old", age: 48 * time.Hour}))
	crawl := scalar[int64](t, e.db.Reader(), "SELECT id/1000000 FROM items WHERE title='title undated'")
	require.Equal(t, crawl, scalar[int64](t, e.db.Reader(), "SELECT published_at FROM items WHERE title='title undated'"))
	require.Equal(t, crawl, scalar[int64](t, e.db.Reader(), "SELECT sort_at FROM items WHERE title='title undated'"))
	fid := scalar[int64](t, e.db.Reader(), "SELECT id FROM items WHERE title='title future'")
	require.Equal(t, fid/1000000, scalar[int64](t, e.db.Reader(), "SELECT sort_at FROM items WHERE id=?", fid), "future date clamped to the crawl second")
	require.Greater(t, scalar[int64](t, e.db.Reader(), "SELECT published_at FROM items WHERE id=?", fid), fid/1000000, "published_at itself is untouched")
}

func TestRetentionCapStarredExemptAndLedger(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id) // unlimited while loading
	e.fetchBody(id, rss(numbered(300)...))
	require.Equal(t, 300, e.count("SELECT count(*) FROM items"))

	// star the 5 oldest so they would be the first to go
	e.exec("UPDATE items SET starred = 1 WHERE id IN (SELECT id FROM items ORDER BY id LIMIT 5)")
	e.exec("UPDATE items SET read = 1 WHERE id IN (SELECT id FROM items ORDER BY id LIMIT 20 OFFSET 5)")
	e.exec("UPDATE feeds SET retention = 50 WHERE id = ?", id)

	n, err := e.db.TrimOnly(e.ctx, id, fetch.TriggerRetention)
	require.NoError(t, err)
	require.EqualValues(t, 245, n)
	require.Equal(t, 55, e.count("SELECT count(*) FROM items"), "50 unstarred + 5 starred")
	require.Equal(t, 5, e.count("SELECT count(*) FROM items WHERE starred = 1"))
	require.Equal(t, 245, e.count("SELECT count(*) FROM trimmed_items"))
	require.Equal(t, 245, e.count("SELECT count(*) FROM trimmed_content"))
	require.Equal(t, 20, e.count("SELECT count(*) FROM trimmed_items WHERE read = 1"), "the ledger keeps the read flag")
	require.Equal(t, 225, e.count("SELECT trimmed_unread_count FROM feeds WHERE id = ?", id))
	require.NotZero(t, e.count("SELECT trimmed_unread_since FROM feeds WHERE id = ?", id))
	require.Equal(t, 55, e.count("SELECT count(*) FROM item_content"), "content cascades with the item")
	// the 50 newest unstarred survive
	require.Equal(t, 50, e.count("SELECT count(*) FROM items WHERE starred = 0 AND title >= 'title g250' AND title <= 'title g299'"))
	require.Equal(t, 1, e.count("SELECT count(*) FROM fetch_log WHERE outcome='trim_only' AND trimmed_items=245 AND trigger='retention'"))
	e.exec("INSERT INTO items_fts(items_fts) VALUES('integrity-check')")
	require.Equal(t, 55, e.count("SELECT count(*) FROM items_fts WHERE items_fts MATCH 'body'"), "FTS rows removed with the trim")

	// tombstones: re-seeing the whole document inserts nothing and bumps last_seen_at
	e.clk.Advance(2 * time.Hour)
	info := e.fetchBody(id, rss(numbered(300)...))
	require.Zero(t, info.New, "a tombstoned uid is never re-inserted")
	require.Equal(t, 55, e.count("SELECT count(*) FROM items"))
	require.Equal(t, 245, e.count("SELECT count(*) FROM trimmed_items WHERE last_seen_at = ?", e.clk.Now().Unix()))

	// unstarring makes an item eligible at the next trim
	e.exec("UPDATE items SET starred = 0 WHERE starred = 1")
	n, err = e.db.TrimOnly(e.ctx, id, fetch.TriggerRetention)
	require.NoError(t, err)
	require.EqualValues(t, 5, n)
	require.Equal(t, 50, e.count("SELECT count(*) FROM items"))
}

func TestRetentionUnlimitedAndDefault(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id)
	e.fetchBody(id, rss(numbered(320)...))
	n, err := e.db.TrimOnly(e.ctx, id, fetch.TriggerRetention)
	require.NoError(t, err)
	require.Zero(t, n)
	require.Equal(t, 320, e.count("SELECT count(*) FROM items"), "N = 0 is unlimited")

	// inherit: default 250 applies, and retention.default is read from settings
	e.exec("UPDATE feeds SET retention = NULL WHERE id = ?", id)
	n, err = e.db.TrimOnly(e.ctx, id, fetch.TriggerRetention)
	require.NoError(t, err)
	require.EqualValues(t, 70, n)
	e.exec(`INSERT INTO settings(key, value) VALUES ('retention.default', '100')`)
	n, err = e.db.TrimOnly(e.ctx, id, fetch.TriggerRetention)
	require.NoError(t, err)
	require.EqualValues(t, 150, n)
	require.Equal(t, 100, e.count("SELECT count(*) FROM items"))
}

func TestRetentionRetainUntilHoldAndRanking(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id)
	specs := numbered(60)
	// a backfilled, very old post published last in the document
	specs = append(specs, spec{guid: "backfill", age: 400 * 24 * time.Hour})
	e.fetchBody(id, rss(specs...))
	e.exec("UPDATE items SET retain_until = ? WHERE title = 'title g0'", e.clk.Now().Unix()+3600)
	e.exec("UPDATE feeds SET retention = 50 WHERE id = ?", id)
	n, err := e.db.TrimOnly(e.ctx, id, fetch.TriggerRetention)
	require.NoError(t, err)
	require.EqualValues(t, 10, n)
	require.Equal(t, 0, e.count("SELECT count(*) FROM items WHERE title='title backfill'"), "the backfilled old item ranks last and is trimmed first")
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE title='title g0'"), "a live retain_until hold is exempt")
	require.Equal(t, 51, e.count("SELECT count(*) FROM items"))

	// once the hold lapses it is eligible again
	e.clk.Advance(2 * time.Hour)
	n, err = e.db.TrimOnly(e.ctx, id, fetch.TriggerRetention)
	require.NoError(t, err)
	require.EqualValues(t, 1, n)
}

func TestRetentionStubsOnlyWhenRestoreDays(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id)
	e.fetchBody(id, rss(numbered(60)...))
	e.exec(`INSERT INTO settings(key, value) VALUES ('retention.restore_days', '0')`)
	e.exec("UPDATE feeds SET retention = 50 WHERE id = ?", id)
	_, err := e.db.TrimOnly(e.ctx, id, fetch.TriggerRetention)
	require.NoError(t, err)
	require.Equal(t, 10, e.count("SELECT count(*) FROM trimmed_items"))
	require.Equal(t, 0, e.count("SELECT count(*) FROM trimmed_content"), "restore_days = 0 writes no stubs")

	// the ledger upsert refreshes read/trimmed_at when an id is trimmed again
	e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id)
	e.exec("UPDATE feeds SET retention = 50 WHERE id = ?", id)
}

func TestFirstFetchTrimIsNotCountedAsUnreadBacklog(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.exec("UPDATE feeds SET retention = 50 WHERE id = ?", id)
	info := e.fetchBody(id, rss(numbered(300)...))
	require.Equal(t, 50, info.New, "what was trimmed at once is not reported as new")
	require.Len(t, info.NewIDs, 50)
	require.EqualValues(t, 250, info.Trimmed)
	require.Equal(t, 50, e.count("SELECT count(*) FROM items"))
	require.Equal(t, 250, e.count("SELECT count(*) FROM trimmed_items"))
	require.Zero(t, e.count("SELECT trimmed_unread_count FROM feeds WHERE id = ?", id), "same-transaction trims are excluded")
	require.Equal(t, 1, e.count("SELECT count(*) FROM fetch_log WHERE trimmed_items = 250 AND new_items = 300"))

	// A later fetch trims older items, which were in the lists: its own new ones all count.
	info = e.fetchBody(id, rss(append(numbered(300), spec{guid: "later", age: time.Second}, spec{guid: "later2", age: time.Second})...))
	require.Equal(t, 2, info.New)
	require.EqualValues(t, 2, info.Trimmed)
}

func TestTrimRunsOnNotModified(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id)
	e.fetchBody(id, rss(numbered(80)...))
	e.exec("UPDATE feeds SET retention = 50 WHERE id = ?", id)

	res := &fetch.Result{
		Snap: e.snap(id), StartedAt: e.clk.Now(), Outcome: fetch.OutcomeNotModified, Status: 304,
		SetValidators: true, ETag: `"e1"`, LastModified: "Thu, 02 Jan 2025 10:00:00 GMT", FinalURL: "http://a.example/feed",
		Redirect: fetch.RedirectDecision{Action: fetch.RedirectClear}, NextFetchAt: e.clk.Now().Add(time.Hour), CurrentDelayS: 3600,
	}
	info := e.commit(res)
	require.EqualValues(t, 30, info.Trimmed)
	require.Equal(t, 50, e.count("SELECT count(*) FROM items"))
	require.Equal(t, "Thu, 02 Jan 2025 10:00:00 GMT", scalar[string](t, e.db.Reader(), "SELECT last_modified FROM feeds WHERE id=?", id))
	require.Equal(t, 1, e.count("SELECT count(*) FROM fetch_log WHERE outcome='not_modified' AND trimmed_items=30"))
	require.Equal(t, 0, e.count("SELECT consecutive_failures FROM feeds WHERE id=?", id))
}

func TestChunkedCommitOverFiveHundred(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id)
	info := e.fetchBody(id, rss(numbered(620)...))
	require.Equal(t, 620, info.New)
	require.Equal(t, 620, e.count("SELECT count(*) FROM items"))
	for i := 1; i < len(info.NewIDs); i++ {
		require.Greater(t, info.NewIDs[i], info.NewIDs[i-1])
	}
	require.Equal(t, 1, e.count("SELECT count(*) FROM fetch_log"), "one log row for the whole fetch")
	require.Equal(t, 620, e.count("SELECT new_items FROM fetch_log"))
	// publication order == id order across chunk boundaries
	require.Equal(t, "title g0", scalar[string](t, e.db.Reader(), "SELECT title FROM items ORDER BY id LIMIT 1"))
	require.Equal(t, "title g619", scalar[string](t, e.db.Reader(), "SELECT title FROM items ORDER BY id DESC LIMIT 1"))

	// with a cap, the trim runs once at the end
	e.exec("UPDATE feeds SET retention = 100 WHERE id = ?", id)
	e.exec("DELETE FROM items")
	e.exec("DELETE FROM trimmed_items")
	info = e.fetchBody(id, rss(numbered(620)...))
	require.EqualValues(t, 520, info.Trimmed)
	// One rule for "was this item shown" (#316): the two earlier chunks (500 items) were committed, so visible,
	// before the last chunk's trim; the 20 the last chunk inserted and trimmed never were.
	require.Equal(t, 500, e.count("SELECT trimmed_unread_count FROM feeds WHERE id = ?", id))
}

// The first document of a subscription is a backlog nobody was shown, in however many chunks it commits: the trim
// notice counts none of it, as for a document of 500 items or fewer (#316).
func TestFirstFetchTrimOfAChunkedDocumentIsNotCountedAsUnreadBacklog(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.exec("UPDATE feeds SET retention = 100 WHERE id = ?", id)
	info := e.fetchBody(id, rss(numbered(620)...))
	require.EqualValues(t, 520, info.Trimmed)
	require.Zero(t, e.count("SELECT trimmed_unread_count FROM feeds WHERE id = ?", id))
}

// A last chunk that inserts nothing hides nothing: every unread item the trim removes was committed, so listed,
// before it ran, and is counted (#316). Here the newest 200 items already exist, so the last chunk only updates.
func TestChunkedCommitWhoseLastChunkInsertsNothingCountsEveryTrimmedUnread(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id)
	all := make([]spec, 700)
	for i := range all {
		all[i] = spec{guid: fmt.Sprintf("g%d", i), age: time.Duration(len(all)-i) * time.Minute}
	}
	e.fetchBody(id, rss(all[500:]...))
	e.exec("UPDATE feeds SET retention = 100 WHERE id = ?", id)
	info := e.fetchBody(id, rss(all...))
	require.Zero(t, info.New)
	require.EqualValues(t, 600, info.Trimmed)
	require.Equal(t, 600, e.count("SELECT trimmed_unread_count FROM feeds WHERE id = ?", id))
}

func TestFirstSuccessAndInitialRead(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	cut := base.Add(-90 * time.Minute).Unix()
	e.exec("UPDATE feeds SET custom_title = 'Feed', initial_read_before = ? WHERE id = ?", cut, id)
	e.fetchBody(id, rss(numbered(3)...)) // published base-3m, -2m, -1m: all after the cutoff
	require.Equal(t, 0, e.count("SELECT count(*) FROM items WHERE read = 1"))
	require.Equal(t, 0, e.count("SELECT count(*) FROM feeds WHERE custom_title IS NOT NULL"), "custom_title equal to the document title is cleared")
	require.Equal(t, 0, e.count("SELECT count(*) FROM feeds WHERE initial_read_before IS NOT NULL"))

	id2 := e.addFeed("http://b.example/feed")
	e.exec("UPDATE feeds SET initial_read_before = ? WHERE id = ?", base.Add(-150*time.Second).Unix(), id2)
	e.fetchBody(id2, rss(numbered(3)...))
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE feed_id = ? AND read = 1", id2), "only the item older than the cutoff is read")
	require.Contains(t, scalar[string](t, e.db.Reader(), "SELECT note FROM fetch_log WHERE feed_id = ?", id2), "initial_read: 1")
}

func TestChurnNote(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id)
	e.fetchBody(id, rss(numbered(25)...))
	var all []spec
	for i := range 25 {
		all = append(all, spec{guid: fmt.Sprintf("new%d", i), age: time.Duration(i) * time.Second})
	}
	e.fetchBody(id, rss(all...))
	require.Equal(t, 1, e.count("SELECT count(*) FROM fetch_log WHERE note LIKE '%guid_churn_suspected%' AND keep = 1"))
	require.Equal(t, 50, e.count("SELECT count(*) FROM items WHERE read = 0"), "items stay unread")
}

func TestErrorCommit(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	fail := func(class, msg string, status int, gone bool) {
		res := &fetch.Result{Snap: e.snap(id), StartedAt: e.clk.Now(), Outcome: fetch.OutcomeError, ErrClass: class, ErrMsg: msg,
			Status: status, Gone: gone, NextFetchAt: e.clk.Now().Add(2 * time.Hour), CurrentDelayS: 7200, Notes: []string{"retry_after=600s"}}
		require.NoError(t, e.db.CommitFetchError(e.ctx, res))
	}
	fail("http", "HTTP 500", 500, false)
	fail("http", "HTTP 500", 500, false)
	require.Equal(t, 2, e.count("SELECT consecutive_failures FROM feeds WHERE id=?", id))
	require.Equal(t, 1, e.count("SELECT count(*) FROM feeds WHERE last_error='HTTP 500' AND last_error_class='http' AND last_status=500 AND enabled=1"))
	require.Equal(t, base.Add(2*time.Hour).Unix(), scalar[int64](t, e.db.Reader(), "SELECT next_fetch_at FROM feeds WHERE id=?", id))
	require.Equal(t, 2, e.count("SELECT count(*) FROM fetch_log WHERE outcome='error' AND error_class='http' AND note='retry_after=600s'"))

	// a success resets the count but keeps last_error
	e.fetchBody(id, rss(numbered(1)...))
	require.Equal(t, 0, e.count("SELECT consecutive_failures FROM feeds WHERE id=?", id))
	require.Equal(t, 1, e.count("SELECT count(*) FROM feeds WHERE last_error IS NOT NULL AND last_error_at IS NOT NULL"))

	fail("gone", "410 Gone", 410, true)
	require.Equal(t, 1, e.count("SELECT count(*) FROM feeds WHERE enabled=0 AND disabled_reason='gone'"))
}

func TestFetchLogCap(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	old := base.Add(-30 * 24 * time.Hour).Unix()
	for i := range 70 {
		e.exec(`INSERT INTO fetch_log (feed_id, trigger, started_at, duration_ms, outcome) VALUES (?, 'scheduled', ?, 1, 'ok')`, id, old+int64(i))
	}
	e.exec(`INSERT INTO fetch_log (feed_id, trigger, started_at, duration_ms, outcome, keep) VALUES (?, 'scheduled', ?, 1, 'ok', 1)`, id, old)
	e.fetchBody(id, rss(numbered(1)...))
	// old rows beyond the newest 50 go, except keep rows; the fresh row is always retained
	require.Equal(t, 1, e.count("SELECT count(*) FROM fetch_log WHERE keep = 1"))
	require.LessOrEqual(t, e.count("SELECT count(*) FROM fetch_log"), 52)
	require.GreaterOrEqual(t, e.count("SELECT count(*) FROM fetch_log"), 50, "the 50-row floor holds")
}

// The notes of a fetch are joined with "; " and told apart by their codes: an address in one is a single word of plain ASCII.
func TestNoteAddressIsOneWord(t *testing.T) {
	t.Parallel()
	for in, want := range map[string]string{
		"https://a.example/feed?a=b%20c":       "https://a.example/feed?a=b%20c",
		"https://a.example/feed?x; ok: y":      "https://a.example/feed?x;%20ok:%20y",
		"https://a.example/feed?x\u00a0\u2003": "https://a.example/feed?x%C2%A0%E2%80%83",
		"https://a.example/\u202e\x7f\n":       "https://a.example/%E2%80%AE%7F%0A",
	} {
		require.Equal(t, want, noteAddress(in))
	}
}

func TestRedirectMigration(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	newURL := "https://a.example/feed"

	res := e.okResult(e.snap(id), rss(numbered(1)...))
	res.FinalURL = newURL
	res.Redirect = fetch.RedirectDecision{Action: fetch.RedirectMigrate, To: newURL, Kind: "permanent", Count: 3}
	require.True(t, e.commit(res).Migrated)
	require.Equal(t, 1, e.count("SELECT count(*) FROM feeds WHERE url = ? AND url_original = 'http://a.example/feed' AND url_original_key = 'a.example/feed' AND url_key = 'a.example/feed' AND redirect_to IS NULL", newURL))
	require.Equal(t, 1, e.count("SELECT count(*) FROM fetch_log WHERE keep = 1 AND note LIKE '%redirect_migrated: http://a.example/feed -> https://a.example/feed%'"))
	found, ok, err := FindFeedByURL(e.ctx, e.db.Reader(), "http://a.example/feed")
	require.NoError(t, err)
	require.True(t, ok)
	require.Equal(t, id, found, "pre-migration URLs still resolve via url_original_key")

	// a target owned by another feed is refused with a note
	other := e.addFeed("http://b.example/feed")
	res = e.okResult(e.snap(id), rss(numbered(1)...))
	res.Redirect = fetch.RedirectDecision{Action: fetch.RedirectMigrate, To: "https://b.example/feed", Kind: "permanent", Count: 3}
	require.False(t, e.commit(res).Migrated, "a refused migration is not a change")
	require.Equal(t, 1, e.count("SELECT count(*) FROM feeds WHERE id = ? AND url = ? AND redirect_to = 'https://b.example/feed' AND redirect_kind = 'permanent'", id, newURL))
	require.Equal(t, 1, e.count("SELECT count(*) FROM fetch_log WHERE note LIKE ?", fmt.Sprintf("%%redirect_target_owned_by_feed %d%%", other)))

	// set / clear
	res = e.okResult(e.snap(id), rss(numbered(1)...))
	res.Redirect = fetch.RedirectDecision{Action: fetch.RedirectSet, To: "https://t.example/f", Kind: "temporary"}
	e.commit(res)
	require.Equal(t, 1, e.count("SELECT count(*) FROM feeds WHERE id = ? AND redirect_kind = 'temporary' AND redirect_count = 0", id))
	e.commit(e.okResult(e.snap(id), rss(numbered(1)...)))
	require.Equal(t, 1, e.count("SELECT count(*) FROM feeds WHERE id = ? AND redirect_to IS NULL", id))
}

func TestRekey(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id)
	e.fetchBody(id, rss(numbered(4)...))
	e.exec("UPDATE items SET read = 1, starred = 1 WHERE title = 'title g1'")
	before := scalar[int64](t, e.db.Reader(), "SELECT id FROM items WHERE title='title g1'")

	// the feed now serves the same links under new guids, plus one genuinely new article
	var specs []spec
	for i := range 4 {
		s := numbered(4)[i]
		s.guid = "new-" + s.guid
		specs = append(specs, s)
	}
	doc := string(rss(specs...))
	for i := range 4 { // keep the original links so URLs match by url
		doc = strings.ReplaceAll(doc, fmt.Sprintf("https://ex.com/new-g%d", i), fmt.Sprintf("https://ex.com/g%d", i))
	}
	e.exec("UPDATE feeds SET rekey_pending = 1 WHERE id = ?", id)
	doc = strings.Replace(doc, "</channel>", `<item><guid>fresh</guid><title>fresh</title><link>https://ex.com/fresh</link></item></channel>`, 1)
	res := e.okResult(e.snap(id), []byte(doc))
	info := e.commit(res)
	require.Equal(t, 1, info.New, "only the unmatched item is inserted")
	require.Equal(t, 5, e.count("SELECT count(*) FROM items"))
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE id = ? AND read = 1 AND starred = 1 AND uid LIKE 'g:%'", before), "state kept, uid replaced")
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE title='fresh' AND read = 1"), "leftover new items are inserted read")
	require.Equal(t, 0, e.count("SELECT rekey_pending FROM feeds WHERE id = ?", id))
	require.Equal(t, 1, e.count("SELECT count(*) FROM fetch_log WHERE keep = 1 AND note LIKE '%rekeyed: 4%'"))
}

// A guid is keyed g:h(guid) while it is unique in the document and g:h(guid|link) while it is repeated. The commit
// carries the stored row from one key to the other, so the article keeps its id and its read and starred state and
// is neither inserted twice nor overwritten.
func TestCommitCarriesRowWhenGUIDRepeatStateChanges(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	doc := func(names ...string) []byte {
		var b strings.Builder
		b.WriteString(`<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title><link>https://ex.com/</link>`)
		for _, n := range names {
			fmt.Fprintf(&b, `<item><guid>shared</guid><title>title %s</title><link>https://ex.com/%s</link><description>body %s</description></item>`, n, n, n)
		}
		b.WriteString(`</channel></rss>`)
		return []byte(b.String())
	}
	bare := "g:" + fetch.H("shared")
	keyA, keyB := "g:"+fetch.H("shared|https://ex.com/a"), "g:"+fetch.H("shared|https://ex.com/b")

	require.Equal(t, 1, e.fetchBody(id, doc("a")).New)
	e.exec("UPDATE items SET read = 1, starred = 1 WHERE uid = ?", bare)
	rowA := scalar[int64](t, e.db.Reader(), "SELECT id FROM items WHERE title = 'title a'")

	// One to two: a keeps its row, now under the link key; only b is new.
	require.Equal(t, 1, e.fetchBody(id, doc("b", "a")).New)
	require.Equal(t, 2, e.count("SELECT count(*) FROM items"))
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE id = ? AND uid = ? AND read = 1 AND starred = 1 AND title = 'title a'", rowA, keyA))
	rowB := scalar[int64](t, e.db.Reader(), "SELECT id FROM items WHERE title = 'title b'")
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE id = ? AND uid = ?", rowB, keyB))

	// Two to one: b keeps its row, now under the bare key; a's row is left alone.
	require.Equal(t, 0, e.fetchBody(id, doc("b")).New)
	require.Equal(t, 2, e.count("SELECT count(*) FROM items"))
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE id = ? AND uid = ? AND title = 'title b'", rowB, bare))
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE id = ? AND uid = ? AND read = 1 AND starred = 1 AND title = 'title a'", rowA, keyA))
	require.Equal(t, 2, e.count("SELECT count(*) FROM fetch_log WHERE keep = 0 AND note LIKE '%rekeyed: 1%'"), "a carried row is logged, not kept for good")
	require.Equal(t, 0, e.count("SELECT count(*) FROM fetch_log WHERE keep = 1"))
}

// Entries with no guid that all point at one page are each stored, and a new one arrives unread without touching
// the row of an older one, whether the link was used once or several times before.
func TestCommitKeepsGUIDLessEntriesThatShareALink(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	doc := func(titles ...string) []byte {
		var b strings.Builder
		b.WriteString(`<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title><link>https://ex.com/</link>`)
		for _, n := range titles {
			fmt.Fprintf(&b, `<item><title>%s</title><link>https://ex.com/news.html</link><description>body %s</description></item>`, n, n)
		}
		b.WriteString(`</channel></rss>`)
		return []byte(b.String())
	}

	// Three entries on one page: all stored.
	require.Equal(t, 3, e.fetchBody(id, doc("Release 1.2", "Release 1.1", "Release 1.0")).New)
	require.Equal(t, 3, e.count("SELECT count(*) FROM items"))
	e.exec("UPDATE items SET read = 1, starred = 1 WHERE title = 'Release 1.2'")
	row12 := scalar[int64](t, e.db.Reader(), "SELECT id FROM items WHERE title = 'Release 1.2'")

	// A newer entry arrives unread; the older rows keep their state and text.
	require.Equal(t, 1, e.fetchBody(id, doc("Release 1.3", "Release 1.2", "Release 1.1", "Release 1.0")).New)
	require.Equal(t, 4, e.count("SELECT count(*) FROM items"))
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE title = 'Release 1.3' AND read = 0"))
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE id = ? AND title = 'Release 1.2' AND read = 1 AND starred = 1", row12))

	// A feed that listed the page once and then adds a second entry on it keeps the first row.
	id2 := e.addFeed("http://b.example/feed")
	require.Equal(t, 1, e.fetchBody(id2, doc("Only")).New)
	e.exec("UPDATE items SET read = 1 WHERE feed_id = ? AND title = 'Only'", id2)
	only := scalar[int64](t, e.db.Reader(), "SELECT id FROM items WHERE feed_id = ? AND title = 'Only'", id2)
	require.Equal(t, 1, e.fetchBody(id2, doc("Next", "Only")).New)
	require.Equal(t, 2, e.count("SELECT count(*) FROM items WHERE feed_id = ?", id2))
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE id = ? AND read = 1 AND title = 'Only'", only))
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE feed_id = ? AND title = 'Next' AND read = 0", id2))

	// And back to one: the survivor keeps its row.
	require.Equal(t, 0, e.fetchBody(id2, doc("Only")).New)
	require.Equal(t, 2, e.count("SELECT count(*) FROM items WHERE feed_id = ?", id2))
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE id = ? AND uid = ?", only, "l:"+fetch.H("https://ex.com/news.html")))
}

type entry struct{ guid, title, link string }

// entryDoc writes a feed by hand: an empty guid or link leaves the element out.
func entryDoc(es ...entry) []byte {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title><link>https://ex.com/</link>`)
	for _, x := range es {
		b.WriteString(`<item>`)
		if x.guid != "" {
			fmt.Fprintf(&b, `<guid isPermaLink="false">%s</guid>`, x.guid)
		}
		if x.link != "" {
			fmt.Fprintf(&b, `<link>%s</link>`, x.link)
		}
		fmt.Fprintf(&b, `<title>%s</title><description>body %s</description></item>`, x.title, x.title)
	}
	b.WriteString(`</channel></rss>`)
	return []byte(b.String())
}

// trimToTombstone replaces the item stored under uid with the tombstone retention leaves behind.
func (e *env) trimToTombstone(feedID int64, uid string) {
	e.t.Helper()
	e.exec("DELETE FROM items WHERE feed_id = ? AND uid = ?", feedID, uid)
	e.exec("INSERT INTO trimmed_items (feed_id, uid, read, trimmed_at, last_seen_at) VALUES (?,?,1,?,?)", feedID, uid, base.Unix(), base.Unix())
}

// A trimmed article's tombstone follows its entry to the other key, so the entry does not come back as new. A
// link key without the title may belong to any entry on that page and is left alone.
func TestCommitCarriesTombstoneWhenKeyChanges(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	const page = "https://ex.com/news.html"
	pageKey := "l:" + fetch.H(page)

	// A guid: the bare-guid tombstone moves to the link key when a twin appears.
	g := e.addFeed("http://a.example/feed")
	e.fetchBody(g, entryDoc(entry{"keep", "keep", "https://ex.com/keep"}, entry{"shared", "a", "https://ex.com/a"}))
	e.trimToTombstone(g, "g:"+fetch.H("shared"))
	require.Equal(t, 1, e.fetchBody(g, entryDoc(entry{"shared", "b", "https://ex.com/b"}, entry{"shared", "a", "https://ex.com/a"}, entry{"keep", "keep", "https://ex.com/keep"})).New, "only b is new")
	require.Equal(t, 1, e.count("SELECT count(*) FROM trimmed_items WHERE feed_id = ? AND uid = ?", g, "g:"+fetch.H("shared|https://ex.com/a")))
	require.Equal(t, 0, e.count("SELECT count(*) FROM trimmed_items WHERE feed_id = ? AND uid = ?", g, "g:"+fetch.H("shared")))
	require.Equal(t, 0, e.count("SELECT count(*) FROM items WHERE feed_id = ? AND title = 'a'", g), "the trimmed article stays trimmed")

	// A guid-less entry that was one of several on a page and is now alone: its link-and-title tombstone moves.
	f := e.addFeed("http://b.example/feed")
	e.fetchBody(f, entryDoc(entry{"", "Keep", page}, entry{"", "Only", page}))
	e.trimToTombstone(f, "l:"+fetch.H(page+"\x1fOnly"))
	require.Equal(t, 0, e.fetchBody(f, entryDoc(entry{"", "Only", page})).New)
	require.Equal(t, 1, e.count("SELECT count(*) FROM trimmed_items WHERE feed_id = ? AND uid = ?", f, pageKey))

	// A tombstone under the bare link key is not carried to any of the entries that now share the page.
	h := e.addFeed("http://c.example/feed")
	e.fetchBody(h, entryDoc(entry{"", "Z", "https://ex.com/z"}, entry{"", "A", page}))
	e.trimToTombstone(h, pageKey)
	require.Equal(t, 2, e.fetchBody(h, entryDoc(entry{"", "Z", "https://ex.com/z"}, entry{"", "A", page}, entry{"", "B", page})).New)
	require.Equal(t, 1, e.count("SELECT count(*) FROM trimmed_items WHERE feed_id = ? AND uid = ?", h, pageKey))
}

// A row is only taken for an entry when it really is that entry's: not when another entry of the document owns it,
// when the title differs under a link key, or when the URL differs.
func TestCommitCarryLeavesOtherEntriesRowsAlone(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	const page = "https://ex.com/news.html"

	// Another entry of the document owns the key: a guid that spells the first entry's other key.
	c := e.addFeed("http://a.example/feed")
	e.fetchBody(c, entryDoc(entry{"a|https://ex.com/p", "two", "https://ex.com/p"}))
	two := scalar[int64](t, e.db.Reader(), "SELECT id FROM items WHERE feed_id = ?", c)
	require.Equal(t, 1, e.fetchBody(c, entryDoc(entry{"a", "one", "https://ex.com/p"}, entry{"a|https://ex.com/p", "two", "https://ex.com/p"})).New)
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE id = ? AND title = 'two'", two), "the owned row is not taken")
	require.Equal(t, 2, e.count("SELECT count(*) FROM items WHERE feed_id = ?", c))

	// A link key with another title: the stored page row is a different entry.
	l := e.addFeed("http://b.example/feed")
	e.fetchBody(l, entryDoc(entry{"", "Old", page}))
	old := scalar[int64](t, e.db.Reader(), "SELECT id FROM items WHERE feed_id = ?", l)
	e.exec("UPDATE items SET read = 1 WHERE id = ?", old)
	require.Equal(t, 2, e.fetchBody(l, entryDoc(entry{"", "A", page}, entry{"", "B", page})).New)
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE id = ? AND title = 'Old' AND read = 1", old))
	require.Equal(t, 0, e.count("SELECT count(*) FROM items WHERE feed_id = ? AND title IN ('A','B') AND read = 1", l))

	// A guid whose twin has other links: the stored row's URL is neither of them.
	u := e.addFeed("http://c.example/feed")
	e.fetchBody(u, entryDoc(entry{"g", "first", "https://ex.com/a"}))
	first := scalar[int64](t, e.db.Reader(), "SELECT id FROM items WHERE feed_id = ?", u)
	require.Equal(t, 2, e.fetchBody(u, entryDoc(entry{"g", "second", "https://ex.com/b"}, entry{"g", "third", "https://ex.com/c"})).New)
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE id = ? AND title = 'first'", first))
}

// A fetch of more than 500 entries is committed in chunks; a row is carried when its entry and the entry it now
// shares a guid with fall in different chunks.
func TestCommitCarriesRowAcrossChunks(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id)
	filler := func(n int) []entry {
		out := make([]entry, n)
		for i := range out {
			out[i] = entry{fmt.Sprintf("u%d", i), fmt.Sprintf("u%d", i), fmt.Sprintf("https://ex.com/u%d", i)}
		}
		return out
	}
	s1 := entry{"shared", "s1", "https://ex.com/s1"}
	s2 := entry{"shared", "s2", "https://ex.com/s2"}
	e.fetchBody(id, entryDoc(append([]entry{s1}, filler(10)...)...))
	e.exec("UPDATE items SET read = 1, starred = 1 WHERE title = 's1'")
	row := scalar[int64](t, e.db.Reader(), "SELECT id FROM items WHERE title = 's1'")

	doc := append(append([]entry{s1}, filler(510)...), s2)
	require.Greater(t, len(doc), chunkThreshold)
	require.Equal(t, 501, e.fetchBody(id, entryDoc(doc...)).New, "500 more fillers and s2")
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE id = ? AND uid = ? AND read = 1 AND starred = 1", row, "g:"+fetch.H("shared|https://ex.com/s1")))
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE title = 's1'"))
}

func TestIDAllocMonotonicAcrossRestart(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "kipple.db")
	clk := clock.NewFake(base)
	db, err := Open(context.Background(), Options{Path: path, Clock: clk})
	require.NoError(t, err)
	a := db.IDs().Next()
	b := db.IDs().Next()
	require.Equal(t, base.UnixMicro(), a)
	require.Equal(t, a+1, b, "ids never repeat within a microsecond")
	clk.Set(base.Add(-time.Hour)) // clock steps back
	require.Equal(t, b+1, db.IDs().Next())
	require.Greater(t, db.IDs().Skew(), 59*time.Minute)

	id, err := db.AddFeed(context.Background(), NewFeed{URL: "http://a.example/f"})
	require.NoError(t, err)
	e := &env{t: t, db: db, clk: clk, ctx: context.Background()}
	e.fetchBody(id, rss(numbered(2)...))
	last := db.IDs().Last()
	require.NoError(t, db.Close())

	db2, err := Open(context.Background(), Options{Path: path, Clock: clock.NewFake(base.Add(-2 * time.Hour))})
	require.NoError(t, err)
	defer db2.Close()
	require.Equal(t, last+1, db2.IDs().Next(), "seeded from the high-water mark and MAX(items.id)")
}

func TestCommitKeepsSiteURLWhenFeedHasNoLink(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.exec("UPDATE feeds SET site_url = 'https://kept.example/' WHERE id = ?", id)
	body := []byte(`<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title>` +
		`<item><guid>x</guid><title>t</title><description>d</description></item></channel></rss>`)
	e.fetchBody(id, body)
	require.Equal(t, "https://kept.example/", scalar[string](t, e.db.Reader(), "SELECT site_url FROM feeds WHERE id=?", id))
}

// A channel whose link is its own feed file names no site: the web app is never handed the feed file as one.
func TestSiteURLThatIsTheFeedIsNotOffered(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("https://a.example/feed.xml")
	body := []byte(`<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title><link>https://a.example/feed.xml</link>` +
		`<item><guid>x</guid><title>t</title><link>https://a.example/post</link><description>d</description></item></channel></rss>`)
	info := e.fetchBody(id, body)
	require.Len(t, info.NewIDs, 1)
	feeds, err := e.db.UIFeeds(e.ctx, StatusEnv{Now: e.clk.Now()})
	require.NoError(t, err)
	require.Len(t, feeds, 1)
	require.Equal(t, "", feeds[0].SiteURL)
	det, ok, err := e.db.GetItem(e.ctx, info.NewIDs[0], e.clk.Now().Unix())
	require.NoError(t, err)
	require.True(t, ok)
	require.Equal(t, "", det.Feed.SiteURL)
}

func TestChunkedCommitFailureReportsCommittedChunks(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id)
	// items are inserted oldest first (g0 first): chunk 1 is g0..g249, chunk 2 fails at g300
	e.exec(fmt.Sprintf(`CREATE TRIGGER boom BEFORE INSERT ON items WHEN NEW.uid = 'g:%s' BEGIN SELECT RAISE(ABORT, 'boom'); END`, fetch.H("g300")))
	res := e.okResult(e.snap(id), rss(numbered(620)...))
	info, err := e.db.CommitFetch(e.ctx, res)
	require.Error(t, err)
	require.Contains(t, err.Error(), "chunk 2/3")
	require.Equal(t, 250, info.New, "chunk 1 committed and is reported")
	require.Len(t, info.NewIDs, 250)
	require.Equal(t, 250, e.count("SELECT count(*) FROM items"), "the failed chunk rolled back")
	for _, nid := range info.NewIDs {
		require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE id = ?", nid), "every reported id exists")
	}
	require.Zero(t, e.count("SELECT count(*) FROM fetch_log"), "no log row until the last chunk commits")

	// a retry after the fault clears finishes the job without duplicating chunk 1
	e.exec("DROP TRIGGER boom")
	info, err = e.db.CommitFetch(e.ctx, e.okResult(e.snap(id), rss(numbered(620)...)))
	require.NoError(t, err)
	require.Equal(t, 370, info.New)
	require.Equal(t, 620, e.count("SELECT count(*) FROM items"))
}

func TestChunkedCommitEachChunkHasItsOwnDeadline(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id)
	// a generous per-chunk budget commits everything even though the whole
	// commit is allowed to take longer than any single chunk
	info, err := e.db.CommitFetchTimeout(e.ctx, e.okResult(e.snap(id), rss(numbered(620)...)), 30*time.Second)
	require.NoError(t, err)
	require.Equal(t, 620, info.New)

	// an already-expired budget fails the chunk (and reports nothing). A negative
	// budget expires synchronously; a 1 ns one only arms a timer, which a fast
	// commit can beat.
	id2 := e.addFeed("http://b.example/feed")
	info, err = e.db.CommitFetchTimeout(e.ctx, e.okResult(e.snap(id2), rss(numbered(5)...)), -time.Second)
	require.Error(t, err)
	require.Zero(t, info.New)
}

// staleFetch starts a fetch on the old URL, edits the URL, and returns the
// snapshot of the in-flight fetch plus the new URL.
func staleFetch(t *testing.T) (e *env, id int64, snap fetch.Snapshot, newURL string) {
	e = newEnv(t)
	id = e.addFeed("http://example.test/old.xml")
	snap = e.snap(id) // the fetch starts on the old URL
	newURL = "http://example.test/new.xml"
	_, err := e.db.PatchFeed(e.ctx, id, FeedPatch{URL: &newURL, Cols: map[string]any{}})
	require.NoError(t, err)
	return
}

func TestStaleFetchAfterURLEditDropsItems(t *testing.T) {
	t.Parallel()
	e, id, snap, _ := staleFetch(t)
	e.commit(e.okResult(snap, rss(numbered(2)...)))
	require.Equal(t, 0, e.count("SELECT count(*) FROM items WHERE feed_id = ?", id))
	require.Equal(t, 0, e.count("SELECT count(*) FROM fetch_log WHERE feed_id = ? AND outcome = 'ok'", id))
}

func TestStaleFetchAfterURLEditKeepsPatchedRow(t *testing.T) {
	t.Parallel()
	e, id, snap, nu := staleFetch(t)
	before := e.count("SELECT next_fetch_at FROM feeds WHERE id = ?", id)
	res := e.okResult(snap, rss(numbered(2)...))
	res.Redirect = fetch.RedirectDecision{Action: fetch.RedirectMigrate, To: "http://example.test/elsewhere.xml", Kind: "permanent", Count: 3}
	e.commit(res)
	// validators stay cleared, the url stays repointed (no migrate), the schedule is untouched
	require.Equal(t, 1, e.count("SELECT count(*) FROM feeds WHERE id = ? AND url = ? AND etag IS NULL AND last_modified IS NULL", id, nu))
	require.Equal(t, before, e.count("SELECT next_fetch_at FROM feeds WHERE id = ?", id))
}

func TestStaleFetchErrorAfterURLEditIsIgnored(t *testing.T) {
	t.Parallel()
	e, id, snap, _ := staleFetch(t)
	// a 410 on the old URL must not disable the repointed feed, nor count as its failure
	er := &fetch.Result{Snap: snap, StartedAt: e.clk.Now(), Outcome: fetch.OutcomeError, ErrClass: "http", ErrMsg: "gone", Gone: true,
		NextFetchAt: e.clk.Now().Add(time.Hour), CurrentDelayS: 3600}
	require.NoError(t, e.db.CommitFetchError(e.ctx, er))
	require.Equal(t, 1, e.count("SELECT count(*) FROM feeds WHERE id = ? AND enabled = 1 AND consecutive_failures = 0", id))
	require.Equal(t, 0, e.count("SELECT count(*) FROM fetch_log WHERE feed_id = ? AND outcome = 'error'", id))
}

func TestPatchFeedResetsLearnedUAFallback(t *testing.T) {
	t.Parallel()
	learn := func(e *env, id int64) {
		require.NoError(t, e.db.SetFeedUAFallback(e.ctx, id, "http://example.test/a.xml", ""))
		require.Equal(t, 1, e.count("SELECT ua_fallback FROM feeds WHERE id = ?", id))
	}
	e := newEnv(t)
	id := e.addFeed("http://example.test/a.xml")

	learn(e, id)
	_, err := e.db.PatchFeed(e.ctx, id, FeedPatch{Cols: map[string]any{"custom_title": "x"}})
	require.NoError(t, err)
	require.Equal(t, 1, e.count("SELECT ua_fallback FROM feeds WHERE id = ?", id), "unrelated patch keeps it")

	_, err = e.db.PatchFeed(e.ctx, id, FeedPatch{Cols: map[string]any{"user_agent": "Custom/1"}})
	require.NoError(t, err)
	require.Equal(t, 0, e.count("SELECT ua_fallback FROM feeds WHERE id = ?", id), "changed per-feed UA resets it")

	learn(e, id)
	nu := "http://example.test/b.xml"
	_, err = e.db.PatchFeed(e.ctx, id, FeedPatch{URL: &nu, Cols: map[string]any{}})
	require.NoError(t, err)
	require.Equal(t, 0, e.count("SELECT ua_fallback FROM feeds WHERE id = ?", id), "changed URL resets it")
}

// The document's RSS ttl is stored by a commit and read back into the snapshot,
// which is how a later 304 still honors it.
func TestDocumentTTLRoundTrips(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.test/f")
	snap, ok, err := e.db.FeedSnapshot(e.ctx, e.db.FetchSettings(e.ctx), id)
	require.NoError(t, err)
	require.True(t, ok)
	require.Zero(t, snap.DocTTLS)
	snap.Trigger = fetch.TriggerScheduled
	res := e.okResult(snap, []byte(`<rss version="2.0"><channel><title>T</title><ttl>90</ttl><item><guid>g</guid><title>x</title></item></channel></rss>`))
	res.DocTTLS, res.TTLHintS = 5400, 7200 // the header part of the hint is not stored
	e.commit(res)
	require.Equal(t, 5400, e.count("SELECT ttl_hint_s FROM feeds WHERE id = ?", id))
	snap, _, err = e.db.FeedSnapshot(e.ctx, e.db.FetchSettings(e.ctx), id)
	require.NoError(t, err)
	require.EqualValues(t, 5400, snap.DocTTLS)
}

func TestPullInScheduleRespectsPublisherTTL(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	mk := func(url string, ttl any) int64 {
		id := e.addFeed(url)
		e.exec("UPDATE feeds SET last_fetch_at = 1000, next_fetch_at = 1000 + 7200, ttl_hint_s = ? WHERE id = ?", ttl, id)
		return id
	}
	noTTL, shortTTL, longTTL, hugeTTL := mk("http://a.test/1", nil), mk("http://a.test/2", 300), mk("http://a.test/3", 3600), mk("http://a.test/4", 999999)
	next := func(id int64) int64 { return int64(e.count("SELECT next_fetch_at FROM feeds WHERE id = ?", id)) }
	salt := e.db.FetchSettings(e.ctx).SlotSalt
	// due is the success schedule (§4.6) of a fetch at 1000 under a 600 s interval.
	due := func(id, hint int64) int64 {
		at, _ := fetch.NextOnSuccess(time.Unix(1000, 0), fetch.PhaseKey(id, salt), 600, hint)
		return at.Unix()
	}

	_, err := e.db.PullInSchedule(e.ctx, 10) // 600 s
	require.NoError(t, err)
	require.Equal(t, due(noTTL, 0), next(noTTL), "the feed's slot after its last fetch")
	require.Less(t, next(noTTL), int64(1000+600+300))
	require.Equal(t, due(shortTTL, 0), next(shortTTL), "a TTL shorter than the interval does not matter")
	require.Equal(t, due(longTTL, 3600), next(longTTL), "held back to the publisher TTL")
	require.GreaterOrEqual(t, next(longTTL), int64(1000+3600))
	require.EqualValues(t, 1000+7200, next(hugeTTL), "TTL capped at a day, and never postponed: 7200 already sooner")

	// With the setting off the TTL is ignored.
	require.NoError(t, e.db.SetSettings(e.ctx, map[string]any{"fetch.honor_publisher_ttl": false}))
	e.exec("UPDATE feeds SET next_fetch_at = 1000 + 7200 WHERE id = ?", longTTL)
	_, err = e.db.PullInSchedule(e.ctx, 10)
	require.NoError(t, err)
	require.Equal(t, due(longTTL, 0), next(longTTL))
}

// Every database gets one random slot salt at open, and keeps it.
func TestSlotSaltIsSetOnceAtOpen(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	salt := e.db.FetchSettings(e.ctx).SlotSalt
	require.NotZero(t, salt)
	require.Less(t, salt, int64(1)<<53)
	require.NoError(t, e.db.ensureSlotSalt(e.ctx))
	require.Equal(t, salt, e.db.FetchSettings(e.ctx).SlotSalt, "a second open keeps it")
}

// A URL edit landing between chunks of a large fetch: the earlier chunks are
// durable and reported, the rest (trim, bookkeeping, log row) is dropped.
func TestChunkedCommitStaleMidwayReportsWhatCommitted(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id)
	// the edit rides along with chunk 1's transaction, after that chunk's own check
	e.exec(fmt.Sprintf(`CREATE TRIGGER moved AFTER INSERT ON items WHEN NEW.uid = 'g:%s'
		BEGIN UPDATE feeds SET url = 'http://b.example/feed' WHERE id = %d; END`, fetch.H("g0"), id))
	res := e.okResult(e.snap(id), rss(numbered(620)...))
	info, err := e.db.CommitFetch(e.ctx, res)
	require.NoError(t, err)
	require.True(t, info.Stale)
	require.Equal(t, 250, info.New, "chunk 1 is reported as committed")
	require.Len(t, info.NewIDs, 250)
	require.Equal(t, 250, e.count("SELECT count(*) FROM items"))
	require.Zero(t, e.count("SELECT count(*) FROM fetch_log"))
	require.Equal(t, "http://b.example/feed", scalar[string](t, e.db.Reader(), "SELECT url FROM feeds WHERE id=?", id))
}

func TestSetFeedUAFallbackIsBoundToTheFetchedURL(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://example.test/a.xml")
	e.exec("UPDATE feeds SET url = 'http://example.test/b.xml' WHERE id = ?", id) // PATCHed after the fetch
	require.NoError(t, e.db.SetFeedUAFallback(e.ctx, id, "http://example.test/a.xml", ""))
	require.Equal(t, 0, e.count("SELECT ua_fallback FROM feeds WHERE id = ?", id), "the new URL was never tried")
	require.NoError(t, e.db.SetFeedUAFallback(e.ctx, id, "http://example.test/a.xml", "http://example.test/b.xml"))
	require.Equal(t, 1, e.count("SELECT ua_fallback FROM feeds WHERE id = ?", id), "a migration target counts")
}

// A cache validator is stored only when it can be sent back unchanged: a short
// entity tag without control characters, and a short printable Last-Modified
// kept exactly as the server sent it.
func TestCommitStoresOnlyUsableValidators(t *testing.T) {
	t.Parallel()
	for name, tc := range map[string]struct{ etag, lm, wantETag, wantLM string }{
		"strong tag":          {`"abc"`, "Wed, 01 Jan 2025 10:00:00 GMT", `"abc"`, "Wed, 01 Jan 2025 10:00:00 GMT"},
		"weak tag":            {`W/"abc"`, "", `W/"abc"`, ""},
		"unquoted tag":        {`abc123`, "", `abc123`, ""},
		"older date format":   {"", "Wednesday, 01-Jan-25 10:00:00 GMT", "", "Wednesday, 01-Jan-25 10:00:00 GMT"},
		"numeric zone date":   {"", "Wed, 1 Jan 2025 10:00:00 +0000", "", "Wed, 1 Jan 2025 10:00:00 +0000"},
		"line break in tag":   {"\"a\r\nX-Evil: 1\"", "", "", ""},
		"control byte in tag": {"\"a\x00b\"", "", "", ""},
		"space in tag":        {`"a b"`, "", "", ""},
		"tag of 1 KiB":        {`"` + strings.Repeat("a", 1022) + `"`, "", `"` + strings.Repeat("a", 1022) + `"`, ""},
		"tag over 1 KiB":      {`"` + strings.Repeat("a", 1023) + `"`, "", "", ""},
		"huge tag":            {`"` + strings.Repeat("a", 60<<10) + `"`, "", "", ""},
		"opaque value":        {"", "lm1", "", "lm1"},
		"date with a suffix":  {"", "Wed, 01 Jan 2025 10:00:00 GMT\r\nX: y", "", ""},
		"huge date":           {"", strings.Repeat("x", 60<<10), "", ""},
	} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			id := e.addFeed("http://a.example/feed")
			res := e.okResult(e.snap(id), rss(spec{guid: "g1", age: time.Hour}))
			res.ETag, res.LastModified = tc.etag, tc.lm
			e.commit(res)
			require.Equal(t, tc.wantETag, scalar[string](t, e.db.Reader(), "SELECT coalesce(etag,'') FROM feeds WHERE id=?", id))
			require.Equal(t, tc.wantLM, scalar[string](t, e.db.Reader(), "SELECT coalesce(last_modified,'') FROM feeds WHERE id=?", id))
		})
	}
}

// A feed stored by an earlier release may hold a validator that would not be
// stored today. The next 304 commit drops it and keeps a good one.
func TestCommitCleansStoredValidatorsOnNotModified(t *testing.T) {
	t.Parallel()
	for name, tc := range map[string]struct{ etag, lm, wantETag, wantLM string }{
		"bad tag dropped, good date kept": {`"a b"`, "Wed, 01 Jan 2025 10:00:00 GMT", "", "Wed, 01 Jan 2025 10:00:00 GMT"},
		"bad date dropped, good tag kept": {`"abc"`, "Wed, 01 Jan 2025 10:00:00 GMT" + strings.Repeat(" ", 40), `"abc"`, ""},
		"good pair kept":                  {`"abc"`, "Wed, 01 Jan 2025 10:00:00 GMT", `"abc"`, "Wed, 01 Jan 2025 10:00:00 GMT"},
	} {
		t.Run(name, func(t *testing.T) {
			e := newEnv(t)
			id := e.addFeed("http://a.example/feed")
			e.fetchBody(id, rss(spec{guid: "g1", age: time.Hour}))
			e.exec("UPDATE feeds SET etag = ?, last_modified = ? WHERE id = ?", tc.etag, tc.lm, id)
			snap := e.snap(id)
			res := &fetch.Result{
				Snap: snap, StartedAt: e.clk.Now(), Outcome: fetch.OutcomeNotModified, Status: 304,
				SetValidators: true, ETag: snap.ETag, LastModified: snap.LastModified, FinalURL: "http://a.example/feed",
				Redirect: fetch.RedirectDecision{Action: fetch.RedirectClear}, NextFetchAt: e.clk.Now().Add(time.Hour), CurrentDelayS: 3600,
			}
			e.commit(res)
			require.Equal(t, tc.wantETag, scalar[string](t, e.db.Reader(), "SELECT coalesce(etag,'') FROM feeds WHERE id=?", id))
			require.Equal(t, tc.wantLM, scalar[string](t, e.db.Reader(), "SELECT coalesce(last_modified,'') FROM feeds WHERE id=?", id))
		})
	}
}

// A fetch commit finishes the backlog its own trim left, with its own boundary, so a document larger than one trim
// batch counts none of the backlog nobody was shown as trimmed unread (#527). Not parallel: the batch size is global.
func TestCommitFinishesItsTrimBacklogWithItsBoundary(t *testing.T) {
	withTrimBatch(t, 100)
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.exec("UPDATE feeds SET retention = 100 WHERE id = ?", id)
	info := e.fetchBody(id, rss(numbered(450)...))
	require.EqualValues(t, 350, info.Trimmed)
	require.False(t, info.TrimPending)
	require.Equal(t, 100, e.count("SELECT count(*) FROM items WHERE feed_id = ?", id))
	require.Zero(t, e.count("SELECT trimmed_unread_count FROM feeds WHERE id = ?", id))

	// A later trim job knows nothing of the commit: what it trims was shown, and is counted.
	e.exec("UPDATE feeds SET retention = 50 WHERE id = ?", id)
	_, _, err := e.db.TrimOnlyBudget(e.ctx, id, fetch.TriggerRetention, TrimBudget{Total: time.Minute})
	require.NoError(t, err)
	require.Equal(t, 50, e.count("SELECT trimmed_unread_count FROM feeds WHERE id = ?", id))
}

// A commit that counts its arrivals and whose backlog is finished by follow-up batches keeps the earlier chunks'
// items counted (they were listed) and not the last chunk's, in the notice and in the read rate (#527, #316).
func TestFollowUpTrimBatchesShareTheCommitsBoundaryWhenItCountsArrivals(t *testing.T) {
	withTrimBatch(t, 100)
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", id)
	all := make([]spec, 700)
	for i := range all {
		all[i] = spec{guid: fmt.Sprintf("g%d", i), age: time.Duration(len(all)-i) * time.Minute}
	}
	e.fetchBody(id, rss(all[:200]...))
	e.exec("UPDATE feeds SET retention = 50 WHERE id = ?", id)
	before := e.count("SELECT coalesce(sum(new_items), 0) FROM feed_daily_new WHERE feed_id = ?", id)

	info := e.fetchBody(id, rss(all...))
	require.Equal(t, 50, info.New, "of the 500 that arrived")
	require.EqualValues(t, 650, info.Trimmed)
	require.False(t, info.TrimPending)
	// chunks hold g0-249, g250-499 and g500-699; the last chunk's g500-649 were trimmed unseen
	require.Equal(t, 500, e.count("SELECT trimmed_unread_count FROM feeds WHERE id = ?", id))
	// the read rate counts the 500 arrivals and takes back the 150 of the last chunk that were trimmed unseen
	require.Equal(t, before+500-150, e.count("SELECT coalesce(sum(new_items), 0) FROM feed_daily_new WHERE feed_id = ?", id))
}

// Granting the private-network exception makes a feed that was failing for want of it due now, with its backoff
// cleared; a patch that leaves the grant as it was does not touch the schedule.
func TestPatchFeedGrantingPrivateNetMakesTheFeedDue(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://192.168.1.5/f.xml")
	_, err := e.db.writer.ExecContext(e.ctx, "UPDATE feeds SET allow_private_net = 0, consecutive_failures = 4, current_delay_s = 3600, next_fetch_at = next_fetch_at + 86400 WHERE id = ?", id)
	require.NoError(t, err)

	res, err := e.db.PatchFeed(e.ctx, id, FeedPatch{Cols: map[string]any{"custom_title": "x"}})
	require.NoError(t, err)
	require.False(t, res.NeedsFetch)
	require.Equal(t, 1, e.count("SELECT count(*) FROM feeds WHERE id = ? AND consecutive_failures = 4", id))

	res, err = e.db.PatchFeed(e.ctx, id, FeedPatch{Cols: map[string]any{"allow_private_net": true}})
	require.NoError(t, err)
	require.True(t, res.NeedsFetch)
	require.Equal(t, 1, e.count("SELECT count(*) FROM feeds WHERE id = ? AND allow_private_net = 1 AND consecutive_failures = 0 AND current_delay_s = 0 AND next_fetch_at <= unixepoch()", id))

	res, err = e.db.PatchFeed(e.ctx, id, FeedPatch{Cols: map[string]any{"allow_private_net": true}})
	require.NoError(t, err)
	require.False(t, res.NeedsFetch, "already granted: nothing to reschedule")
}

func TestPatchFeedGrantingPrivateNetOnADisabledFeedDoesNotReschedule(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://192.168.1.6/f.xml")
	_, err := e.db.writer.ExecContext(e.ctx, "UPDATE feeds SET enabled = 0, disabled_reason = 'user', consecutive_failures = 4 WHERE id = ?", id)
	require.NoError(t, err)

	res, err := e.db.PatchFeed(e.ctx, id, FeedPatch{Cols: map[string]any{"allow_private_net": true}})
	require.NoError(t, err)
	require.False(t, res.NeedsFetch, "a disabled feed is not fetched")
	require.Equal(t, 1, e.count("SELECT count(*) FROM feeds WHERE id = ? AND allow_private_net = 1 AND consecutive_failures = 4", id))
}

// A login makes a feed that was refused without it due now, with its backoff cleared. Taking one away does not, and
// neither does a login for a feed that is switched off.
func TestPatchFeedSavingALoginMakesTheFeedDue(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("https://a.example/f.xml")
	failing := "UPDATE feeds SET consecutive_failures = 4, current_delay_s = 3600, next_fetch_at = ? WHERE id = ?"
	later := e.clk.Now().Unix() + 3600
	e.exec(failing, later, id)

	res, err := e.db.PatchFeed(e.ctx, id, FeedPatch{Cols: map[string]any{"http_auth": "bob:pw"}})
	require.NoError(t, err)
	require.True(t, res.NeedsFetch)
	require.Equal(t, 1, e.count("SELECT count(*) FROM feeds WHERE id = ? AND http_auth = 'bob:pw' AND consecutive_failures = 0 AND current_delay_s = 0 AND next_fetch_at = ?", id, e.clk.Now().Unix()))

	e.exec(failing, later, id)
	res, err = e.db.PatchFeed(e.ctx, id, FeedPatch{Cols: map[string]any{"http_auth": nil}})
	require.NoError(t, err)
	require.False(t, res.NeedsFetch)
	require.Equal(t, 1, e.count("SELECT count(*) FROM feeds WHERE id = ? AND consecutive_failures = 4", id))

	e.exec("UPDATE feeds SET enabled = 0, disabled_reason = 'user' WHERE id = ?", id)
	res, err = e.db.PatchFeed(e.ctx, id, FeedPatch{Cols: map[string]any{"http_auth": "bob:pw"}})
	require.NoError(t, err)
	require.False(t, res.NeedsFetch)
}

// An article stored without an address, because its JSON Feed entry has only an external_url, gets that address on the
// next fetch and stays the same article: not new, and read as it was.
func TestExternalURLReachesStoredArticlesWithoutMakingThemNew(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("https://blog.test/feed.json")
	doc := func(external string) []byte {
		return []byte(`{"version":"https://jsonfeed.org/version/1.1","title":"Links","items":[
			{"id":"1","title":"One","content_text":"one"` + external + `},{"id":"2","title":"Two","content_text":"two"` + external + `},{"title":"Three","content_text":"three"` + external + `}]}`)
	}
	require.Equal(t, 3, e.fetchBody(id, doc("")).New)
	require.Equal(t, 3, e.count("SELECT count(*) FROM items WHERE feed_id = ? AND url = ''", id))
	e.exec("UPDATE items SET read = 1 WHERE feed_id = ? AND title = 'One'", id)
	ids := e.count("SELECT sum(id) FROM items WHERE feed_id = ?", id)

	info := e.fetchBody(id, doc(`,"external_url":"https://other.test/a"`))
	require.Zero(t, info.New)
	require.Equal(t, 3, info.Updated)
	require.Equal(t, 3, e.count("SELECT count(*) FROM items WHERE feed_id = ? AND url = 'https://other.test/a'", id))
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE feed_id = ? AND read = 1 AND title = 'One'", id))
	require.Equal(t, 2, e.count("SELECT count(*) FROM items WHERE feed_id = ? AND read = 0", id))
	require.Equal(t, ids, e.count("SELECT sum(id) FROM items WHERE feed_id = ?", id))
	require.Zero(t, e.count("SELECT count(*) FROM items WHERE feed_id = ? AND content_changed_at IS NOT NULL", id))
}

// A patch that names the address the caller saw is refused, with nothing written, once the feed has another.
func TestPatchFeedExpectURLRefusesAChangedAddress(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://nas.lan/f.xml")
	_, err0 := e.db.writer.ExecContext(e.ctx, "UPDATE feeds SET allow_private_net = 0 WHERE id = ?", id)
	require.NoError(t, err0)
	grant := FeedPatch{Cols: map[string]any{"allow_private_net": true}}

	other := "http://elsewhere.example/f.xml"
	grant.ExpectURL = &other
	_, err := e.db.PatchFeed(e.ctx, id, grant)
	require.ErrorIs(t, err, ErrURLChanged)
	require.Equal(t, 0, e.count("SELECT allow_private_net FROM feeds WHERE id = ?", id))

	same := "http://nas.lan/f.xml"
	grant.ExpectURL = &same
	_, err = e.db.PatchFeed(e.ctx, id, grant)
	require.NoError(t, err)
	require.Equal(t, 1, e.count("SELECT allow_private_net FROM feeds WHERE id = ?", id))
}
