package main

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/favicon"
	"github.com/WPTK/kipple/internal/maint"
	"github.com/WPTK/kipple/internal/sched"
	"github.com/WPTK/kipple/internal/store"
)

// No test sees the real environment: a developer's shell may still carry the old variables, and a start would
// refuse them. A test that wants some gives lookupEnv a map (withEnv).
func TestMain(m *testing.M) {
	if len(os.Args) == 2 && os.Args[1] == readPage { // a server in a test starts this program to read a page
		if err := run(os.Args[1:]); err != nil {
			os.Exit(1)
		}
		return
	}
	lookupEnv = func(string) (string, bool) { return "", false }
	os.Exit(m.Run())
}

func withEnv(t *testing.T, vars map[string]string) {
	t.Helper()
	old := lookupEnv
	t.Cleanup(func() { lookupEnv = old })
	lookupEnv = func(name string) (string, bool) { v, ok := vars[name]; return v, ok }
}

func TestLegacyEnvRefusesAMovedDataFolderOrPort(t *testing.T) {
	for _, tc := range []struct {
		name string
		vars map[string]string
		want []string // substrings of the refusal; nil means none
	}{
		{"nothing set", nil, nil},
		{"empty counts as unset", map[string]string{"KIPPLE_DATA": "", "KIPPLE_ADDR": "  "}, nil},
		{"the image's own values", map[string]string{"KIPPLE_DATA": "/data", "KIPPLE_ADDR": ":1919"}, nil},
		{"a trailing slash", map[string]string{"KIPPLE_DATA": "/data/"}, nil},
		{"every address on the default port", map[string]string{"KIPPLE_ADDR": "0.0.0.0:1919"}, nil},
		{"every address, written the IPv6 way", map[string]string{"KIPPLE_ADDR": "[::]:1919"}, nil},
		{"loopback only would widen to the network", map[string]string{"KIPPLE_ADDR": "127.0.0.1:1919"}, []string{`KIPPLE_ADDR is set to "127.0.0.1:1919"`, "127.0.0.1:8080:1919"}},
		{"a LAN address would widen to the network", map[string]string{"KIPPLE_ADDR": "192.168.1.5:1919"}, []string{`KIPPLE_ADDR is set to "192.168.1.5:1919"`}},
		{"IPv6 loopback would widen to the network", map[string]string{"KIPPLE_ADDR": "[::1]:1919"}, []string{`KIPPLE_ADDR is set to "[::1]:1919"`}},
		{"tuning values never refuse", map[string]string{"KIPPLE_LOG_LEVEL": "debug", "KIPPLE_FETCH_WORKERS": "99", "KIPPLE_USERNAME": "me"}, nil},
		{"data moved", map[string]string{"KIPPLE_DATA": "/srv/kipple"}, []string{`KIPPLE_DATA is set to "/srv/kipple"`, "/data", "claim", "move its contents up", "--data DIR"}},
		{"data inside the image's folder", map[string]string{"KIPPLE_DATA": "/data/kipple"}, []string{`KIPPLE_DATA is set to "/data/kipple"`, "move its contents up into /data"}},
		{"port moved", map[string]string{"KIPPLE_ADDR": ":8080"}, []string{`KIPPLE_ADDR is set to ":8080"`, ":1919", "ports:", "--listen ADDR"}},
		{"an address that cannot be a listen address", map[string]string{"KIPPLE_ADDR": "8080"}, []string{`KIPPLE_ADDR is set to "8080"`}},
		{"both", map[string]string{"KIPPLE_ADDR": "127.0.0.1:9090", "KIPPLE_DATA": "/mnt/k"}, []string{"KIPPLE_DATA", "KIPPLE_ADDR"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			withEnv(t, tc.vars)
			err := readLegacyEnv().refusal(false, false)
			if tc.want == nil {
				require.NoError(t, err)
				return
			}
			require.Error(t, err)
			require.NotContains(t, err.Error(), "always") // untrue once --listen is given
			for _, w := range tc.want {
				require.Contains(t, err.Error(), w)
			}
		})
	}
}

