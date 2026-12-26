package sched

import (
	"context"
	"errors"
	"fmt"
	"math"
	"runtime/debug"
	"time"

	"github.com/WPTK/kipple/internal/feedurl"
	"github.com/WPTK/kipple/internal/fetch"
	"github.com/WPTK/kipple/internal/store"
)

const commitTimeout = 10 * time.Second

// commitCtx is a fresh commit context, detached from the fetch context.
func (s *Scheduler) commitCtx() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(s.fetchCtx), s.opt.CommitTimeout)
}

// commitFetch runs the item commit with a per-chunk budget of CommitTimeout.
func (s *Scheduler) commitFetch(ctx context.Context, res *fetch.Result) (store.CommitInfo, error) {
	if s.commitFetchFn != nil {
		return s.commitFetchFn(ctx, res, s.opt.CommitTimeout)
	}
	return s.db.CommitFetchTimeout(ctx, res, s.opt.CommitTimeout)
}

// trim runs one trim job: gated batches (each with its own CommitTimeout) until the
// feed is within its cap or the job's budget, one CommitTimeout, is spent. It stops
// between batches at shutdown. more reports that it stopped with work left.
func (s *Scheduler) trim(feedID int64) (n int64, more bool, err error) {
	b := store.TrimBudget{Total: s.opt.CommitTimeout, PerBatch: s.opt.CommitTimeout}
	if s.trimFn != nil {
		return s.trimFn(s.fetchCtx, feedID, b)
	}
	return s.db.TrimOnlyBudget(s.fetchCtx, feedID, fetch.TriggerRetention, b)
}

// trimRequeueDelay is how long the dispatcher waits before queueing the trim job
// that continues an unfinished trim, so a large backlog is worked off in steps
// that leave the workers and the writer to other jobs in between, never in a hot
// loop. A variable so tests can shorten it.
var trimRequeueDelay = time.Second

// worker ranges over the job queue until Stop closes it (design §4.3). It holds
// no transaction across a network call or a channel send.
func (s *Scheduler) worker() {
	for f := range s.jobs {
		s.doneCh <- s.exec(f)
	}
	s.doneCh <- result{exit: true}
}

// answeredByFeedHost reports whether the response that ended a fetch came from the feed's own
// host: there was no redirect, or the last one led back to it. The last hop is read rather than
// Result.FinalURL, which is reset to the feed's own address when the redirect target is over-long.
func answeredByFeedHost(hops []fetch.Hop, host string) bool {
	if len(hops) == 0 {
		return true
	}
	// The host is derived as feeds.host is (feedurl.Host), so both sides are spelled the same way.
	h, err := feedurl.Host(hops[len(hops)-1].To)
	return err == nil && h == host
}

