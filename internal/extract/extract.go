// Package extract fetches an article page and pulls out its readable content
// (design §4.3, §7.5): a guarded GET, charset decoding, go-readability v2, then
// the feed content pipeline (absolutize against the article URL, sanitize with
// the feed policy) so extracted HTML is stored under the same rules as feed HTML.
package extract

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"codeberg.org/readeck/go-readability/v2"
	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"

	"github.com/WPTK/kipple/internal/feedurl"
	"github.com/WPTK/kipple/internal/fetch"
	"github.com/WPTK/kipple/internal/sanitize"
)

const (
	defaultTimeout = 15 * time.Second
	defaultMaxBody = 10 << 20
	maxElems       = 60000 // readability's own guard against pathological DOMs
	maxMarkup      = 4 * maxElems
	maxAttrs       = 500_000
	maxErrLen      = 300
)

// Options configures New.
type Options struct {
	// Transport returns the SSRF-guarded transport for a variant
	// (fetch.Client.Transport).
	Transport func(allowPrivate, insecureTLS, noHTTP2 bool) http.RoundTripper
	// UserAgent returns the default request User-Agent (read per request, so it
	// follows the public URL in force). Nil is a generic Kipple one.
	UserAgent func() string
	Timeout   time.Duration // default 15 s, the whole exchange with the server (Target.Timeout)
	MaxBody   int64         // default 10 MiB of a page, as it is sent and in UTF-8
	// Process is the command that starts this program again to read a page (ReadPage). Without it a page is read here, which
	// nothing can stop: for tests.
	Process []string
	// Logger receives a warning when a feed's network exception is withheld
	// from a request on another host, and what went wrong in the process that reads a page; default slog.Default().
	Logger *slog.Logger
}

// Extractor extracts articles. It is safe for concurrent use.
type Extractor struct{ opt Options }

// New builds an Extractor.
func New(opt Options) *Extractor {
	if opt.Timeout <= 0 {
		opt.Timeout = defaultTimeout
	}
	if opt.MaxBody <= 0 {
		opt.MaxBody = defaultMaxBody
	}
	if opt.UserAgent == nil {
		opt.UserAgent = func() string { return "Mozilla/5.0 (compatible; Kipple)" }
	}
	if opt.Logger == nil {
		opt.Logger = slog.Default()
	}
	return &Extractor{opt: opt}
}

// Target is one page to extract, with the owning feed's network switches.
type Target struct {
	URL       string
	UserAgent string // resolved for the feed (override, mode, remembered fallback); "" = the extractor default
	// RetryUserAgent, when set, is tried once after a 403/406 or a Cloudflare
	// challenge served as a 503 (fetch.user_agent_mode = browser_on_failure).
	RetryUserAgent string
	// AllowPrivate and InsecureTLS are the feed's network exceptions. They apply
	// only to requests (each redirect hop checked on its own) whose host is
	// FeedHost, the feed's own host, or a variant of it (a subdomain, or the
	// bare/www. twin: fetch.FeedHostVariant): an article link or a redirect
	// elsewhere gets the guarded default transport. With FeedHost empty they
	// apply nowhere.
	AllowPrivate bool
	InsecureTLS  bool
	FeedHost     string
	NoHTTP2      bool
	// Timeout, when set, is the most time the server has, instead of the extractor's if that is longer. What a large page
	// waits for others (fetch.ReadBody) does not count.
	Timeout time.Duration
	// Wait, when set, is the most time a page waits for others. Then Extract gives up with ErrBusy. It says that a person
	// waits for the page.
	Wait time.Duration
	// Waits, when set, is called when the page starts to wait for others, and may be called again: its site has no part in
	// what comes after, but for the rest of a large page.
	Waits func()
	// FeedID is logged when the scoping refuses a request (optional).
	FeedID int64
}

