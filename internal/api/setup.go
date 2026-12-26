package api

import (
	"context"
	"log/slog"
	"net/http"

	"github.com/WPTK/kipple/internal/auth"
	"github.com/WPTK/kipple/internal/backup"
	"github.com/WPTK/kipple/internal/setup"
	"github.com/WPTK/kipple/internal/store"
)

const maxSetupBody = 4 << 10

// registerSetup mounts the setup routes: the account form and the restore. They
// exist only in a process that started without an account; each handler also
// checks the one-way flag, so once the account exists they answer 404 like any
// unknown /api/ route.
func (s *Server) registerSetup(mux *http.ServeMux) {
	if !s.opt.Setup.Pending() {
		return
	}
	mux.HandleFunc("POST /api/setup/account", s.setupAccount)
	if s.restore != nil {
		mux.HandleFunc("POST /api/setup/restore/upload", s.restoreUpload)
		mux.HandleFunc("POST /api/setup/restore/confirm", s.restoreConfirm)
		mux.HandleFunc("GET /api/setup/restore", s.restoreStatus)
		mux.HandleFunc("DELETE /api/setup/restore", s.restoreCancel)
	}
}

// setupGone answers a setup route once setup has finished (or in a process
// that never was in setup mode) and reports true.
func (s *Server) setupGone(w http.ResponseWriter) bool {
	if s.opt.Setup.Pending() {
		return false
	}
	writeError(w, http.StatusNotFound, "not_found")
	return true
}

// instance is GET /api/instance: the facts the signed-out app needs to pick its
// first screen. No version, no user name. While Kipple has no account it also
// says what the account form can offer from where this browser is: whether
// Cloudflare Access sign-in works here, and whether open mode would (reason is
// the open gate's answer as things are, null when it would let this browser in),
// and where this browser's restore stands (the states of GET /api/setup/restore).
// signed_in says whether this request may use the signed-in API (signedIn: a live session and, in open mode, the
// open gate). The app asks it when it has no session marker, so a browser that is signed out learns that from a 200
// and never sends a request that would answer 401. open_refused is the open gate's reason when the session is live
// but the gate refuses it, null otherwise: the app then shows why, as it does for any signed-in request the gate
// refuses (403 open_refused). Without a live session it stays null, as authed tells an anonymous caller nothing
// about the gate either.
func (s *Server) instance(w http.ResponseWriter, r *http.Request) {
	if s.opt.Setup.Pending() {
		// With no account no session can be live: a session cookie or marker left from before a reset or a restore is
		// dropped here, so the next launch does not ask for the bootstrap (and get a 401) on the strength of it.
		if hasSessionCookie(r) || hasMarker(r) {
			s.clearCookie(w, r)
		}
		restore := backup.RestoreNone
		if s.restore != nil {
			restore = s.restore.Status(restoreKey(r)).State
		}
		snap := s.snapshot(r.Context())
		orNull := func(reason string) any {
			if reason == "" {
				return nil
			}
			return reason
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"setup": true, "auth": nil, "signed_in": false,
			"access": map[string]bool{
				"enabled":  s.reach.Access() != nil,
				"verified": s.reach.Access() != nil && s.accessProof(r) == proofOK,
			},
			"open": map[string]any{
				"reason": orNull(s.gateRefusal(r, snap, false)),
			},
			"restore": restore,
		})
		return
	}
	var authMode any
	acct, ok, err := s.db.Account(r.Context())
	if err != nil {
		s.serverError(w, "instance", err)
		return
	}
	if ok {
		authMode = setup.DisplayMode(acct)
	}
	in, refusal, err := s.signedIn(w, r)
	if err != nil {
		s.serverError(w, "instance", err)
		return
	}
	var refused any
	if refusal != "" {
		refused = refusal
	}
	writeJSON(w, http.StatusOK, map[string]any{"setup": false, "auth": authMode, "signed_in": in && refusal == "", "open_refused": refused})
}

