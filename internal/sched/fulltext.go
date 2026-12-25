package sched

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strconv"
	"sync"
	"time"

	"github.com/WPTK/kipple/internal/events"
	"github.com/WPTK/kipple/internal/fetch"
	"github.com/WPTK/kipple/internal/ftrun"
	"github.com/WPTK/kipple/internal/store"
)

// Ingest extraction limits (design §4.3, §7.5). Every one is overridable in
// Options; these are the defaults.
const (
	defaultFTMaxItems    = 20
	defaultFTItemTimeout = 10 * time.Second
	defaultFTPerHost     = 2
	defaultFTGlobal      = 4
	defaultFTQueue       = 500
	// While fetch.fulltext_all is on every feed feeds the pool, so a refresh-all would
	// overflow the plain limits: these are the limits then. Concurrency is unchanged.
	defaultFTMaxItemsAll = 50
	defaultFTQueueAll    = 2000
	// ftFlushDelay coalesces "text is ready" notifications into one event.
	ftFlushDelay = 300 * time.Millisecond
	// ftLookupTimeout bounds the post-commit re-check of the mode and queue limits.
	ftLookupTimeout = 5 * time.Second
)

// ftJob is all a waiting article costs: ids, the site key and a hash of the address it was picked with. The address
// itself is not kept, because a document may give each of its articles one of a quarter megabyte or more, and the
// queue holds thousands; runFulltext reads the item again and compares the hash with the stored address.
type ftJob struct {
	itemID  int64
	feedID  int64
	urlHash string // fetch.H of the address
	host    string
}

// ftPick is what pickFulltext leaves of an item: the key to find it in the commit's Held, and the job it becomes. The
// items themselves are not kept past the pick.
type ftPick struct {
	uid string
	job ftJob // without itemID and feedID, which the commit gives
}

// ftQueue is the bounded background queue of items waiting for extraction. It
// dedupes by item id and hands a job out only when its article site has a free
// slot, so one slow site cannot hold up the others (a FIFO channel would).
type ftQueue struct {
	mu       sync.Mutex
	cond     *sync.Cond
	jobs     []ftJob
	queued   map[int64]bool // queued or running
	hostBusy map[string]int
	feedBusy map[int64]int  // jobs running, by feed
	failing  map[int64]bool // feeds whose last page failed in a way that may pass (note)
	limit    int
	perHost  int
	closed   bool

	pendingReady []int64 // finished item ids awaiting the next ready event
	flushTimer   *time.Timer
}

func newFTQueue(limit, perHost int) *ftQueue {
	q := &ftQueue{queued: map[int64]bool{}, hostBusy: map[string]int{}, feedBusy: map[int64]int{}, failing: map[int64]bool{}, limit: limit, perHost: perHost}
	q.cond = sync.NewCond(&q.mu)
	return q
}

// free is how many more jobs fit under limit (the queue's own bound when limit <= 0).
func (q *ftQueue) free(limit int) int {
	q.mu.Lock()
	defer q.mu.Unlock()
	if limit <= 0 {
		limit = q.limit
	}
	return max(min(limit, q.limit)-len(q.jobs), 0)
}

// pushResult is what push did with a job.
type pushResult int

const (
	pushQueued pushResult = iota
	pushDup               // already queued or running
	pushFull              // the queue is at its bound
	pushClosed            // the queue is shut (shutdown)
)

// push adds a job within the queue's own bound.
func (q *ftQueue) push(j ftJob) pushResult { return q.pushWithin(j, 0) }

// pushWithin adds a job when fewer than limit are waiting (the queue's own bound when limit <= 0).
func (q *ftQueue) pushWithin(j ftJob, limit int) pushResult {
	if limit <= 0 {
		limit = q.limit
	}
	limit = min(limit, q.limit)
	q.mu.Lock()
	defer q.mu.Unlock()
	switch {
	case q.closed:
		return pushClosed
	case q.queued[j.itemID]:
		return pushDup
	case len(q.jobs) >= limit:
		return pushFull
	}
	q.queued[j.itemID] = true
	q.jobs = append(q.jobs, j)
	q.cond.Signal()
	return pushQueued
}

