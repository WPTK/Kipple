package backup

import (
	"archive/zip"
	"bytes"
	"context"
	"database/sql"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"testing/synctest"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/store"
)

func newRestorer(t *testing.T, tune ...func(*RestorerOptions)) (*Restorer, string) {
	t.Helper()
	dir := t.TempDir()
	o := RestorerOptions{DataDir: dir, Logger: quiet, FreeBytes: func(string) (uint64, error) { return 1 << 40, nil }}
	for _, f := range tune {
		f(&o)
	}
	r := NewRestorer(o)
	t.Cleanup(r.Close)
	return r, dir
}

// me is the owner key of the uploads in these tests.
const me = "owner-key"

// An upload belongs to the key that sent it: another key sees no restore and
// can neither read, confirm nor cancel it (a new upload of its own replaces
// it: see TestANewBrowserReplacesAnUnconfirmedUpload).
func TestUploadBelongsToItsOwner(t *testing.T) {
	t.Parallel()
	const other = "someone-else"
	r, dir := newRestorer(t)
	b := hostBackup(t)
	_, err := upload(r, b)
	require.NoError(t, err)

	require.Equal(t, Status{State: RestoreNone}, r.Status(other), "no summary, no state")
	require.Equal(t, Status{State: RestoreNone}, r.Status(""), "no key is not the owner")
	_, _, err = r.Uploaded(other)
	require.ErrorIs(t, err, ErrRestoreReplaced)
	require.ErrorIs(t, r.Cancel(other), ErrRestoreElsewhere)
	_, err = r.Upload(context.Background(), me, bytes.NewReader(b), int64(len(b)), nil)
	require.ErrorIs(t, err, ErrRestoreBusy, "the owner may cancel its own and try again")
	require.Equal(t, RestoreReady, r.State(), "nothing another key did changed it")
	require.FileExists(t, filepath.Join(dir, StagedFile))

	st := r.Status(me)
	require.Equal(t, RestoreReady, st.State)
	require.NotNil(t, st.Summary)
	_, ticket, err := r.Uploaded(me)
	require.NoError(t, err)
	require.NoError(t, r.Confirm(context.Background(), ticket, ""))
	// A confirmed restore is everyone's to wait for; only the owner sees whose.
	st = r.Status(other)
	require.Equal(t, RestoreConfirmed, st.State)
	require.Nil(t, st.Summary)
	require.NotNil(t, r.Status(me).Summary)

	// A refusal is the owner's to read. To anyone else it is nothing, the same
	// on every call: none, no upload, and nothing of theirs to cancel.
	r, _ = newRestorer(t)
	_, err = upload(r, b[:len(b)/2])
	require.Error(t, err)
	require.Equal(t, RestoreFailed, r.Status(me).State)
	require.Equal(t, Status{State: RestoreNone}, r.Status(other))
	_, _, err = r.Uploaded(other)
	require.ErrorIs(t, err, ErrNoUpload)
	require.NoError(t, r.Cancel(other))
	require.Equal(t, RestoreFailed, r.Status(me).State, "another key's cancel leaves the owner's refusal")
	_, err = r.Upload(context.Background(), "", bytes.NewReader(b), int64(len(b)), nil)
	require.Error(t, err, "an upload needs a key")
}

// A checked upload that nobody confirms holds nothing up: no request or job of
// its browser is running, so that browser may be gone for good (an abandoned
// tab, a phone put away). Another browser's upload replaces it at once instead
// of waiting for it to expire, and the first browser's ticket confirms
// nothing. An upload still arriving or being checked has a live holder and
// keeps the slot.
func TestANewBrowserReplacesAnUnconfirmedUpload(t *testing.T) {
	t.Parallel()
	const other = "second-browser"
	b := hostBackup(t)
	r, dir := newRestorer(t, func(o *RestorerOptions) { o.TTL = time.Hour })
	_, err := upload(r, b)
	require.NoError(t, err)
	_, ticket, err := r.Uploaded(me)
	require.NoError(t, err)

	require.Equal(t, Status{State: RestoreNone}, r.Status(other), "nothing would refuse the second browser's upload")
	up, err := r.Upload(context.Background(), other, bytes.NewReader(b), int64(len(b)), nil)
	require.NoError(t, err)
	require.Equal(t, KindBackup, up.Kind)
	require.Eventually(t, func() bool { return r.Status(other).State == RestoreReady }, 30*time.Second, 5*time.Millisecond)
	require.FileExists(t, filepath.Join(dir, StagedFile))

	require.Equal(t, Status{State: RestoreNone}, r.Status(me), "the first browser's upload is gone, and it sees nothing of the second's")
	require.ErrorIs(t, r.Confirm(context.Background(), ticket, ""), ErrNoUpload, "the replaced upload's ticket confirms nothing")
	_, _, err = r.Uploaded(me)
	require.ErrorIs(t, err, ErrRestoreReplaced, "the first browser is told its upload was replaced")

	// While the second browser's next upload arrives, its request is alive: the
	// first browser is refused until it ends.
	require.NoError(t, r.Cancel(other))
	pr, pw := io.Pipe()
	first := make(chan error, 1)
	go func() {
		_, err := r.Upload(context.Background(), other, pr, int64(len(b)), func() { _ = pr.CloseWithError(errors.New("stopped")) })
		first <- err
	}()
	_, err = pw.Write(b[:100])
	require.NoError(t, err)
	require.Equal(t, Status{State: RestoreNone, Refusal: ErrRestoreElsewhere}, r.Status(me))
	_, err = r.Upload(context.Background(), me, bytes.NewReader(b), int64(len(b)), nil)
	require.ErrorIs(t, err, ErrRestoreElsewhere)
	require.NoError(t, pw.CloseWithError(errors.New("tab closed")))
	require.Error(t, <-first)
	_, err = upload(r, b)
	require.NoError(t, err, "the request that held the slot ended, and with it the hold")
}

// upload sends b and, for a zip, waits for the background check: it returns
// the checked summary, or the error the check failed with.
func upload(r *Restorer, b []byte) (Upload, error) {
	up, err := r.Upload(context.Background(), me, bytes.NewReader(b), int64(len(b)), nil)
	if err != nil || up.Kind != KindBackup {
		return up, err
	}
	return waitChecked(r)
}

func waitChecked(r *Restorer) (Upload, error) {
	for deadline := time.Now().Add(30 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		st := r.Status(me)
		switch st.State {
		case RestoreUploading, RestoreChecking:
			continue
		case RestoreReady:
			return *st.Summary, nil
		case RestoreFailed:
			return Upload{}, st.Err
		default:
			return Upload{}, fmt.Errorf("the check ended in state %s", st.State)
		}
	}
	return Upload{}, errors.New("the check did not finish")
}

// hostBackup is a real backup whose database holds the address settings and a
// trusted proxy, and a web session.
func hostBackup(t *testing.T) []byte {
	t.Helper()
	db := openDB(t)
	seed(t, db, 7)
	require.NoError(t, db.WithWrite(context.Background(), func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `INSERT INTO settings(key, value, updated_at) VALUES
			('server.public_url', '"https://old.example.com"', 1),
			('security.allowed_hosts', '["old.example.com"]', 1),
			('security.trusted_proxies', '["10.0.0.1/32"]', 1)`)
		return err
	}))
	m := newManager(t, db)
	exp, err := m.Create(context.Background())
	require.NoError(t, err)
	d, err := m.Take(exp.Token)
	require.NoError(t, err)
	defer d.Close()
	return readAll(t, d)
}

func exists(p string) bool { _, err := os.Stat(p); return err == nil }

func rawQuery(t *testing.T, path, q string) string {
	t.Helper()
	db, err := openFile(path)
	require.NoError(t, err)
	defer db.Close()
	var v sql.NullString
	err = db.QueryRow(q).Scan(&v)
	if errors.Is(err, sql.ErrNoRows) {
		return "<none>"
	}
	require.NoError(t, err)
	return v.String
}

