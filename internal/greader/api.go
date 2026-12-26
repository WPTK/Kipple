package greader

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/WPTK/kipple/internal/auth"
	"github.com/WPTK/kipple/internal/events"
	"github.com/WPTK/kipple/internal/reach"
	"github.com/WPTK/kipple/internal/stats"
	"github.com/WPTK/kipple/internal/store"
)

// apiPrefix is the only public mount point (design §6.1).
const apiPrefix = "/api/greader.php"

// Options configures New.
type Options struct {
	DB     *store.DB
	Logger *slog.Logger
	// Wake asks the scheduler for a tick (non-blocking); optional.
	Wake func()
	// FetchNow fetches a just-subscribed feed at once and waits up to wait for it; optional. It is
	// used only while greader.subscribe_fetch_now is on and never for a feed that already existed.
	FetchNow func(ctx context.Context, feedID int64, wait time.Duration)
	// Stats records star/unstar rows from edit-tag (design §8); optional.
	Stats stats.Recorder
	// Events receives items.state and feed.changed notifications; optional.
	Events *events.Hub
	// Verifier must be the one instance shared with api.Options.Verifier (nil
	// builds a private one, tests only).
	Verifier *auth.Verifier
	// Reach is the reachability settings in force: the trusted proxies (the peers
	// allowed to set CF-Connecting-IP) and the public URL (the base of iconUrl when
	// greader.icon_urls is on). Nil: none of either.
	Reach *reach.Live
	// LogForms reports whether the debug log adds redacted, truncated form values (the
	// server.log_reader_forms setting, read per request so a change applies at once); nil means no.
	LogForms func() bool
	// FulltextHold is how long a new item of a full-text feed is held back from
	// the Reader API while its extraction is pending (design §6.5). Zero means
	// DefaultFulltextHold, negative disables the hold; it is capped at
	// MaxFulltextHold so it stays inside the ot slack.
	FulltextHold time.Duration
	// Now defaults to the wall clock (tests).
	Now func() time.Time
}

const (
	// DefaultFulltextHold is the default hold window, measured from the item's crawl time.
	DefaultFulltextHold = 30 * time.Second
	// MaxFulltextHold caps the hold at half the 120 s ot slack (design §3), so an
	// ot taken while an item was held still reaches it on the next sync.
	MaxFulltextHold = 60 * time.Second
)

// holdCut is the id (crawl time in microseconds) above which a pending full-text
// item is held; 0 disables the hold. Read once per request.
func (a *API) holdCut() int64 {
	w := a.opt.FulltextHold
	switch {
	case w < 0:
		return 0
	case w == 0:
		w = DefaultFulltextHold
	case w > MaxFulltextHold:
		w = MaxFulltextHold
	}
	return a.now().Add(-w).UnixMicro()
}

// API is the Reader API handler set.
type API struct {
	db     *store.DB
	log    *slog.Logger
	wake   func()
	opt    Options
	now    func() time.Time
	fails  *auth.FailureTracker
	ver    *auth.Verifier
	routes map[string]route

	acct atomic.Pointer[acctSnap]
	// acctMu makes "generation unchanged, so store" atomic against
	// InvalidateAccount, which bumps acctGen. A snapshot read before an
	// invalidation is therefore never cached after it.
	acctMu  sync.Mutex
	acctGen uint64
	// afterAcctRead is a test hook run between the DB read and the store.
	afterAcctRead func()

	// seen is when an authenticated Reader API call last arrived (unix nanoseconds, 0 = never).
	seen atomic.Int64

	// line is the one place all Reader API requests together have in the line for the writer (store.InLine).
	line chan struct{}

	// atWork holds a token for each authenticated request at work, largeBodies one for each of those with a body over
	// maxLoginBody or of unknown length.
	atWork, largeBodies chan struct{}
}

