package backup

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/WPTK/kipple/internal/setup"
	"github.com/WPTK/kipple/internal/store"
)

// openUntrusted opens a database that came from outside: no -wal or -shm
// beside it, and trusted_schema off, so a trigger or view in it cannot call a
// function with side effects.
func openUntrusted(path string) (*sql.DB, error) {
	return openDSN(path, url.Values{"_pragma": {"busy_timeout(5000)", "journal_mode(DELETE)", "trusted_schema(0)"}})
}

// checkStaged verifies an extracted database: a Kipple database of a version
// this binary knows, holding nothing a fresh database of that version does not
// (CheckSchema), passing the integrity checks, with an account row.
func checkStaged(ctx context.Context, path, kippleVersion string) (DBInfo, BackupAccount, error) {
	db, err := openUntrusted(path)
	if err != nil {
		return DBInfo{}, BackupAccount{}, err
	}
	defer db.Close()
	bad := func(err error) (DBInfo, BackupAccount, error) {
		if newer, ok := errors.AsType[*NewerError](err); ok {
			newer.KippleVersion = kippleVersion
			return DBInfo{}, BackupAccount{}, newer
		}
		if diskFull(err) {
			return DBInfo{}, BackupAccount{}, ErrDiskFull
		}
		return DBInfo{}, BackupAccount{}, &BadUploadError{Err: err, Library: true}
	}
	info, err := checkUntrusted(ctx, db, DBFile)
	if err != nil {
		return bad(err)
	}
	acct, err := readAccount(ctx, db)
	if err != nil {
		return bad(err)
	}
	return info, acct, nil
}

// CheckRestore verifies a database file that `kipple restore` is about to
// install, with the same checks the web restore applies to an upload: opened
// with trusted_schema off, its schema compared with Kipple's own (CheckSchema)
// before anything else runs on it, then its contents (checkContents) and the
// full integrity checks. With upgrade, an older one is also upgraded on a copy
// (checkUpgrade). The command asks for that with a zip only: a bare database
// can be the `pre-migration-*` snapshot that leads back to an older Kipple,
// which has to work when the upgrade is what failed. It reads the counts the
// command prints. The file is a copy under another name than the one the user
// gave, so its errors call it "the database" (the command names the backup
// itself).
func CheckRestore(ctx context.Context, path string, upgrade bool) (DBInfo, error) {
	db, err := openUntrusted(path)
	if err != nil {
		return DBInfo{}, err
	}
	defer db.Close()
	info, err := checkUntrusted(ctx, db, "the database")
	if err != nil || !upgrade {
		return info, err
	}
	if err := db.Close(); err != nil {
		return DBInfo{}, err
	}
	return info, checkUpgrade(ctx, path, info.SchemaVersion, "the database", restoreFreeBytes)
}

// upgradeTrial is what checkUpgrade adds to the name of the checked database for its copy.
const upgradeTrial = "-upgrade"

// checkUpgrade upgrades a copy of the checked database at path to this binary's schema and deletes the copy. An
// older backup is upgraded by the first start on it, after the previous library was moved away: one the migrations
// cannot upgrade is refused here, while nothing has changed. Without room for the copy and the upgrade, by free (the
// free space of a folder), it is an *UploadSpaceError.
func checkUpgrade(ctx context.Context, path string, version int, name string, free func(dir string) (uint64, error)) error {
	if version >= store.LatestVersion() {
		return nil
	}
	st, err := os.Stat(path)
	if err != nil {
		return err
	}
	need := st.Size()*upgradeSpaceNum/upgradeSpaceDen + upgradeSpaceSlack
	if n, err := free(filepath.Dir(path)); err == nil && n < uint64(need) {
		return &UploadSpaceError{Need: need, Free: int64(n)}
	}
	trial := path + upgradeTrial
	removeDatabase(trial)
	defer removeDatabase(trial)
	err = copyTo(ctx, path, trial)
	if err == nil {
		err = store.TryUpgrade(ctx, trial)
	}
	if err != nil && ctx.Err() == nil && !diskFull(err) {
		return fmt.Errorf("%s cannot be upgraded to this version of Kipple: %w", name, err)
	}
	return err
}

// copyTo copies the closed file src to the new private file dst until ctx ends.
func copyTo(ctx context.Context, src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, &ctxReader{ctx, in})
	return errors.Join(err, out.Close())
}

// removeDatabase deletes a database file and anything SQLite left beside it.
func removeDatabase(path string) {
	for _, s := range []string{"", "-journal", "-wal", "-shm"} {
		_ = os.Remove(path + s)
	}
}

