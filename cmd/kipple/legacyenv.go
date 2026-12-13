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
//     install would otherwise open an empty /data in setup mode, where anyone who can reach it can claim it;
//   - on the first start with an account, it copies the tuning and logging variables into the settings that replaced
//     them (a value Settings already holds is kept), and records the names of every old variable that was set, so
//     About can say which ones to remove.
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
// would move the data or the port away from where the image keeps them.
func (l legacyEnv) refusal() error {
	var problems []string
	if v, ok := l.values["KIPPLE_DATA"]; ok && path.Clean(strings.ReplaceAll(v, `\`, "/")) != defaultDataDir {
		problems = append(problems, fmt.Sprintf("KIPPLE_DATA is set to %q, but Kipple 2 keeps its data in %s and reads no such variable. "+
			"Starting now would open an empty library that anyone who can reach this address could claim. "+
			"Mount your data volume at %s (volumes: - yourvolume:%s), remove KIPPLE_DATA, and start again.",
			v, defaultDataDir, defaultDataDir, defaultDataDir))
	}
	if v, ok := l.values["KIPPLE_ADDR"]; ok && !listensOnTheDefaultPort(v) {
		problems = append(problems, fmt.Sprintf("KIPPLE_ADDR is set to %q, but Kipple 2 always listens on %s inside its container and reads no such variable. "+
			"Publish the port you want instead (ports: - \"127.0.0.1:8080:1919\" for 8080), remove KIPPLE_ADDR, and start again.",
			v, defaultListen))
	}
	if len(problems) == 0 {
		return nil
	}
	return errors.New(strings.Join(problems, " "))
}

// listensOnTheDefaultPort reports whether a KIPPLE_ADDR value names the port the image listens on. The host part is
// not judged: inside a container the published port is what decides who can connect.
func listensOnTheDefaultPort(addr string) bool {
	_, port, err := net.SplitHostPort(addr)
	if err != nil {
		return false
	}
	_, want, _ := net.SplitHostPort(defaultListen)
	return port == want
}

// legacySetting is an old variable that a setting replaced, with how its text becomes the setting's value.
type legacySetting struct {
	variable, key string
	parse         func(string) (any, error)
}

// The values a JSON-decoded setting holds: a number is a float64 (api.CheckSetting is the rule PATCH applies).
var legacySettings = []legacySetting{
	{"KIPPLE_LOG_LEVEL", store.SettingLogLevel, func(v string) (any, error) {
		v = strings.ToLower(v)
		if v == "warning" {
			v = "warn" // Kipple 1.x accepted both
		}
		return v, nil
	}},
	{"KIPPLE_LOG_GREADER_FORMS", store.SettingLogReaderForms, func(v string) (any, error) { return strconv.ParseBool(v) }},
	{"KIPPLE_FETCH_WORKERS", store.SettingFetchWorkers, parseCount},
	{"KIPPLE_FETCH_PER_HOST", store.SettingFetchPerHost, parseCount},
}

func parseCount(v string) (any, error) {
	n, err := strconv.Atoi(v)
	return float64(n), err
}

// copyInto is the one-time copy. It runs on a database that has an account and has not had it yet: each old tuning
// value that passes its setting's rule becomes the setting, unless Settings already holds one (the setting is the
// only owner), a value that fails is logged and left out (it never stops a start), and the names of every old
// variable that was set are recorded, all in one write. Without an account (setup mode) nothing is done and
// nothing is recorded: the first start after the wizard does it.
func (l legacyEnv) copyInto(ctx context.Context, db *store.DB, logger *slog.Logger) error {
	if db.LegacyEnvDone(ctx) {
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
