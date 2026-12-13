package main

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/favicon"
	"github.com/WPTK/kipple/internal/maint"
	"github.com/WPTK/kipple/internal/sched"
	"github.com/WPTK/kipple/internal/store"
)

func shrinkBudget(t *testing.T) {
	t.Helper()
	oldT, oldR, oldH, oldS, oldC := shutdownTotal, closeReserve, httpDrainMax, schedDrainMax, closeMax
	oldSR, oldMF := storeCloseReserve, maintFloor
	t.Cleanup(func() {
		shutdownTotal, closeReserve, httpDrainMax, schedDrainMax, closeMax = oldT, oldR, oldH, oldS, oldC
		storeCloseReserve, maintFloor = oldSR, oldMF
	})
	// Scaled from 25 s / 5 s / 10 s / 15 s / 3 s / 1 s: the stage maxima alone add
	// up to more than the total, as in production.
	shutdownTotal, closeReserve, httpDrainMax, schedDrainMax = 1000*time.Millisecond, 200*time.Millisecond, 400*time.Millisecond, 600*time.Millisecond
	storeCloseReserve, maintFloor = 120*time.Millisecond, 40*time.Millisecond
}

// Every stage hanging still ends inside the one budget: the stages by the
// deadline less the close reserve, the deferred closes by the deadline. Even
// then maintenance gets its floor to stop, and the hanging UI API and image
// cache closes leave the store's close its own reserve.
func TestShutdownFitsOneBudgetWhenEveryStageHangs(t *testing.T) {
	shrinkBudget(t)
	quiet := slog.New(slog.NewTextHandler(io.Discard, nil))
	hang := make(chan struct{})
	t.Cleanup(func() { close(hang) })
	var budget shutdownBudget
	var cut atomic.Bool
	var maintStartNs atomic.Int64 // written by the hung maintenance goroutine
	start := time.Now()
	err := runShutdown(&budget, shutdownSteps{
		stopWork:  func() {},
		drainHTTP: func(ctx context.Context) error { <-ctx.Done(); return ctx.Err() },
		cutHTTP:   func() { cut.Store(true) },
		stopped:   make(chan struct{}),                                          // the scheduler never drains
		stopMaint: func() { maintStartNs.Store(time.Now().UnixNano()); <-hang }, // maintenance never stops
	}, quiet)
	stages := time.Since(start)
	require.ErrorIs(t, err, context.DeadlineExceeded)
	require.True(t, cut.Load(), "a drain that ran out cuts the connections")
	require.Less(t, stages, shutdownTotal-storeCloseReserve+80*time.Millisecond, "the stages leave the store's reserve")
	require.NotZero(t, maintStartNs.Load())
	require.GreaterOrEqual(t, time.Since(time.Unix(0, maintStartNs.Load())), maintFloor-10*time.Millisecond, "maintenance got its floor, not a zero wait")

	closeWithin(&budget, quiet, "closing the UI API", storeCloseReserve, func() error { <-hang; return nil })
	closeWithin(&budget, quiet, "closing image cache", storeCloseReserve, func() error { <-hang; return nil })
	storeStart := time.Now()
	closeWithin(&budget, quiet, "closing store", 0, func() error { <-hang; return nil })
	require.GreaterOrEqual(t, time.Since(storeStart), storeCloseReserve-30*time.Millisecond, "the store's close still had its reserve")
	require.Less(t, time.Since(start), shutdownTotal+80*time.Millisecond, "the whole shutdown fits the budget")

	// A close that finishes in time has its error logged.
	var logged atomic.Bool
	closeWithin(&shutdownBudget{}, slog.New(slog.NewTextHandler(writerFunc(func(p []byte) { logged.Store(true) }), nil)), "x", 0,
		func() error { return errors.New("boom") })
	require.True(t, logged.Load())
}

type writerFunc func([]byte)

func (f writerFunc) Write(p []byte) (int, error) { f(p); return len(p), nil }

func TestShutdownBudgetLeft(t *testing.T) {
	var b shutdownBudget
	require.Equal(t, 7*time.Second, b.left(time.Second, 7*time.Second), "not started: the stage maximum")
	shutdownTotalWas := shutdownTotal
	t.Cleanup(func() { shutdownTotal = shutdownTotalWas })
	shutdownTotal = 25 * time.Second
	b.start()
	require.LessOrEqual(t, b.left(5*time.Second, 30*time.Second), 20*time.Second)
	require.Equal(t, 10*time.Second, b.left(5*time.Second, 10*time.Second))
	require.Zero(t, b.left(26*time.Second, time.Second), "never negative")
}