const (
	// maxAtWork bounds the authenticated requests at work at once: each keeps its parameters and the part of its answer
	// that is on the way, up to a few MiB, for as long as its client takes to send or to read.
	maxAtWork = 16
	// maxLargeBodies bounds those of them with a large body (an import, the ids of a long edit-tag), which keep more.
	maxLargeBodies = 4
	// placeWait is how long a request waits for its place before it is told to come back. An app that asks for all its
	// unread articles in many requests at once, over a slow line, needs that long; the body must still arrive within the
	// server's read timeout (30 s).
	placeWait = 20 * time.Second
)

// route is one endpoint under /reader/api/0/.
type route struct {
	h      func(*call)
	post   bool // writes: POST only, T checked
	raw    bool // body is not a form (subscription/import): no T, raw body kept
	repair bool // glue the unencoded tail of a label name in the POST body (design §6.2)
	prefix bool // matches name + anything after it
}

// call is one authenticated (or login) request.
type call struct {
	a    *API
	w    *statusWriter
	r    *http.Request
	path string // cleaned path below the mount, e.g. /reader/api/0/edit-tag
	name string // path below /reader/api/0/
	p    *Params
	acct *acctSnap // account snapshot taken once per request
	// fetchSpent is the time this request has already waited for subscribe_fetch_now fetches.
	fetchSpent time.Duration
}

// New builds the API.
func New(opt Options) *API {
	a := &API{
		db: opt.DB, log: opt.Logger, wake: opt.Wake, opt: opt,
		now: opt.Now, ver: opt.Verifier,
		routes:      map[string]route{},
		line:        make(chan struct{}, 1),
		atWork:      make(chan struct{}, maxAtWork),
		largeBodies: make(chan struct{}, maxLargeBodies),
	}
	if a.log == nil {
		a.log = slog.Default()
	}
	if a.now == nil {
		a.now = time.Now
	}
	a.fails = auth.NewFailureTracker()
	a.fails.Now = a.now
	if a.ver == nil {
		a.ver = auth.NewVerifier(nil, auth.VerifierOptions{})
	}
	if a.wake == nil {
		a.wake = func() {}
	}
	a.routes["token"] = route{h: (*call).token}
	a.routes["user-info"] = route{h: (*call).userInfo}
	a.registerRoutes()
	return a
}

// LastSeen returns when an authenticated Reader API call last arrived (updated at
// most once a minute), or the zero time if none has since the start, for the health view.
func (a *API) LastSeen() time.Time {
	if n := a.seen.Load(); n != 0 {
		return time.Unix(0, n)
	}
	return time.Time{}
}

// classify implements §6.1 steps 1-3: collapse '/' runs, strip leading mount
// prefixes and decide whether the Reader handler owns the path.
func classify(p string) (rest string, ok bool) {
	var b strings.Builder
	b.Grow(len(p))
	for i := 0; i < len(p); i++ {
		if p[i] == '/' && i > 0 && p[i-1] == '/' {
			continue
		}
		b.WriteByte(p[i])
	}
	p = b.String()
	prefixed := false
	for p == apiPrefix || strings.HasPrefix(p, apiPrefix+"/") {
		p = p[len(apiPrefix):]
		prefixed = true
	}
	switch {
	case p == "" || p == "/" || p == "/check/compatibility" || strings.HasPrefix(p, "/icon/"):
		return p, prefixed
	case p == "/accounts/ClientLogin" || strings.HasPrefix(p, "/reader/api/0/"):
		return p, true // root forms exist for the LAN "Reader" account type
	}
	return "", false
}

// hasMountPrefix reports whether the path (after slash collapse) is under the
// Reader mount prefix, so a non-Reader path below it is a 404, never the web mux.
func hasMountPrefix(p string) bool {
	for strings.Contains(p, "//") {
		p = strings.ReplaceAll(p, "//", "/")
	}
	return p == apiPrefix || strings.HasPrefix(p, apiPrefix+"/")
}

// Front returns a handler that claims every Reader API path and passes the rest
// to next. No ServeMux ever sees a Reader path.
func (a *API) Front(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rest, ok := classify(r.URL.Path)
		if !ok {
			if hasMountPrefix(r.URL.Path) {
				http.NotFound(w, r)
				return
			}
			next.ServeHTTP(w, r)
			return
		}
		a.serve(w, r, rest)
	})
}

