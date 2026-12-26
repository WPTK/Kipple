package api

import (
	"bufio"
	"context"
	"errors"
	"io"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/store"
)

// tailnetLocal is this machine's Tailscale address in the setup harness.
var tailnetLocal = netip.MustParseAddr("100.100.100.1")

// arrivedOn records the local address the connection arrived on, as net/http
// does for a served request.
func arrivedOn(local string) func(*http.Request) {
	return func(r *http.Request) {
		ap := netip.MustParseAddrPort(local)
		*r = *r.WithContext(context.WithValue(r.Context(), http.LocalAddrContextKey, net.TCPAddrFromAddrPort(ap)))
	}
}

// openAccount finishes setup in open mode from this computer and returns the session.
func (h *setupHarness) openAccount(extra map[string]any, mod ...func(*http.Request)) *http.Cookie {
	h.t.Helper()
	body := map[string]any{"username": "reader", "passwordless": "open", "acknowledge_open": true}
	maps.Copy(body, extra)
	rec := h.req("POST", "/api/setup/account", accountBody(body), mod...)
	require.Equal(h.t, http.StatusCreated, rec.Code, rec.Body.String())
	c := cookieNamed(rec, cookieName)
	require.NotNil(h.t, c)
	return c
}

// #128: a remote client behind a same-machine proxy that passes its Host
// through (nginx with proxy_set_header Host $host and X-Forwarded-For /
// X-Forwarded-Proto, not a trusted proxy) chose Host anything.ts.net
// and was taken for Tailscale Serve: a session, the bootstrap and a lasting
// Reader API password. Now the forwarded headers give it away.
func TestOpenGateTSNetHostThroughAProxyIsRefused(t *testing.T) {
	t.Parallel()
	h := newSetupHarness(t)
	sess := h.openAccount(nil)
	nginx := func(hostName string) []func(*http.Request) {
		return []func(*http.Request){
			host(hostName), hdr("Origin", "http://"+hostName),
			hdr("X-Forwarded-For", "203.0.113.9"), hdr("X-Forwarded-Proto", "http"),
		}
	}
	for _, hv := range []string{"anything.ts.net", "127.0.0.1:1919"} { // the report's request, and its control
		rec := h.req("POST", "/api/auth/open", "", nginx(hv)...)
		require.Equal(t, http.StatusForbidden, rec.Code, "%s: %s", hv, rec.Body.String())
		require.Equal(t, "forwarded", decode(t, rec)["reason"], hv)
		require.Nil(t, cookieNamed(rec, cookieName), hv)

		rec = h.req("GET", "/api/bootstrap", "", append(nginx(hv), withCookies(sess))...)
		require.Equal(t, http.StatusForbidden, rec.Code, hv)
		rec = h.req("POST", "/api/account/api-password", `{"generate":true}`, append(nginx(hv), withCookies(sess))...)
		require.Equal(t, http.StatusForbidden, rec.Code, hv)
		require.Equal(t, "open_refused", decode(t, rec)["error"], hv)
	}
	// Spoofing a tailnet address in front of the proxy's own is still a list.
	rec := h.req("POST", "/api/auth/open", "", host("anything.ts.net"), hdr("Origin", "http://anything.ts.net"),
		hdr("X-Forwarded-For", "100.101.102.103, 203.0.113.9"))
	require.Equal(t, "forwarded", decode(t, rec)["reason"])

	// What tailscaled itself sends for a tailnet request still works.
	serve := []func(*http.Request){
		host("box.tail1234.ts.net"), hdr("Origin", "https://box.tail1234.ts.net"),
		hdr("X-Forwarded-For", "100.101.102.103"), hdr("X-Forwarded-Host", "box.tail1234.ts.net"), hdr("X-Forwarded-Proto", "https"),
		hdr("Tailscale-User-Login", "someone@example.com"),
	}
	rec = h.req("POST", "/api/auth/open", "", serve...)
	require.Equal(t, http.StatusNoContent, rec.Code, rec.Body.String())
	require.NotNil(t, cookieNamed(rec, cookieName))
}

