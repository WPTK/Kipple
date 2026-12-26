package greader

import (
	"bytes"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/require"
)

func debugLogger(buf *bytes.Buffer) *slog.Logger {
	return slog.New(slog.NewJSONHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
}

func TestRequestLogKeysOnlyByDefault(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	h := newHarness(t, harnessOpts{logger: debugLogger(&buf)})
	h.api.routes["echo-write"] = route{post: true, h: func(c *call) { c.ok() }}
	login(h, "owner", testPass)
	h.do(http.MethodPost, base+rd+"echo-write?client=x", "T="+h.tok+"&i=SECRETID&a=user/-/state/com.google/read", map[string]string{"User-Agent": "ClientX/5"})

	out := buf.String()
	require.Contains(t, out, `"msg":"greader request"`)
	require.Contains(t, out, `"form_keys":["T","a","i"]`)
	require.Contains(t, out, `"query_keys":["client"]`)
	require.Contains(t, out, `"ua":"ClientX/5"`)
	require.Contains(t, out, `"status":200`)
	require.Contains(t, out, `"duration_ms"`)
	require.NotContains(t, out, testPass, "password never logged")
	require.NotContains(t, out, h.tok, "token never logged")
	require.NotContains(t, out, "SECRETID", "values are not logged without server.log_reader_forms")
	require.NotContains(t, out, "form_values")
}

func TestRequestLogFormValuesGatedAndRedacted(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	h := newHarness(t, harnessOpts{logger: debugLogger(&buf), logForms: func() bool { return true }})
	h.api.routes["echo-write"] = route{post: true, h: func(c *call) { c.ok() }}
	login(h, "owner", testPass)
	h.do(http.MethodPost, base+rd+"echo-write", "T="+h.tok+"&i=VISIBLEID&a=user/-/state/com.google/read", nil)

	out := buf.String()
	require.Contains(t, out, "VISIBLEID")
	require.Contains(t, out, "[redacted]")
	require.NotContains(t, out, testPass)
	require.NotContains(t, out, h.tok)
}

func TestNoRequestLogAtInfoLevel(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	h := newHarness(t, harnessOpts{logger: slog.New(slog.NewJSONHandler(&buf, &slog.HandlerOptions{Level: slog.LevelInfo}))})
	h.get(rd + "token")
	require.NotContains(t, buf.String(), "greader request")
}

func TestZeroIDsFromNonEmptyBodyWarns(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	h := newHarness(t, harnessOpts{logger: debugLogger(&buf)})
	h.api.routes["echo-write"] = route{post: true, h: func(c *call) { c.warnNoIDs(len(c.p.All("i"))); c.ok() }}
	h.do(http.MethodPost, base+rd+"echo-write", "T="+h.tok+"&a=x", map[string]string{"User-Agent": "Weird/1"})
	require.Contains(t, buf.String(), `"level":"WARN"`)
	require.Contains(t, buf.String(), "zero ids")
}

// The setting is read for every request, so a change in Settings applies to the next one.
func TestRequestLogFormValuesFollowTheSettingAtOnce(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	var on atomic.Bool
	h := newHarness(t, harnessOpts{logger: debugLogger(&buf), logForms: on.Load})
	h.api.routes["echo-write"] = route{post: true, h: func(c *call) { c.ok() }}
	login(h, "owner", testPass)
	send := func() string {
		buf.Reset()
		h.do(http.MethodPost, base+rd+"echo-write", "T="+h.tok+"&i=VISIBLEID", nil)
		return buf.String()
	}
	require.NotContains(t, send(), "VISIBLEID")
	on.Store(true)
	require.Contains(t, send(), "VISIBLEID")
	on.Store(false)
	require.NotContains(t, send(), "VISIBLEID")
}

// The request log names the parameters of a request. A body that is not a form is one long name, and the rest of a value
// with an unescaped '&' is another: what does not look like a name a client sends is shown by its length only.
func TestRequestLogShowsOnlyNames(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	h := newHarness(t, harnessOpts{logger: debugLogger(&buf), logForms: func() bool { return true }})
	for _, body := range []string{`{"Email":"owner","Note":"my-own-words"}`, "Email=owner&client=mail&my-own-words", "my-own-words", "Email=owner&my-own-words=1"} {
		buf.Reset()
		h.do(http.MethodPost, base+"/accounts/ClientLogin", body, nil)
		require.Contains(t, buf.String(), `"msg":"greader request"`)
		require.NotContains(t, buf.String(), "my-own-words", body)
	}
	buf.Reset()
	h.do(http.MethodPost, base+"/accounts/ClientLogin?output=json", "Email=owner&client=mail", nil)
	require.Contains(t, buf.String(), `"query_keys":["output"],"form_keys":["Email","client"]`)
}

// A request leaves a few short lines in the log, however long and however many the values are that they name.
func TestLogLinesOfARequestAreShort(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	h := newHarness(t, harnessOpts{logger: debugLogger(&buf)})
	long := "begin" + strings.Repeat("\x01", 1<<20)
	var folders strings.Builder
	for i := range 1000 {
		fmt.Fprintf(&folders, `<outline text="x%d&#127;"/>`, i)
	}
	for _, tc := range []struct{ msg, path, ctype, body string }{
		{"unknown stream", "stream/items/ids", "", "s=" + long},
		{"unknown stream", "mark-all-as-read", "", "s=" + long},
		{"folder label refused", "subscription/edit", "", "ac=subscribe&s=feed/https://a.example/feed&a=user/-/label/" + long},
		{"ot/nt beyond", "stream/items/ids", "", "s=user/-/state/com.google/reading-list&ot=" + strings.Repeat("9", 1<<20)},
		{"unparseable item id", "edit-tag", "", "a=" + readSt + "&i=" + long},
		{"feeds not added", "subscription/edit", "", "ac=subscribe" + strings.Repeat("&s=feed/ftp://a.example/feed", 1000)},
		{"OPML", "subscription/import", "text/xml", "<opml><body><" + strings.Repeat("a", 1<<20) + "></b></body></opml>"},
		{"folders not created", "subscription/import", "text/xml", `<opml><body><outline xmlUrl="https://a.example/feed"/>` + folders.String() + `</body></opml>`},
		{"feeds not imported", "subscription/import", "text/xml", "<opml><body>" + strings.Repeat(`<outline xmlUrl="ftp://a.example/feed"/>`, 1000) + "</body></opml>"},
	} {
		buf.Reset()
		h.do(http.MethodPost, base+rd+tc.path, tc.body, map[string]string{"Content-Type": tc.ctype})
		require.Contains(t, buf.String(), tc.msg, "the line is there")
		if strings.Contains(tc.body, "begin") {
			require.Contains(t, buf.String(), "begin", "and shows how the value starts")
		}
		require.Less(t, buf.Len(), 8<<10, "bytes logged for one request (%s, %s)", tc.path, tc.msg)
	}
}
