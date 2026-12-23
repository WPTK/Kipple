package fetch

import (
	"fmt"
	"net"
	"net/url"
	"testing"

	"github.com/stretchr/testify/require"
)

// The web app tells these failures apart by their class and these words (failureReason in web/src/lib/feedStatus.ts),
// also in rows stored by earlier versions: a changed word needs the old one kept there.
func TestClassifyWordsTheWebAppReads(t *testing.T) {
	t.Parallel()
	in := func(err error) error {
		return &url.Error{Op: "Get", URL: "https://x.example/feed", Err: &net.OpError{Op: "dial", Net: "tcp", Err: err}}
	}
	for name, c := range map[string]struct {
		err       error
		class     string
		has       string
		noSuch    bool
		notInText string
	}{
		"missing name":      {in(&net.DNSError{Err: "no such host", Name: "x.example", IsNotFound: true}), ClassDNS, "no such host", true, "misbehaving"},
		"resolver trouble":  {in(&net.DNSError{Err: "server misbehaving", Name: "x.example", IsTemporary: true}), ClassDNS, "server misbehaving", false, "no such host"},
		"resolver timeout":  {in(&net.DNSError{Err: "i/o timeout", Name: "x.example", IsTimeout: true}), ClassDNS, "i/o timeout", false, "no such host"},
		"https to http":     {fmt.Errorf("get: %w", errRedirectDowngrade), ClassRedirectLoop, "from https to plain http", false, "stopped after"},
		"not a web address": {fmt.Errorf("get: %w", errRedirectScheme), ClassRedirectLoop, "something other than a web address", false, "stopped after"},
		"too many hops":     {fmt.Errorf("get: %w", ErrTooManyHops), ClassRedirectLoop, "stopped after 5 redirects", false, "Kipple does not follow"},
	} {
		class, msg := Classify(c.err)
		require.Equal(t, c.class, class, name)
		require.Contains(t, msg, c.has, name)
		require.NotContains(t, msg, c.notInText, name)
		require.Equal(t, c.noSuch, NoSuchHost(c.err), name)
	}
}
