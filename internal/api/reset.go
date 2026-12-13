package api

import (
	"errors"
	"net/http"
	"strings"

	"github.com/WPTK/kipple/internal/backup"
)

// Reset (docs/design.md §2.6): Settings can return Kipple to setup mode. It is
// a restore of a freshly created database that keeps the server settings: the
// next start moves the library into backup/pre-restore-<ts>/ and begins empty.
// In setup mode the routes answer 401 (there is no session).

// resetPhrase is what the person types to confirm.
const resetPhrase = "reset kipple"

// resetInfo is GET /api/reset. Kipple no longer creates an account from the environment, so the answer is
// always false. shortcut: the route stays for the web app of this layer; the next layer removes both.
func (s *Server) resetInfo(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]bool{"env_account": false})
}

// resetKipple is POST /api/reset {"password", "phrase"}:
// the current password is proved exactly as the account password change does
// (an account without one proves itself the same way it does there), the phrase
// must be typed, then the marker is written, the answer is 202 and Kipple stops
// so the next start applies it.
func (s *Server) resetKipple(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Password string `json:"password"`
		Phrase   string `json:"phrase"`
	}
	if !decodeBody(w, r, &body, false) {
		return
	}
	if !strings.EqualFold(strings.TrimSpace(body.Phrase), resetPhrase) {
		writeErrorMsg(w, http.StatusBadRequest, "bad_phrase", `Type "`+resetPhrase+`" to confirm.`)
		return
	}
	if backup.MarkerPending(s.opt.DataDir) {
		s.writeRestoreError(w, "reset", backup.ErrRestorePending)
		return
	}
	if _, ok := s.checkCurrent(w, r, body.Password, false); !ok {
		return
	}
	acct, exists, err := s.db.Account(r.Context())
	if err != nil || !exists {
		if err == nil {
			err = errors.New("no account row")
		}
		s.serverError(w, "reset: load account", err)
		return
	}
	if err := backup.StageReset(r.Context(), s.opt.DataDir, s.db.Reader(), s.opt.Version, acct.Username, s.now()); err != nil {
		s.writeRestoreError(w, "reset", err)
		return
	}
	s.log.Info("reset confirmed; restarting to apply it", "username", acct.Username, "client", s.clientIP(r))
	writeJSON(w, http.StatusAccepted, map[string]any{"restarting": true, "estimate_seconds": resetEstimateSeconds})
	_ = http.NewResponseController(w).Flush()
	if s.opt.Restart != nil {
		s.opt.Restart()
	}
}

// resetEstimateSeconds is how long the restart takes: the shutdown and a move
// of files within one volume. The same floor as a restore's estimate.
const resetEstimateSeconds = 30