// take blocks for a job whose article site has a free slot. Among those it
// picks the feed with the fewest jobs running, oldest job first, so one feed's
// backlog never makes another feed wait behind all of it, however many article
// sites its links name. A feed whose pages are failing waits until no other has a
// job: each of its own may take all the time there is for one, and pages are read
// one at a time. ok is false once the queue is closed. done must be called when the
// job is finished.
func (q *ftQueue) take() (j ftJob, done func(), ok bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	for {
		if q.closed {
			return ftJob{}, nil, false
		}
		best, failing := -1, !slices.ContainsFunc(q.jobs, func(c ftJob) bool { return !q.failing[c.feedID] })
		for i, c := range q.jobs {
			if q.hostBusy[c.host] >= q.perHost || q.failing[c.feedID] != failing {
				continue
			}
			if best < 0 || q.feedBusy[c.feedID] < q.feedBusy[q.jobs[best].feedID] {
				best = i
			}
		}
		if best >= 0 {
			c := q.jobs[best]
			q.jobs = append(q.jobs[:best], q.jobs[best+1:]...)
			q.hostBusy[c.host]++
			q.feedBusy[c.feedID]++
			return c, func() {
				q.mu.Lock()
				delete(q.queued, c.itemID)
				if q.hostBusy[c.host]--; q.hostBusy[c.host] == 0 {
					delete(q.hostBusy, c.host)
				}
				if q.feedBusy[c.feedID]--; q.feedBusy[c.feedID] == 0 {
					delete(q.feedBusy, c.feedID)
				}
				q.cond.Broadcast() // a site slot freed
				q.mu.Unlock()
			}, true
		}
		q.cond.Wait()
	}
}

// note says how the last page of a feed went: failing is a failure that may pass, such as a page that took too long.
func (q *ftQueue) note(feedID int64, failing bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if failing {
		q.failing[feedID] = true
	} else {
		delete(q.failing, feedID)
	}
}

// close ends take for everyone; queued jobs are dropped.
func (q *ftQueue) close() {
	q.mu.Lock()
	q.closed = true
	q.cond.Broadcast()
	q.mu.Unlock()
}

// startFulltext launches the extraction pool: FulltextGlobal goroutines, the
// global cap on concurrent article fetches (memory guard). They end when the
// fetch context is cancelled by Stop; the dispatcher waits for them.
func (s *Scheduler) startFulltext() {
	context.AfterFunc(s.fetchCtx, s.ftq.close)
	for i := 0; i < s.opt.FulltextGlobal; i++ {
		s.ftWG.Go(func() {
			for {
				j, done, ok := s.ftq.take()
				if !ok {
					return
				}
				s.runFulltext(s.fetchCtx, j)
				s.db.ClearFulltextPending(j.itemID) // after the row is written: the item is never unheld-and-unserved
				done()
			}
		})
	}
}

// stopFulltext is called by the dispatcher after Stop: it waits for the pool
// and sends the last ready notification. Queued jobs are dropped; on-demand
// extraction covers them.
func (s *Scheduler) stopFulltext() {
	s.ftq.close() // Stop cancels fetchCtx, which closes it too; this makes it certain
	s.ftWG.Wait()
	s.ftq.mu.Lock()
	if s.ftq.flushTimer != nil {
		s.ftq.flushTimer.Stop()
		s.ftq.flushTimer = nil
	}
	ids := s.ftq.pendingReady
	s.ftq.pendingReady = nil
	dropped := len(s.ftq.jobs)
	s.ftq.mu.Unlock()
	s.publishReady(ids)
	if dropped > 0 {
		s.log.Info("sched: fulltext queue dropped at shutdown; items extract on demand", "items", dropped)
	}
}

// ftLimits are the per-fetch cap and queue bound in force now: the larger ones
// while fetch.fulltext_all is on.
func (s *Scheduler) ftLimits(ctx context.Context) (maxItems, queue int) {
	if s.db.FulltextAll(ctx) {
		return s.opt.FulltextMaxItemsAll, s.opt.FulltextQueueAll
	}
	return s.opt.FulltextMaxItems, s.opt.FulltextQueue
}

// noteReady batches finished items into one fulltext.ready event.
func (s *Scheduler) noteReady(id int64) {
	q := s.ftq
	q.mu.Lock()
	defer q.mu.Unlock()
	q.pendingReady = append(q.pendingReady, id)
	if q.flushTimer == nil {
		q.flushTimer = time.AfterFunc(ftFlushDelay, func() {
			q.mu.Lock()
			ids := q.pendingReady
			q.pendingReady, q.flushTimer = nil, nil
			q.mu.Unlock()
			s.publishReady(ids)
		})
	}
}

