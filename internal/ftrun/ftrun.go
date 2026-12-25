// Package ftrun is the one place a full-text extraction of a stored item runs
// (design §4.3, §7.5). The ingest pool (internal/sched) and the on-demand
// endpoint (internal/api) both go through a shared Runner, so that
//
//   - one item is fetched once at a time: a caller that finds the item already
//     being extracted joins that run and reads its outcome;
//   - the per-article-host limit covers both paths together;
//   - the outcome is saved inside the run, before it is published to joiners,
//     so nobody sees a result that is not yet stored (and it is written once);
//   - a panic becomes a stored permanent error and a logged stack instead of a
//     crashed process. (The page itself is read in a process of its own.)
package ftrun

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"runtime/debug"
	"strings"
	"sync"
	"time"

	"github.com/WPTK/kipple/internal/extract"
	"github.com/WPTK/kipple/internal/fetch"
	"github.com/WPTK/kipple/internal/store"
)

// Extractor fetches and extracts one article page. *extract.Extractor
// implements it; tests substitute their own.
type Extractor interface {
	Extract(ctx context.Context, t extract.Target) (extract.Result, error)
}

const (
	defaultPerHost     = 2
	defaultSaveTimeout = 10 * time.Second
)

// ErrAborted is returned to a background caller whose context ended (shutdown)
// before the extraction finished, and to an on-demand caller whose context ended
// while it waited for the site's slot. Nothing was stored.
var ErrAborted = errors.New("ftrun: extraction aborted")

// Options configures New.
type Options struct {
	DB        *store.DB
	Extractor Extractor
	PerHost   int // concurrent extractions per article host, default 2
	Log       *slog.Logger
}

// Runner runs extractions. It is safe for concurrent use.
type Runner struct {
	db      *store.DB
	ext     Extractor
	log     *slog.Logger
	perHost int

	mu     sync.Mutex
	calls  map[int64]*call
	busy   map[string]int
	wake   chan struct{} // closed and replaced whenever a host slot frees
	saveTO time.Duration
}

// New builds a Runner.
func New(opt Options) *Runner {
	if opt.PerHost <= 0 {
		opt.PerHost = defaultPerHost
	}
	if opt.Log == nil {
		opt.Log = slog.Default()
	}
	return &Runner{
		db: opt.DB, ext: opt.Extractor, log: opt.Log, perHost: opt.PerHost,
		calls: map[int64]*call{}, busy: map[string]int{}, wake: make(chan struct{}), saveTO: defaultSaveTimeout,
	}
}

// Request is one extraction of a stored item.
type Request struct {
	Item store.FulltextItem
	// Now is the time stored as the attempt time (unix seconds).
	Now int64
	// Timeout is the most time the page's server has, counted from when the host
	// slot is free (extract.Target.Timeout). For a reader (Background false) it is
	// also the most time all the waits before and during the run take together:
	// for a run that someone else started, the site's slot, large feeds and other pages.
	Timeout time.Duration
	// Asked is when the reader asked, from which those waits are counted. Zero is now.
	Asked time.Time
	// Background marks an ingest extraction. It is dropped, not stored, when
	// ctx ends, and its save is guarded: it writes only while the item still
	// has Item.URL and full text is still on for it. Without it (the on-demand
	// endpoint) a wait ends after Timeout (an Outcome with a transient
	// Save.Error, not stored), and the one for the site's slot with ctx too; once
	// the slot is held the extraction is detached from ctx, and its save is
	// unconditional.
	Background bool
}

// Outcome is what one run stored.
type Outcome struct {
	Save store.FulltextSave
	// Written is whether a row was written (a guarded save can be refused).
	Written bool
	// Joined is true when this caller waited on a run started by someone else.
	Joined bool
	// Busy is true when a wait took too long: nothing was stored, and who joined need not wait all over again.
	Busy bool
}

type call struct {
	done chan struct{}
	out  Outcome
	err  error
}

// Run extracts req.Item and stores the outcome, or joins the run already in
// flight for the item. The returned error is a failed save (or ErrAborted, or
// ctx's error for a joiner that gave up waiting); an extraction failure is an
// Outcome whose Save carries the error.
func (r *Runner) Run(ctx context.Context, req Request) (Outcome, error) {
	id := req.Item.ID
	if req.Asked.IsZero() {
		req.Asked = time.Now()
	}
	r.mu.Lock()
	if c, ok := r.calls[id]; ok {
		r.mu.Unlock()
		var late <-chan time.Time
		if !req.Background {
			t := time.NewTimer(time.Until(req.Asked.Add(req.Timeout)))
			defer t.Stop()
			late = t.C
		}
		select {
		case <-c.done:
		case <-ctx.Done():
			return Outcome{}, ctx.Err()
		case <-late:
			return notNow("the page is still being read; try again"), nil
		}
		out := c.out
		out.Joined = true
		return out, c.err
	}
	c := &call{done: make(chan struct{})}
	r.calls[id] = c
	r.mu.Unlock()

	defer func() {
		// Also runs when lead panics past its own recover: waiters are released
		// and the id is not stuck.
		r.mu.Lock()
		delete(r.calls, id)
		r.mu.Unlock()
		close(c.done)
	}()
	c.out, c.err = r.lead(ctx, req)
	return c.out, c.err
}

// notNow is the outcome of a run that ended before anything was known of the page: nothing is stored.
func notNow(msg string) Outcome {
	return Outcome{Save: store.FulltextSave{Error: msg, ErrorTransient: true}, Busy: true}
}