// A setup failure after the store is open returns with no scheduler or
// maintenance running: they start only once every handler is built.
func TestRunServeStartsNothingWhenSetupFails(t *testing.T) {
	oldH, oldS, oldLog := newWebHandler, startBackground, slog.Default()
	t.Cleanup(func() { newWebHandler, startBackground = oldH, oldS; slog.SetDefault(oldLog) })
	started := false
	startBackground = func(*sched.Scheduler, *maint.Maint, *favicon.Finder) { started = true }
	newWebHandler = func(func() string) (http.Handler, error) { return nil, errors.New("no dist") }

	opts, _ := serveSetup(t, "127.0.0.1:0")
	err := runServe(opts)
	require.ErrorContains(t, err, "web: no dist")
	require.False(t, started, "nothing was started, so nothing is left running")
}

// serveSetup is the options of a runServe test: a fresh data directory, the listen address addr, and a fake
// time.Local (fakeLocalZone, starting as UTC) that runServe sets instead of the real one (issue #165). Call it
// before starting anything. A test that wants an account or a time zone stored first opens the database in
// opts.Data with openDir (the directory exists already).
func serveSetup(t *testing.T, addr string) (serveOptions, *fakeZone) {
	t.Helper()
	z := fakeLocalZone(t, time.UTC)
	dir := filepath.Join(t.TempDir(), "data")
	require.NoError(t, os.MkdirAll(dir, 0o700))
	return serveOptions{Listen: addr, Data: dir}, z
}

// runServe started and stopped again and again on one data directory, each time
// while a client holds an idle keep-alive connection to it, leaves nothing
// running when it returns (no serve, scheduler, maintenance or connection
// goroutine) and sets the zone only on the first start: a goroutine left
// behind, or a repeated write of time.Local, is what raced in issue #165.
// Deterministic: no -race needed.
func TestRunServeStartStopLeavesNothingRunning(t *testing.T) {
	oldH, oldSig, oldListen, oldLog := newWebHandler, stopSignals, listenTCP, slog.Default()
	t.Cleanup(func() { newWebHandler, stopSignals, listenTCP = oldH, oldSig, oldListen; slog.SetDefault(oldLog) })
	newWebHandler = func(func() string) (http.Handler, error) { return http.NotFoundHandler(), nil }
	opts, z := serveSetup(t, "127.0.0.1:0")
	db := openDir(t, opts.Data)
	require.NoError(t, db.SetSettings(context.Background(), map[string]any{store.SettingTZ: "America/New_York"})) // not the fake's UTC: the first start applies it
	require.NoError(t, db.Close())

	for range 3 {
		ctx, cancel := context.WithCancel(context.Background())
		stopSignals = func() (context.Context, context.CancelFunc) { return ctx, cancel }
		lns := make(chan net.Listener, 1)
		listenTCP = func(string) (net.Listener, error) {
			ln, err := net.Listen("tcp", "127.0.0.1:0")
			if err == nil {
				lns <- ln
			}
			return ln, err
		}
		done := make(chan error, 1)
		go func() { done <- runServe(opts) }()
		var ln net.Listener
		select {
		case ln = <-lns:
		case err := <-done:
			t.Fatalf("runServe returned before listening: %v", err)
		case <-time.After(10 * time.Second):
			t.Fatal("runServe did not listen")
		}

		// One request on a keep-alive connection, which then idles in the pool.
		tr := &http.Transport{Proxy: nil}
		resp, err := (&http.Client{Transport: tr}).Get("http://" + ln.Addr().String() + "/healthz")
		require.NoError(t, err)
		_, _ = io.Copy(io.Discard, resp.Body)
		require.NoError(t, resp.Body.Close())
		require.Equal(t, http.StatusOK, resp.StatusCode)

		cancel() // the stop signal
		select {
		case err := <-done:
			require.NoError(t, err, "a signalled stop is a clean exit")
		case <-time.After(30 * time.Second):
			t.Fatal("runServe did not stop")
		}
		require.Equal(t, "America/New_York", z.loc.String(), "the time zone setting is applied")
		require.Equal(t, 1, z.writes, "only the first start wrote time.Local: the zone was unchanged after it")
		// Shutdown closed the server's side of the idle connection; the client's
		// side goes too, and then nothing at all may be left running.
		tr.CloseIdleConnections()
		requireQuiet(t)
	}
}

