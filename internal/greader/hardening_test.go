package greader

import (
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"testing/iotest"

	"github.com/stretchr/testify/require"
)

func allocDelta(f func()) uint64 {
	var a, b runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&a)
	f()
	runtime.ReadMemStats(&b)
	return b.TotalAlloc - a.TotalAlloc
}

func TestPairFloodRejectedCheaply(t *testing.T) {
	h := newHarness(t)
	flood := strings.Repeat("a&", 2<<20) // 4 MiB

	// Unauthenticated: 401 without reading the large body.
	var w *httptest.ResponseRecorder
	d := allocDelta(func() {
		w = h.do(http.MethodPost, base+rd+"edit-tag", flood, map[string]string{"Authorization": ""})
	})
	require.Contains(t, []int{400, 401, 413}, w.Code)
	require.Less(t, d, uint64(4<<20))

	// Authenticated: 400 before any pair is allocated.
	d = allocDelta(func() { w = h.post(rd+"edit-tag", flood) })
	require.Equal(t, 400, w.Code)
	require.Less(t, d, uint64(24<<20), "no per-pair allocation beyond the body itself")

	// ClientLogin body is capped at 64 KiB: the flood is truncated, then the
	// pair count check (or a failed login) answers cheaply.
	d = allocDelta(func() {
		w = h.do(http.MethodPost, base+"/accounts/ClientLogin", flood, map[string]string{"Authorization": ""})
	})
	require.Contains(t, []int{400, 401, 413}, w.Code)
	require.Less(t, d, uint64(2<<20))

	// Over the pair cap in a small body is a 400 too.
	w = h.post(rd+"edit-tag", strings.Repeat("a&", maxPairs+1))
	require.Equal(t, 400, w.Code)
}

// A request without a valid Authorization header has a small limit of parameters, checked before any is parsed.
func TestPairLimitBeforeSignIn(t *testing.T) {
	h := newHarness(t)
	many := strings.Repeat("a&", 19_999)
	form := map[string]string{"Authorization": "", "Content-Type": "application/x-www-form-urlencoded"}
	for _, c := range []struct{ name, path, body string }{
		{"sign-in, address", base + "/accounts/ClientLogin?" + many, "Email=x&Passwd=y"},
		{"sign-in, body", base + "/accounts/ClientLogin", "Email=x&Passwd=y&" + many},
		{"token in the body, address", base + rd + "edit-tag?" + many, "T=x"},
		{"token in the body, body", base + rd + "edit-tag", "T=x&" + many},
	} {
		var code int
		grew := allocDelta(func() { code = h.do(http.MethodPost, c.path, c.body, form).Code })
		require.Equal(t, http.StatusBadRequest, code, c.name)
		require.Less(t, grew, uint64(400<<10), c.name)
	}
}

// An address with too many parameters is refused before the body is read.
func TestManyPairsAreRefusedBeforeTheBody(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	r := httptest.NewRequest(http.MethodPost, base+"/accounts/ClientLogin?"+strings.Repeat("a&", 19_999), unread{t})
	w := httptest.NewRecorder()
	h.api.Front(http.NotFoundHandler()).ServeHTTP(w, r)
	require.Equal(t, http.StatusBadRequest, w.Code)
}

type unread struct{ t *testing.T }

func (u unread) Read([]byte) (int, error) {
	u.t.Error("the body was read")
	return 0, io.EOF
}

// A client that sends its token in the body (T) can send as many ids as fit the body's 64 KiB.
func TestTokenInTheBodyTakesManyIDs(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	id := h.addItem(h.addFeed("https://a.example/f", "A", ""), itemSeed{})
	body := "T=" + h.tok + "&a=user/-/state/com.google/read&i=" + FormatDecimal(id) + strings.Repeat("&i=1798231191535543", 3000)
	w := h.do(http.MethodPost, base+rd+"edit-tag", body, map[string]string{"Authorization": "", "Content-Type": "application/x-www-form-urlencoded"})
	require.Equal(t, http.StatusOK, w.Code)
	require.True(t, isRead(h, id))
}

func TestEditTagManyIDsStillWorks(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	f := h.addFeed("https://a.example/f", "A", "")
	var ids []string
	first := h.addItem(f, itemSeed{})
	for range 999 {
		ids = append(ids, "i=9999999")
	}
	ids = append(ids, "i="+FormatDecimal(first))
	w := h.post(rd+"edit-tag", "T="+h.tok+"&a=user/-/state/com.google/read&"+strings.Join(ids, "&"))
	require.Equal(t, 200, w.Code)
	require.True(t, isRead(h, first))

}

func TestEditTagOverTheIDCapProcessesTheFirstAndReturns200(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	f := h.addFeed("https://a.example/f", "A", "")
	inside := h.addItem(f, itemSeed{})
	beyond := h.addItem(f, itemSeed{})
	body := "T=" + h.tok + "&a=user/-/state/com.google/read&i=" + FormatDecimal(inside) + "&" +
		strings.Repeat("i=1&", maxEditIDs-1) + "i=" + FormatDecimal(beyond)
	w := h.post(rd+"edit-tag", body)
	require.Equal(t, 200, w.Code, "never a 400 for too many ids")
	require.True(t, isRead(h, inside), "the first ids are processed")
	require.False(t, isRead(h, beyond), "ids past the cap are ignored")
}