// CORS (design §6.1): every Reader API path may be called from a web page on any origin. The API
// authenticates by the Authorization header or the T token, never by a cookie, so no credentials
// are allowed and the origin is "*". The web app's own /api routes never get these headers.
const (
	corsMethods = "GET, POST, OPTIONS"
	corsHeaders = "Authorization, Content-Type, If-None-Match"
	corsExpose  = "ETag, Retry-After, X-Reader-Google-Bad-Token, Google-Bad-Token"
)

func (a *API) serve(w http.ResponseWriter, r *http.Request, rest string) {
	h := w.Header()
	h.Set("Access-Control-Allow-Origin", "*")
	h.Set("Access-Control-Expose-Headers", corsExpose)
	if r.Method == http.MethodOptions {
		// A preflight (or any OPTIONS): answered before authentication, which it never carries.
		h.Set("Access-Control-Allow-Methods", corsMethods)
		h.Set("Access-Control-Allow-Headers", corsHeaders)
		h.Set("Access-Control-Max-Age", "86400")
		h.Set("Allow", corsMethods)
		w.WriteHeader(http.StatusNoContent)
		return
	}
	start := time.Now()
	sw := &statusWriter{ResponseWriter: w}
	sw.Header().Set("Cache-Control", "private, no-cache")
	c := &call{a: a, w: sw, r: r, path: rest}
	defer func() { a.logRequest(c, time.Since(start)) }()

	switch {
	case rest == "" || rest == "/":
		c.text(http.StatusOK, "OK")
		return
	case rest == "/check/compatibility":
		c.text(http.StatusOK, "PASS")
		return
	case strings.HasPrefix(rest, "/icon/"):
		c.icon(strings.TrimPrefix(rest, "/icon/"))
		return
	case rest == "/accounts/ClientLogin":
		c.p = readParamsLimit(r, false, maxLoginBody, maxLoginPairs, false)
		if c.rejectParams() {
			return
		}
		c.clientLogin()
		return
	}

	c.name = strings.TrimPrefix(rest, "/reader/api/0/")
	rt, found := a.lookup(c.name)
	acct, err := a.account(r.Context())
	if err != nil {
		store.LogFailure(a.log, slog.LevelError, "greader: load account", err)
		c.text(http.StatusInternalServerError, "Internal Server Error")
		return
	}
	c.acct = acct
	// Authenticate by header before parsing any body; only a POST that may carry
	// T in its body is read without it, and then only up to a small cap.
	hdrOK := c.headerOK(acct)
	if !acct.enabled || (!hdrOK && (r.Method != http.MethodPost || rt.raw)) {
		c.p = &Params{}
		c.unauthorized()
		return
	}
	limit, pairs := int64(maxBody), maxPairs
	if !hdrOK {
		limit, pairs = maxLoginBody, maxUnprovenPairs
	} else {
		// Taken before anything is read, so a request that waits holds nothing in memory. The place for a large body comes
		// first: waiting for it must not take one that a small request could use.
		places := []chan struct{}{a.atWork}
		if r.Method == http.MethodPost && (r.ContentLength < 0 || r.ContentLength > maxLoginBody) {
			places = []chan struct{}{a.largeBodies, a.atWork}
		}
		until := time.Now().Add(placeWait)
		for _, p := range places {
			if !takePlace(r.Context(), p, time.Until(until)) {
				c.busy()
				return
			}
			defer func() { <-p }()
		}
	}
	c.p = readParamsLimit(r, rt.raw, limit, pairs, rt.repair)
	if c.rejectParams() {
		return
	}
	if !c.authenticate(acct, rt) {
		c.unauthorized()
		return
	}
	if !hdrOK { // known only by the T of its body, which is read: it does not wait with it
		if !takePlace(r.Context(), a.atWork, 0) {
			c.busy()
			return
		}
		defer func() { <-a.atWork }()
	}
	a.touch()
	if !found {
		a.log.Warn("greader: unknown endpoint", "path", rest, "ua", r.UserAgent())
		c.json(http.StatusOK, []any{})
		return
	}
	if rt.post && r.Method != http.MethodPost {
		c.w.Header().Set("Allow", "POST")
		c.text(http.StatusMethodNotAllowed, "Method Not Allowed")
		return
	}
	c.r = r.WithContext(store.InLine(r.Context(), a.line))
	rt.h(c)
}

