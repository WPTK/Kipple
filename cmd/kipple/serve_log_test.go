package main

import (
	"context"
	"log"
	"log/slog"
	"net/http"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/store"
)

// The server's log is Kipple's own: what Go's library writes to the standard log is left out at every Log detail, and the
// panic of a handler is an error, so it is there at every one.
func TestRunServeLogsPanicsAndNotTheStandardLog(t *testing.T) {
	oldH, oldSig, oldListen, oldLog := newWebHandler, stopSignals, listenTCP, slog.Default()
	t.Cleanup(func() { newWebHandler, stopSignals, listenTCP = oldH, oldSig, oldListen; slog.SetDefault(oldLog) })
	newWebHandler = func(func() string) (http.Handler, error) {
		return http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
			log.Print("a note of the library")
			panic("a fault in a handler")
		}), nil
	}
	quiesceHTTP(t)
	for _, detail := range []string{"debug", "error"} {
		opts, _ := serveSetup(t, "127.0.0.1:0")
		db := openDir(t, opts.Data)
		require.NoError(t, db.SetSettings(context.Background(), map[string]any{store.SettingLogLevel: detail}))
		require.NoError(t, db.Close())
		out := captureStdout(t, func() {
			base, stop, done := startServe(t, opts)
			defer stop()
			tr := &http.Transport{Proxy: nil}
			defer tr.CloseIdleConnections()
			_, err := (&http.Client{Transport: tr}).Get(base + "/a-page")
			require.Error(t, err, "the panic ends the connection")
			stop()
			require.NoError(t, waitDone(t, done))
		})
		require.NotContains(t, out, "a note of the library", detail)
		require.Contains(t, out, "a fault in a handler", detail)
	}
}
