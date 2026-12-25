package api

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"
)

// A request its reader dropped fails with the context's error wherever it was. That is no fault of the server, so the
// log of an install says nothing of it; at the debug level it is there. Not parallel: the store logs through the default
// logger.
func TestARequestTheReaderDroppedIsNoError(t *testing.T) {
	var logs bytes.Buffer
	log := slog.New(slog.NewTextHandler(&logs, nil))
	h := newHarness(t, func(o *Options) { o.Logger = log })
	c := h.login()
	old := slog.Default()
	slog.SetDefault(log)
	defer slog.SetDefault(old)
	logs.Reset()

	gone, drop := context.WithCancel(t.Context())
	drop()
	h.do("GET", "/api/bootstrap", "", func(r *http.Request) { r.AddCookie(c); *r = *r.WithContext(gone) })
	h.do("POST", "/api/auth/login", loginBody(testPass), func(r *http.Request) { *r = *r.WithContext(gone) })
	s := h.srv
	s.mode.mu.Lock()
	s.mode.stale = true
	s.mode.mu.Unlock()
	s.snapshot(gone)
	s.imageSecret(gone)
	_, ok := s.imageSecret(t.Context()) // so the flags are looked up
	require.True(t, ok)
	s.imageRewriters(gone, []int64{1}, false)
	s.privateNetHosts(gone, map[int64]int{1: netExceptionFlags})
	s.serveOptions(gone, 1)
	s.db.FetchSettings(gone)
	require.Empty(t, logs.String())

	rec := httptest.NewRecorder()
	s.serverError(rec, "list items", fmt.Errorf("store: begin write: %w", context.Canceled))
	require.Equal(t, http.StatusInternalServerError, rec.Code, "whoever is still there is told")
	require.Empty(t, logs.String())
	s.serverError(httptest.NewRecorder(), "list items", context.DeadlineExceeded)
	s.serverError(httptest.NewRecorder(), "list items", errors.New("disk on fire"))
	require.Contains(t, logs.String(), `level=ERROR msg="api: list items" err="context deadline exceeded"`)
	require.Contains(t, logs.String(), `level=ERROR msg="api: list items" err="disk on fire"`)
}