// takePlace takes a place, waiting up to wait for one; false means none came free.
func takePlace(ctx context.Context, places chan struct{}, wait time.Duration) bool {
	select {
	case places <- struct{}{}:
		return true
	default:
	}
	ctx, cancel := context.WithTimeout(ctx, wait)
	defer cancel()
	select {
	case places <- struct{}{}:
		return true
	case <-ctx.Done():
		return false
	}
}

// busy answers a request that found no place.
func (c *call) busy() {
	c.a.log.Info("greader: no place came free; the client is told to come back", "path", logCut(c.path), "ua", logCut(c.r.UserAgent()))
	c.w.Header().Set("Retry-After", "10")
	c.text(http.StatusServiceUnavailable, "Service Unavailable")
}

// rejectParams answers 413 for a body longer than its read cap or one that broke
// off (never act on a truncated parse: the T or an id may have been cut off) and
// 400 for too many pairs. It reports whether it answered.
func (c *call) rejectParams() bool {
	switch {
	case c.p.truncated:
		c.text(http.StatusRequestEntityTooLarge, "Request Entity Too Large")
	case c.p.tooMany:
		c.text(http.StatusBadRequest, "Bad Request")
	default:
		return false
	}
	return true
}

func (a *API) lookup(name string) (route, bool) {
	if rt, ok := a.routes[name]; ok && !rt.prefix {
		return rt, true
	}
	for n, rt := range a.routes {
		if rt.prefix && strings.HasPrefix(name, n) {
			return rt, true
		}
	}
	return route{}, false
}

// touch records the last-seen time, at most once a minute.
func (a *API) touch() {
	now := a.now().UnixNano()
	if now-a.seen.Load() >= int64(time.Minute) {
		a.seen.Store(now)
	}
}

// ---- account, token, auth ----

const acctTTL = 5 * time.Second

type acctSnap struct {
	enabled  bool // account exists and has an API password
	username string
	hash     string
	secret   string
	token    string
	loaded   time.Time
}

// account returns the cached account snapshot (refreshed every few seconds, so
// a password changed by `kipple api-password` revokes tokens promptly).
func (a *API) account(ctx context.Context) (*acctSnap, error) {
	if s := a.acct.Load(); s != nil && a.now().Sub(s.loaded) < acctTTL {
		return s, nil
	}
	a.acctMu.Lock()
	gen := a.acctGen
	a.acctMu.Unlock()
	acc, ok, err := a.db.Account(ctx)
	if err != nil {
		return nil, err
	}
	if a.afterAcctRead != nil {
		a.afterAcctRead()
	}
	s := &acctSnap{loaded: a.now()}
	if ok && acc.APIPasswordHash != "" {
		s.enabled, s.username, s.hash, s.secret = true, acc.Username, acc.APIPasswordHash, acc.Secret
		s.token = makeToken(acc.Username, acc.Secret, acc.APIPasswordHash)
	}
	a.acctMu.Lock()
	if a.acctGen == gen {
		a.acct.Store(s)
	}
	a.acctMu.Unlock()
	return s, nil
}

// makeToken is username + "/" + hex(HMAC-SHA256(secret, "greader-token-v1|" + hash)):
// 64 hex after the slash, never containing '='.
func makeToken(username, secret, apiHash string) string {
	h := hmac.New(sha256.New, []byte(secret))
	h.Write([]byte("greader-token-v1|" + apiHash))
	return username + "/" + hex.EncodeToString(h.Sum(nil))
}

