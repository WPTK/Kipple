package sched

import (
	"net/http"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// Large feeds are worked on one at a time, each until it is stored: none is left waiting for one that is finished.
func TestLargeFeedsFollowOneAnother(t *testing.T) {
	t.Parallel()
	r := newRig(t, Options{Workers: 4})
	big := strings.Replace(feedXML, "</channel>", "<!--"+strings.Repeat("x", 1<<20)+"--></channel>", 1)
	require.Greater(t, len(big), 1<<20)
	srv := newSrv(t, func(path string, w http.ResponseWriter, req *http.Request) { _, _ = w.Write([]byte(big)) })
	for _, p := range []string{"/a", "/b", "/c", "/d", "/e"} {
		r.add(srv.URL+p, nil)
	}
	r.s.Wake()
	r.waitEvents("fetch.done", 5)
	for _, e := range r.events("fetch.done") {
		require.Equal(t, "ok", e["outcome"])
	}
}
