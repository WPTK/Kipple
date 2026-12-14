package main

import (
	"math"
	"os"
	"runtime/debug"
	"strconv"
	"strings"
)

// cgroupMemoryMax is where a container's memory cap shows (cgroup v2); a var so a test can point it at a file.
var cgroupMemoryMax = "/sys/fs/cgroup/memory.max"

// setMemoryLimit gives the Go runtime a soft memory limit of a quarter of the container's memory cap, so the
// garbage collector works harder well before the cap is hit (a 256 MiB cap gives the 64 MiB the compose example
// used to set in an environment variable). Nothing is set when the runtime already has a limit or when there is
// no cap to take a quarter of, so a host without a cap behaves as it always did.
// shortcut: cgroup v2 only; a host on cgroup v1 gets no limit, add its file when one is reported.
func setMemoryLimit() {
	if debug.SetMemoryLimit(-1) != math.MaxInt64 {
		return // the runtime was given a limit already
	}
	raw, err := os.ReadFile(cgroupMemoryMax)
	if err != nil {
		return
	}
	if limit, ok := softLimitFor(string(raw)); ok {
		debug.SetMemoryLimit(limit)
	}
}

// softLimitFor is the soft memory limit for the contents of memory.max: a quarter of the cap, none for "max"
// (no cap) or anything that is not a size.
func softLimitFor(memoryMax string) (int64, bool) {
	s := strings.TrimSpace(memoryMax)
	if s == "" || s == "max" {
		return 0, false
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n <= 0 {
		return 0, false
	}
	return n / 4, true
}
