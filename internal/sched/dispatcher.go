package sched

import (
	"context"
	"errors"
	"strconv"
	"time"

	"github.com/WPTK/kipple/internal/fetch"
)

// dueLimit caps the feeds one tick loads. A variable so tests can shorten it.
var dueLimit = 500

const (
	tickQueryTimeout = 5 * time.Second
	progressEvery    = 500 * time.Millisecond
	maxEventIDs      = 50
)

// dispatch is the dispatcher goroutine: the only owner of flights, per-host
// counts, host deadlines, the pending queue and runs (design §4.1).
func (s *Scheduler) dispatch(tickC <-chan time.Time, stopTick func()) {
	defer close(s.stopped)
	defer stopTick()
	for {
		select {
		case <-tickC:
			s.tick()
		case <-s.wake:
			s.tick()
		case req := <-s.manualCh:
			s.handleRun(req)
		case req := <-s.priorityCh:
			s.handlePriority(req)
		case fn := <-s.syncCh:
			// barrier: process an already-delivered tick first, then run fn here
			select {
			case <-tickC:
				s.tick()
			default:
			}
			select {
			case <-s.wake:
				s.tick()
			default:
			}
			fn()
		case r := <-s.doneCh:
			s.handleDone(r)
		case <-s.stopCh:
			s.stopping = true
			stopTick()
			s.cancelFetch()
			close(s.jobs)
			// Keep receiving until every worker has sent its final exit, so no
			// worker can block on doneCh.
			for s.live > 0 {
				s.handleDone(<-s.doneCh)
			}
			s.stopFulltext()
			return
		}
	}
}

// tick enqueues every enabled feed that is due (design §4.2).
func (s *Scheduler) tick() {
	now := s.clk.Now()
	for h, t := range s.hostUntil {
		if !t.After(now) {
			delete(s.hostUntil, h)
		}
	}
	for id, t := range s.notBefore {
		if !t.After(now) {
			delete(s.notBefore, id)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), tickQueryTimeout)
	defer cancel()
	set := s.db.FetchSettings(ctx)
	// Blocked feeds are left out in the query, not skipped after the LIMIT:
	// otherwise more than dueLimit feeds on one held host (or in flight, or
	// backed off) stay oldest-due and fill every page, starving the rest.
	skipHosts := make([]string, 0, len(s.hostUntil))
	for h := range s.hostUntil {
		skipHosts = append(skipHosts, h)
	}
	skipIDs := make([]int64, 0, len(s.flights)+len(s.notBefore))
	for id := range s.flights {
		skipIDs = append(skipIDs, id)
	}
	for id := range s.notBefore {
		skipIDs = append(skipIDs, id)
	}
	due, err := s.db.DueFeedsExcept(ctx, set, now.Unix(), dueLimit, skipHosts, skipIDs)
	if err != nil {
		s.log.Error("sched: due query", "err", err)
		return
	}
	for _, snap := range due {
		if _, busy := s.flights[snap.ID]; busy {
			continue
		}
		if _, waiting := s.notBefore[snap.ID]; waiting {
			continue // its last commit failed; retry after the backoff
		}
		if _, held := s.hostUntil[snap.Host]; held {
			continue // stays due; retried on the first tick after the deadline
		}
		snap.Trigger = fetch.TriggerScheduled
		s.enqueue(&flight{snap: snap, kind: kindFetch})
	}
	s.drainPending()
}

// enqueue registers a flight and starts it when a worker and a host slot are
// free; otherwise it waits in pending.
func (s *Scheduler) enqueue(f *flight) {
	if f.snap.RekeyPending {
		f.snap.Full = true // a not_modified would never re-key
	}
	s.flights[f.snap.ID] = f
	if !s.tryStart(f) {
		f.waited = true
		s.pending = append(s.pending, f)
	}
}

func (s *Scheduler) canStart(f *flight) bool {
	return !s.stopping && s.running < s.opt.Workers && s.perHost[f.snap.Host] < s.opt.PerHost
}

