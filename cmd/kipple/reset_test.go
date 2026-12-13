package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/cookiejar"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/backup"
)

// resetClient is a signed-in browser stand-in against base.
type resetClient struct {
	t    *testing.T
	base string
	cl   *http.Client
}

func newResetClient(t *testing.T) *resetClient {
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	tr := &http.Transport{Proxy: nil}
	t.Cleanup(tr.CloseIdleConnections)
	return &resetClient{t: t, cl: &http.Client{Transport: tr, Jar: jar}}
}

func (c *resetClient) call(method, path, body string) (int, map[string]any) {
	c.t.Helper()
	req, err := http.NewRequest(method, c.base+path, bytes.NewReader([]byte(body)))
	require.NoError(c.t, err)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	req.Header.Set("X-Kipple-Client", "web")
	resp, err := c.cl.Do(req)
	require.NoError(c.t, err)
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	require.NoError(c.t, err)
	var out map[string]any
	_ = json.Unmarshal(b, &out)
	return resp.StatusCode, out
}

const resetTestPassword = "a-long-enough-password"

// callHost is call with another Host header.
func (c *resetClient) callHost(host, method, path string) (int, map[string]any) {
	c.t.Helper()
	req, err := http.NewRequest(method, c.base+path, nil)
	require.NoError(c.t, err)
	req.Host = host
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	req.Header.Set("X-Kipple-Client", "web")
	resp, err := c.cl.Do(req)
	require.NoError(c.t, err)
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	require.NoError(c.t, err)
	var out map[string]any
	_ = json.Unmarshal(b, &out)
	return resp.StatusCode, out
}

// The whole reset against the real server: sign in, reset, Kipple stops cleanly
// (exit 0), the next start moves the library into backup/pre-restore-* and comes
// up empty, in setup mode, answering at the same address (the server settings
// survive). A `no-env-account` file left by a Kipple before 2.0 is cleaned at start.
func TestRunServeAppliesAReset(t *testing.T) {
	oldH, oldSig, oldListen, oldLog := newWebHandler, stopSignals, listenTCP, slog.Default()
	t.Cleanup(func() { newWebHandler, stopSignals, listenTCP = oldH, oldSig, oldListen; slog.SetDefault(oldLog) })
	newWebHandler = func(func() string) (http.Handler, error) { return http.NotFoundHandler(), nil }
	quiesceHTTP(t)
	opts, _ := serveSetup(t, "127.0.0.1:0")
	dataDir := opts.Data

	base, stop, done := startServe(t, opts)
	defer stop()
	c := newResetClient(t)
	c.base = base
	code, out := c.call("POST", "/api/setup/account", `{"username":"owner","password":"`+resetTestPassword+`"}`)
	require.Less(t, code, 300, out)
	code, out = c.call("PATCH", "/api/settings", `{"server.public_url":"https://rss.example.test","security.allowed_hosts":["rss.example.test"]}`)
	require.Equal(t, http.StatusOK, code, out)

	code, out = c.call("POST", "/api/reset", `{"password":"`+resetTestPassword+`","phrase":"reset kipple"}`)
	require.Equal(t, http.StatusAccepted, code, out)
	require.NoError(t, waitDone(t, done), "a confirmed reset is a clean exit")
	require.FileExists(t, filepath.Join(dataDir, backup.MarkerFile))
	require.FileExists(t, filepath.Join(dataDir, backup.StagedFile))
	require.NoFileExists(t, filepath.Join(dataDir, "no-env-account"), "a reset leaves no file about the environment")
	// A file a reset of Kipple 1.x left behind.
	require.NoError(t, os.WriteFile(filepath.Join(dataDir, "no-env-account"), []byte("old\n"), 0o600))

	// The restart policy starts Kipple again.
	base, stop, done = startServe(t, opts)
	defer stop()
	c = newResetClient(t)
	c.base = base
	code, inst := c.callHost("rss.example.test", "GET", "/api/instance")
	require.Equal(t, http.StatusOK, code, "the public address still answers in setup mode")
	require.Equal(t, true, inst["setup"])
	code, _ = c.callHost("other.example.test", "GET", "/api/instance")
	require.Equal(t, http.StatusMisdirectedRequest, code, "and the allowed host names are kept, not widened")
	code, _ = c.call("POST", "/api/setup/account", `{"username":"second","password":"`+resetTestPassword+`"}`)
	require.Less(t, code, 300)
	stop()
	require.NoError(t, waitDone(t, done))

	require.NoFileExists(t, filepath.Join(dataDir, backup.MarkerFile))
	require.NoFileExists(t, filepath.Join(dataDir, "no-env-account"))
	dirs, err := filepath.Glob(filepath.Join(dataDir, "backup", "pre-restore-*"))
	require.NoError(t, err)
	require.Len(t, dirs, 1, "the old library is kept as a restore keeps it")
	kept, err := sql.Open("sqlite", "file:"+filepath.ToSlash(filepath.Join(dirs[0], "kipple.db"))+"?mode=ro")
	require.NoError(t, err)
	defer kept.Close()
	var name string
	require.NoError(t, kept.QueryRow("SELECT username FROM account").Scan(&name))
	require.Equal(t, "owner", name)
}