// The whole wizard path: upload stages a verified copy and deletes the zip,
// confirm edits only the staged copy and writes the marker last, the next start
// swaps it in and keeps the old database.
func TestUploadConfirmApply(t *testing.T) {
	t.Parallel()
	r, dir := newRestorer(t)
	up, err := upload(r, hostBackup(t))
	require.NoError(t, err)
	require.Equal(t, KindBackup, up.Kind)
	require.Equal(t, "test-1", up.Manifest.KippleVersion)
	require.EqualValues(t, 1, up.Feeds)
	require.EqualValues(t, 7, up.Info.Items)
	require.EqualValues(t, 1, up.Info.Starred)
	require.Equal(t, BackupAccount{Username: "owner", HasPassword: true}, up.Account)
	require.Equal(t, 30, up.EstimateSeconds, "a small backup gets the minimum")
	require.Equal(t, RestoreReady, r.State())
	require.False(t, exists(filepath.Join(dir, UploadFile)), "the zip is deleted at once")
	require.True(t, exists(filepath.Join(dir, StagedFile)))
	require.False(t, exists(filepath.Join(dir, MarkerFile)), "nothing is confirmed yet")

	_, ticket, err := r.Uploaded(me)
	require.NoError(t, err)
	require.NoError(t, r.Confirm(context.Background(), ticket, "new-hash"))
	require.Equal(t, RestoreConfirmed, r.State())
	staged := filepath.Join(dir, StagedFile)
	require.True(t, exists(filepath.Join(dir, MarkerFile)))
	require.Equal(t, "0", rawQuery(t, staged, "SELECT count(*) FROM sessions"), "every session is signed out")
	require.Equal(t, "<none>", rawQuery(t, staged, "SELECT value FROM settings WHERE key = 'server.public_url'"))
	require.Equal(t, "<none>", rawQuery(t, staged, "SELECT value FROM settings WHERE key = 'security.allowed_hosts'"))
	require.Equal(t, "<none>", rawQuery(t, staged, "SELECT value FROM settings WHERE key = 'security.trusted_proxies'"))
	require.Equal(t, "45", rawQuery(t, staged, "SELECT value FROM settings WHERE key = 'refresh.interval_minutes'"), "other settings stay")
	require.Equal(t, "new-hash", rawQuery(t, staged, "SELECT password_hash FROM account"))
	require.Equal(t, "standard", rawQuery(t, staged, "SELECT auth_mode FROM account"))

	// Once confirmed, nothing else is accepted.
	_, err = upload(r, hostBackup(t))
	require.ErrorIs(t, err, ErrRestorePending)
	require.ErrorIs(t, r.Cancel(me), ErrRestorePending)
	require.ErrorIs(t, r.Confirm(context.Background(), ticket, ""), ErrRestorePending)

	// The next start: the empty database of setup mode is kept, the backup installed.
	live := filepath.Join(dir, "kipple.db")
	require.NoError(t, os.WriteFile(live, []byte("empty"), 0o600))
	now := time.Date(2026, 10, 6, 12, 0, 0, 0, time.UTC)
	done, err := ApplyStaged(dir, now, time.UTC)
	require.NoError(t, err)
	require.True(t, done.Restored)
	require.Equal(t, "owner", done.Username)
	require.Equal(t, filepath.Join(dir, "backup", "pre-restore-20261006-120000Z"), done.Pre)
	require.FileExists(t, filepath.Join(done.Pre, "kipple.db"))
	require.Equal(t, "7", rawQuery(t, live, "SELECT count(*) FROM items"))
	for _, f := range []string{MarkerFile, StagedFile, UploadFile} {
		require.NoFileExists(t, filepath.Join(dir, f))
	}
	// Run again (a second start): nothing to do.
	done, err = ApplyStaged(dir, now, time.UTC)
	require.NoError(t, err)
	require.False(t, done.Restored)
	require.Equal(t, "7", rawQuery(t, live, "SELECT count(*) FROM items"))
}

func TestConfirmWithoutNewPasswordKeepsTheAccount(t *testing.T) {
	t.Parallel()
	r, dir := newRestorer(t)
	_, err := upload(r, hostBackup(t))
	require.NoError(t, err)
	_, ticket, _ := r.Uploaded(me)
	require.NoError(t, r.Confirm(context.Background(), ticket, ""))
	require.Equal(t, "h", rawQuery(t, filepath.Join(dir, StagedFile), "SELECT password_hash FROM account"))
}

// A backup made at schema 16 (before feed_daily_new) passes the check at its own version, and the first
// start after the restore migrates it to the current schema with its items.
func TestRestoreASchema16Backup(t *testing.T) {
	t.Parallel()
	r, dir := newRestorer(t)
	up, err := upload(r, rebuilt(t, hostBackup(t), "DROP INDEX idx_items_starred_feed; DROP INDEX idx_trimmed_feed_unread; DROP INDEX idx_items_unread_sort; CREATE INDEX idx_items_unread_sort ON items(sort_at, id)        WHERE read = 0; ALTER TABLE feeds DROP COLUMN redirect_ack; DROP TABLE feed_daily_new; ALTER TABLE feeds DROP COLUMN url_succeeded; PRAGMA user_version = 16"))
	require.NoError(t, err)
	require.Equal(t, 16, up.Info.SchemaVersion)
	_, ticket, _ := r.Uploaded(me)
	require.NoError(t, r.Confirm(context.Background(), ticket, ""))
	live := filepath.Join(dir, "kipple.db")
	done, err := ApplyStaged(dir, time.Date(2026, 10, 6, 12, 0, 0, 0, time.UTC), time.UTC)
	require.NoError(t, err)
	require.True(t, done.Restored)
	require.Equal(t, "16", rawQuery(t, live, "PRAGMA user_version"))

	db, err := store.Open(context.Background(), store.Options{Path: live, Logger: quiet})
	require.NoError(t, err)
	require.NoError(t, db.Close())
	require.Equal(t, fmt.Sprint(store.LatestVersion()), rawQuery(t, live, "PRAGMA user_version"))
	require.Equal(t, "7", rawQuery(t, live, "SELECT count(*) FROM items"))
	require.Equal(t, "0", rawQuery(t, live, "SELECT count(*) FROM feed_daily_new"))
	raw, err := openFile(live)
	require.NoError(t, err)
	defer raw.Close()
	require.NoError(t, CheckSchema(context.Background(), raw, store.LatestVersion()))
}

func TestUploadKinds(t *testing.T) {
	t.Parallel()
	r, dir := newRestorer(t)

	// A feeds file is not a backup either: it is imported from the feeds step.
	_, err := upload(r, []byte(`<?xml version="1.0"?>
<opml version="2.0"><body><outline text="A" xmlUrl="http://a.test/rss"/></body></opml>`))
	require.ErrorIs(t, err, ErrNotBackup)
	require.Equal(t, RestoreNone, r.State())

	// A bare database file is not accepted here, nor any other file.
	db := openDB(t)
	seed(t, db, 1)
	snap := filepath.Join(t.TempDir(), "s.db")
	rel, err := db.TrySnapshot()
	require.NoError(t, err)
	require.NoError(t, db.SnapshotTo(context.Background(), snap))
	rel()
	raw, err := os.ReadFile(snap)
	require.NoError(t, err)
	for name, b := range map[string][]byte{
		"sqlite": raw,
		"text":   []byte("hello, this is not a backup"),
		"html":   []byte("<html><body>no</body></html>"),
		"empty":  {},
	} {
		_, err := upload(r, b)
		require.ErrorIs(t, err, ErrNotBackup, name)
		require.Equal(t, ErrNotBackup.Msg, err.Error())
	}

	// A file over the cap is refused before it is read.
	r2, dir2 := newRestorer(t, func(o *RestorerOptions) { o.MaxBytes = 100 })
	_, err = r2.Upload(context.Background(), me, strings.NewReader(strings.Repeat("x", 101)), 101, nil)
	require.ErrorIs(t, err, ErrUploadTooLarge)
	require.NoFileExists(t, filepath.Join(dir2, UploadFile))

	// A body shorter than announced.
	_, err = r.Upload(context.Background(), me, strings.NewReader("PK\x03\x04short"), 1000, nil)
	require.ErrorIs(t, err, ErrUploadCut)

	for _, f := range []string{UploadFile, StagedFile, MarkerFile} {
		require.NoFileExists(t, filepath.Join(dir, f))
	}
	require.Equal(t, RestoreNone, r.State())
}