// transport picks the round tripper for a target (see Target.AllowPrivate).
func (e *Extractor) transport(t Target) http.RoundTripper {
	rt := fetch.ContentScopedTransport(e.opt.Transport, t.FeedHost, t.AllowPrivate, t.InsecureTLS, t.NoHTTP2)
	if !fetch.HasScope(t.FeedHost, t.AllowPrivate, t.InsecureTLS) {
		return rt
	}
	return &explainScope{inner: rt, host: t.FeedHost, allowPrivate: t.AllowPrivate, insecureTLS: t.InsecureTLS, feedID: t.FeedID, log: e.opt.Logger}
}

// explainScope says why a request off the feed's site was refused when the
// feed's exception would have let it through: the user enabled it and otherwise
// sees only a blocked address or a bad certificate for a page on the "same"
// server (an IP vs a name, say).
type explainScope struct {
	inner http.RoundTripper
	host  string

	allowPrivate, insecureTLS bool
	feedID                    int64
	log                       *slog.Logger
}

func (h *explainScope) RoundTrip(req *http.Request) (*http.Response, error) {
	resp, err := h.inner.RoundTrip(req)
	if err != nil && !fetch.FeedHostVariant(h.host, req.URL.Hostname()) {
		class, _ := fetch.Classify(err)
		var what string
		switch {
		case class == fetch.ClassSSRF && h.allowPrivate:
			what = "private-network"
		case class == fetch.ClassTLS && h.insecureTLS:
			what = "insecure-TLS"
		}
		if what != "" {
			if h.log != nil {
				h.log.Warn("extract: request refused: the feed's network exception covers only the feed's host",
					"feed", h.feedID, "exception", what, "feed_host", h.host, "host", req.URL.Hostname(), "err", err)
			}
			return nil, fmt.Errorf("the feed's %s exception does not cover %s (feed host %s): %w",
				what, req.URL.Hostname(), h.host, err)
		}
	}
	return resp, err
}

// Result is a successful extraction.
type Result struct {
	HTML      string // sanitized, absolute URLs
	Text      string
	WordCount int
	ImageURL  string // absolute, "" when none
	SourceURL string // the URL after redirects
}

// Error is an extraction failure with a message safe to show the user.
type Error struct {
	Msg string
	// Transient marks a failure worth retrying later (timeout, reset or
	// refused connection, HTTP 5xx, 429 or 408). Everything else (404, 403,
	// not readable, a blocked address, a bad certificate, an unknown host, a
	// redirect loop) is permanent for the page as it stands.
	Transient bool
}

func (e *Error) Error() string { return e.Msg }

func fail(format string, a ...any) error { return failClass(false, format, a...) }

// failTransient is fail for an error that a later attempt may not repeat.
func failTransient(format string, a ...any) error { return failClass(true, format, a...) }

func failClass(transient bool, format string, a ...any) error {
	m := fmt.Sprintf(format, a...)
	if len(m) > maxErrLen {
		m = m[:maxErrLen]
	}
	return &Error{Msg: m, Transient: transient}
}

// ErrBusy is returned for a page that did not get its turn within Target.Wait. It says nothing about the page.
var ErrBusy = errors.New("extract: other documents are being worked on")

