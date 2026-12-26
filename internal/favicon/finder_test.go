package favicon

import (
	"bytes"
	"context"
	"database/sql"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/clock"
	"github.com/WPTK/kipple/internal/fetch"
	"github.com/WPTK/kipple/internal/store"
)

type fenv struct {
	t   *testing.T
	db  *store.DB
	clk *clock.Fake
	f   *Finder
	ctx context.Context
}

func newFEnv(t *testing.T) *fenv {
	t.Helper()
	clk := clock.NewFake(time.Unix(1_800_000_000, 0))
	db, err := store.Open(context.Background(), store.Options{Path: filepath.Join(t.TempDir(), "kipple.db"), Clock: clk})
	require.NoError(t, err)
	t.Cleanup(func() { _ = db.Close() })
	client := fetch.NewClient(fetch.ClientOptions{})
	f := New(Options{DB: db, Guard: client.Transport, UserAgent: client.DefaultUserAgent, Clock: clk})
	return &fenv{t: t, db: db, clk: clk, f: f, ctx: context.Background()}
}

func (e *fenv) exec(q string, args ...any) {
	e.t.Helper()
	require.NoError(e.t, e.db.WithWrite(e.ctx, func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, q, args...)
		return err
	}))
}

func (e *fenv) int(q string, args ...any) int64 {
	e.t.Helper()
	var n int64
	require.NoError(e.t, e.db.Reader().QueryRowContext(e.ctx, q, args...).Scan(&n))
	return n
}

// fetchedFeed adds a feed that has had one successful fetch.
func (e *fenv) fetchedFeed(url, site string, private bool) int64 {
	e.t.Helper()
	id, err := e.db.AddFeed(e.ctx, store.NewFeed{URL: url, AllowPrivateNet: private})
	require.NoError(e.t, err)
	e.exec("UPDATE feeds SET last_success_at = ?, site_url = ? WHERE id = ?", e.clk.Now().Unix(), site, id)
	return id
}

func iconSite(t *testing.T, hits *atomic.Int32) *httptest.Server {
	ico := icoOf(t, 32)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.URL.Path == "/favicon.ico" {
			_, _ = w.Write(ico)
			return
		}
		_, _ = w.Write([]byte("<html><head></head><body></body></html>"))
	}))
	t.Cleanup(srv.Close)
	return srv
}

// panicTransport panics on every request: a stand-in for a decoder bug on bytes the site chose.
// http.Client calls RoundTrip on the caller's goroutine, so the panic unwinds through Lookup.
type panicTransport struct{}

func (panicTransport) RoundTrip(*http.Request) (*http.Response, error) { panic("hostile bytes") }

// A lookup that panics is a failed lookup: logged with its stack, recorded and backed off,
// never fatal to the process.
func TestFinderRecordsAPanickingLookupAsAFailure(t *testing.T) {
	e := newFEnv(t)
	var logs bytes.Buffer
	e.f = New(Options{DB: e.db, Clock: e.clk, Logger: slog.New(slog.NewTextHandler(&logs, nil)),
		Guard: func(_, _, _ bool) http.RoundTripper { return panicTransport{} }})
	id := e.fetchedFeed("http://127.0.0.1:1/rss", "", false)

	did, err := e.f.RunOnce(e.ctx)
	require.NoError(t, err)
	require.True(t, did)
	require.Equal(t, int64(1), e.int("SELECT failures FROM feed_icon_checks WHERE feed_id = ?", id))
	require.Equal(t, int64(1), e.int("SELECT count(*) FROM feed_icon_checks WHERE feed_id = ? AND last_error LIKE '%panicked%'", id))
	require.Equal(t, e.clk.Now().Add(6*time.Hour).Unix(), e.int("SELECT next_check_at FROM feed_icon_checks WHERE feed_id = ?", id))
	require.Contains(t, logs.String(), "favicon: lookup panicked")
	require.Contains(t, logs.String(), "stack=")

	did, err = e.f.RunOnce(e.ctx)
	require.NoError(t, err)
	require.False(t, did, "backed off: the feed is not due again")
}

