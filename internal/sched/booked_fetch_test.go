package sched

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/fetch"
	"github.com/WPTK/kipple/internal/store"
)

// A server that ends while it fetches a feed does not commit that fetch. The feed's next fetch lies ahead by then, so
// the server that starts next does not begin with the same feed. That goes for every feed that is due (store.DueFeeds).
// Even for a feed that is fetched once a week it lies only an hour ahead.
func TestAFeedBeingFetchedIsNotDueAtTheNextStart(t *testing.T) {
	t.Parallel()
	for name, planned := range map[string]int64{
		"now":                 base.Unix(),
		"later than any plan": base.AddDate(1, 0, 0).Unix(),
		"before 1970":         -1,
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			r := newRig(t, Options{Workers: 1})
			srv := newSrv(t, serveOK)
			during := make(chan int, 4)
			r.s.inDispatcher(func() {
				r.s.fetchFn = func(ctx context.Context, snap fetch.Snapshot, now time.Time) *fetch.Result {
					for _, at := range []time.Time{now, now.Add(time.Hour)} {
						due, err := r.db.DueFeeds(ctx, store.FetchSettings{}, at.Unix(), 10)
						if err != nil {
							t.Error(err)
						}
						during <- len(due)
					}
					return r.s.client.Fetch(ctx, snap, now)
				}
			})
			id := r.add(srv.URL+"/f", func(f *store.NewFeed) { f.IntervalMinutes = 7 * 1440 })
			r.sql("UPDATE feeds SET next_fetch_at = ? WHERE id = ?", planned, id)
			r.s.Wake()
			r.waitEvents("fetch.done", 1)
			require.Zero(t, <-during, "feeds due while it is being fetched")
			require.Equal(t, 1, <-during, "feeds due an hour later")
			require.Equal(t, r.slot(id, 7*1440), r.next(id), "the commit writes the real schedule")
			require.Zero(t, r.failures(id))
		})
	}
}

// A fetch that a shutdown cuts short leaves its feed as due as it was: at once, or not before its time.
func TestAFetchCutShortByShutdownKeepsTheSchedule(t *testing.T) {
	t.Parallel()
	r := newRig(t, Options{Workers: 2})
	started := make(chan struct{}, 2)
	r.s.inDispatcher(func() {
		r.s.fetchFn = func(ctx context.Context, snap fetch.Snapshot, now time.Time) *fetch.Result {
			started <- struct{}{}
			<-ctx.Done()
			return &fetch.Result{Snap: snap, StartedAt: now, Cancelled: true}
		}
	})
	srv := newSrv(t, serveOK)
	later := r.clk.Now().Add(time.Hour).Unix()
	due, asked := r.add(srv.URL+"/due", nil), r.add(srv.URL+"/asked", nil)
	r.sql("UPDATE feeds SET next_fetch_at = ? WHERE id = ?", later, asked)
	_, err := r.s.Submit(Priority{FeedID: asked, Full: true})
	require.NoError(t, err)
	r.s.Wake()
	<-started
	<-started
	r.s.Stop()
	<-r.s.Stopped()
	require.LessOrEqual(t, r.next(due), r.clk.Now().Unix())
	require.Equal(t, later, r.next(asked))
}