// tryStart hands f to a worker when a worker and a host slot are free. It
// reports whether f has left the queue: started, or dropped because it waited
// and its feed has since been disabled or deleted.
func (s *Scheduler) tryStart(f *flight) bool {
	if !s.canStart(f) {
		return false
	}
	if f.waited {
		oldHost := f.snap.Host
		if !s.reload(f) {
			return true
		}
		if f.snap.Host != oldHost && s.applyHostHold(f, s.clk.Now(), true) {
			return true // the reload moved it to a held host: dropped like drainPending does
		}
		if !s.canStart(f) {
			// The reload moved it to a host whose slots are taken: it waits again,
			// and is reloaded again before it finally starts.
			f.waited = true
			return false
		}
	}
	if t, ok := s.hostUntil[f.snap.Host]; ok && t.After(s.clk.Now()) {
		f.snap.HostUntil = t
	}
	select {
	case s.jobs <- f:
	default:
		return false // cannot happen (running < workers = capacity); stay pending
	}
	f.started = true
	s.running++
	s.perHost[f.snap.Host]++
	return true
}

// reload refreshes a job's snapshot from the database just before it starts,
// keeping what the dispatcher decided for it (trigger, full, host deadline). A
// fetch or skip for a feed that is now disabled, or a job for a feed that is
// gone, is dropped: it reports false and the job's waiters are answered. When
// the lookup itself fails the job runs on the snapshot it has.
func (s *Scheduler) reload(f *flight) bool {
	f.waited = false
	ctx, cancel := context.WithTimeout(context.Background(), tickQueryTimeout)
	defer cancel()
	snap, ok, err := s.db.FeedSnapshot(ctx, s.db.FetchSettings(ctx), f.snap.ID)
	switch {
	case err != nil:
		s.log.Warn("sched: reload queued feed; using the queued snapshot", "feed", f.snap.ID, "err", err)
		return true
	case !ok:
		s.drop(f, ErrNotFound)
		return false
	case !snap.Enabled && f.kind != kindTrim: // a trim still runs for a disabled feed (handlePriority)
		s.drop(f, ErrDisabled)
		return false
	}
	snap.Trigger, snap.Full, snap.HostUntil = f.snap.Trigger, f.snap.Full, f.snap.HostUntil
	if f.kind == kindFetch && snap.RekeyPending {
		snap.Full = true // as enqueue: a not_modified would never re-key
	}
	f.snap = snap
	return true
}

// drop removes a job that never started: its callers are answered with err,
// each run it belongs to counts the feed as done with an error, and its
// follow-ups are replayed (replayDropped) on fresh snapshots.
func (s *Scheduler) drop(f *flight, err error) {
	delete(s.flights, f.snap.ID)
	for _, ch := range f.replies {
		select {
		case ch <- Reply{FeedID: f.snap.ID, Err: err}:
		default:
		}
	}
	for _, run := range f.runs {
		s.settleRunFeed(run, true)
	}
	if len(f.followups) > 0 || len(f.runFollows) > 0 {
		s.replays = append(s.replays, f)
	}
}

// replayDropped replays the follow-ups of dropped jobs. It runs after
// drainPending has rebuilt the pending list, which a replay may add to.
func (s *Scheduler) replayDropped() {
	for len(s.replays) > 0 {
		f := s.replays[0]
		s.replays = s.replays[1:]
		s.replay(f)
	}
}

// replay runs what waited behind the job f, now gone. A fetch it starts reads
// the feed after all of these requests were made, so unlike a fetch that was
// already running (satisfies) it answers every refresh among them that asks for
// no more than it does: several edits saved during one fetch cost one more, not
// one each.
func (s *Scheduler) replay(f *flight) {
	for _, req := range f.followups {
		if next, busy := s.flights[req.p.FeedID]; busy && next.kind == kindFetch && req.p.Kind == PriorityRefresh && (next.snap.Full || !req.p.Full) {
			next.replies = append(next.replies, req.reply)
			next.personRefresh = next.personRefresh || isPersonRefresh(req.p)
			continue
		}
		s.handlePriority(req)
	}
	for _, rf := range f.runFollows {
		s.runFollowup(rf)
	}
}

