package fetch

import (
	"context"
	"io"
	"net/http"
	"runtime"
	"runtime/debug"
	"runtime/metrics"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/sanitize"
)

func TestTurnMakesLargeDocumentsWait(t *testing.T) {
	ctx := t.Context()
	done, err := Turn(ctx, largeDocument, false)
	require.NoError(t, err)

	for range 8 { // a small one never waits
		small, err := Turn(ctx, mediumDocument-1, false)
		require.NoError(t, err)
		defer small()
	}

	second := make(chan func())
	go func() {
		d, err := Turn(ctx, largeDocument, false)
		if err == nil {
			second <- d
		}
	}()
	select {
	case <-second:
		t.Fatal("two large documents at once")
	case <-time.After(100 * time.Millisecond):
	}
	done()
	(<-second)()

	// A wait ends with its context, and leaves nothing behind.
	done, err = Turn(ctx, largeDocument, false)
	require.NoError(t, err)
	short, cancel := context.WithTimeout(ctx, 20*time.Millisecond)
	defer cancel()
	_, err = Turn(short, largeDocument, false)
	require.ErrorIs(t, err, context.DeadlineExceeded)
	done()
	done, err = Turn(ctx, largeDocument, false)
	require.NoError(t, err)
	done()
}

// Those between small and large are worked on together up to the size of one large document, in the order they came, and
// do not wait for a large one.
func TestMediumDocumentsShareTheirRoom(t *testing.T) {
	largeDone, err := Turn(t.Context(), largeDocument, false)
	require.NoError(t, err)
	defer largeDone()

	const half = largeDocument / 2
	first, err := Turn(t.Context(), half, false)
	require.NoError(t, err)
	second, err := Turn(t.Context(), half, false)
	require.NoError(t, err)

	waiting := func() int {
		medium.mu.Lock()
		defer medium.mu.Unlock()
		return len(medium.waiting)
	}
	come := func(ctx context.Context, size int) chan func() {
		before := waiting()
		in := make(chan func(), 1)
		go func() {
			done, err := Turn(ctx, size, false)
			if err != nil {
				close(in)
				return
			}
			in <- done
		}()
		require.Eventually(t, func() bool { return waiting() == before+1 }, 10*time.Second, time.Millisecond)
		return in
	}
	ctx, cancel := context.WithCancel(t.Context())
	whole := come(ctx, largeDocument-1)
	after := come(t.Context(), mediumDocument)
	first()
	select {
	case <-whole:
		t.Fatal("more than there is room for")
	case <-after:
		t.Fatal("before one that came first")
	case <-time.After(100 * time.Millisecond):
	}
	cancel() // one that gives up keeps nobody out
	_, ok := <-whole
	require.False(t, ok)
	(<-after)()
	second()
	require.Equal(t, largeDocument, medium.free)
	require.Zero(t, waiting())
}

// Of large bodies only so many are read, or wait for their turn, at once. A small one is read whatever there is.
func TestLargeBodiesAreReadAFewAtATime(t *testing.T) {
	never := func() func() { return func() {} }
	bodies := make([]*io.PipeWriter, largeBodies+2)
	begun := make(chan int)
	read := make(chan func())
	for i := range bodies {
		r, w := io.Pipe()
		bodies[i] = w
		go func() {
			_, done, err := ReadBody(t.Context(), r, never, Kind{})
			if err == nil {
				read <- done
			}
		}()
		go func() {
			_, _ = w.Write(make([]byte, largeDocument))
			_, _ = w.Write([]byte("x")) // read only by one that goes on
			begun <- i
		}()
	}
	var first []int
	for range largeBodies {
		first = append(first, <-begun)
	}
	select {
	case <-begun:
		t.Fatal("one more is read")
	case <-time.After(100 * time.Millisecond):
	}
	small, done, err := ReadBody(t.Context(), strings.NewReader("small"), never, Kind{})
	require.NoError(t, err)
	require.Equal(t, "small", string(small))
	done()

	// Somebody who waits for one has it although the others are all being read, and so has the next after that.
	large := rep("x", largeDocument+1)
	_, done, err = ReadBody(t.Context(), strings.NewReader(large), never, Kind{Person: true})
	require.NoError(t, err)
	soon, end := context.WithTimeout(t.Context(), 100*time.Millisecond)
	_, _, err = ReadBody(soon, strings.NewReader(large), never, Kind{Person: true})
	end()
	require.ErrorIs(t, err, context.DeadlineExceeded, "one of them at a time")
	done()
	_, done, err = ReadBody(t.Context(), strings.NewReader(large), never, Kind{Person: true})
	require.NoError(t, err)
	done()

	// One that fails makes room for the next, and so does one that is no longer needed.
	_ = bodies[first[0]].CloseWithError(io.ErrUnexpectedEOF)
	next := <-begun
	for _, i := range append(first[1:], next) {
		_ = bodies[i].Close()
	}
	(<-read)()
	last := <-begun
	_ = bodies[last].Close()
	for range largeBodies {
		(<-read)()
	}

	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	for range 30 { // whatever is free
		for _, size := range []int{mediumDocument, largeDocument} {
			_, done, err := ReadBody(ctx, strings.NewReader(rep("x", size)), never, Kind{})
			if err == nil {
				done()
			}
			require.ErrorIs(t, err, context.Canceled)
		}
	}
}

