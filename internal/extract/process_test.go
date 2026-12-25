package extract

import (
	"bytes"
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// The process that reads a page is this test program, as it is Kipple itself in Kipple.
func TestMain(m *testing.M) {
	if len(os.Args) == 2 {
		switch os.Args[1] {
		case "read-page":
			if err := ReadPage(os.Stdin, os.Stdout); err != nil {
				os.Exit(1)
			}
			return
		case "panic":
			panic("of the parser; " + os.Getenv("KIPPLE_TEST_SECRET"))
		case "nothing":
			return
		}
	}
	os.Exit(m.Run())
}

func rep(s string, n int) string { return strings.Repeat(s, n) }

func inItsOwn(o *Options) { o.Process = []string{os.Args[0], "read-page"} }

func otherTime(t *testing.T, d time.Duration) {
	least := leastTime
	leastTime = d
	t.Cleanup(func() { leastTime = least })
}

// tables is a page of 7 KB for each of n tables in each other, which readability copies the attributes of all of them down.
func tables(n int) string {
	var b strings.Builder
	for i := range n {
		b.WriteString("<table><tr><td")
		for j := range 980 {
			fmt.Fprintf(&b, " a%d-%d", i, j)
		}
		b.WriteString(">")
	}
	return article("<p>" + rep(para, 4) + "</p>" + b.String() + "<p>" + rep(para, 4) + "</p>" + rep("</td></tr></table>", n))
}

// What a process of its own makes of a page is what this one does.
func TestAPageReadInAProcessOfItsOwnIsTheSame(t *testing.T) {
	pages := map[string]string{
		"/story":  article(`<p><img src="a.png"> <a href="../b?x=1&amp;y=2">caf` + "\xe9" + `</a></p>` + longBody()),
		"/empty":  "<html><body></body></html>",
		"/many":   article(rep("<i></i>", maxElems+1) + longBody()),
		"/larger": article("<!--" + rep("\x80", 400<<10) + "-->" + longBody()),
	}
	srv := page(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/moved" {
			http.Redirect(w, r, "/story", http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=windows-1252")
		_, _ = w.Write([]byte(pages[r.URL.Path]))
	})
	limit := func(o *Options) { o.MaxBody = 1 << 20 }
	otherTime(t, 2*time.Minute) // the machine may be busy
	for _, path := range []string{"/story", "/moved", "/empty", "/many", "/larger"} {
		target := Target{URL: srv.URL + path, AllowPrivate: true, FeedHost: "127.0.0.1"}
		here, errHere := newExtractor(limit).Extract(t.Context(), target)
		there, errThere := newExtractor(limit, inItsOwn).Extract(t.Context(), target)
		require.Equal(t, errHere, errThere, path)
		require.Equal(t, here, there, path)
		require.Equal(t, path == "/story" || path == "/moved", errHere == nil, path)
	}
}

// A page that takes too long or too much memory is given up, however small it is, and the next one is read.
func TestAPageThatTakesTooMuchIsGivenUp(t *testing.T) {
	pages := map[string]string{
		"/long":  tables(60),
		"/large": article(`<p class="` + rep("a ", 9<<19) + `">` + para + "</p>" + longBody()),
		"/story": article(longBody()),
	}
	srv := page(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(pages[r.URL.Path]))
	})
	read := func(path string) (Result, error) {
		return newExtractor(inItsOwn).Extract(t.Context(), Target{URL: srv.URL + path, AllowPrivate: true, FeedHost: "127.0.0.1"})
	}
	var failed *Error
	otherTime(t, 2*time.Minute)
	most := mostMemory
	mostMemory = 48 << 20 // it has several times that for long enough to be seen, whatever the machine does
	defer func() { mostMemory = most }()
	_, err := read("/large")
	require.ErrorContains(t, err, "takes more than 48 MB of memory")
	require.ErrorAs(t, err, &failed)
	require.False(t, failed.Transient, "it is the same the next time")

	mostMemory = most
	leastTime = time.Second
	start := time.Now()
	_, err = read("/long")
	require.ErrorContains(t, err, "took longer than 1 seconds")
	require.ErrorAs(t, err, &failed)
	require.True(t, failed.Transient, "the machine may have been busy")
	require.Less(t, time.Since(start), 10*time.Second)

	leastTime = time.Minute
	res, err := read("/story")
	require.NoError(t, err)
	require.Contains(t, res.Text, "quick brown fox")
}