func (r *Runner) lead(ctx context.Context, req Request) (Outcome, error) {
	it := req.Item
	host := HostKey(it.URL)
	work := ctx
	var wait time.Duration
	if req.Background {
		if err := r.acquire(ctx, host); err != nil {
			return Outcome{}, ErrAborted // shutdown
		}
	} else {
		// A reader's run waits for the site's slot on the reader's request, for at most its timeout, and
		// is detached only once it holds the slot: a reader who moved on drops out of the queue.
		until := req.Asked.Add(req.Timeout)
		actx, cancel := context.WithDeadline(ctx, until)
		err := r.acquire(actx, host)
		cancel()
		if err != nil {
			if ctx.Err() != nil {
				return Outcome{}, ErrAborted
			}
			return notNow("the site is busy with other pages; try again"), nil // it was never asked for
		}
		work = context.WithoutCancel(ctx)
		wait = max(time.Until(until), time.Millisecond)
	}
	// The slot spares the site, so it is given back once the page waits for something else.
	release := sync.OnceFunc(func() { r.release(host) })
	defer release()

	res, err := r.safeExtract(work, extract.Target{
		URL: it.URL, UserAgent: it.UserAgent, RetryUserAgent: it.RetryUserAgent,
		AllowPrivate: it.AllowPrivateNet, InsecureTLS: it.AllowInsecureTLS, NoHTTP2: it.NoHTTP2,
		FeedHost: r.feedHost(work, it), FeedID: it.FeedID, Timeout: req.Timeout, Wait: wait, Waits: release,
	})
	if errors.Is(err, extract.ErrBusy) {
		return notNow("Kipple is busy with other feeds and pages; try again"), nil
	}
	save := store.FulltextSave{HTML: res.HTML, Text: res.Text, WordCount: res.WordCount, ImageURL: res.ImageURL, SourceURL: res.SourceURL}
	if err != nil {
		if req.Background && ctx.Err() != nil {
			return Outcome{}, ErrAborted // shutdown, not the page's fault
		}
		var ee *extract.Error
		var pe *panicError
		switch {
		case errors.As(err, &ee):
			save = store.FulltextSave{Error: ee.Msg, ErrorTransient: ee.Transient}
		case errors.As(err, &pe):
			r.log.Error("ftrun: extraction panicked", "item", it.ID, "url", it.URL, "panic", pe.val, "stack", string(pe.stack))
			save = store.FulltextSave{Error: "the page could not be processed"}
		case errors.Is(err, context.DeadlineExceeded):
			save = store.FulltextSave{Error: "extraction timed out", ErrorTransient: true}
		default:
			r.log.Error("ftrun: extraction failed", "item", it.ID, "err", err)
			save = store.FulltextSave{Error: "extraction failed", ErrorTransient: true}
		}
	}

	sctx, scancel := context.WithTimeout(context.WithoutCancel(ctx), r.saveTO)
	defer scancel()
	out := Outcome{Save: save}
	if req.Background {
		out.Written, err = r.db.SaveFulltextIfURL(sctx, it.ID, it.URL, req.Now, save)
	} else {
		err = r.db.SaveFulltext(sctx, it.ID, req.Now, save)
		out.Written = err == nil
	}
	return out, err
}

// feedHost is the host of the item's feed, the only host the feed's network
// exceptions (allow_private_net, allow_insecure_tls) apply to during the
// extraction. It is looked up only when the feed has one; "" (none, or a failed
// lookup) keeps every request on the guarded transport.
func (r *Runner) feedHost(ctx context.Context, it store.FulltextItem) string {
	if !it.AllowPrivateNet && !it.AllowInsecureTLS {
		return ""
	}
	snap, ok, err := r.db.FeedSnapshot(ctx, r.db.FetchSettings(ctx), it.FeedID)
	if err != nil || !ok {
		if err != nil {
			r.log.Warn("ftrun: feed host lookup; the feed's network exceptions are not used", "item", it.ID, "err", err)
		}
		return ""
	}
	return snap.Host
}

type panicError struct {
	val   any
	stack []byte
}

func (e *panicError) Error() string { return fmt.Sprintf("extraction panicked: %v", e.val) }

// safeExtract is Extract with a panic turned into an error.
func (r *Runner) safeExtract(ctx context.Context, t extract.Target) (res extract.Result, err error) {
	defer func() {
		if v := recover(); v != nil {
			res, err = extract.Result{}, &panicError{val: v, stack: debug.Stack()}
		}
	}()
	return r.ext.Extract(ctx, t)
}

// HostKey is the per-article-site limit key of an article URL: the site the
// host belongs to (fetch.SiteKey), not the host name and port, so one
// publisher's links share one limit however many names they use. The ingest
// queue in internal/sched groups by the same key, so the two limits cannot drift.
func HostKey(raw string) string {
	if u, err := url.Parse(raw); err == nil && u.Hostname() != "" {
		// A copy: the key is a piece of the address, and a piece keeps all of the address in memory, which a
		// hostile document makes a quarter megabyte or more, for as long as the key is kept.
		return strings.Clone(fetch.SiteKey(u.Hostname()))
	}
	return "?"
}

// acquire waits for one of the host's slots.
func (r *Runner) acquire(ctx context.Context, host string) error {
	for {
		r.mu.Lock()
		if r.busy[host] < r.perHost {
			r.busy[host]++
			r.mu.Unlock()
			return nil
		}
		ch := r.wake
		r.mu.Unlock()
		select {
		case <-ch:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (r *Runner) release(host string) {
	r.mu.Lock()
	if r.busy[host]--; r.busy[host] <= 0 {
		delete(r.busy, host)
	}
	close(r.wake)
	r.wake = make(chan struct{})
	r.mu.Unlock()
}

// InFlight reports whether a run for the item is registered, so a caller (and a
// test) can tell that a later Run for it would join rather than lead.
func (r *Runner) InFlight(id int64) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	_, ok := r.calls[id]
	return ok
}