func TestFinderStoresAnIconThenWaitsAWeek(t *testing.T) {
	e := newFEnv(t)
	var hits atomic.Int32
	srv := iconSite(t, &hits)
	id := e.fetchedFeed(srv.URL+"/feed.xml", "", true) // no site_url: the feed's origin

	did, err := e.f.RunOnce(e.ctx)
	require.NoError(t, err)
	require.True(t, did)
	data, ct, ok, err := e.db.FeedIconAny(e.ctx, id)
	require.NoError(t, err)
	require.True(t, ok)
	require.Equal(t, "image/x-icon", ct)
	require.Equal(t, icoOf(t, 32), data)
	subs, err := e.db.Subscriptions(e.ctx)
	require.NoError(t, err)
	require.Len(t, subs[0].IconHash, 16, "the Reader API iconUrl now has a hash")
	require.Equal(t, e.clk.Now().Add(RecheckAfter).Unix(), e.int("SELECT next_check_at FROM feed_icon_checks WHERE feed_id = ?", id))

	before := hits.Load()
	did, err = e.f.RunOnce(e.ctx)
	require.NoError(t, err)
	require.False(t, did, "not due again within the week")
	e.clk.Set(e.clk.Now().Add(RecheckAfter))
	did, err = e.f.RunOnce(e.ctx)
	require.NoError(t, err)
	require.True(t, did)
	require.Greater(t, hits.Load(), before)
}

// A failing lookup backs off in feed_icon_checks and never touches the feed's
// health. Without allow_private_net the guard refuses the loopback test server.
func TestFinderFailureBacksOffAndLeavesFeedHealthAlone(t *testing.T) {
	e := newFEnv(t)
	var hits atomic.Int32
	srv := iconSite(t, &hits)
	// The feed lives on the site's own host (another port): its exception, once
	// on, covers the site (ContentScopedTransport).
	id := e.fetchedFeed("http://127.0.0.1:1/rss", srv.URL+"/", false)

	did, err := e.f.RunOnce(e.ctx)
	require.NoError(t, err)
	require.True(t, did)
	require.Zero(t, hits.Load(), "blocked at dial time")
	require.Zero(t, e.int("SELECT count(*) FROM feed_icons"))
	require.Equal(t, int64(1), e.int("SELECT failures FROM feed_icon_checks WHERE feed_id = ?", id))
	require.Equal(t, e.clk.Now().Add(6*time.Hour).Unix(), e.int("SELECT next_check_at FROM feed_icon_checks WHERE feed_id = ?", id))
	require.Equal(t, int64(1), e.int("SELECT count(*) FROM feed_icon_checks WHERE last_error LIKE '%not allowed%'"))
	require.Equal(t, int64(0), e.int("SELECT consecutive_failures FROM feeds WHERE id = ?", id))
	require.Equal(t, int64(1), e.int("SELECT count(*) FROM feeds WHERE id = ? AND last_error IS NULL AND enabled = 1", id))

	e.clk.Set(e.clk.Now().Add(6 * time.Hour))
	did, err = e.f.RunOnce(e.ctx)
	require.NoError(t, err)
	require.True(t, did)
	require.Equal(t, int64(2), e.int("SELECT failures FROM feed_icon_checks WHERE feed_id = ?", id))
	require.Equal(t, e.clk.Now().Add(12*time.Hour).Unix(), e.int("SELECT next_check_at FROM feed_icon_checks WHERE feed_id = ?", id))

	// Turning the per-feed opt-in on is honoured on the next due lookup.
	e.exec("UPDATE feeds SET allow_private_net = 1 WHERE id = ?", id)
	e.clk.Set(e.clk.Now().Add(12 * time.Hour))
	did, err = e.f.RunOnce(e.ctx)
	require.NoError(t, err)
	require.True(t, did)
	require.Equal(t, int64(1), e.int("SELECT count(*) FROM feed_icons WHERE feed_id = ?", id))
	require.Equal(t, int64(0), e.int("SELECT failures FROM feed_icon_checks WHERE feed_id = ?", id))
}

