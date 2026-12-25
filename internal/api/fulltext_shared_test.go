package api

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/extract"
	"github.com/WPTK/kipple/internal/fetch"
	"github.com/WPTK/kipple/internal/ftrun"
	"github.com/WPTK/kipple/internal/sched"
)

type gatedExtractor struct {
	calls   atomic.Int32
	started chan struct{}
	gate    chan struct{}
}

func (e *gatedExtractor) Extract(ctx context.Context, t extract.Target) (extract.Result, error) {
	if e.calls.Add(1) == 1 {
		close(e.started)
	}
	select {
	case <-e.gate:
	case <-ctx.Done():
		return extract.Result{}, ctx.Err()
	}
	return extract.Result{HTML: "<p>full text</p>", Text: "full text", WordCount: 2, SourceURL: t.URL}, nil
}

// Opening an item while the ingest pool is extracting it joins that run: the
// page is fetched once, and the response carries the stored text.
func TestOpeningAnItemTheIngestPoolIsExtractingJoinsTheRun(t *testing.T) {
	t.Parallel()
	feedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/rss+xml")
		fmt.Fprint(w, `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title><link>https://ex.com/</link>`+
			`<item><guid>g1</guid><title>I1</title><link>https://art.test/a</link></item></channel></rss>`)
	}))
	t.Cleanup(feedSrv.Close)

	ext := &gatedExtractor{started: make(chan struct{}), gate: make(chan struct{})}
	var real *sched.Scheduler
	h := newHarness(t, func(o *Options) {
		runner := ftrun.New(ftrun.Options{DB: o.DB, Extractor: ext, Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
		real = sched.New(o.DB, fetch.NewClient(fetch.ClientOptions{}), o.Hub, nil,
			slog.New(slog.NewTextHandler(io.Discard, nil)), sched.Options{Runner: runner, Tick: time.Hour})
		real.Start()
		o.Sched = real
		o.Runner = runner
	})
	t.Cleanup(func() {
		real.Stop()
		<-real.Stopped()
	})
	c := h.login()
	fid := h.storeFeed(feedSrv.URL)
	h.exec("UPDATE feeds SET fulltext = 1, allow_private_net = 1 WHERE id = ?", fid)
	code, _, _ := h.api(c, "POST", fmt.Sprintf("/api/feeds/%d/refresh", fid), "")
	require.Equal(t, 200, code)
	select {
	case <-ext.started:
	case <-time.After(10 * time.Second):
		t.Fatal("the pool never started extracting")
	}
	item := h.count("SELECT id FROM items WHERE feed_id = ?", fid)

	type reply struct {
		code int
		body map[string]any
	}
	got := make(chan reply, 1)
	go func() {
		code, body, _ := h.api(c, "POST", fmt.Sprintf("/api/items/%d/fulltext", item), "")
		got <- reply{code, body}
	}()
	time.Sleep(200 * time.Millisecond) // the request is now waiting on the pool's run
	close(ext.gate)
	select {
	case r := <-got:
		require.Equal(t, 200, r.code)
		require.Equal(t, "ok", r.body["status"])
		require.Contains(t, r.body["content_html"], "full text")
	case <-time.After(10 * time.Second):
		t.Fatal("the request did not finish")
	}
	require.EqualValues(t, 1, ext.calls.Load(), "one fetch for the pool and the endpoint together")
	require.Equal(t, 1, h.count("SELECT count(*) FROM item_fulltext WHERE item_id = ? AND content_html IS NOT NULL", item))
}

// A reader's request that times out waiting for a busy site's slot stores
// nothing, so it is answered as an error the client can show and retry, not as
// a 200 that leaves the article as it was without saying why.
func TestFulltextSlotWaitTimeoutIs503AndStoresNothing(t *testing.T) {
	t.Parallel()
	ext := &gatedExtractor{started: make(chan struct{}), gate: make(chan struct{})}
	var runner *ftrun.Runner
	h := newHarness(t, func(o *Options) {
		runner = ftrun.New(ftrun.Options{DB: o.DB, Extractor: ext, PerHost: 1, Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
		o.Runner = runner
		o.ExtractBudget = 200 * time.Millisecond
	})
	c := h.login()
	feed := h.addFeed("FT", 0)
	h.exec("UPDATE feeds SET fulltext = 1 WHERE id = ?", feed)
	busy := h.addItem(feed, seedItem{Text: "teaser"})
	item := h.addItem(feed, seedItem{Text: "teaser"})
	h.exec("UPDATE items SET url = 'https://art.test/a' WHERE id = ?", busy)
	h.exec("UPDATE items SET url = 'https://art.test/b' WHERE id = ?", item)

	// A pool run holds the site's only slot.
	it, found, err := h.db.GetFulltextItem(context.Background(), busy)
	require.NoError(t, err)
	require.True(t, found)
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = runner.Run(context.Background(), ftrun.Request{Item: it, Now: time.Now().Unix(), Timeout: time.Minute, Background: true})
	}()
	t.Cleanup(func() {
		close(ext.gate)
		<-done
	})
	select {
	case <-ext.started:
	case <-time.After(10 * time.Second):
		t.Fatal("the pool run never started")
	}

	code, body, rec := h.api(c, "POST", fmt.Sprintf("/api/items/%d/fulltext", item), "")
	require.Equal(t, http.StatusServiceUnavailable, code)
	require.Equal(t, "busy", body["error"])
	require.NotEmpty(t, body["message"])
	require.NotEmpty(t, rec.Header().Get("Retry-After"))
	require.Equal(t, 0, h.count("SELECT count(*) FROM item_fulltext WHERE item_id = ?", item))
}

// A Show web page tap whose wait for a busy site's slot times out has still
// stored the choice, so it keeps its 200, with status "error" and nothing stored
// for the page.
func TestFulltextChoiceWhoseSlotWaitTimesOutIs200Error(t *testing.T) {
	t.Parallel()
	ext := &gatedExtractor{started: make(chan struct{}), gate: make(chan struct{})}
	var runner *ftrun.Runner
	h := newHarness(t, func(o *Options) {
		runner = ftrun.New(ftrun.Options{DB: o.DB, Extractor: ext, PerHost: 1, Log: slog.New(slog.NewTextHandler(io.Discard, nil))})
		o.Runner = runner
		o.ExtractBudget = 200 * time.Millisecond
	})
	c := h.login()
	feed := h.addFeed("FT", 0)
	busy := h.addItem(feed, seedItem{Text: "teaser"})
	item := h.addItem(feed, seedItem{Text: "teaser"})
	h.exec("UPDATE items SET url = 'https://art.test/a', fulltext_mode = 1 WHERE id = ?", busy)
	h.exec("UPDATE items SET url = 'https://art.test/b' WHERE id = ?", item)

	// A pool run holds the site's only slot.
	it, found, err := h.db.GetFulltextItem(context.Background(), busy)
	require.NoError(t, err)
	require.True(t, found)
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = runner.Run(context.Background(), ftrun.Request{Item: it, Now: time.Now().Unix(), Timeout: time.Minute, Background: true})
	}()
	t.Cleanup(func() {
		close(ext.gate)
		<-done
	})
	select {
	case <-ext.started:
	case <-time.After(10 * time.Second):
		t.Fatal("the pool run never started")
	}

	code, body, _ := h.api(c, "POST", fmt.Sprintf("/api/items/%d/fulltext", item), `{"mode":1}`)
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, "error", body["status"])
	require.NotEmpty(t, body["error"])
	require.Equal(t, 1, h.count("SELECT fulltext_mode FROM items WHERE id = ?", item), "the choice is stored")
	require.Equal(t, 0, h.count("SELECT count(*) FROM item_fulltext WHERE item_id = ?", item))
}

