package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"path/filepath"
	"strings"

	"github.com/WPTK/kipple/internal/setup"
	"github.com/WPTK/kipple/internal/store"
)

const addressUsage = "usage: kipple address [--data DIR]\n" +
	"       kipple address clear <public-url|allowed-hosts|proxies|access|all> [--yes] [--data DIR]"

// addressTargets are the names `kipple address clear` takes, with the setting each one empties and what it is called
// in the output.
var addressTargets = []struct{ name, key, label string }{
	{"public-url", store.SettingPublicURL, "public address"},
	{"allowed-hosts", store.SettingAllowedHosts, "other names for this server"},
	{"proxies", store.SettingTrustedProxies, "proxy addresses"},
	{"access", store.SettingCloudflareAccess, "Cloudflare Access"},
}

// runAddress implements `kipple address`: the recovery path for a wrong address or access setting that keeps
// the owner out (the Host gate refuses the name they use, a proxy address hides their own, Access turned on with the
// wrong team). With no argument it prints what is set; `clear` empties entries, like Settings does. Like password
// it is safe while serve runs, but serve reads these settings only when it starts, so the last line says to restart.
func runAddress(args []string, out, errOut io.Writer) error {
	args, dataDir, err := splitDataFlag(args)
	if err != nil {
		return fmt.Errorf("%w\n%s", err, addressUsage)
	}
	target, yes, err := parseAddressArgs(args)
	if err != nil {
		return err
	}
	logger := slog.New(slog.NewJSONHandler(errOut, &slog.HandlerOptions{Level: slog.LevelWarn}))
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
	if target == "" {
		return printAddress(ctx, db, out)
	}
	return clearAddress(ctx, db, target, yes, out)
}

// parseAddressArgs reads `[clear <target>] [--yes]`: target is "" for the listing.
func parseAddressArgs(args []string) (target string, yes bool, err error) {
	var words []string
	for _, a := range args {
		if a == "--yes" || a == "-yes" {
			yes = true
			continue
		}
		if strings.HasPrefix(a, "-") {
			return "", false, fmt.Errorf("unknown option %q\n%s", a, addressUsage)
		}
		words = append(words, a)
	}
	switch {
	case len(words) == 0 && !yes:
		return "", false, nil
	case len(words) == 2 && words[0] == "clear":
		if words[1] != "all" && !validAddressTarget(words[1]) {
			return "", false, fmt.Errorf("cannot clear %q\n%s", words[1], addressUsage)
		}
		return words[1], yes, nil
	}
	return "", false, errors.New(addressUsage)
}

func validAddressTarget(name string) bool {
	for _, t := range addressTargets {
		if t.name == name {
			return true
		}
	}
	return false
}

// printAddress says what is set, in the words Settings uses.
func printAddress(ctx context.Context, db *store.DB, out io.Writer) error {
	sec, err := db.SecuritySettings(ctx)
	if err != nil {
		return err
	}
	list := func(l []string) string {
		if len(l) == 0 {
			return "none"
		}
		return strings.Join(l, ", ")
	}
	url := sec.PublicURL
	if url == "" {
		url = "none"
	}
	access := "off"
	if sec.Access.TeamDomain != "" {
		access = "on, team " + sec.Access.TeamDomain
	}
	fmt.Fprintf(out, "Public address:             %s\n", url)
	fmt.Fprintf(out, "Other names for this server: %s\n", list(sec.AllowedHosts))
	fmt.Fprintf(out, "Proxy addresses:            %s\n", list(sec.TrustedProxies))
	fmt.Fprintf(out, "Cloudflare Access:          %s\n", access)
	fmt.Fprintln(out, "\nTo empty one: kipple address clear <public-url|allowed-hosts|proxies|access|all> --yes")
	return nil
}

// clearAddress empties the entries target names (all four for "all"). Nothing changes without --yes. Cloudflare
// Access is never cleared for an account that signs in through it (it has no web password): that would lock the
// owner out for good, so a password comes first.
func clearAddress(ctx context.Context, db *store.DB, target string, yes bool, out io.Writer) error {
	clearing := addressTargets[:0:0]
	for _, t := range addressTargets {
		if target == "all" || t.name == target {
			clearing = append(clearing, t)
		}
	}
	for _, t := range clearing {
		if t.name != "access" {
			continue
		}
		acct, exists, err := db.Account(ctx)
		if err != nil {
			return err
		}
		if exists && setup.DisplayMode(acct) == "access" {
			return errors.New("not cleared: this account has no web password and signs in through Cloudflare Access, so turning Access off would lock you out. " +
				"Set a password first with `kipple password`, then run this again")
		}
	}
	if !yes {
		for _, t := range clearing {
			fmt.Fprintf(out, "would clear the %s\n", t.label)
		}
		return errAddressNotConfirmed(target)
	}
	set := make(map[string]any, len(clearing))
	for _, t := range clearing {
		set[t.key] = store.DefaultSettings[t.key] // the default is stored, as Settings does when you reset one
	}
	if err := db.SetSettings(ctx, set); err != nil {
		return err
	}
	for _, t := range clearing {
		fmt.Fprintf(out, "cleared the %s\n", t.label)
	}
	fmt.Fprintln(out, "Kipple reads these only when it starts: restart Kipple now (with Docker: docker restart kipple).")
	return nil
}

// errAddressNotConfirmed is the answer to a clear without --yes.
func errAddressNotConfirmed(target string) error {
	return fmt.Errorf("nothing was changed: run the same command again with --yes to clear (kipple address clear %s --yes)", target)
}
