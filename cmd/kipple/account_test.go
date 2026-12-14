package main

import (
	"context"
	"io"
	"log/slog"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/auth"
	"github.com/WPTK/kipple/internal/setup"
	"github.com/WPTK/kipple/internal/store"
)

func openDB(t *testing.T) *store.DB {
	t.Helper()
	db, err := store.Open(context.Background(), store.Options{Path: filepath.Join(t.TempDir(), "kipple.db"), Logger: slog.New(slog.NewTextHandler(io.Discard, nil))})
	require.NoError(t, err)
	t.Cleanup(func() { _ = db.Close() })
	return db
}

var quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

// makeAccount creates the account the way the setup wizard does, with a web password and an API password.
func makeAccount(t *testing.T, db *store.DB) {
	t.Helper()
	_, _, err := setup.CreateAccount(context.Background(), db, setup.NewAccount{
		Username: "owner", Password: "web-password", APIPassword: "old-api-passphrase",
		AuthMode: store.AuthStandard, CreatedVia: store.CreatedViaWizard,
	})
	require.NoError(t, err)
}

func TestSetAPIPassword(t *testing.T) {
	ctx := context.Background()
	db := openDB(t)
	_, err := setAPIPassword(ctx, db)
	require.Error(t, err, "needs an account first")

	makeAccount(t, db)
	before, _, _ := db.Account(ctx)
	pw, err := setAPIPassword(ctx, db)
	require.NoError(t, err)
	require.Len(t, pw, 24)
	after, _, _ := db.Account(ctx)
	require.NotEqual(t, before.APIPasswordHash, after.APIPasswordHash)
	require.True(t, auth.CheckPassword(pw, after.APIPasswordHash))
	require.False(t, auth.CheckPassword("old-api-passphrase", after.APIPasswordHash))
	require.Equal(t, before.PasswordHash, after.PasswordHash, "the web password is untouched")
	require.Equal(t, before.Secret, after.Secret)
}