// Two devices that open an article while large feeds are read are both told so once the wait is over: the second does not
// wait all over again, nor is the page asked for once more. Not parallel: it takes every large document's turn.
func TestFulltextJoinedWaitThatTimesOutIsNotRunAgain(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var hits atomic.Int32
		h := newHarness(t, func(o *Options) {
			o.ExtractBudget = 2 * time.Second
			o.Guard = served(func(w http.ResponseWriter, r *http.Request) {
				hits.Add(1)
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				_, _ = io.WriteString(w, ftArticle("<!--"+strings.Repeat("x", 1<<20)+"-->"))
			})
		})
		c := h.login()
		feed := h.addFeed("FT", 0)
		h.exec("UPDATE feeds SET fulltext = 1 WHERE id = ?", feed)
		item := h.addItem(feed, seedItem{Text: "teaser"})
		h.exec("UPDATE items SET url = 'https://art.test/a' WHERE id = ?", item)
		done, err := fetch.Turn(t.Context(), 1<<20, false)
		require.NoError(t, err)
		defer done()

		asked := time.Now()
		codes := make(chan int, 2)
		ask := func() {
			code, _, _ := h.api(c, "POST", fmt.Sprintf("/api/items/%d/fulltext", item), "")
			codes <- code
		}
		go ask()
		time.Sleep(200 * time.Millisecond) // so the first gives up while the second still waits for it
		require.EqualValues(t, 1, hits.Load())
		go ask()
		require.Equal(t, http.StatusServiceUnavailable, <-codes)
		require.Equal(t, http.StatusServiceUnavailable, <-codes)
		require.Equal(t, 2*time.Second, time.Since(asked), "both once the first wait is over")
		require.EqualValues(t, 1, hits.Load())
		require.Equal(t, 0, h.count("SELECT count(*) FROM item_fulltext WHERE item_id = ?", item))
	})
}
