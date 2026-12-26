package greader

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/auth"
)

func login(h *harness, email, pass string) (int, string) {
	w := h.do(http.MethodPost, base+"/accounts/ClientLogin", "Email="+email+"&Passwd="+pass, map[string]string{"Authorization": ""})
	return w.Code, w.Body.String()
}

func TestClientLoginSuccessShape(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	code, body := login(h, "OWNER", testPass) // Email is case-insensitive
	require.Equal(t, 200, code)
	require.Equal(t, "SID="+h.tok+"\nLSID=null\nAuth="+h.tok+"\n", body)
	// Some clients split every line on '=' and need exactly two parts.
	for line := range strings.SplitSeq(strings.TrimSpace(body), "\n") {
		require.Len(t, strings.Split(line, "="), 2, line)
	}
	require.Regexp(t, `^owner/[0-9a-f]{64}$`, h.tok)

	w := h.do(http.MethodGet, base+"/accounts/ClientLogin?Email=owner&Passwd="+testPass+"&output=json", "", map[string]string{"Authorization": ""})
	require.Equal(t, 200, w.Code)
	require.JSONEq(t, `{"SID":"`+h.tok+`","LSID":null,"Auth":"`+h.tok+`"}`, w.Body.String())
}

func TestClientLoginFailure(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	for _, c := range [][2]string{{"owner", "wrong"}, {"mallory", testPass}, {"owner", ""}} {
		w := h.do(http.MethodPost, base+"/accounts/ClientLogin", "Email="+c[0]+"&Passwd="+c[1], nil)
		require.Equal(t, 401, w.Code, c)
		require.Equal(t, "Error=BadAuthentication\n", w.Body.String())
		require.Equal(t, "true", w.Header().Get("Google-Bad-Token"))
		require.Equal(t, "true", w.Header().Get("X-Reader-Google-Bad-Token"))
		require.Contains(t, w.Header().Get("Content-Type"), "text/plain")
	}
}

func TestClientLoginDisabledAPI(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{noAPIPassword: true})
	code, _ := login(h, "owner", testPass)
	require.Equal(t, 401, code)
	require.Equal(t, int32(0), h.checks.Load(), "no hashing when the API is disabled")
	w := h.get(rd + "token")
	require.Equal(t, 401, w.Code)
}

func TestAuthMatrix(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	bad := func(w interface{ Result() *http.Response }, msg string) {
		t.Helper()
		res := w.Result()
		require.Equal(t, 401, res.StatusCode, msg)
		require.Equal(t, "true", res.Header.Get("X-Reader-Google-Bad-Token"), msg)
		require.Equal(t, "true", res.Header.Get("Google-Bad-Token"), msg)
	}
	bad(h.do(http.MethodGet, base+rd+"token", "", map[string]string{"Authorization": ""}), "no header")
	bad(h.do(http.MethodGet, base+rd+"token", "", map[string]string{"Authorization": "GoogleLogin auth=owner/deadbeef"}), "wrong token")
	bad(h.do(http.MethodGet, base+rd+"token", "", map[string]string{"Authorization": "GoogleLogin auth=" + h.tok + " extra"}), "three fields")
	bad(h.do(http.MethodGet, base+rd+"token", "", map[string]string{"Authorization": "Bearer " + h.tok}), "wrong scheme")
	bad(h.do(http.MethodGet, base+rd+"token", "", map[string]string{"Authorization": "", "Cookie": "kipple_session=abc"}), "cookie only")
	// A GET never authenticates with T.
	bad(h.do(http.MethodGet, base+rd+"token?T="+h.tok, "", map[string]string{"Authorization": ""}), "GET with T")

	w := h.get(rd + "token")
	require.Equal(t, 200, w.Code)
	require.Equal(t, h.tok+"\n", w.Body.String())
	require.Contains(t, w.Header().Get("Content-Type"), "text/plain")

	w = h.get(rd + "user-info?output=json")
	require.Equal(t, 200, w.Code)
	require.JSONEq(t, `{"userId":"1","userName":"owner","userProfileId":"1","userEmail":"owner"}`, w.Body.String())
	w = h.get(rd + "user-info") // Reader API clients call it without output
	require.Equal(t, 200, w.Code)
}

