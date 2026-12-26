package greader

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// heldBody is a request body that arrives once release is closed. reading counts the bodies the server has begun to read.
type heldBody struct {
	io.Reader
	reading *atomic.Int32
	release chan struct{}
	once    sync.Once
}

func (b *heldBody) Read(p []byte) (int, error) {
	b.once.Do(func() { b.reading.Add(1) })
	<-b.release
	return b.Reader.Read(p)
}

// Only a few requests with a large body are read at once, and only so many requests of any kind are at work: the others
// wait for their turn. All of them are answered, and none keeps its place.
func TestFewRequestsAtWorkAtOnce(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	h.addFeed("https://a.example/f", "A", "")
	send := func(n, atOnce int, body string) []int {
		var count atomic.Int32
		release := make(chan struct{})
		var wg sync.WaitGroup
		got := make([]int, n)
		for i := range n {
			wg.Go(func() {
				r := httptest.NewRequest(http.MethodPost, base+rd+"edit-tag", &heldBody{Reader: strings.NewReader(body), reading: &count, release: release})
				r.ContentLength = int64(len(body))
				r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
				r.Header.Set("Authorization", "GoogleLogin auth="+h.tok)
				w := httptest.NewRecorder()
				h.h.ServeHTTP(w, r)
				got[i] = w.Code
			})
		}
		require.Eventually(t, func() bool { return int(count.Load()) >= atOnce }, 10*time.Second, time.Millisecond)
		time.Sleep(50 * time.Millisecond) // one more would come now
		require.Equal(t, atOnce, int(count.Load()), "bodies read at once")
		close(release)
		wg.Wait()
		return got
	}
	// Without a tag nothing is written, so no request waits for the database.
	const edit = "i=1"
	for range 2 { // the second time with the places the first gave back
		large := send(12, maxLargeBodies, edit+"&i="+strings.Repeat("2", 200_000))
		small := send(40, maxAtWork, edit) // small requests do not wait for the places of the large ones
		for _, c := range append(large, small...) {
			require.Equal(t, http.StatusOK, c)
		}
	}
}

// A request that finds no place before its client gives up is told to come back, and changes nothing.
func TestNoPlaceIs503(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	h := newHarness(t, harnessOpts{logger: debugLogger(&buf)})
	f := h.addFeed("https://a.example/f", "A", "")
	id := h.addItem(f, itemSeed{Title: "x"})
	var count atomic.Int32
	release := make(chan struct{})
	var wg sync.WaitGroup
	for range maxAtWork {
		wg.Go(func() {
			r := httptest.NewRequest(http.MethodPost, base+rd+"edit-tag", &heldBody{Reader: strings.NewReader("i=1"), reading: &count, release: release})
			r.ContentLength = 3
			r.Header.Set("Authorization", "GoogleLogin auth="+h.tok)
			h.h.ServeHTTP(httptest.NewRecorder(), r)
		})
	}
	require.Eventually(t, func() bool { return count.Load() == maxAtWork }, 10*time.Second, time.Millisecond)
	body := "a=user/-/state/com.google/read&i=" + FormatDecimal(id)
	r := httptest.NewRequest(http.MethodPost, base+rd+"edit-tag", strings.NewReader("T="+h.tok+"&"+body))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded") // its token is in the body: it does not wait
	w := httptest.NewRecorder()
	h.h.ServeHTTP(w, r)
	close(release)
	wg.Wait()
	require.Equal(t, http.StatusServiceUnavailable, w.Code)
	require.Equal(t, "10", w.Header().Get("Retry-After"))
	require.False(t, isRead(h, id))
	require.Contains(t, buf.String(), "no place came free")
	require.Regexp(t, `"status":503,.*"form_keys":\["T","a","i"\]`, buf.String())
	require.Equal(t, http.StatusOK, h.post(rd+"edit-tag", body).Code)
	require.True(t, isRead(h, id))
}