// The place that is kept for a person is taken only when there is no other, and one that gives up leaves none taken.
func TestAPersonTakesTheirOwnPlaceLast(t *testing.T) {
	never := func() func() { return func() {} }
	body := func(ctx context.Context) (func(), error) {
		_, done, err := ReadBody(ctx, strings.NewReader(rep("x", largeDocument)), never, Kind{Person: true})
		return done, err
	}
	for range 20 { // not by chance
		done, err := body(t.Context())
		require.NoError(t, err)
		require.Len(t, bodies, 1)
		require.Empty(t, asked)
		done()
	}
	done, err := body(t.Context())
	require.NoError(t, err)
	for taken := range largeBodies { // it waits for the first one to be worked on
		if taken > 0 {
			bodies <- struct{}{}
		}
		soon, end := context.WithTimeout(t.Context(), 20*time.Millisecond)
		_, err = body(soon)
		end()
		require.ErrorIs(t, err, context.DeadlineExceeded)
		require.Len(t, bodies, 1+taken)
		require.Empty(t, asked)
	}
	for range largeBodies - 1 {
		<-bodies
	}
	done()
	require.Empty(t, bodies)
}

// Web pages leave feeds their room: only a large one waits for its turn, and of those nobody waits for one has a place.
func TestWebPagesLeaveFeedsTheirRoom(t *testing.T) {
	places := 0 // that were given: the reading goes on
	pause := func() func() { return func() { places++ } }
	read := func(size int, kind Kind) (func(), error) {
		soon, end := context.WithTimeout(t.Context(), 100*time.Millisecond)
		defer end()
		_, done, err := ReadBody(soon, strings.NewReader(rep("x", size)), pause, kind)
		return done, err
	}
	for range 3 {
		done, err := read(largeDocument-1, Kind{Page: true})
		require.NoError(t, err)
		defer done()
	}
	require.Equal(t, largeDocument, medium.free)

	first, err := read(largeDocument, Kind{Page: true})
	require.NoError(t, err)
	_, err = read(largeDocument, Kind{Page: true})
	require.ErrorIs(t, err, context.DeadlineExceeded)
	require.Equal(t, 1, places)
	_, err = read(largeDocument, Kind{Page: true, Person: true})
	require.ErrorIs(t, err, context.DeadlineExceeded, "it is not its turn")
	require.Equal(t, 2, places)
	first()
	for range largeBodies { // one that finds no place gives up the one it has among the pages
		bodies <- struct{}{}
	}
	_, err = read(largeDocument, Kind{Page: true})
	require.ErrorIs(t, err, context.DeadlineExceeded)
	for range largeBodies {
		<-bodies
	}
	again, err := read(largeDocument, Kind{Page: true})
	require.NoError(t, err)
	again()
	require.Empty(t, bodies)
	require.Empty(t, pages)
	require.False(t, large.taken)
}