// Free space is checked twice: for the zip itself before a byte is stored,
// then for the database the manifest declares before it is extracted; a
// shortfall is a space error either way, never a damaged backup.
func TestUploadSpaceCheck(t *testing.T) {
	t.Parallel()
	b := hostBackup(t)
	var asked string
	r, dir := newRestorer(t, func(o *RestorerOptions) {
		o.FreeBytes = func(d string) (uint64, error) { asked = d; return uint64(len(b)), nil }
	})
	_, err := upload(r, b)
	var space *UploadSpaceError
	require.ErrorAs(t, err, &space)
	require.Equal(t, int64(len(b))+16<<20, space.Need)
	require.Contains(t, err.Error(), "Not enough free disk space to restore this backup")
	require.Equal(t, dir, asked)
	require.NoFileExists(t, filepath.Join(dir, UploadFile), "nothing was written")
	require.Equal(t, RestoreNone, r.State(), "refused at once")

	// Room for the zip, not for the database in it.
	var mf Manifest
	require.NoError(t, json.Unmarshal(zipEntries(t, b)[ManifestFile], &mf))
	calls := 0
	r, dir = newRestorer(t, func(o *RestorerOptions) {
		o.FreeBytes = func(string) (uint64, error) {
			calls++
			if calls == 1 {
				return 1 << 40, nil
			}
			return uint64(mf.DBBytes) - 1, nil
		}
	})
	_, err = upload(r, b)
	require.ErrorAs(t, err, &space)
	require.Equal(t, mf.DBBytes, space.Need, "sized from the manifest, not the compressed zip")
	var bad *BadUploadError
	require.False(t, errors.As(err, &bad))
	require.Equal(t, RestoreFailed, r.State())
	require.NoFileExists(t, filepath.Join(dir, StagedFile))
	require.NoFileExists(t, filepath.Join(dir, UploadFile))

	// Unknown free space does not block.
	r, _ = newRestorer(t, func(o *RestorerOptions) {
		o.FreeBytes = func(string) (uint64, error) { return 0, errors.New("statfs") }
	})
	_, err = upload(r, b)
	require.NoError(t, err)
}

// zipEntries reads every entry of a zip.
func zipEntries(t *testing.T, b []byte) map[string][]byte {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(b), int64(len(b)))
	require.NoError(t, err)
	out := map[string][]byte{}
	for _, f := range zr.File {
		rc, err := f.Open()
		require.NoError(t, err)
		body, err := io.ReadAll(rc)
		require.NoError(t, err)
		require.NoError(t, rc.Close())
		out[f.Name] = body
	}
	return out
}

// rebuilt takes a real backup, changes its database with sql, and zips it again
// with a manifest that matches (what someone crafting a file would do).
func rebuilt(t *testing.T, b []byte, change string) []byte {
	t.Helper()
	ents := zipEntries(t, b)
	p := filepath.Join(t.TempDir(), "x.db")
	require.NoError(t, os.WriteFile(p, ents[DBFile], 0o600))
	db, err := openFile(p)
	require.NoError(t, err)
	_, err = db.Exec(change)
	require.NoError(t, err)
	require.NoError(t, db.Close())
	nb, err := os.ReadFile(p)
	require.NoError(t, err)
	var mf Manifest
	require.NoError(t, json.Unmarshal(ents[ManifestFile], &mf))
	return goodZip(nb, map[string][]byte{OPMLFile: ents[OPMLFile]})
}

// CheckRestore (the restore command's check) refuses what the upload check
// refuses, and passes a backup's own database with its counts.
func TestCheckRestoreChecksTheSchema(t *testing.T) {
	t.Parallel()
	ents := zipEntries(t, hostBackup(t))
	ctx := context.Background()

	good := filepath.Join(t.TempDir(), "good.db")
	require.NoError(t, os.WriteFile(good, ents[DBFile], 0o600))
	want, err := Inspect(ctx, good, true)
	require.NoError(t, err)
	info, err := CheckRestore(ctx, good, true)
	require.NoError(t, err)
	require.Equal(t, want, info)

	for name, change := range map[string]string{
		"trigger":         "CREATE TRIGGER evil AFTER DELETE ON sessions BEGIN DELETE FROM items; END",
		"view":            "CREATE VIEW evil AS SELECT 1",
		"changed trigger": "DROP TRIGGER folders_keep_default; CREATE TRIGGER folders_keep_default BEFORE DELETE ON folders BEGIN DELETE FROM items; END",
	} {
		p := filepath.Join(t.TempDir(), "x.db")
		require.NoError(t, os.WriteFile(p, ents[DBFile], 0o600))
		db, err := openFile(p)
		require.NoError(t, err)
		_, err = db.Exec(change)
		require.NoError(t, err)
		require.NoError(t, db.Close())
		_, err = CheckRestore(ctx, p, true)
		require.Error(t, err, name)
		require.Regexp(t, `which Kipple never creates|a changed trigger`, err.Error(), name)
	}
}

