package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"

	"github.com/WPTK/kipple/internal/auth"
	"github.com/WPTK/kipple/internal/store"
)

// noAccountYet is what the account commands say before the account exists.
const noAccountYet = "no account yet: create it in the browser (open Kipple)"

// checkAccount looks at the account at start. Kipple never creates or changes it from here: the account
// is made in the browser (the setup wizard) and kept in Settings. Without one the server starts in setup mode
// (startSetupMode); with one that cannot sign in, the log says what to do (warnPasswordless).
func checkAccount(ctx context.Context, db *store.DB, logger *slog.Logger) error {
	acc, exists, err := db.Account(ctx)
	if err != nil {
		return fmt.Errorf("read account: %w", err)
	}
	if exists {
		warnPasswordless(ctx, db, acc, logger)
	}
	return nil
}

// warnPasswordless logs an account without a web password that cannot sign in
// because Cloudflare Access validation is off (the setting is empty): nothing
// else can stand in for the password, so web sign-in is impossible until one
// is set with `kipple password`. Open mode has no password by design. Settings
// refuses to turn Access off under such an account, so this takes a restored
// backup or a hand-edited database.
func warnPasswordless(ctx context.Context, db *store.DB, acc store.Account, logger *slog.Logger) {
	if acc.PasswordHash != "" || acc.AuthMode == store.AuthOpen {
		return
	}
	sec, err := db.SecuritySettings(ctx)
	if err == nil && sec.Access.TeamDomain != "" {
		return
	}
	logger.Warn("the account has no web password and Cloudflare Access validation is off: web sign-in is impossible; set a password with `kipple password`")
}

// setAPIPassword generates a new Reader API password, stores its hash and
// returns the plain text (shown once). Every signed-in sync client is revoked.
func setAPIPassword(ctx context.Context, db *store.DB) (string, error) {
	if _, ok, err := db.Account(ctx); err != nil {
		return "", err
	} else if !ok {
		return "", errors.New(noAccountYet)
	}
	pw, err := auth.GeneratePassword(24)
	if err != nil {
		return "", err
	}
	hash, err := auth.HashPassword(pw)
	if err != nil {
		return "", err
	}
	if err := db.SetAPIPasswordHash(ctx, hash); err != nil {
		return "", err
	}
	return pw, nil
}

// runAPIPassword implements `kipple api-password`: it opens the store like
// import does (safe while serve runs; SQLite WAL serializes the write), sets a
// fresh random API password and prints it once. A running server notices the
// change within a few seconds and rejects the old token.
func runAPIPassword(args []string) error {
	args, dataDir, err := splitDataFlag(args)
	if err != nil {
		return fmt.Errorf("%w (usage: kipple api-password [--data DIR])", err)
	}
	if len(args) != 0 {
		return errors.New("usage: kipple api-password [--data DIR]")
	}
	logger := slog.New(slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelWarn}))
	if err := ensureDataDir(dataDir); err != nil {
		return fmt.Errorf("data dir: %w", err)
	}
	ctx := context.Background()
	db, err := store.Open(ctx, store.Options{Path: filepath.Join(dataDir, "kipple.db"), Logger: logger, NoMigrate: true, NoCheckpoint: true})
	if err != nil {
		return fmt.Errorf("store: %w", err)
	}
	defer func() {
		if err := db.Close(); err != nil {
			logger.Warn("closing store", "err", err)
		}
	}()
	pw, err := setAPIPassword(ctx, db)
	if err != nil {
		return err
	}
	fmt.Println(pw)
	fmt.Fprintln(os.Stderr, "Reader API password set (shown once above). Existing sync clients are signed out; enter it in your sync apps.")
	return nil
}