func TestBodyOverTheReadCapIs413NotATruncatedParse(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	noHdr := map[string]string{"Authorization": ""}
	// T sits past the 64 KiB pre-auth cap: 413, not a 401 (or worse, a parse of
	// whatever fit before the cut).
	pad := strings.Repeat("z=1&", maxLoginBody/4+10)
	w := h.do(http.MethodPost, base+rd+"edit-tag", pad+"T="+h.tok+"&a=user/-/state/com.google/read&i=1", noHdr)
	require.Equal(t, http.StatusRequestEntityTooLarge, w.Code)
	// A header-authenticated body over the 4 MiB cap is refused the same way.
	big := strings.Repeat("z=1&", maxBody/4+10)
	w = h.post(rd+"edit-tag", big+"a=user/-/state/com.google/read&i=1")
	require.Equal(t, http.StatusRequestEntityTooLarge, w.Code)
	// Exactly at the cap is fine.
	w = h.post(rd+"edit-tag", "a=user/-/state/com.google/read&i=1&"+strings.Repeat("z", 1024))
	require.Equal(t, 200, w.Code)
}

// A body that breaks off before its end is not acted on: what is missing may be the rest of an id.
func TestBodyThatBreaksOffChangesNothing(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	for range 12 {
		h.addFeed("https://a.example/"+strings.Repeat("x", q[int](h, "SELECT count(*) FROM feeds")), "A", "")
	}
	n := q[int](h, "SELECT count(*) FROM feeds")
	for _, tc := range []struct{ path, ctype, body string }{
		{"subscription/edit", "application/x-www-form-urlencoded", "ac=unsubscribe&s=feed/1"},
		{"subscription/edit", "multipart/form-data; boundary=x", "--x\r\nContent-Disposition: form-data; name=\"ac\"\r\n\r\nunsubscribe\r\n--x\r\nContent-Disposition: form-data; name=\"s\"\r\n\r\nfeed/1"},
		{"subscription/import", "text/xml", `<opml><body><outline xmlUrl="https://new.example/f"/></body></opml>`},
	} {
		r := httptest.NewRequest(http.MethodPost, base+rd+tc.path, io.MultiReader(strings.NewReader(tc.body), iotest.ErrReader(io.ErrUnexpectedEOF)))
		r.ContentLength = int64(len(tc.body)) + 1 // "feed/12", without its last digit
		r.Header.Set("Content-Type", tc.ctype)
		r.Header.Set("Authorization", "GoogleLogin auth="+h.tok)
		w := httptest.NewRecorder()
		h.h.ServeHTTP(w, r)
		require.Equal(t, http.StatusRequestEntityTooLarge, w.Code, tc.ctype)
		require.Equal(t, n, q[int](h, "SELECT count(*) FROM feeds"), tc.ctype)
	}
}

func TestIconOnlyServesSafeTypes(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	require.NoError(t, execSQL(h, "INSERT INTO settings (key, value) VALUES ('greader.icon_urls', 'true')"))
	noAuth := map[string]string{"Authorization": ""}
	cases := map[string]bool{
		"image/svg+xml": false, "text/html": false, "image/png": true, "image/vnd.microsoft.icon": true,
		"image/webp": true, "image/jpeg": true,
	}
	n := 0
	for ct, served := range cases {
		n++
		f := h.addFeed("https://x"+FormatDecimal(int64(n))+".example/f", "F", "")
		require.NoError(t, execSQL(h, "INSERT INTO feed_icons (feed_id, data, content_type, hash, fetched_at) VALUES (?, x'89504e47', ?, 'hh', 1)", f, ct))
		w := h.do(http.MethodGet, base+"/icon/"+FormatDecimal(f)+"-hh-"+iconMAC(testSecret, f, "hh"), "", noAuth)
		if !served {
			require.Equal(t, 404, w.Code, ct)
			continue
		}
		require.Equal(t, 200, w.Code, ct)
		require.Equal(t, "nosniff", w.Header().Get("X-Content-Type-Options"))
		require.Equal(t, "default-src 'none'; sandbox", w.Header().Get("Content-Security-Policy"))
	}
}

func TestMountPrefixNonReaderPathNeverReachesWebMux(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	for _, p := range []string{"/api/greader.php/other", "/api/greader.php/api/greader.php/x", "//api//greader.php//other"} {
		w := h.do(http.MethodGet, p, "", nil)
		require.Equal(t, 404, w.Code, p)
		require.NotContains(t, w.Body.String(), "fallthrough")
	}
	require.Equal(t, http.StatusTeapot, h.do(http.MethodGet, "/other", "", nil).Code)
}

func TestUnencodedPlusLabelInStreamsAndMarkAll(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	f := h.addFeed("https://a.example/f", "A", "Tech+News")
	it := h.addItem(f, itemSeed{})
	w := h.get(rd + "stream/items/ids?output=json&s=user/-/label/Tech+News")
	require.Equal(t, 200, w.Code)
	require.Contains(t, w.Body.String(), FormatDecimal(it))
	w = h.get(rd + "stream/contents?output=json&s=user/-/label/Tech+News")
	require.Contains(t, w.Body.String(), "Tech+News")
	require.False(t, isRead(h, it))
	h.post(rd+"mark-all-as-read", "T="+h.tok+"&s=user/-/label/Tech+News")
	require.True(t, isRead(h, it))
}