func TestUploadRefusesAnExtraOrChangedSchemaObject(t *testing.T) {
	t.Parallel()
	b := hostBackup(t)
	for name, change := range map[string]string{
		"trigger":         "CREATE TRIGGER evil AFTER INSERT ON sessions BEGIN DELETE FROM items; END",
		"view":            "CREATE VIEW evil AS SELECT 1",
		"table":           "CREATE TABLE evil (a)",
		"index":           "CREATE INDEX evil ON items(title)",
		"changed trigger": "DROP TRIGGER folders_keep_default; CREATE TRIGGER folders_keep_default BEFORE DELETE ON folders BEGIN DELETE FROM items; END",
		// SQLite refuses to create an object named sqlite_*, but writable_schema
		// can plant one, and it fires like any other.
		"sqlite_ trigger": "PRAGMA writable_schema = ON; INSERT INTO sqlite_master (type, name, tbl_name, rootpage, sql) VALUES ('trigger', 'sqlite_evil', 'sessions', 0, 'CREATE TRIGGER sqlite_evil AFTER INSERT ON sessions BEGIN DELETE FROM items; END'); PRAGMA writable_schema = OFF",
		"sqlite_ view":    "PRAGMA writable_schema = ON; INSERT INTO sqlite_master (type, name, tbl_name, rootpage, sql) VALUES ('view', 'sqlite_v', 'sqlite_v', 0, 'CREATE VIEW sqlite_v AS SELECT 1'); PRAGMA writable_schema = OFF",
		"missing index":   "DROP INDEX idx_sessions_expires",
		"missing trigger": "DROP TRIGGER items_fts_au",
		// Same names, other shapes: each would pass a check by name and then
		// stop Kipple at the next start or on its first query.
		"changed table":    "ALTER TABLE sessions ADD COLUMN extra TEXT",
		"generated column": "ALTER TABLE sessions ADD COLUMN g INTEGER GENERATED ALWAYS AS (1) VIRTUAL",
		"virtual table":    "DROP TABLE sessions; CREATE VIRTUAL TABLE sessions USING fts5(id, expires_at)",
		"changed index":    "DROP INDEX idx_sessions_expires; CREATE UNIQUE INDEX idx_sessions_expires ON sessions(expires_at DESC)",
		// An index's condition is in its text only: columns and flags are the same.
		"changed index condition": "DROP INDEX idx_feeds_one_archive; CREATE UNIQUE INDEX idx_feeds_one_archive ON feeds(disabled_reason) WHERE 1",
		// Constraints live in a table's text only: no column or index of its own
		// shows a dropped UNIQUE, a CHECK that always fails or a changed DEFAULT.
		"table without a unique":   "DROP TABLE trimmed_items; CREATE TABLE trimmed_items (id INTEGER PRIMARY KEY, feed_id INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE, uid TEXT NOT NULL, read INTEGER NOT NULL CHECK (read IN (0,1)), trimmed_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL) STRICT; CREATE INDEX idx_trimmed_seen ON trimmed_items(last_seen_at); CREATE INDEX idx_trimmed_trimmed ON trimmed_items(trimmed_at); CREATE INDEX idx_trimmed_unread ON trimmed_items(id) WHERE read = 0",
		"table with a bad check":   "PRAGMA writable_schema = ON; UPDATE sqlite_master SET sql = replace(sql, 'json_valid(value)', '0') WHERE name = 'settings'; PRAGMA writable_schema = OFF",
		"table with a new default": "PRAGMA writable_schema = ON; UPDATE sqlite_master SET sql = replace(sql, 'updated_at INTEGER NOT NULL DEFAULT (unixepoch())', 'updated_at INTEGER NOT NULL DEFAULT 0') WHERE name = 'settings'; PRAGMA writable_schema = OFF",
		// Virtual tables whose module does not exist: reading their shape would
		// fail with "no such module". The refusals name the object instead,
		// which shows nothing was read from them before the names and texts
		// were checked.
		"unknown virtual table": "PRAGMA writable_schema = ON; INSERT INTO sqlite_master (type, name, tbl_name, rootpage, sql) VALUES ('table', 'evil', 'evil', 0, 'CREATE VIRTUAL TABLE evil USING nosuchmodule()'); PRAGMA writable_schema = OFF",
		"swapped virtual table": "PRAGMA writable_schema = ON; UPDATE sqlite_master SET sql = 'CREATE VIRTUAL TABLE sessions USING nosuchmodule()', rootpage = 0 WHERE name = 'sessions'; DELETE FROM sqlite_master WHERE name = 'idx_sessions_expires'; PRAGMA writable_schema = OFF",
	} {
		r, dir := newRestorer(t)
		_, err := upload(r, rebuilt(t, b, change))
		var bad *BadUploadError
		require.ErrorAs(t, err, &bad, name)
		want := "which Kipple never creates"
		switch name {
		case "changed trigger":
			want = `a changed trigger "folders_keep_default"`
		case "sqlite_ trigger":
			want = `the trigger "sqlite_evil", which Kipple never creates`
		case "sqlite_ view":
			want = `the view "sqlite_v", which Kipple never creates`
		case "missing index":
			want = `lacks the index "idx_sessions_expires"`
		case "missing trigger":
			want = `lacks the trigger "items_fts_au"`
		case "unknown virtual table":
			want = `the table "evil", which Kipple never creates`
		case "changed table", "generated column", "virtual table", "swapped virtual table":
			want = `a changed table "sessions"`
		case "changed index condition":
			want = `a changed index "idx_feeds_one_archive"`
		case "table without a unique":
			want = `a changed table "trimmed_items"`
		case "table with a bad check", "table with a new default":
			want = `a changed table "settings"`
		case "changed index":
			want = `a changed index "idx_sessions_expires"`
		}
		require.Contains(t, err.Error(), want, name)
		require.NoFileExists(t, filepath.Join(dir, StagedFile), name)
		require.Equal(t, RestoreFailed, r.State(), name)
	}
	// The same rebuild without a change passes: the check is not the zip's doing.
	r, _ := newRestorer(t)
	_, err := upload(r, rebuilt(t, b, "SELECT 1"))
	require.NoError(t, err)
}

// stalledBody sends head, then fails as the deadline reader does, cancelling
// the request context first when asked, as net/http does when a read deadline
// expires.
type stalledBody struct {
	head   []byte
	err    error
	cancel func()
}

func (s *stalledBody) Read(p []byte) (int, error) {
	if len(s.head) == 0 {
		if s.cancel != nil {
			s.cancel()
		}
		return 0, s.err
	}
	n := copy(p, s.head)
	s.head = s.head[n:]
	return n, nil
}

// When the connection's read deadline expires, net/http cancels the request
// context as well. Whatever order that happens in, an upload that stalls after
// its head ends as ErrUploadTooSlow, never as the cancellation.
func TestTooSlowOutranksACancelledContext(t *testing.T) {
	t.Parallel()
	size := int64(sniffBytes + 5000)
	body := append([]byte("PK\x03\x04"), make([]byte, sniffBytes+1000)...)
	for name, cancelled := range map[string]bool{"context live": false, "context cancelled": true} {
		r, _ := newRestorer(t)
		ctx, cancel := context.WithCancel(context.Background())
		sb := &stalledBody{head: append([]byte(nil), body...), err: ErrUploadTooSlow}
		if cancelled {
			sb.cancel = cancel
		}
		_, err := r.receive(ctx, sb, size)
		cancel()
		require.ErrorIs(t, err, ErrUploadTooSlow, name)
		require.NotErrorIs(t, err, context.Canceled, name)
	}
	// Without the reason, a cancelled context is a cancel.
	r, _ := newRestorer(t)
	ctx, cancel := context.WithCancel(context.Background())
	_, err := r.receive(ctx, &stalledBody{head: append([]byte(nil), body...), err: io.ErrUnexpectedEOF, cancel: cancel}, size)
	require.ErrorIs(t, err, context.Canceled)
}

// failingSpool is a spool file whose writes fail.
type failingSpool struct{ err error }

func (f failingSpool) Write([]byte) (int, error) { return 0, f.err }
func (f failingSpool) Close() error              { return nil }

// Through receive: a spool file that cannot be written ends the upload with
// that failure, not as a cut upload, and a full disk is ErrDiskFull.
func TestReceiveKeepsASpoolFailure(t *testing.T) {
	old := openSpool
	t.Cleanup(func() { openSpool = old })
	body := append([]byte("PK\x03\x04"), make([]byte, 5000)...)
	for name, tc := range map[string]struct {
		cause error
		want  error
	}{
		"disk full": {syscall.ENOSPC, ErrDiskFull},
		"other":     {errors.New("input/output error"), nil},
	} {
		openSpool = func(string) (io.WriteCloser, error) { return failingSpool{tc.cause}, nil }
		r, _ := newRestorer(t)
		_, err := r.receive(context.Background(), bytes.NewReader(body), int64(len(body)))
		require.Error(t, err, name)
		require.NotErrorIs(t, err, ErrUploadCut, name)
		if tc.want != nil {
			require.ErrorIs(t, err, tc.want, name)
		} else {
			require.ErrorIs(t, err, tc.cause, name)
		}
	}
}

// A failure of the spool file keeps its cause; it is not a cut upload.
func TestEndedKeepsASpoolFailure(t *testing.T) {
	t.Parallel()
	disk := errors.New("no space left on device")
	err := ended(context.Background(), &spoolError{disk})
	require.ErrorIs(t, err, disk)
	require.NotErrorIs(t, err, ErrUploadCut)
	require.ErrorIs(t, ended(context.Background(), io.ErrUnexpectedEOF), ErrUploadCut)
}

func TestCheckSchemaMatchesAFreshDatabase(t *testing.T) {
	t.Parallel()
	db := openDB(t)
	snap := filepath.Join(t.TempDir(), "s.db")
	rel, err := db.TrySnapshot()
	require.NoError(t, err)
	require.NoError(t, db.SnapshotTo(context.Background(), snap))
	rel()
	raw, err := openFile(snap)
	require.NoError(t, err)
	defer raw.Close()
	require.NoError(t, CheckSchema(context.Background(), raw, store.LatestVersion()))
	// At an older version the newer objects are extras.
	err = CheckSchema(context.Background(), raw, 1)
	require.ErrorContains(t, err, "which Kipple never creates")
}