func TestWriteTokenRules(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	h.api.routes["echo-write"] = route{post: true, h: func(c *call) { c.ok() }}
	noHdr := map[string]string{"Authorization": ""}
	cases := []struct {
		name string
		body string
		hdr  map[string]string
		want int
	}{
		{"header only", "i=1", nil, 200},
		{"header + T=token", "T=" + h.tok + "&i=1", nil, 200},
		{"header + T=x (older client)", "T=x&i=1", nil, 200},
		{"header + empty T", "T=&i=1", nil, 200},
		{"header + stale T", "T=old&i=1", nil, 401},
		{"no header + T=token", "T=" + h.tok + "&i=1", noHdr, 200},
		{"no header + T=x", "T=x&i=1", noHdr, 401},
		{"no header + no T", "i=1", noHdr, 401},
		{"no header + wrong T", "T=owner/00&i=1", noHdr, 401},
	}
	for _, c := range cases {
		w := h.do(http.MethodPost, base+rd+"echo-write", c.body, c.hdr)
		require.Equal(t, c.want, w.Code, c.name)
		if c.want == 401 {
			require.Equal(t, "true", w.Header().Get("Google-Bad-Token"), c.name)
		}
	}
	// T in the query string counts too.
	w := h.do(http.MethodPost, base+rd+"echo-write?T="+h.tok, "i=1", noHdr)
	require.Equal(t, 200, w.Code)
}

// Over budget, attempts are paced, not refused: after 5 failures each further
// attempt waits 2 s (here the fake clock advances instead) and is then verified,
// so the right password is never answered 401 unchecked. Never a 429.
func TestClientLoginOverBudgetPacesButVerifies(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	for range 5 {
		code, body := login(h, "owner", "wrong")
		require.Equal(t, 401, code)
		require.Equal(t, "Error=BadAuthentication\n", body)
	}
	require.Zero(t, h.paced.Load(), "inside the budget nothing waits")
	require.Equal(t, int32(5), h.checks.Load())
	for range 5 {
		code, _ := login(h, "owner", "wrong")
		require.Equal(t, 401, code)
	}
	require.Equal(t, int32(5), h.paced.Load(), "each over-budget attempt waited out the delay")
	require.Equal(t, int32(10), h.checks.Load(), "and was verified")

	// The right password after a restart (nothing remembered) while over budget.
	h.api.ver.ClearMemo()
	code, _ := login(h, "owner", testPass)
	require.Equal(t, 200, code, "the correct password is verified, not refused")
	require.Equal(t, int32(11), h.checks.Load())
	require.Zero(t, h.api.fails.Count("192.0.2.10"), "a verified success clears the client")

	// The remembered password needs no hashing; it still takes its turn like any attempt.
	for range 6 {
		login(h, "owner", "wrong")
	}
	paced, checks := h.paced.Load(), h.checks.Load()
	code, _ = login(h, "owner", testPass)
	require.Equal(t, 200, code, "a memo hit succeeds when its turn comes")
	require.Greater(t, h.paced.Load(), paced, "and waits for it over budget")
	require.Equal(t, checks, h.checks.Load(), "without hashing")
}

// A guess is compared with the remembered success only after the attempt was admitted: an
// attempt the pacing gate refuses is not tested at all, so the right password is answered
// like any other refused attempt and the wait limits how fast guesses can be made.
func TestClientLoginRefusedAttemptIsNotComparedWithRememberedPassword(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	code, _ := login(h, "owner", testPass) // remembers the password
	require.Equal(t, 200, code)
	h.api.fails.SetMaxWait(10 * time.Second)
	const ip = "192.0.2.10"
	for range 30 {
		if h.api.fails.Wait(ip) > 10*time.Second {
			break
		}
		login(h, "owner", "wrong")
	}
	require.Greater(t, h.api.fails.Wait(ip), 10*time.Second, "the address is past the longest wait")
	checks := h.checks.Load()
	code, body := login(h, "owner", testPass)
	require.Equal(t, 401, code, "the attempt could not start, so it is refused unchecked")
	require.Equal(t, "Error=BadAuthentication\n", body)
	require.Equal(t, checks, h.checks.Load())
}

