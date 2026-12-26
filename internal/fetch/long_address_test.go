package fetch

import (
	"net/http"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// A redirect to an address longer than feedurl.MaxGiven is followed and not recorded.
func TestLongAddressesASiteGivesAreNotKept(t *testing.T) {
	t.Parallel()
	const feed = "https://a.example/feed"
	short, long := "https://b.example/"+strings.Repeat("x", 400), "https://b.example/"+strings.Repeat("x", 600)
	hops := []Hop{{Status: 301, From: feed, To: short}}
	require.Equal(t, RedirectSet, DecideRedirect(feed, RedirectState{}, short, hops).Action)
	require.Equal(t, RedirectClear, DecideRedirect(feed, RedirectState{}, long, hops).Action)
	require.Equal(t, RedirectClear, DecideRedirect(feed, RedirectState{To: long, Kind: "permanent", Count: 2}, long, hops).Action)
	require.Equal(t, RedirectSet, DecideRedirect(long+"/old", RedirectState{}, long, hops).Action, "a feed that was given a long address may move to one no longer")
	require.Equal(t, RedirectClear, DecideRedirect(long, RedirectState{}, long+"x", hops).Action, "not to a longer one")
	require.Equal(t, RedirectMigrate, DecideRedirect("http"+strings.TrimPrefix(long, "https"), RedirectState{}, long, hops).Action, "its own address on https")
}

// The log says so when the feed moved to such an address for good. A temporary redirect to one is ordinary.
func TestARedirectNotRecordedIsNoted(t *testing.T) {
	long := "/feed/" + strings.Repeat("a", 600)
	srv, c := feedServer(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/moved":
			http.Redirect(w, r, long, http.StatusMovedPermanently)
		case "/elsewhere":
			http.Redirect(w, r, long, http.StatusFound)
		default:
			serveRSS(w, r)
		}
	})
	res := doFetch(t, c, snapFor(srv.URL+"/moved"))
	require.Equal(t, OutcomeOK, res.Outcome, res.ErrMsg)
	require.Equal(t, RedirectClear, res.Redirect.Action)
	require.Equal(t, []string{"redirect_not_recorded: the address redirected to is longer than 500 characters"}, res.Notes)
	require.Empty(t, doFetch(t, c, snapFor(srv.URL+"/elsewhere")).Notes)
}