// publishReady sends fulltext.ready (design §7.3): items whose extraction
// finished (text or error), ids as strings, at most MaxStateIDs per event.
func (s *Scheduler) publishReady(ids []int64) {
	if s.hub == nil {
		return
	}
	for len(ids) > 0 {
		n := min(len(ids), events.MaxStateIDs)
		strs := make([]string, n)
		for i, id := range ids[:n] {
			strs[i] = strconv.FormatInt(id, 10)
		}
		s.hub.Publish("fulltext.ready", map[string]any{"ids": strs, "source": "ingest"})
		ids = ids[n:]
	}
}

// pickFulltext chooses the new items of a fetched feed worth extracting and
// adds the fetch_log notes. It runs before the commit but does no network
// work: the extraction itself happens after the commit, in the pool (design
// §4.3), so a slow article host never holds a fetch worker.
//
// At most FulltextMaxItems (FulltextMaxItemsAll while fetch.fulltext_all is on) newest items are picked, and no more than the queue
// has room for. Everything not picked is left to the on-demand endpoint and
// counted in `fulltext_deferred`.
func (s *Scheduler) pickFulltext(ctx context.Context, res *fetch.Result) []ftPick {
	if res.Outcome != fetch.OutcomeOK || res.Feed == nil || len(res.Feed.Items) == 0 {
		return nil
	}
	// The current mode, not the one the fetch snapshotted before its (slow)
	// download: a switch or feed flag turned on meanwhile applies to these items.
	on, err := s.db.FeedFulltextNow(ctx, res.Snap.ID)
	if err != nil {
		on = res.Snap.Fulltext
	}
	if !on {
		return nil
	}
	if res.Snap.RekeyPending {
		// Unmatched items are inserted read after a re-key; leave them to the
		// on-demand path rather than fetching pages nobody is waiting on.
		res.Notes = append(res.Notes, "fulltext: skipped (re-key pending)")
		return nil
	}
	known, err := s.db.KnownItems(ctx, res.Snap.ID, res.Feed.Items)
	if err != nil {
		s.log.Warn("sched: fulltext known uids", "feed", res.Snap.ID, "err", err)
		res.Notes = append(res.Notes, "fulltext: skipped (could not check existing items)")
		return nil
	}

	var cand []fetch.Item
	seen := map[string]bool{}
	for _, it := range res.Feed.Items {
		if known[it.UID] || seen[it.UID] || it.URL == "" {
			continue
		}
		seen[it.UID] = true
		cand = append(cand, it)
	}
	if len(cand) == 0 {
		return nil
	}
	// Items a mute rule will mute are never extracted: drop them here so they do not take the
	// per-fetch cap from real items (the commit's MutedIDs are what the queue finally skips).
	if muted, err := s.db.MutedUIDs(ctx, res.Snap.ID, res.Feed.Title, cand); err != nil {
		s.log.Warn("sched: fulltext muted check", "feed", res.Snap.ID, "err", err)
	} else if len(muted) > 0 {
		kept := cand[:0]
		for _, it := range cand {
			if !muted[it.UID] {
				kept = append(kept, it)
			}
		}
		if cand = kept; len(cand) == 0 {
			return nil
		}
	}
	// Newest first; an item without a date is stamped with crawl time, so it is
	// the newest. Ties keep document order.
	sort.SliceStable(cand, func(a, b int) bool {
		pa, pb := cand[a].Published, cand[b].Published
		switch {
		case pa == nil && pb == nil:
			return false
		case pa == nil:
			return true
		case pb == nil:
			return false
		}
		return pa.After(*pb)
	})
	maxItems, queueLimit := s.ftLimits(ctx)
	keep := min(len(cand), maxItems, s.ftq.free(queueLimit))
	deferred := len(cand) - keep
	cand = cand[:keep]
	if keep > 0 {
		// Picked before the commit, so this is the number handed to the queue, not
		// a promise: a stale commit, a filled queue or a shutdown between the pick
		// and the push leave items to on-demand, logged with the real counts.
		res.Notes = append(res.Notes, fmt.Sprintf("fulltext_picked: %d", keep))
	}
	if deferred > 0 {
		res.Notes = append(res.Notes, fmt.Sprintf("fulltext_deferred: %d", deferred))
	}
	picks := make([]ftPick, len(cand))
	for i, it := range cand {
		picks[i] = ftPick{uid: it.UID, job: ftJob{urlHash: fetch.H(it.URL), host: ftrun.HostKey(it.URL)}}
	}
	return picks
}

