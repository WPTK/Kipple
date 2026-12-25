package extract

import (
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/fetch"
)

// The limit is of the page in UTF-8 too, which is what the parser holds.
func TestExtractRefusesAPageTooLargeInUTF8(t *testing.T) {
	srv := page(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=windows-1252")
		n := 300 << 10
		if r.URL.Path == "/more" {
			n = 400 << 10
		}
		_, _ = w.Write([]byte(article("<!--" + strings.Repeat("\x80", n) + "-->" + longBody()))) // three bytes each
	})
	ex := newExtractor(func(o *Options) { o.MaxBody = 1 << 20 })
	res, err := ex.Extract(t.Context(), Target{URL: srv.URL + "/", AllowPrivate: true, FeedHost: "127.0.0.1"})
	require.NoError(t, err)
	require.Contains(t, res.Text, "quick brown fox")
	_, err = ex.Extract(t.Context(), Target{URL: srv.URL + "/more", AllowPrivate: true, FeedHost: "127.0.0.1"})
	require.EqualError(t, err, "the page is larger than 1 MiB")
}

// A large page is worked on when no large feed is, and the wait is not its server's time. That time has a limit all the
// same, and the caller may set a shorter one.
func TestExtractTakesTurnsWithLargeFeeds(t *testing.T) {
	const limit = 500 * time.Millisecond
	stall := make(chan struct{})
	srv := page(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(article("<!--" + strings.Repeat("x", 1<<20) + "-->" + longBody())))
		if r.URL.Path == "/stalls" {
			w.(http.Flusher).Flush()
			<-stall
		}
	})
	defer close(stall)
	target := func(path string) Target {
		return Target{URL: srv.URL + path, AllowPrivate: true, FeedHost: "127.0.0.1", Timeout: limit}
	}
	feed, err := fetch.Turn(t.Context(), 1<<20, false)
	require.NoError(t, err)
	type outcome struct {
		res Result
		err error
	}
	extracted := make(chan outcome, 1)
	go func() {
		res, err := newExtractor().Extract(t.Context(), target("/"))
		extracted <- outcome{res, err}
	}()
	select {
	case <-extracted:
		feed()
		t.Fatal("it did not wait for the feed")
	case <-time.After(2 * limit):
	}
	feed()
	out := <-extracted
	require.NoError(t, out.err)
	require.Contains(t, out.res.Text, "quick brown fox")

	start := time.Now()
	_, err = newExtractor().Extract(t.Context(), target("/stalls"))
	require.EqualError(t, err, "could not read the page: context deadline exceeded")
	var ee *Error
	require.ErrorAs(t, err, &ee)
	require.True(t, ee.Transient)
	require.Less(t, time.Since(start), 10*time.Second, "the extractor's own limit is 15 seconds")
	next, err := fetch.Turn(t.Context(), 1<<20, false) // both gave up their turn
	require.NoError(t, err)
	next()
}

// A caller that does not wait long for the others hears that they are busy, which says nothing about the page. The time
// the server takes is not part of that wait. Another one hears when the page waits, for its site is done with then.
func TestExtractWaitsForOthersOnlySoLong(t *testing.T) {
	const wait = 300 * time.Millisecond
	size := 1 << 20
	srv := page(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/slow" {
			time.Sleep(2 * wait)
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(article("<!--" + strings.Repeat("x", size) + "-->" + longBody())))
	})
	var waits atomic.Int32
	target := func(path string) Target {
		return Target{URL: srv.URL + path, AllowPrivate: true, FeedHost: "127.0.0.1", Wait: wait, Waits: func() { waits.Add(1) }}
	}
	_, err := newExtractor().Extract(t.Context(), target("/slow"))
	require.NoError(t, err)

	feed, err := fetch.Turn(t.Context(), 1<<20, false)
	require.NoError(t, err)
	waits.Store(0)
	start := time.Now()
	_, err = newExtractor().Extract(t.Context(), target("/"))
	require.ErrorIs(t, err, ErrBusy)
	require.GreaterOrEqual(t, time.Since(start), wait)
	require.Less(t, time.Since(start), 10*time.Second)
	require.NotZero(t, waits.Load())
	size = 1000
	waits.Store(0)
	_, err = newExtractor().Extract(t.Context(), target("/"))
	require.NoError(t, err, "a small page waits for nothing")
	require.NotZero(t, waits.Load(), "and its site is done with once it is read")
	feed()
}

// The picture of a page is listed with the article, so its address is no longer than one may be.
func TestExtractLeavesOutAnAddressTooLongForAPicture(t *testing.T) {
	srv := page(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(article(`<p><img src="/` + strings.Repeat("p", 5000) + `.png"></p>` + longBody())))
	})
	res, err := newExtractor().Extract(t.Context(), Target{URL: srv.URL, AllowPrivate: true, FeedHost: "127.0.0.1"})
	require.NoError(t, err)
	require.Empty(t, res.ImageURL)
}