// drainPending starts waiting jobs whose host slot has freed. A job that
// became blocked by a Retry-After after it was queued is dropped when it is a
// plain scheduled fetch (the feed stays due) and turned into a skip when a
// person asked for it.
func (s *Scheduler) drainPending() {
	if s.stopping {
		return
	}
	now := s.clk.Now()
	kept := s.pending[:0:0]
	for _, f := range s.pending {
		if s.applyHostHold(f, now, false) {
			continue
		}
		if !s.tryStart(f) {
			kept = append(kept, f)
		}
	}
	s.pending = kept
	s.replayDropped()
}

// applyHostHold makes the Retry-After decision for a waiting job whose host is
// held: a plain scheduled fetch nobody waits on is dropped (it reports true; the
// feed stays due) and any other fetch that does not force one becomes a skip.
// Never drop a flight someone is waiting on: a run, a reply, or a queued
// follow-up (a trim, a re-key) that only runs once it finishes. rehosted is set
// after a reload moved the job to another host: the decision made for the old
// host is then redone, so a skip for a host that is not held becomes a fetch
// again and a skip for a held one takes that host's deadline.
func (s *Scheduler) applyHostHold(f *flight, now time.Time, rehosted bool) bool {
	t, ok := s.hostUntil[f.snap.Host]
	held := ok && t.After(now)
	switch {
	case f.kind == kindFetch && held && !forcesFetch(f):
		if len(f.runs) == 0 && len(f.replies) == 0 && len(f.followups) == 0 && len(f.runFollows) == 0 &&
			f.snap.Trigger == fetch.TriggerScheduled {
			delete(s.flights, f.snap.ID)
			return true
		}
		f.kind = kindSkip
		f.snap.HostUntil = t
	case rehosted && f.kind == kindSkip && held:
		f.snap.HostUntil = t
	case rehosted && f.kind == kindSkip:
		f.kind, f.snap.HostUntil = kindFetch, time.Time{}
	}
	return false
}

// forcesFetch reports whether a job goes ahead despite a host Retry-After: a
// full refetch or a subscribe-time fetch, which the caller needs a real answer
// for.
func forcesFetch(f *flight) bool {
	return f.snap.Full || f.snap.Trigger == fetch.TriggerSubscribe
}

// maxCommitFailCount stops the in-memory counter growing without bound; well
// past the point where the backoff has reached its cap.
const maxCommitFailCount = 64