// RemoveChecked deletes a database that was written to be checked, and the copy that checkUpgrade made of it.
func RemoveChecked(path string) {
	removeDatabase(path)
	removeDatabase(path + upgradeTrial)
}

// checkUntrusted is the check both restores share: a Kipple database of a
// version this binary knows, holding nothing a fresh database of that version
// does not, passing the full integrity checks. db must have been opened with
// openUntrusted; name is what its errors call the file.
func checkUntrusted(ctx context.Context, db *sql.DB, name string) (DBInfo, error) {
	var appID, version int
	if err := db.QueryRowContext(ctx, "PRAGMA application_id").Scan(&appID); err != nil {
		return DBInfo{}, fmt.Errorf("%s is not a readable database: %w", name, err)
	}
	if appID != store.ApplicationID {
		return DBInfo{}, notKipple("%s is not a Kipple database", name)
	}
	if err := db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); err != nil {
		return DBInfo{}, err
	}
	switch {
	case version > store.LatestVersion():
		return DBInfo{}, &NewerError{}
	case version < 1:
		return DBInfo{}, notKipple("%s is empty", name)
	}
	// Before anything else runs on it: the integrity checks below write to the
	// search index.
	if err := checkSchema(ctx, db, version, name); err != nil {
		return DBInfo{}, err
	}
	if err := checkContents(ctx, db, version, name); err != nil {
		return DBInfo{}, err
	}
	return inspect(ctx, db, true)
}

// CheckSchema compares the schema of db (at version) with a fresh database of
// the same version, in both directions: any table, index, trigger or view the
// fresh one does not have is refused, and so is one it has that db lacks, one
// whose definition differs (its text with comments and spacing ignored,
// store.NormalizeSQL, which is where constraints, defaults and index
// conditions are written), and a table or index whose shape differs
// (store.SchemaObject.Shape: its columns and kind as SQLite reads them). A
// table redefined with other columns, as a virtual table or with generated
// columns would pass a check by name and then stop Kipple at every start.
// SQLite's own bookkeeping (sqliteInternal) is the only exception; a trigger or
// view is never one.
//
// Everything that reads only sqlite_master (names, tables, definitions) is
// checked first, and the whole upload refused on any difference, before a shape
// is read: reading one runs SQLite's own code on the object, which must then be
// one Kipple made.
func CheckSchema(ctx context.Context, db *sql.DB, version int) error {
	return checkSchema(ctx, db, version, DBFile)
}

// checkSchema is CheckSchema with name, what its errors call the file.
func checkSchema(ctx context.Context, db *sql.DB, version int, name string) error {
	want, err := store.SchemaAt(ctx, version)
	if err != nil {
		return err
	}
	have, err := store.ReadSchema(ctx, db)
	if err != nil {
		return err
	}
	key := func(o store.SchemaObject) string { return o.Type + "\x00" + o.Name }
	ref := map[string]store.SchemaObject{}
	for _, o := range want {
		ref[key(o)] = o
	}
	seen := map[string]bool{}
	var shaped []store.SchemaObject // matched by name and text: their shapes are compared next
	for _, o := range have {
		seen[key(o)] = true
		w, ok := ref[key(o)]
		switch {
		case !ok && sqliteInternal(o):
		case !ok:
			return notKipple("%s holds the %s %q, which Kipple never creates", name, o.Type, o.Name)
		case !strings.EqualFold(w.Table, o.Table):
			return notKipple("%s has the %s %q on the wrong table", name, o.Type, o.Name)
		case !sqliteInternal(o) && store.NormalizeSQL(o.SQL) != store.NormalizeSQL(w.SQL):
			return notKipple("%s has a changed %s %q", name, o.Type, o.Name)
		case !sqliteInternal(o) && (o.Type == "table" || o.Type == "index"):
			shaped = append(shaped, o)
		}
	}
	for _, w := range want {
		if !seen[key(w)] && !sqliteInternal(w) {
			return notKipple("%s lacks the %s %q", name, w.Type, w.Name)
		}
	}
	for _, o := range shaped {
		got, err := store.Shape(ctx, db, o)
		if err != nil {
			return fmt.Errorf("%s: read the %s %q: %w", name, o.Type, o.Name, err)
		}
		if got != ref[key(o)].Shape {
			return notKipple("%s has a changed %s %q", name, o.Type, o.Name)
		}
	}
	return nil
}