// A database made by any older version and upgraded by this one has exactly
// the objects of a fresh one, both ways, so the two-way check refuses no real
// backup; and a database left at any older version matches that version.
// Some migration files were edited after they shipped, so the check, with its
// comparison of each object's text (comments and spacing ignored) and shape, was also run once against databases made by the code of
// every release tag (v0.1.0 to v0.8.0-beta.4), as made, upgraded by this
// binary, and upgraded through every later tag in turn: none was refused
// (docs/design.md §2.6).
func TestCheckSchemaAcceptsEveryUpgradePath(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	for v := 1; v <= store.LatestVersion(); v++ {
		path := filepath.Join(t.TempDir(), "kipple.db")
		raw, err := openDSN(path, nil)
		require.NoError(t, err)
		require.NoError(t, store.BuildSchema(ctx, raw, v))
		require.NoError(t, CheckSchema(ctx, raw, v), "fresh at %d", v)
		require.NoError(t, raw.Close())

		db, err := store.Open(ctx, store.Options{Path: path, Logger: quiet})
		require.NoError(t, err, "upgrade from %d", v)
		require.NoError(t, db.Close())
		raw, err = openFile(path)
		require.NoError(t, err)
		require.NoError(t, CheckSchema(ctx, raw, store.LatestVersion()), "upgraded from %d", v)
		require.NoError(t, raw.Close())
	}
}

func TestUploadRefusesTooManyEntries(t *testing.T) {
	t.Parallel()
	extra := map[string][]byte{}
	for i := range MaxEntries {
		extra[fmt.Sprintf("f%d.txt", i)] = []byte("x")
	}
	r, dir := newRestorer(t)
	_, err := upload(r, goodZip([]byte("not read"), extra))
	var bad *BadUploadError
	require.ErrorAs(t, err, &bad)
	require.Contains(t, err.Error(), "holds 12 files")
	require.NoFileExists(t, filepath.Join(dir, StagedFile))
}

// The entry count is read from the zip's end record before the directory is
// parsed: a zip claiming tens of thousands of entries is refused unread.
func TestExtractCapsEntriesBeforeParsing(t *testing.T) {
	t.Parallel()
	z := goodZip([]byte("db"), nil)
	eocd := bytes.LastIndex(z, []byte("PK\x05\x06"))
	require.Positive(t, eocd)
	crafted := bytes.Clone(z)
	binary.LittleEndian.PutUint16(crafted[eocd+8:], 60000)  // entries on this disk
	binary.LittleEndian.PutUint16(crafted[eocd+10:], 60000) // entries in total
	src := filepath.Join(t.TempDir(), "c.zip")
	require.NoError(t, os.WriteFile(src, crafted, 0o600))
	_, err := ExtractDB(src, filepath.Join(t.TempDir(), "o.db"))
	require.ErrorContains(t, err, "holds 60000 files")

	// A directory far larger than a backup's.
	crafted = bytes.Clone(z)
	binary.LittleEndian.PutUint32(crafted[eocd+12:], 1<<20)
	require.NoError(t, os.WriteFile(src, crafted, 0o600))
	_, err = ExtractDB(src, filepath.Join(t.TempDir(), "o.db"))
	require.ErrorContains(t, err, "directory is 1048576 bytes")

	// The zip64 record is read when the plain one is saturated.
	crafted = bytes.Clone(z)
	binary.LittleEndian.PutUint16(crafted[eocd+10:], 0xffff)
	require.NoError(t, os.WriteFile(src, crafted, 0o600))
	_, err = ExtractDB(src, filepath.Join(t.TempDir(), "o.db"))
	require.ErrorContains(t, err, "zip64")
}

// Extraction stops when its context ends and leaves nothing behind.
func TestExtractIsCancellable(t *testing.T) {
	t.Parallel()
	src := filepath.Join(t.TempDir(), "b.zip")
	require.NoError(t, os.WriteFile(src, hostBackup(t), 0o600))
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	dst := filepath.Join(t.TempDir(), "o.db")
	_, err := Extract(ctx, src, dst, nil)
	require.ErrorIs(t, err, context.Canceled)
	require.NoFileExists(t, dst)
}

func TestUploadRefusesANewerKipple(t *testing.T) {
	t.Parallel()
	b := hostBackup(t)
	// The manifest says so: refused before anything is extracted.
	ents := zipEntries(t, b)
	var mf Manifest
	require.NoError(t, json.Unmarshal(ents[ManifestFile], &mf))
	mf.SchemaVersion = store.LatestVersion() + 1
	mf.KippleVersion = "9.1.0"
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, body := range ents {
		if name == ManifestFile {
			body, _ = json.Marshal(mf)
		}
		w, err := zw.Create(name)
		require.NoError(t, err)
		_, err = w.Write(body)
		require.NoError(t, err)
	}
	require.NoError(t, zw.Close())
	r, _ := newRestorer(t)
	_, err := upload(r, buf.Bytes())
	var newer *NewerError
	require.ErrorAs(t, err, &newer)
	require.Equal(t, "This backup was made by a newer Kipple (9.1.0). Update Kipple first.", err.Error())

	// The database says so although the manifest does not.
	_, err = upload(r, rebuilt(t, b, fmt.Sprintf("PRAGMA user_version = %d", store.LatestVersion()+1)))
	require.ErrorAs(t, err, &newer)
	require.NotContains(t, strings.ToLower(err.Error()), "schema")
}

// One intent at a time: a second upload while one arrives, is checked or waits
// is busy; a cancel stops the one arriving and frees the slot.
func TestUploadRaces(t *testing.T) {
	t.Parallel()
	b := hostBackup(t)
	r, dir := newRestorer(t)
	pr, pw := io.Pipe()
	stopped := make(chan struct{})
	first := make(chan error, 1)
	go func() {
		// stop is what the HTTP handler passes: it makes the waiting read return.
		_, err := r.Upload(context.Background(), me, pr, int64(len(b)), func() {
			_ = pr.CloseWithError(errors.New("read deadline"))
			close(stopped)
		})
		first <- err
	}()
	_, err := pw.Write(b[:100]) // the first upload is now reading, and the client stalls
	require.NoError(t, err)
	require.Equal(t, RestoreUploading, r.State(), "a second tab sees the upload arriving")
	_, err = upload(r, b)
	require.ErrorIs(t, err, ErrRestoreBusy)
	require.Contains(t, err.Error(), "Cancel it first")

	// A stalled client never sends another byte: the cancel unblocks its read.
	require.NoError(t, r.Cancel(me))
	<-stopped
	require.ErrorIs(t, <-first, context.Canceled)
	require.Equal(t, RestoreNone, r.State(), "none only once the slot is free")
	require.NoFileExists(t, filepath.Join(dir, UploadFile))
	require.NoFileExists(t, filepath.Join(dir, StagedFile))

	_, err = upload(r, b)
	require.NoError(t, err)
	_, err = upload(r, b)
	require.ErrorIs(t, err, ErrRestoreBusy, "an upload waiting for a confirm is busy too")

	// A confirm holding a ticket of an upload that was replaced does nothing.
	_, ticket, _ := r.Uploaded(me)
	require.NoError(t, r.Cancel(me))
	require.NoError(t, r.Cancel(me), "idempotent")
	_, err = upload(r, b)
	require.NoError(t, err)
	require.ErrorIs(t, r.Confirm(context.Background(), ticket, ""), ErrNoUpload)
	require.NoFileExists(t, filepath.Join(dir, MarkerFile))

	// Drop (an account was created) clears it without waiting.
	r.Drop()
	require.Equal(t, RestoreNone, r.State())
	require.NoFileExists(t, filepath.Join(dir, StagedFile))
	require.ErrorIs(t, r.Confirm(context.Background(), ticket, ""), ErrNoUpload)
}

// The check runs after Upload returns; a cancel during it stops it, removes its
// files and frees the slot; a confirm is refused until it is ready.
func TestCancelDuringTheCheck(t *testing.T) {
	t.Parallel()
	b := hostBackup(t)
	for range 5 {
		r, dir := newRestorer(t)
		up, err := r.Upload(context.Background(), me, bytes.NewReader(b), int64(len(b)), nil)
		require.NoError(t, err)
		require.Equal(t, Upload{Kind: KindBackup}, up, "answered once the body arrived")
		if _, _, err := r.Uploaded(me); err != nil {
			require.ErrorIs(t, r.Confirm(context.Background(), 0, ""), ErrNoUpload)
		}
		require.NoError(t, r.Cancel(me))
		require.Equal(t, RestoreNone, r.State())
		require.NoFileExists(t, filepath.Join(dir, UploadFile))
		require.NoFileExists(t, filepath.Join(dir, StagedFile))
		_, err = upload(r, b)
		require.NoError(t, err, "the slot is free again")
	}
}