// A remembered success must not reset the budget of an address it shares with
// someone guessing (carrier NAT).
func TestClientLoginRememberedSuccessKeepsFailureCount(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	code, _ := login(h, "owner", testPass)
	require.Equal(t, 200, code)
	for range 5 {
		login(h, "owner", "guess")
	}
	require.Equal(t, 5, h.api.fails.Count("192.0.2.10"))
	code, _ = login(h, "owner", testPass) // remembered
	require.Equal(t, 200, code)
	require.Equal(t, 5, h.api.fails.Count("192.0.2.10"), "the guesser's failures still count")
}

// One attempt per client hashes at a time; a second one from the same client
// (or the same IPv6 /64), such as a retry of a slow login, waits for the first
// and is then verified instead of failing.
func TestClientLoginConcurrentAttemptWaitsForTheFirst(t *testing.T) {
	t.Parallel()
	release := make(chan struct{})
	started := make(chan string, 4)
	var cur, peak atomic.Int32
	h := newHarness(t)
	h.api.ver = auth.NewVerifier([]byte(testSecret), auth.VerifierOptions{Wait: 5 * time.Second, Check: func(pw, phc string) bool {
		n := cur.Add(1)
		if n > peak.Load() {
			peak.Store(n)
		}
		started <- pw
		<-release
		cur.Add(-1)
		return pw == testPass
	}})
	send := func(remote, pass string) int {
		return h.doFrom(remote, http.MethodPost, base+"/accounts/ClientLogin", "Email=owner&Passwd="+pass, map[string]string{"Authorization": ""}).Code
	}
	first := make(chan int, 1)
	go func() { first <- send("[2001:db8:1:2::1]:1000", "slow") }()
	require.Equal(t, "slow", <-started)

	second := make(chan int, 1)
	go func() { second <- send("[2001:db8:1:2:ffff::9]:1001", testPass) }() // same /64
	select {
	case c := <-second:
		t.Fatalf("second attempt answered %d while the first was in flight; it must wait", c)
	case <-time.After(50 * time.Millisecond):
	}
	release <- struct{}{} // finish the first
	require.Equal(t, 401, <-first)
	require.Equal(t, testPass, <-started, "the waiting attempt then runs")
	release <- struct{}{}
	require.Equal(t, 200, <-second, "and its correct password is accepted")
	require.EqualValues(t, 1, peak.Load(), "never two hashes for one client")
	require.Zero(t, h.api.fails.Count("2001:db8:1:2::1"), "the wrong password counted, then the right one cleared it")
}

func TestClientLoginIPv6BudgetIsPer64(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	for i := range 20 {
		remote := "[2001:db8:0:7:" + strconv.Itoa(i+1) + "::1]:443"
		require.Equal(t, 401, h.doFrom(remote, http.MethodPost, base+"/accounts/ClientLogin", "Email=owner&Passwd=wrong", map[string]string{"Authorization": ""}).Code)
	}
	require.Equal(t, 20, h.api.fails.Count("2001:db8:0:7::1"), "rotating addresses inside one /64 shares one budget")
	require.Equal(t, int32(15), h.paced.Load(), "so attempts 6..20 were paced")
}

func TestMemoizedLoginSkipsHashing(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	for range 5 {
		code, _ := login(h, "owner", testPass)
		require.Equal(t, 200, code)
	}
	require.Equal(t, int32(1), h.checks.Load(), "only the first login hashes")
}

func TestConcurrentWrongLoginsRunOneHashAtATime(t *testing.T) {
	t.Parallel()
	var cur, peak, total atomic.Int32
	ver := auth.NewVerifier([]byte(testSecret), auth.VerifierOptions{Wait: 30 * time.Second, Check: func(pw, phc string) bool {
		n := cur.Add(1)
		for {
			p := peak.Load()
			if n <= p || peak.CompareAndSwap(p, n) {
				break
			}
		}
		total.Add(1)
		time.Sleep(2 * time.Millisecond)
		cur.Add(-1)
		return false
	}})
	h := newHarness(t)
	h.api.ver = ver
	var wg sync.WaitGroup
	for i := range 50 {
		wg.Go(func() {
			// distinct clients: one client has only one attempt in flight
			remote := "198.51.100." + strconv.Itoa(i+1) + ":1"
			w := h.doFrom(remote, http.MethodPost, base+"/accounts/ClientLogin", "Email=owner&Passwd=wrong", map[string]string{"Authorization": ""})
			require.Equal(t, 401, w.Code)
		})
	}
	wg.Wait()
	require.Equal(t, int32(1), peak.Load())
	require.Equal(t, int32(50), total.Load())
}

