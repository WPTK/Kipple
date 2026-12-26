package fetch_test

import (
	"crypto/tls"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"golang.org/x/net/http2"

	"github.com/WPTK/kipple/internal/fakedns"
	"github.com/WPTK/kipple/internal/fetch"
)

// The connections that wait for another request are few. It is so for HTTP/2 too, whose connections net/http's own limit
// does not close.
func TestFewConnectionsStayIdle(t *testing.T) {
	fakedns.Install(t, func(string) []netip.Addr { return []netip.Addr{netip.MustParseAddr("127.0.0.1")} })
	for _, proto := range []string{"HTTP/1.1", "HTTP/2.0"} {
		var open atomic.Int32
		srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, r.Proto) }))
		srv.EnableHTTP2 = true
		srv.Config.ConnState = func(_ net.Conn, s http.ConnState) {
			switch s {
			case http.StateNew:
				open.Add(1)
			case http.StateClosed:
				open.Add(-1)
			}
		}
		srv.StartTLS()
		t.Cleanup(srv.Close)
		_, port, _ := strings.Cut(srv.Listener.Addr().String(), ":")
		rt := fetch.NewClient(fetch.ClientOptions{}).Transport(true, true, proto == "HTTP/1.1")
		for i := range 60 { // at most 48 are opened between two closings
			req, err := http.NewRequest(http.MethodGet, "https://h"+strconv.Itoa(i)+".example:"+port, http.NoBody)
			require.NoError(t, err)
			resp, err := rt.RoundTrip(req)
			require.NoError(t, err)
			body, _ := io.ReadAll(resp.Body)
			require.NoError(t, resp.Body.Close())
			require.Equal(t, proto, string(body))
		}
		require.Eventually(t, func() bool { return open.Load() <= 32 }, 3*time.Second, 10*time.Millisecond, "%s: %d are open", proto, open.Load())
	}
}

// An HTTP/2 connection keeps a buffer of the largest frame it was sent, so Kipple allows the least there is.
func TestHTTP2FramesAreSmall(t *testing.T) {
	t.Parallel()
	cert := httptest.NewUnstartedServer(nil)
	cert.StartTLS()
	t.Cleanup(cert.Close)
	l, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{NextProtos: []string{"h2"}, Certificates: cert.TLS.Certificates})
	require.NoError(t, err)
	t.Cleanup(func() { _ = l.Close() })
	size := make(chan uint32, 1)
	go func() {
		conn, err := l.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = io.ReadFull(conn, make([]byte, len(http2.ClientPreface)))
		f, _ := http2.NewFramer(conn, conn).ReadFrame()
		if s, ok := f.(*http2.SettingsFrame); ok {
			v, given := s.Value(http2.SettingMaxFrameSize)
			if !given {
				v = 16 << 10 // the protocol's own
			}
			size <- v
		}
	}()
	req, err := http.NewRequest(http.MethodGet, "https://"+l.Addr().String(), http.NoBody)
	require.NoError(t, err)
	_, err = fetch.NewClient(fetch.ClientOptions{}).Transport(true, true, false).RoundTrip(req)
	require.Error(t, err, "the server hangs up")
	require.EqualValues(t, 16<<10, <-size)
}