// What the person restoring reads names the kind of fault and what to do next, never the technical reason, which the
// error keeps for the log.
func TestRefusalWords(t *testing.T) {
	t.Parallel()
	b := hostBackup(t)
	ents := zipEntries(t, b)
	const (
		damaged = "This backup is damaged or incomplete. Download it again, or choose another backup."
		foreign = "This zip is not a Kipple backup, or it was unpacked and zipped again. Choose the zip as Export backup in Settings made it."
		library = "Kipple can't use the library in this backup: it is damaged, or it can't be upgraded to this version. Choose another backup."
	)
	flipped := bytes.Clone(b)
	for i := len(b) / 2; i < len(b)/2+200; i++ {
		flipped[i] ^= 0xff
	}
	zipped := func(change func(map[string][]byte)) []byte {
		m := maps.Clone(ents)
		change(m)
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		for name, body := range m {
			w, err := zw.Create(name)
			require.NoError(t, err)
			_, err = w.Write(body)
			require.NoError(t, err)
		}
		require.NoError(t, zw.Close())
		return buf.Bytes()
	}
	manifest := func(change func(*Manifest)) []byte {
		return zipped(func(m map[string][]byte) {
			var mf Manifest
			require.NoError(t, json.Unmarshal(m[ManifestFile], &mf))
			change(&mf)
			m[ManifestFile], _ = json.Marshal(mf)
		})
	}
	for name, tc := range map[string]struct {
		zip        []byte
		want, tech string
	}{
		"cut short":        {b[:len(b)*6/10], damaged, "no end of central directory"},
		"middle missing":   {slices.Concat(b[:len(b)/3], b[len(b)/2:]), damaged, "not where its end record says"},
		"damaged bytes":    {flipped, damaged, "kipple.db"},
		"changed database": {zipped(func(m map[string][]byte) { d := bytes.Clone(m[DBFile]); d[len(d)-1] ^= 1; m[DBFile] = d }), damaged, "checksum mismatch"},
		"bad manifest":     {zipped(func(m map[string][]byte) { m[ManifestFile] = []byte("{") }), damaged, "manifest.json is not valid"},
		"another zip":      {zipped(func(m map[string][]byte) { clear(m); m["hello.txt"] = []byte("x") }), foreign, "hello.txt"},
		"no manifest":      {zipped(func(m map[string][]byte) { delete(m, ManifestFile) }), foreign, "no manifest.json"},
		"zipped again":     {zipped(func(m map[string][]byte) { m["kipple/kipple.db"] = m[DBFile] }), foreign, "not a plain file name"},
		"no database":      {zipped(func(m map[string][]byte) { delete(m, DBFile) }), foreign, "does not contain it"},
		"another app":      {manifest(func(mf *Manifest) { mf.App = "other" }), foreign, "unsupported backup"},
		"planted table":    {rebuilt(t, b, "CREATE TABLE evil (a)"), foreign, "which Kipple never creates"},
		"no account":       {rebuilt(t, b, "DELETE FROM account"), foreign, "no account"},
		"damaged library":  {rebuilt(t, b, "PRAGMA foreign_keys = OFF; INSERT INTO sessions (id, created_at, last_seen_at, expires_at) SELECT 'x', 1, 1, 1; UPDATE feeds SET folder_id = 999"), library, "foreign_key_check"},
	} {
		r, _ := newRestorer(t)
		_, err := upload(r, tc.zip)
		var bad *BadUploadError
		if !assert.ErrorAs(t, err, &bad, name) {
			continue
		}
		assert.Equal(t, tc.want, bad.Message(), "%s: %v", name, err)
		assert.Contains(t, err.Error(), tc.tech, name)
	}

	// A later layout of the same backup is a newer Kipple's, not a bad file.
	r, _ := newRestorer(t)
	_, err := upload(r, manifest(func(mf *Manifest) { mf.Format = ManifestFormat + 1; mf.KippleVersion = "9.1.0" }))
	var newer *NewerError
	require.ErrorAs(t, err, &newer)
	require.Equal(t, "9.1.0", newer.KippleVersion)
}

// A server that cannot write the database says so, and does not blame the backup.
func TestFailedExtractionIsNotABadBackup(t *testing.T) {
	t.Parallel()
	var bad *BadUploadError
	require.ErrorIs(t, extractRefusal(fmt.Errorf("reading %s: %w", DBFile, &os.PathError{Op: "write", Path: "x", Err: syscall.ENOSPC})), ErrDiskFull)
	err := extractRefusal(fmt.Errorf("reading %s: %w", DBFile, &os.PathError{Op: "write", Path: "x", Err: os.ErrPermission}))
	require.ErrorIs(t, err, os.ErrPermission)
	require.False(t, errors.As(err, &bad))
	require.ErrorAs(t, extractRefusal(zip.ErrFormat), &bad)

	// The checks write to the database: SQLite's own word for a full disk.
	db, err := openUntrusted(filepath.Join(t.TempDir(), "full.db"))
	require.NoError(t, err)
	defer db.Close()
	_, err = db.Exec("PRAGMA max_page_count = 2; CREATE TABLE a (x); CREATE TABLE b (x); CREATE TABLE c (x)")
	require.ErrorContains(t, err, "full")
	require.True(t, diskFull(err))
}

// A refused check is reported as failed until it is cleared or replaced.
func TestFailedCheckIsReportedAndCleared(t *testing.T) {
	t.Parallel()
	b := hostBackup(t)
	r, dir := newRestorer(t)
	_, err := upload(r, rebuilt(t, b, "CREATE TABLE evil (a)"))
	require.Error(t, err)
	st := r.Status(me)
	require.Equal(t, RestoreFailed, st.State)
	var bad *BadUploadError
	require.ErrorAs(t, st.Err, &bad)
	require.Nil(t, st.Summary)
	require.NoFileExists(t, filepath.Join(dir, StagedFile))
	require.NoError(t, r.Cancel(me))
	require.Equal(t, RestoreNone, r.State())

	_, err = upload(r, rebuilt(t, b, "CREATE TABLE evil (a)"))
	require.Error(t, err)
	_, err = upload(r, b)
	require.NoError(t, err, "a new upload replaces a failed one")
}

func TestUnconfirmedUploadExpires(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		r, dir := newRestorer(t, func(o *RestorerOptions) { o.TTL = 50 * time.Millisecond })
		_, err := upload(r, hostBackup(t))
		require.NoError(t, err)
		require.Eventually(t, func() bool { return r.State() == RestoreNone }, 5*time.Second, 10*time.Millisecond)
		require.NoFileExists(t, filepath.Join(dir, StagedFile))
	})
}

// A refused upload expires like an unconfirmed one, and reading the state does
// not renew either: the TTL runs from when the upload became ready or failed.
func TestRefusedUploadExpiresAndNothingRenewsTheTTL(t *testing.T) {
	t.Parallel()
	synctest.Test(t, func(t *testing.T) {
		r, _ := newRestorer(t, func(o *RestorerOptions) { o.TTL = 300 * time.Millisecond })
		_, err := upload(r, hostBackup(t)[:100])
		require.Error(t, err)
		require.Equal(t, RestoreFailed, r.Status(me).State)
		require.Eventually(t, func() bool { return r.Status(me).State == RestoreNone }, 5*time.Second, 10*time.Millisecond)

		_, err = upload(r, hostBackup(t))
		require.NoError(t, err)
		ready := time.Now()
		for r.State() == RestoreReady {
			_ = r.Status(me) // a page polling, and every other read
			_, _, _ = r.Uploaded(me)
			require.Less(t, time.Since(ready), 5*time.Second, "the TTL was renewed")
			time.Sleep(10 * time.Millisecond)
		}
		require.Equal(t, RestoreNone, r.State())
	})
}

