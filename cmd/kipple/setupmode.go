package main

import (
	"context"
	"fmt"
	"log/slog"
	"net"

	"github.com/WPTK/kipple/internal/setup"
	"github.com/WPTK/kipple/internal/store"
)

// startSetupMode derives the mode from the database (docs/design.md §7.1e):
// with an account the process is in normal mode for good; without one it
// is in setup mode, which is only "no account row" (there is no setup code).
// then runs once, when the account appears: it starts the background work, so
// nothing fetches before an account exists. A `setup-token` file left by a
// Kipple before 0.7 and a `no-env-account` file left by one before 2.0 are removed
// at every start (the codes they stood for are gone; the steps go at 1.0 and 3.0).
func startSetupMode(ctx context.Context, db *store.DB, dataDir string, logger *slog.Logger, then func()) (*setup.Manager, error) {
	if err := setup.RemoveStaleTokenFile(dataDir); err != nil {
		logger.Warn("cannot remove a stale setup token file", "err", err)
	}
	if err := setup.RemoveStaleNoEnvAccountFile(dataDir); err != nil {
		logger.Warn("cannot remove a stale no-env-account file", "err", err)
	}
	_, exists, err := db.Account(ctx)
	if err != nil {
		return nil, fmt.Errorf("read account: %w", err)
	}
	if exists {
		return nil, nil
	}
	logger.Info("no account yet: open Kipple in a browser to create it")
	return setup.NewPending(then), nil
}

// listenTCP is net.Listen (a seam for tests).
var listenTCP = func(addr string) (net.Listener, error) { return net.Listen("tcp", addr) }

// listen binds addr. A failure names the address and the way to choose another
// (--listen, for a run from source; there is no automatic fallback port). The listener is a
// connLimiter (maxConns, connReserve); pass it to trackConns before serving.
func listen(addr string) (net.Listener, error) {
	ln, err := listenTCP(addr)
	if err != nil {
		return nil, fmt.Errorf("cannot listen on %q (another program may hold the port; a run from source can use --listen to choose another address): %w", addr, err)
	}
	return newConnLimiter(ln, maxConns, connReserve), nil
}
