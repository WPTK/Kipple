package main

import (
	"bytes"
	"context"
	"log/slog"
	"net/netip"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/store"
)

// Kipple creates no account of its own at start: without one the server waits for the wizard, and an account
// whose password was removed later (Settings, through Access) is warned about only while Access is off.
func TestCheckAccountNeverCreatesOne(t *testing.T) {
	noPrefetch(t)
	ctx := context.Background()
	db := openDB(t)
	require.NoError(t, checkAccount(ctx, db, quiet))
	_, ok, err := db.Account(ctx)
	require.NoError(t, err)
	require.False(t, ok)

	makeAccount(t, db)
	require.NoError(t, db.SetPasswordHash(ctx, "", store.AuthStandard, "", ""))

	// A start with Access off warns that web sign-in is impossible.
	var buf bytes.Buffer
	loud := slog.New(slog.NewTextHandler(&buf, nil))
	require.NoError(t, checkAccount(ctx, db, loud))
	require.Contains(t, buf.String(), "no web password")

	// With the Access setting on, it does not.
	buf.Reset()
	require.NoError(t, db.SetSettings(ctx, map[string]any{store.SettingCloudflareAccess: store.AccessConfig{TeamDomain: "myteam.cloudflareaccess.com", AUD: "aud"}}))
	_, err = openReach(ctx, db, quiet)
	require.NoError(t, err)
	require.NoError(t, checkAccount(ctx, db, loud))
	require.NotContains(t, buf.String(), "no web password")
}

// The reachability settings are the only source: openReach puts what is stored in force and logs it.
func TestOpenReachPutsTheStoredSettingsInForce(t *testing.T) {
	noPrefetch(t)
	ctx := context.Background()
	db := openDB(t)
	require.NoError(t, db.SetSettings(ctx, map[string]any{
		store.SettingPublicURL:        "https://rss.example.com",
		store.SettingAllowedHosts:     []string{"nas.local"},
		store.SettingTrustedProxies:   []string{"192.0.2.10", "198.51.100.0/24"},
		store.SettingCloudflareAccess: store.AccessConfig{TeamDomain: "myteam.cloudflareaccess.com", AUD: "aud"},
	}))
	var buf bytes.Buffer
	loud := slog.New(slog.NewTextHandler(&buf, nil))
	live, err := openReach(ctx, db, loud)
	require.NoError(t, err)
	st := live.Get()
	require.Equal(t, "https://rss.example.com", st.PublicURL)
	require.Equal(t, []string{"nas.local"}, st.HostNames)
	require.Equal(t, "rss.example.com", st.PublicHost)
	require.Equal(t, []netip.Prefix{netip.MustParsePrefix("192.0.2.10/32"), netip.MustParsePrefix("198.51.100.0/24")}, st.Trusted)
	require.NotNil(t, st.Access)
	require.Contains(t, buf.String(), "address and access settings in force")

	// An empty database: nothing in force, nothing invented.
	live, err = openReach(ctx, openDB(t), quiet)
	require.NoError(t, err)
	require.Empty(t, live.PublicURL())
	require.Nil(t, live.Access())
}

// noPrefetch keeps an Access verifier built in a test off the network.
func noPrefetch(t *testing.T) {
	prefetchAccessKeys = false
	t.Cleanup(func() { prefetchAccessKeys = true })
}