// Extract fetches t.URL and returns its readable content.
func (e *Extractor) Extract(ctx context.Context, t Target) (Result, error) {
	u, err := url.Parse(strings.TrimSpace(t.URL))
	if err != nil || !feedurl.IsHTTP(u) {
		return Result{}, fail("the item has no fetchable article URL")
	}
	limit := e.opt.Timeout
	if t.Timeout > 0 {
		limit = min(limit, t.Timeout)
	}
	timed, waits, pause, stop := fetch.Times(ctx, limit, t.Wait)
	defer stop()
	if t.Waits != nil {
		inner := pause
		pause = func() func() {
			t.Waits()
			return inner()
		}
	}
	ua := t.UserAgent
	if ua == "" {
		ua = e.opt.UserAgent()
	}
	client := &http.Client{Transport: e.transport(t), CheckRedirect: fetch.CheckRedirect}
	resp, err := e.get(timed, client, u.String(), ua)
	if err == nil && t.RetryUserAgent != "" && t.RetryUserAgent != ua && fetch.UARefused(resp) {
		resp.Body.Close()
		resp, err = e.get(timed, client, u.String(), t.RetryUserAgent)
	}
	if err != nil {
		if context.Cause(timed) == context.DeadlineExceeded {
			err = context.DeadlineExceeded
		}
		return Result{}, failClass(transientTransport(err), "could not fetch the page: %s", cleanErr(err))
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		if resp.StatusCode >= 500 || resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode == http.StatusRequestTimeout {
			return Result{}, failTransient("the page answered HTTP %d", resp.StatusCode)
		}
		return Result{}, fail("the page answered HTTP %d", resp.StatusCode)
	}
	if fetch.UnaskedCoding(resp.Header) {
		return Result{}, fail("the page is compressed in a way Kipple did not ask for")
	}
	ct := resp.Header.Get("Content-Type")
	if mt, _, perr := mime.ParseMediaType(ct); ct != "" && perr == nil && mt != "text/html" && mt != "application/xhtml+xml" {
		return Result{}, fail("the page is %s, not HTML", mt)
	}
	raw, done, err := fetch.ReadBody(waits, io.LimitReader(resp.Body, e.opt.MaxBody+1), pause, fetch.Kind{Person: t.Wait > 0, Page: true})
	if err != nil {
		if fetch.Busy(timed, waits) {
			return Result{}, ErrBusy
		}
		if context.Cause(timed) == context.DeadlineExceeded {
			err = context.DeadlineExceeded
		}
		return Result{}, failTransient("could not read the page: %s", cleanErr(err))
	}
	defer done()
	if int64(len(raw)) > e.opt.MaxBody {
		return Result{}, tooLarge(e.opt.MaxBody)
	}
	j := job{URL: u.String(), Final: resp.Request.URL.String(), Type: ct, Size: len(raw), MaxBody: e.opt.MaxBody}
	if len(e.opt.Process) == 0 {
		return read(bytes.NewReader(raw), j)
	}
	if err := reading.Take(waits, t.Wait > 0); err != nil {
		if ctx.Err() == nil {
			err = ErrBusy
		}
		return Result{}, err
	}
	defer reading.Give()
	return inProcess(ctx, e.opt.Process, j, raw, e.opt.Logger)
}

// cleanArticle is what the extracted article goes through; a test replaces it to see what it is given.
var cleanArticle = sanitize.Content

// cutNote ends the HTML of an article that was cut. It is no part of its text, which is searched and counted. A new
// sanitize.PolicyVersion makes the text again from the HTML of each article it changes: the note is then in it.
const cutNote = "<p><em>This article was too long and was cut short here. The rest is on its web page.</em></p>"

// endsRoom is more than openEnds and cutNote take: the parser refuses more than 512 elements inside each other.
const endsRoom = 8 << 10

// openEnds returns the end tags that article lacks because it was cut. As it was rendered from a tree, every other element
// in it has its own. The cleaner drops an element with a name HTML does not have, however long that is.
func openEnds(article string) string {
	var open []atom.Atom
	z := html.NewTokenizer(strings.NewReader(article))
	for {
		switch z.Next() {
		case html.StartTagToken:
			name, _ := z.TagName()
			open = append(open, atom.Lookup(name))
		case html.EndTagToken:
			open = open[:max(len(open)-1, 0)]
		case html.ErrorToken:
			var ends strings.Builder
			for _, a := range slices.Backward(open) {
				if a == atom.Plaintext { // nothing ends it: the tags would be words of the article
					return ""
				}
				if a != 0 {
					ends.WriteString("</" + a.String() + ">")
				}
			}
			return ends.String()
		}
	}
}