// The favicon finder starts with the scheduler and, on any return from
// runServe after it started (here the listener fails), has stopped before the
// store closed: the deferred Stop and the budgeted stopAll both join it.
func TestRunServeStopsTheFaviconFinder(t *testing.T) {
	oldH, oldS, oldLog := newWebHandler, startBackground, slog.Default()
	t.Cleanup(func() { newWebHandler, startBackground = oldH, oldS; slog.SetDefault(oldLog) })
	newWebHandler = func(func() string) (http.Handler, error) { return http.NotFoundHandler(), nil }
	var finder *favicon.Finder
	startBackground = func(s *sched.Scheduler, m *maint.Maint, icons *favicon.Finder) {
		oldS(s, m, icons)
		finder = icons
	}
	taken, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { _ = taken.Close() })

	opts, _ := serveSetup(t, taken.Addr().String())
	db := openDir(t, opts.Data)
	makeAccount(t, db) // the background work starts only with an account
	require.NoError(t, db.Close())
	err = runServe(opts)
	require.Error(t, err, "the address is taken")
	require.NotNil(t, finder, "it was started")
	select {
	case <-finder.Done():
	default:
		t.Fatal("the favicon finder is still running after runServe returned")
	}
}

// Nothing fetches before an account exists: an unclaimed Kipple starts no
// scheduler, maintenance or favicon finder, and the claim that creates the
// account starts them, once. It also stops cleanly without ever having claimed.
func TestRunServeStartsTheBackgroundOnlyAfterTheClaim(t *testing.T) {
	oldH, oldSig, oldListen, oldBG, oldLog := newWebHandler, stopSignals, listenTCP, startBackground, slog.Default()
	t.Cleanup(func() {
		newWebHandler, stopSignals, listenTCP, startBackground = oldH, oldSig, oldListen, oldBG
		slog.SetDefault(oldLog)
	})
	newWebHandler = func(func() string) (http.Handler, error) { return http.NotFoundHandler(), nil }
	var started atomic.Int32
	startBackground = func(*sched.Scheduler, *maint.Maint, *favicon.Finder) { started.Add(1) }
	ctx, cancel := context.WithCancel(context.Background())
	stopSignals = func() (context.Context, context.CancelFunc) { return ctx, cancel }
	lns := make(chan net.Listener, 1)
	listenTCP = func(string) (net.Listener, error) {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err == nil {
			lns <- ln
		}
		return ln, err
	}
	opts, _ := serveSetup(t, "127.0.0.1:0")
	done := make(chan error, 1)
	go func() { done <- runServe(opts) }()
	var ln net.Listener
	select {
	case ln = <-lns:
	case err := <-done:
		t.Fatalf("runServe returned before listening: %v", err)
	case <-time.After(10 * time.Second):
		t.Fatal("runServe did not listen")
	}
	base := "http://" + ln.Addr().String()
	tr := &http.Transport{Proxy: nil}
	t.Cleanup(tr.CloseIdleConnections)
	cl := &http.Client{Transport: tr}
	post := func(path, body string) *http.Response {
		req, err := http.NewRequest("POST", base+path, strings.NewReader(body))
		require.NoError(t, err)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		req.Header.Set("X-Kipple-Client", "web")
		resp, err := cl.Do(req)
		require.NoError(t, err)
		_, _ = io.Copy(io.Discard, resp.Body)
		require.NoError(t, resp.Body.Close())
		return resp
	}

	resp, err := cl.Get(base + "/healthz")
	require.NoError(t, err)
	_ = resp.Body.Close()
	require.Equal(t, http.StatusOK, resp.StatusCode)
	require.Equal(t, http.StatusConflict, post("/api/auth/login", `{"username":"a","password":"b"}`).StatusCode, "setup_required while unclaimed")
	// The Reader API has no credentials to match, whatever a client sends.
	for _, path := range []string{"/api/greader.php/reader/api/0/user-info", "/api/greader.php/reader/api/0/subscription/list?output=json"} {
		resp, err := cl.Get(base + path)
		require.NoError(t, err)
		_ = resp.Body.Close()
		require.Equal(t, http.StatusUnauthorized, resp.StatusCode, path)
	}
	require.Equal(t, http.StatusUnauthorized, post("/api/greader.php/accounts/ClientLogin", "Email=a&Passwd=b").StatusCode)
	require.Zero(t, started.Load(), "nothing starts before the claim")

	claim := post("/api/setup/account", `{"username":"owner","password":"web-pw-123"}`)
	require.Equal(t, http.StatusCreated, claim.StatusCode)
	require.EqualValues(t, 1, started.Load(), "the claim starts the background work")
	require.Equal(t, http.StatusNotFound, post("/api/setup/account", `{"username":"x","password":"web-pw-456"}`).StatusCode, "no second claim")
	require.EqualValues(t, 1, started.Load(), "and only once")

	cancel()
	select {
	case err := <-done:
		require.NoError(t, err)
	case <-time.After(30 * time.Second):
		t.Fatal("runServe did not stop")
	}
}
