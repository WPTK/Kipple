package api

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/store"
)

// A session id in the database is the hash of the cookie value, so a copy of the
// database (a backup, a leaked file) holds nothing a browser can present, and the
// cookie value is unguessable and never reused: every sign-in mints a new one,
// whatever cookie the browser already carried.
func TestSessionCookieValueIsNeverStoredOrReused(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	a, b := h.login(), h.login()
	require.NotEqual(t, a.Value, b.Value)
	require.GreaterOrEqual(t, len(a.Value), 43, "256 bits, base64url")

	sum := sha256.Sum256([]byte(a.Value))
	require.Equal(t, 1, h.count("SELECT count(*) FROM sessions WHERE id = ?", hex.EncodeToString(sum[:])))
	require.Zero(t, h.count("SELECT count(*) FROM sessions WHERE id = ? OR id = ?", a.Value, b.Value), "the cookie value itself is not a row id")

	// Session fixation: a cookie value an attacker planted is not a session, and signing in
	// while carrying it issues a different value; the planted one stays worthless.
	planted := &http.Cookie{Name: cookieName, Value: "attacker-chosen-value"}
	code, _, _ := h.api(planted, "GET", "/api/status", "")
	require.Equal(t, http.StatusUnauthorized, code)
	rec := h.do("POST", "/api/auth/login", loginBody(testPass), withCookie(planted))
	require.Equal(t, http.StatusNoContent, rec.Code)
	for _, c := range rec.Result().Cookies() {
		require.NotEqual(t, planted.Value, c.Value)
	}
	code, _, _ = h.api(planted, "GET", "/api/status", "")
	require.Equal(t, http.StatusUnauthorized, code, "the planted value never becomes valid")
}

// Logout deletes the server-side row, not just the browser's cookie: replaying the
// old cookie fails, and signing out one browser leaves the others signed in.
func TestLogoutDeletesTheServerSideSession(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	a, b := h.login(), h.login()
	require.Equal(t, 2, h.count("SELECT count(*) FROM sessions"))

	rec := h.do("POST", "/api/auth/logout", "", withCookie(a))
	require.Equal(t, http.StatusNoContent, rec.Code)
	sum := sha256.Sum256([]byte(a.Value))
	require.Zero(t, h.count("SELECT count(*) FROM sessions WHERE id = ?", hex.EncodeToString(sum[:])), "the row is gone")
	require.Equal(t, 1, h.count("SELECT count(*) FROM sessions"), "the other browser's session is untouched")

	code, _, _ := h.api(a, "GET", "/api/status", "") // a captured copy of the cookie
	require.Equal(t, http.StatusUnauthorized, code)
	code, _, _ = h.api(b, "GET", "/api/status", "")
	require.Equal(t, http.StatusOK, code)

	// Replaying the logout with the dead cookie needs a session like any other call and changes nothing.
	require.Equal(t, http.StatusUnauthorized, h.do("POST", "/api/auth/logout", "", withCookie(a)).Code)
	require.Equal(t, 1, h.count("SELECT count(*) FROM sessions"))
}

// A logout whose session row could not be deleted says so and keeps the cookie: clearing
// it would report a sign-out while a copy of the cookie still works.
func TestLogoutThatCannotDeleteTheSessionFailsAndKeepsTheCookie(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	a := h.login()
	h.exec(`CREATE TRIGGER stop_logout BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'boom'); END`)

	rec := h.do("POST", "/api/auth/logout", "", withCookie(a))
	require.Equal(t, http.StatusInternalServerError, rec.Code)
	for _, c := range rec.Result().Cookies() {
		require.Positive(t, c.MaxAge, "no cookie is cleared: %s", c.Name)
	}
	code, _, _ := h.api(a, "GET", "/api/status", "")
	require.Equal(t, http.StatusOK, code, "still signed in, so the sign-out can be tried again")
}