func TestRunServeRefusesBeforeTouchingTheDataFolder(t *testing.T) {
	withEnv(t, map[string]string{"KIPPLE_DATA": "/srv/old-place"})
	opts, _ := serveSetup(t, "127.0.0.1:0")
	err := runServe(opts)
	require.ErrorContains(t, err, "KIPPLE_DATA is set to")
	require.NoFileExists(t, opts.Data+"/kipple.db", "a refused start never opens a database")
	require.NoFileExists(t, opts.Data+"/kipple.lock")
}

func settingOf(t *testing.T, db *store.DB, key string) (any, bool) {
	t.Helper()
	m, err := db.MergedSettings(context.Background())
	require.NoError(t, err)
	stored, err := db.StoredSettings(context.Background(), []string{key})
	require.NoError(t, err)
	return m[key], stored[key]
}

func TestLegacyEnvCopiesTheTuningValuesOnce(t *testing.T) {
	ctx := context.Background()
	db := openDB(t)
	makeAccount(t, db)
	withEnv(t, map[string]string{
		"KIPPLE_LOG_LEVEL": "Warning", "KIPPLE_LOG_GREADER_FORMS": "true", "KIPPLE_FETCH_WORKERS": "12", "KIPPLE_FETCH_PER_HOST": "3",
		"KIPPLE_PUBLIC_URL": "https://rss.example.com", "KIPPLE_SCHED_TICK": "5s", "KIPPLE_PASSWORD": "left-over", "KIPPLE_DATA": "/data",
	})
	var buf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&buf, nil))
	require.NoError(t, readLegacyEnv().copyInto(ctx, db, logger))

	for key, want := range map[string]any{store.SettingLogLevel: "warn", store.SettingLogReaderForms: true, store.SettingFetchWorkers: float64(12), store.SettingFetchPerHost: float64(3)} {
		got, stored := settingOf(t, db, key)
		require.True(t, stored, key)
		require.EqualValues(t, want, got, key)
	}
	require.True(t, db.LegacyEnvDone(ctx))
	require.Equal(t, []string{"KIPPLE_DATA", "KIPPLE_PASSWORD", "KIPPLE_PUBLIC_URL", "KIPPLE_LOG_LEVEL", "KIPPLE_LOG_GREADER_FORMS", "KIPPLE_FETCH_WORKERS", "KIPPLE_FETCH_PER_HOST", "KIPPLE_SCHED_TICK"},
		db.LegacyEnvNames(ctx), "every old variable that is set, in a fixed order")
	require.Contains(t, buf.String(), "remove them")
	_, stored := settingOf(t, db, store.SettingPublicURL)
	require.False(t, stored, "the address settings were stored by 1.x already; nothing is copied over them")

	// Once: Settings changed a value and the variable stays set; the next start leaves it alone.
	require.NoError(t, db.SetSettings(ctx, map[string]any{store.SettingFetchWorkers: 5}))
	withEnv(t, map[string]string{"KIPPLE_FETCH_WORKERS": "20", "KIPPLE_LOG_LEVEL": "debug"})
	require.NoError(t, readLegacyEnv().copyInto(ctx, db, quiet))
	require.Equal(t, 5, db.IntSetting(ctx, store.SettingFetchWorkers, 8))
	require.Equal(t, "WARN", db.LogLevel(ctx).String())
	require.Equal(t, []string{"KIPPLE_LOG_LEVEL", "KIPPLE_FETCH_WORKERS"}, db.LegacyEnvNames(ctx), "the record follows the variables set at this start")

	// The owner removes them: the next start clears the list, so About stops naming them.
	withEnv(t, nil)
	require.NoError(t, readLegacyEnv().copyInto(ctx, db, quiet))
	require.Empty(t, db.LegacyEnvNames(ctx))
	require.True(t, db.LegacyEnvDone(ctx))
	require.Equal(t, 5, db.IntSetting(ctx, store.SettingFetchWorkers, 8))
}

