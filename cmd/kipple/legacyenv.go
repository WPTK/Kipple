package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"os"
	"path"
	"slices"
	"strconv"
	"strings"

	"github.com/WPTK/kipple/internal/api"
	"github.com/WPTK/kipple/internal/store"
)

// This is the one file of the server that reads the environment, and it reads only the variables of Kipple 1.x
// (a test, noenv_test.go, fails if any other file does). Kipple 2.0 is configured in the app, so the file does two
// things on behalf of an install that was set up with them:
//
//   - it refuses to start when KIPPLE_DATA or KIPPLE_ADDR names a path or port other than the image's: such an
//     install would otherwise open an empty /data in setup mode, where anyone who can reach it can claim it. A
//     --data or --listen given on the command line is the owner's explicit choice, so the old variable for it is
//     not looked at;
//   - on the first start with an account, it copies the tuning and logging variables into the settings that replaced
//     them (a value Settings already holds is kept), and at every start records the names of the old variables that
//     are set, so About can say which ones to remove.
//
// The file goes in 3.0.0, with the two rows it writes (store.SettingLegacyEnvDone, store.SettingLegacyEnvNames).

// lookupEnv is the one read of the environment (a seam: the tests give it a fixed map, and never see the real one).
var lookupEnv = os.LookupEnv

// legacyEnvNames are the variables Kipple 1.x read, in the order About lists them.
var legacyEnvNames = []string{
	"KIPPLE_ADDR", "KIPPLE_DATA",
	"KIPPLE_USERNAME", "KIPPLE_PASSWORD", "KIPPLE_API_PASSWORD",
	"KIPPLE_PUBLIC_URL", "KIPPLE_ALLOWED_HOSTS", "KIPPLE_TRUSTED_PROXY_IPS", "KIPPLE_ACCESS_TEAM_DOMAIN", "KIPPLE_ACCESS_AUD",
	"KIPPLE_LOG_LEVEL", "KIPPLE_LOG_GREADER_FORMS", "KIPPLE_FETCH_WORKERS", "KIPPLE_FETCH_PER_HOST", "KIPPLE_SCHED_TICK",
}

// legacyEnv holds the old variables that are set to something (Kipple 1.x read an empty one as unset).
type legacyEnv struct {
	values map[string]string
}

// readLegacyEnv reads the old variables once.
func readLegacyEnv() legacyEnv {
	l := legacyEnv{values: map[string]string{}}
	for _, name := range legacyEnvNames {
		if v, ok := lookupEnv(name); ok && strings.TrimSpace(v) != "" {
			l.values[name] = strings.TrimSpace(v)
		}
	}
	return l
}

// names are the old variables that are set, in legacyEnvNames order.
func (l legacyEnv) names() []string {
	out := []string{}
	for _, name := range legacyEnvNames {
		if _, ok := l.values[name]; ok {
			out = append(out, name)
		}
	}
	return out
}

// refusal is why a start must not go on, in words that say what to change; nil when nothing in the old variables
// would move the data or the port away from where the image keeps them. A --listen or --data given on the command
// line is the owner's explicit choice, so the old variable for it is not looked at (as in refuseMovedData).
func (l legacyEnv) refusal(listenGiven, dataGiven bool) error {
	var problems []string
	if !dataGiven {
		if p := l.dataProblem("Starting now would open an empty library that anyone who can reach this address could claim.", dataFix+" Running the binary yourself? Start it with --data DIR instead. Then start again."); p != "" {
			problems = append(problems, p)
		}
	}
	if v, ok := l.values["KIPPLE_ADDR"]; ok && !listenGiven && !listensOnEveryAddressOfThePort(v) {
		problems = append(problems, fmt.Sprintf("KIPPLE_ADDR is set to %q, but Kipple 2 listens on %s inside its container unless told otherwise, and reads no such variable. "+
			"Publish the port you want instead (ports: - \"127.0.0.1:8080:1919\" for 8080 on this machine only), remove KIPPLE_ADDR, and start again. "+
			"Running the binary yourself? Start it with --listen ADDR instead.",
			v, defaultListen))
	}
	if len(problems) == 0 {
		return nil
	}
	return errors.New(strings.Join(problems, " "))
}