// The time a feed waits for others is not its server's: it still has all of its own after it. What the server takes is
// counted whatever the size.
func TestWaitingIsNotTheServersTime(t *testing.T) {
	const limit = 500 * time.Millisecond
	big := strings.Replace(rssBody, "<item>", "<!--"+strings.Repeat("x", 4*largeDocument)+"--><item>", 1)
	stall := make(chan struct{})
	srv, _ := feedServer(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(big[:len(big)-1]))
		if r.URL.Path == "/stalls" {
			w.(http.Flusher).Flush()
			<-stall
		}
		_, _ = w.Write([]byte(big[len(big)-1:]))
	})
	defer close(stall)
	c := NewClient(ClientOptions{ClientTimeout: limit})

	for range largeBodies {
		bodies <- struct{}{}
	}
	fetched := make(chan *Result)
	go func() { fetched <- doFetch(t, c, snapFor(srv.URL)) }()
	time.Sleep(2 * limit)
	for range largeBodies {
		<-bodies
	}
	require.Equal(t, OutcomeOK, (<-fetched).Outcome)

	res := doFetch(t, c, snapFor(srv.URL+"/stalls"))
	require.Equal(t, ClassTimeout, res.ErrClass)
	require.False(t, res.Cancelled)
	require.Empty(t, bodies)
	require.False(t, large.taken)
}

// Large documents are in memory whatever the collector does, so the soft limit allows for each while it is there.
func TestTheMemoryLimitAllowsForLargeDocuments(t *testing.T) {
	before := debug.SetMemoryLimit(1 << 40)
	defer debug.SetMemoryLimit(before)
	limit := func() int64 { return debug.SetMemoryLimit(-1) }

	done, err := Turn(t.Context(), largeDocument, false)
	require.NoError(t, err)
	require.EqualValues(t, 1<<40+largeDocument+workRoom, limit(), "it, and what is made of it")
	ctx, cancel := context.WithCancel(t.Context())
	left := make(chan error)
	for range 2 {
		go func() { _, err := Turn(ctx, 10<<20, false); left <- err }()
	}
	require.Eventually(t, func() bool { return limit() == 1<<40+largeDocument+workRoom+20<<20 }, 10*time.Second, time.Millisecond)
	cancel()
	require.Error(t, <-left)
	require.Error(t, <-left)
	require.EqualValues(t, 1<<40+largeDocument+workRoom, limit())
	done()
	require.EqualValues(t, 1<<40, limit())
}

// A fetch holds its turn until its result is stored, gives it up when the reading of the document fails in a way
// nothing expects, and is cancelled, not failed, when the server stops during its wait.
func TestFetchHoldsItsTurn(t *testing.T) {
	big := strings.Replace(rssBody, "<item>", "<!--"+strings.Repeat("x", largeDocument)+"--><item>", 1)
	srv, c := feedServer(t, func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(big)) })
	free := func() bool {
		large.mu.Lock()
		defer large.mu.Unlock()
		return !large.taken
	}

	res := c.Fetch(t.Context(), snapFor(srv.URL), t0)
	require.Equal(t, OutcomeOK, res.Outcome)
	require.False(t, free())

	ctx, cancel := context.WithCancel(t.Context())
	waited := make(chan *Result)
	go func() { waited <- c.Fetch(ctx, snapFor(srv.URL), t0) }()
	select {
	case <-waited:
		t.Fatal("it did not wait for the first to be stored")
	case <-time.After(300 * time.Millisecond):
	}
	cancel()
	require.True(t, (<-waited).Cancelled)

	res.Done()
	require.True(t, free())
	res.Done() // once more is no harm
	require.True(t, free())
	new(Result).Done()

	require.PanicsWithValue(t, "the parser", func() {
		done, err := Turn(t.Context(), largeDocument, false)
		require.NoError(t, err)
		defer giveUp(done)
		panic("the parser")
	})
	require.True(t, free())
}

// most is the most megabytes of objects there are while f runs, more than before it, if the runtime's own collector gets
// nothing done.
func most(f func()) uint64 {
	defer debug.SetGCPercent(debug.SetGCPercent(-1))
	defer debug.SetMemoryLimit(debug.SetMemoryLimit(1 << 40))
	objects := func() uint64 {
		m := []metrics.Sample{{Name: "/memory/classes/heap/objects:bytes"}}
		metrics.Read(m)
		return m[0].Value.Uint64() >> 20
	}
	runtime.GC()
	before := objects()
	done, top := make(chan struct{}), make(chan uint64)
	go func() {
		n := before
		for {
			select {
			case <-done:
				top <- n
				return
			case <-time.After(time.Millisecond):
				n = max(n, objects())
			}
		}
	}()
	f()
	close(done)
	return <-top - before
}