// iconMAC keys a feed icon URL to the account: the first 32 hex of
// HMAC-SHA256(secret, "greader-icon-v1|" + feed id + "|" + content hash).
func iconMAC(secret string, id int64, hash string) string {
	h := hmac.New(sha256.New, []byte(secret))
	h.Write([]byte("greader-icon-v1|" + strconv.FormatInt(id, 10) + "|" + hash))
	return hex.EncodeToString(h.Sum(nil)[:16])
}

func tokEqual(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// authenticate applies §6.3: the Authorization header, or (POST only) a valid
// T. When the header authenticated, T must be the token, "" or "x".
func (c *call) authenticate(s *acctSnap, rt route) bool {
	if !s.enabled {
		return false
	}
	hdrOK := c.headerOK(s)
	if c.r.Method != http.MethodPost || rt.raw {
		return hdrOK
	}
	// The token endpoint's body ends in a newline; a client may send that body back as T verbatim.
	t := strings.TrimSpace(c.p.Get("T"))
	if hdrOK {
		return t == "" || t == "x" || tokEqual(t, s.token)
	}
	return t != "" && tokEqual(t, s.token)
}

// headerOK reports whether the Authorization header carries the account token.
func (c *call) headerOK(s *acctSnap) bool {
	if !s.enabled {
		return false
	}
	if f := strings.Fields(c.r.Header.Get("Authorization")); len(f) == 2 && strings.HasPrefix(f[1], "auth=") {
		return tokEqual(strings.TrimPrefix(f[1], "auth="), s.token)
	}
	return false
}

func (c *call) unauthorized() {
	h := c.w.Header()
	h.Set("X-Reader-Google-Bad-Token", "true")
	h.Set("Google-Bad-Token", "true")
	c.text(http.StatusUnauthorized, "Unauthorized!")
}

// clientLogin is POST (or GET) accounts/ClientLogin (design §6.3).
func (c *call) clientLogin() {
	a := c.a
	ctx := c.r.Context()
	ip := auth.ClientIP(c.r, a.opt.Reach.Trusted())
	bad := func() {
		c.w.Header().Set("Google-Bad-Token", "true")
		c.w.Header().Set("X-Reader-Google-Bad-Token", "true")
		c.text(http.StatusUnauthorized, "Error=BadAuthentication\n")
	}
	s, err := a.account(ctx)
	if err != nil {
		store.LogFailure(a.log, slog.LevelError, "greader: load account", err)
		c.text(http.StatusInternalServerError, "Internal Server Error")
		return
	}
	if !s.enabled {
		bad()
		return
	}
	email, pass := c.p.Get("Email"), c.p.Get("Passwd")
	emailOK := strings.EqualFold(email, s.username)
	a.ver.SetSecret([]byte(s.secret))
	// Admission before any check of the password (design §6.3): one attempt per
	// client is checked at a time and, over budget, waits its turn
	// (auth.FailureTracker); later ones wait (bounded) rather than fail. An attempt
	// that could not start is refused without being compared with anything, the
	// remembered success included.
	if !a.fails.Acquire(ctx, ip) {
		bad()
		return
	}
	failed, proved := false, false
	defer func() {
		a.fails.Finish(ip, failed)
		if proved {
			a.fails.Forget(ip)
		}
	}()
	// A remembered success costs no hashing. It leaves the failure count alone
	// (another client may share the address).
	if emailOK && a.ver.Remembered("api", pass, s.hash) {
		c.loginOK(s)
		return
	}
	// The password is always verified, even when the email is wrong.
	ok, busy := a.ver.VerifyBusy(ctx, "api", pass, s.hash)
	if busy {
		// Hashing slot unavailable (design §6.3: a 401 after the 5 s wait). It says
		// nothing about the password, so nothing is counted and there is no
		// Retry-After.
		bad()
		return
	}
	if !ok || !emailOK {
		failed = true
		bad()
		return
	}
	proved = true
	c.loginOK(s)
}

// loginOK answers a successful ClientLogin.
func (c *call) loginOK(s *acctSnap) {
	if c.p.Get("output") == "json" {
		c.json(http.StatusOK, map[string]any{"SID": s.token, "LSID": nil, "Auth": s.token})
		return
	}
	c.text(http.StatusOK, "SID="+s.token+"\nLSID=null\nAuth="+s.token+"\n")
}

// token is GET token: the same token as plain text.
func (c *call) token() {
	s := c.acct
	c.text(http.StatusOK, s.token+"\n")
}

// userInfo is GET user-info (some clients call it right after ClientLogin).
func (c *call) userInfo() {
	s := c.acct
	c.json(http.StatusOK, map[string]string{
		"userId": "1", "userName": s.username, "userProfileId": "1", "userEmail": s.username,
	})
}

// ---- responses ----

func (c *call) text(status int, body string) {
	h := c.w.Header()
	h.Set("Content-Type", "text/plain; charset=utf-8")
	c.w.WriteHeader(status)
	_, _ = c.w.Write([]byte(body))
}

// marshal encodes v without HTML escaping (titles are plain JSON strings).
func marshal(v any) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return []byte("{}")
	}
	return bytes.TrimRight(buf.Bytes(), "\n")
}