func (s *Scheduler) exec(f *flight) (out result) {
	out = result{feedID: f.snap.ID, host: f.snap.Host, trigger: f.snap.Trigger}
	// A panic anywhere in the job (a parser bug on a hostile feed, a store bug)
	// must not take the server down: it becomes an error result, so the worker
	// still reports on doneCh and the dispatcher's counters stay balanced.
	phase := phaseFetch
	defer func() {
		if v := recover(); v != nil {
			out = s.recovered(f, v, debug.Stack(), phase, out)
		}
	}()
	if s.fetchCtx.Err() != nil {
		out.cancelled = true
		return out
	}

	switch f.kind {
	case kindSkip:
		cctx, cancel := s.commitCtx()
		defer cancel()
		note := fmt.Sprintf("skipped: host retry-after until %s", f.snap.HostUntil.UTC().Format(time.RFC3339))
		out.outcome, out.hostUntil = fetch.OutcomeSkipped, f.snap.HostUntil
		if err := s.db.CommitSkip(cctx, f.snap, note); err != nil {
			s.log.Error("sched: write skip row", "feed", f.snap.ID, "err", err)
			out.errMsg = err.Error()
		}
	case kindTrim:
		out.outcome = fetch.OutcomeTrimOnly
		n, more, err := s.trim(f.snap.ID)
		if err != nil && errors.Is(err, context.Canceled) && s.fetchCtx.Err() != nil {
			err = nil // shutdown between batches: what committed stays, the rest waits for a later trim
		}
		if err != nil {
			s.log.Error("sched: trim", "feed", f.snap.ID, "err", err)
			out.outcome, out.errClass, out.errMsg = fetch.OutcomeError, "internal", err.Error()
		}
		out.trimmed, out.trimPending = n, more && err == nil
	default:
		fetchFn := s.client.Fetch
		if s.fetchFn != nil {
			fetchFn = s.fetchFn
		}
		booked := s.bookNext(f.snap)
		res := fetchFn(s.fetchCtx, f.snap, s.clk.Now())
		defer res.Done()
		if res.Cancelled {
			s.unbookNext(f.snap, booked)
			out.cancelled = true
			return out
		}
		// The schedule uses the host deadline the snapshot was started with
		// (Snap.HostUntil). A Retry-After a sibling feed learns while this fetch
		// is in flight is intentionally not applied here: tick skips held hosts,
		// so this feed simply waits out the deadline when it next comes due.
		// Extraction happens after the commit, in the background pool (design
		// §4.3): only the candidates and the fetch_log notes are chosen here.
		cand := s.pickFulltext(s.fetchCtx, res)
		res.Schedule(s.clk.Now(), s.opt.Rand)
		out.outcome, out.status = res.Outcome, res.Status
		out.errClass, out.errMsg = res.ErrClass, res.ErrMsg
		out.nextFetch = res.NextFetchAt
		// A Retry-After holds the host that sent it. When redirects ended on another
		// host, the feed's own host asked for nothing: only this feed waits (Schedule
		// put the wait in its next_fetch_at) and the host's other feeds go on.
		if answeredByFeedHost(res.Hops, f.snap.Host) {
			out.retry = res.RetryAfter
		}

		// A completed fetch commits even when shutdown starts now: the commit
		// context is detached from the fetch context. CommitFetch bounds each
		// chunk itself (store.CommitFetch: ctx carries no deadline), so a feed
		// committed in several chunks gets a full CommitTimeout per chunk rather
		// than one shared window. The small follow-up writes get their own
		// bounded context, started after the item commit.
		var err error
		phase = phaseCommit
		if s.failCommit != nil {
			err = s.failCommit(f.snap.ID)
		} else if res.Discovered != "" {
			// The URL was a page that links a feed: the commit makes the link the feed's URL, due at
			// once, and the dispatcher wakes a tick, so the feed is fetched through the normal path
			// (that host's per-host limit and Retry-After hold apply).
			cctx, cancel := s.commitCtx()
			defer cancel()
			ci, cerr := s.db.CommitDiscovered(cctx, res)
			err = cerr
			if cerr == nil {
				phase = phaseCommitted
				out.migrated, out.discovered, out.mergedInto = ci.Migrated, ci.Migrated, ci.MergedInto
				out.nextFetch = time.Time{}
			}
		} else if res.Success() {
			if len(cand) > 0 {
				// The commit marks these pending as it inserts them, so a Reader
				// client never sees one before its hold starts.
				res.HoldUIDs = make(map[string]bool, len(cand))
				for _, p := range cand {
					res.HoldUIDs[p.uid] = true
				}
			}
			ci, cerr := s.commitFetch(context.WithoutCancel(s.fetchCtx), res)
			err = cerr
			out.newIDs, out.updated, out.trimmed, out.newItems = ci.NewIDs, ci.Updated, ci.Trimmed, ci.New
			out.migrated, out.retitled = ci.Migrated, ci.Retitled
			out.mutedIDs, out.muted = ci.MutedIDs, ci.Muted
			out.trimPending = ci.TrimPending && cerr == nil
			if cerr == nil {
				phase = phaseCommitted
				if s.afterCommit != nil {
					s.afterCommit(f.snap.ID)
				}
				// ci.Held is what really committed: empty for a stale fetch, the
				// early chunks for a large one cut short by a URL edit.
				s.queueFulltext(f.snap.ID, cand, ci.Held)
			} else {
				s.db.ClearFulltextPending(heldIDs(ci.Held)...) // left to on-demand, as before
			}
			if res.UAFallbackWorked && !f.snap.UAFallback && cerr == nil && !ci.Stale {
				cctx, cancel := s.commitCtx()
				defer cancel()
				// ci.URL is the feed's URL after the commit: a redirect migration or a discovered feed may
				// have changed it.
				if uerr := s.db.SetFeedUAFallback(cctx, f.snap.ID, f.snap.URL, ci.URL); uerr != nil {
					s.log.Warn("sched: remember browser user agent", "feed", f.snap.ID, "err", uerr)
				}
			}
		} else {
			cctx, cancel := s.commitCtx()
			defer cancel()
			err = s.db.CommitFetchError(cctx, res)
			if err == nil {
				phase = phaseCommitted
			}
			out.gone = res.Gone && err == nil
		}
		if err != nil {
			out.commitFailed = true
			s.log.Error("sched: commit", "feed", f.snap.ID, "err", err)
			out.outcome, out.errClass, out.errMsg = fetch.OutcomeError, "internal", err.Error()
		}
	}
	return out
}