// sqliteOwn are SQLite's bookkeeping tables as SQLite itself defines them.
var sqliteOwn = map[string]string{
	"sqlite_sequence": "CREATE TABLE sqlite_sequence(name,seq)",
	"sqlite_stat1":    "CREATE TABLE sqlite_stat1(tbl,idx,stat)",
	"sqlite_stat4":    "CREATE TABLE sqlite_stat4(tbl,idx,neq,nlt,ndlt,sample)",
}

// sqliteInternal reports SQLite's own bookkeeping, which comes and goes with
// ANALYZE, PRAGMA optimize and AUTOINCREMENT: the sqlite_sequence and
// sqlite_stat tables, and the indexes SQLite makes for UNIQUE and PRIMARY KEY
// (no SQL). Nothing else named sqlite_* is, whatever its name says, and neither
// is one of those tables under another definition.
func sqliteInternal(o store.SchemaObject) bool {
	switch o.Type {
	case "table":
		def, ok := sqliteOwn[o.Name]
		return ok && store.NormalizeSQL(o.SQL) == def
	case "index":
		return strings.HasPrefix(o.Name, "sqlite_autoindex_") && o.SQL == ""
	}
	return false
}

func readAccount(ctx context.Context, db *sql.DB) (BackupAccount, error) {
	var modes int
	if err := db.QueryRowContext(ctx, "SELECT count(*) FROM pragma_table_info('account') WHERE name = 'auth_mode'").Scan(&modes); err != nil {
		return BackupAccount{}, err
	}
	mode := "'" + store.AuthStandard + "'" // before account modes existed every account was standard
	if modes > 0 {
		mode = "auth_mode"
	}
	var a BackupAccount
	var hash, m string
	err := db.QueryRowContext(ctx, "SELECT username, password_hash, "+mode+" FROM account WHERE id = 1").Scan(&a.Username, &hash, &m)
	if errors.Is(err, sql.ErrNoRows) {
		return BackupAccount{}, notKipple("it holds no account")
	}
	if err != nil {
		return BackupAccount{}, err
	}
	a.HasPassword = hash != ""
	a.Open = m == store.AuthOpen
	return a, nil
}

// EstimateSeconds is how long the restart that applies a restore of dbBytes
// should take, from the measured times in docs/performance.md: about 16 s per
// GB to restore and, for a backup of an older Kipple, about 7.5 s per GB for
// the safety copy and the upgrade. Rounded up, at least 30 s.
func EstimateSeconds(dbBytes int64, older bool) int {
	perGB := 16.0
	if older {
		perGB += 7.5
	}
	s := int(math.Ceil(float64(dbBytes) / (1 << 30) * perGB))
	return max(s, 30)
}

// prepareStaged edits the staged copy before it is installed. Every web session
// is signed out, the feeds' network exceptions are turned off, and the backup's
// server settings (ServerSettingPrefixes: they describe the server it was made
// on, and the trusted proxies also decide who may claim to be which client) are
// replaced by the live instance's own, so a restore does not drop the address
// this instance answers at (live may be nil: then they are only cleared).
// passwordHash, when not empty, becomes the web password and the only way to
// sign in: the Reader API password is removed (the owner makes a new one in
// Settings) and the account secret, which keys the Reader API tokens, is new.
func prepareStaged(ctx context.Context, path, passwordHash string, live *sql.DB) error {
	db, err := openUntrusted(path)
	if err != nil {
		return err
	}
	defer db.Close()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, "DELETE FROM sessions"); err != nil {
		return fmt.Errorf("restore: sign out sessions: %w", err)
	}
	if live == nil {
		if err := clearServerSettings(ctx, tx); err != nil {
			return fmt.Errorf("restore: clear the server settings: %w", err)
		}
	} else {
		rows, err := readServerSettings(ctx, live)
		if err != nil {
			return fmt.Errorf("restore: read this server's settings: %w", err)
		}
		if err := writeServerSettings(ctx, tx, rows); err != nil {
			return fmt.Errorf("restore: keep this server's settings: %w", err)
		}
	}
	// The exceptions belong to the network the backup was made in (an OPML import drops them too). The owner turns them
	// on again for a feed that needs one, in its editor.
	if _, err := tx.ExecContext(ctx, "UPDATE feeds SET allow_private_net = 0, allow_insecure_tls = 0 WHERE allow_private_net <> 0 OR allow_insecure_tls <> 0"); err != nil {
		return fmt.Errorf("restore: turn off the feeds' network exceptions: %w", err)
	}
	if passwordHash != "" {
		var modes int
		if err := tx.QueryRowContext(ctx, "SELECT count(*) FROM pragma_table_info('account') WHERE name = 'auth_mode'").Scan(&modes); err != nil {
			return err
		}
		secret, err := setup.NewSecret()
		if err != nil {
			return fmt.Errorf("restore: make a new account secret: %w", err)
		}
		q := "UPDATE account SET password_hash = ?, api_password_hash = NULL, secret = ?, updated_at = unixepoch() WHERE id = 1"
		args := []any{passwordHash, secret}
		if modes > 0 {
			q = "UPDATE account SET password_hash = ?, api_password_hash = NULL, secret = ?, auth_mode = ?, updated_at = unixepoch() WHERE id = 1"
			args = append(args, store.AuthStandard)
		}
		res, err := tx.ExecContext(ctx, q, args...)
		if err != nil {
			return fmt.Errorf("restore: set the new password: %w", err)
		}
		if n, _ := res.RowsAffected(); n != 1 {
			return errors.New("restore: the backup holds no account")
		}
	} else if err := noteRestoredAccess(ctx, tx); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	return db.Close()
}

