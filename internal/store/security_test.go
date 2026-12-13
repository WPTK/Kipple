package store

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"
)

// SeedSettings gives a key its value only while the key has no row, and names the keys whose row holds another value.
func TestSeedSettingsOnlyFillsKeysWithNoRow(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	ctx := context.Background()
	ignored, err := e.db.SeedSettings(ctx, map[string]any{SettingFetchWorkers: 12, SettingLogLevel: "debug", SettingLogReaderForms: nil})
	require.NoError(t, err)
	require.Empty(t, ignored)
	require.Equal(t, 12, e.db.IntSetting(ctx, SettingFetchWorkers, DefaultFetchWorkers))
	require.Equal(t, "debug", e.db.StringSetting(ctx, SettingLogLevel, DefaultLogLevel))
	_, ok := settingRaw(ctx, e.db.Reader(), SettingLogReaderForms)
	require.False(t, ok, "a nil value seeds nothing")

	ignored, err = e.db.SeedSettings(ctx, map[string]any{SettingFetchWorkers: 20, SettingLogLevel: "debug"})
	require.NoError(t, err)
	require.Equal(t, []string{SettingFetchWorkers}, ignored, "a stored row keeps its value; the same value is not reported")
	require.Equal(t, 12, e.db.IntSetting(ctx, SettingFetchWorkers, DefaultFetchWorkers))
}

func TestLogLevelAndFetchLimitsAreRead(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	ctx := context.Background()
	require.Equal(t, "INFO", e.db.LogLevel(ctx).String())
	w, p := e.db.FetchLimits(ctx)
	require.Equal(t, [2]int{DefaultFetchWorkers, DefaultFetchPerHost}, [2]int{w, p})

	require.NoError(t, e.db.SetSettings(ctx, map[string]any{SettingLogLevel: "warn", SettingFetchWorkers: 500, SettingFetchPerHost: 0}))
	require.Equal(t, "WARN", e.db.LogLevel(ctx).String())
	w, p = e.db.FetchLimits(ctx)
	require.Equal(t, [2]int{MaxFetchWorkers, MinFetchPerHost}, [2]int{w, p}, "a row outside its range is held to the range")

	require.NoError(t, e.db.SetSettings(ctx, map[string]any{SettingLogLevel: "loud"}))
	require.Equal(t, "INFO", e.db.LogLevel(ctx).String(), "an unknown level is info")
	require.Equal(t, "DEBUG", SlogLevel("debug").String())
	require.Equal(t, "ERROR", SlogLevel("error").String())
}
