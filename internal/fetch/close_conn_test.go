package fetch

import (
	"crypto/tls"
	"io"
	"net"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// Closing a connection does not wait for its host to read.
func TestClosingASecureConnectionDoesNotWait(t *testing.T) {
	t.Parallel()
	cert := httptest.NewUnstartedServer(nil)
	cert.StartTLS()
	t.Cleanup(cert.Close)
	l, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: cert.TLS.Certificates})
	require.NoError(t, err)
	t.Cleanup(func() { _ = l.Close() })
	go func() {
		if conn, err := l.Accept(); err == nil {
			t.Cleanup(func() { _ = conn.Close() })
			_ = conn.(*tls.Conn).Handshake() // and reads nothing any more
		}
	}()
	dial := NewClient(ClientOptions{}).transport(variant{allowPrivate: true, insecureTLS: true}).DialTLSContext
	require.NotNil(t, dial)
	conn, err := dial(t.Context(), "tcp", l.Addr().String())
	require.NoError(t, err)
	raw := conn.(interface{ NetConn() net.Conn }).NetConn()
	require.IsType(t, promptConn{}, raw.(*limitedConn).Conn, "its writes have a time limit")
	go func() {
		for err := error(nil); err == nil; {
			_, err = raw.Write(make([]byte, 64<<10))
		}
	}()
	time.Sleep(300 * time.Millisecond) // until nothing more fits on the way
	start := time.Now()
	_ = conn.Close()
	require.Less(t, time.Since(start), 2*time.Second)
}

// A write that the other end does not take ends with its connection.
func TestAWriteHasATimeLimit(t *testing.T) {
	t.Parallel()
	near, far := net.Pipe() // a write waits for its reader
	defer far.Close()
	_, err := promptConn{near, 50 * time.Millisecond}.Write([]byte("x"))
	require.ErrorIs(t, err, os.ErrDeadlineExceeded)
	_, err = near.Write([]byte("x"))
	require.ErrorIs(t, err, io.ErrClosedPipe)
}
