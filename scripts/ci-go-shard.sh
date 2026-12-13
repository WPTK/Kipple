#!/usr/bin/env bash
# Prints a `go test -run` pattern that selects one share of a package's top-level tests, so one slow package can run
# on several CI runners (ci.yml, job go-test, legs api-1, api-2, store-1, store-2).
#
#   bash scripts/ci-go-shard.sh <package> <index> <count> [go test flags]
#
# It lists the package's tests, fuzz targets and examples (go test -list), sorts the names, and deals them out by
# position: name number n (from 0) goes to share (n mod count) + 1. The pattern is `^(A|B|C)$`, exact names, so the
# subtests of a selected test run with it. The shares are disjoint and together hold every name, so a new test is
# never left out. It fails on a bad index or count, when the package lists no test at all, and (naming it) when a name
# that starts like a test does not fit the pattern's characters, which would otherwise leave it in no share.
# The flags after the count (the leg's -race, tags) go to `go test -list`, so the names come from the build the run
# uses: a test in a file with a build constraint is listed iff it is run. (The listing compiles the package's test build; the run compiles it again, helped only by Go's build cache.)
# A package of `-` reads the names, one a line, from standard input (the tests use that).
set -euo pipefail

if [ "$#" -lt 3 ]; then
  echo "usage: ci-go-shard.sh <package> <index> <count> [go test flags]" >&2
  exit 2
fi
pkg="$1" idx="$2" count="$3"
shift 3
case "$idx$count" in *[!0-9]*) echo "ci-go-shard: index and count must be whole numbers" >&2; exit 2 ;; esac
if [ "$count" -lt 1 ] || [ "$idx" -lt 1 ] || [ "$idx" -gt "$count" ]; then
  echo "ci-go-shard: index must be from 1 to count (got $idx of $count)" >&2
  exit 2
fi

if [ "$pkg" = "-" ]; then
  listing="$(cat)"
else
  listing="$(go test "$@" -list '.' "$pkg")"
fi

listing="$(printf '%s\n' "$listing" | tr -d '\r')"
# A name Go accepts (a letter after Test may be any Unicode letter) that the pattern below would drop: stop, naming it.
odd="$(printf '%s\n' "$listing" | grep -E '^(Test|Fuzz|Example)' | grep -v -E '^(Test|Fuzz|Example)[A-Za-z0-9_]*$' || true)"
if [ -n "$odd" ]; then
  echo "ci-go-shard: $pkg has a test name this script cannot place in a share: $(printf '%s' "$odd" | paste -sd' ' -)" >&2
  exit 1
fi
names="$(printf '%s\n' "$listing" | grep -E '^(Test|Fuzz|Example)[A-Za-z0-9_]*$' | LC_ALL=C sort -u || true)"
if [ -z "$names" ]; then
  echo "ci-go-shard: $pkg lists no tests" >&2
  exit 1
fi

share="$(printf '%s\n' "$names" | awk -v i="$idx" -v c="$count" '(NR - 1) % c == i - 1' | paste -sd'|' -)"
if [ -z "$share" ]; then
  echo "ci-go-shard: share $idx of $count of $pkg is empty (fewer tests than shares)" >&2
  exit 1
fi
printf '^(%s)$\n' "$share"