// Grants says, one plain phrase each, what the database at path has that its counts do not show and `kipple restore`
// keeps.
func Grants(ctx context.Context, path string) ([]string, error) {
	db, err := openUntrusted(path)
	if err != nil {
		return nil, err
	}
	defer db.Close()
	var private, insecure, security int
	if err := db.QueryRowContext(ctx, `SELECT (SELECT count(*) FROM feeds WHERE allow_private_net = 1),
		(SELECT count(*) FROM feeds WHERE allow_insecure_tls = 1),
		(SELECT count(*) FROM settings WHERE key IN ('`+strings.Join(store.ReachKeys, "', '")+`') AND value NOT IN ('""', '[]', '{}'))`).Scan(&private, &insecure, &security); err != nil {
		return nil, err
	}
	var out []string
	if private > 0 {
		out = append(out, fmt.Sprintf("%d feed(s) that may reach addresses in your private network", private))
	}
	if insecure > 0 {
		out = append(out, fmt.Sprintf("%d feed(s) that accept an invalid security certificate", insecure))
	}
	if security > 0 {
		out = append(out, "its own address and access settings (public address, trusted proxies, Cloudflare Access)")
	}
	if a, err := readAccount(ctx, db); err == nil && a.Open {
		out = append(out, "an account without a password (open mode)")
	}
	return out, nil
}

// RecordRestoreGap marks the days up to today as a statistics gap in the database about to be
// installed (the staged copy, or the temporary copy of `kipple restore`; one path for both): the
// reading since the backup was made is in the database being replaced, and a comparison must not
// read those days as quiet. It runs just before the rename, so the gap lands atomically with the
// restore and a re-run is idempotent. It also replaces a marker from the future. Statistics only: a
// failure is for the caller to log, never a reason to stop a restore or a start.
func RecordRestoreGap(ctx context.Context, path string, now time.Time) error {
	db, err := openUntrusted(path)
	if err != nil {
		return err
	}
	defer db.Close()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if err := store.RecordStatsGap(ctx, tx, "", now); err != nil {
		return fmt.Errorf("record the statistics gap since the backup: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	return db.Close()
}

// marker is MarkerFile: what was confirmed, for the log of the start that
// applies it. Its existence is the confirmation.
type marker struct {
	KippleVersion string `json:"kipple_version"`
	CreatedAt     string `json:"created_at"`
	Username      string `json:"username"`
}

// MarkerPending reports whether a confirmed restore or reset waits for the next
// start.
func MarkerPending(dataDir string) bool {
	_, err := os.Stat(filepath.Join(dataDir, MarkerFile))
	return err == nil
}

// writeMarker writes path atomically (a temporary file, synced, renamed) so a
// crash leaves either no marker or a whole one. With exclusive the marker is
// created in place with O_EXCL instead, which fails (ErrRestorePending) when one
// exists, so two writers can never both win.
func writeMarker(path string, m marker, exclusive bool) error {
	b, err := json.Marshal(m)
	if err != nil {
		return err
	}
	if exclusive {
		// Created in place with O_EXCL: of two writers one wins, and the file's
		// content is only for the log, so a crash while it is written leaves a
		// marker that still means "apply the staged database".
		f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if errors.Is(err, fs.ErrExist) {
			return ErrRestorePending
		}
		if err != nil {
			return fmt.Errorf("restore: marker: %w", err)
		}
		_, err = f.Write(b)
		if err == nil {
			err = f.Sync()
		}
		if cerr := f.Close(); err == nil {
			err = cerr
		}
		if err != nil {
			_ = os.Remove(path)
			return fmt.Errorf("restore: marker: %w", err)
		}
		syncDir(filepath.Dir(path))
		return nil
	}
	tmp := path + ".tmp"
	_ = os.Remove(tmp)
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return fmt.Errorf("restore: marker: %w", err)
	}
	_, err = f.Write(b)
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(tmp, path)
	}
	if err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("restore: marker: %w", err)
	}
	syncDir(filepath.Dir(path))
	return nil
}

