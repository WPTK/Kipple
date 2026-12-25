package main

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/opml"
	"github.com/WPTK/kipple/internal/store"
)

func TestCLIRefusesToCreateOrMigrateTheDatabase(t *testing.T) {
	dir := t.TempDir()
	opmlFile := filepath.Join(dir, "in.opml")
	require.NoError(t, os.WriteFile(opmlFile, []byte(`<opml><body><outline text="A" xmlUrl="http://a.test/rss"/></body></opml>`), 0o600))

	// no database yet, or no such folder: every subcommand that needs one refuses and leaves nothing behind
	none := filepath.Join(dir, "none")
	for _, d := range []string{dir, none} {
		_, address := addr(t, "--data", d)
		_, clear := addr(t, "clear", "all", "--yes", "--data", d)
		for _, err := range []error{address, clear, runAPIPassword([]string{"--data", d}), runImport([]string{"--data", d, opmlFile})} {
			require.EqualError(t, err, "store: database does not exist yet; start `kipple serve` once first")
		}
	}
	_, err := os.Stat(filepath.Join(dir, "kipple.db"))
	require.True(t, os.IsNotExist(err), "a CLI never creates the database")
	_, err = os.Stat(none)
	require.True(t, os.IsNotExist(err), "nor the folder")

	// once serve has initialised it, import works and leaves the server's WAL alone
	server, err := store.Open(context.Background(), store.Options{Path: filepath.Join(dir, "kipple.db"), Logger: quiet})
	require.NoError(t, err)
	t.Cleanup(func() { _ = server.Close() })
	require.NoError(t, runImport([]string{"--data", dir, opmlFile}))
	st, err := os.Stat(filepath.Join(dir, "kipple.db-wal"))
	require.NoError(t, err)
	require.Positive(t, st.Size(), "the CLI's close did not truncate the WAL")
	var n int
	require.NoError(t, server.Reader().QueryRow("SELECT count(*) FROM feeds WHERE url = 'http://a.test/rss'").Scan(&n))
	require.Equal(t, 1, n)
}

// Asking for help, after a command too, prints every command and is no error; --version is `kipple version`.
func TestCLIHelpAndVersion(t *testing.T) {
	said := func(args ...string) string {
		t.Helper()
		old := os.Stdout
		f, err := os.Create(filepath.Join(t.TempDir(), "out"))
		require.NoError(t, err)
		defer f.Close()
		os.Stdout = f
		defer func() { os.Stdout = old }()
		require.NoError(t, run(args), args)
		b, err := os.ReadFile(f.Name())
		require.NoError(t, err)
		return string(b)
	}
	help := said("help")
	for _, args := range [][]string{{"--help"}, {"-h"}, {"serve", "--help"}, {"healthcheck", "-h"}, {"import", "--help"}, {"address", "clear", "--help"},
		{"restore", "--help"}, {"password", "--help"}, {"api-password", "-help"}, {"version", "--help"}} {
		require.Equal(t, help, said(args...), args)
	}
	usages := append(strings.Split(addressUsage, "\n"), "kipple serve", "kipple import", "kipple password", "kipple api-password", "kipple healthcheck", "kipple version", strings.Split(restoreUsage, "  (")[0])
	for _, u := range usages {
		require.Contains(t, help, strings.TrimSpace(strings.TrimPrefix(u, "usage:")))
	}
	require.NotContains(t, help, readPage)
	require.Equal(t, said("version"), said("--version"))
	require.EqualError(t, run([]string{"no-such"}), "unknown command \"no-such\" (`kipple help` lists them)")
}

// The refusals of the web import hold for the command line too: a file of folders only, an empty file and a
// file naming an undefined entity are refused, with the server running and nothing created (issue #518).
func TestCLIImportRefusesWhatTheWebImportRefuses(t *testing.T) {
	dir := t.TempDir()
	server, err := store.Open(context.Background(), store.Options{Path: filepath.Join(dir, "kipple.db"), Logger: quiet})
	require.NoError(t, err)
	t.Cleanup(func() { _ = server.Close() })
	for name, tc := range map[string]struct{ body, want string }{
		"folders only": {`<opml><body><outline text="Empty"/></body></opml>`, "that OPML file has no feeds in it"},
		"empty":        {``, "that file is empty"},
		"entity":       {`<opml><body><outline text="&x;"><outline xmlUrl="https://a.test/f"/></outline></body></opml>`, "&x; on line 1 is not an entity XML or HTML defines"},
	} {
		f := filepath.Join(dir, "in.opml")
		require.NoError(t, os.WriteFile(f, []byte(tc.body), 0o600))
		require.EqualError(t, runImport([]string{"--data", dir, f}), f+": "+tc.want, name)
		var ref opml.Refused
		require.ErrorAs(t, runImport([]string{"--data", dir, f}), &ref, name)
	}
	var n int
	require.NoError(t, server.Reader().QueryRow("SELECT count(*) FROM folders WHERE name = 'Empty'").Scan(&n))
	require.Zero(t, n)
}