// dataProblem is the refusal text for a KIPPLE_DATA that names a folder other than the image's, ending with what the
// caller adds as its own consequence; empty when there is none.
func (l legacyEnv) dataProblem(consequence, fix string) string {
	v, ok := l.values["KIPPLE_DATA"]
	if !ok || path.Clean(strings.ReplaceAll(v, `\`, "/")) == defaultDataDir {
		return ""
	}
	return fmt.Sprintf("KIPPLE_DATA is set to %q, but Kipple 2 keeps its data in %s and reads no such variable. %s %s",
		v, defaultDataDir, consequence, fix)
}

// dataFix is the way out of a moved data folder. A folder inside /data needs its contents moved up: mounting the
// volume at /data alone would leave the library in a subfolder and an empty one beside it.
var dataFix = fmt.Sprintf("Mount the volume that holds your library at %s (volumes: - yourvolume:%s) and remove KIPPLE_DATA. "+
	"If the old folder is inside %s (for example %s/kipple), move its contents up into %s first, so the library is not left in a subfolder.",
	defaultDataDir, defaultDataDir, defaultDataDir, defaultDataDir, defaultDataDir)

// refuseMovedData is the same refusal for the commands that take --data: without the flag they would act on the
// image's /data while the old variable points at the real library (a restore would report success into the wrong
// folder). A --data given on the command line is the owner's explicit choice and is never refused.
func refuseMovedData(dataFlagGiven bool) error {
	if dataFlagGiven {
		return nil
	}
	if p := readLegacyEnv().dataProblem("This command would use the empty folder "+defaultDataDir+" instead.", dataFix+" Or name the real folder with --data DIR."); p != "" {
		return errors.New(p)
	}
	return nil
}

// warnAccountVariables says, in setup mode, that the old account variables are set and were not used. Kipple 1.x
// made the account from them on a first start; 2.0 reads none, so the library is open for whoever reaches the
// address first to claim, and the owner should know that before the page is opened.
func (l legacyEnv) warnAccountVariables(logger *slog.Logger) {
	var set []string
	for _, name := range []string{"KIPPLE_USERNAME", "KIPPLE_PASSWORD", "KIPPLE_API_PASSWORD"} {
		if _, ok := l.values[name]; ok {
			set = append(set, name)
		}
	}
	if len(set) == 0 {
		return
	}
	logger.Warn("old account variables are set, but Kipple 2 reads none of them and no account exists yet: this library is open to whoever "+
		"reaches it first. Create the account in a browser now, or restore a backup, and remove the variables from your compose file or environment",
		"variables", set)
}

// listensOnEveryAddressOfThePort reports whether a KIPPLE_ADDR value is what the image does: the default port on every
// address (no host, 0.0.0.0 or ::). A named host such as 127.0.0.1 or a LAN address limited Kipple 1.x to that one
// address; 2.0 listens on all of them inside the container and leaves that to the published port, so such a value is
// refused or it would quietly open a loopback-only install to the network.
func listensOnEveryAddressOfThePort(addr string) bool {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	_, want, _ := net.SplitHostPort(defaultListen)
	if port != want {
		return false
	}
	switch host {
	case "", "0.0.0.0", "::":
		return true
	}
	return false
}

// legacySetting is an old variable that a setting replaced, with how its text becomes the setting's value.
type legacySetting struct {
	variable, key string
	parse         func(string) (any, error)
	// max, when not 0, is the top of a whole number that Kipple 1.x accepted over a wider range: a larger value is
	// clamped to it, not dropped for the default. A value below the setting's minimum stays invalid (0 meant nothing).
	max int
}

// The values a JSON-decoded setting holds: a number is a float64 (api.CheckSetting is the rule PATCH applies).
var legacySettings = []legacySetting{
	{variable: "KIPPLE_LOG_LEVEL", key: store.SettingLogLevel, parse: func(v string) (any, error) {
		v = strings.ToLower(v)
		if v == "warning" {
			v = "warn" // Kipple 1.x accepted both
		}
		return v, nil
	}},
	{variable: "KIPPLE_LOG_GREADER_FORMS", key: store.SettingLogReaderForms, parse: func(v string) (any, error) { return strconv.ParseBool(v) }},
	{variable: "KIPPLE_FETCH_WORKERS", key: store.SettingFetchWorkers, parse: parseCount, max: store.MaxFetchWorkers},
	{variable: "KIPPLE_FETCH_PER_HOST", key: store.SettingFetchPerHost, parse: parseCount, max: store.MaxFetchPerHost},
}

func parseCount(v string) (any, error) {
	n, err := strconv.Atoi(v)
	return float64(n), err
}

// copyInto is the one-time copy. It runs on a database that has an account and has not had it yet: each old tuning
// value that passes its setting's rule becomes the setting, unless Settings already holds one (the setting is the
// only owner), a value that fails is logged and left out (it never stops a start), and the names of every old
// variable that is set are recorded, all in one write. Without an account (setup mode) nothing is done and
// nothing is recorded: the first start after the wizard does it. Every later start only refreshes the recorded names
// to the variables set at that start.
func (l legacyEnv) copyInto(ctx context.Context, db *store.DB, logger *slog.Logger) error {
	if db.LegacyEnvDone(ctx) {
		// The copy is over; the list About shows is the variables set now, so removing them clears it.
		if err := db.SetSettings(ctx, map[string]any{store.SettingLegacyEnvNames: l.names()}); err != nil {
			return fmt.Errorf("recording the old environment variables that are still set: %w", err)
		}
		return nil
	}
	if _, exists, err := db.Account(ctx); err != nil || !exists {
		return err
	}
	seed := map[string]any{}
	for _, s := range legacySettings {
		raw, ok := l.values[s.variable]
		if !ok {
			continue
		}
		v, err := s.parse(raw)
		if err != nil {
			logger.Warn("an old environment variable was not copied into Settings: its value is not valid", "variable", s.variable, "setting", s.key, "value", raw)
			continue
		}
		if n, isNum := v.(float64); isNum && s.max != 0 && n > float64(s.max) {
			logger.Warn("an old environment variable is above the largest value Settings allows: that largest value was copied", "variable", s.variable, "setting", s.key, "value", raw, "copied", s.max)
			v = float64(s.max)
		}
		v, problem := api.CheckSetting(s.key, v)
		if problem != "" {
			logger.Warn("an old environment variable was not copied into Settings: "+problem, "variable", s.variable, "setting", s.key, "value", raw)
			continue
		}
		seed[s.key] = v
	}
	names := l.names()
	seed[store.SettingLegacyEnvDone] = "1"
	seed[store.SettingLegacyEnvNames] = names
	ignored, err := db.SeedSettings(ctx, seed)
	if err != nil {
		return fmt.Errorf("copying the old environment variables: %w", err)
	}
	for _, key := range ignored {
		logger.Info("an old environment variable was not copied: Settings already holds another value", "setting", key)
	}
	if len(names) > 0 {
		copied := make([]string, 0, len(seed))
		for key := range seed {
			if strings.HasPrefix(key, "server.") && !slices.Contains(ignored, key) {
				copied = append(copied, key)
			}
		}
		slices.Sort(copied)
		logger.Warn("old environment variables are set, and Kipple reads none of them now (the tuning values were copied into Settings once): remove them from your compose file or environment",
			"variables", names, "copied_settings", copied)
	}
	return nil
}