func TestLegacyEnvExplicitFlagsAreNotRefused(t *testing.T) {
	withEnv(t, map[string]string{"KIPPLE_DATA": "/srv/old", "KIPPLE_ADDR": "127.0.0.1:1919"})
	require.Error(t, readLegacyEnv().refusal(false, false))
	require.Error(t, readLegacyEnv().refusal(true, false), "the data folder is still wrong")
	require.Error(t, readLegacyEnv().refusal(false, true), "the address is still wrong")
	require.NoError(t, readLegacyEnv().refusal(true, true))

	opts, err := parseServeFlags([]string{"--listen", "127.0.0.1:0", "--data", t.TempDir()}, io.Discard)
	require.NoError(t, err)
	require.True(t, opts.ListenGiven && opts.DataGiven)
	opts, err = parseServeFlags(nil, io.Discard)
	require.NoError(t, err)
	require.False(t, opts.ListenGiven || opts.DataGiven)
}

func TestRunServeAcceptsExplicitFlagsOverOldVariables(t *testing.T) {
	withEnv(t, map[string]string{"KIPPLE_DATA": "/srv/old", "KIPPLE_ADDR": ":8080"})
	opts, _ := serveSetup(t, "127.0.0.1:0")
	opts.ListenGiven, opts.DataGiven = true, true
	oldH, oldSig, oldListen, oldLog := newWebHandler, stopSignals, listenTCP, slog.Default()
	t.Cleanup(func() { newWebHandler, stopSignals, listenTCP = oldH, oldSig, oldListen; slog.SetDefault(oldLog) })
	_, stop, done := startServe(t, opts)
	stop()
	require.NoError(t, waitDone(t, done), "the flags were given, so the old variables are not looked at")
}

func TestLegacyEnvKeepsWhatSettingsAlreadyHolds(t *testing.T) {
	ctx := context.Background()
	db := openDB(t)
	makeAccount(t, db)
	require.NoError(t, db.SetSettings(ctx, map[string]any{store.SettingFetchWorkers: 4}))
	withEnv(t, map[string]string{"KIPPLE_FETCH_WORKERS": "16", "KIPPLE_FETCH_PER_HOST": "4"})
	var buf bytes.Buffer
	require.NoError(t, readLegacyEnv().copyInto(ctx, db, slog.New(slog.NewTextHandler(&buf, nil))))
	require.Equal(t, 4, db.IntSetting(ctx, store.SettingFetchWorkers, 8), "a stored value is the only owner")
	require.Equal(t, 4, db.IntSetting(ctx, store.SettingFetchPerHost, 2), "the one with no row is copied")
	require.Contains(t, buf.String(), "already holds another value")
}

func TestLegacyEnvLogsInvalidValuesAndStartsAnyway(t *testing.T) {
	ctx := context.Background()
	db := openDB(t)
	makeAccount(t, db)
	withEnv(t, map[string]string{
		"KIPPLE_LOG_LEVEL": "loud", "KIPPLE_LOG_GREADER_FORMS": "maybe", "KIPPLE_FETCH_WORKERS": "0", "KIPPLE_FETCH_PER_HOST": "many",
	})
	var buf bytes.Buffer
	require.NoError(t, readLegacyEnv().copyInto(ctx, db, slog.New(slog.NewTextHandler(&buf, nil))))
	for _, key := range []string{store.SettingLogLevel, store.SettingLogReaderForms, store.SettingFetchWorkers, store.SettingFetchPerHost} {
		_, stored := settingOf(t, db, key)
		require.False(t, stored, "an invalid value is not copied: "+key)
	}
	require.Equal(t, 4, strings.Count(buf.String(), "was not copied into Settings"))
	require.True(t, db.LegacyEnvDone(ctx), "the copy is still marked done, and the names recorded")
	require.Len(t, db.LegacyEnvNames(ctx), 4)
}

