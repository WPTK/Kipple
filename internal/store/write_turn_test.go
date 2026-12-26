package store

import (
	"context"
	"database/sql"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// A write that still stands in its caller's line when a rebuild takes the writer ends as one that waits for the writer does.
func TestWriteInLineDuringRebuildGetsErrMaintenance(t *testing.T) {
	e := newEnv(t)
	line := make(chan struct{}, 1)
	line <- struct{}{} // another write of the same caller, which waits for the rebuild
	ctx, cancel := context.WithTimeout(InLine(e.ctx, line), 200*time.Millisecond)
	defer cancel()
	defer e.db.maintActive.Store(false)
	time.AfterFunc(20*time.Millisecond, func() { e.db.maintActive.Store(true) })
	err := e.db.WithWrite(ctx, func(context.Context, *sql.Tx) error { return nil })
	require.ErrorIs(t, err, ErrMaintenance)
	require.ErrorIs(t, err, context.DeadlineExceeded)
}

// Writes that share a line wait for the writer one at a time: a write from elsewhere waits for one of them at most.
func TestWritesInLineLeaveTheNextTurn(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	line := make(chan struct{}, 1)
	var order []string // the writer is one connection, so the writes append one at a time
	write := func(ctx context.Context, name string) {
		_ = e.db.WithWrite(ctx, func(context.Context, *sql.Tx) error { order = append(order, name); return nil })
	}
	held, free := make(chan struct{}), make(chan struct{})
	var wg sync.WaitGroup
	wg.Go(func() {
		_ = e.db.WithWrite(e.ctx, func(context.Context, *sql.Tx) error { close(held); <-free; return nil })
	})
	<-held
	before := e.db.writer.Stats().WaitCount
	waiting := func(n int64) {
		require.Eventually(t, func() bool { return e.db.writer.Stats().WaitCount-before == n }, 5*time.Second, time.Millisecond)
	}
	for range 8 {
		wg.Go(func() { write(InLine(e.ctx, line), "in line") })
	}
	waiting(1)
	wg.Go(func() { write(e.ctx, "other") })
	waiting(2)
	close(free)
	wg.Wait()
	require.Len(t, order, 9)
	require.Less(t, slices.Index(order, "other"), 2)
}
