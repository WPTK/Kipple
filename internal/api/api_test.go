package api

import (
	"bufio"
	"context"
	"crypto/tls"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/auth"
	"github.com/WPTK/kipple/internal/clock"
	"github.com/WPTK/kipple/internal/events"
	"github.com/WPTK/kipple/internal/greader"
	"github.com/WPTK/kipple/internal/httpx"
	"github.com/WPTK/kipple/internal/reach"
	"github.com/WPTK/kipple/internal/sched"
	"github.com/WPTK/kipple/internal/store"
)

const (
	testUser   = "owner"
	testPass   = "correct-horse"
	testSecret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
)

type fakeSched struct {
	mu         sync.Mutex
	refreshN   int
	refreshErr error // what RefreshAll fails with, when set
	imported   [][]int64

	submits      []sched.Priority
	reply        sched.Reply            // what Submit answers at once, unless hang
	hang         bool                   // Submit's reply channel never fires
	onSubmit     func(p sched.Priority) // runs inside Submit, as the fetch it stands for would
	submitErr    error
	retentionAll []bool
	wakes        int
	down         chan struct{}
	holds        map[string]time.Time
	unsaved      []int64

	// What a test sets to act inside the call, as the real scheduler would: onStatus publishes while Status looks and
	// says whether the dispatcher answered; onRun publishes a run's run.start inside RefreshAll and StartImport.
	onStatus func() bool
	onRun    func()
}

func (f *fakeSched) Submit(p sched.Priority) (<-chan sched.Reply, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.submits = append(f.submits, p)
	if f.submitErr != nil {
		return nil, f.submitErr
	}
	if f.onSubmit != nil {
		f.onSubmit(p)
	}
	ch := make(chan sched.Reply, 1)
	if !f.hang {
		rep := f.reply
		rep.FeedID = p.FeedID
		ch <- rep
	}
	return ch, nil
}

func (f *fakeSched) Wake() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.wakes++
}

func (f *fakeSched) Shutdown() <-chan struct{} {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.down == nil {
		f.down = make(chan struct{})
	}
	return f.down
}

func (f *fakeSched) submitted() []sched.Priority {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]sched.Priority(nil), f.submits...)
}

func (f *fakeSched) RefreshAll() (sched.RunInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.refreshN++
	if f.refreshErr != nil {
		return sched.RunInfo{}, f.refreshErr
	}
	if f.onRun != nil {
		f.onRun()
	}
	return sched.RunInfo{RunID: 42, Kind: "manual", Total: 3}, nil
}

func (f *fakeSched) StartImport(ids []int64) (sched.RunInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.imported = append(f.imported, ids)
	if f.onRun != nil {
		f.onRun()
	}
	return sched.RunInfo{RunID: 43, Kind: "import", Total: len(ids)}, nil
}

func (f *fakeSched) Status() ([]sched.RunStatus, int, bool) {
	if f.onStatus != nil && !f.onStatus() {
		return []sched.RunStatus{}, 0, false
	}
	return []sched.RunStatus{{ID: 42, Kind: "manual", Done: 1, Total: 3}}, 2, true
}

func (f *fakeSched) HostHolds() map[string]time.Time {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.holds
}

func (f *fakeSched) Unsaved() []int64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.unsaved
}

type harness struct {
	t     testing.TB
	db    *store.DB
	srv   *Server
	hub   *events.Hub
	sched *fakeSched
	clk   *clock.Fake
	mux   *http.ServeMux
	// paced counts sign-in pacing waits; each one advances clk instead of sleeping.
	paced atomic.Int32
	// seeded numbers the items the seed helpers insert, so their ids and titles are unique per test.
	seeded int64
}

func newHarness(t testing.TB, tune ...func(*Options)) *harness {
	t.Helper()
	clk := clock.NewFake(time.Date(2026, 9, 24, 12, 0, 0, 0, time.UTC))
	db, err := store.Open(context.Background(), store.Options{Path: filepath.Join(t.TempDir(), "kipple.db"), Clock: clk})
	require.NoError(t, err)
	t.Cleanup(func() { _ = db.Close() })
	_, err = db.CreateAccount(context.Background(), store.Account{Username: testUser, PasswordHash: "web-hash", Secret: testSecret})
	require.NoError(t, err)
	// The zone of an install that predates 0.5 (migration 0010 writes it); a new
	// install defaults to UTC (TestSettingsTZDefaultIsUTC).
	require.NoError(t, db.SetSettings(context.Background(), map[string]any{"tz": "America/New_York"}))

	h := &harness{t: t, db: db, hub: events.NewWithClock(clk), sched: &fakeSched{}, clk: clk, mux: http.NewServeMux()}
	opt := Options{
		DB: db, Sched: h.sched, Hub: h.hub, Now: clk.Now, Heartbeat: 20 * time.Millisecond,
		Verifier: auth.NewVerifier([]byte(testSecret), auth.VerifierOptions{Check: func(pw, phc string) bool {
			return pw == testPass && phc == "web-hash"
		}}),
	}
	for _, f := range tune {
		f(&opt)
	}
	h.srv = New(opt)
	h.srv.fails.SetMaxWait(time.Hour) // the fake clock makes every wait instant
	h.srv.fails.After = func(d time.Duration) <-chan time.Time {
		h.paced.Add(1)
		clk.Advance(d)
		ch := make(chan time.Time, 1)
		ch <- clk.Now()
		return ch
	}
	t.Cleanup(h.srv.Close)
	h.srv.Register(h.mux)
	return h
}

// do sends a same-origin request through the mux.
func (h *harness) do(method, path, body string, mod ...func(*http.Request)) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Header.Set("Sec-Fetch-Site", "same-origin")
	r.Header.Set("X-Kipple-Client", "web")
	r.RemoteAddr = "10.20.30.10:5555"
	for _, m := range mod {
		m(r)
	}
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, r)
	return rec
}

func loginBody(pw string) string {
	b, _ := json.Marshal(map[string]string{"username": testUser, "password": pw})
	return string(b)
}

