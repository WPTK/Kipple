package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/setup"
	"github.com/WPTK/kipple/internal/store"
)

// lockedOut makes a data folder whose address and access settings keep the owner out: a public address, a host
// name, a proxy range and Access, on an account with a password.
func lockedOut(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	db := openDir(t, dir)
	makeAccount(t, db)
	require.NoError(t, db.SetSettings(context.Background(), map[string]any{
		store.SettingPublicURL:        "https://rss.example.com",
		store.SettingAllowedHosts:     []string{"nas.local", "*.example.com"},
		store.SettingTrustedProxies:   []string{"192.0.2.10", "198.51.100.0/24"},
		store.SettingCloudflareAccess: store.AccessConfig{TeamDomain: "myteam.cloudflareaccess.com", AUD: "aud-tag"},
	}))
	require.NoError(t, db.Close())
	return dir
}

func addr(t *testing.T, args ...string) (string, error) {
	t.Helper()
	var out, errOut bytes.Buffer
	err := runAddress(args, &out, &errOut)
	return out.String(), err
}

func TestAddressPrintsWhatIsSet(t *testing.T) {
	dir := lockedOut(t)
	out, err := addr(t, "--data", dir)
	require.NoError(t, err)
	require.Contains(t, out, "https://rss.example.com")
	require.Contains(t, out, "nas.local, *.example.com")
	require.Contains(t, out, "192.0.2.10, 198.51.100.0/24")
	require.Contains(t, out, "on, team myteam.cloudflareaccess.com")
	require.NotContains(t, out, "aud-tag", "the audience tag is not printed")

	empty := t.TempDir()
	db := openDir(t, empty)
	require.NoError(t, db.Close())
	out, err = addr(t, "--data", empty)
	require.NoError(t, err)
	require.Contains(t, out, "Public address:             none")
	require.Contains(t, out, "Cloudflare Access:          off")
}

func TestAddressPrintsNoControlCharacters(t *testing.T) {
	const esc = "nas.local\x1b[1m"
	dir := t.TempDir()
	db := openDir(t, dir)
	require.NoError(t, db.SetSettings(context.Background(), map[string]any{
		store.SettingPublicURL:        esc,
		store.SettingAllowedHosts:     []string{esc},
		store.SettingTrustedProxies:   []string{esc},
		store.SettingCloudflareAccess: store.AccessConfig{TeamDomain: esc, AUD: "aud-tag"},
	}))
	require.NoError(t, db.Close())
	out, err := addr(t, "--data", dir)
	require.NoError(t, err)
	require.Equal(t, 4, strings.Count(out, "nas.local"))
	require.NotContains(t, out, "\x1b")
}

func TestAddressClearNeedsYes(t *testing.T) {
	dir := lockedOut(t)
	out, err := addr(t, "clear", "all", "--data", dir)
	require.ErrorContains(t, err, "nothing was changed")
	require.ErrorContains(t, err, "kipple address clear all --yes")
	require.Contains(t, out, "would clear the public address")
	got, err := addr(t, "--data", dir)
	require.NoError(t, err)
	require.Contains(t, got, "https://rss.example.com", "nothing changed")
}

func TestAddressClearOneAndAll(t *testing.T) {
	ctx := context.Background()
	dir := lockedOut(t)
	out, err := addr(t, "clear", "proxies", "--yes", "--data", dir)
	require.NoError(t, err)
	require.Contains(t, out, "cleared the proxy addresses")
	require.Contains(t, out, "restart Kipple")
	require.Contains(t, out, "docker restart kipple")
	db := openDir(t, dir)
	sec, err := db.SecuritySettings(ctx)
	require.NoError(t, err)
	require.Empty(t, sec.TrustedProxies)
	require.Equal(t, "https://rss.example.com", sec.PublicURL, "only the named entry")
	require.Equal(t, "myteam.cloudflareaccess.com", sec.Access.TeamDomain)
	stored, err := db.StoredSettings(ctx, []string{store.SettingTrustedProxies})
	require.NoError(t, err)
	require.True(t, stored[store.SettingTrustedProxies], "the default is stored, as a reset in Settings does")
	require.NoError(t, db.Close())

	_, err = addr(t, "clear", "all", "--yes", "--data", dir)
	require.NoError(t, err)
	db = openDir(t, dir)
	defer db.Close()
	sec, err = db.SecuritySettings(ctx)
	require.NoError(t, err)
	require.Equal(t, store.Security{AllowedHosts: []string{}}, normalizeSecurity(sec), "everything is back to the default")
}

