package fetch

import (
	"bytes"
	"context"
	"io"
	"math"
	"runtime/debug"
	"slices"
	"sync"
	"time"
)

// largeDocument is the size from which feeds are worked on one at a time, from decoding to storing: one can take most of
// the memory of a small container by itself. It is not held for the time its server takes to send it.
//
// Below that, documents of mediumDocument and more wait only for each other: those worked on at once are together no
// larger than a large one. A smaller one never waits. What eight documents of any size take at once is so what one large
// one and twice its smallest size take.
const (
	largeDocument  = 512 << 10
	mediumDocument = 64 << 10
)

var (
	large  Turns
	medium = room{free: largeDocument}
)

// Turns gives one turn at a time, first come, first served, but to those a person waits for before all others.
type Turns struct {
	mu     sync.Mutex
	taken  bool
	people []chan struct{} // each closed once it has its turn
	others []chan struct{}
}

// Take waits for a turn, which Give ends.
func (t *Turns) Take(ctx context.Context, person bool) error {
	in, line := make(chan struct{}), &t.others
	if person {
		line = &t.people
	}
	t.mu.Lock()
	*line = append(*line, in)
	t.let()
	t.mu.Unlock()
	select {
	case <-in:
		return nil
	case <-ctx.Done():
	}
	t.mu.Lock()
	i := slices.Index(*line, in)
	if i >= 0 {
		*line = slices.Delete(*line, i, i+1)
	}
	t.mu.Unlock()
	if i < 0 {
		t.Give() // it came at the same moment
	}
	return ctx.Err()
}

func (t *Turns) Give() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.taken = false
	t.let()
}

func (t *Turns) let() {
	for _, line := range []*[]chan struct{}{&t.people, &t.others} {
		if !t.taken && len(*line) > 0 {
			t.taken = true
			close((*line)[0])
			*line = (*line)[1:]
		}
	}
}

// room is bytes that documents share, first come, first served.
type room struct {
	mu      sync.Mutex
	free    int
	waiting []*waiter
}

type waiter struct {
	n  int
	in chan struct{} // closed once it has its n bytes
}

func (r *room) take(ctx context.Context, n int) error {
	r.mu.Lock()
	w := &waiter{n: n, in: make(chan struct{})}
	r.waiting = append(r.waiting, w)
	r.let()
	r.mu.Unlock()
	select {
	case <-w.in:
		return nil
	case <-ctx.Done():
	}
	r.mu.Lock()
	i := slices.Index(r.waiting, w)
	if i >= 0 {
		r.waiting = slices.Delete(r.waiting, i, i+1)
		r.let() // it may have been what kept others out
	}
	r.mu.Unlock()
	if i < 0 {
		r.give(n)
	}
	return ctx.Err()
}

func (r *room) give(n int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.free += n
	r.let()
}

func (r *room) let() {
	for len(r.waiting) > 0 && r.waiting[0].n <= r.free {
		r.free -= r.waiting[0].n
		close(r.waiting[0].in)
		r.waiting = r.waiting[1:]
	}
}

// workRoom is what the memory limit is raised by while a large document is worked on, for what is made of it: its
// articles (maxArticles), and what the parser and the cleaner hold of the part they are at. That can be more, but the
// limit has some to spare. The largest documents take as long with 24 MiB as with 48, which only keeps garbage for longer.
const workRoom = 24 << 20

var limitMu sync.Mutex

// allow raises the soft memory limit by n. The large documents there are stay in memory whatever the collector does, and
// several are more than the limit of a small container by themselves: it would then run without a pause, and take most
// of the time.
func allow(n int) {
	limitMu.Lock()
	defer limitMu.Unlock()
	if limit := debug.SetMemoryLimit(-1); limit != math.MaxInt64 {
		debug.SetMemoryLimit(limit + int64(n))
	}
}

// Turn waits until there is room to work on a document of this size. A large one that a person waits for goes before all
// others. done says, once, that it is no longer needed. It fails when ctx ends first.
func Turn(ctx context.Context, size int, person bool) (done func(), err error) {
	if size < mediumDocument {
		return func() {}, nil
	}
	if err := ctx.Err(); err != nil { // else it is chance whether one that has ended gets a free place
		return nil, err
	}
	if size < largeDocument {
		if err := medium.take(ctx, size); err != nil {
			return nil, err
		}
		return func() { medium.give(size) }, nil
	}
	allow(size)
	if err := large.Take(ctx, person); err != nil {
		allow(-size)
		return nil, err
	}
	allow(workRoom)
	return func() {
		allow(-size - workRoom)
		large.Give()
	}, nil
}