func TestLegacyEnvClampsAFetchValueAboveTheNewMaximum(t *testing.T) {
	ctx := context.Background()
	db := openDB(t)
	makeAccount(t, db)
	withEnv(t, map[string]string{"KIPPLE_FETCH_WORKERS": "64", "KIPPLE_FETCH_PER_HOST": "1000"})
	var buf bytes.Buffer
	require.NoError(t, readLegacyEnv().copyInto(ctx, db, slog.New(slog.NewTextHandler(&buf, nil))))
	require.Equal(t, store.MaxFetchWorkers, db.IntSetting(ctx, store.SettingFetchWorkers, 8), "Kipple 1.x accepted 64; the nearest allowed value is kept")
	require.Equal(t, store.MaxFetchPerHost, db.IntSetting(ctx, store.SettingFetchPerHost, 2))
	require.Contains(t, buf.String(), "largest value Settings allows")
}

func TestLegacyEnvWaitsForTheAccount(t *testing.T) {
	ctx := context.Background()
	db := openDB(t)
	withEnv(t, map[string]string{"KIPPLE_FETCH_WORKERS": "12"})
	require.NoError(t, readLegacyEnv().copyInto(ctx, db, quiet))
	require.False(t, db.LegacyEnvDone(ctx), "setup mode: nothing is done, nothing recorded")
	require.Equal(t, []string{}, db.LegacyEnvNames(ctx))

	makeAccount(t, db)
	require.NoError(t, readLegacyEnv().copyInto(ctx, db, quiet))
	require.True(t, db.LegacyEnvDone(ctx), "the first start with an account does it")
	require.Equal(t, 12, db.IntSetting(ctx, store.SettingFetchWorkers, 8))
}

func TestLegacyEnvWithNoVariablesRecordsNone(t *testing.T) {
	ctx := context.Background()
	db := openDB(t)
	makeAccount(t, db)
	withEnv(t, nil)
	var buf bytes.Buffer
	require.NoError(t, readLegacyEnv().copyInto(ctx, db, slog.New(slog.NewTextHandler(&buf, nil))))
	require.True(t, db.LegacyEnvDone(ctx))
	require.Equal(t, []string{}, db.LegacyEnvNames(ctx))
	require.Empty(t, buf.String(), "nothing to say")
}

// The whole start: a 1.x library (an account, no marker) started on 2.0 applies the copied values in the same start.
func TestRunServeCopiesTheOldVariablesOnTheFirstStart(t *testing.T) {
	oldH, oldSig, oldListen, oldLog := newWebHandler, stopSignals, listenTCP, slog.Default()
	t.Cleanup(func() { newWebHandler, stopSignals, listenTCP = oldH, oldSig, oldListen; slog.SetDefault(oldLog) })
	newWebHandler = func(func() string) (http.Handler, error) { return http.NotFoundHandler(), nil }
	quiesceHTTP(t)
	oldBG := startBackground
	t.Cleanup(func() { startBackground = oldBG })
	var workers, perHost int
	startBackground = func(s *sched.Scheduler, _ *maint.Maint, _ *favicon.Finder) { workers, perHost = s.Limits() }
	opts, _ := serveSetup(t, "127.0.0.1:0")
	db := openDir(t, opts.Data)
	makeAccount(t, db)
	require.NoError(t, db.Close())
	withEnv(t, map[string]string{"KIPPLE_FETCH_WORKERS": "7", "KIPPLE_FETCH_PER_HOST": "3", "KIPPLE_PUBLIC_URL": "https://rss.example.com"})

	_, stop, done := startServe(t, opts)
	stop()
	require.NoError(t, waitDone(t, done))
	require.Equal(t, 7, workers, "the copied values reach the scheduler in the same start")
	require.Equal(t, 3, perHost)
	db = openDir(t, opts.Data)
	defer db.Close()
	require.Equal(t, 7, db.IntSetting(context.Background(), store.SettingFetchWorkers, 8))
	require.Equal(t, []string{"KIPPLE_PUBLIC_URL", "KIPPLE_FETCH_WORKERS", "KIPPLE_FETCH_PER_HOST"}, db.LegacyEnvNames(context.Background()))
}