// A session that is not used for the whole 90 days expires, and one that is used
// slides forward from the use.
func TestSessionExpiresAfterNinetyIdleDaysAndSlidesWithUse(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	idle, busy := h.login(), h.login()

	h.clk.Advance(60 * 24 * time.Hour)
	code, _, rec := h.api(busy, "GET", "/api/status", "")
	require.Equal(t, http.StatusOK, code)
	var renewed *http.Cookie
	for _, c := range rec.Result().Cookies() {
		if c.Name == cookieName {
			renewed = c
		}
	}
	require.NotNil(t, renewed, "a use after an hour re-issues the cookie with a fresh Max-Age")
	require.Equal(t, int(sessionTTL/time.Second), renewed.MaxAge)

	h.clk.Advance(31 * 24 * time.Hour) // day 91 since login
	code, _, _ = h.api(idle, "GET", "/api/status", "")
	require.Equal(t, http.StatusUnauthorized, code, "unused for 91 days")
	code, _, _ = h.api(busy, "GET", "/api/status", "")
	require.Equal(t, http.StatusOK, code, "used at day 60, so valid until day 150")
}

// whenRead runs do before the first byte of a request's body is read: the request is admitted by then.
type whenRead struct {
	io.Reader
	do func()
}

func (b *whenRead) Read(p []byte) (int, error) {
	if b.do != nil {
		b.do()
		b.do = nil
	}
	return b.Reader.Read(p)
}

// A change is stored only for a session that still exists when it is written: not for one that a new password has ended,
// nor for one whose cookie goes by another name since the public URL changed.
func TestAChangeIsStoredOnlyForASessionThatStillExists(t *testing.T) {
	t.Parallel()
	newPassword := func(h *setupHarness, _ *http.Cookie) {
		other := cookieNamed(h.req("POST", "/api/auth/open", ""), cookieName)
		require.Equal(t, http.StatusNoContent, h.req("POST", "/api/account/password", `{"new":"a web password"}`, withCookies(other)).Code)
	}
	newAddress := func(h *setupHarness, sess *http.Cookie) {
		require.Equal(t, http.StatusOK, h.req("PATCH", "/api/settings", `{"server.public_url":"https://`+setupHost+`"}`, withCookies(sess)).Code)
	}
	for _, c := range []struct {
		method, path, body string
		meanwhile          func(*setupHarness, *http.Cookie)
	}{
		{"PATCH", "/api/settings", `{"server.public_url":"http://nas.example.net:1919"}`, newPassword},
		{"POST", "/api/account/api-password", `{"new":"an app password for sync"}`, newAddress},
		{"POST", "/api/account/password", `{"new":"another web password"}`, newAddress},
	} {
		h := newSetupHarness(t)
		sess := h.openAccount(nil)
		stored := func() (store.Account, store.Security) {
			a, _, err := h.db.Account(context.Background())
			require.NoError(t, err)
			s, err := h.db.SecuritySettings(context.Background())
			require.NoError(t, err)
			return a, s
		}
		var account store.Account
		var security store.Security
		rec := h.req(c.method, c.path, "", withCookies(sess), func(r *http.Request) {
			r.ContentLength = int64(len(c.body))
			r.Body = io.NopCloser(&whenRead{strings.NewReader(c.body), func() {
				c.meanwhile(h, sess)
				account, security = stored()
			}})
		})
		require.Equal(t, http.StatusUnauthorized, rec.Code, c.path)
		a, s := stored()
		require.Equal(t, account, a, c.path)
		require.Equal(t, security, s, c.path)
	}
}

// "Make default" reads no body: here the session ends while the request registers its device.
func TestMakeDefaultIsStoredOnlyForASessionThatStillExists(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	h.exec("CREATE TRIGGER sign_out AFTER INSERT ON devices BEGIN DELETE FROM sessions; END")
	code, out, _ := h.api(c, "POST", "/api/device/make-default", "")
	require.Equal(t, http.StatusUnauthorized, code)
	require.Equal(t, "auth", out["error"])
	require.Zero(t, h.count("SELECT count(*) FROM settings WHERE key = 'ui.device_defaults'"))
}