// A site_url that moves to another host is looked up at once, not after the
// week; one that changes only its path or query is the same site.
func TestFinderRechecksWhenTheSiteChanges(t *testing.T) {
	e := newFEnv(t)
	var hits atomic.Int32
	srv := iconSite(t, &hits)
	id := e.fetchedFeed(srv.URL+"/feed.xml", srv.URL+"/", true)
	did, err := e.f.RunOnce(e.ctx)
	require.NoError(t, err)
	require.True(t, did)
	e.exec("UPDATE feeds SET site_url = ? WHERE id = ?", srv.URL+"/moved/?sid=2", id)
	did, err = e.f.RunOnce(e.ctx)
	require.NoError(t, err)
	require.False(t, did, "the same site")
	moved := strings.Replace(srv.URL, "127.0.0.1", "localhost", 1) + "/"
	e.exec("UPDATE feeds SET site_url = ? WHERE id = ?", moved, id)
	did, err = e.f.RunOnce(e.ctx)
	require.NoError(t, err)
	require.True(t, did)
	var site string
	require.NoError(t, e.db.Reader().QueryRow("SELECT site_url FROM feed_icon_checks WHERE feed_id = ?", id).Scan(&site))
	require.Equal(t, moved, site)
}

// A cancelled lookup (shutdown) writes nothing, so the feed stays due.
func TestFinderWritesNothingWhenCancelled(t *testing.T) {
	e := newFEnv(t)
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(func() { close(release); srv.Close() })
	e.fetchedFeed(srv.URL+"/feed.xml", "", true)
	ctx, cancel := context.WithCancel(e.ctx)
	time.AfterFunc(100*time.Millisecond, cancel)
	did, err := e.f.RunOnce(ctx)
	require.ErrorIs(t, err, context.Canceled)
	require.False(t, did)
	require.Zero(t, e.int("SELECT count(*) FROM feed_icon_checks"))
}

func TestFinderLoopRunsOnTheTickAndStops(t *testing.T) {
	e := newFEnv(t)
	var hits atomic.Int32
	srv := iconSite(t, &hits)
	id := e.fetchedFeed(srv.URL+"/feed.xml", "", true)
	busy := atomic.Bool{}
	busy.Store(true)
	f := New(Options{DB: e.db, Guard: fetch.NewClient(fetch.ClientOptions{}).Transport, Clock: e.clk, Poll: time.Minute, Gap: time.Millisecond,
		Busy: busy.Load})
	f.Start()
	defer f.Stop()

	e.clk.Advance(time.Minute)
	time.Sleep(200 * time.Millisecond)
	require.Zero(t, hits.Load(), "a scheduler run is active: the pass yields")

	busy.Store(false)
	require.Eventually(t, func() bool {
		e.clk.Advance(time.Minute)
		return e.int("SELECT count(*) FROM feed_icons WHERE feed_id = ?", id) == 1
	}, 10*time.Second, 50*time.Millisecond)
	f.Stop()
	f.Stop() // idempotent

	g := New(Options{DB: e.db, Guard: fetch.NewClient(fetch.ClientOptions{}).Transport})
	g.Stop() // never started: returns at once
}

// Between two lookups of a site the finder keeps the outcome, not the icon: that is in the database.
func TestFinderKeepsNoIconInMemory(t *testing.T) {
	e := newFEnv(t)
	icon := append(pngOf(t, 32), make([]byte, 250<<10)...)
	const sites = 20
	for range sites {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(icon) }))
		t.Cleanup(srv.Close)
		e.fetchedFeed(srv.URL+"/feed.xml", "", true)
	}
	heap := func() int64 {
		runtime.GC()
		runtime.GC()
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		return int64(m.HeapAlloc)
	}
	before := heap()
	for range sites {
		did, err := e.f.RunOnce(e.ctx)
		require.NoError(t, err)
		require.True(t, did)
	}
	grown := heap() - before
	require.Equal(t, int64(sites), e.int("SELECT count(*) FROM feed_icons"))
	require.Len(t, e.f.visits, sites)
	require.Less(t, grown, int64(1<<20))
}

