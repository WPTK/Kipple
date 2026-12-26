# Releasing Kipple

Every release, including alphas. Work top to bottom; do not deploy with a step open. The steps that protect production
(the exact green commit, the off-box copy, the migration rehearsal, the deploy, the rollback) apply to every
release. The test gates scale with what changed (see "Gates scale with what changed" below).

## Versioning

SemVer. Prereleases are `-alpha.N`, `-beta.N`, `-rc.N` (in that order; `N` counts up from 1). Alpha may change
anything, including the schema; beta is feature-complete; rc changes only fix bugs. Breaking changes to the
Reader API, the backup format or the settings keys need a major bump once 1.0.0 is out, a minor bump before.

### Gates scale with what changed

Pick the tier from the diff since the last gated commit (the last commit that went through the tier's gates), not from
the kind of release.

| What changed | Gates |
|---|---|
| Docs, test-only, release-commit, dependency or log-line changes | CI green on the exact head; govulncheck for any dependency change. No fuzz, no Suite 1; the review is a short one of the small diff (step 2). |
| Code that parses, authenticates, migrates or renders UI | The full set, once, on the commit being tagged: a whole-diff review first, the fixes, then (once, on the final commit) two Go test runs, fuzz and Suite 1. Gates are re-run only if code changed after the last run; not repeated on every rc patch. |
| Anything that changes the schema | The above plus the migration rehearsal on a copy of the live snapshot (Suite 4). |

Kept for every release because they paid for themselves: tag only on the exact green commit, the off-box copy before a
deploy, the migration rehearsal (Suite 4), a review of every deploy, and deterministic tests (no
wall-clock waits).

Related tiny changes (docs, `changes/` entries, wording, config tweaks) land as one batch PR, so the release has one review
and one CI wait for them; code fixes with different root causes stay separate PRs.

### Version path to 1.0.0

The 0.8.0 line ends at `0.8.0-beta.8`. Features landed after it, so the next line is `0.9.0` (new features mean a minor
bump): `0.9.0-beta.1` (the bug fixes plus those features), then `1.0.0-rc.N`, then `1.0.0`. A candidate for 1.0.0 is named
`1.0.0-rc.N`, never `0.9.0-rc.N`. A release candidate adds no features, so a feature lands in a beta. Neither `0.8.0` nor
`0.9.0` ships as a stable release. A change that needs no schema or Reader API change and is small may go into
`1.0.0-rc.1` instead if the PR says why; the rc rule (bug fixes only) is the test.

- **Alpha → beta.1:** only once every planned feature has shipped and `uat-plan.md` Suites 1, 2 and 4 have been
  executed clean of open P0/P1 defects. Feature-complete means verified, not declared: beta itself adds no new
  features, only fixes.
- **Beta → rc.1:** Suites 1, 2 and 4 re-verified on the beta build, plus the beta's own soak (the owner's real daily
  use, about three days, zero new P0/P1 defects). A regression found in the soak resets it on the next build. RC then means "only fixing what the soak or UAT found," not
  starting a fresh test cycle.
- **Suite 3 (owner-only device checks) is not a promotion gate at any step.** The owner runs it informally on his own
  devices as he uses each build. If it surfaces something real, that becomes its own tracked fix and does not block a
  release that is otherwise ready.
