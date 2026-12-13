package main

import (
	"io"
	"math"
	"os"
	"path/filepath"
	"runtime/debug"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestParseServeFlags(t *testing.T) {
	got, err := parseServeFlags(nil, io.Discard)
	require.NoError(t, err)
	require.Equal(t, serveOptions{Listen: ":1919", Data: "/data"}, got, "the image runs with no arguments")

	got, err = parseServeFlags([]string{"--listen", "127.0.0.1:9090", "--data=/tmp/k"}, io.Discard)
	require.NoError(t, err)
	require.Equal(t, serveOptions{Listen: "127.0.0.1:9090", Data: "/tmp/k", ListenGiven: true, DataGiven: true}, got)
	got, err = parseServeFlags([]string{"-listen", ":8080"}, io.Discard)
	require.NoError(t, err)
	require.Equal(t, ":8080", got.Listen, "one dash works too")

	for _, bad := range [][]string{{"extra"}, {"--bogus"}, {"--listen", ""}, {"--data", "  "}, {"--listen"}} {
		_, err := parseServeFlags(bad, io.Discard)
		require.Error(t, err, bad)
	}
}

func TestParseHealthcheckFlags(t *testing.T) {
	got, err := parseHealthcheckFlags(nil, io.Discard)
	require.NoError(t, err)
	require.Equal(t, ":1919", got)
	got, err = parseHealthcheckFlags([]string{"--listen", "127.0.0.1:9090"}, io.Discard)
	require.NoError(t, err)
	require.Equal(t, "127.0.0.1:9090", got)
	for _, bad := range [][]string{{"extra"}, {"--data", "/x"}} {
		_, err := parseHealthcheckFlags(bad, io.Discard)
		require.Error(t, err, bad)
	}
}

func TestSplitDataFlag(t *testing.T) {
	for _, tc := range []struct {
		in       []string
		wantRest []string
		wantDir  string
	}{
		{nil, nil, "/data"},
		{[]string{"--stdin"}, []string{"--stdin"}, "/data"},
		{[]string{"--data", "/x", "--stdin"}, []string{"--stdin"}, "/x"},
		{[]string{"in.zip", "--yes", "--data=/y"}, []string{"in.zip", "--yes"}, "/y"},
		{[]string{"-data", "/z", "-"}, []string{"-"}, "/z"},
		{[]string{"data", "---data"}, []string{"data", "---data"}, "/data"},
	} {
		rest, dir, err := splitDataFlag(tc.in)
		require.NoError(t, err, tc.in)
		require.Equal(t, tc.wantRest, rest, tc.in)
		require.Equal(t, tc.wantDir, dir, tc.in)
	}
	for _, bad := range [][]string{{"--data"}, {"--data="}, {"--data", " "}} {
		_, _, err := splitDataFlag(bad)
		require.Error(t, err, bad)
	}
}

func TestSoftLimitIsAQuarterOfTheCap(t *testing.T) {
	for in, want := range map[string]int64{"268435456\n": 64 << 20, "4000": 1000, " 1073741824 ": 256 << 20} {
		got, ok := softLimitFor(in)
		require.True(t, ok, in)
		require.Equal(t, want, got, in)
	}
	for _, none := range []string{"max\n", "", "0", "-1", "lots"} {
		_, ok := softLimitFor(none)
		require.False(t, ok, "no cap, no limit: %q", none)
	}
}

// Every command that opens the database names the folder with --data, and the usage line says so.
func TestCommandsTakeTheDataFlag(t *testing.T) {
	require.ErrorContains(t, runRestore([]string{"--data"}), "--data needs a folder")
	require.ErrorContains(t, runRestore([]string{"--data", t.TempDir(), "x.zip", "extra"}), "usage: kipple restore")
	require.ErrorContains(t, runPassword([]string{"--data"}), "usage: kipple password [--stdin] [--data DIR]")
	require.ErrorContains(t, runAPIPassword([]string{"--data", t.TempDir(), "extra"}), "usage: kipple api-password [--data DIR]")
	dir := t.TempDir()
	require.ErrorContains(t, runRestore([]string{"--data", dir, "missing.zip", "--yes"}), "missing.zip", "the source is read; the folder is the one given")
}

// setMemoryLimit leaves a limit the runtime already has alone, and sets a quarter of the cap otherwise.
func TestSetMemoryLimitKeepsAnExistingLimit(t *testing.T) {
	oldPath := cgroupMemoryMax
	oldLimit := debug.SetMemoryLimit(-1)
	t.Cleanup(func() { cgroupMemoryMax = oldPath; debug.SetMemoryLimit(oldLimit) })
	cgroupMemoryMax = filepath.Join(t.TempDir(), "memory.max")
	require.NoError(t, os.WriteFile(cgroupMemoryMax, []byte("4000\n"), 0o600))

	debug.SetMemoryLimit(math.MaxInt64)
	setMemoryLimit()
	require.EqualValues(t, 1000, debug.SetMemoryLimit(-1), "no limit yet: a quarter of the cap")

	debug.SetMemoryLimit(123456789)
	setMemoryLimit()
	require.EqualValues(t, 123456789, debug.SetMemoryLimit(-1), "a limit already set is kept")
}