// When nobody waits for the page any more, neither does its process.
func TestAProcessEndsWithTheRequest(t *testing.T) {
	srv := page(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(tables(120)))
	})
	otherTime(t, time.Minute)
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	start := time.Now()
	_, err := newExtractor(inItsOwn).Extract(ctx, Target{URL: srv.URL, AllowPrivate: true, FeedHost: "127.0.0.1"})
	require.Error(t, err)
	require.Less(t, time.Since(start), 20*time.Second)
	require.NoError(t, reading.take(t.Context(), true))
	reading.give()
}

// A process that fails is a failure of the page, which can be tried again, and the log says what happened. It is given
// nothing of Kipple's own environment.
func TestAProcessThatFails(t *testing.T) {
	t.Setenv("KIPPLE_TEST_SECRET", "hidden")
	srv := page(t, func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(article(longBody()))) })
	for command, want := range map[string]string{"panic": "panic: of the parser", "nothing": "EOF", "": "executable file not found"} {
		var log bytes.Buffer
		ex := newExtractor(func(o *Options) {
			o.Process = []string{os.Args[0], command}
			if command == "" {
				o.Process = []string{"there-is-no-such-program"}
			}
			o.Logger = slog.New(slog.NewTextHandler(&log, nil))
		})
		_, err := ex.Extract(t.Context(), Target{URL: srv.URL, AllowPrivate: true, FeedHost: "127.0.0.1"})
		var failed *Error
		require.ErrorAs(t, err, &failed, command)
		require.Equal(t, Error{Msg: "the page could not be processed", Transient: true}, *failed)
		require.Contains(t, log.String(), want)
		require.NotContains(t, log.String(), "hidden")
	}
}

// One page is read at a time. A person waits for the one that is read and for other people, not for those of feeds.
func TestOnePageIsReadAtATime(t *testing.T) {
	require.NoError(t, reading.take(t.Context(), false))
	order := make(chan string)
	standing := func() int {
		reading.mu.Lock()
		defer reading.mu.Unlock()
		return len(reading.people) + len(reading.others)
	}
	for i, who := range []string{"feed 1", "feed 2", "person 1", "feed 3", "person 2"} {
		go func() {
			err := reading.take(t.Context(), strings.HasPrefix(who, "person"))
			if err != nil {
				who = err.Error()
			}
			order <- who
			reading.give()
		}()
		require.Eventually(t, func() bool { return standing() == i+1 }, 10*time.Second, time.Millisecond)
	}
	soon, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	for _, person := range []bool{true, false} {
		require.ErrorIs(t, reading.take(soon, person), context.DeadlineExceeded)
	}
	reading.give()
	for _, who := range []string{"person 1", "person 2", "feed 1", "feed 2", "feed 3"} {
		require.Equal(t, who, <-order)
	}

	// One whose time is up as it gets its turn has it or gives it on: there is always a next.
	for range 200 {
		require.NoError(t, reading.take(t.Context(), false))
		ctx, cancel := context.WithCancel(t.Context())
		took := make(chan error)
		go func() { took <- reading.take(ctx, true) }()
		go cancel()
		reading.give()
		if <-took == nil {
			reading.give()
		}
	}
	require.NoError(t, reading.take(t.Context(), true))
	require.Zero(t, standing())
	defer reading.give()
	srv := page(t, func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(article(longBody()))) })
	_, err := newExtractor(inItsOwn).Extract(t.Context(), Target{URL: srv.URL, AllowPrivate: true, FeedHost: "127.0.0.1", Wait: 100 * time.Millisecond})
	require.ErrorIs(t, err, ErrBusy)
}