func TestVerifierSemaphoreWaitIsBounded(t *testing.T) {
	t.Parallel()
	release := make(chan struct{})
	held := make(chan struct{})
	v := auth.NewVerifier([]byte("k"), auth.VerifierOptions{Wait: 20 * time.Millisecond, Check: func(pw, phc string) bool {
		held <- struct{}{} // only the caller holding the slot reaches here
		<-release
		return true
	}})
	done := make(chan bool)
	go func() { done <- v.Verify(context.Background(), "api", "a", "h") }()
	<-held // the slot is certainly taken
	require.False(t, v.Verify(context.Background(), "api", "b", "h"), "second caller gives up after the wait")
	close(release)
	require.True(t, <-done)
}

// Every Reader API client is the same: whatever its User-Agent, an authenticated call moves the one
// last-seen time, at most once a minute; an unauthenticated call does not.
func TestLastSeenIsOneTimeForEveryClient(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	require.True(t, h.api.LastSeen().IsZero(), "no call yet")
	h.do(http.MethodGet, base+rd+"token", "", map[string]string{"Authorization": ""})
	require.True(t, h.api.LastSeen().IsZero(), "an unauthenticated call is not a client seen")

	h.do(http.MethodGet, base+rd+"token", "", map[string]string{"User-Agent": "SyncApp/5.0 CFNetwork"})
	first := h.api.LastSeen()
	require.Equal(t, h.clk.Now().Unix(), first.Unix())
	h.clk.Advance(20 * time.Second)
	h.do(http.MethodGet, base+rd+"token", "", map[string]string{"User-Agent": "curl/8"})
	require.Equal(t, first, h.api.LastSeen(), "updated at most once a minute, whichever client calls")
	h.clk.Advance(50 * time.Second)
	h.do(http.MethodGet, base+rd+"token", "", map[string]string{"User-Agent": "OtherReader/2"})
	require.True(t, h.api.LastSeen().After(first))
}

func TestClientLoginBusyHashingSlotIs401WithoutFailureOrRetryAfter(t *testing.T) {
	t.Parallel()
	release := make(chan struct{})
	started := make(chan struct{}, 1)
	h := newHarness(t)
	h.api.ver = auth.NewVerifier([]byte(testSecret), auth.VerifierOptions{Wait: 20 * time.Millisecond, Check: func(pw, phc string) bool {
		started <- struct{}{}
		<-release
		return false
	}})
	done := make(chan struct{})
	go func() { defer close(done); login(h, "owner", "first") }()
	<-started // the only hashing slot is now held

	// another client, so it reaches the (held) hashing slot
	w := h.doFrom("192.0.2.99:1", http.MethodPost, base+"/accounts/ClientLogin", "Email=owner&Passwd=second", map[string]string{"Authorization": ""})
	require.Equal(t, http.StatusUnauthorized, w.Code, "design 6.3: a busy slot is a 401")
	require.Equal(t, "Error=BadAuthentication\n", w.Body.String())
	require.Empty(t, w.Header().Get("Retry-After"))
	require.Equal(t, "true", w.Header().Get("Google-Bad-Token"))
	require.Zero(t, h.api.fails.Count("192.0.2.99"), "busy is not a failure")
	close(release)
	<-done
}

// A snapshot read before InvalidateAccount must not be cached after it, or the
// old token would keep working until the TTL expires.
func TestInvalidateAccountDuringInflightLoad(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	ctx := context.Background()
	h.api.afterAcctRead = func() {
		// The password changes and is invalidated while the load is in flight.
		h.api.afterAcctRead = nil
		require.NoError(t, h.db.SetAPIPasswordHash(ctx, "new-hash", ""))
		h.api.InvalidateAccount()
	}
	_, err := h.api.account(ctx) // read the old row, then lost the race
	require.NoError(t, err)

	s, err := h.api.account(ctx)
	require.NoError(t, err)
	require.Equal(t, "new-hash", s.hash, "stale snapshot was cached across InvalidateAccount")
	require.NotEqual(t, h.tok, s.token)
}
