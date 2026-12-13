package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"strings"
)

// Kipple is configured in the app and reads no environment variable, so the only two things that cannot live in
// the database are given on the command line. The image runs `kipple` with no arguments and so uses these
// defaults (it publishes port 1919 and mounts the volume at /data); the flags are for running from source and
// for the tests (docs/cli.md).
const (
	defaultListen  = ":1919"
	defaultDataDir = "/data"
)

// serveOptions say where serve listens and where it keeps its data.
type serveOptions struct {
	Listen string // an address for net.Listen, such as ":1919" or "127.0.0.1:9090"
	Data   string // the data directory

	// ListenGiven and DataGiven say the flag was on the command line: an explicit choice, so an old KIPPLE_ADDR or
	// KIPPLE_DATA still in the shell is not refused for it (legacyEnv.refusal).
	ListenGiven, DataGiven bool
}

// defaultServeOptions are the image's fixed values.
func defaultServeOptions() serveOptions {
	return serveOptions{Listen: defaultListen, Data: defaultDataDir}
}

// newFlagSet is a flag set that reports its own errors (and --help) on w.
func newFlagSet(name string, w io.Writer) *flag.FlagSet {
	fs := flag.NewFlagSet(name, flag.ContinueOnError)
	fs.SetOutput(w)
	return fs
}

// parseServeFlags reads `kipple serve [--listen ADDR] [--data DIR]`.
func parseServeFlags(args []string, errOut io.Writer) (serveOptions, error) {
	opts := defaultServeOptions()
	fs := newFlagSet("serve", errOut)
	fs.StringVar(&opts.Listen, "listen", opts.Listen, "address to listen on, such as :1919 or 127.0.0.1:9090")
	fs.StringVar(&opts.Data, "data", opts.Data, "data directory")
	if err := fs.Parse(args); err != nil {
		return serveOptions{}, err
	}
	if fs.NArg() > 0 {
		return serveOptions{}, fmt.Errorf("serve takes no argument besides --listen and --data, got %q", fs.Arg(0))
	}
	if strings.TrimSpace(opts.Listen) == "" || strings.TrimSpace(opts.Data) == "" {
		return serveOptions{}, errors.New("--listen and --data cannot be empty")
	}
	fs.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "listen":
			opts.ListenGiven = true
		case "data":
			opts.DataGiven = true
		}
	})
	return opts, nil
}

// parseHealthcheckFlags reads `kipple healthcheck [--listen ADDR]` and returns the address to probe.
func parseHealthcheckFlags(args []string, errOut io.Writer) (string, error) {
	listen := defaultListen
	fs := newFlagSet("healthcheck", errOut)
	fs.StringVar(&listen, "listen", listen, "address the server listens on")
	if err := fs.Parse(args); err != nil {
		return "", err
	}
	if fs.NArg() > 0 {
		return "", fmt.Errorf("healthcheck takes no argument besides --listen, got %q", fs.Arg(0))
	}
	return listen, nil
}

// splitDataFlag takes `--data DIR` (or `--data=DIR`, with one or two dashes) out of args, wherever it stands, and
// returns the rest in order with the directory (the image's /data when it is not given). The commands that
// read their own words (restore, password, address) use it, so every command that opens the database names the
// folder the same way.
func splitDataFlag(args []string) (rest []string, dir string, err error) {
	dir = defaultDataDir
	given := false
	for i := 0; i < len(args); i++ {
		a := args[i]
		name, val, hasVal := strings.Cut(strings.TrimLeft(a, "-"), "=")
		if name != "data" || !strings.HasPrefix(a, "-") || strings.HasPrefix(a, "---") {
			rest = append(rest, a)
			continue
		}
		if !hasVal {
			if i+1 >= len(args) {
				return nil, "", errors.New("--data needs a folder")
			}
			i++
			val = args[i]
		}
		if strings.TrimSpace(val) == "" {
			return nil, "", errors.New("--data needs a folder")
		}
		dir, given = val, true
	}
	if err := refuseMovedData(given); err != nil {
		return nil, "", err
	}
	return rest, dir, nil
}