// Every state a crash can leave is finished or cleaned at the next start.
func TestApplyStagedIsIdempotent(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 10, 6, 12, 0, 0, 0, time.UTC)
	write := func(p, body string) { require.NoError(t, os.WriteFile(p, []byte(body), 0o600)) }
	read := func(p string) string {
		b, err := os.ReadFile(p)
		require.NoError(t, err)
		return string(b)
	}

	t.Run("marker without staged file: already done", func(t *testing.T) {
		dir := t.TempDir()
		write(filepath.Join(dir, "kipple.db"), "restored")
		write(filepath.Join(dir, MarkerFile), `{"username":"owner"}`)
		done, err := ApplyStaged(dir, now, time.UTC)
		require.NoError(t, err)
		require.False(t, done.Restored)
		require.NoFileExists(t, filepath.Join(dir, MarkerFile))
		require.Equal(t, "restored", read(filepath.Join(dir, "kipple.db")))
		require.NoDirExists(t, filepath.Join(dir, "backup"))
	})

	t.Run("staged file without marker: never confirmed", func(t *testing.T) {
		dir := t.TempDir()
		write(filepath.Join(dir, "kipple.db"), "live")
		write(filepath.Join(dir, StagedFile), "staged")
		write(filepath.Join(dir, StagedFile+"-journal"), "j")
		write(filepath.Join(dir, UploadFile), "zip")
		write(filepath.Join(dir, MarkerFile+".tmp"), "half a marker")
		done, err := ApplyStaged(dir, now, time.UTC)
		require.NoError(t, err)
		require.False(t, done.Restored)
		require.Equal(t, "live", read(filepath.Join(dir, "kipple.db")))
		for _, f := range []string{StagedFile, StagedFile + "-journal", UploadFile, MarkerFile + ".tmp"} {
			require.NoFileExists(t, filepath.Join(dir, f))
		}
	})

	t.Run("what a cut-off `kipple restore` was checking: deleted", func(t *testing.T) {
		dir := t.TempDir()
		write(filepath.Join(dir, "kipple.db"), "live")
		for _, s := range []string{"", "-wal", upgradeTrial, upgradeTrial + "-wal", upgradeTrial + "-shm"} {
			write(filepath.Join(dir, CheckedFile+s), "left")
		}
		done, err := ApplyStaged(dir, now, time.UTC)
		require.NoError(t, err)
		require.Equal(t, Applied{}, done)
		require.Equal(t, "live", read(filepath.Join(dir, "kipple.db")))
		left, err := filepath.Glob(filepath.Join(dir, CheckedFile+"*"))
		require.NoError(t, err)
		require.Empty(t, left)
	})

	t.Run("crash between the swap and the marker removal", func(t *testing.T) {
		dir := t.TempDir()
		write(filepath.Join(dir, "kipple.db"), "empty")
		write(filepath.Join(dir, "kipple.db-wal"), "wal")
		write(filepath.Join(dir, StagedFile), "staged")
		write(filepath.Join(dir, MarkerFile), `{}`)
		pre, err := Swap(dir, filepath.Join(dir, StagedFile), now) // the swap ran, then the power went
		require.NoError(t, err)
		done, err := ApplyStaged(dir, now.Add(time.Minute), time.UTC)
		require.NoError(t, err)
		require.False(t, done.Restored, "nothing left to swap")
		require.Equal(t, "staged", read(filepath.Join(dir, "kipple.db")))
		require.NoFileExists(t, filepath.Join(dir, MarkerFile))
		require.Equal(t, "empty", read(filepath.Join(pre, "kipple.db")), "the old database is still kept")
		dirs, _ := filepath.Glob(filepath.Join(dir, "backup", "pre-restore-*"))
		require.Len(t, dirs, 1, "no second safety copy of the restored database")
	})

	t.Run("crash in the middle of the swap", func(t *testing.T) {
		dir := t.TempDir()
		stagedLibrary(t, dir, map[string]any{}) // a real database and its marker
		// The live database was moved away and the staged one not yet renamed.
		done, err := ApplyStaged(dir, now, time.UTC)
		require.NoError(t, err)
		require.True(t, done.Restored)
		require.Empty(t, done.Pre)
		require.Equal(t, 1, countRows(t, filepath.Join(dir, "kipple.db"), "account"))
		require.NoFileExists(t, filepath.Join(dir, MarkerFile))
	})

	t.Run("an installed backup carries no content policy mark", func(t *testing.T) {
		dir := t.TempDir()
		stagedLibrary(t, dir, map[string]any{store.SettingContentPolicy: 999})
		done, err := ApplyStaged(dir, now, time.UTC)
		require.NoError(t, err)
		require.True(t, done.Restored)
		require.Zero(t, countRows(t, filepath.Join(dir, "kipple.db"), "settings WHERE key = '"+store.SettingContentPolicy+"'"))
	})

	t.Run("a staged file whose content policy mark cannot be removed is not installed", func(t *testing.T) {
		dir := t.TempDir()
		write(filepath.Join(dir, "kipple.db"), "live")
		write(filepath.Join(dir, StagedFile), "staged") // not a database: the DELETE fails
		write(filepath.Join(dir, MarkerFile), `{}`)
		_, err := ApplyStaged(dir, now, time.UTC)
		require.ErrorContains(t, err, "tried again at the next start")
		require.Equal(t, "live", read(filepath.Join(dir, "kipple.db")))
		require.FileExists(t, filepath.Join(dir, StagedFile))
		require.FileExists(t, filepath.Join(dir, MarkerFile), "it is tried again at the next start")
		require.NoDirExists(t, filepath.Join(dir, "backup"))
	})

	t.Run("nothing at all", func(t *testing.T) {
		dir := t.TempDir()
		done, err := ApplyStaged(dir, now, time.UTC)
		require.NoError(t, err)
		require.Equal(t, Applied{}, done)
	})

	t.Run("DiscardStaged drops a confirmed restore", func(t *testing.T) {
		dir := t.TempDir()
		write(filepath.Join(dir, StagedFile), "staged")
		write(filepath.Join(dir, MarkerFile), `{}`)
		require.True(t, DiscardStaged(dir))
		require.NoFileExists(t, filepath.Join(dir, StagedFile))
		require.NoFileExists(t, filepath.Join(dir, MarkerFile))
		require.False(t, DiscardStaged(dir))
	})
}

func TestEstimateSeconds(t *testing.T) {
	t.Parallel()
	require.Equal(t, 30, EstimateSeconds(0, true))
	require.Equal(t, 32, EstimateSeconds(2<<30, false))
	require.Equal(t, 47, EstimateSeconds(2<<30, true))
}

// The texts a person restoring reads never mention schema numbers.
func TestRestoreTextsSayNoSchemaVersion(t *testing.T) {
	t.Parallel()
	for _, e := range []error{ErrRestoreBusy, ErrRestoreReplaced, ErrRestorePending, ErrNoUpload, ErrNotBackup, ErrUploadTooLarge,
		ErrUploadCut, &NewerError{}, &NewerError{KippleVersion: "1.2"}, &UploadSpaceError{Need: 1, Free: 0}} {
		require.NotContains(t, strings.ToLower(e.Error()), "schema", e.Error())
	}
	require.NotContains(t, strings.ToLower(restoreText), "schema")
}

// The first bytes decide before anything is stored or any space is asked
// for: a file that is not a zip is refused at once.
func TestSniffBeforeSpooling(t *testing.T) {
	t.Parallel()
	asked := 0
	r, dir := newRestorer(t, func(o *RestorerOptions) {
		o.FreeBytes = func(string) (uint64, error) { asked++; return 1 << 40, nil }
	})
	body := append([]byte("not a backup"), bytes.Repeat([]byte("x"), 200<<10)...)
	pr, pw := io.Pipe()
	go func() { _, _ = pw.Write(body[:sniffBytes]) }() // the rest never comes
	_, err := r.Upload(context.Background(), me, pr, int64(len(body)), nil)
	require.ErrorIs(t, err, ErrNotBackup, "refused from the first 64 KB, without waiting for the rest")
	_ = pr.Close()

	require.Zero(t, asked, "no space check for a file that is refused anyway")
	require.NoFileExists(t, filepath.Join(dir, UploadFile))
	require.Equal(t, RestoreNone, r.State())
}

