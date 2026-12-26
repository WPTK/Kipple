package backup

import (
	"context"
	"database/sql"
	"fmt"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/store"
)

// checkChanged is CheckRestore's answer to a backup's database after each change, by name: refused is what the error says,
// "" when the library is fine.
func checkChanged(t *testing.T, cases map[string]struct{ change, refused string }) {
	t.Helper()
	good := zipEntries(t, hostBackup(t))[DBFile]
	for name, tc := range cases {
		p := filepath.Join(t.TempDir(), "x.db")
		require.NoError(t, os.WriteFile(p, good, 0o600))
		db, err := openFile(p)
		require.NoError(t, err)
		_, err = db.Exec(tc.change)
		require.NoError(t, err, name)
		require.NoError(t, db.Close())
		if _, err = CheckRestore(context.Background(), p, true); tc.refused == "" {
			assert.NoError(t, err, name)
		} else {
			assert.ErrorContains(t, err, tc.refused, name)
		}
	}
}

// A library may hold articles as long as any feed sends them, long texts of a site and as many feeds as Kipple takes, all
// at once. A longer value than Kipple can read, or more feeds, folders or settings than it can read at once, is refused.
func TestCheckRestoreLimitsLengths(t *testing.T) {
	t.Parallel()
	long := func(n int) string { return fmt.Sprintf("printf('%%.*c', %d, 'a')", n) }
	rows := func(n int) string {
		return fmt.Sprintf("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < %d) ", n)
	}
	feeds := func(n, folder int, title string) string {
		return rows(n) + "INSERT INTO feeds (folder_id, url, url_key, host, title) SELECT " + fmt.Sprint(folder) + ", 'https://ex.test/' || i, 'ex.test/' || i, 'ex.test', i || " + title + " FROM n"
	}
	checkChanged(t, map[string]struct{ change, refused string }{
		"all a library may hold": {
			"UPDATE item_content SET content_html = " + long(10<<20) + " WHERE item_id = (SELECT min(id) FROM items); " +
				"UPDATE feeds SET site_url = " + long(30<<20) + ", description = " + long(10<<20) + ", last_error = " + long(3*512<<10) + "; " +
				"INSERT INTO fetch_log (feed_id, trigger, started_at, duration_ms, outcome, error) SELECT id, 'scheduled', 1, 1, 'error', last_error FROM feeds; " +
				"INSERT OR REPLACE INTO feed_icon_checks (feed_id, site_url, feed_url, checked_at, next_check_at) SELECT id, site_url, url, 1, 1 FROM feeds; " +
				"INSERT OR REPLACE INTO feed_icons (feed_id, data, content_type, source_url, hash, fetched_at) SELECT id, x'00', 'image/png', " + long(3*512<<10) + ", 'a1', 1 FROM feeds; " +
				feeds(10_000, 1, "' news'"), ""},
		"a longer article":     {"UPDATE item_content SET content_html = " + long(17<<20) + " WHERE item_id = (SELECT min(id) FROM items)", `"content_html" of item_content`},
		"a long feed name":     {"UPDATE feeds SET title = " + long(300_000), `"title" of feeds`},
		"a long folder name":   {"UPDATE folders SET name = " + long(5_000) + " WHERE is_default = 0", `"name" of folders`},
		"a long former name":   {"UPDATE items SET origin_title = " + long(70_000), `"origin_title" of items`},
		"many long feed names": {feeds(200, 1, long(200_000)), "rows of feeds"},
		"many settings":        {rows(100) + "INSERT INTO settings (key, value) SELECT 'x.' || i, json_quote(" + long(100_000) + ") FROM n", "rows of settings"},
		"many feeds in a folder with a long full name": {
			rows(8) + "INSERT INTO folders (id, parent_id, name) SELECT 100 + i, CASE WHEN i > 1 THEN 99 + i END, " + long(4_000) + " FROM n; " +
				feeds(1_100, 108, "' news'"), "full names"},
		"a long comment in a definition": {"PRAGMA writable_schema = ON; UPDATE sqlite_master SET sql = replace(sql, 'STRICT', '/*' || " + long(2<<20) + " || '*/ STRICT') WHERE name = 'fetch_log'", `"sql" of sqlite_schema`},
	})
}

// A table that never gives a row number twice needs some left for the rows to come.
func TestCheckRestoreNeedsFreeRowNumbers(t *testing.T) {
	t.Parallel()
	counter := func(table string, n int64) string {
		return fmt.Sprintf("DELETE FROM sqlite_sequence WHERE name = '%[1]s'; INSERT INTO sqlite_sequence (name, seq) VALUES ('%[1]s', %[2]d)", table, n)
	}
	checkChanged(t, map[string]struct{ change, refused string }{
		"many used":       {counter("fetch_log", 1<<40), ""},
		"the last used":   {counter("fetch_log", math.MaxInt64), `"fetch_log" has no row numbers left`},
		"the last feed":   {counter("feeds", math.MaxInt64), `"feeds" has no row numbers left`},
		"the last folder": {fmt.Sprintf("INSERT INTO folders (id, name) VALUES (%d, 'Last'); DELETE FROM sqlite_sequence", int64(math.MaxInt64)), `"folders" has no row numbers left`},
	})
}