// largeBodies is how many large documents may be in memory as they were received: the one being worked on, and two that
// are read meanwhile, so that it does not wait for a server. When slow servers have them all, there is one more for what a
// person waits for (asked).
const largeBodies = 3

var (
	bodies = make(chan struct{}, largeBodies)
	asked  = make(chan struct{}, 1)
	pages  = make(chan struct{}, 1) // of the web pages nobody waits for, one at a time: the other places are for feeds
)

// Kind says what a document is.
type Kind struct {
	Person bool // somebody waits for it (asked, Turn)
	Page   bool // a web page: it is worked on in a process of its own, so only a large one waits for its turn (Turn)
}

// enter waits for a place in first, or, when that has none, in either.
func enter(ctx context.Context, first, other chan struct{}) (leave func(), err error) {
	select {
	case first <- struct{}{}:
		return func() { <-first }, nil
	default:
	}
	select {
	case first <- struct{}{}:
		return func() { <-first }, nil
	case other <- struct{}{}:
		return func() { <-other }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// ServerTime gives one exchange with a server a time limit, which stands still from pause until what that returns is
// called: a wait for other documents (ReadBody) is not the server's time. It can be paused again. When the time is up,
// timed ends with context.DeadlineExceeded as its cause. stop says that the exchange is over.
func ServerTime(ctx context.Context, limit time.Duration) (timed context.Context, pause func() (resume func()), stop func()) {
	timed, cancel := context.WithCancelCause(ctx)
	ends := time.Now().Add(limit)
	timer := time.AfterFunc(limit, func() { cancel(context.DeadlineExceeded) })
	pause = func() func() {
		timer.Stop()
		left := time.Until(ends)
		return func() {
			ends = time.Now().Add(left)
			timer.Reset(left)
		}
	}
	return timed, pause, func() {
		timer.Stop()
		cancel(nil)
	}
}

// Times is ServerTime for one that waits for other documents no longer than wait, unless that is 0: waits ends then, and
// its time stands still while the server has the time.
func Times(ctx context.Context, server, wait time.Duration) (timed, waits context.Context, pause func() (resume func()), stop func()) {
	timed, ofServer, stopServer := ServerTime(ctx, server)
	if wait <= 0 {
		return timed, ctx, ofServer, stopServer
	}
	waits, ofWait, stopWait := ServerTime(ctx, wait)
	run := ofWait()
	pause = func() func() {
		resume := ofServer()
		run()
		return func() {
			run = ofWait()
			resume()
		}
	}
	return timed, waits, pause, func() {
		stopServer()
		stopWait()
	}
}

// Busy reports whether it was the wait for other documents that ended an exchange with a server (Times).
func Busy(timed, waits context.Context) bool {
	return context.Cause(waits) == context.DeadlineExceeded && context.Cause(timed) == nil
}

// ReadBody reads a response and waits for its turn (Turn). A large one is read past its first largeDocument bytes only
// once there is a place for it: eight that wait would be more than all that is made of one. pause is called before each
// wait, and what it returns once there is more to read: the server is not the one to be timed. ctx ends the waits, not the
// reading. done says, once, that the body is no longer needed.
func ReadBody(ctx context.Context, r io.Reader, pause func() (resume func()), kind Kind) (body []byte, done func(), err error) {
	body, err = io.ReadAll(io.LimitReader(r, largeDocument))
	if err != nil {
		return nil, nil, err
	}
	if len(body) < largeDocument {
		pause()
		if kind.Page {
			return body, func() {}, nil
		}
		done, err = Turn(ctx, len(body), kind.Person)
		return body, done, err
	}
	resume := pause()
	next := func() {} // of the pages nobody waits for
	var own chan struct{}
	switch {
	case kind.Person:
		own = asked
	case kind.Page:
		if next, err = enter(ctx, pages, nil); err != nil {
			return nil, nil, err
		}
	}
	leave, err := enter(ctx, bodies, own)
	if err != nil {
		next()
		return nil, nil, err
	}
	resume()
	worked := func() {}
	if body, err = io.ReadAll(io.MultiReader(bytes.NewReader(body), r)); err == nil {
		pause()
		worked, err = Turn(ctx, len(body), kind.Person)
	}
	if err != nil {
		leave()
		next()
		return nil, nil, err
	}
	return body, func() { worked(); leave(); next() }, nil
}

// giveUp is deferred by the one that waited: a panic leaves its caller no result to say Done of.
func giveUp(done func()) {
	if v := recover(); v != nil {
		done()
		panic(v)
	}
}