// handleDone processes one worker result (design §4.2 steps 1-6).
func (s *Scheduler) handleDone(r result) {
	if r.exit {
		s.live--
		return
	}
	f := s.flights[r.feedID]
	delete(s.flights, r.feedID)
	if f != nil {
		// Replayed last, on every exit path (including a cancelled job, where
		// stopping is set and each request is answered ErrStopped).
		defer s.replay(f)
	}
	if f != nil && f.started {
		s.running--
		s.perHost[r.host]--
		if s.perHost[r.host] <= 0 {
			delete(s.perHost, r.host)
		}
	}
	if r.cancelled || f == nil {
		return // shutdown aborted it; nothing of it was written
	}
	if r.trimPending {
		s.queueTrimLater(r.feedID)
	}

	now := s.clk.Now()
	// hostUntil is fed by every completed fetch, but each fetch's own
	// next_fetch_at was computed at fetch time from the deadline it started
	// with: a Retry-After learned mid-flight from a sibling is intentionally not
	// applied to an in-flight fetch's schedule (tick skips held hosts anyway).
	if r.retry > 0 {
		if until := now.Add(r.retry); until.After(s.hostUntil[r.host]) {
			s.hostUntil[r.host] = until
		}
	}

	if r.commitFailed {
		// Nothing of the fetch was written. A due feed has the time bookNext gave it,
		// unless that write failed too: then next_fetch_at is still in the past and
		// the feed would be redispatched every tick. Back it off in memory as well.
		// The persisted failure counter does not move when the write itself
		// fails, so escalate on an in-memory count of consecutive commit
		// failures on top of it. FailureDelaySeconds caps the delay (24 h, or the
		// feed's interval when longer), which bounds retries on a dead database.
		s.commitFails[r.feedID] = min(s.commitFails[r.feedID]+1, maxCommitFailCount)
		s.unsaved.Store(r.feedID, true)
		n := f.snap.ConsecutiveFailures + s.commitFails[r.feedID]
		nb, _ := fetch.NextOnFailure(now, f.snap.IntervalS, n, 0, time.Time{}, s.opt.Rand)
		if r.nextFetch.After(nb) {
			nb = r.nextFetch
		}
		s.notBefore[r.feedID] = nb
	} else if f.kind == kindFetch {
		delete(s.notBefore, r.feedID)
		delete(s.commitFails, r.feedID)
		s.unsaved.Delete(r.feedID)
	}

	// Ids are strings in every JSON body (design §7).
	runIDs := []string{}
	for _, run := range f.runs {
		runIDs = append(runIDs, strconv.FormatInt(run.ID, 10))
		run.Done++
		run.NewItems += r.newItems
		switch r.outcome {
		case fetch.OutcomeError:
			run.Errors++
		case fetch.OutcomeSkipped:
			run.Skipped++
		}
		run.Outstanding--
		if run.Outstanding <= 0 {
			s.endRun(run)
			s.publishRunDone(run)
		}
	}

	rep := Reply{FeedID: r.feedID, Outcome: r.outcome, NewItems: r.newItems, Updated: r.updated,
		Trimmed: r.trimmed, MergedInto: r.mergedInto, ErrClass: r.errClass, ErrMsg: r.errMsg, HostUntil: r.hostUntil}
	for _, ch := range f.replies {
		select {
		case ch <- rep:
		default:
		}
	}

	// Muted items are read already and hidden from every list but the Muted view, so a client
	// catching up on new items never needs their ids.
	shown := withoutIDs(r.newIDs, r.mutedIDs)
	ids := make([]string, 0, min(len(shown), maxEventIDs))
	for _, id := range shown[:min(len(shown), maxEventIDs)] {
		ids = append(ids, idStr(id))
	}
	ev := map[string]any{
		"feed_id": idStr(r.feedID), "run_ids": runIDs, "trigger": effectiveTrigger(f, r.trigger), "outcome": r.outcome,
		"new_items": r.newItems, "new_item_ids": ids, "muted_items": r.muted, "updated_items": r.updated, "trimmed_items": r.trimmed,
		"error_class": r.errClass, "error": r.errMsg,
	}
	if !r.nextFetch.IsZero() {
		ev["next_fetch_at"] = r.nextFetch.Unix()
	}
	s.hub.Publish("fetch.done", ev)
	if r.migrated || r.retitled || r.gone {
		s.hub.Publish("feed.changed", map[string]any{"feed_id": idStr(r.feedID)})
	}
	if r.discovered {
		s.Wake() // the feed is due at its new URL: fetch it on the next tick, under that host's limits
	}
	for _, run := range f.runs {
		if s.runs[run.ID] == run && now.Sub(run.lastProgress) >= progressEvery {
			run.lastProgress = now
			s.hub.Publish("run.progress", map[string]any{"run_id": idStr(run.ID), "done": run.Done, "total": run.Total,
				"new_items": run.NewItems, "errors": run.Errors})
		}
	}

	s.drainPending()
}

func (s *Scheduler) publishRunDone(run *Run) {
	s.hub.Publish("run.done", map[string]any{"run_id": idStr(run.ID), "kind": run.Kind, "new_items": run.NewItems,
		"errors": run.Errors, "skipped": run.Skipped})
}