// Open mode's Host gate is narrower than setup mode's: a .local or
// single-label name can be answered by any LAN device (mDNS, LLMNR), which
// could rebind it to this computer and reach the open instance through the
// owner's browser. Setup mode keeps the broader list; listed names pass.
func TestOpenModeHostGateRefusesLANAnsweredNames(t *testing.T) {
	t.Parallel()
	h := newSetupHarness(t)
	for _, hv := range []string{"nas:1919", "evil.local:1919", "box.lan"} {
		require.Equal(t, http.StatusOK, h.req("GET", "/api/instance", "", host(hv)).Code, "setup mode: %s", hv)
	}
	// Choosing open mode by such a name is refused (the open gate uses open mode's list).
	rec := h.req("POST", "/api/setup/account", accountBody(map[string]any{"username": "reader", "passwordless": "open", "acknowledge_open": true}),
		host("evil.local:1919"), hdr("Origin", "http://evil.local:1919"))
	require.Equal(t, http.StatusForbidden, rec.Code, rec.Body.String())
	refused := decode(t, rec)
	require.Equal(t, "host", refused["reason"])
	require.Contains(t, refused["message"], "Other names for this server", "the refusal says how to allow a name")
	// The refused claim left nothing behind: no account, no allowed name (a
	// rebinding page that could claim and get its name kept would have lasting
	// access).
	_, ok, err := h.db.Account(context.Background())
	require.NoError(t, err)
	require.False(t, ok)
	sec, err := h.db.SecuritySettings(context.Background())
	require.NoError(t, err)
	require.Empty(t, sec.AllowedHosts)
	st := decode(t, h.req("GET", "/api/instance", "", host("nas:1919")))
	require.Equal(t, map[string]any{"reason": "host"}, st["open"])

	sess := h.openAccount(nil)
	sec, err = h.db.SecuritySettings(context.Background())
	require.NoError(t, err)
	require.Empty(t, sec.AllowedHosts, "choosing open mode lists no name")
	for _, hv := range []string{"nas:1919", "NAS.", "evil.local:1919", "EVIL.LOCAL.", "box.lan", "box.home.arpa", "svc.internal", "xn--bcher-kva.local"} {
		for _, path := range []string{"/api/instance", "/api/bootstrap", "/", "/healthz"} {
			rec := h.req("GET", path, "", host(hv), withCookies(sess))
			require.Equal(t, http.StatusMisdirectedRequest, rec.Code, "%s %s", hv, path)
			require.Contains(t, rec.Body.String(), "add the name under Allowed host", "%s %s", hv, path)
		}
		rec := h.req("POST", "/api/auth/open", "", host(hv), hdr("Origin", "http://"+hv))
		require.Equal(t, http.StatusMisdirectedRequest, rec.Code, hv)
	}
	for _, hv := range []string{"127.0.0.1:1919", "[::1]:1919", "[fe80::1]:1919", "localhost:1919", "app.localhost:1919", "box.tail1234.ts.net"} {
		require.Equal(t, http.StatusOK, h.req("GET", "/api/instance", "", host(hv)).Code, hv)
	}
	// The owner may still list such a name explicitly; a listed name works on
	// every route and for sign-in.
	require.Equal(t, http.StatusOK, h.req("PATCH", "/api/settings", `{"security.allowed_hosts":["nas","*.local"]}`, withCookies(sess)).Code)
	for _, hv := range []string{"nas:1919", "NAS.:1919", "evil.local:1919", "box.local"} {
		for _, path := range []string{"/api/instance", "/api/bootstrap", "/", "/healthz"} {
			require.Equal(t, http.StatusOK, h.req("GET", path, "", host(hv), withCookies(sess)).Code, "%s %s", hv, path)
		}
		rec := h.req("POST", "/api/auth/open", "", host(hv), hdr("Origin", "http://"+hv))
		require.Equal(t, http.StatusNoContent, rec.Code, "%s: %s", hv, rec.Body.String())
	}
	require.Equal(t, http.StatusMisdirectedRequest, h.req("GET", "/api/instance", "", host("box.lan")).Code)
}

