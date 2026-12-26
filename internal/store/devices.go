package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
)

// Per-device appearance profiles (backend-additions-round2 section 4): one row per
// browser or installed app, keyed by the HttpOnly kipple_device cookie value. The
// settings column holds overrides only. The cookie grants nothing; it selects a profile.

const (
	// MaxDevices is the row cap. Above it the least recently seen device is evicted, but only one
	// unseen for DeviceEvictAfterDays; when every device is more recent, a new one is refused
	// (ErrDeviceLimit) instead.
	MaxDevices = 50
	// DeviceEvictAfterDays is how long a device must be unseen before the cap may evict it.
	DeviceEvictAfterDays = 30
	// DeviceMaxAgeDays is how long an unseen device is kept (the cookie's Max-Age).
	DeviceMaxAgeDays = 400
	// MaxDeviceProfileBytes is the size limit of the stored overrides (also a CHECK in 0004).
	MaxDeviceProfileBytes = 8192
	// MaxListOverridesBytes is the budget of the client.list_overrides key (its compact JSON), half the
	// profile: one key that grows with the library is refused on its own (400 naming the key) instead of
	// pushing the whole profile past MaxDeviceProfileBytes. Migration 0016 holds to the same budget.
	MaxListOverridesBytes = 4096
	// DeviceTouchInterval is the minimum gap between last_seen_at updates, in seconds.
	DeviceTouchInterval = 24 * 60 * 60
)

// ErrDeviceProfileTooLarge is returned when a profile would exceed MaxDeviceProfileBytes.
var ErrDeviceProfileTooLarge = errors.New("store: device profile too large")

// ErrDeviceLimit is returned by RegisterDevice at the cap when no device is old enough to evict.
var ErrDeviceLimit = errors.New("store: device limit reached")

// ErrDeviceNotFound is returned for an unknown device id.
var ErrDeviceNotFound = errors.New("store: no such device")

var deviceIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{16,32}$`)

// ValidDeviceID reports whether s has the shape of a device id (a cookie value is
// checked with this before it reaches SQL; it is not a lookup).
func ValidDeviceID(s string) bool { return deviceIDRe.MatchString(s) }

// Device is one stored profile.
type Device struct {
	ID         string
	Name       string
	Profile    map[string]any
	UserAgent  string
	Client     string
	CreatedAt  int64
	LastSeenAt int64
}

const deviceCols = "id, name, settings, user_agent, client, created_at, last_seen_at"

func scanDevice(sc interface{ Scan(...any) error }) (Device, error) {
	var dv Device
	var raw string
	if err := sc.Scan(&dv.ID, &dv.Name, &raw, &dv.UserAgent, &dv.Client, &dv.CreatedAt, &dv.LastSeenAt); err != nil {
		return dv, err
	}
	dv.Profile = map[string]any{}
	if json.Unmarshal([]byte(raw), &dv.Profile) != nil || dv.Profile == nil {
		dv.Profile = map[string]any{}
	}
	return dv, nil
}

// GetDevice returns one device. ok is false for an unknown id.
func (d *DB) GetDevice(ctx context.Context, id string) (Device, bool, error) {
	dv, err := scanDevice(d.reader.QueryRowContext(ctx, "SELECT "+deviceCols+" FROM devices WHERE id = ?", id))
	if errors.Is(err, sql.ErrNoRows) {
		return Device{}, false, nil
	}
	return dv, err == nil, err
}

// ListDevices lists devices, most recently seen first.
func (d *DB) ListDevices(ctx context.Context) ([]Device, error) {
	rows, err := d.reader.QueryContext(ctx, "SELECT "+deviceCols+" FROM devices ORDER BY last_seen_at DESC, created_at DESC, id")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Device
	for rows.Next() {
		dv, err := scanDevice(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, dv)
	}
	return out, rows.Err()
}

// TouchDevice loads a registered device, bumping last_seen_at (and the user agent and
// client) when the stored value is a day old. found is false for an unknown id.
// touched is true when the row was bumped (the caller slides the cookie). The common case, a
// device seen within the day, is answered on the reader pool and never takes the writer. A bump that fails (a full disk)
// leaves the device as it was: the app must still load, and say what is wrong.
func (d *DB) TouchDevice(ctx context.Context, id, userAgent, client string, now int64) (dv Device, found, touched bool, err error) {
	dv, err = scanDevice(d.reader.QueryRowContext(ctx, "SELECT "+deviceCols+" FROM devices WHERE id = ?", id))
	if errors.Is(err, sql.ErrNoRows) {
		return Device{}, false, false, nil
	}
	if err != nil {
		return Device{}, false, false, err
	}
	if now-dv.LastSeenAt < DeviceTouchInterval {
		return dv, true, false, nil
	}
	client = deviceClient(client)
	ua, known := truncate(userAgent, 300), dv
	err = d.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		found, touched = false, false
		row, e := scanDevice(tx.QueryRowContext(ctx, "SELECT "+deviceCols+" FROM devices WHERE id = ?", id))
		if errors.Is(e, sql.ErrNoRows) {
			return nil // evicted between the read and the write
		} else if e != nil {
			return e
		}
		dv, found = row, true
		if now-dv.LastSeenAt < DeviceTouchInterval {
			return nil // another request bumped it first
		}
		if _, e = tx.ExecContext(ctx, "UPDATE devices SET last_seen_at = ?, user_agent = ?, client = ? WHERE id = ?",
			now, ua, client, id); e != nil {
			return e
		}
		dv.LastSeenAt, dv.UserAgent, dv.Client, touched = now, ua, client, true
		return nil
	})
	if err != nil {
		return known, true, false, nil
	}
	return dv, found, touched, nil
}

func deviceClient(c string) string {
	if c == "pwa" {
		return c
	}
	return "web"
}

// RegisterDevice creates a device with an empty profile. Above MaxDevices it evicts the least
// recently seen ones, but only those unseen for DeviceEvictAfterDays and never the new device or
// one in protect (the caller's own session devices); when that does not make room the insert is
// rolled back and ErrDeviceLimit is returned, so a burst of registrations can never push out
// profiles that are in use. The id must come from the server.
func (d *DB) RegisterDevice(ctx context.Context, id, userAgent, client string, now int64, protect ...string) (Device, error) {
	dv := Device{ID: id, Profile: map[string]any{}, UserAgent: truncate(userAgent, 300), Client: deviceClient(client), CreatedAt: now, LastSeenAt: now}
	err := d.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		if _, e := tx.ExecContext(ctx, `INSERT INTO devices (id, name, settings, user_agent, client, created_at, last_seen_at)
			VALUES (?, '', '{}', ?, ?, ?, ?)`, id, dv.UserAgent, dv.Client, now, now); e != nil {
			return e
		}
		var n int
		if e := tx.QueryRowContext(ctx, "SELECT count(*) FROM devices").Scan(&n); e != nil {
			return e
		}
		excess := n - MaxDevices
		if excess <= 0 {
			return nil
		}
		keep := append([]string{id}, protect...)
		marks := strings.TrimSuffix(strings.Repeat("?,", len(keep)), ",")
		args := []any{now - int64(DeviceEvictAfterDays)*86400}
		for _, k := range keep {
			args = append(args, k)
		}
		args = append(args, excess)
		res, e := tx.ExecContext(ctx, `DELETE FROM devices WHERE id IN (
			SELECT id FROM devices WHERE last_seen_at < ? AND id NOT IN (`+marks+`)
			ORDER BY last_seen_at, created_at, id LIMIT ?)`, args...)
		if e != nil {
			return e
		}
		if gone, _ := res.RowsAffected(); int(gone) < excess {
			return ErrDeviceLimit // rolls the insert back
		}
		return nil
	})
	if err != nil {
		return Device{}, err
	}
	return dv, nil
}

func marshalProfile(p map[string]any) (string, error) {
	b, err := json.Marshal(p)
	if err != nil {
		return "", err
	}
	if len(b) > MaxDeviceProfileBytes {
		return "", ErrDeviceProfileTooLarge
	}
	return string(b), nil
}

// PatchDeviceProfile merges set into the device's overrides (a nil value removes
// the key) in one transaction and returns the new profile. The caller validates
// keys and values.
func (d *DB) PatchDeviceProfile(ctx context.Context, id string, set map[string]any) (map[string]any, error) {
	var out map[string]any
	err := d.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		dv, e := scanDevice(tx.QueryRowContext(ctx, "SELECT "+deviceCols+" FROM devices WHERE id = ?", id))
		if errors.Is(e, sql.ErrNoRows) {
			return ErrDeviceNotFound
		} else if e != nil {
			return e
		}
		for k, v := range set {
			if v == nil {
				delete(dv.Profile, k)
			} else {
				dv.Profile[k] = v
			}
		}
		s, e := marshalProfile(dv.Profile)
		if e != nil {
			return e
		}
		if _, e = tx.ExecContext(ctx, "UPDATE devices SET settings = ? WHERE id = ?", s, id); e != nil {
			return e
		}
		out = dv.Profile
		return nil
	})
	return out, err
}

// pinInheritedThemeScheduleTx gives every device that has its own ui.theme
// "system" but inherits ui.theme_schedule from the account an explicit
// ui.theme_schedule=true, so turning the account's schedule off does not end a
// schedule that device is showing. The caller checks that the account flag is
// on, in the same transaction. A profile that would pass MaxDeviceProfileBytes
// with the key is left as it is.
func (d *DB) pinInheritedThemeScheduleTx(ctx context.Context, tx *sql.Tx) error {
	rows, err := tx.QueryContext(ctx, `SELECT id, settings FROM devices
		WHERE json_extract(settings, '$."ui.theme"') = 'system' AND json_type(settings, '$."ui.theme_schedule"') IS NULL`)
	if err != nil {
		return err
	}
	type row struct{ id, settings string }
	var pin []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.id, &r.settings); err != nil {
			_ = rows.Close()
			return err
		}
		pin = append(pin, r)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	for _, r := range pin {
		p := map[string]any{}
		if err := json.Unmarshal([]byte(r.settings), &p); err != nil {
			continue // unreadable: nothing to preserve
		}
		p["ui.theme_schedule"] = true
		s, err := marshalProfile(p)
		if errors.Is(err, ErrDeviceProfileTooLarge) {
			d.log.Warn("store: device profile too large to keep its theme schedule", "device", r.id)
			continue
		}
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "UPDATE devices SET settings = ? WHERE id = ?", s, r.id); err != nil {
			return err
		}
	}
	return nil
}

// ReplaceDeviceProfile replaces the device's overrides wholesale.
func (d *DB) ReplaceDeviceProfile(ctx context.Context, id string, profile map[string]any) error {
	s, err := marshalProfile(profile)
	if err != nil {
		return err
	}
	return d.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		res, e := tx.ExecContext(ctx, "UPDATE devices SET settings = ? WHERE id = ?", s, id)
		if e != nil {
			return e
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return ErrDeviceNotFound
		}
		return nil
	})
}

// SetDeviceName renames a device (at most 64 characters; the caller trims).
func (d *DB) SetDeviceName(ctx context.Context, id, name string) error {
	return d.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		res, e := tx.ExecContext(ctx, "UPDATE devices SET name = ? WHERE id = ?", name, id)
		if e != nil {
			return e
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return ErrDeviceNotFound
		}
		return nil
	})
}

// DeleteDevice removes a device; ok is false for an unknown id.
func (d *DB) DeleteDevice(ctx context.Context, id string) (bool, error) {
	var n int64
	err := d.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		res, e := tx.ExecContext(ctx, "DELETE FROM devices WHERE id = ?", id)
		if e != nil {
			return e
		}
		n, _ = res.RowsAffected()
		return nil
	})
	return n > 0, err
}

// PurgeDevices deletes up to limit devices unseen for DeviceMaxAgeDays.
func (d *DB) PurgeDevices(ctx context.Context, now int64, limit int) (int64, error) {
	return d.batch(ctx, func(ctx context.Context, tx *sql.Tx) (int64, error) {
		res, err := tx.ExecContext(ctx, `DELETE FROM devices WHERE id IN (
			SELECT id FROM devices WHERE last_seen_at < ?1 LIMIT ?2)`, now-int64(DeviceMaxAgeDays)*86400, limit)
		if err != nil {
			return 0, err
		}
		return res.RowsAffected()
	})
}
