package fetch

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// A host has 32 KiB to set up a secure connection. A certificate of 500 names fits in it; past it the fetch fails and says
// why.
func TestHandshakeSizeLimit(t *testing.T) {
	t.Parallel()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	for _, tc := range []struct {
		names   int // of about 50 bytes each
		refused bool
	}{{1, false}, {500, false}, {1000, true}} {
		tpl := &x509.Certificate{SerialNumber: big.NewInt(1), NotAfter: time.Now().Add(time.Hour)}
		for i := range tc.names {
			tpl.DNSNames = append(tpl.DNSNames, fmt.Sprintf("a-name-of-the-usual-length-%05d.host.example.com", i))
		}
		der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
		require.NoError(t, err)
		srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(`<rss version="2.0"><channel><title>A blog</title></channel></rss>`))
		}))
		srv.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}}}
		srv.StartTLS()
		snap := snapFor(srv.URL + "/feed")
		snap.AllowPrivateNet, snap.AllowInsecureTLS = true, true
		res := doFetch(t, NewClient(ClientOptions{}), snap)
		srv.Close()
		require.Equal(t, tc.refused, res.ErrClass != "", "%d names, %d bytes: %s", tc.names, len(der), res.ErrMsg)
		if tc.refused {
			require.Contains(t, res.ErrMsg, "more than a secure connection takes to set up")
		}
	}
}
