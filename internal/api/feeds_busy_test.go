package api

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/discover"
	"github.com/WPTK/kipple/internal/fetch"
	"github.com/WPTK/kipple/internal/store"
)

// While Kipple works on another large feed for too long, adding one says so instead of blaming its site, and so does a
// change of address, which is not saved unread: the address could be a page.
func TestALargeFeedCannotBeAddedWhileKippleIsBusy(t *testing.T) {
	wait := discover.FindWait
	discover.FindWait = 200 * time.Millisecond
	t.Cleanup(func() { discover.FindWait = wait })
	pad := "<!--" + strings.Repeat("x", 1<<20) + "-->"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		switch r.URL.Path {
		case "/large":
			_, _ = io.WriteString(w, `<html><head><link rel="alternate" type="application/rss+xml" href="/feed"></head>`+pad+`</html>`)
		case "/small":
			_, _ = io.WriteString(w, `<html><head><link rel="alternate" type="application/rss+xml" href="/large-feed"></head></html>`)
		default:
			_, _ = io.WriteString(w, `<rss version="2.0"><channel><title>t</title>`+pad+`</channel></rss>`)
		}
	}))
	t.Cleanup(srv.Close)
	h := newHarness(t)
	c := h.login()
	id := h.storeFeed(srv.URL+"/old", func(f *store.NewFeed) { f.AllowPrivateNet = true })

	done, err := fetch.Turn(t.Context(), 1<<20, false)
	require.NoError(t, err)
	defer done()
	for _, path := range []string{"/large", "/small"} { // itself, or the feed that it links
		for _, req := range [][2]string{{"POST", "/api/feeds"}, {"PATCH", fmt.Sprintf("/api/feeds/%d", id)}} {
			code, body, rec := h.api(c, req[0], req[1], jsonStr(map[string]any{"url": srv.URL + path, "allow_private_net": true}))
			require.Equal(t, http.StatusServiceUnavailable, code, "%s %s: %v", req[0], path, body)
			require.Equal(t, "busy", body["error"])
			require.Equal(t, "5", rec.Header().Get("Retry-After"))
		}
	}
	require.Equal(t, srv.URL+"/old", h.feedRow(id, "url").String)
}

// The feed that a page links is looked up in what is left of the same wait, not in one of its own: the answer must come
// before the server's own limit for one. On a clock of its own, so not parallel to another that takes every large
// document's turn.
func TestAPageAndTheFeedItLinksShareOneWait(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h := newHarness(t, func(o *Options) {
			o.Guard = served(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/page" {
					time.Sleep(9 * time.Second) // nearly all that a site has
					w.Header().Set("Content-Type", "text/html")
					_, _ = io.WriteString(w, `<html><head><link rel="alternate" type="application/rss+xml" href="/feed"></head></html>`)
					return
				}
				_, _ = io.WriteString(w, `<rss version="2.0"><channel><title>t</title><!--`+strings.Repeat("x", 1<<20)+`--></channel></rss>`)
			})
		})
		c := h.login()
		id := h.storeFeed("https://a.example/old")
		done, err := fetch.Turn(t.Context(), 1<<20, false)
		require.NoError(t, err)
		defer done()
		for _, req := range [][2]string{{"POST", "/api/feeds"}, {"PATCH", fmt.Sprintf("/api/feeds/%d", id)}} {
			asked := time.Now()
			code, body, _ := h.api(c, req[0], req[1], `{"url":"https://a.example/page"}`)
			require.Equal(t, http.StatusServiceUnavailable, code, "%s: %v", req[0], body)
			require.Equal(t, "busy", body["error"])
			require.Equal(t, discover.FindWait, time.Since(asked), req[0])
		}
	})
}

// served is a Guard whose every request is answered by h, without a network: in a synctest bubble a wait for one would
// hold the clock.
func served(h http.HandlerFunc) func(bool, bool, bool) http.RoundTripper {
	return func(bool, bool, bool) http.RoundTripper {
		return roundTripFunc(func(r *http.Request) (*http.Response, error) {
			rec := httptest.NewRecorder()
			h(rec, r)
			resp := rec.Result()
			resp.Request = r
			return resp, nil
		})
	}
}
