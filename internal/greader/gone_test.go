package greader

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"
)

// A sync app that drops its request is no error of the server's, whatever the request was doing.
func TestARequestTheAppDroppedIsNoError(t *testing.T) {
	t.Parallel()
	var logs bytes.Buffer
	h := newHarness(t, harnessOpts{logger: slog.New(slog.NewTextHandler(&logs, nil))})
	gone, drop := context.WithCancel(t.Context())
	drop()
	for _, known := range []bool{false, true} { // the account is looked up, or remembered from the request before
		if known {
			require.Equal(t, http.StatusOK, h.get("/reader/api/0/user-info").Code)
			logs.Reset()
		}
		for _, path := range []string{"/accounts/ClientLogin?Email=owner&Passwd=x", "/reader/api/0/subscription/list", "/reader/api/0/stream/items/ids?s=user/-/state/com.google/reading-list&n=10"} {
			r := httptest.NewRequestWithContext(gone, http.MethodGet, base+path, nil)
			r.Header.Set("Authorization", "GoogleLogin auth="+h.tok)
			h.h.ServeHTTP(httptest.NewRecorder(), r)
			require.Empty(t, logs.String(), path)
		}
	}
}