// bookNext gives a due feed its next fetch before this one starts, the one a failure would get: a fetch that the end of
// the process cuts off is never committed, and the next start would begin with the same feed. The commit writes the real
// schedule over it. It returns the time written, 0 when the feed was not due.
func (s *Scheduler) bookNext(snap fetch.Snapshot) int64 {
	now := s.clk.Now()
	// Counted from an hour at most: a power cut must not cost a weekly feed its week.
	next, _ := fetch.NextOnFailure(now, min(snap.IntervalS, 3600), snap.ConsecutiveFailures+1, 0, time.Time{}, s.opt.Rand)
	ctx, cancel := s.commitCtx()
	defer cancel()
	moved, err := s.db.MoveNextFetch(ctx, snap.ID, math.MinInt64, now.Unix(), next.Unix())
	if err != nil {
		s.log.Warn("sched: book the next fetch", "feed", snap.ID, "err", err)
	}
	if !moved {
		return 0
	}
	return next.Unix()
}

// unbookNext makes a feed whose fetch a shutdown cut short due again.
func (s *Scheduler) unbookNext(snap fetch.Snapshot, booked int64) {
	if booked == 0 {
		return
	}
	ctx, cancel := s.commitCtx()
	defer cancel()
	if _, err := s.db.MoveNextFetch(ctx, snap.ID, booked, booked, s.clk.Now().Unix()); err != nil {
		s.log.Warn("sched: unbook the next fetch", "feed", snap.ID, "err", err)
	}
}

// panicMsg is the fetch_log error of a job that panicked; the stack is logged.
const panicMsg = "internal error while processing the feed (see the server log)"

// A fetch job's phase, for recovered: what a panic leaves behind depends on
// whether the commit had started and whether it finished.
const (
	phaseFetch     = iota // fetching and parsing: nothing written yet
	phaseCommit           // the commit is running: the stored state is unknown
	phaseCommitted        // the commit succeeded: next_fetch_at is written
)

// recovered turns a job's panic into its result. The stack is logged.
//   - A fetch that panicked before its commit (the fetch or the parse) is
//     recorded as a parse error through the normal error bookkeeping, so the
//     feed backs off like any failing feed and the user sees it in the fetch log.
//     Only if that write fails too is the result a failed commit.
//   - A fetch that panicked during its commit (state unknown) is a failed
//     commit, which the dispatcher backs off in memory.
//   - A fetch that panicked after a successful commit (queueing extraction,
//     remembering the User-Agent) keeps the committed result (partial): its
//     schedule is written and the feed is healthy, so no backoff.
//   - A trim or skip job writes no schedule: it is an error result, never a
//     failed commit, so the feed's fetches are not backed off for it.
func (s *Scheduler) recovered(f *flight, v any, stack []byte, phase int, partial result) (out result) {
	s.log.Error("sched: job panicked", "feed", f.snap.ID, "kind", int(f.kind), "phase", phase, "panic", fmt.Sprint(v), "stack", string(stack))
	if f.kind == kindFetch && phase == phaseCommitted {
		partial.commitFailed = false
		return partial
	}
	out = result{feedID: f.snap.ID, host: f.snap.Host, trigger: f.snap.Trigger,
		outcome: fetch.OutcomeError, errClass: "internal", errMsg: panicMsg}
	if f.kind != kindFetch {
		return out
	}
	out.commitFailed = true
	if phase == phaseCommit {
		return out
	}
	defer func() {
		if v2 := recover(); v2 != nil {
			s.log.Error("sched: recording a panicked job panicked too", "feed", f.snap.ID, "panic", fmt.Sprint(v2))
		}
	}()
	now := s.clk.Now()
	res := &fetch.Result{Snap: f.snap, StartedAt: now, Outcome: fetch.OutcomeError, ErrClass: fetch.ClassParse, ErrMsg: panicMsg}
	res.Schedule(now, s.opt.Rand)
	cctx, cancel := s.commitCtx()
	defer cancel()
	if err := s.db.CommitFetchError(cctx, res); err != nil {
		s.log.Error("sched: record panicked job", "feed", f.snap.ID, "err", err)
		return out
	}
	out.errClass, out.nextFetch, out.commitFailed = fetch.ClassParse, res.NextFetchAt, false
	return out
}

// heldIDs lists the ids of a CommitInfo.Held map.
func heldIDs(held map[string]int64) []int64 {
	ids := make([]int64, 0, len(held))
	for _, id := range held {
		ids = append(ids, id)
	}
	return ids
}

// withoutIDs returns ids minus drop, keeping order. With nothing to drop it returns ids itself.
func withoutIDs(ids, drop []int64) []int64 {
	if len(drop) == 0 {
		return ids
	}
	skip := make(map[int64]struct{}, len(drop))
	for _, id := range drop {
		skip[id] = struct{}{}
	}
	out := make([]int64, 0, len(ids))
	for _, id := range ids {
		if _, ok := skip[id]; !ok {
			out = append(out, id)
		}
	}
	return out
}
