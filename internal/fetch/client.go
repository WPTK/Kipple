package fetch

import (
	"context"
	"crypto/tls"
	"errors"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"sync"
	"sync/atomic"
	"time"
)

const (
	maxBodyBytes = 10 << 20
	maxHops      = 5
	maxIdleConns = 32

	acceptHeader = "application/rss+xml, application/atom+xml, application/feed+json, application/json;q=0.9, " +
		"application/xml;q=0.9, text/xml;q=0.9, */*;q=0.8"
)

// ClientOptions configure NewClient. Zero timeouts take the design values.
type ClientOptions struct {
	Version   string        // for the default User-Agent
	PublicURL func() string // the "+url" part of the default User-Agent (the public URL in force); nil or "" leaves it out

	DialTimeout     time.Duration // 10 s
	TLSTimeout      time.Duration // 10 s
	HeaderTimeout   time.Duration // 15 s
	ClientTimeout   time.Duration // 20 s total, including the body
	MaxResponseBody int64         // 10 MiB, decoded stream
}

// variant selects one of the cached transports.
type variant struct{ noHTTP2, insecureTLS, allowPrivate bool }

// Client is the guarded feed HTTP client: one lazily-built transport per
// variant (design §4.4).
type Client struct {
	opt ClientOptions
	ua  string // the default User-Agent up to the public URL

	mu         sync.Mutex
	transports map[variant]*http.Transport
}

// NewClient builds a Client.
func NewClient(opt ClientOptions) *Client {
	if opt.DialTimeout == 0 {
		opt.DialTimeout = 10 * time.Second
	}
	if opt.TLSTimeout == 0 {
		opt.TLSTimeout = 10 * time.Second
	}
	if opt.HeaderTimeout == 0 {
		opt.HeaderTimeout = 15 * time.Second
	}
	if opt.ClientTimeout == 0 {
		opt.ClientTimeout = 20 * time.Second
	}
	if opt.MaxResponseBody == 0 {
		opt.MaxResponseBody = maxBodyBytes
	}
	ver := opt.Version
	if ver == "" {
		ver = "dev"
	}
	return &Client{opt: opt, ua: "Mozilla/5.0 (compatible; Kipple/" + ver, transports: map[variant]*http.Transport{}}
}

// BrowserUserAgent is the common desktop-browser string used for feeds that
// refuse Kipple's own User-Agent (fetch.user_agent_mode), unless a custom
// fetch.user_agent replaces it.
const BrowserUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"

// DefaultUserAgent is the User-Agent used when neither the feed nor the
// user-agent mode overrides it. It names the public URL in force, so it is read
// per request (cheap) rather than kept.
func (c *Client) DefaultUserAgent() string {
	if c.opt.PublicURL != nil {
		if u := c.opt.PublicURL(); u != "" {
			return c.ua + "; +" + u + ")"
		}
	}
	return c.ua + ")"
}

func (c *Client) transport(v variant) *http.Transport {
	c.mu.Lock()
	defer c.mu.Unlock()
	if t, ok := c.transports[v]; ok {
		return t
	}
	d := &net.Dialer{Timeout: c.opt.DialTimeout, Control: ssrfControl(v.allowPrivate)}
	t := &http.Transport{
		// No Proxy: feed fetches never go through an environment proxy, which
		// would defeat the dial-time address guard.
		ResponseHeaderTimeout:  c.opt.HeaderTimeout,
		MaxResponseHeaderBytes: 64 << 10,
		ForceAttemptHTTP2:      !v.noHTTP2,
		// Connections are reused (an image grid or a run of articles from one host shares one),
		// but never held long: the pool is small and idle ones close after 30 s. A reused
		// connection keeps the address the dial guard already approved.
		IdleConnTimeout:     30 * time.Second,
		MaxIdleConns:        maxIdleConns,
		MaxIdleConnsPerHost: 2,
		// An HTTP/2 connection keeps a buffer as large as the largest frame it was sent. This is the least the protocol allows.
		HTTP2: &http.HTTP2Config{MaxReadFrameSize: 16 << 10},
	}
	t.TLSClientConfig = &tls.Config{InsecureSkipVerify: v.insecureTLS} // #nosec G402 -- deliberate per-feed opt-in for self-signed feeds (feeds.insecure_tls)
	dial := func(ctx context.Context, network, addr string) (net.Conn, error) {
		conn, err := d.DialContext(ctx, network, addr)
		if err != nil {
			return nil, err
		}
		return promptConn{conn, writeTimeout}, nil
	}
	t.DialContext = dial // HTTP/1 only, for which MaxIdleConns is enough
	// MaxIdleConns does not close HTTP/2 connections, so what is idle is closed here: after as many new connections, or
	// after fewer when their hosts sent more than the usual 4 KiB to set them up, which is kept with each (maxHandshake).
	var opened atomic.Int64
	t.DialTLSContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		conn, err := dial(ctx, network, addr)
		if err != nil {
			return nil, err
		}
		ctx, cancel := context.WithTimeout(ctx, c.opt.TLSTimeout)
		defer cancel()
		secure, sent, err := handshake(ctx, conn, addr, t.TLSClientConfig.Clone())
		if err != nil {
			conn.Close()
			return nil, err
		}
		if opened.Add(8<<10+sent) >= maxIdleConns*12<<10 {
			opened.Store(0)
			t.CloseIdleConnections()
		}
		return secureConn{secure}, nil
	}
	if v.noHTTP2 {
		t.TLSNextProto = map[string]func(string, *tls.Conn) http.RoundTripper{}
	}
	c.transports[v] = t
	return t
}