// A name the KIPPLE_ALLOWED_HOSTS variable seeded into the setting at start
// works like one listed in Settings: the listed LAN name opens, other LAN names
// stay refused, and the claim made at that name adds nothing.
func TestOpenModeHostGateSeededName(t *testing.T) {
	t.Parallel()
	h := newSetupHarness(t, withStored(t, map[string]any{store.SettingAllowedHosts: []string{"nas.local"}}))
	sess := h.openAccount(nil, host("nas.local:1919"), hdr("Origin", "http://nas.local:1919"))
	require.Equal(t, http.StatusOK, h.req("GET", "/api/bootstrap", "", host("nas.local:1919"), withCookies(sess)).Code)
	require.Equal(t, http.StatusMisdirectedRequest, h.req("GET", "/api/bootstrap", "", host("evil.local:1919"), withCookies(sess)).Code)
	sec, err := h.db.SecuritySettings(context.Background())
	require.NoError(t, err)
	require.Equal(t, []string{"nas.local"}, sec.AllowedHosts, "only the seeded name; the claim lists nothing")
}

// A peer in Tailscale's range counts as the tailnet only when it arrived on
// this machine's own Tailscale address or a private one (the LAN, a container
// bridge), not on a public or unknown address.
func TestOpenGateTailnetPeerNeedsTheTailscaleInterface(t *testing.T) {
	t.Parallel()
	h := newSetupHarness(t)
	h.openAccount(nil)
	ts := peer("100.101.102.103:5000")
	require.Equal(t, http.StatusNoContent, h.req("POST", "/api/auth/open", "", ts, arrivedOn("100.100.100.1:1919")).Code)
	require.Equal(t, http.StatusNoContent, h.req("POST", "/api/auth/open", "", ts, arrivedOn("192.168.1.10:1919")).Code)
	rec := h.req("POST", "/api/auth/open", "", ts, arrivedOn("203.0.113.5:1919"))
	require.Equal(t, http.StatusForbidden, rec.Code)
	require.Equal(t, "peer", decode(t, rec)["reason"])
	rec = h.req("POST", "/api/auth/open", "", ts)
	require.Equal(t, "peer", decode(t, rec)["reason"], "no local address: fail closed")
}

// #131: About names open mode "open" (not Cloudflare Access) and shows the zone
// in force now, not the one the process started with.
func TestAboutReportsOpenModeAndTheLiveZone(t *testing.T) {
	t.Parallel()
	h := newSetupHarness(t)
	sess := h.openAccount(nil)
	out := decode(t, h.req("GET", "/api/about", "", withCookies(sess)))
	require.Equal(t, "open", out["auth_mode"])
	require.Equal(t, "UTC", out["tz"], "a new install")

	require.Equal(t, http.StatusOK, h.req("PATCH", "/api/settings", `{"tz":"Europe/Paris"}`, withCookies(sess)).Code)
	out = decode(t, h.req("GET", "/api/about", "", withCookies(sess)))
	require.Equal(t, "Europe/Paris", out["tz"], "no restart needed")
}

func TestAboutReportsAccessAndPasswordModes(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	_, out, _ := h.api(c, "GET", "/api/about", "")
	require.Equal(t, "password", out["auth_mode"])
	require.NoError(t, h.db.SetPasswordHash(context.Background(), "", store.AuthStandard, sessionID(c.Value), sessionID(c.Value)))
	_, out, _ = h.api(c, "GET", "/api/about", "")
	require.Equal(t, "access", out["auth_mode"])
}

// streamEnds reads br until the stream closes, failing after timeout.
func streamEnds(t *testing.T, br *bufio.Reader, timeout time.Duration) {
	t.Helper()
	done := make(chan error, 1)
	go func() {
		_, err := io.Copy(io.Discard, br)
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil && !errors.Is(err, io.EOF) && !strings.Contains(err.Error(), "closed") {
			require.NoError(t, err)
		}
	case <-time.After(timeout):
		t.Fatalf("the stream was still open after %v", timeout)
	}
}