func (h *harness) login() *http.Cookie {
	h.t.Helper()
	rec := h.do("POST", "/api/auth/login", loginBody(testPass))
	require.Equal(h.t, http.StatusNoContent, rec.Code)
	for _, c := range rec.Result().Cookies() {
		if c.Name == cookieName {
			return c
		}
	}
	h.t.Fatal("no session cookie")
	return nil
}

// loginHTTPS signs in over https, as a browser does, and returns the session cookie the answer sets: the __Host- one.
func (h *harness) loginHTTPS() *http.Cookie {
	h.t.Helper()
	rec := h.do("POST", "/api/auth/login", loginBody(testPass), overScheme("https"))
	require.Equal(h.t, http.StatusNoContent, rec.Code)
	c := cookieNamed(rec, hostCookieName)
	require.NotNil(h.t, c, "over https the session cookie is __Host- prefixed")
	return c
}

func withCookie(c *http.Cookie) func(*http.Request) {
	return func(r *http.Request) { r.AddCookie(&http.Cookie{Name: c.Name, Value: c.Value}) }
}

func TestCookieAttributesHTTP(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	require.True(t, c.HttpOnly)
	require.False(t, c.Secure, "plain http must not set Secure")
	require.Equal(t, http.SameSiteLaxMode, c.SameSite)
	require.Equal(t, "/", c.Path)
	require.Equal(t, 90*24*3600, c.MaxAge)
	require.Equal(t, "kipple_session", c.Name)
}

func TestCookieAttributesHTTPSProxied(t *testing.T) {
	t.Parallel()
	trusted := netip.MustParsePrefix("192.0.2.20/32")
	h := newHarness(t, func(o *Options) { o.Reach = reach.Fixed(reach.State{Trusted: []netip.Prefix{trusted}}) })

	// trusted proxy saying https: Secure
	rec := h.do("POST", "/api/auth/login", loginBody(testPass), func(r *http.Request) {
		r.RemoteAddr = "192.0.2.20:4000"
		r.Header.Set("X-Forwarded-Proto", "https")
	})
	require.Equal(t, http.StatusNoContent, rec.Code)
	c := rec.Result().Cookies()[0]
	require.True(t, c.Secure)
	require.True(t, c.HttpOnly)
	require.Equal(t, http.SameSiteLaxMode, c.SameSite)

	// an untrusted peer cannot claim https
	rec = h.do("POST", "/api/auth/login", loginBody(testPass), func(r *http.Request) {
		r.Header.Set("X-Forwarded-Proto", "https")
	})
	require.Equal(t, http.StatusNoContent, rec.Code)
	require.False(t, rec.Result().Cookies()[0].Secure)

	// real TLS: Secure
	rec = h.do("POST", "/api/auth/login", loginBody(testPass), func(r *http.Request) {
		r.TLS = &tls.ConnectionState{}
	})
	require.True(t, rec.Result().Cookies()[0].Secure)

	// logout clears with the same attributes
	rec = h.do("POST", "/api/auth/logout", "", withCookie(c), func(r *http.Request) {
		r.RemoteAddr = "192.0.2.20:4000"
		r.Header.Set("X-Forwarded-Proto", "https")
	})
	require.Equal(t, http.StatusNoContent, rec.Code)
	for _, name := range []string{cookieName, hostMarkerName} {
		cleared := cookieNamed(rec, name)
		require.NotNil(t, cleared, name)
		require.Equal(t, -1, cleared.MaxAge, name)
		require.True(t, cleared.Secure, name)
	}
	// the session is gone
	rec = h.do("GET", "/api/status", "", withCookie(c))
	require.Equal(t, http.StatusUnauthorized, rec.Code)
}

func TestUnauthenticatedIs401(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	for _, tc := range []struct{ method, path string }{
		{"GET", "/api/status"}, {"GET", "/api/health/feeds"}, {"POST", "/api/refresh"},
		{"GET", "/api/events"}, {"GET", "/api/opml"}, {"POST", "/api/opml"},
		{"GET", "/api/auth/me"}, {"POST", "/api/auth/logout"}, {"GET", "/api/unknown"},
	} {
		rec := h.do(tc.method, tc.path, "")
		require.Equal(t, http.StatusUnauthorized, rec.Code, "%s %s", tc.method, tc.path)
		require.JSONEq(t, `{"error":"auth"}`, rec.Body.String())
		require.Equal(t, "private, no-store", rec.Header().Get("Cache-Control"))
	}
	// a forged / unknown cookie is no better
	rec := h.do("GET", "/api/status", "", withCookie(&http.Cookie{Name: cookieName, Value: "forged"}))
	require.Equal(t, http.StatusUnauthorized, rec.Code)

	// healthz and login are open
	require.Equal(t, http.StatusOK, h.do("GET", "/healthz", "").Code)
	require.Equal(t, http.StatusUnauthorized, h.do("POST", "/api/auth/login", loginBody("nope")).Code) // reachable, just wrong
}