// handleRun creates (or joins) a run over a set of feeds (design §4.9).
func (s *Scheduler) handleRun(req runReq) {
	reply := func(r runReply) {
		select {
		case req.reply <- r:
		default:
		}
	}
	if s.stopping {
		reply(runReply{err: ErrStopped})
		return
	}
	if req.kind == RunManual {
		for _, r := range s.runs {
			if r.Kind == RunManual {
				reply(runReply{info: RunInfo{RunID: r.ID, Kind: r.Kind, Total: r.Total, Joined: true}})
				return
			}
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), tickQueryTimeout)
	defer cancel()
	set := s.db.FetchSettings(ctx)
	var snaps []fetch.Snapshot
	switch req.kind {
	case RunImport:
		// One query for every new feed: a lookup per feed would share this one
		// short deadline, hold up the dispatcher and drop feeds silently once it ran out.
		all, err := s.db.FeedSnapshotsByID(ctx, set, req.feedIDs)
		if err != nil {
			s.log.Error("sched: load imported feeds", "feeds", len(req.feedIDs), "err", err)
			reply(runReply{err: err})
			return
		}
		snaps = all[:0] // filtered in place: all is this call's own slice and is not read again
		for i := range all {
			if all[i].Enabled {
				snaps = append(snaps, all[i])
			}
		}
	default:
		all, err := s.db.EnabledFeeds(ctx, set)
		if err != nil {
			s.log.Error("sched: list feeds", "err", err)
			reply(runReply{err: err})
			return
		}
		snaps = all[:0] // filtered in place, as above
		for i := range all {
			if req.kind == RunRetention && !req.all && all[i].Retention != -1 {
				continue
			}
			snaps = append(snaps, all[i])
		}
	}

	s.lastRunID = max(s.lastRunID+1, s.clk.Now().UnixMilli())
	run := &Run{ID: s.lastRunID, Kind: req.kind}
	now := s.clk.Now()
	var toEnqueue []*flight
	for i := range snaps {
		snap := &snaps[i]
		if f, busy := s.flights[snap.ID]; busy {
			run.Outstanding++
			if runSatisfied(f, req.kind) {
				// a fetch happening now counts as "fetched now"
				f.runs = append(f.runs, run)
			} else {
				// A trim or skip in flight did not fetch the feed: the run's
				// own job for it follows once that one is done.
				f.runFollows = append(f.runFollows, runFollow{run: run, kind: req.kind, feedID: snap.ID})
			}
			continue
		}
		f := s.newRunFlight(run, req.kind, snap, now)
		toEnqueue = append(toEnqueue, f)
		run.Outstanding++
	}
	run.Total = run.Outstanding
	if run.Total == 0 {
		s.publishRunDone(run)
		reply(runReply{info: RunInfo{RunID: run.ID, Kind: run.Kind}})
		return
	}
	s.setRun(run)
	s.hub.Publish("run.start", map[string]any{"run_id": idStr(run.ID), "kind": run.Kind, "total": run.Total})
	for _, f := range toEnqueue {
		s.enqueue(f)
	}
	reply(runReply{info: RunInfo{RunID: run.ID, Kind: run.Kind, Total: run.Total}})
}