func (c *call) json(status int, v any) {
	c.w.Header().Set("Content-Type", "application/json; charset=utf-8")
	c.w.WriteHeader(status)
	_, _ = c.w.Write(marshal(v))
}

// jsonETag writes a list response with ETag = "sha256(body)[:16]" and answers a
// matching If-None-Match with 304 (design §6.9). write writes the same body each time: once to be hashed, then for the
// client, so a long list is never held whole.
func (c *call) jsonETag(write func(io.Writer)) {
	sum := sha256.New()
	write(sum)
	etag := `"` + hex.EncodeToString(sum.Sum(nil)[:8]) + `"`
	h := c.w.Header()
	h.Set("ETag", etag)
	for cand := range strings.SplitSeq(c.r.Header.Get("If-None-Match"), ",") {
		cand = strings.TrimPrefix(strings.TrimSpace(cand), "W/")
		if cand == etag {
			c.w.WriteHeader(http.StatusNotModified)
			return
		}
	}
	h.Set("Content-Type", "application/json; charset=utf-8")
	c.w.WriteHeader(http.StatusOK)
	write(c.w)
}

// ok is the text/plain OK every write endpoint answers.
func (c *call) ok() { c.text(http.StatusOK, "OK") }

// serverError answers a genuine database failure (the only 5xx but busy's 503). A folder change
// the store refuses (store.FolderRefused: a name too long or with control
// characters, a path another folder has, the nesting rules, a merge it cannot
// do, no room for another folder) is client data, never a 5xx: it is logged and
// answered OK with nothing changed, like any other ignored value (a non-2xx
// wedges a client's sync queue), and the client sees the old folders again on
// its next sync.
func (c *call) serverError(what string, err error) {
	if store.FolderRefused(err) {
		c.a.log.Warn("greader: "+what+": folder change refused", "err", err, "path", c.path, "ua", c.r.UserAgent())
		c.ok()
		return
	}
	if errors.Is(err, store.ErrMaintenance) {
		// A search index rebuild owns the writer for up to 45 s. Reader clients
		// retry a 503 (edit-tag and friends are queued and sent again).
		c.a.log.Info("greader: "+what+": deferred by maintenance", "err", err, "path", c.path)
		c.w.Header().Set("Retry-After", strconv.Itoa(int(store.MaintenanceRetryAfter/time.Second)))
		c.text(http.StatusServiceUnavailable, "Service Unavailable")
		return
	}
	store.LogFailure(c.a.log, slog.LevelError, "greader: "+what, err, "path", c.path)
	c.text(http.StatusInternalServerError, "Internal Server Error")
}

// publish sends an SSE event when a hub is attached.
func (a *API) publish(typ string, data any) {
	if a.opt.Events != nil {
		a.opt.Events.Publish(typ, data)
	}
}

// InvalidateAccount drops the cached account snapshot, so a changed API
// password revokes every token on the next request instead of within acctTTL.
func (a *API) InvalidateAccount() {
	a.acctMu.Lock()
	a.acctGen++
	a.acct.Store(nil)
	a.acctMu.Unlock()
}