func TestCrossOriginRejected(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	strip := func(r *http.Request) {
		r.Header.Del("Sec-Fetch-Site")
		r.Header.Del("X-Kipple-Client")
	}
	for _, tc := range []struct {
		name string
		mod  []func(*http.Request)
	}{
		{"cross-site fetch metadata", []func(*http.Request){func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") }}},
		{"same-site fetch metadata", []func(*http.Request){func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "same-site") }}},
		{"no metadata no origin", []func(*http.Request){strip, func(r *http.Request) { r.Header.Set("X-Kipple-Client", "web") }}},
		{"foreign origin", []func(*http.Request){strip, func(r *http.Request) {
			r.Header.Set("Origin", "https://evil.example")
			r.Header.Set("X-Kipple-Client", "web")
		}}},
		{"missing client header", []func(*http.Request){func(r *http.Request) { r.Header.Del("X-Kipple-Client") }}},
		{"bad client header", []func(*http.Request){func(r *http.Request) { r.Header.Set("X-Kipple-Client", "curl") }}},
	} {
		mods := append([]func(*http.Request){withCookie(c)}, tc.mod...)
		for _, path := range []string{"/api/refresh", "/api/auth/logout"} {
			rec := h.do("POST", path, "", mods...)
			require.Equal(t, http.StatusForbidden, rec.Code, "%s %s", tc.name, path)
			require.JSONEq(t, `{"error":"origin"}`, rec.Body.String())
		}
		rec := h.do("POST", "/api/opml", "<opml/>", mods...)
		require.Equal(t, http.StatusForbidden, rec.Code, tc.name)
		// A read is not an origin-checked request, whatever it carries.
		require.Equal(t, http.StatusOK, h.do("GET", "/api/opml", "", mods...).Code, "%s GET opml", tc.name)
	}
	require.Zero(t, h.sched.refreshN)

	// login is guarded too (login CSRF)
	rec := h.do("POST", "/api/auth/login", loginBody(testPass), func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") })
	require.Equal(t, http.StatusForbidden, rec.Code)

	// Origin matching the request host is accepted when Sec-Fetch-Site is absent
	rec = h.do("POST", "/api/refresh", "", withCookie(c), strip, func(r *http.Request) {
		r.Header.Set("Origin", "http://"+r.Host)
		r.Header.Set("X-Kipple-Client", "pwa")
	})
	require.Equal(t, http.StatusAccepted, rec.Code)

	// a plain GET needs no origin proof
	rec = h.do("GET", "/api/status", "", withCookie(c), strip)
	require.Equal(t, http.StatusOK, rec.Code)
}

// An https public URL makes its own host https even behind a proxy that is not
// trusted (the cookie never goes out over plain http to that name); any other
// host, a LAN address over http, keeps a cookie without Secure so it still signs in.
func TestCookieSecureOnHTTPSPublicURLHost(t *testing.T) {
	t.Parallel()
	const pub = "https://rss.example.com"
	h := newHarness(t, func(o *Options) { o.Reach = reach.Fixed(reach.State{PublicURL: pub, PublicHost: reach.Host(pub)}) })
	login := func(mod ...func(*http.Request)) *http.Cookie {
		rec := h.do("POST", "/api/auth/login", loginBody(testPass), mod...)
		require.Equal(t, http.StatusNoContent, rec.Code)
		return rec.Result().Cookies()[0]
	}
	onPublic := func(r *http.Request) {
		r.Host = "rss.example.com"
		r.Header.Set("X-Forwarded-Proto", "https") // from a peer that is not trusted
	}
	c := login(onPublic)
	require.True(t, c.Secure, "the https public URL's host")
	require.False(t, login(func(r *http.Request) { r.Host = "192.168.1.20:1919" }).Secure, "a LAN address over plain http")
	require.False(t, login(func(r *http.Request) { r.Host = "rss.example.com:1919" }).Secure, "the public name on Kipple's own port")

	// The Origin check reads the same scheme: the browser on the public URL sends https.
	viaPublic := func(origin string) func(*http.Request) {
		return func(r *http.Request) {
			onPublic(r)
			r.Header.Del("Sec-Fetch-Site")
			r.Header.Set("Origin", origin)
		}
	}
	require.Equal(t, http.StatusAccepted, h.do("POST", "/api/refresh", "", withCookie(c), viaPublic("https://rss.example.com")).Code)
	require.Equal(t, http.StatusForbidden, h.do("POST", "/api/refresh", "", withCookie(c), viaPublic("http://rss.example.com")).Code)

	rec := h.do("POST", "/api/auth/logout", "", withCookie(c), onPublic)
	require.Equal(t, http.StatusNoContent, rec.Code)
	require.True(t, rec.Result().Cookies()[0].Secure, "logout clears with the same attributes")

	// An http public URL changes nothing.
	h = newHarness(t, func(o *Options) {
		o.Reach = reach.Fixed(reach.State{PublicURL: "http://rss.example.com", PublicHost: "rss.example.com"})
	})
	require.False(t, login(onPublic).Secure)
}

func TestOriginUsesEffectiveScheme(t *testing.T) {
	t.Parallel()
	trusted := netip.MustParsePrefix("192.0.2.20/32")
	h := newHarness(t, func(o *Options) { o.Reach = reach.Fixed(reach.State{Trusted: []netip.Prefix{trusted}}) })
	c := h.loginHTTPS()
	via := func(origin string) func(*http.Request) {
		return func(r *http.Request) {
			r.Header.Del("Sec-Fetch-Site")
			r.RemoteAddr = "192.0.2.20:1"
			r.Header.Set("X-Forwarded-Proto", "https")
			r.Header.Set("Origin", origin)
		}
	}
	require.Equal(t, http.StatusAccepted, h.do("POST", "/api/refresh", "", withCookie(c), via("https://example.com")).Code)
	require.Equal(t, http.StatusForbidden, h.do("POST", "/api/refresh", "", withCookie(c), via("http://example.com")).Code)
}

func TestStatusMeHealthRefresh(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()

	rec := h.do("GET", "/api/status", "", withCookie(c))
	require.Equal(t, http.StatusOK, rec.Code)
	var st struct {
		Runs []struct {
			ID    string `json:"id"`
			Kind  string `json:"kind"`
			Total int    `json:"total"`
		} `json:"runs"`
		Inflight    int   `json:"inflight"`
		UnreadTotal int64 `json:"unread_total"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &st))
	require.Equal(t, "42", st.Runs[0].ID)
	require.Equal(t, 2, st.Inflight)

	rec = h.do("GET", "/api/auth/me", "", withCookie(c))
	require.JSONEq(t, `{"username":"owner","api_enabled":false,"password_set":true,"access_enabled":false,"access_email":null,"auth_mode":"password","setup_pending":false}`, rec.Body.String())

	rec = h.do("POST", "/api/refresh", "", withCookie(c))
	require.Equal(t, http.StatusAccepted, rec.Code)
	require.JSONEq(t, `{"run_id":"42","total":3,"joined":false,"event_id":"`+strconv.FormatUint(h.hub.LastID(), 10)+`"}`, rec.Body.String())

	ctx := context.Background()
	id, err := h.db.AddFeed(ctx, store.NewFeed{URL: "https://a.example/feed.xml"})
	require.NoError(t, err)
	_, err = h.db.Reader().ExecContext(ctx, "SELECT 1")
	require.NoError(t, err)
	require.NoError(t, h.db.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `UPDATE feeds SET title = 'Alpha', consecutive_failures = 3, last_error = 'boom', last_error_class = 'http',
			last_error_at = 100, last_status = 500, redirect_to = 'https://b.example/f', redirect_kind = 'permanent',
			trimmed_unread_count = 4 WHERE id = ?`, id)
		return err
	}))
	rec = h.do("GET", "/api/health/feeds", "", withCookie(c))
	require.Equal(t, http.StatusOK, rec.Code)
	var hf struct {
		Feeds []struct {
			ID                  string   `json:"id"`
			Title               string   `json:"title"`
			Status              string   `json:"status"`
			RedirectPending     bool     `json:"redirect_pending"`
			HostThrottledUntil  *int64   `json:"host_throttled_until"`
			Notices             []string `json:"notices"`
			LastError           string   `json:"last_error"`
			ConsecutiveFailures int      `json:"consecutive_failures"`
			LastSuccessAt       *int64   `json:"last_success_at"`
			RedirectKind        string   `json:"redirect_kind"`
		} `json:"feeds"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &hf))
	require.Len(t, hf.Feeds, 1)
	f := hf.Feeds[0]
	require.Equal(t, "Alpha", f.Title)
	require.Equal(t, "erroring", f.Status, "3 failures is erroring; failing starts at 14")
	require.True(t, f.RedirectPending)
	require.Nil(t, f.HostThrottledUntil)
	require.Equal(t, "boom", f.LastError)
	require.Equal(t, 3, f.ConsecutiveFailures)
	require.Nil(t, f.LastSuccessAt)
	require.Len(t, f.Notices, 2)
}

