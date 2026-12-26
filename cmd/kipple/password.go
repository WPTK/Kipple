package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/term"

	"github.com/WPTK/kipple/internal/auth"
	"github.com/WPTK/kipple/internal/setup"
	"github.com/WPTK/kipple/internal/store"
)

// resetPassword sets the web password, signs out every web session and revokes
// every Reader API token (by rotating the account secret; the Reader API
// password itself is kept, unless a restored backup brought it). An open-mode
// account returns to the standard mode (a password is set), and its Reader API
// password and its address and access settings end, whenever they were made. A
// running server notices within a few seconds.
func resetPassword(ctx context.Context, db *store.DB, pw string) error {
	// The same rules as the wizard: the length limits, and never the example
	// placeholder.
	if err := setup.CheckPassword("the password", pw, auth.MinPasswordLen); err != nil {
		return err
	}
	if _, ok, err := db.Account(ctx); err != nil {
		return err
	} else if !ok {
		return errors.New(noAccountYet)
	}
	hash, err := auth.HashPassword(pw)
	if err != nil {
		return err
	}
	secret, err := setup.NewSecret()
	if err != nil {
		return err
	}
	return db.ResetPassword(ctx, hash, secret)
}

// readPasswordStdin reads one line (the trailing newline is not part of the
// password; nothing else is trimmed).
func readPasswordStdin(in io.Reader) (string, error) {
	line, err := bufio.NewReader(in).ReadString('\n')
	if err != nil && !(errors.Is(err, io.EOF) && line != "") {
		return "", errors.New("--stdin: no password on standard input")
	}
	return strings.TrimRight(line, "\r\n"), nil
}

// promptPassword asks twice on the terminal without echo.
var promptPassword = func() (string, error) {
	fd := int(os.Stdin.Fd())
	if !term.IsTerminal(fd) {
		return "", errors.New("standard input is not a terminal: use `kipple password --stdin` (with Docker: `docker exec -i kipple /kipple password --stdin`) or `docker exec -it`")
	}
	fmt.Fprint(os.Stderr, "New web password: ")
	a, err := term.ReadPassword(fd)
	fmt.Fprintln(os.Stderr)
	if err != nil {
		return "", err
	}
	fmt.Fprint(os.Stderr, "Repeat it: ")
	b, err := term.ReadPassword(fd)
	fmt.Fprintln(os.Stderr)
	if err != nil {
		return "", err
	}
	if string(a) != string(b) {
		return "", errors.New("the two entries differ; nothing changed")
	}
	return string(a), nil
}

// runPassword implements `kipple password [--stdin]`: the recovery path for a
// forgotten web password. Like api-password it is safe while serve runs.
func runPassword(args []string) error {
	args, dataDir, err := splitDataFlag(args)
	if err != nil {
		return fmt.Errorf("%w (usage: kipple password [--stdin] [--data DIR])", err)
	}
	fromStdin := false
	for _, a := range args {
		if a != "--stdin" {
			return errors.New("usage: kipple password [--stdin] [--data DIR]")
		}
		fromStdin = true
	}
	var pw string
	if fromStdin {
		pw, err = readPasswordStdin(os.Stdin)
	} else {
		pw, err = promptPassword()
	}
	if err != nil {
		return err
	}
	logger := slog.New(slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelWarn}))
	ctx := context.Background()
	db, err := store.Open(ctx, store.Options{Path: filepath.Join(dataDir, "kipple.db"), Logger: logger, NoMigrate: true, NoCheckpoint: true})
	if err != nil {
		return err
	}
	defer func() {
		if err := db.Close(); err != nil {
			logger.Warn("closing store", "err", err)
		}
	}()
	before, _, err := db.Account(ctx)
	if err != nil {
		return err
	}
	if err := resetPassword(ctx, db, pw); err != nil {
		return err
	}
	after, _, err := db.Account(ctx)
	if err != nil {
		return err
	}
	if before.AuthMode == store.AuthStandard && before.APIPasswordHash != "" && after.APIPasswordHash == "" {
		fmt.Fprintln(os.Stderr, "Web password changed. Every web session was signed out, and the Reader API password that came with the restored backup has")
		fmt.Fprintln(os.Stderr, "ended: sign in again in the browser, and make a new Reader API password for your sync apps.")
		return nil
	}
	if before.AuthMode == store.AuthOpen {
		fmt.Fprintln(os.Stderr, "Web password set. Every web session was signed out: sign in again in the browser. Until now anyone who could reach Kipple")
		fmt.Fprintln(os.Stderr, "could change it, so the Reader API password has ended and Settings, Advanced, Address and access is back to its")
		fmt.Fprintln(os.Stderr, "defaults: make a new Reader API password for your sync apps, and set those again. Look through your feeds too: one")
		fmt.Fprintln(os.Stderr, "added with \"Allow addresses on my own network\" keeps that option.")
		return nil
	}
	fmt.Fprintln(os.Stderr, "Web password changed. Every web session was signed out and every Reader API token revoked:")
	fmt.Fprintln(os.Stderr, "sign in again in the browser, and re-enter the Reader API password in your sync apps.")
	return nil
}