// A restore does not depend on the OPML import limit: a backup whose feeds.opml is over 8 MB restores.
func TestLargeFeedsOPMLDoesNotBlockARestore(t *testing.T) {
	t.Parallel()
	ents := zipEntries(t, hostBackup(t))
	big := append([]byte("<opml><body>"), bytes.Repeat([]byte(" "), 9<<20)...)
	big = append(big, []byte("</body></opml>")...)
	r, _ := newRestorer(t)
	up, err := upload(r, goodZip(ents[DBFile], map[string][]byte{OPMLFile: big}))
	require.NoError(t, err)
	require.Equal(t, "owner", up.Account.Username)
}

// The state and a busy refusal always agree: while a cancelled job still holds
// the slot the state is not none, and once it is none an upload is accepted.
func TestStateAndBusyAgreeAfterCancel(t *testing.T) {
	t.Parallel()
	b := hostBackup(t)
	r, _ := newRestorer(t)
	body := &parkedBody{head: b[:100], parked: make(chan struct{}), unblock: make(chan struct{})}
	release := make(chan struct{})
	first := make(chan error, 1)
	go func() {
		// A read that the stop hook does not unblock at once.
		_, err := r.Upload(context.Background(), me, body, int64(len(b)), func() {
			go func() { <-release; close(body.unblock) }()
		})
		first <- err
	}()
	// Only once the job waits inside the body's read is it sure to hold the
	// slot after Drop: between two reads it would see the cancel and stop.
	<-body.parked
	r.Drop() // returns without waiting
	require.Equal(t, RestoreUploading, r.State(), "the job still holds the slot")
	_, err := upload(r, b)
	require.ErrorIs(t, err, ErrRestoreBusy)
	close(release)
	require.ErrorIs(t, <-first, context.Canceled)
	require.Equal(t, RestoreNone, r.State())
	_, err = upload(r, b)
	require.NoError(t, err)
}

// parkedBody hands out head, then closes parked and blocks in its next read
// until unblock is closed.
type parkedBody struct {
	head            []byte
	parked, unblock chan struct{}
}

func (p *parkedBody) Read(b []byte) (int, error) {
	if len(p.head) > 0 {
		n := copy(b, p.head)
		p.head = p.head[n:]
		return n, nil
	}
	close(p.parked)
	<-p.unblock
	return 0, errors.New("late")
}

// manyEntries is a zip with n empty stored entries (zip64 records from 65535 on).
func manyEntries(t *testing.T, n int) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for i := range n {
		_, err := zw.CreateHeader(&zip.FileHeader{Name: fmt.Sprint(i), Method: zip.Store})
		require.NoError(t, err)
	}
	require.NoError(t, zw.Close())
	return buf.Bytes()
}

// archive/zip reads directory headers from the directory's offset until one
// fails, whatever count the end record gives, and switches to the zip64 record
// when the count, the size or the offset is saturated. A crafted end record
// can claim 3 entries over a real directory of thousands; the directory must
// end exactly where the end record (or the zip64 record) begins.
func TestZipDirectoryCannotBeMisdescribed(t *testing.T) {
	t.Parallel()
	extract := func(b []byte) error {
		src := filepath.Join(t.TempDir(), "x.zip")
		require.NoError(t, os.WriteFile(src, b, 0o600))
		_, err := ExtractDB(src, filepath.Join(t.TempDir(), "o.db"))
		return err
	}
	big := manyEntries(t, 65536*2+3)
	z64 := bytes.LastIndex(big, []byte{'P', 'K', 6, 6})
	require.Positive(t, z64)
	dirOff := binary.LittleEndian.Uint64(big[z64+48:])

	// The reproduction: a plain end record (count 3, size 200) put where the zip64
	// one was, its offset pointing at the real directory of 131075 headers.
	plain := func(count uint16, size, off uint32) []byte {
		out := append([]byte{}, big[:z64]...)
		e := make([]byte, eocdLen)
		binary.LittleEndian.PutUint32(e, eocdSig)
		binary.LittleEndian.PutUint16(e[8:], count)
		binary.LittleEndian.PutUint16(e[10:], count)
		binary.LittleEndian.PutUint32(e[12:], size)
		binary.LittleEndian.PutUint32(e[16:], off)
		return append(out, e...)
	}
	require.ErrorContains(t, extract(plain(3, 200, uint32(dirOff))), "not where its end record says")
	// Sized honestly, the directory is far too large.
	require.ErrorContains(t, extract(plain(3, uint32(uint64(z64)-dirOff), uint32(dirOff))), "directory is")

	// The real zip64 file: its zip64 record is read and counted.
	require.ErrorContains(t, extract(big), "holds 131075 files")
	// Only the offset saturated (count and size look small): archive/zip still
	// reads the zip64 record, and so does the check.
	crafted := bytes.Clone(big)
	eocd := bytes.LastIndex(crafted, []byte{'P', 'K', 5, 6})
	binary.LittleEndian.PutUint16(crafted[eocd+8:], 3)
	binary.LittleEndian.PutUint16(crafted[eocd+10:], 3)
	binary.LittleEndian.PutUint32(crafted[eocd+12:], 200)
	binary.LittleEndian.PutUint32(crafted[eocd+16:], 0xffffffff)
	require.ErrorContains(t, extract(crafted), "holds 131075 files")
	// Saturated without a zip64 record.
	small := goodZip([]byte("db"), nil)
	eocd = bytes.LastIndex(small, []byte{'P', 'K', 5, 6})
	binary.LittleEndian.PutUint32(small[eocd+16:], 0xffffffff)
	require.ErrorContains(t, extract(small), "zip64")
	// Data before the first entry (a non-zero base offset) is refused too.
	stub := append([]byte("prefix"), goodZip([]byte("db"), nil)...)
	require.ErrorContains(t, extract(stub), "not where its end record says")
}

// A real backup whose kipple.db needs zip64 fields (as a 4 GiB one does) has
// a zip64 record in front of an unsaturated end record: it passes.
func TestZipDirectoryAcceptsAZip64Writer(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.CreateRaw(&zip.FileHeader{Name: DBFile, Method: zip.Store, CompressedSize64: 1, UncompressedSize64: 1 << 32})
	require.NoError(t, err)
	_, _ = w.Write([]byte("x"))
	require.NoError(t, zw.Close())
	require.Positive(t, bytes.LastIndex(buf.Bytes(), []byte{'P', 'K', 6, 6}), "the writer added a zip64 record")
	src := filepath.Join(t.TempDir(), "z.zip")
	require.NoError(t, os.WriteFile(src, buf.Bytes(), 0o600))
	require.NoError(t, checkZipDirectory(src))
}

// A panic while the check reads the upload is a refused upload: the check runs on a goroutine of
// its own, where an unrecovered panic would end the process. FreeBytes is asked once while the
// body arrives (the caller's goroutine), then by Extract on the check's goroutine.
func TestPanicInTheCheckIsARefusedUpload(t *testing.T) {
	t.Parallel()
	b := hostBackup(t)
	calls := 0
	r, dir := newRestorer(t, func(o *RestorerOptions) {
		o.FreeBytes = func(string) (uint64, error) {
			calls++
			if calls == 2 {
				panic("boom")
			}
			return 1 << 40, nil
		}
	})
	_, err := upload(r, b)
	require.Error(t, err)
	require.Contains(t, err.Error(), "panicked")
	var bad *BadUploadError
	require.False(t, errors.As(err, &bad))
	require.Equal(t, RestoreFailed, r.Status(me).State)
	require.NoFileExists(t, filepath.Join(dir, UploadFile))
	require.NoFileExists(t, filepath.Join(dir, StagedFile))
	_, err = upload(r, b)
	require.NoError(t, err, "the slot is free: a new upload replaces the failed one")
}