// maxHandshake is the most a host may send to set up a secure connection. What it sends is kept as long as the connection.
// A real one sends a few KiB; a certificate of 500 names fits too.
const maxHandshake = 32 << 10

var errHandshake = errors.New("the site sends far more than a secure connection takes to set up")

// handshake sets up a secure connection and says how much the host sent for it.
func handshake(ctx context.Context, conn net.Conn, addr string, cfg *tls.Config) (secure *tls.Conn, sent int64, err error) {
	if cfg.ServerName, _, err = net.SplitHostPort(addr); err != nil {
		return nil, 0, err
	}
	limited := &limitedConn{Conn: conn, left: maxHandshake}
	secure = tls.Client(limited, cfg)
	err = secure.HandshakeContext(ctx)
	sent = maxHandshake - limited.left
	limited.left = math.MaxInt64 // what follows is the answer, which has limits of its own
	return secure, sent, err
}

// limitedConn gives no more than left bytes.
type limitedConn struct {
	net.Conn
	left int64
}

func (c *limitedConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	if c.left -= int64(n); c.left < 0 {
		return 0, errHandshake
	}
	return n, err
}

// secureConn closes without the goodbye of TLS: that is a write, which can wait (promptConn), and a close must not.
type secureConn struct{ *tls.Conn }

func (c secureConn) Close() error { return c.NetConn().Close() }

// promptConn fails a write that the server has not taken within its limit (writeTimeout), and ends the connection. The time
// limit of a request does not end a write on an HTTP/2 connection, and HTTP2Config.WriteByteTimeout leaves out what TLS
// writes by itself.
type promptConn struct {
	net.Conn
	limit time.Duration
}

const writeTimeout = 10 * time.Second

func (c promptConn) Write(p []byte) (int, error) {
	_ = c.SetWriteDeadline(time.Now().Add(c.limit))
	n, err := c.Conn.Write(p)
	if errors.Is(err, os.ErrDeadlineExceeded) {
		_ = c.Close() // else the next write takes as long again
	}
	return n, err
}

// CloseIdle releases idle connections of every transport.
func (c *Client) CloseIdle() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, t := range c.transports {
		t.CloseIdleConnections()
	}
}

// httpClient returns a client for one attempt; hops collects the redirects.
// feed is the feed's own URL: the Authorization header (feeds.http_auth) is
// dropped from every hop authAllowed refuses. net/http strips it only on a move
// to an unrelated host; it keeps it for a subdomain (so does authAllowed).
func (c *Client) httpClient(v variant, hops *[]Hop, feed *url.URL) *http.Client {
	// The feed's network exceptions cover its own site only (the hosts a
	// permanent redirect may migrate it to with its settings kept): a hop to
	// any other host goes through the guarded transport.
	host := ""
	if feed != nil {
		host = feed.Hostname()
	}
	tr := ScopedTransport(c.Transport, host, v.allowPrivate, v.insecureTLS, v.noHTTP2)
	return &http.Client{
		Transport: tr, // no Timeout: Fetch has one for all its requests
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			status := 0
			if req.Response != nil { // CheckRedirect drops it
				status = req.Response.StatusCode
			}
			if err := CheckRedirect(req, via); err != nil {
				return err
			}
			if !authAllowed(feed, req.URL) {
				req.Header.Del("Authorization")
			}
			prev := via[len(via)-1]
			*hops = append(*hops, Hop{Status: status, From: prev.URL.String(), To: req.URL.String()})
			return nil
		},
	}
}

// authAllowed reports whether a request to target may carry the feed's HTTP
// credentials: only to the feed's own host or a subdomain of it (the net/http
// rule, so example.com -> www.example.com keeps working). A move from https to
// http never gets this far (CheckRedirect refuses it).
func authAllowed(feed, target *url.URL) bool {
	return feed != nil && target != nil && SameOrSubdomain(feed.Hostname(), target.Hostname())
}

// Transport returns the cached guarded transport for a variant, for callers
// outside the feed fetcher that need the same dial-time SSRF guard: the image
// proxy (keyed by its signed flags, design §7.4) and full-text extraction.
// The result is shared and must not be modified.
func (c *Client) Transport(allowPrivate, insecureTLS, noHTTP2 bool) http.RoundTripper {
	return c.transport(variant{noHTTP2: noHTTP2, insecureTLS: insecureTLS, allowPrivate: allowPrivate})
}
