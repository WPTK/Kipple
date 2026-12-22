# scripts/

Release and maintenance tooling. PowerShell 7 (`pwsh`) and Node 22 or later. Nothing here is needed to run Kipple.

The four PowerShell tools below, their shared library, `site-shots.mjs` (the release screenshots) and `readme-clips.mjs`
(the README's moving pictures) are for whoever releases Kipple and live in `scripts/maintainers/`. The scripts directly in `scripts/` are the checks CI and
contributors run (`ci-local.ps1`, `fuzz.ps1`, the changelog and link tools).

## The PowerShell tools

All of them share `scripts/maintainers/lib/Kipple.Tools.ps1`: small functions with comment-based help, one place that runs native
commands (`Invoke-Native`) so every failure names the step, the exact command and the likely fix, and one place that
maps the outcome to an exit code (`Invoke-ToolMain`). Add `-Verbose` to any of them to see each step and each command
line. Messages go to the information stream; result rows are returned as objects.

Exit codes: `0` ok, `1` a gate or check failed, `2` usage or environment error (a tool is missing, a command failed,
bad input). PowerShell itself exits `1` when it rejects a parameter before the script starts (a malformed sha or tag).

| Script | What it does | Can change | Dry run |
|---|---|---|---|
| `release-gates.ps1` | Runs the release test gates one at a time on a detached worktree of an exact commit | A temp worktree, removed at the end, and a logs folder, removed only when every step passed. Nothing in your checkout, nothing remote | `-WhatIf` |
| `release-publish.ps1` | Verifies the image and SBOM signatures of a pushed tag, then creates the GitHub Release | One new GitHub Release (the only change); a temp folder | `-WhatIf` (verifies, prints the create command) |
| `branch-cleanup.ps1` | Deletes branches and agent worktrees whose pull request is merged | Local branches and worktrees; with `-IncludeRemote` also branches on origin. Asks for a typed yes | `-WhatIf` (prints the plan only) |
| `pr-ready.ps1` | Prints READY or BLOCKED because ... for a PR; with `-Merge` squash-merges a READY one and verifies | Read-only, except `-Merge` merges that one PR (never deletes the branch) | `-WhatIf` with `-Merge` prints the merge command |

### release-gates.ps1

    pwsh scripts/maintainers/release-gates.ps1 [-Ref <full sha>] [-SkipFuzz] [-Only go,fuzz,web,changelog,node,starter] [-KeepWorktree] [-WhatIf]

Prints the full sha it tests, runs `go test` twice, fuzz, the web tests, the changelog check, the Node script tests and the starter-feed liveness check (`check-starter-feeds.mjs`, needs network),
and prints a pass/fail table. A Go package that fails in the full run but passes alone is shown as FLAKY (both
results are in the table) and does not fail the run. Every step refuses to start while another heavy step holds the
lock. Before anything else it checks that the tools the chosen steps need are on PATH (git and go; node and npm for
web; node for the Node steps; pwsh for fuzz) and stops with exit 2 naming the missing one. When a step is FAIL or
FLAKY, or the run stops on an error, the logs folder stays and its path is printed with the table.

If this breaks: it parses `go test` output (`FAIL <package>` and `--- FAIL: <test>` lines, `Get-GoFailure` in the
library), runs `npm ci` and `npm test` in `web/`, `node scripts/changelog.mjs check` and `scripts/fuzz.ps1`. The step
list is `Get-GatePlan`.

### release-publish.ps1

    pwsh scripts/maintainers/release-publish.ps1 -Tag vX.Y.Z[-beta.N] (-Prerelease | -Full) [-Repo owner/name] [-WhatIf]

Run after the tag is pushed (docs/maintainers/RELEASING.md, step 11). It waits for the tag's Release workflow run, downloads the
`image-notes` artifact, runs `cosign verify` and `cosign verify-blob` with the exact identity of that tag's run, builds
the notes (`changelog.mjs notes` plus `image-notes.md`) and runs `gh release create` with the SBOM and its bundle
attached. A failed verification stops it before anything is created (exit 1). Exactly one of `-Prerelease` and `-Full`
is required. It never creates the tag.

If this breaks: it depends on the workflow file name `release.yml`, the artifact name `image-notes` and the three file
names in it (`image-notes.md`, `kipple-<version>.sbom.json`, `kipple-<version>.sbom.json.sigstore.json`; see "Release
notes block" in `.github/workflows/release.yml`), the output of `node scripts/changelog.mjs notes`, cosign 3 or later
and `gh run list/download`. Each has one function in the script.

### branch-cleanup.ps1

    pwsh scripts/maintainers/branch-cleanup.ps1 [-IncludeRemote] [-WhatIf]

Asks GitHub (`gh pr list --state merged` and `--state open`) which branches are merged. It touches a branch only when a
merged PR used it as its head and the branch tip equals that PR's final head commit, no open PR uses it, it is not
`main`, it is not checked out here and its worktree under `.claude/worktrees` has no uncommitted changes. It prints
exactly what it will do (worktree removals, then `git branch -D`, then with `-IncludeRemote` `git push origin
--delete`) and, without `-WhatIf`, waits for you to type `yes`. Run it yourself; an agent should only use `-WhatIf`.
It runs `git fetch --prune origin` first (this updates remote-tracking refs only).

If this breaks: it depends on `gh pr list --json headRefName,headRefOid,mergedAt`, `git for-each-ref` and `git worktree
list --porcelain` output. The decision logic is `Get-CleanupPlan`; every reason a branch is kept is a line in its tests.

### pr-ready.ps1

    pwsh scripts/maintainers/pr-ready.ps1 -Number N [-Merge] [-Repo owner/name] [-WhatIf]

One verdict: `READY` or `BLOCKED because ...` (open, not a draft, no failing or pending checks and at least one
reported, base branch merged into the head, merge state CLEAN, no review requesting changes). The base-in-head check asks
GitHub's compare API, so no local fetch happens and `FETCH_HEAD` is untouched. With `-Merge` and READY it runs `gh pr merge N
--squash --match-head-commit <full head sha>` (a push after the verdict makes GitHub refuse), then checks the PR is
MERGED and every `Closes #n` issue is CLOSED.

If this breaks: it depends on the `gh pr view --json` fields listed in the script help, the compare API's `status` field
and `gh pr merge --match-head-commit`. The decision logic is `Get-PrVerdict`.

## Bug-hunt tools (dev machine)

Everything these write goes to `.hunt/` (gitignored); nothing from the owner's own data may be committed. Each generator is a
pure function of a seed, so the same command gives the same files.

- `scripts/fuzz.ps1 -Minutes N [-Parallel P]` is the long fuzz mode: it re-runs every target against its committed
  `testdata/fuzz` reproducers (verdict `REPRO` on a regression), then fuzzes each target N minutes with `-parallel P`
  (default half the cores) and prints one `PASS`/`FAIL` line per target. The Go build and fuzz caches live in
  `.hunt/fuzz/gocache` (the first run builds cold), and each failing input is copied to `.hunt/fuzz/crashers/<Target>/`.
  Without `-Minutes` it behaves as before (`-Seconds` per target).
- `go run ./scripts/huntgen restore|docs|seeds` writes mutated SQLite files for `kipple restore` (`.hunt/restore`), generated
  OPML, Atom and RSS documents (`.hunt/docs`) and the small committed seeds (`internal/hunt/testdata/restore/*.seed`).
  The generators are in `internal/hunt` (`RestoreCases`, `RestoreFromSeed`, `OPMLFromSeed`, `AtomFromSeed`, `RSSFromSeed`)
  with `FuzzCheckRestoreStructured`, `FuzzCheckRestoreRaw`, `FuzzParseStructured` and `FuzzParseFeedStructured`.
- `go run ./scripts/scalegen gen -preset NAME` builds a scale library in `.hunt/scale/NAME`: `articles-1k`, `articles-10k`,
  `articles-100k`, `feeds-100`, `feeds-1000`, `feeds-10000`, `starred-heavy`, `long-history`. Flags you pass
  (`-feeds`, `-items`, `-stats-days`, `-starred-pct`, `-stats-mult`, `-dir`) override the preset.
- `go run ./scripts/crashtest [-rounds 200] [-dir DIR] [-max-ms 1500] [-seed 1]` kills a database writer at random moments
  and reopens the file each time: integrity_check ok, journal mode wal, no foreign key violated, every committed batch
  intact and whole. It prints `PASS` or one `FAIL` line per failed round and exits 1 on a failure.

## Node tools

`changelog.mjs`, `audit-report.mjs`, `check-links.mjs` and `uat-labels.mjs` each have a `*.test.mjs` beside them
(`node --test scripts/<name>.test.mjs`). `uat-labels.mjs [<git range>]` is read-only: it fails (exit 1) when an
`aria-label` removed or changed in `web/src` is still used by `web/uat/*.mjs` (see docs/maintainers/uat-plan.md). If it breaks: it
reads `git diff -U0 <range> -- web/src` and only sees labels written on the same line as the attribute
(`extractFragments`).

## Screenshots and clips

Both run from `web/` and take Playwright from `web/` through `scripts/maintainers/lib/shots.mjs`; its loopback check
and seed sign-in are used by `site-shots.mjs` only.

- `node ../scripts/maintainers/site-shots.mjs --readme ../docs/screenshots` writes the README's four stills;
  `--out <site>/screenshots --site <site>` writes the website's. It films a seeded local instance
  (`KIPPLE_SEED_SET=site npm run seed` in another terminal).
- `node ../scripts/maintainers/readme-clips.mjs --review <a scratch folder>` writes the README's five animated WebP
  clips (starter feeds, themes, layouts, fonts, scrolling) into `docs/screenshots`. It is one command with nothing
  else to start: it builds the web app when `web/dist` is missing or stale (the check `npm run seed` uses,
  `web/scripts/web-build.mjs`), builds Kipple, starts its own empty server on a free port with a temp data folder, creates an
  account, adds the ten starter feeds, waits for their articles, pictures and icons, films every clip there and stops
  the server. It stops with one line (exit code 2) when the feeds a clip films brought no articles, and Ctrl+C stops
  the server and deletes its temp folder. It needs Go, npm, ffmpeg and Chromium for Playwright, and internet access
  for the feeds. The articles are
  whatever the feeds publish that day, so look at every contact sheet and GIF copy in the scratch folder before
  committing the clips. `--only <names>` makes some of them. Frames are taken one step at a time, not recorded in real
  time, so the motion is smooth.

## Go tools for test assets

Standalone Go programs (`go run ./scripts/<name>`), each with a `main_test.go` (`go test ./scripts/<name>`). They use
synthetic content only and are not part of CI. Big outputs go under the gitignored `.hunt/` directory.

| Tool | What it does |
|---|---|
| `huntfeeds` | Writes a seeded set of weird synthetic feeds: a 10,000-entry feed, a 50 MB feed, huge content, thousands of enclosures, deeply nested HTML, duplicate and reused GUIDs, odd dates, mixed Atom/RSS namespaces, RSS 0.9x, RDF 1.0, JSON Feed, HTML served as a feed and a feed inside HTML. `go run ./scripts/huntfeeds -out .hunt/feeds [-seed 1] [-small]`; the same seed gives byte-identical files. |
| `badfeed` | A feed server that misbehaves on purpose, on loopback IP addresses only: slow drip, truncated bodies, redirect chains and loops, 304 variants, huge bodies, wrong encodings, gzip/deflate (also corrupt and bombs), chunked, 5xx bursts, 429 with Retry-After, wrong Content-Type, and a self-signed HTTPS port. `go run ./scripts/badfeed [-addr 127.0.0.1:1940] [-tls-addr 127.0.0.1:1941]`; the routes are in `routes()`. |

The fuzz seed lists live beside the code they feed: `testdata/seeds/*.txt` in `internal/{sanitize,opml,fetch,discover,filter,greader,store}`
and `internal/testseed/testdata/` for the URL, host and header lists several packages share. `internal/testseed` loads
them (one seed per line, `#` comments, a leading `"` means a Go string literal) and each `Fuzz*` target adds them with
`f.Add`, so every plain `go test` runs them. If a seed makes a target fail, keep it out of the list and record it.

## CI

The label guard (`uat-labels`) runs on every pull request (a 5 second text check, so it has no gate). The `tooling`
job (Windows, Pester 5.7.1 and PSScriptAnalyzer 1.25.0, pinned) runs on pull requests only, and only when the
`changes` job reports that `scripts/`, `.github/workflows/ci.yml`, `.gitignore` or `web/.gitignore` changed (the
tests copy the last two; `scripts/ci-changes.sh --scripts`, run from the base commit like the prose filter). It skips
only on an explicit `false`, so a failed gate runs it.
Both are separate jobs at the end of `.github/workflows/ci.yml`.

### hunt-tools-check.ps1

    pwsh scripts/maintainers/hunt-tools-check.ps1 [-Detailed] [-Race]

Checks that the tools the 1.1 bug hunt uses (Go linters, k6, nuclei, Playwright and its browsers, Lighthouse, ZAP, Java and
the rest) are installed, and prints one line: `OK: N tools present` or `MISSING: a, b (fix: ...)`. `-Detailed` adds one
version line per tool; `-Race` also runs the cgo check (`go test -race`). It changes nothing and is not part of CI.

If this breaks: the tool list is the `$script:HuntTools` table at the top of the script (name, command, fix hint); the
logic is `Invoke-HuntToolCheck`, tested with a fake runner in `hunt-tools-check.Tests.ps1`.

## Tests for the tools

    pwsh -NoProfile -Command "Invoke-Pester scripts/maintainers"

Pester 5.5 or later (`Install-PSResource Pester -Scope CurrentUser`). Native commands are mocked: no network, no push.
Lint: `pwsh scripts/ci-local.ps1 -Lint` (PSScriptAnalyzer with `scripts/PSScriptAnalyzerSettings.psd1`; findings of
severity Warning or Error fail it; fix them rather than suppress them).

### maintainers/new-opml-set.ps1

    pwsh scripts/maintainers/new-opml-set.ps1 [-Seed 1] [-OutDir .hunt/opml] [-Sample]

Writes a seeded, reproducible set of large and hostile OPML files: `huge-flat` (10,000 feeds), `huge-nested`
(5,000 feeds in 500 folders, 1 to 12 levels), `huge-nested-200`, `wide-folder` (3,000 feeds) and about 30
`hostile/` cases (duplicate URLs, bad schemes, encodings, XXE, truncation and more). All hosts are synthetic. The
default output dir `.hunt/` is gitignored; `-Sample` writes only small hostile files, which is what
`internal/opml/testdata/hostile` holds and `go test ./internal/opml` replays as fuzz seeds. Prints one `OK:` or
`FAIL:` line. Run by hand for load, import and fuzz work; it is not part of CI or the release gates.
If this breaks: `Get-HostileSet` builds each case; `new-opml-set.Tests.ps1` checks counts and determinism.
