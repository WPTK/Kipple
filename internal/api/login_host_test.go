package api

import (
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// A new address that is a web page is saved as the feed that the page links. A login, whether it is typed with the address
// or stored for the feed, goes with it only on the same host and never from https to plain http.
func TestEditKeepsALoginWhereItWasEntered(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ name, was, typed, login, links, saved, kept string }{
		{"typed, same host", "https://old.example/feed", "https://a.example/", "bob:pw", "/feed", "https://a.example/feed", "bob:pw"},
		{"typed, another host", "https://old.example/feed", "https://a.example/", "bob:pw", "https://b.example/feed", "", ""},
		{"typed, plain http", "https://old.example/feed", "https://a.example/", "bob:pw", "http://a.example/feed", "", ""},
		{"stored, same host", "https://a.example/old", "https://a.example/", "", "/feed", "https://a.example/feed", "ann:pw"},
		{"stored, another host", "https://a.example/old", "https://a.example/", "", "https://b.example/feed", "https://b.example/feed", ""},
		{"stored, plain http", "https://a.example/old", "https://a.example/", "", "http://a.example/feed", "http://a.example/feed", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t, func(o *Options) {
				o.Guard = func(_, _, _ bool) http.RoundTripper {
					return roundTripFunc(func(r *http.Request) (*http.Response, error) {
						kind, body := "application/rss+xml", rssBody
						if r.URL.Path == "/" {
							kind, body = "text/html", `<html><head><link rel="alternate" type="application/rss+xml" href="`+tc.links+`"></head></html>`
						}
						return &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Content-Type": {kind}}, Body: io.NopCloser(strings.NewReader(body)), Request: r}, nil
					})
				}
			})
			c := h.login()
			id := h.storeFeed(tc.was)
			h.exec("UPDATE feeds SET http_auth = 'ann:pw' WHERE id = ?", id)
			patch := map[string]any{"url": tc.typed}
			if tc.login != "" {
				patch["http_auth"] = tc.login
			}
			code, body, _ := h.api(c, "PATCH", "/api/feeds/"+sid(id), jsonStr(patch))
			if tc.saved == "" {
				require.Equal(t, 422, code, body)
				require.Contains(t, body["message"], tc.links, "the message names the feed's own address")
				require.Equal(t, tc.was, h.feedRow(id, "url").String, "nothing is saved")
				require.Equal(t, "ann:pw", h.feedRow(id, "http_auth").String)
				return
			}
			require.Equal(t, 200, code, body)
			require.Equal(t, tc.saved, h.feedRow(id, "url").String)
			require.Equal(t, tc.kept, h.feedRow(id, "http_auth").String)
		})
	}
}