// setupAccount is POST /api/setup/account: creates the one account, if there is
// none yet, and signs the browser in. There is no secret: an unclaimed Kipple is
// "no account row", and whoever inserts that row first (the insert has exactly
// one winner) owns it. The guards are the Host gate (421, in front of every
// handler), same-origin plus X-Kipple-Client, and one claim at a time. Exactly one of password and passwordless ("access" or
// "open"); open needs acknowledge_open and must pass the open gate itself.
func (s *Server) setupAccount(w http.ResponseWriter, r *http.Request) {
	if s.setupGone(w) {
		return
	}
	if !s.sameOrigin(r) {
		writeError(w, http.StatusForbidden, "origin")
		return
	}
	var body struct {
		Username        string  `json:"username"`
		Password        *string `json:"password"`
		Passwordless    *string `json:"passwordless"`
		AcknowledgeOpen bool    `json:"acknowledge_open"`
	}
	if !decodeJSON(w, r, &body, maxSetupBody, false) {
		return
	}
	if !setup.ValidUsername(body.Username) {
		writeErrorMsg(w, http.StatusBadRequest, "bad_username", "the user name must be 1 to 64 characters of A-Z a-z 0-9 . _ -")
		return
	}
	if (body.Password != nil) == (body.Passwordless != nil) {
		writeErrorMsg(w, http.StatusBadRequest, "bad_request", `send exactly one of "password" or "passwordless"`)
		return
	}
	na := setup.NewAccount{Username: body.Username, AuthMode: store.AuthStandard, CreatedVia: store.CreatedViaWizard}
	switch {
	case body.Password != nil:
		if err := setup.CheckPassword("the password", *body.Password, auth.MinPasswordLen); err != nil {
			writeErrorMsg(w, http.StatusBadRequest, "bad_new_password", err.Error())
			return
		}
		na.Password = *body.Password
	case *body.Passwordless == "open":
		if !body.AcknowledgeOpen {
			writeErrorMsg(w, http.StatusBadRequest, "ack_required", "confirm that anyone who can reach this address can read and change everything")
			return
		}
		if reason := s.gateRefusal(r, s.snapshot(r.Context()), true); reason != "" {
			writeOpenRefused(w, reason)
			return
		}
		na.AuthMode = store.AuthOpen
	case *body.Passwordless == "access":
		// Same rule as design §7.0: an Access-only account is created only by
		// someone for whom Access sign-in demonstrably works on this request.
		switch s.accessProof(r) {
		case proofOK:
		case proofUnavailable:
			w.Header().Set("Retry-After", "5")
			writeErrorMsg(w, http.StatusServiceUnavailable, "access_unavailable",
				"the Cloudflare Access signing keys cannot be loaded right now; try again shortly")
			return
		default:
			writeErrorMsg(w, http.StatusForbidden, "access_required",
				"no password with Cloudflare Access needs Access configured and Kipple opened through it: create the account with a password, set up Cloudflare Access in Settings, then remove the password")
			return
		}
	default:
		writeErrorMsg(w, http.StatusBadRequest, "bad_request", `passwordless must be "access" or "open"`)
		return
	}
	// One claim is hashed and inserted at a time: the hash is the expensive part,
	// so a flood of claims costs one hash, not one per request: the first
	// creates the account and every claim queued behind it finds setup over and
	// answers 409 at once. No per-address counting (behind a shared gateway that
	// would lock the owner out, #156).
	select {
	case s.setupSlot <- struct{}{}:
		defer func() { <-s.setupSlot }()
	case <-r.Context().Done():
		return // the client went away; nobody reads an answer
	}
	if !s.opt.Setup.Pending() { // the slot's previous holder won
		writeErrorMsg(w, http.StatusConflict, "already_set_up", "Kipple was set up a moment ago; sign in instead")
		return
	}
	if s.restore != nil && s.restore.State() == backup.RestoreConfirmed {
		s.writeRestoreError(w, "setup", backup.ErrRestorePending)
		return
	}
	created, acct, err := setup.CreateAccount(r.Context(), s.db, na)
	if err != nil || !created {
		// Whatever happened, a row that exists ends setup mode here and now: a
		// lost race, or an error reported after the insert committed.
		if a, ok, rerr := s.db.Account(context.WithoutCancel(r.Context())); rerr == nil && ok {
			s.finishSetup(r.Context(), a)
		}
		if err != nil {
			s.serverError(w, "setup: create account", err)
			return
		}
		// Lost the race to another claimer: no session; the SPA reloads into sign-in.
		writeErrorMsg(w, http.StatusConflict, "already_set_up", "Kipple was set up a moment ago; sign in instead")
		return
	}
	s.finishSetup(r.Context(), acct)
	mode := setup.DisplayMode(acct)
	s.log.Info("account created", "username", acct.Username, "reader_api", false,
		"created_via", store.CreatedViaWizard, "auth_mode", mode, "client", s.clientIP(r))
	if !s.startSession(w, r, acct) {
		return
	}
	writeJSON(w, http.StatusCreated, map[string]string{"username": acct.Username, "auth_mode": mode})
}