// The error of a failed lookup is kept as short in memory as in the database: it has the address of the icon in it.
func TestFinderKeepsAShortError(t *testing.T) {
	e := newFEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		// The last one tried is the long one. It is refused without a request: the exception is for the feed's own host.
		_, _ = w.Write([]byte(`<html><head><link rel="icon" sizes="64x64" href="/favicon.ico"><link rel="icon" href="http://127.0.0.2/` +
			strings.Repeat("a", 4000) + `"></head></html>`))
	}))
	t.Cleanup(srv.Close)
	e.fetchedFeed(srv.URL+"/feed.xml", "", true)
	did, err := e.f.RunOnce(e.ctx)
	require.NoError(t, err)
	require.True(t, did)
	require.Equal(t, int64(500), e.int("SELECT length(last_error) FROM feed_icon_checks"))
	require.Len(t, e.f.visits, 1)
	for _, v := range e.f.visits {
		require.Len(t, v.lerr.Error(), 500)
	}
}

// madeUpWeb serves made-up hosts, without a network. The address of refused.example is one the guard refuses.
type madeUpWeb http.HandlerFunc

func (f madeUpWeb) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.URL.Host == "refused.example" {
		return nil, &fetch.BlockedError{}
	}
	w := httptest.NewRecorder()
	f(w, r)
	resp := w.Result()
	resp.Request = r
	return resp, nil
}

// Feeds of one site share one lookup, but not one that ended on a page of another site or at a refused address: that
// outcome is not the site's own.
func TestFinderSharesOnlyTheSitesOwnIcon(t *testing.T) {
	e := newFEnv(t)
	own, other := icoOf(t, 32), icoOf(t, 48)
	leads := map[string]string{ // the pages that redirect, and where to
		"/www": "https://www.news.example/", "/moved": "https://other.example/", "/login": "https://other.example/closed",
		"/check": "https://other.example/back", "/back": "https://blog.example/", "/inside": "https://refused.example/",
	}
	requests := 0
	e.f = New(Options{DB: e.db, Clock: e.clk, Guard: func(_, _, _ bool) http.RoundTripper {
		return madeUpWeb(func(w http.ResponseWriter, r *http.Request) {
			requests++
			to := leads[r.URL.Path]
			switch {
			case to != "":
				http.Redirect(w, r, to, http.StatusFound)
			case r.URL.Path == "/closed":
				w.WriteHeader(http.StatusForbidden)
			case r.URL.Path == "/favicon.ico" && r.URL.Host == "other.example":
				_, _ = w.Write(other)
			case r.URL.Path == "/favicon.ico":
				_, _ = w.Write(own)
			}
		})
	}})
	icon := func(site string) []byte {
		feed := e.fetchedFeed("https://feeds.example/"+site, "https://"+site, false)
		did, err := e.f.RunOnce(e.ctx)
		require.NoError(t, err)
		require.True(t, did)
		b, _, _, err := e.db.FeedIconAny(e.ctx, feed)
		require.NoError(t, err)
		return b
	}
	for _, c := range []struct {
		site, page string
		icon       []byte // of the feed with that page
		shared     bool   // with the next feed of the site
	}{
		{"news.example", "/www", own, true},
		{"moved.example", "/moved", other, false},
		{"paper.example", "/login", own, true}, // the page fails there, and /favicon.ico is the site's own
		{"blog.example", "/check", own, true},  // the page there leads back
		{"shop.example", "/inside", nil, false},
	} {
		require.Equal(t, c.icon, icon(c.site+c.page), c.site)
		before := requests
		require.Equal(t, own, icon(c.site+"/"), c.site)
		require.Equal(t, c.shared, requests == before, c.site)
	}
}
