package backup

import (
	"context"
	"database/sql"
	"fmt"

	"github.com/WPTK/kipple/internal/store"
)

// RevokeSessions deletes every web session in the database file at path
// (restore does this to the copy it is about to install), returning how many.
// The file came from outside, so it is opened like every other restore step,
// with trusted_schema off. It also notes the Reader API password the file brings
// (noteRestoredAccess).
func RevokeSessions(ctx context.Context, path string) (int64, error) {
	db, err := openUntrusted(path)
	if err != nil {
		return 0, err
	}
	defer db.Close()
	if err := noteRestoredAccess(ctx, db); err != nil {
		return 0, err
	}
	res, err := db.ExecContext(ctx, "DELETE FROM sessions")
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// noteRestoredAccess records the Reader API password of a backup that keeps it: it ends with the next web password
// (store.SettingRestoredAPIHash).
func noteRestoredAccess(ctx context.Context, db interface {
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}) error {
	if _, err := db.ExecContext(ctx, `INSERT INTO settings (key, value) SELECT ?, json_quote(api_password_hash) FROM account WHERE api_password_hash IS NOT NULL
		ON CONFLICT (key) DO UPDATE SET value = excluded.value`, store.SettingRestoredAPIHash); err != nil {
		return fmt.Errorf("restore: note the backup's app password: %w", err)
	}
	return nil
}