// finishSetup leaves setup mode once the account row exists: the flag flips (and
// the background work starts), and every cache that keyed on "no account" is
// dropped.
func (s *Server) finishSetup(ctx context.Context, acct store.Account) {
	s.opt.Setup.Finish()
	if s.restore != nil {
		s.restore.Drop() // an upload waiting for a confirm can no longer be restored
	}
	s.verifier.SetSecret([]byte(acct.Secret))
	s.verifier.ClearMemo()
	if s.opt.OnAPIPasswordChange != nil {
		s.opt.OnAPIPasswordChange()
	}
	s.noteMode(ctx, func(sn *modeSnapshot) {
		sn.mode = acct.AuthMode
	})
}

// startSession mints a fresh session and sets its cookie, or answers the error
// and reports false. proven is the account the sign-in was checked against.
func (s *Server) startSession(w http.ResponseWriter, r *http.Request, proven store.Account) bool {
	val, err := newCookieValue()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal")
		return false
	}
	now := s.now()
	err = s.db.CreateSession(r.Context(), proven, sessionID(val), now.Unix(), now.Add(sessionTTL).Unix(), r.UserAgent(), s.clientIP(r))
	if err != nil {
		s.serverError(w, "create session", err) // 503 maintenance during a search-index rebuild
		return false
	}
	// Every session the browser held a cookie for ends, the one under this scheme's name too: the new cookie replaces
	// it in the browser, so its row would be stranded for 90 days. After the new session exists, so a failed
	// CreateSession leaves the browser as it was. A failure here costs nothing: the sign-in has worked, and the rows
	// expire.
	if err := s.endHeldSessions(r); err != nil {
		store.LogFailure(s.log, slog.LevelWarn, "api: end previous sessions", err)
	}
	s.setCookie(w, r, val)
	return true
}

// authOpen is POST /api/auth/open: in open mode, a request that passes the open
// gate gets a session, exactly like a sign-in. Not counted against the login
// lockout: there is nothing to guess.
func (s *Server) authOpen(w http.ResponseWriter, r *http.Request) {
	if !s.sameOrigin(r) {
		writeError(w, http.StatusForbidden, "origin")
		return
	}
	acct, ok, err := s.db.Account(r.Context())
	if err != nil {
		s.serverError(w, "auth open", err)
		return
	}
	if !ok {
		writeErrorMsg(w, http.StatusConflict, "setup_required", "Kipple has no account yet; create it first")
		return
	}
	if acct.AuthMode != store.AuthOpen {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	if reason := s.signInRefusal(r); reason != "" {
		writeOpenRefused(w, reason)
		return
	}
	if !s.startSession(w, r, acct) {
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	w.WriteHeader(http.StatusNoContent)
}

// onboardingComplete is POST /api/onboarding/complete ("Finish" and "Skip for
// now"): idempotent.
func (s *Server) onboardingComplete(w http.ResponseWriter, r *http.Request) {
	if err := s.db.CompleteOnboarding(r.Context()); err != nil {
		s.serverError(w, "onboarding complete", err)
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	w.WriteHeader(http.StatusNoContent)
}
