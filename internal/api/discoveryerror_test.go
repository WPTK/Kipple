package api

import (
	"net"
	"testing"

	"github.com/stretchr/testify/require"
)

// Only a name that does not exist is a misspelled address: a resolver that did not answer says nothing about it.
func TestDiscoveryErrorTellsAMissingNameFromAFailedLookup(t *testing.T) {
	t.Parallel()
	code, msg := discoveryError(&net.DNSError{Err: "no such host", Name: "x.example", IsNotFound: true})
	require.Equal(t, "unreachable", code)
	require.Contains(t, msg, "Check the spelling")

	for _, err := range []*net.DNSError{
		{Err: "server misbehaving", Name: "x.example", IsTemporary: true},
		{Err: "i/o timeout", Name: "x.example", IsTimeout: true},
	} {
		code, msg = discoveryError(err)
		require.Equal(t, "unreachable", code)
		require.Equal(t, "Kipple could not look up that address just now. Try again in a few minutes.", msg)
	}
}