// A document does not leave more behind than the collector is waited for, and what is made of a few of its entries.
func TestADocumentWaitsForTheCollector(t *testing.T) {
	skipLargeTest(t)
	for name, entries := range map[string]string{
		"links in articles":                          numbered(400, "<item><guid>%d</guid><description>"+strings.Repeat(`&lt;a href="/x">word&lt;/a> `, 400)+"</description></item>"),
		"more entries than are kept, with odd dates": numbered(3000, "<item><guid>%d</guid>"+strings.Repeat("<pubDate>x</pubDate>", 6)+"</item>"),
		"pictures with long queries": numbered(400, `<item><guid>%[1]d</guid><enclosure type="image/png" url="https://e.example/%[1]d?`+
			strings.Repeat("a=b&amp;", 4000)+`"/></item>`),
		"many small extensions": numbered(2000, "<item><guid>%d</guid>"+strings.Repeat(`<x:a b="c"/>`, 100)+"</item>"),
		"one article":           "<item><guid>1</guid><description>" + strings.Repeat(`&lt;a href="/x">word&lt;/a> `, 90_000) + "</description></item>",
	} {
		allocs := allocated()
		n := most(func() {
			_, err := ParseFeed([]byte(`<rss version="2.0" xmlns:x="u:x"><channel><title>t</title>`+entries+"</channel></rss>"),
				ParseOptions{FeedURL: "https://e.example/", Content: sanitize.ContentIn})
			require.NoError(t, err, name)
		})
		require.Greater(t, (allocated()-allocs)>>20, uint64(150), "%s: MB allocated in all", name)
		require.Less(t, n, uint64(100), "%s: MB", name)
	}
}

// The time a server has stands still for as long as nobody waits for it, however often.
func TestServerTimeStandsStill(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		timed, pause, stop := ServerTime(t.Context(), 10*time.Second)
		defer stop()
		for range 4 {
			time.Sleep(2 * time.Second)
			resume := pause()
			time.Sleep(time.Hour)
			resume()
		}
		time.Sleep(1900 * time.Millisecond)
		require.NoError(t, timed.Err())
		time.Sleep(200 * time.Millisecond)
		require.Equal(t, context.DeadlineExceeded, context.Cause(timed))
	})
}

// A person waits for the one that has its turn and for other people, not for the rest.
func TestTurnsPeopleFirst(t *testing.T) {
	var turns Turns
	require.NoError(t, turns.Take(t.Context(), false))
	order := make(chan string)
	standing := func() int {
		turns.mu.Lock()
		defer turns.mu.Unlock()
		return len(turns.people) + len(turns.others)
	}
	for i, who := range []string{"feed 1", "feed 2", "person 1", "feed 3", "person 2"} {
		go func() {
			err := turns.Take(t.Context(), strings.HasPrefix(who, "person"))
			if err != nil {
				who = err.Error()
			}
			order <- who
			turns.Give()
		}()
		require.Eventually(t, func() bool { return standing() == i+1 }, 10*time.Second, time.Millisecond)
	}
	soon, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	for _, person := range []bool{true, false} {
		require.ErrorIs(t, turns.Take(soon, person), context.DeadlineExceeded)
	}
	turns.Give()
	for _, who := range []string{"person 1", "person 2", "feed 1", "feed 2", "feed 3"} {
		require.Equal(t, who, <-order)
	}

	// One whose time is up as it gets its turn has it or gives it on: there is always a next.
	for range 200 {
		require.NoError(t, turns.Take(t.Context(), false))
		ctx, cancel := context.WithCancel(t.Context())
		took := make(chan error)
		go func() { took <- turns.Take(ctx, true) }()
		go cancel()
		turns.Give()
		if <-took == nil {
			turns.Give()
		}
	}
	require.NoError(t, turns.Take(t.Context(), true))
	require.Zero(t, standing())
}

// So does a large document that a person waits for, however many feeds came before.
func TestALargeDocumentAPersonWaitsForIsNext(t *testing.T) {
	done, err := Turn(t.Context(), largeDocument, false)
	require.NoError(t, err)
	order := make(chan bool)
	for i, kind := range []Kind{{}, {}, {Person: true}} {
		go func() {
			_, done, err := ReadBody(t.Context(), strings.NewReader(strings.Repeat("x", largeDocument)), func() func() { return func() {} }, kind)
			if err == nil {
				order <- kind.Person
				done()
			}
		}()
		require.Eventually(t, func() bool {
			large.mu.Lock()
			defer large.mu.Unlock()
			return len(large.people)+len(large.others) == i+1
		}, 10*time.Second, time.Millisecond)
	}
	done()
	for _, person := range []bool{true, false, false} {
		require.Equal(t, person, <-order)
	}
}