// An entry with nothing in it is not called cleared. A restart may still be due: one cleared earlier is in force until then.
func TestAddressClearSaysWhatWasEmpty(t *testing.T) {
	dir := lockedOut(t)
	_, err := addr(t, "clear", "access", "--yes", "--data", dir)
	require.NoError(t, err)
	out, err := addr(t, "clear", "all", "--data", dir)
	require.Error(t, err)
	require.Equal(t, "would clear the public address\nwould clear the other names for this server\nwould clear the proxy addresses\nalready empty: Cloudflare Access\n", out)
	out, err = addr(t, "clear", "all", "--yes", "--data", dir)
	require.NoError(t, err)
	require.Equal(t, "cleared the public address\ncleared the other names for this server\ncleared the proxy addresses\nalready empty: Cloudflare Access\n"+
		"Kipple reads these only when it starts: restart Kipple now (with Docker: docker restart kipple).\n", out)
	out, err = addr(t, "clear", "all", "--yes", "--data", dir)
	require.NoError(t, err)
	require.Equal(t, "already empty: the public address\nalready empty: the other names for this server\nalready empty: the proxy addresses\nalready empty: Cloudflare Access\n"+
		"Kipple reads these only when it starts: if you cleared one earlier and have not restarted Kipple since, do it now (with Docker: docker restart kipple).\n", out)
}

// normalizeSecurity turns nil lists into empty ones, so an empty list stored and a missing one compare equal.
func normalizeSecurity(s store.Security) store.Security {
	if s.AllowedHosts == nil {
		s.AllowedHosts = []string{}
	}
	if len(s.TrustedProxies) == 0 {
		s.TrustedProxies = nil
	}
	return s
}

func TestAddressRefusesToClearAccessUnderAnAccessOnlyAccount(t *testing.T) {
	ctx := context.Background()
	dir := lockedOut(t)
	db := openDir(t, dir)
	require.NoError(t, db.SetPasswordHash(ctx, "", store.AuthStandard, "", ""))
	acct, _, err := db.Account(ctx)
	require.NoError(t, err)
	require.Equal(t, "access", setup.DisplayMode(acct))
	require.NoError(t, db.Close())

	for _, target := range []string{"access", "all"} {
		_, err = addr(t, "clear", target, "--yes", "--data", dir)
		require.ErrorContains(t, err, "kipple password", target)
	}
	db = openDir(t, dir)
	sec, err := db.SecuritySettings(ctx)
	require.NoError(t, err)
	require.Equal(t, "myteam.cloudflareaccess.com", sec.Access.TeamDomain, "nothing was cleared, not even the other entries")
	require.Equal(t, "https://rss.example.com", sec.PublicURL)
	require.NoError(t, db.Close())

	// The rest can still be cleared, and Access once a password exists.
	_, err = addr(t, "clear", "public-url", "--yes", "--data", dir)
	require.NoError(t, err)
	db = openDir(t, dir)
	require.NoError(t, resetPassword(ctx, db, "a-new-password-1"))
	require.NoError(t, db.Close())
	_, err = addr(t, "clear", "access", "--yes", "--data", dir)
	require.NoError(t, err)
}

func TestAddressNeverCreatesTheDatabaseAndTakesNoOddWords(t *testing.T) {
	dir := t.TempDir()
	_, err := addr(t, "--data", dir)
	require.ErrorContains(t, err, "start `kipple serve`")
	_, statErr := os.Stat(filepath.Join(dir, "kipple.db"))
	require.True(t, os.IsNotExist(statErr))

	for _, bad := range [][]string{{"clear"}, {"clear", "everything"}, {"clear", "all", "extra"}, {"show"}, {"--yes"}, {"--bogus"}, {"--data"}} {
		_, err := addr(t, bad...)
		require.ErrorContains(t, err, "usage", bad)
	}
}
