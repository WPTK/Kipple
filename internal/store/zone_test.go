package store

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"
)

// store.Zone is the tz setting, else UTC; a stored name that does not resolve
// (or "Local", which would silently mean the process zone) is UTC.
func TestZoneIsTheSetting(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	ctx := context.Background()
	for _, tc := range []struct {
		name, setting, want, wantName string
	}{
		{"default", "", "UTC", "UTC"},
		{"explicit UTC", "UTC", "UTC", "UTC"},
		{"setting", "Asia/Tokyo", "Asia/Tokyo", "Asia/Tokyo"},
		{"unknown setting", "Mars/Base", "UTC", "Mars/Base"},
		{"Local setting", "Local", "UTC", "Local"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			set := map[string]any{"tz": nil}
			if tc.setting != "" {
				set["tz"] = tc.setting
			}
			require.NoError(t, e.db.SetSettings(ctx, set))
			require.Equal(t, tc.want, Zone(ctx, e.db.Reader()).String())
			require.Equal(t, tc.wantName, ZoneName(ctx, e.db.Reader()))
			_, stored, err := StoredZoneName(ctx, e.db.Reader())
			require.NoError(t, err)
			require.Equal(t, tc.setting != "", stored, "only a chosen zone, UTC included, has a row")
		})
	}
	_, err := LoadZone("")
	require.Error(t, err)
	_, err = LoadZone("Local")
	require.Error(t, err)
}