func TestOPMLImportExport(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	doc := `<?xml version="1.0"?><opml version="2.0"><head/><body>
	<outline text="News"><outline type="rss" text="Alpha" xmlUrl="https://a.example/feed.xml"/></outline>
	</body></opml>`
	rec := h.do("POST", "/api/opml?mark_read_older_than_days=7", doc, withCookie(c))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	var res struct {
		FeedsAdded int    `json:"feeds_added"`
		RunID      any    `json:"run_id"`
		EventID    string `json:"event_id"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &res))
	require.Equal(t, 1, res.FeedsAdded)
	require.Equal(t, "43", res.RunID)
	require.Equal(t, strconv.FormatUint(h.hub.LastID(), 10), res.EventID, "the import answer names the event it follows (issue #536)")
	require.Len(t, h.sched.imported, 1)

	// second import: existing feed, no new run
	rec = h.do("POST", "/api/opml", doc, withCookie(c))
	require.Equal(t, http.StatusOK, rec.Code)
	require.Len(t, h.sched.imported, 1)
	require.Contains(t, rec.Body.String(), `"run_id":null`)

	require.Equal(t, http.StatusBadRequest, h.do("POST", "/api/opml?mark_read_older_than_days=999", doc, withCookie(c)).Code)
	require.Equal(t, http.StatusBadRequest, h.do("POST", "/api/opml", "not xml at all", withCookie(c)).Code)

	rec = h.do("GET", "/api/opml", "", withCookie(c))
	require.Equal(t, http.StatusOK, rec.Code)
	require.Contains(t, rec.Header().Get("Content-Disposition"), "attachment")
	require.Contains(t, rec.Body.String(), `xmlUrl="https://a.example/feed.xml"`)
}

// TestGreaderPrefixNeverReachesUI composes the Reader front with the UI mux the
// way cmd/kipple does.
func TestGreaderPrefixNeverReachesUI(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	front := greader.New(greader.Options{DB: h.db}).Front(h.mux)
	for _, p := range []string{"/api/greader.php", "/api/greader.php/status", "/api/greader.php//api/status", "/api/greader.php/api/auth/me"} {
		r := httptest.NewRequest("GET", p, nil)
		rec := httptest.NewRecorder()
		front.ServeHTTP(rec, r)
		require.NotContains(t, rec.Body.String(), `"error":"auth"`, p) // never the UI's 401
	}
	// even if a request reached the UI mux, the prefix is a plain 404
	r := httptest.NewRequest("GET", "/api/greader.php/x", nil)
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, r)
	require.Equal(t, http.StatusNotFound, rec.Code)
	require.NotContains(t, rec.Body.String(), "auth")
}

// sseServer runs the mux on a real server with tiny timeouts so a stream that
// outlives WriteTimeout and ReadTimeout proves the deadline handling.
func sseServer(t *testing.T, h *harness) *httptest.Server {
	t.Helper()
	ts := httptest.NewUnstartedServer(h.mux)
	ts.Config.WriteTimeout = 150 * time.Millisecond
	ts.Config.ReadTimeout = 150 * time.Millisecond
	ts.Start()
	t.Cleanup(ts.Close)
	return ts
}

func openStream(t *testing.T, ts *httptest.Server, c *http.Cookie, lastID string) (*bufio.Reader, func()) {
	t.Helper()
	req, _ := http.NewRequest("GET", ts.URL+"/api/events", nil)
	req.AddCookie(&http.Cookie{Name: c.Name, Value: c.Value})
	if lastID != "" {
		req.Header.Set("Last-Event-ID", lastID)
	}
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	require.Equal(t, http.StatusOK, resp.StatusCode)
	require.Equal(t, "text/event-stream", resp.Header.Get("Content-Type"))
	require.Equal(t, "no-cache, no-transform", resp.Header.Get("Cache-Control"))
	return bufio.NewReader(resp.Body), func() { _ = resp.Body.Close() }
}

// readUntil reads lines until one has the prefix, failing after timeout.
func readUntil(t *testing.T, br *bufio.Reader, prefix string, timeout time.Duration) string {
	t.Helper()
	type res struct {
		line string
		err  error
	}
	ch := make(chan res, 1)
	go func() {
		for {
			l, err := br.ReadString('\n')
			if err != nil || strings.HasPrefix(l, prefix) {
				ch <- res{l, err}
				return
			}
		}
	}()
	select {
	case r := <-ch:
		require.NoError(t, r.err)
		return r.line
	case <-time.After(timeout):
		t.Fatalf("no line with prefix %q within %v", prefix, timeout)
		return ""
	}
}

func TestSSEHeartbeatAndSurvivesWriteAndReadTimeout(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	ts := sseServer(t, h)
	br, closeBody := openStream(t, ts, c, "")
	defer closeBody()

	readUntil(t, br, ": connected", 2*time.Second)
	// heartbeats keep coming well past WriteTimeout/ReadTimeout (150 ms)
	start := time.Now()
	for range 3 {
		readUntil(t, br, ": ping", 2*time.Second)
	}
	for time.Since(start) < 400*time.Millisecond {
		readUntil(t, br, ": ping", 2*time.Second)
	}
	// and a real event published after both timeouts have elapsed is delivered
	h.hub.Publish("run.done", map[string]any{"run_id": "1"})
	require.Equal(t, "event: run.done\n", readUntil(t, br, "event: run.done", 2*time.Second)) // heartbeat events interleave
	require.Contains(t, readUntil(t, br, "data:", time.Second), `"run_id":"1"`)
}

func TestSSEReplayAndResync(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	ts := sseServer(t, h)

	h.hub.Publish("one", 1)
	first := h.hub.LastID()
	h.hub.Publish("two", 2)

	br, closeBody := openStream(t, ts, c, itoa(first))
	require.Equal(t, "event: two\n", readUntil(t, br, "event: two", 2*time.Second))
	closeBody()

	br, closeBody = openStream(t, ts, c, "1") // ring cannot cover id 1
	defer closeBody()
	require.Equal(t, "event: resync\n", readUntil(t, br, "event: resync", 2*time.Second))
}

func TestSSEEndsOnHubClose(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	ts := sseServer(t, h)
	br, closeBody := openStream(t, ts, c, "")
	defer closeBody()
	readUntil(t, br, ": connected", time.Second)
	h.hub.Close()
	done := make(chan struct{})
	go func() { _, _ = io.Copy(io.Discard, br); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("stream did not end after hub close")
	}
}

func itoa(n uint64) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func TestMalformedLoginsAreNotCounted(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	for range 15 {
		require.Equal(t, http.StatusBadRequest, h.do("POST", "/api/auth/login", "{not json").Code)
	}
	require.Equal(t, http.StatusNoContent, h.do("POST", "/api/auth/login", loginBody(testPass)).Code)
}

// The API routes under httpx.Secure: every answer, errors included, forbids
// framing and carries a JSON-only policy; the image proxy keeps its own.
func TestAPIResponsesUnderSecure(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	secure := httpx.Secure(h.mux, httpx.Options{})
	get := func(method, path, body string, withC bool) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Sec-Fetch-Site", "same-origin")
		r.Header.Set("X-Kipple-Client", "web")
		if withC {
			r.AddCookie(c)
		}
		rec := httptest.NewRecorder()
		secure.ServeHTTP(rec, r)
		return rec
	}
	check := func(rec *httptest.ResponseRecorder, what string) {
		t.Helper()
		require.Equal(t, "default-src 'none'; frame-ancestors 'none'", rec.Header().Get("Content-Security-Policy"), what)
		require.Equal(t, "DENY", rec.Header().Get("X-Frame-Options"), what)
		require.Equal(t, "no-referrer", rec.Header().Get("Referrer-Policy"), what)
		require.Equal(t, "nosniff", rec.Header().Get("X-Content-Type-Options"), what)
	}
	check(get("GET", "/healthz", "", false), "healthz")
	check(get("POST", "/api/auth/login", loginBody("wrong"), false), "failed login")
	check(get("GET", "/api/status", "", false), "unauthenticated 401")
	check(get("GET", "/api/status", "", true), "status")
	check(get("GET", "/api/opml", "", true), "opml export")
	check(get("GET", "/api/nope", "", true), "404")
	require.Equal(t, "same-origin", get("GET", "/api/status", "", true).Header().Get("Cross-Origin-Resource-Policy"))
	require.Empty(t, get("GET", "/healthz", "", false).Header().Get("Cross-Origin-Resource-Policy"))
}

// stop closes the Shutdown channel, as sched.Scheduler.Stop does.
func (f *fakeSched) stop() {
	f.Shutdown()
	f.mu.Lock()
	defer f.mu.Unlock()
	close(f.down)
}

func (f *fakeSched) ApplyRetention(all bool) (sched.RunInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.retentionAll = append(f.retentionAll, all)
	return sched.RunInfo{RunID: 44, Kind: "retention", Total: 7}, nil
}

// A download is a plain GET read: it needs the session and nothing else, so a link,
// a new tab, a download manager or a reload all work whatever fetch metadata they
// send. A cross-site page cannot read the answer (SameSite=Lax cookie, same-origin
// CORP and nosniff, asserted in TestAPIResponsesUnderSecure). Writes and the job
// poll, which returns the download token, keep the strict origin rules.
func TestDownloadOriginMatrix(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	plain := func(site string) func(*http.Request) {
		return func(r *http.Request) {
			r.Header.Del("X-Kipple-Client")
			r.Header.Del("Sec-Fetch-Site")
			r.Header.Del("Origin")
			if site != "" {
				r.Header.Set("Sec-Fetch-Site", site)
			}
		}
	}
	for _, site := range []string{"same-origin", "none", "same-site", "cross-site", ""} {
		for _, p := range []string{"/api/opml", "/api/stats/export"} {
			for _, m := range []string{"GET", "HEAD"} {
				require.Equal(t, http.StatusOK, h.do(m, p, "", withCookie(c), plain(site)).Code, m+" "+p+" site="+site)
			}
		}
		require.NotEqual(t, http.StatusForbidden, h.do("GET", "/api/backup/not-a-token", "", withCookie(c), plain(site)).Code, "backup site="+site)
	}
	require.Equal(t, http.StatusOK, h.do("GET", "/api/opml", "", withCookie(c), plain(""), func(r *http.Request) { r.Header.Set("Origin", "https://other.example") }).Code, "foreign Origin")
	require.Equal(t, http.StatusUnauthorized, h.do("GET", "/api/opml", "", plain("same-origin")).Code, "auth still first")
	// The job poll and every write keep the strict rule.
	require.Equal(t, http.StatusForbidden, h.do("GET", "/api/backup/jobs/1", "", withCookie(c), plain("none")).Code, "job poll refuses none")
	require.Equal(t, http.StatusForbidden, h.do("GET", "/api/backup/jobs/1", "", withCookie(c), plain("")).Code, "job poll refuses bare")
	for _, site := range []string{"none", "same-origin", "cross-site"} {
		require.Equal(t, http.StatusForbidden, h.do("POST", "/api/opml", "<opml/>", withCookie(c), plain(site)).Code, "POST site="+site)
	}
}

func TestSSEReplayFromLastEventIDQueryParam(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	ts := sseServer(t, h)
	h.hub.Publish("one", 1)
	first := h.hub.LastID()
	h.hub.Publish("two", 2)

	req, _ := http.NewRequest("GET", ts.URL+"/api/events?last_event_id="+itoa(first), nil)
	req.AddCookie(&http.Cookie{Name: c.Name, Value: c.Value})
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()
	br := bufio.NewReader(resp.Body)
	require.Equal(t, "event: two\n", readUntil(t, br, "event: two", 2*time.Second))
}

// The page opens its stream after the bootstrap answered; a run that ended in between is in the replay.
func TestSSEFromTheBootstrapIDDeliversTheRunThatEndedInTheGap(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	ts := sseServer(t, h)
	h.hub.Publish("run.start", map[string]string{"run_id": "7"})
	boot := h.hub.LastID() // the bootstrap answer lists run 7
	h.hub.Publish("run.done", map[string]string{"run_id": "7"})

	req, _ := http.NewRequest("GET", ts.URL+"/api/events?last_event_id="+itoa(boot), nil)
	req.AddCookie(&http.Cookie{Name: c.Name, Value: c.Value})
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()
	br := bufio.NewReader(resp.Body)
	require.Equal(t, "event: run.done\n", readUntil(t, br, "event:", 2*time.Second))
}

// A cursor that is not a number cannot be honoured: the client gets one resync and nothing else, whether the cursor came
// in the query or in the Last-Event-ID header.
func TestSSEWithAMalformedCursorGetsAResync(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	ts := sseServer(t, h)
	h.hub.Publish("run.done", map[string]string{"run_id": "7"})
	for _, viaHeader := range []bool{false, true} {
		for _, v := range []string{"abc", "-5", "1.5", "99999999999999999999999"} {
			url := ts.URL + "/api/events"
			if !viaHeader {
				url += "?last_event_id=" + v
			}
			req, _ := http.NewRequest("GET", url, nil)
			req.AddCookie(&http.Cookie{Name: c.Name, Value: c.Value})
			if viaHeader {
				req.Header.Set("Last-Event-ID", v)
			}
			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			br := bufio.NewReader(resp.Body)
			name := fmt.Sprintf("%q (header: %v)", v, viaHeader)
			require.Equal(t, "event: resync\n", readUntil(t, br, "event:", 2*time.Second), name)
			next := make(chan string, 1)
			go func() {
				for {
					l, err := br.ReadString('\n')
					if err != nil || (strings.HasPrefix(l, "event:") && l != "event: heartbeat\n") {
						next <- l
						return
					}
				}
			}()
			select {
			case l := <-next:
				t.Fatalf("%s: another event followed the resync: %q", name, l)
			case <-time.After(300 * time.Millisecond):
			}
			_ = resp.Body.Close()
		}
	}
}

func TestSSEEndsWhenItsSessionIsGone(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	ts := sseServer(t, h)
	br, closeBody := openStream(t, ts, c, "")
	defer closeBody()
	readUntil(t, br, ": connected", time.Second)
	h.exec("DELETE FROM sessions")
	done := make(chan struct{})
	go func() { _, _ = io.Copy(io.Discard, br); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the stream outlived its session")
	}
}

func TestOPMLImportPublishesFolderChangedOnlyWhenFoldersAreCreated(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	sub := h.hub.Subscribe(h.hub.LastID())
	defer sub.Close()
	doc := `<?xml version="1.0"?><opml version="2.0"><head/><body>
	<outline text="Fresh"><outline type="rss" text="Alpha" xmlUrl="https://a.example/feed.xml"/></outline>
	</body></opml>`
	require.Equal(t, http.StatusOK, h.do("POST", "/api/opml", doc, withCookie(c)).Code)
	require.Len(t, folderChanged(t, sub), 1)
	require.Equal(t, http.StatusOK, h.do("POST", "/api/opml", doc, withCookie(c)).Code)
	require.Empty(t, folderChanged(t, sub), "nothing created the second time")
}

func TestEventStreamRefusedWhenTheHubIsFull(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	subs := make([]*events.Sub, 0, events.MaxSubscribers)
	for range events.MaxSubscribers {
		subs = append(subs, h.hub.Subscribe(h.hub.LastID()))
	}
	rec := h.do("GET", "/api/events", "", withCookie(c))
	require.Equal(t, http.StatusServiceUnavailable, rec.Code)
	require.NotEmpty(t, rec.Header().Get("Retry-After"))
	for _, s := range subs {
		s.Close()
	}
}

// GET /api/instance answers whoever asks and says whether the request is signed in, so a signed-out browser learns
// that from a 200 and never sends the request that answers 401 (the browser logs those to the console itself).
// instanceAsk asks it with the given cookies and returns signed_in and the answer.
func (h *harness) instanceAsk(cookies ...*http.Cookie) (any, *httptest.ResponseRecorder) {
	h.t.Helper()
	rec := h.do("GET", "/api/instance", "", func(r *http.Request) {
		for _, c := range cookies {
			r.AddCookie(&http.Cookie{Name: c.Name, Value: c.Value})
		}
	})
	require.Equal(h.t, http.StatusOK, rec.Code)
	require.Equal(h.t, "private, no-store", rec.Header().Get("Cache-Control"), "a per-browser answer is never stored")
	return decode(h.t, rec)["signed_in"], rec
}

var marker = &http.Cookie{Name: markerName, Value: "1"}

// requireMarkerCleared checks that the answer clears the marker and leaves the session cookie alone: a stale
// request answering after a new sign-in must not sign that one out.
func requireMarkerCleared(t *testing.T, rec *httptest.ResponseRecorder, msg string) {
	t.Helper()
	requireBothMarkersCleared(t, rec, msg)
	require.Nil(t, cookieNamed(rec, cookieName), msg)
}

// requireBothMarkersCleared checks that the answer clears the marker under both names, whatever the scheme was, and
// that the __Host- clear has what the browser requires of that prefix (Secure, Path=/, no Domain) or it is ignored.
func requireBothMarkersCleared(t *testing.T, rec *httptest.ResponseRecorder, msg string) {
	t.Helper()
	for _, name := range []string{markerName, hostMarkerName} {
		m := cookieNamed(rec, name)
		require.NotNil(t, m, "%s: %s", msg, name)
		require.Equal(t, -1, m.MaxAge, "%s: %s", msg, name)
	}
	h := cookieNamed(rec, hostMarkerName)
	require.True(t, h.Secure, msg)
	require.Equal(t, "/", h.Path, msg)
	require.Empty(t, h.Domain, msg)
}

func TestInstanceSaysWhetherTheRequestIsSignedIn(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	in, rec := h.instanceAsk()
	require.Equal(t, false, in, "no cookie")
	require.Empty(t, rec.Result().Cookies(), "nothing to bring in line")

	in, rec = h.instanceAsk(&http.Cookie{Name: cookieName, Value: "forged"}, marker)
	require.Equal(t, false, in, "a cookie the server does not know")
	requireMarkerCleared(t, rec, "forged")

	in, rec = h.instanceAsk(marker)
	require.Equal(t, false, in, "a marker alone is only a hint")
	requireMarkerCleared(t, rec, "marker alone")

	sess := h.login()
	in, rec = h.instanceAsk(sess)
	require.Equal(t, true, in)
	m := cookieNamed(rec, markerName)
	require.NotNil(t, m, "a session made before the marker existed gets one")
	require.Equal(t, "1", m.Value)
	require.Equal(t, int(sessionTTL/time.Second), m.MaxAge)
	require.False(t, m.HttpOnly, "the app's script reads it")
	require.Equal(t, http.SameSiteLaxMode, m.SameSite)
	require.Equal(t, "/", m.Path)
	require.Nil(t, cookieNamed(rec, cookieName), "the session is not renewed within the hour")

	in, rec = h.instanceAsk(sess, marker)
	require.Equal(t, true, in)
	require.Empty(t, rec.Result().Cookies(), "both in line: nothing is sent")
}

// The marker is issued and cleared with the session cookie, with the same lifetime and rules.
func TestSessionMarkerGoesWithTheSessionCookie(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	rec := h.do("POST", "/api/auth/login", loginBody(testPass))
	require.Equal(t, http.StatusNoContent, rec.Code)
	sess, m := cookieNamed(rec, cookieName), cookieNamed(rec, markerName)
	require.NotNil(t, m)
	require.True(t, sess.HttpOnly)
	require.False(t, m.HttpOnly)
	for _, c := range []*http.Cookie{sess, m} {
		require.Equal(t, int(sessionTTL/time.Second), c.MaxAge, c.Name)
		require.Equal(t, "/", c.Path, c.Name)
		require.Equal(t, http.SameSiteLaxMode, c.SameSite, c.Name)
		require.False(t, c.Secure, c.Name)
	}

	rec = h.do("POST", "/api/auth/logout", "", withCookie(sess), withCookie(marker))
	require.Equal(t, http.StatusNoContent, rec.Code)
	for _, name := range []string{cookieName, markerName} {
		c := cookieNamed(rec, name)
		require.NotNil(t, c, name)
		require.Equal(t, -1, c.MaxAge, name)
	}
}

// Over https the marker is __Host- prefixed, so a bare kipple_signed_in set for the parent domain by a sibling
// subdomain (which the server's host-only clear can never reach) is not the marker: the app does not read it over
// https, and the server never takes it for a signed-in browser nor holds back the __Host- marker because of it. Like
// any marker it gets the clears (sessionOK, hasMarker, clearMarker): they remove a host-only one, and a parent-domain
// one outlives them unread.
func TestSessionMarkerOverHTTPSIsHostPrefixed(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	rec := h.do("POST", "/api/auth/login", loginBody(testPass), overScheme("https"))
	require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
	m := cookieNamed(rec, hostMarkerName)
	require.NotNil(t, m)
	require.Nil(t, cookieNamed(rec, markerName), "no bare marker over https, and none sent to clear")
	// What the browser requires of a __Host- cookie, or it drops it.
	require.True(t, m.Secure)
	require.Equal(t, "/", m.Path)
	require.Empty(t, m.Domain)
	require.False(t, m.HttpOnly, "the app's script reads it")
	sess := cookieNamed(rec, hostCookieName)

	parent := &http.Cookie{Name: markerName, Value: "1"} // the browser sends it without saying it is the parent domain's
	ask := func(cookies ...*http.Cookie) (any, *httptest.ResponseRecorder) {
		rec := h.do("GET", "/api/instance", "", overScheme("https"), func(r *http.Request) {
			for _, c := range cookies {
				r.AddCookie(&http.Cookie{Name: c.Name, Value: c.Value})
			}
		})
		require.Equal(t, http.StatusOK, rec.Code)
		return decode(t, rec)["signed_in"], rec
	}

	in, rec := ask(parent)
	require.Equal(t, false, in, "a bare marker does not make a browser signed in")
	requireMarkerCleared(t, rec, "a bare marker with no session gets the clears")

	in, rec = ask(sess, parent)
	require.Equal(t, true, in)
	set := cookieNamed(rec, hostMarkerName)
	require.NotNil(t, set, "a live session with only a bare marker still gets the __Host- one")
	require.Equal(t, int(sessionTTL/time.Second), set.MaxAge)
	bare := cookieNamed(rec, markerName)
	require.NotNil(t, bare, "the bare one is cleared as the __Host- one is set")
	require.Equal(t, -1, bare.MaxAge)

	in, rec = ask(&http.Cookie{Name: hostMarkerName, Value: "1"})
	require.Equal(t, false, in)
	requireMarkerCleared(t, rec, "our own marker with no session is cleared")
}

// overScheme makes a request as the app's fetch sends it over that scheme: TLS for https, Origin, fetch metadata and
// Accept.
func overScheme(scheme string) func(*http.Request) {
	return func(r *http.Request) {
		if scheme == "https" {
			r.TLS = &tls.ConnectionState{}
		}
		r.Header.Set("Accept", "application/json")
		r.Header.Set("Sec-Fetch-Mode", "cors")
		r.Header.Set("Sec-Fetch-Dest", "empty")
		r.Header.Set("Origin", scheme+"://"+r.Host)
	}
}

// The scheme the server sees can change while a browser holds a marker: a browser signed in over plain http (bare
// marker) reaches a server that now sees https (a trusted proxy or a public URL was added). It sends the bare marker
// there too, and every answer that sets or clears the marker clears that one as well.
func TestTheMarkerOfTheOtherSchemeIsCleared(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	rec := h.do("POST", "/api/auth/login", loginBody(testPass), overScheme("http"))
	require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
	old := cookieNamed(rec, markerName)
	require.NotNil(t, old)
	require.False(t, old.Secure)
	held := func(cookies ...*http.Cookie) func(*http.Request) {
		return func(r *http.Request) {
			for _, c := range cookies {
				r.AddCookie(&http.Cookie{Name: c.Name, Value: c.Value})
			}
		}
	}

	// Signing in again over https with the http-era marker: the __Host- one is set and the bare one cleared.
	rec = h.do("POST", "/api/auth/login", loginBody(testPass), overScheme("https"), held(old))
	require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
	require.NotNil(t, cookieNamed(rec, hostMarkerName))
	require.Equal(t, int(sessionTTL/time.Second), cookieNamed(rec, hostMarkerName).MaxAge)
	require.Equal(t, -1, cookieNamed(rec, markerName).MaxAge)
	sess := cookieNamed(rec, hostCookieName)
	require.NotNil(t, sess)

	// Signing out over https holding the http-era marker: both names are cleared, with the session cookie.
	rec = h.do("POST", "/api/auth/logout", "", overScheme("https"), held(sess, old))
	require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
	requireBothMarkersCleared(t, rec, "sign-out over https holding the http-era marker")
	require.Equal(t, -1, cookieNamed(rec, hostCookieName).MaxAge)

	// The http-era marker with the session gone, asked over https: cleared under both names.
	rec = h.do("GET", "/api/instance", "", overScheme("https"), held(old))
	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, false, decode(t, rec)["signed_in"])
	requireMarkerCleared(t, rec, "a stale http-era marker asked over https")
}

// A use after an hour renews the session, and the renewed cookie and the marker are sent together.
func TestInstanceRenewsTheSessionAndItsMarker(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	sess := h.login()
	h.clk.Advance(2 * time.Hour)
	in, rec := h.instanceAsk(sess, marker)
	require.Equal(t, true, in)
	renewed, m := cookieNamed(rec, cookieName), cookieNamed(rec, markerName)
	require.NotNil(t, renewed, "renewed")
	require.NotNil(t, m, "the marker is renewed with it")
	require.Equal(t, sess.Value, renewed.Value)
	require.Equal(t, int(sessionTTL/time.Second), renewed.MaxAge)
	require.Equal(t, int(sessionTTL/time.Second), m.MaxAge)
}

func TestInstanceAfterTheSessionEnds(t *testing.T) {
	t.Parallel()
	t.Run("expired", func(t *testing.T) {
		t.Parallel()
		h := newHarness(t)
		sess := h.login()
		h.clk.Advance(sessionTTL + time.Hour)
		in, rec := h.instanceAsk(sess, marker)
		require.Equal(t, false, in)
		requireMarkerCleared(t, rec, "expired")
	})
	t.Run("signed out", func(t *testing.T) {
		t.Parallel()
		h := newHarness(t)
		sess := h.login()
		require.Equal(t, http.StatusNoContent, h.do("POST", "/api/auth/logout", "", withCookie(sess)).Code)
		in, rec := h.instanceAsk(sess, marker) // a copy of the cookie, or a tab that missed the sign-out
		require.Equal(t, false, in)
		requireMarkerCleared(t, rec, "signed out")
	})
	t.Run("password changed elsewhere", func(t *testing.T) {
		t.Parallel()
		h := newHarness(t)
		here, other := h.login(), h.login()
		code, _, rec := h.api(here, "POST", "/api/account/password", jsonStr(map[string]string{"current": testPass, "new": "a different pass"}))
		require.Equal(t, http.StatusNoContent, code)
		here = cookieNamed(rec, cookieName)
		in, rec := h.instanceAsk(other, marker)
		require.Equal(t, false, in, "the change signs out every other session")
		requireMarkerCleared(t, rec, "revoked")
		in, _ = h.instanceAsk(here, marker)
		require.Equal(t, true, in, "the session that made the change stays")
	})
}

// The signed-in API brings the marker in line too: a 401 for a session that ended clears it.
func TestExpiredSessionAnswerClearsTheMarker(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	sess := h.login()
	h.clk.Advance(sessionTTL + time.Hour)
	rec := h.do("GET", "/api/bootstrap", "", withCookie(sess), withCookie(marker))
	require.Equal(t, http.StatusUnauthorized, rec.Code)
	requireMarkerCleared(t, rec, "expired")
}