// Folders are a tree of at most store.MaxFolderDepth levels.
func TestCheckRestoreNeedsATreeOfFolders(t *testing.T) {
	t.Parallel()
	nested := func(levels int) string { // a folder in the one before it
		q := "INSERT INTO folders (id, name) VALUES (101, 'Level 1')"
		for i := 2; i <= levels; i++ {
			q += fmt.Sprintf("; INSERT INTO folders (id, parent_id, name) VALUES (%d, %d, 'Level %d')", 100+i, 99+i, i)
		}
		return q
	}
	checkChanged(t, map[string]struct{ change, refused string }{
		"eight levels": {nested(store.MaxFolderDepth), ""},
		"nine levels":  {nested(store.MaxFolderDepth + 1), "not a tree"},
		"in a circle":  {nested(3) + "; UPDATE folders SET parent_id = 103 WHERE id = 101", "not a tree"},
	})
}

// olderDB is a library at schema 20 with an account and a device that has this profile.
func olderDB(t *testing.T, profile string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "x.db")
	db, err := openDSN(p, url.Values{"_pragma": {"synchronous(OFF)", "journal_mode(MEMORY)"}}) // BuildSchema commits each statement
	require.NoError(t, err)
	require.NoError(t, store.BuildSchema(context.Background(), db, 20))
	_, err = db.Exec("INSERT INTO account (id, username, password_hash, secret) VALUES (1, 'owner', 'h', ?)", testSecret)
	require.NoError(t, err)
	_, err = db.Exec("INSERT INTO devices (id, settings, created_at, last_seen_at) VALUES ('0123456789abcdef', ?, 1, 1)", profile)
	require.NoError(t, err)
	require.NoError(t, db.Close())
	return p
}

// An older backup is upgraded on a copy before it may replace the library, for `kipple restore` and in the setup wizard: a
// row the upgrade cannot take refuses the backup while nothing has changed yet. The command does not ask for that with a
// bare database.
func TestOlderBackupIsUpgradedOnACopyFirst(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	const most = 8192 // characters a device's profile may have; the upgrade replaces the key below by a longer one
	full := `{"client.digest_images":0,"x":"`
	full += strings.Repeat("a", most-len(full)-2) + `"}`
	for name, tc := range map[string]struct{ profile, refused string }{
		"an ordinary profile": {`{"client.digest_images":0}`, ""},
		"a full profile":      {full, "cannot be upgraded"},
	} {
		p := olderDB(t, tc.profile)
		file, err := os.ReadFile(p)
		require.NoError(t, err)

		_, err = CheckRestore(ctx, p, false)
		require.NoError(t, err, "a snapshot leads back to an older Kipple also when the upgrade fails")
		_, command := CheckRestore(ctx, p, true)
		r, dir := newRestorer(t)
		_, wizard := upload(r, goodZip(file, map[string][]byte{OPMLFile: []byte("<opml/>")}))
		for who, err := range map[string]error{"command": command, "wizard": wizard} {
			if tc.refused == "" {
				assert.NoError(t, err, "%s, %s", name, who)
			} else {
				assert.ErrorContains(t, err, tc.refused, "%s, %s", name, who)
			}
		}
		for _, d := range []string{filepath.Dir(p), dir} {
			left, err := filepath.Glob(filepath.Join(d, "*-upgrade*"))
			require.NoError(t, err)
			assert.Empty(t, left, name)
		}
	}
}

// Kipple stores its text as UTF-8. SQLite can store it as UTF-16 as well, and then what is read need not be what is
// stored, so a database of another encoding is not restored.
func TestCheckRestoreWantsTextInUTF8(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	for _, encoding := range []string{"UTF-8", "UTF-16le", "UTF-16be"} {
		path := filepath.Join(t.TempDir(), "x.db")
		f, err := openFile(path)
		require.NoError(t, err)
		f.SetMaxOpenConns(1)
		for _, q := range []string{"PRAGMA encoding = '" + encoding + "'", "CREATE TABLE x (a)", "DROP TABLE x"} { // the first table fixes the encoding
			_, err := f.Exec(q)
			require.NoError(t, err)
		}
		require.NoError(t, f.Close())
		db, err := store.Open(ctx, store.Options{Path: path})
		require.NoError(t, err)
		require.NoError(t, db.Close())

		_, err = CheckRestore(ctx, path, true)
		if encoding == "UTF-8" {
			require.NoError(t, err)
		} else {
			require.ErrorContains(t, err, encoding)
		}
	}
}

// A database file may name the size of the cache it wants (PRAGMA default_cache_size). Kipple uses its own, for a file it
// restores and for a snapshot of its own library alike.
func TestCacheSizeIsNeverTheOneInTheFile(t *testing.T) {
	t.Parallel()
	p := filepath.Join(t.TempDir(), "x.db")
	raw, err := sql.Open("sqlite", "file:"+filepath.ToSlash(p))
	require.NoError(t, err)
	_, err = raw.Exec("CREATE TABLE t (x); PRAGMA default_cache_size = 1000000")
	require.NoError(t, err)
	require.NoError(t, raw.Close())
	for name, open := range map[string]func(string) (*sql.DB, error){"a restored file": openUntrusted, "a snapshot": openFile} {
		db, err := open(p)
		require.NoError(t, err)
		var size int
		require.NoError(t, db.QueryRow("PRAGMA cache_size").Scan(&size))
		assert.Equal(t, -2000, size, name) // in KiB
		require.NoError(t, db.Close())
	}
}