// handlePriority queues one per-feed job ahead of the FIFO.
func (s *Scheduler) handlePriority(req priorityReq) {
	answer := func(r Reply) {
		select {
		case req.reply <- r:
		default:
		}
	}
	if s.stopping {
		answer(Reply{FeedID: req.p.FeedID, Err: ErrStopped})
		return
	}
	if f, busy := s.flights[req.p.FeedID]; busy {
		if satisfies(f, req.p) {
			f.replies = append(f.replies, req.reply) // it answers when the running job does
			f.personRefresh = f.personRefresh || isPersonRefresh(req.p)
		} else if !f.started && req.p.Kind == PriorityRefresh && req.p.Full && f.kind != kindTrim {
			// Not started yet (waiting for a worker or host slot): upgrade it in
			// place to the full refetch instead of queueing a follow-up behind a
			// job that may never run.
			f.snap.Full, f.kind, f.snap.HostUntil = true, kindFetch, time.Time{}
			f.replies = append(f.replies, req.reply)
			f.personRefresh = f.personRefresh || isPersonRefresh(req.p)
		} else {
			// The running job cannot honor this request's intent (a full refetch,
			// a trim, a re-key that arrived after its snapshot). Keep the request
			// whole and run it after this job, on a fresh snapshot.
			f.followups = append(f.followups, req)
		}
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), tickQueryTimeout)
	defer cancel()
	snap, ok, err := s.db.FeedSnapshot(ctx, s.db.FetchSettings(ctx), req.p.FeedID)
	switch {
	case err != nil:
		answer(Reply{FeedID: req.p.FeedID, Err: err})
		return
	case !ok:
		answer(Reply{FeedID: req.p.FeedID, Err: ErrNotFound})
		return
	case !snap.Enabled && req.p.Kind != PriorityTrim: // a trim touches no network, so a disabled feed still honors a lowered cap
		answer(Reply{FeedID: req.p.FeedID, Err: ErrDisabled})
		return
	}
	f := &flight{snap: snap, replies: []chan Reply{req.reply}}
	switch req.p.Kind {
	case PriorityTrim:
		f.kind, f.snap.Trigger = kindTrim, fetch.TriggerRetention
	default:
		f.kind = kindFetch
		f.snap.Trigger = req.p.Trigger
		if f.snap.Trigger == "" {
			f.snap.Trigger = fetch.TriggerFeedManual
		}
		f.snap.Full = req.p.Full
	}
	if f.kind == kindFetch && f.snap.RekeyPending {
		f.snap.Full = true
	}
	if f.kind == kindFetch && !forcesFetch(f) {
		// same as drainPending: a held host turns a person's refresh into a skip
		if t, held := s.hostUntil[snap.Host]; held && t.After(s.clk.Now()) {
			f.kind, f.snap.HostUntil = kindSkip, t
		}
	}
	s.flights[snap.ID] = f
	if !s.tryStart(f) {
		f.waited = true
		s.pending = append([]*flight{f}, s.pending...)
	}
}

// queueTrimLater queues a trim job for a feed whose last trim stopped with work
// left, after trimRequeueDelay. It goes through Submit like any priority job, so
// it joins a trim already queued or running for the feed, waits behind a fetch in
// flight (as a follow-up) and is refused once shutdown has begun.
func (s *Scheduler) queueTrimLater(feedID int64) {
	if s.stopping {
		return
	}
	time.AfterFunc(trimRequeueDelay, func() {
		if _, err := s.Submit(Priority{FeedID: feedID, Kind: PriorityTrim}); err != nil && !errors.Is(err, ErrStopped) {
			s.log.Warn("sched: queue the rest of a trim", "feed", feedID, "err", err)
		}
	})
}

// satisfies reports whether the in-flight job f already does what p asks: a
// plain refresh is covered by any fetch, a full refresh only by a full fetch
// that has not started (a running one read the feed before this request, so it
// knows nothing of the edit that asks for it), a trim only by a trim.
func satisfies(f *flight, p Priority) bool {
	switch p.Kind {
	case PriorityTrim:
		return f.kind == kindTrim
	default:
		return f.kind == kindFetch && (!p.Full || f.snap.Full && !f.started)
	}
}

// runFollow is a run's job for a feed whose in-flight job did not do what the
// run needs (a trim or a skip where the run fetches). It starts a fresh flight
// once the in-flight one is done; the run keeps that feed outstanding meanwhile.
type runFollow struct {
	run    *Run
	kind   string
	feedID int64
}

// runSatisfied reports whether the in-flight job f does what a run of the
// given kind needs for that feed: a fetch run needs a real fetch (same rule as
// a priority refresh); a retention run is served by a trim or by a fetch, which
// trims after its commit.
func runSatisfied(f *flight, runKind string) bool {
	if runKind == RunRetention {
		return f.kind == kindTrim || f.kind == kindFetch
	}
	return satisfies(f, Priority{Kind: PriorityRefresh})
}

