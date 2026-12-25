package greader

import (
	"bytes"
	"context"
	"errors"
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

// Nor when it goes away in the middle of the list of ids, where a write fails. One that fails while the app is there is.
func TestAListOfIDsTheAppDroppedIsNoError(t *testing.T) {
	t.Parallel()
	var logs bytes.Buffer
	h := newHarness(t, harnessOpts{logger: slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))})
	seedN(h, h.addFeed("https://a.example/f", "A", ""), 1300, nil) // just more than is written at once
	for _, tc := range []struct {
		gone  bool
		level string
	}{{true, "DEBUG"}, {false, "ERROR"}} {
		logs.Reset()
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		drop := func() {}
		if tc.gone {
			drop = cancel
		}
		r := httptest.NewRequestWithContext(ctx, http.MethodGet, base+"/reader/api/0/stream/items/ids?s=user/-/state/com.google/reading-list&n=1300", nil)
		r.Header.Set("Authorization", "GoogleLogin auth="+h.tok)
		h.h.ServeHTTP(brokenWriter{httptest.NewRecorder(), drop}, r)
		require.Contains(t, logs.String(), "level="+tc.level+` msg="greader: stream ids aborted"`)
	}
}

// brokenWriter fails every write, and calls drop first: net/http ends the request's context when a write fails.
type brokenWriter struct {
	*httptest.ResponseRecorder
	drop func()
}

func (w brokenWriter) Write([]byte) (int, error) {
	w.drop()
	return 0, errors.New("broken pipe")
}
