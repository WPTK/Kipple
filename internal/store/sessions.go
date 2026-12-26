package store

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"unicode/utf8"
)

// ErrOvertaken refuses a write that rests on a password, a mode or a session that is not in force: another change of the
// account was stored first.
var ErrOvertaken = errors.New("store: the account changed meanwhile")

// callerSignedIn refuses (ErrOvertaken) a write whose caller's session ended since it was checked: a new password or
// mode ended it, and with it what the caller had proven. "" is a caller without one (the command line).
func callerSignedIn(ctx context.Context, tx *sql.Tx, session string) error {
	if session == "" {
		return nil
	}
	var alive bool
	if err := tx.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM sessions WHERE id = ?)", session).Scan(&alive); err != nil {
		return err
	}
	if !alive {
		return ErrOvertaken
	}
	return nil
}

// CreateSession stores a web session under id (the hex sha256 of the cookie
// value; the cookie itself is never stored) and purges expired ones. proven is
// the account the sign-in was checked against: a new password or mode ends the
// sessions stored before it (SetPasswordHash, ResetPassword), so one stored
// after it must not rest on the old one (ErrOvertaken).
func (d *DB) CreateSession(ctx context.Context, proven Account, id string, now, expires int64, userAgent, remoteIP string) error {
	return d.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, "DELETE FROM sessions WHERE expires_at < ?", now); err != nil {
			return err
		}
		res, err := tx.ExecContext(ctx, `INSERT INTO sessions (id, created_at, last_seen_at, expires_at, user_agent, remote_ip)
			SELECT ?, ?, ?, ?, ?, ? FROM account WHERE id = 1 AND password_hash = ? AND auth_mode = ?`,
			id, now, now, expires, truncate(userAgent, 300), remoteIP, proven.PasswordHash, cmp.Or(proven.AuthMode, AuthStandard))
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return ErrOvertaken
		}
		return nil
	})
}

// SessionState says what CheckSession found.
type SessionState int

// Session lookup outcomes.
const (
	SessionNone    SessionState = iota // unknown or expired
	SessionValid                       // valid, not touched
	SessionRenewed                     // valid and slid forward: re-issue the cookie
)

// CheckSession looks a session up. When it was last seen more than an hour ago
// the expiry slides to newExpires (design §7: last_seen_at updated at most hourly).
func (d *DB) CheckSession(ctx context.Context, id string, now, newExpires int64) (SessionState, error) {
	var lastSeen, expires int64
	err := d.reader.QueryRowContext(ctx, "SELECT last_seen_at, expires_at FROM sessions WHERE id = ?", id).Scan(&lastSeen, &expires)
	if errors.Is(err, sql.ErrNoRows) {
		return SessionNone, nil
	}
	if err != nil {
		return SessionNone, err
	}
	if expires <= now {
		return SessionNone, nil
	}
	if now-lastSeen < 3600 {
		return SessionValid, nil
	}
	err = d.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, "UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?", now, newExpires, id)
		return err
	})
	if err != nil {
		return SessionValid, nil // the read said valid; a failed slide is not a logout
	}
	return SessionRenewed, nil
}

// DeleteSessions removes several sessions in one write (logout and sign-in end every session a browser holds a cookie for).
func (d *DB) DeleteSessions(ctx context.Context, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	return d.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		for _, id := range ids {
			if _, err := tx.ExecContext(ctx, "DELETE FROM sessions WHERE id = ?", id); err != nil {
				return err
			}
		}
		return nil
	})
}

// truncate cuts s to at most n bytes on a rune boundary, so a stored user
// agent never ends in half a UTF-8 character. Bytes that are not valid UTF-8
// are cut at n (at most utf8.UTFMax-1 bytes are given back looking for a
// boundary).
func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for i := n; i > 0 && i > n-utf8.UTFMax; i-- {
		if utf8.RuneStart(s[i]) {
			return s[:i]
		}
	}
	return s[:n]
}

// SessionActive reports whether the session exists and has not expired. It is
// read-only (no sliding), for long-lived streams that re-check their session.
func (d *DB) SessionActive(ctx context.Context, id string, now int64) (bool, error) {
	var expires int64
	err := d.reader.QueryRowContext(ctx, "SELECT expires_at FROM sessions WHERE id = ?", id).Scan(&expires)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil && expires > now, err
}