// queueFulltext hands the picked items of a committed fetch to the pool. held
// is CommitInfo.Held: the items this commit actually inserted from cand, each
// already marked pending by the commit (so a Reader client never saw one
// unheld). Every mark is either handed to a queued job, which clears it when
// done, or cleared here, so the Reader API holds only items that are really
// waiting for text. The queue may have filled (or shut) since pickFulltext;
// those items are logged and left to the on-demand path.
func (s *Scheduler) queueFulltext(feedID int64, cand []ftPick, held map[string]int64) {
	if len(held) == 0 {
		return
	}
	left := make(map[int64]bool, len(held)) // marks nobody has taken over yet
	for _, id := range held {
		left[id] = true
	}
	defer func() {
		for id := range left {
			s.db.ClearFulltextPending(id)
		}
	}()
	ctx, cancel := context.WithTimeout(context.WithoutCancel(s.fetchCtx), ftLookupTimeout)
	defer cancel()
	// Re-evaluated at queue time: the feed flag or the switch may have been turned
	// off since the pick (the new items then lose their hold and get no job).
	if on, err := s.db.FeedFulltextNow(ctx, feedID); err == nil && !on {
		return
	}
	_, queueLimit := s.ftLimits(ctx)
	var queued, full, closed int
	for _, p := range cand {
		id, ok := held[p.uid]
		if !ok || !left[id] {
			continue
		}
		j := p.job
		j.itemID, j.feedID = id, feedID
		switch s.ftq.pushWithin(j, queueLimit) {
		case pushQueued:
			queued++
			delete(left, id) // the job clears it when it is done
		case pushFull:
			full++
		case pushClosed:
			closed++
		default: // pushDup: another job already owns the pending mark
			delete(left, id)
		}
	}
	if full > 0 {
		s.log.Warn("sched: fulltext queue full; items extract on demand", "feed", feedID, "dropped", full, "queued", queued)
	}
	if closed > 0 {
		s.log.Info("sched: fulltext queue shut; items extract on demand", "feed", feedID, "dropped", closed, "queued", queued)
	}
}

// runFulltext extracts one queued item through the shared runner, which stores
// the outcome with one small guarded write. It re-reads the item first, so work
// for an item that was deleted, whose URL or feed setting changed, or that
// already has an outcome is skipped. If the item is being extracted already
// (someone opened it), the runner joins that run instead of fetching twice. A
// joined run that stored nothing (the reader left, or gave up waiting for the
// site's slot) does not count: the item is read again and this job runs it.
func (s *Scheduler) runFulltext(ctx context.Context, j ftJob) {
	var it store.FulltextItem
	var out ftrun.Outcome
	var err error
	for range 2 {
		var ok bool
		it, ok, err = s.db.GetFulltextItem(ctx, j.itemID)
		if err != nil {
			if ctx.Err() == nil {
				s.log.Warn("sched: fulltext load item", "item", j.itemID, "err", err)
			}
			return
		}
		if !ok || fetch.H(it.URL) != j.urlHash || it.Effective != 1 || it.HasRow {
			return
		}
		// Work the feed no longer queues (full text turned off, or the global switch
		// off) is left to on-demand, unless the article itself chose the web page.
		if it.Mode == nil {
			if on, err := s.db.FeedFulltextNow(ctx, it.FeedID); err != nil || !on {
				return
			}
		}
		out, err = s.runner.Run(ctx, ftrun.Request{Item: it, Now: s.clk.Now().Unix(), Timeout: s.opt.FulltextItemTimeout, Background: true})
		if out.Joined && ctx.Err() == nil && (errors.Is(err, ftrun.ErrAborted) || (err == nil && !out.Written)) {
			continue
		}
		break
	}
	switch {
	case errors.Is(err, ftrun.ErrAborted):
		return // shutdown, not the page's fault; on-demand covers it
	case err != nil:
		if ctx.Err() == nil {
			s.log.Warn("sched: fulltext save", "item", j.itemID, "err", err)
		}
		return
	case !out.Written || out.Joined:
		return // refused by the guard, or the run it joined stored the result and told its own caller
	}
	s.ftq.note(it.FeedID, out.Save.ErrorTransient)
	if out.Save.Error != "" {
		s.log.Info("sched: fulltext failed", "feed", it.FeedID, "item", j.itemID, "error", out.Save.Error, "transient", out.Save.ErrorTransient)
	} else {
		s.log.Debug("sched: fulltext ok", "feed", it.FeedID, "item", j.itemID, "words", out.Save.WordCount)
	}
	s.noteReady(j.itemID)
}