// effectiveTrigger is the trigger a completed job's fetch.done event reports. The worker captures the job's
// scheduling trigger the moment it starts (exec, worker.go) so mutating snap.Trigger afterward would not
// change what already ran or what it reports — and would also risk changing scheduling decisions that read
// snap.Trigger later (applyHostHold, forcesFetch). So a person's refresh or a Refresh-all run that joined an
// already-running scheduled job instead changes only what gets reported here, decided fresh from who actually
// ended up attached to the job by the time it finished: a scheduled poll that a person's own refresh or a
// "Refresh all" run joined is not silently "scheduled" to the client that asked for it, which would otherwise
// not announce new items the person explicitly asked to see.
func effectiveTrigger(f *flight, trigger string) string {
	if trigger != fetch.TriggerScheduled {
		return trigger
	}
	// Only a "Refresh all" run: an import run is not a refresh the person asked for, and a retention run is housekeeping.
	for _, run := range f.runs {
		if run.Kind == RunManual {
			return fetch.TriggerManual
		}
	}
	if f.personRefresh {
		return fetch.TriggerFeedManual
	}
	return trigger
}

// isPersonRefresh reports whether a priority request is a person's own refresh of a feed (the default trigger, or
// feed_manual) rather than a subscribe-time fetch or a trim.
func isPersonRefresh(p Priority) bool {
	return p.Kind == PriorityRefresh && (p.Trigger == "" || p.Trigger == fetch.TriggerFeedManual)
}

// newRunFlight builds the job a run uses for one feed.
func (s *Scheduler) newRunFlight(run *Run, runKind string, snap *fetch.Snapshot, now time.Time) *flight {
	f := &flight{snap: *snap, runs: []*Run{run}}
	switch runKind {
	case RunRetention:
		f.snap.Trigger, f.kind = fetch.TriggerRetention, kindTrim
	default:
		f.snap.Trigger = fetch.TriggerManual
		if runKind == RunImport {
			f.snap.Trigger = fetch.TriggerImport
		}
		f.kind = kindFetch
		if t, held := s.hostUntil[snap.Host]; held && t.After(now) {
			f.kind, f.snap.HostUntil = kindSkip, t
		}
	}
	return f
}

// runFollowup starts a run's deferred job for one feed, or settles the feed as
// an error when it can no longer run (shutdown, feed gone or disabled).
func (s *Scheduler) runFollowup(rf runFollow) {
	ctx, cancel := context.WithTimeout(context.Background(), tickQueryTimeout)
	defer cancel()
	snap, ok, err := s.db.FeedSnapshot(ctx, s.db.FetchSettings(ctx), rf.feedID)
	if s.stopping || err != nil || !ok || !snap.Enabled {
		s.settleRunFeed(rf.run, true)
		return
	}
	if f, busy := s.flights[rf.feedID]; busy { // something else started meanwhile
		if runSatisfied(f, rf.kind) {
			f.runs = append(f.runs, rf.run)
		} else {
			f.runFollows = append(f.runFollows, rf)
		}
		return
	}
	s.enqueue(s.newRunFlight(rf.run, rf.kind, &snap, s.clk.Now()))
}

// settleRunFeed closes one feed of a run without a job.
func (s *Scheduler) settleRunFeed(run *Run, isErr bool) {
	run.Done++
	if isErr {
		run.Errors++
	}
	run.Outstanding--
	if run.Outstanding <= 0 {
		s.endRun(run)
		s.publishRunDone(run)
	}
}

// setRun and endRun change the active runs, keeping activeRuns (Busy) in step.
// Runs are keyed by id, so overlapping runs of one kind (two imports, two
// retention runs) are each listed, each report progress, and Busy stays true
// until the last of them ends.
func (s *Scheduler) setRun(run *Run) {
	s.runs[run.ID] = run
	s.activeRuns.Store(int32(len(s.runs)))
}

func (s *Scheduler) endRun(run *Run) {
	delete(s.runs, run.ID)
	s.activeRuns.Store(int32(len(s.runs)))
}

func idStr(id int64) string { return strconv.FormatInt(id, 10) }
