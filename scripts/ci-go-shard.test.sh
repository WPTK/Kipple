#!/usr/bin/env bash
# Tests for scripts/ci-go-shard.sh. Run: bash scripts/ci-go-shard.test.sh
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
sh="$here/ci-go-shard.sh"
fails=0

ok() { # ok NAME EXPECTED ACTUAL
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: want [$2] got [$3]"; fails=$((fails + 1)); fi
}
# names LIST INDEX COUNT: the names of one share, one a line.
names() { printf '%s\n' "$1" | bash "$sh" - "$2" "$3" | sed -e 's/^\^(//' -e 's/)\$$//' | tr '|' '\n'; }
pattern() { printf '%s\n' "$1" | bash "$sh" - "$2" "$3"; }

# A go test -list listing: tests, a fuzz target, an example, a benchmark (not run), the trailing ok line, an unsorted
# order and a CRLF line.
list=$'TestZeta\nTestAlpha\nFuzzParse\nTestBeta_sub\nExampleThing\nBenchmarkSkip\nTestGamma\r\nTestDelta\nTestEpsilon\nok  \texample.com/p\t0.01s'
all="$(printf '%s\n' "$list" | tr -d '\r' | grep -E '^(Test|Fuzz|Example)' | LC_ALL=C sort)"

ok all-count 8 "$(printf '%s\n' "$all" | wc -l | tr -d ' ')"

for count in 1 2 3 8; do
  merged=""
  total=0
  for i in $(seq 1 "$count"); do
    s="$(names "$list" "$i" "$count")"
    merged="$merged$s"$'\n'
    total=$((total + $(printf '%s\n' "$s" | wc -l)))
  done
  ok "count$count-together-hold-every-name" "$all" "$(printf '%s' "$merged" | LC_ALL=C sort)"
  ok "count$count-disjoint" "$total" "$(printf '%s' "$merged" | LC_ALL=C sort -u | wc -l | tr -d ' ')"
done

# Sorted: ExampleThing FuzzParse TestAlpha TestBeta_sub TestDelta TestEpsilon TestGamma TestZeta; dealt by position.
ok first-share '^(ExampleThing|TestAlpha|TestDelta|TestGamma)$' "$(pattern "$list" 1 2)"
ok second-share '^(FuzzParse|TestBeta_sub|TestEpsilon|TestZeta)$' "$(pattern "$list" 2 2)"
ok single-share-is-everything '^(ExampleThing|FuzzParse|TestAlpha|TestBeta_sub|TestDelta|TestEpsilon|TestGamma|TestZeta)$' "$(pattern "$list" 1 1)"
ok benchmark-left-out 0 "$(pattern "$list" 1 1 | grep -c Benchmark)"

fail_of() { printf '%s\n' "$1" | bash "$sh" - "$2" "$3" >/dev/null 2>&1; echo $?; }
ok empty-list-fails 1 "$(fail_of $'ok  \texample.com/p\t0.01s' 1 2)"
ok no-tests-fails 1 "$(fail_of 'no test files' 1 2)"
ok more-shares-than-tests-fails 1 "$(fail_of $'TestA\nTestB' 3 3)"
ok index-zero-fails 2 "$(fail_of 'TestA' 0 2)"
ok index-over-count-fails 2 "$(fail_of 'TestA' 3 2)"
ok non-number-fails 2 "$(fail_of 'TestA' x 2)"
ok missing-args-fails 2 "$(bash "$sh" - 1 >/dev/null 2>&1; echo $?)"

if [ "$fails" -ne 0 ]; then echo "$fails failed"; exit 1; fi
echo "all passed"