- **RC → 1.0.0:** one soak at the release candidate (a few days of the owner's real use, zero new P0/P1), then the
  written 1.0 readiness checklist, `release-checklist.md`. The owner signs it with one yes; that yes cuts 1.0.0.
  There is no second soak and no go/no-go meeting. The checklist includes GitHub private vulnerability reporting still
  on (`SECURITY.md` depends on it), the documentation run and the first-time Docker walkthrough.
- A regression found during a soak resets that soak's clock (a new rc.N or a return to beta.N+1, whichever the
  defect's severity warrants) rather than being patched in place while the clock keeps running.

## Before the tag

1. **CI is green on the exact commit** you will deploy (not on a nearby one), checked again after the review fixes of
   step 2 and the release commit of step 6. Push first; nothing deploys from an unpushed tree.
2. **Review first, then fix, then the gates.** Every deploy gets a whole-diff review of the
   diff since the last gated commit (the same baseline as the tier table); fix every finding. The tier only
   sets how much more is run: for the second tier above the review covers the whole diff, for the first it is a short
   review of a small diff. When every PR in the release already had a high review, this release-gate review is scoped
   to what per-PR reviews cannot see (cross-PR interactions, migrations, the release workflow, new tooling); a delta
   review after the fixes covers only the fix commits.
3. **The expensive gates, once, on the final commit, only for the second tier above** (code that parses, authenticates, migrates
   or renders UI; skip them for docs, test-only, release-commit, dependency or log-line changes). They are two Go test runs, fuzz, the starter-feed
   liveness check (`node scripts/check-starter-feeds.mjs`, needs network; a dead feed in `starter/feeds.json` fails it),
   Suite 1 and, for a schema change, the migration rehearsal (Suite 4). Run them after the review in step 2 and its fixes, never
   before, and re-run them only if code changed after the last run. `scripts/maintainers/release-gates.ps1 [-Ref <sha>]` runs everything except
   Suite 1 and Suite 4, one at a time (timing tests flake under load), on a detached worktree of a printed full sha and prints a
   pass/fail table.
   **Fuzz, on the tag commit:** `gh workflow run fuzz.yml --ref <tag commit> -f release=true`, then one blocking
   `gh run watch <run id> --exit-status` (find the id with `gh run list -w fuzz.yml -L 1`). It runs the same
   `scripts/fuzz.ps1` in four shards, 60 s per target (slow targets get 2 to 3 times that) plus the release-only `FuzzAPISequence`
   at 300 s, and finishes in about twenty minutes. Each shard's summary lists every target's executions and result and
   how many corpus caches were restored. It must finish green; a failed shard names the failing input in its log.
   To reproduce one target by hand: `scripts\fuzz.ps1 -Filter <Target>` (`-List` shows them; `-Release` adds the release-only ones).
   A failure writes `testdata\fuzz\<Target>\<hash>` in the package: fix the bug, keep that file as a regression seed.
   **UAT Suite 1, also by hand:** in `web/`, `npm run seed` (it builds the web app when `web/dist` is missing or stale, then stays in the
   foreground), then in a second terminal, once the feeds have fetched (about a minute), `npm run uat` and the single-purpose
   flows (`npm run uat:folders`, `uat:feeds`, `uat:states`, `uat:keyboard`, `uat:offline`, `uat:downloads`, and `uat:images`, or all of them with `npm run uat:all`)
   against that seeded local instance (never the live one; see `uat-plan.md`, Suite 1). The `Browser UAT` workflow runs the
   same on every pull request that changes code (Chromium, WebKit and Firefox; Chromium alone when the change is only docs, tests or
   the tools module), and nightly on `main`; it does not run on a push to `main`, so dispatch it on the tagged commit
   (`gh workflow run browser-uat.yml --ref <tag>`) and read its result there. Run it by hand otherwise only to reproduce a failure. The run must finish with exit code 0, or every remaining finding must be in
   `web/uat/waivers.json` with the owner's reason.
   **Walk every screen in a real browser, by hand, for the second tier.** The scripted flows check what someone thought to
   script; the walk finds what nobody did. On the seeded instance, at the mobile preset (375 px wide, touch) and on desktop
   (1280 px), open each screen and use what is on it, not only what changed: Unread, Starred, a feed's list and a folder's
   list, an article (reader, original, share, star), Search and a saved search, Feeds (select, move, delete, new, rename and
   delete folder, Edit, Add feed, Import feeds from a file (OPML) with a file that is not OPML), Health, Stats and Wrapped, every Settings
   section, and the sign-in and setup screens. Then every download, saving the file and opening it: Export feeds to a file (OPML), the
   statistics export (CSV), the backup (zip) and any export a new screen added. A saved file that is an error message, a
   control that opens something when it should select it, and a list left behind after a delete are found only this way.
   Then the phone-size shakedown (`uat-plan.md`, Suite 6) at the six iPhone sizes in both orientations. Run the browser
   passes alone on the machine, and re-run any failure by itself on a fresh seed before calling it a bug (`uat-plan.md`,
   "Harness pitfalls"); what cannot run from the development machine is listed there as owner items.
   Note what was driven, and the browser, in the release notes of the step 6 commit or the PR; anything found is fixed
   (and gets a flow in `web/uat/`) before the tag.
   Independent steps before the tag (docs, site, history, the restore drill, Suite 2, static gates) may run at once on
   separate instances; the tag, the release workflow, the deploy and Suite 5 are strictly in that order
   (`uat-plan.md`, "Running suites in parallel").
4. **CHANGELOG.md:** `node scripts/changelog.mjs preview` shows what is pending; add a one-paragraph
   `changes/_intro.md` if the release needs an intro. `node scripts/changelog.mjs release X.Y.Z` (`--dry-run` first) folds
   the `changes/` fragments into a new `## [X.Y.Z] - date` section, updates the compare links, deletes the
   fragments and sets the example image tag in `docker-compose.pull.example.yml` and `docs/deploy.md` to
   X.Y.Z (a prerelease leaves them at the newest stable version; `changelog.mjs check`, run by CI, fails when one names
   another). Review the diff
   (`changes/README.md`).
5. **THIRD_PARTY_NOTICES.md:** regenerate with `node scripts/gen-notices.mjs` (after `cd web && npm ci`; after any dependency change at least).
   Any dependency change also needs a govulncheck run. For a minor or major release, also compare the images the release
   build starts with their tags ("Release build images", below).
6. Commit `chore(release): X.Y.Z`, push, wait for CI on that commit.

## Deploy

7. **Off-box database copy first:** take the in-app backup zip (or `docker cp` the nightly
   `/data/backup/kipple-snapshot.db`, never the live `kipple.db`; see docs/deploy.md) and store it somewhere other than
   the Kipple server. Note the pre-migration snapshot name the app writes on start. From the dev machine:

       ssh <kipple-server> 'docker cp kipple:/data/backup/kipple-snapshot.db /tmp/k.db' && scp <kipple-server>:/tmp/k.db <offbox-dir> && ssh <kipple-server> 'rm /tmp/k.db'
8. **Tag the deployed commit:** `git tag -a vX.Y.Z -m "Kipple X.Y.Z"` on the exact commit, then `git push origin vX.Y.Z`.
   Never move, delete or reuse a pushed tag; a bad release gets a new version.
   The tag push also starts `.github/workflows/release.yml`, which tests the tagged commit again, builds a multi-arch
   (amd64 and arm64) image, scans and smoke-tests it, then tags and signs it on `ghcr.io/wptk/kipple` (below).
9. **Deploy the tag, only the named service.** The tag, not `main`, is what gets built. The commands below build it on the server; to run the signed release image instead, pull it by its digest as shown under "Rollback" (a local helper script can do that too):

       ssh <kipple-server> 'cd <checkout> && git fetch --tags --force && git checkout vX.Y.Z && docker compose -f <stack>/docker-compose.yml build --build-arg VERSION=vX.Y.Z --build-arg VCS_REF=$(git rev-parse HEAD) --build-arg BUILD_DATE=$(date -u +%Y-%m-%dT%H:%M:%SZ) kipple && docker compose -f <stack>/docker-compose.yml up -d kipple'
       ssh <kipple-server> 'cd <checkout> && git checkout main'

   `git checkout vX.Y.Z` leaves the checkout on a detached HEAD; the second line puts it back on `main` once the image
   is built (the running container is not affected). `VERSION`, `VCS_REF` and `BUILD_DATE` reach the build as `--build-arg` options on `docker compose build`; `.git` is not in
   the build context, so without them the binary reports version `dev` and the About screen shows the commit and build
   date as "unknown". Pass all three, not only the version. Never a bare `up`/`down`.
10. **Verify:** `ssh <kipple-server> 'docker exec kipple /kipple version'` prints `vX.Y.Z`; container healthy; `docker logs kipple` shows the migrations that were expected and no errors;
    `/api/greader.php` answers to a Reader API client; a refresh completes; memory stays flat after a few minutes (`docker stats`).
11. **GitHub Release** from the tag, with the CHANGELOG section as the notes (`node scripts/changelog.mjs notes X.Y.Z > notes.md`, then `gh release create vX.Y.Z --notes-file notes.md`). `-alpha`, `-beta` and `-rc` releases are marked pre-release
    (`--prerelease`), unless the owner says otherwise for that release; that choice is per release and is not a default.
    Write the notes by the style rules in `changes/README.md` (short, flat, no explaining); a release body is the
    CHANGELOG section plus the image block, nothing added by hand.
    Every pushed tag has one; keep it that way. For 1.0.0 the notes carry a known-issues list.

    **Container image:** the Release workflow must be green first (Actions > Release). It publishes `X.Y.Z` (a stable
    release also `latest`, `X` and `X.Y` **only when this tag is the highest stable tag overall, in its major, or in
    its minor respectively**, so an older patch or a re-run never moves them backwards; a prerelease never moves `latest`
    or a floating tag), extracts the SBOM BuildKit embedded in the image (`kipple-X.Y.Z.sbom.json`, SPDX per platform),
    signs the digest and the SBOM file with cosign (keyless; `kipple-X.Y.Z.sbom.json.sigstore.json`; the verify
    commands need cosign 3 or later) and writes an "image-notes" block (the digest, the `cosign verify` command for the
    image, the SBOM's sha256 and how to regenerate it, and the `cosign verify-blob` command for the SBOM and its bundle)
    to its job summary and to the `image-notes` artifact, which also holds the SBOM file and its signature
    bundle. The Release is normally created after the run, so download the artifact, append `image-notes.md` to the
    notes and attach the SBOM file and the bundle, so each version maps to exactly one digest and one SBOM. `scripts/maintainers/release-publish.ps1 -Tag vX.Y.Z (-Prerelease | -Full) [-WhatIf]` does the steps below in order, with the exact per-tag identity, and stops before creating the release if a check fails; the manual commands follow:

        gh run download <run-id> -n image-notes
        cat image-notes.md >> notes.md
        gh release create vX.Y.Z --notes-file notes.md kipple-X.Y.Z.sbom.json kipple-X.Y.Z.sbom.json.sigstore.json

    (If the Release already exists when the run finishes, the workflow appends the block and uploads the SBOM and its
    bundle itself.) The notes block uses the exact identity of that release's run
    (`--certificate-identity https://github.com/WPTK/Kipple/.github/workflows/release.yml@refs/tags/vX.Y.Z`): the regexp
    below accepts any release run, so it would still pass if `X.Y.Z` were re-pointed at another release's digest or
    another release's SBOM and bundle were renamed, while the exact identity fails then. The regexp stays the general
    policy (README, the workflow's own checks). Check the signatures by hand (cosign 3 or later):

        cosign verify ghcr.io/wptk/kipple:X.Y.Z \
          --certificate-identity-regexp '^https://github\.com/WPTK/Kipple/\.github/workflows/release\.yml@refs/tags/v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-(alpha|beta|rc)\.[1-9][0-9]*)?$' \
          --certificate-oidc-issuer https://token.actions.githubusercontent.com

        cosign verify-blob kipple-X.Y.Z.sbom.json --bundle kipple-X.Y.Z.sbom.json.sigstore.json \
          --certificate-identity-regexp '^https://github\.com/WPTK/Kipple/\.github/workflows/release\.yml@refs/tags/v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-(alpha|beta|rc)\.[1-9][0-9]*)?$' \
          --certificate-oidc-issuer https://token.actions.githubusercontent.com

    The image's `org.opencontainers.image.version` is `X.Y.Z` (the tag without its `v`, the string you pull), `created`
    is the commit time and `kipple version` prints `vX.Y.Z`. The `X.Y.Z` image tag is immutable: the workflow refuses
    to publish if it already exists with another digest. So **if a run fails part-way, use "Re-run failed jobs", never
    "Re-run all jobs"**: a full re-run rebuilds, gets a new digest and is refused at the Tag step (the Tag step comes after signing and attesting, so a pullable `X.Y.Z` always has its signature). "Re-run failed jobs" re-runs the whole failed job from its first step: the SBOM is read again, signing and attesting are repeated (harmless) and Tag finds the tag already on the same digest and does nothing. A tag whose image was
    never published and whose commit is wrong gets a new version, as ever.

    **Who may create `v*` tags is not something the workflow can enforce**: it signs whatever tag reaches it, and the
    signature identity only says "this workflow at some `v*` tag". The repository therefore has a **ruleset,
    "Protect Release Tags", active on `refs/tags/v*`**, with rules for creation, update, deletion and non-fast-forward
    (Settings > Rules). The workflow itself checks that the tag is annotated, well formed (no leading zeros) and on
    `main`.

    The floating-tag job and the rollback share one lock, so two releases cannot interleave their tag moves. GitHub
    keeps only one pending run per lock: if you push several tags in quick succession, a run of the floating-tag job that
    shows as cancelled must be re-run by hand (it recomputes from the tags as they are then).

    **First image only (one time, owner):** the GHCR package starts private. In the repository's Packages, open
    `kipple`, confirm it is linked to `WPTK/Kipple` (the `org.opencontainers.image.source` label does that) and change
    its visibility to public; until then anonymous pulls fail.
12. **Website** (`WPTK/kipple-website`, kipple.cc, GitHub Pages from `main`), once the Release is published. The site names no version, so most releases need nothing here:
    - **Install command:** the site's Install section shows the README's `docker run` command with the `latest` tag, one
      flag per line. If this release changed that command, change the site too.
    - **Screenshots, only when the UI visibly changed** (a release with no visible UI change keeps the old ones): in the Kipple repo, `cd web`, then `KIPPLE_SEED_SET=site npm run seed` (foreground; wait about a
      minute for the feeds), and in a second terminal
      `node ../scripts/maintainers/site-shots.mjs --out <site>/screenshots --site <site>`. It writes the four WebP files at the sizes the
      site's design system names and re-renders `og.png`. Look at all five before committing. Update the capture note
      in the site's `design-system/DESIGN-SYSTEM.md` (section 10, `screenshots/`) with the new commit and the article shown.
    - Open a PR in the site repo and merge it; the merge is what publishes.
    - **README screenshots, same condition** (only when the UI visibly changed): re-seed first
      (`KIPPLE_SEED_SET=site npm run seed`), because the README shots choose a layout and that is saved to the seeded
      account. Then `node ../scripts/maintainers/site-shots.mjs --readme ../docs/screenshots` writes four WebP files into the Kipple repo:
      `desktop` and `phone`, each with `-light` and `-dark`. They show different views than the site's. Look at all
      four, and commit them in the next docs PR.
    - **README clips, only when a screen they show changed** (the Aa panel and the themes and fonts in it, the layout
      menu and the layouts, a phone list and article, or the starter-feed picker and the Unread list after it): from
      `web/`, `node ../scripts/maintainers/readme-clips.mjs --review <a scratch folder>` writes the five
      `clip-*.webp` files into `docs/screenshots`. It is one command: it starts its own throwaway Kipple, adds the
      starter feeds and films the clips on their articles. It needs Go, npm, ffmpeg, Chromium for Playwright
      (`npx playwright install chromium` from `web/`) and internet access. The articles are
      whatever the feeds publish that day, so look at every contact sheet and GIF copy in the scratch folder before
      committing the clips.

## Rolling back `latest`

Tags are never moved, so a bad stable image is superseded by the next patch version. Until that exists, run the
Release workflow by hand (Actions > Release > Run workflow) with `repoint_latest` set to the last good stable tag
(`vX.Y.Z`) and `allow_older` ticked (a rollback is by definition not the highest tag; without the box the run refuses,
which catches a typo). It verifies that version's signature and re-points `latest`, `X.Y` and `X` at its digest without a
rebuild. Prereleases are refused. Signed digests are never deleted. Until a higher patch of the rolled-back line
ships, later releases of that line do not move `latest` past the bad tag, because the bad tag is still the highest.

## Rollback

Follow docs/deploy.md, "Roll back an upgrade that migrated the schema": stop the service, restore the pre-migration
snapshot with the still-built new image, then start the previous version. On the Kipple server that is (while the build-from-tag
deploy of step 9 is in use):

       ssh <kipple-server> 'cd <stack> && docker compose stop kipple'
       ssh <kipple-server> 'cd <stack> && docker compose run --rm -T --no-deps kipple restore /data/backup/pre-migration-<old>-<new>-<ns>.db --yes'
       ssh <kipple-server> 'cd <checkout> && git fetch --tags --force && git checkout <previous tag>'
       ssh <kipple-server> 'cd <stack> && docker compose build --build-arg VERSION=<previous tag> --build-arg VCS_REF=$(git -C <checkout> rev-parse HEAD) --build-arg BUILD_DATE=$(date -u +%Y-%m-%dT%H:%M:%SZ) kipple && docker compose up -d kipple'
       ssh <kipple-server> 'cd <checkout> && git checkout main'

With the pull-by-digest deploy, put the previous image's digest back in the `image:` line and `pull kipple` then `up -d kipple`
instead of the three git/build lines.
Never copy a snapshot over the volume's `kipple.db` by hand: the `-wal` and `-shm` files left beside it would be
replayed onto the copy and corrupt it; `kipple restore` handles them. The database may have moved forward, so a rollback
across a migration always goes through the snapshot. Record what happened in the CHANGELOG or the diary; ship the fix as the next version.

## Badges and supply-chain checks

The README shows four badges: CI, release, license and the image. Two more checks need a one-time setup by the owner
(they no longer have a README badge, but the checks still run):

- **Test coverage (Codecov).** Sign in to codecov.io with GitHub, add `WPTK/Kipple`, and put the upload token in the
  repository secret `CODECOV_TOKEN` (Settings > Secrets and variables > Actions). CI uploads the Go profile and the web
  lcov report (flags `go` and `web`) only when the secret exists, so fork PRs and the state before setup do not fail.
  The badge is empty until the first upload on main. Coverage is visibility only (`codecov.yml`, `sqa-plan.md`):
  no status check gates a merge.
- **OpenSSF Scorecard.** `.github/workflows/scorecard.yml` needs no secret. It publishes after its first run on main
  (Actions > Scorecard > Run workflow to trigger it by hand); until then the badge says "invalid repo path". It then
  reruns weekly and on branch protection changes.

### Actions lockfile

`.github/workflows/actions.lock` pins every action the workflows use, and the actions those call, to a commit. The
`zizmor` workflow runs `gh actions-lock --verify --no-interactive` and fails with "Not pinned" or "Unused lockfile
entry" when a workflow's `uses:` lines and the lockfile disagree. That is the first thing to check on a pull request
that bumps or adds an action. GitHub's documentation says Dependabot regenerates the matching lockfile entry in the same
pull request; if one arrives with the check failing, regenerate it on the branch and push:

```
gh extension install github/gh-actions-lock --pin v0.5.1
node scripts/relock-actions.mjs
```

`gh actions-lock` on its own rewrites every `uses:` line to a tag. The script runs it on a scratch copy, so the
workflows keep their full commit SHA and version comment, and keys the lockfile by the commits the tool resolved. The extension version is set in
`zizmor.yml` (`--pin`); bump it there and here together, on purpose. zizmor itself is pinned in the same file
(`version:`).

Workflows call this repository's own composite actions as `$/.github/actions/...`, not `./...`. The extension then
locks the actions those composites use under each workflow that calls them, and the runner refuses a job without those
pins. A `./` call to a composite is not followed. The runner reads a `$/` action from the source archive, so
`.gitattributes` keeps `.github/actions` in it (`scripts/relock-actions.test.mjs` checks this). `release.yml` keeps `./.github/workflows/ci.yml` for the reusable
workflow: the lockfile does not pin `jobs.<id>.uses`, and the actions `ci.yml` uses are locked under `ci.yml`.

### Release build images

`release.yml` names the three images it starts by tag and digest: BuildKit (`moby/buildkit`), the SBOM scanner
(`docker/buildkit-syft-scanner`) and the emulator for arm64 (`tonistiigi/binfmt`, in two jobs: `build` and `smoke`).
BuildKit and the emulator run privileged. Dependabot does not bump these images, and `scripts/toolchain.test.mjs` only
checks that each has a digest. Before a minor or major release, and when the release build breaks without a change of
ours, compare each with its tag:

    docker buildx imagetools inspect moby/buildkit:buildx-stable-1

Its `Digest:` line is what follows the `@` in the workflow. A new one comes in by pull request, like any version.