// An /api/events stream is closed as soon as the open gate stops passing it,
// without waiting for a heartbeat: here the owner removes the host name the
// stream was opened under from security.allowed_hosts.
func TestEventStreamClosesWhenTheOpenGateStopsPassing(t *testing.T) {
	t.Parallel()
	h := newSetupHarness(t, func(o *Options) { o.Heartbeat = time.Hour })
	sess := h.openAccount(nil)
	require.Equal(t, http.StatusOK, h.req("PATCH", "/api/settings", `{"security.allowed_hosts":["nas"]}`, withCookies(sess)).Code)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.RemoteAddr = "192.168.1.20:5000" // a LAN device, let in as a local peer
		h.root.ServeHTTP(w, r)
	}))
	t.Cleanup(srv.Close)

	req, _ := http.NewRequest("GET", srv.URL+"/api/events", nil)
	req.Host = "nas"
	req.AddCookie(&http.Cookie{Name: sess.Name, Value: sess.Value})
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()
	require.Equal(t, http.StatusOK, resp.StatusCode)
	br := bufio.NewReader(resp.Body)
	require.Equal(t, "retry: 3000\n", readUntil(t, br, "retry:", 2*time.Second))

	rec := h.req("PATCH", "/api/settings", `{"security.allowed_hosts":[]}`, withCookies(sess))
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	streamEnds(t, br, 3*time.Second)
}

// The first web password of an account in open mode ends its Reader API password, its account secret and its address and
// access settings. A change from one password to the next keeps them.
func TestAWebPasswordEndsWhatOpenModeLeft(t *testing.T) {
	t.Parallel()
	h := newSetupHarness(t)
	sess := h.openAccount(nil)
	change := func(method, path, body string, want int) {
		t.Helper()
		rec := h.req(method, path, body, withCookies(sess))
		require.Equal(t, want, rec.Code, rec.Body.String())
		if c := cookieNamed(rec, cookieName); c != nil {
			sess = c
		}
	}
	const address = `{"server.public_url":"http://nas.example.net:1919","security.allowed_hosts":["nas.example.net"]}`
	account := func() store.Account {
		a, _, err := h.db.Account(context.Background())
		require.NoError(t, err)
		return a
	}
	change("POST", "/api/account/api-password", `{"new":"an app password for sync"}`, http.StatusNoContent)
	change("PATCH", "/api/settings", address, http.StatusOK)
	open := account()

	change("POST", "/api/account/password", `{"new":"a web password"}`, http.StatusNoContent)
	require.Empty(t, account().APIPasswordHash)
	require.NotEqual(t, open.Secret, account().Secret)
	inForce, stored := h.srv.reach.Get(), func() store.Security {
		s, err := h.db.SecuritySettings(context.Background())
		require.NoError(t, err)
		return s
	}
	require.Empty(t, inForce.PublicURL)
	require.Empty(t, inForce.HostNames)
	require.Empty(t, stored().PublicURL)
	require.Empty(t, stored().AllowedHosts)

	change("POST", "/api/account/api-password", `{"current":"a web password","new":"an app password for sync"}`, http.StatusNoContent)
	change("PATCH", "/api/settings", address, http.StatusOK)
	first := account()
	change("POST", "/api/account/password", `{"current":"a web password","new":"another web password"}`, http.StatusNoContent)
	require.Equal(t, first.APIPasswordHash, account().APIPasswordHash)
	require.Equal(t, first.Secret, account().Secret)
	require.Equal(t, "http://nas.example.net:1919", h.srv.reach.PublicURL())
	require.Equal(t, "http://nas.example.net:1919", stored().PublicURL)
}

// `kipple password` ends open mode from another process. The running server follows, address settings included.
func TestServerFollowsTheEndOfOpenModeFromTheCommandLine(t *testing.T) {
	t.Parallel()
	h := newSetupHarness(t)
	sess := h.openAccount(nil)
	require.Equal(t, http.StatusOK, h.req("PATCH", "/api/settings", `{"server.public_url":"https://nas.example.net"}`, withCookies(sess)).Code)
	require.NoError(t, h.db.ResetPassword(context.Background(), "a hash", strings.Repeat("ab", 32)))
	h.clk.Advance(2 * modeTTL)
	require.Equal(t, http.StatusUnauthorized, h.req("GET", "/api/auth/me", "", withCookies(sess)).Code)
	require.Empty(t, h.srv.reach.PublicURL())
}