// A fresh volume with the old account variables set opens the claim page; the log says so, and names only the
// account variables.
func TestLegacyEnvWarnsWhenSetupModeFollowsOldAccountVariables(t *testing.T) {
	withEnv(t, map[string]string{"KIPPLE_USERNAME": "me", "KIPPLE_PASSWORD": "secret-left-over", "KIPPLE_LOG_LEVEL": "debug"})
	var buf bytes.Buffer
	readLegacyEnv().warnAccountVariables(slog.New(slog.NewTextHandler(&buf, nil)))
	out := buf.String()
	require.Contains(t, out, "open to whoever reaches it first")
	require.Contains(t, out, "KIPPLE_USERNAME")
	require.Contains(t, out, "KIPPLE_PASSWORD")
	require.NotContains(t, out, "KIPPLE_LOG_LEVEL")
	require.NotContains(t, out, "secret-left-over", "a value is never logged")

	withEnv(t, map[string]string{"KIPPLE_LOG_LEVEL": "debug"})
	buf.Reset()
	readLegacyEnv().warnAccountVariables(slog.New(slog.NewTextHandler(&buf, nil)))
	require.Empty(t, buf.String(), "no account variable, nothing to say")
}

// The same fresh volume through a whole start: the warning is logged by runServe in setup mode, and not with an account.
func TestRunServeWarnsAboutOldAccountVariablesOnlyInSetupMode(t *testing.T) {
	oldH, oldSig, oldListen, oldLog := newWebHandler, stopSignals, listenTCP, slog.Default()
	t.Cleanup(func() { newWebHandler, stopSignals, listenTCP = oldH, oldSig, oldListen; slog.SetDefault(oldLog) })
	newWebHandler = func(func() string) (http.Handler, error) { return http.NotFoundHandler(), nil }
	quiesceHTTP(t)
	withEnv(t, map[string]string{"KIPPLE_USERNAME": "me", "KIPPLE_PASSWORD": "x"})
	opts, _ := serveSetup(t, "127.0.0.1:0")
	out := captureStdout(t, func() {
		_, stop, done := startServe(t, opts)
		stop()
		require.NoError(t, waitDone(t, done))
	})
	require.Contains(t, out, "old account variables are set")
}

// captureStdout returns what f writes to os.Stdout (the server's logger opens it when runServe starts).
func captureStdout(t *testing.T, f func()) string {
	t.Helper()
	r, w, err := os.Pipe()
	require.NoError(t, err)
	old := os.Stdout
	os.Stdout = w
	got := make(chan string, 1)
	go func() { b, _ := io.ReadAll(r); got <- string(b) }()
	func() {
		defer func() { os.Stdout = old; _ = w.Close() }()
		f()
	}()
	return <-got
}

// The commands that take --data refuse a moved data folder like the server does, unless --data names the folder.
func TestCommandsRefuseAMovedDataFolderUnlessGivenTheFlag(t *testing.T) {
	withEnv(t, map[string]string{"KIPPLE_DATA": "/srv/old-place"})
	dir := t.TempDir()
	for name, run := range map[string]func() error{
		"restore":      func() error { return runRestore([]string{"x.zip", "--yes"}) },
		"password":     func() error { return runPassword([]string{"--stdin"}) },
		"api-password": func() error { return runAPIPassword(nil) },
		"address":      func() error { return runAddress(nil, io.Discard, io.Discard) },
		"import":       func() error { return runImport([]string{"-"}) },
	} {
		err := run()
		require.ErrorContains(t, err, `KIPPLE_DATA is set to "/srv/old-place"`, name)
		require.ErrorContains(t, err, "--data", name)
	}
	_, got, err := splitDataFlag([]string{"--data", dir})
	require.NoError(t, err, "an explicit folder is the owner's choice")
	require.Equal(t, dir, got)
	require.NoError(t, refuseMovedData(true))
}
