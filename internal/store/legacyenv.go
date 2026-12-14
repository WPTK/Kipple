package store

import (
	"context"
	"encoding/json"
)

// The one-time copy of the environment variables of Kipple 1.x (cmd/kipple/legacyenv.go) leaves two rows:
// SettingLegacyEnvDone ("1" once the copy ran) and SettingLegacyEnvNames (a JSON list of the variable names that
// are set at the latest start, which About shows so the owner knows what to remove). Both go in 3.0.0 with the copy.
const (
	SettingLegacyEnvDone  = "sys.legacy_env_done"
	SettingLegacyEnvNames = "sys.legacy_env_names"
)

// LegacyEnvDone reports whether the one-time copy of the old variables has run on this database.
func (d *DB) LegacyEnvDone(ctx context.Context) bool {
	_, ok := settingRaw(ctx, d.reader, SettingLegacyEnvDone)
	return ok
}

// LegacyEnvNames is the list of old variable names the copy found, empty when it found none or never ran.
func (d *DB) LegacyEnvNames(ctx context.Context) []string {
	raw, ok := settingRaw(ctx, d.reader, SettingLegacyEnvNames)
	names := []string{}
	if !ok || json.Unmarshal(raw, &names) != nil || names == nil {
		return []string{}
	}
	return names
}
