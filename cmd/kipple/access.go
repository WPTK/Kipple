package main

import (
	"context"
	"log/slog"

	"github.com/WPTK/kipple/internal/access"
	"github.com/WPTK/kipple/internal/reach"
	"github.com/WPTK/kipple/internal/store"
)

// openReach puts the reachability settings in force (design §7.1f): the public
// URL, the allowed host names, the trusted proxies and Cloudflare Access. They
// are settings and nothing else. When Access is on, its key set is loaded in the
// background, so a wrong team domain is logged at startup rather than on the
// first sign-in.
func openReach(ctx context.Context, db *store.DB, logger *slog.Logger) (*reach.Live, error) {
	live, err := reach.Open(ctx, db, reach.Options{Logger: logger, Access: access.Options{Logger: logger}, NoPrefetch: !prefetchAccessKeys})
	if err != nil {
		return nil, err
	}
	// What is in force, so a log shows which address and proxies a start used.
	st := live.Get()
	proxies := make([]string, len(st.Trusted))
	for i, p := range st.Trusted {
		proxies[i] = reach.FormatProxy(p)
	}
	logger.Info("address and access settings in force", "public_url", st.PublicURL, "trusted_proxies", proxies,
		"allowed_host_names", len(st.Stored.AllowedHosts), "cloudflare_access", st.Access != nil)
	return live, nil
}

// prefetchAccessKeys loads a new Access key set at once (a seam: tests never reach the network).
var prefetchAccessKeys = true
