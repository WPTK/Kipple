package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/extract"
	"github.com/WPTK/kipple/internal/fetch"
)

// The command that serve starts this program with is the one that reads a page, and nobody is told of it.
func TestServeStartsThisProgramToReadAPage(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "<html><body><article><h1>Story</h1><p>"+strings.Repeat("Somebody walked along the shore, and looked back. ", 40)+"</p></article></body></html>")
	}))
	t.Cleanup(srv.Close)
	client := fetch.NewClient(fetch.ClientOptions{})
	ex := extract.New(extract.Options{Transport: client.Transport, UserAgent: client.DefaultUserAgent, Process: []string{thisProgram(), readPage}})
	res, err := ex.Extract(t.Context(), extract.Target{URL: srv.URL, AllowPrivate: true, FeedHost: "127.0.0.1"})
	require.NoError(t, err)
	require.Contains(t, res.Text, "walked along the shore")

	main, err := os.ReadFile("main.go")
	require.NoError(t, err)
	require.Contains(t, string(main), "Process: []string{thisProgram(), readPage}")
	require.NotContains(t, run([]string{"no-such-command"}).Error(), readPage)
}
