package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/backup"
)

// backupWith is a backup of the library in dir with its manifest edited and more empty entries.
func backupWith(t *testing.T, dir string, edit func(*backup.Manifest), more ...string) string {
	t.Helper()
	ents, order := readZip(t, export(t, dir))
	if edit != nil {
		var mf backup.Manifest
		require.NoError(t, json.Unmarshal(ents[backup.ManifestFile], &mf))
		edit(&mf)
		b, err := json.Marshal(mf)
		require.NoError(t, err)
		ents[backup.ManifestFile] = b
	}
	return writeZip(t, ents, append(order, more...))
}

// A terminal acts on control characters: what the file says about itself, and the names in it, must not carry any there.
func TestRestorePrintsNoControlCharactersOfTheFile(t *testing.T) {
	const esc = "2.0.3\x1b[1m\x07"
	src := newData(t, 2)
	_, named := withSchemaChange(t, export(t, src), "PRAGMA writable_schema = ON; INSERT INTO sqlite_master (type, name, tbl_name, rootpage, sql) VALUES ('table', '"+esc+"', 'x', 0, 'CREATE TABLE x x')")
	for name, zipped := range map[string]string{
		"definition":    named, // SQLite names it in its error
		"version":       backupWith(t, src, func(m *backup.Manifest) { m.KippleVersion = esc }),
		"date":          backupWith(t, src, func(m *backup.Manifest) { m.CreatedAt = esc }),
		"newer version": backupWith(t, src, func(m *backup.Manifest) { m.KippleVersion, m.SchemaVersion = esc, 99999 }),
		"entry":         backupWith(t, src, nil, esc),
		"listed file":   backupWith(t, src, func(m *backup.Manifest) { m.Files = append(m.Files, backup.FileEntry{Name: esc}) }),
	} {
		t.Run(name, func(t *testing.T) {
			out, err := doRestore(newData(t, 1), zipped, true)
			if err != nil {
				out += printable(err.Error())
			}
			at := strings.IndexFunc(out, func(r rune) bool { return r != '\n' && unicode.IsControl(r) })
			require.Equal(t, -1, at, "%q", out)
		})
	}
}

// copyDir copies the files of a data folder: what a kill at this moment leaves behind.
func copyDir(t *testing.T, from string) string {
	t.Helper()
	to := t.TempDir()
	require.NoError(t, os.CopyFS(to, os.DirFS(from)))
	return to
}

// The next start finishes a `kipple restore` that was cut off, wherever in the swap that was.
func TestInterruptedRestoreIsFinishedByTheNextStart(t *testing.T) {
	src, dir := newData(t, 5), newData(t, 2)
	db, err := os.ReadFile(filepath.Join(src, "kipple.db"))
	require.NoError(t, err)
	tmp := filepath.Join(dir, "restore-tmp.db")
	require.NoError(t, os.WriteFile(tmp, db, 0o600))
	now := time.Now()
	var cut string
	_, err = backup.Install(dir, tmp, func(...string) { cut = copyDir(t, dir) }, now, time.UTC)
	require.NoError(t, err)
	require.Equal(t, 5, countItems(t, dir))
	require.False(t, backup.MarkerPending(dir))

	// Cut off before the old library was moved away, and right after.
	before, between := copyDir(t, cut), cut
	pre := filepath.Join(between, "backup", "pre-restore-20261225-000000Z")
	require.NoError(t, os.MkdirAll(pre, 0o700))
	require.NoError(t, os.Rename(filepath.Join(between, "kipple.db"), filepath.Join(pre, "kipple.db")))
	for name, dir := range map[string]string{"before": before, "between": between} {
		done, err := backup.ApplyStaged(dir, now.Add(time.Minute), time.UTC) // what a start does first
		require.NoError(t, err, name)
		require.True(t, done.Restored, name)
		require.Equal(t, 5, countItems(t, dir), name)
	}
}