// syncDir makes renames in dir durable where the OS allows it (not on Windows).
func syncDir(dir string) {
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
}

// removeStaged deletes the files of an upload: the spool, the staged database
// and anything SQLite left beside it.
func removeStaged(dataDir string) {
	RemoveChecked(filepath.Join(dataDir, StagedFile))
	for _, p := range []string{filepath.Join(dataDir, UploadFile), filepath.Join(dataDir, MarkerFile+".tmp")} {
		_ = os.Remove(p)
	}
}

// MaxMarkerAge is how old a confirmed restore or reset may be and still be
// applied at start (one whose swap had begun may be older: ApplyStaged).
const MaxMarkerAge = 7 * 24 * time.Hour

// Applied is what ApplyStaged did.
type Applied struct {
	// Restored: a confirmed restore was installed now.
	Restored bool
	// Stale: a confirmed marker older than MaxMarkerAge was not applied. MarkerTime is
	// when it was written (its file time) and StaleErr why removing it failed (nil:
	// it and the staged database were removed).
	Stale      bool
	MarkerTime time.Time
	StaleErr   error
	// GapErr: the statistics gap could not be written into the database before it was installed
	// (the restore went ahead; the caller logs it).
	GapErr error
	// Pre is the directory the replaced database went to ("" when there was none).
	Pre string
	// KippleVersion, CreatedAt and Username describe the backup, from the marker.
	KippleVersion, CreatedAt, Username string
}

// ApplyStaged finishes a restore confirmed in the setup wizard, a `kipple
// restore` that was cut off (Install), or a reset confirmed in Settings (a reset
// stages a fresh database that keeps the server settings, so it is a restore
// like any other). Run it at start under the data lock, before the database is
// opened. It is idempotent, so a crash at any point is finished or cleaned up by
// the next start:
//
//   - marker and staged database: the staged one replaces kipple.db (the old one
//     goes to backup/pre-restore-*, as with `kipple restore`), then the marker is
//     removed;
//   - marker without a staged database: the swap was done and only the marker
//     was left: it is removed;
//   - staged database (or a spooled upload) without a marker: an upload that was
//     never confirmed, or expired with the process: deleted;
//   - a database that `kipple restore` was still checking (CheckedFile): deleted.
//
// A failed swap puts the old database back and keeps the marker, so the next
// start tries again; so does a staged database whose content policy mark
// cannot be removed (ForgetContentPolicy), which is never installed. A marker
// older than MaxMarkerAge (by its file time) is discarded with its staged
// database instead (Applied.Stale), unless kipple.db is missing. local is the
// server's zone (PrunePreRestore).
func ApplyStaged(dataDir string, now time.Time, local *time.Location) (Applied, error) {
	// What a `kipple restore` was checking when it was cut off. It holds the data lock as well, so none runs now.
	RemoveChecked(filepath.Join(dataDir, CheckedFile))
	mpath := filepath.Join(dataDir, MarkerFile)
	b, err := os.ReadFile(mpath)
	if errors.Is(err, fs.ErrNotExist) {
		removeStaged(dataDir)
		return Applied{}, nil
	}
	if err != nil {
		return Applied{}, fmt.Errorf("restore: read %s: %w", MarkerFile, err)
	}
	var m marker
	_ = json.Unmarshal(b, &m) // only for the log; the file's existence is the confirmation
	out := Applied{KippleVersion: m.KippleVersion, CreatedAt: m.CreatedAt, Username: m.Username}
	// A marker that outlived days of use (a rollback to a Kipple that ignores it,
	// then an upgrade again) is a decision nobody still means: drop it. Not when
	// kipple.db is missing: then the swap had begun.
	_, live := os.Stat(filepath.Join(dataDir, "kipple.db"))
	if fi, err := os.Stat(mpath); err == nil && live == nil && now.Sub(fi.ModTime()) > MaxMarkerAge {
		out.Stale, out.MarkerTime = true, fi.ModTime()
		if err := os.Remove(mpath); err != nil && !errors.Is(err, fs.ErrNotExist) {
			out.StaleErr = err // it is not applied, and removed at a later start
			return out, nil
		}
		removeStaged(dataDir)
		return out, nil
	}
	out, err = applyConfirmed(dataDir, out, now, local)
	if err != nil && !out.Restored {
		err = fmt.Errorf("%w (it is tried again at the next start; to start on the current database instead, delete %s and %s in the data folder)", err, MarkerFile, StagedFile)
	}
	return out, err
}