// readable turns an HTML page, in UTF-8, into the reading view. It is the part of Extract that handles untrusted markup.
// pageURL is the article address from the feed item, final where redirects ended.
func readable(page []byte, pageURL string, final *url.URL) (Result, error) {
	// The parser builds the whole tree before it compares the element count with its limit, so a page of millions of
	// tiny elements holds hundreds of MB by then. The tokenizer counts the same start tags without building anything, and
	// tooMuchMarkup what else becomes part of the tree.
	page, attrs := sanitize.CountAttrs(page)
	if attrs > maxAttrs || tooMuchMarkup(page, maxMarkup) {
		return Result{}, fail("no readable content found: document too large: more markup than an article has")
	}
	if tooManyElements(page, maxElems) {
		return Result{}, fail("no readable content found: documents too large: more than %d elements", maxElems)
	}
	p := readability.NewParser()
	p.MaxElemsToParse = maxElems
	doc, err := parsePage(page)
	if err != nil {
		return Result{}, fail("no readable content found: %s", cleanErr(err))
	}
	// Readability is given no address: it would write that out for every relative link there is, and it can be long.
	art, err := p.ParseAndMutate(doc, nil)
	if err != nil {
		return Result{}, fail("no readable content found: %s", cleanErr(err))
	}
	if art.Node == nil {
		return Result{}, fail("no readable content found")
	}
	for n := range art.Node.Descendants() { // what was in a <noscript> still has the other names
		ownName(n)
		for i, a := range n.Attr {
			n.Attr[i].Val = restore(a.Val)
		}
	}
	var buf bytes.Buffer
	if err := art.RenderHTML(&buf); err != nil {
		return Result{}, fail("could not render the article: %s", cleanErr(err))
	}
	// The same pipeline as feed content: absolutize against where redirects
	// ended, then the feed policy.
	article, cut := sanitize.CutHTML(buf.String(), sanitize.MaxItemHTMLBytes-endsRoom)
	if cut {
		article += openEnds(article)
	}
	htmlOut, text := cleanArticle(article, final.String())
	wc := sanitize.WordCount(text)
	if wc == 0 {
		return Result{}, fail("no readable content found")
	}
	img := sanitize.LeadImage(htmlOut, pageURL, final.String())
	if img == "" {
		img = sanitize.ResolveURL(art.ImageURL(), pageURL, final.String())
	}
	if len(img) > feedurl.MaxLen { // the image proxy takes none that long, and a list of articles holds each of theirs
		img = ""
	}
	if cut {
		htmlOut += cutNote
	}
	return Result{HTML: htmlOut, Text: text, WordCount: wc, ImageURL: img, SourceURL: final.String()}, nil
}

// tooManyElements reports whether page has more than limit start tags. A start tag the parser would not turn into an
// element still counts, so the answer can differ from the parser's by a few tags near the limit.
func tooManyElements(page []byte, limit int) bool {
	z := html.NewTokenizer(bytes.NewReader(page))
	n := 0
	for {
		switch z.Next() {
		case html.ErrorToken:
			return false
		case html.StartTagToken, html.SelfClosingTagToken:
			if n++; n > limit {
				return true
			}
		}
	}
}

// transientTransport reports whether a client.Do error may go away on its own.
// It mirrors fetch.Classify: a blocked address (SSRF guard), a certificate that
// does not verify, a host that does not exist and a redirect loop repeat every
// time, so they are permanent; timeouts, resets, refused connections and DNS
// failures other than not-found are transient.
func transientTransport(err error) bool {
	switch class, _ := fetch.Classify(err); class {
	case fetch.ClassSSRF, fetch.ClassTLS, fetch.ClassRedirectLoop:
		return false
	case fetch.ClassDNS:
		return !fetch.NoSuchHost(err)
	}
	return true
}

// cleanErr trims a transport error to something readable without file paths.
func cleanErr(err error) string {
	if ue, ok := errors.AsType[*url.Error](err); ok {
		err = ue.Err
	}
	m := err.Error()
	if len(m) > 200 {
		m = m[:200]
	}
	return m
}

// get sends one GET for the article with the given User-Agent.
func (e *Extractor) get(ctx context.Context, client *http.Client, u, ua string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", ua)
	req.Header.Set("Accept", "text/html, application/xhtml+xml;q=0.9, */*;q=0.1")
	return client.Do(req)
}
