package api

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/discover"
	"github.com/WPTK/kipple/internal/store"
)

// Why an address could not be added is said without the transport's own words.
func TestDiscoveryErrorSaysNothingOfTheTransport(t *testing.T) {
	t.Parallel()
	get := func(err error) error { return &url.Error{Op: "Get", URL: "https://x.test/f", Err: err} }
	for want, err := range map[string]error{
		"Kipple could not connect to that site. Check the address, or try again later.":                                                         get(io.EOF),
		"That site has no secure connection. Enter its address with http:// in front.":                                                          get(http.ErrSchemeMismatch),
		"Kipple could not make a secure connection to that site. Check the address, or try again later.":                                        get(tls.RecordHeaderError{Msg: "first record does not look like a TLS handshake"}),
		"Kipple could not make a secure connection to that site. Its security certificate is not valid. Check the address, or try again later.": get(x509.UnknownAuthorityError{}),
		"This feed needs a login, which cannot be given here. Instead, " + importForLogin:                                                       &discover.StatusError{Code: 401},
		"The site answered, but with an error: HTTP 403 Forbidden. Check the address, or try again later.":                                      &discover.StatusError{Code: 403},
	} {
		code, msg := discoveryError(err)
		require.Equal(t, "unreachable", code)
		require.Equal(t, want, msg)
	}
	_, msg := discoveryError(get(&net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connectex: refused")}))
	require.NotContains(t, msg, "connectex")
}

// A refused login or address is explained with what the add dialog and Edit feed show.
func TestFeedRefusalsNameWhatIsOnTheScreen(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	code, body, _ := h.api(c, "POST", "/api/feeds", `{"url":"https://bob:pw@a.example/feed"}`)
	require.Equal(t, 400, code)
	require.Equal(t, "Take the user name and password out of the address. If the feed needs them, "+importForLogin, body["message"])

	id := h.storeFeed("https://a.example/feed")
	path := "/api/feeds/" + sid(id)
	for _, tc := range []struct{ body, code, field, message string }{
		{`{"url":"  "}`, "bad_request", "url", "enter the address of the feed"},
		{`{"custom_title":"` + strings.Repeat("x", 201) + `"}`, "bad_request", "custom_title", "the title can be at most 200 characters, on one line"},
		{`{"http_auth":"nocolon"}`, "bad_request", "http_auth", "type the login as user:password"},
		{`{"http_auth":"a:` + strings.Repeat("x", 501) + `"}`, "bad_request", "http_auth", "the login can be at most 500 characters, on one line"},
		{`{"user_agent":"` + strings.Repeat("x", 501) + `"}`, "bad_request", "user_agent", "the user agent can be at most 500 characters, on one line"},
		{`{"url":"https://bob:pw@a.example/f"}`, "invalid_url", "", "Take the user name and password out of the address and type them under Advanced, in Login for this feed."},
	} {
		status, body, _ := h.api(c, "PATCH", path, tc.body)
		require.Equal(t, 400, status, tc.body)
		require.Equal(t, tc.code, body["error"], tc.body)
		require.Equal(t, tc.message, body["message"])
		if tc.field != "" {
			require.Equal(t, tc.field, body["field"])
		}
	}
}

// A feed that may reach the owner's network loses that at an address on another site. The refusal of such an address
// names the box that keeps it, not the one that is ticked already.
func TestPatchFeedPrivateAddressOnAnotherSiteNamesTheKeepBox(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	id := h.storeFeed("http://10.20.30.5/f", func(f *store.NewFeed) { f.AllowPrivateNet = true })
	path := "/api/feeds/" + sid(id)
	code, body, _ := h.api(c, "PATCH", path, `{"url":"http://10.20.30.6/f"}`)
	require.Equal(t, 400, code)
	require.Equal(t, msgPrivateAddress+`tick "Keep for the new address" and save again.`, body["message"])

	// With the option taken away in the same edit there is nothing to keep.
	code, body, _ = h.api(c, "PATCH", path, `{"url":"http://10.20.30.6/f","allow_private_net":false}`)
	require.Equal(t, 400, code)
	require.Contains(t, body["message"], "Unsafe options")
}