// applyConfirmed is ApplyStaged for a marker that counts. out is what it adds to.
func applyConfirmed(dataDir string, out Applied, now time.Time, local *time.Location) (Applied, error) {
	staged, mpath := filepath.Join(dataDir, StagedFile), filepath.Join(dataDir, MarkerFile)
	if _, err := os.Stat(staged); err == nil {
		out.GapErr = RecordRestoreGap(context.Background(), staged, now)
		// A database that still carries the backup's own content policy mark is never installed: the start would
		// trust the mark and skip cleaning the stored article HTML. `kipple restore` stops here too.
		if err := ForgetContentPolicy(context.Background(), staged); err != nil {
			return Applied{}, err
		}
		pre, err := Swap(dataDir, staged, now)
		if err != nil {
			return Applied{}, fmt.Errorf("restore: %w", err)
		}
		syncDir(dataDir)
		out.Restored, out.Pre = true, pre
		PrunePreRestore(filepath.Join(dataDir, "backup"), now, local)
	} else if !errors.Is(err, fs.ErrNotExist) {
		return Applied{}, fmt.Errorf("restore: %w", err)
	}
	if err := os.Remove(mpath); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return out, fmt.Errorf("restore: remove %s: %w", MarkerFile, err)
	}
	removeStaged(dataDir)
	return out, nil
}

// Install puts the verified database tmp in the place of kipple.db for `kipple restore`, the way a restore confirmed in
// the setup wizard is: staged and confirmed first, then applied, here at once. The next start finishes what a kill or a
// power cut stopped half way (ApplyStaged). own is told the two files it made, for a restore run by another user than the
// server's.
func Install(dataDir, tmp string, own func(paths ...string), now time.Time, local *time.Location) (Applied, error) {
	staged, mpath := filepath.Join(dataDir, StagedFile), filepath.Join(dataDir, MarkerFile)
	if err := os.Rename(tmp, staged); err != nil {
		return Applied{}, fmt.Errorf("restore: %w", err)
	}
	if err := writeMarker(mpath, marker{}, false); err != nil {
		removeStaged(dataDir)
		return Applied{}, err
	}
	own(staged, mpath)
	done, err := applyConfirmed(dataDir, Applied{}, now, local)
	if err != nil && !done.Restored {
		DiscardStaged(dataDir) // it is reported as failed: the next start must not do it after all
	}
	return done, err
}

// DiscardStaged deletes a restore staged in the setup wizard, confirmed or not,
// and reports whether a confirmed one was dropped. `kipple restore` runs it
// before its own swap: that restore is the newer decision, and dropping the
// other first means a crash in between can never leave both in place.
func DiscardStaged(dataDir string) bool {
	err := os.Remove(filepath.Join(dataDir, MarkerFile))
	removeStaged(dataDir)
	return err == nil
}

// ForgetContentPolicy deletes, in the database about to be installed, the record of which sanitize
// policy its stored article HTML was cleaned under. The record came from the server that made the
// backup (or from whoever edited the file), so the restored library is cleaned again when Kipple
// starts, whatever it claimed.
func ForgetContentPolicy(ctx context.Context, path string) error {
	db, err := openUntrusted(path)
	if err != nil {
		return err
	}
	defer db.Close()
	if _, err := db.ExecContext(ctx, "DELETE FROM settings WHERE key = ?", store.SettingContentPolicy); err != nil {
		return fmt.Errorf("restore: forget the content policy mark: %w", err)
	}
	// The planner statistics came with the file too. Kipple gathers them again when it opens the library (PRAGMA
	// optimize).
	for _, table := range []string{"sqlite_stat1", "sqlite_stat4"} {
		if _, err := db.ExecContext(ctx, "DROP TABLE IF EXISTS "+table); err != nil {
			return fmt.Errorf("restore: drop the planner statistics: %w", err)
		}
	}
	return db.Close()
}
