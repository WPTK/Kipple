// Local dev backend with content.
//
//   npm run seed                 build and start Kipple on 127.0.0.1:1919 with a
//                                throwaway data dir, then import a few real feeds
//   npm run seed -- --keep       reuse the data dir from the last run
//   KIPPLE_DEV_DATA=D:\tmp\k npm run seed
//                                a directory this script did not create (no
//                                .kipple-dev-seed file) and that is not empty is
//                                never deleted unless you add -- --force
//
//   KIPPLE_SEED_SET=fresh npm run seed
//                                a server with NO account and no feeds, so it starts in setup mode: the setup wizard
//                                (docs/design.md §7.1e): open the address and create the account. Its stderr is also
//                                written to <data dir>/server-stderr.log. Nothing is imported.
//
// The web app is built first when web/dist is missing or older than its sources (otherwise the server would serve
// only its status page). KIPPLE_SEED_NO_BUILD=1 (or true, yes) skips that, for example right after a build.
//
// KIPPLE_SEED_SET=design seeds the design review's library (scripts/design-feeds.mjs): long and short titles, pictures
// of every shape, hundreds of unread articles, nested and empty folders, a failing feed, starred, read and muted
// articles and a saved search, all offline. It starts the fixture feed server on 127.0.0.1:1994 itself (or uses the
// one at KIPPLE_SEED_FEEDS_URL). scripts/maintainers/design-shots.mjs captures the app from it.
//
// KIPPLE_SEED_FEEDS_URL=http://127.0.0.1:1994 imports the five feeds of scripts/fixture-feeds.mjs (start it first) instead
// of the public ones, so no outside network is needed (CI uses this). Kipple only fetches loopback feeds that are
// allowed to, so each is added through the API with private-network access on.
//
// Then, in another terminal, `npm run dev` (Vite proxies /api and /img to
// 127.0.0.1:1919) and sign in as dev / dev-password-only-for-local-testing.
// The credentials below are for this throwaway local instance only; nothing
// here is used in production. Needs Go on PATH and network access for the feeds.
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DESIGN_EMPTY_FOLDERS, DESIGN_FEEDS, designFeedUrl } from "./design-feeds.mjs";
import { FIXTURE_FEEDS, serve as serveFixtureFeeds } from "./fixture-feeds.mjs";
import { buildWebIfStale } from "./web-build.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const dataDir = process.env.KIPPLE_DEV_DATA || join(tmpdir(), "kipple-dev");
const port = process.env.KIPPLE_DEV_PORT || "1919";
// KIPPLE_DEV_HOST: bind another local address, for example this machine's Tailscale address, to look at a build on a
// phone. Never a public address: the dev account's password is fixed and public.
const host = process.env.KIPPLE_DEV_HOST || "127.0.0.1";
const addr = `${host}:${port}`;
const keep = process.argv.includes("--keep");
const force = process.argv.includes("--force");
const SENTINEL = ".kipple-dev-seed";

// KIPPLE_SEED_SET=fresh: no account (so Kipple starts in setup mode) and no import.
const fresh = process.env.KIPPLE_SEED_SET === "fresh";

// Kipple reads no environment variable: the address and the data folder are flags (kipple serve --listen --data), and
// the dev account is made through the setup wizard's API once the server is up (ensureDevAccount).
const DEV_USER = "dev";
const DEV_PASSWORD = "dev-password-only-for-local-testing";
const kippleData = join(dataDir, "data");

const FEEDS = [
  ["Go Blog", "https://go.dev/blog/feed.atom"],
  ["Hacker News", "https://hnrss.org/frontpage"],
  ["xkcd", "https://xkcd.com/rss.xml"],
  ["Ars Technica", "https://feeds.arstechnica.com/arstechnica/index"],
  ["NASA", "https://www.nasa.gov/feed/"],
  ["BBC World", "https://feeds.bbci.co.uk/news/world/rss.xml"],
];

// KIPPLE_SEED_SET=site seeds the picture-forward set the kipple.cc screenshots are taken from (scripts/maintainers/site-shots.mjs),
// in a folder called "Less noise", instead of the default developer set.
const SITE_FEEDS = [
  ["Wikimedia Picture of the Day", "https://commons.wikimedia.org/w/api.php?action=featuredfeed&feed=potd&feedformat=atom"],
  ["Wikipedia Featured Article", "https://en.wikipedia.org/w/api.php?action=featuredfeed&feed=featured&feedformat=atom"],
  ["NASA Image of the Day", "https://www.nasa.gov/feeds/iotd-feed/"],
  ["Go Blog", "https://go.dev/blog/feed.atom"],
  ["Hacker News", "https://hnrss.org/frontpage"],
];
const site = process.env.KIPPLE_SEED_SET === "site";
const design = process.env.KIPPLE_SEED_SET === "design";
const fixtureBase = process.env.KIPPLE_SEED_FEEDS_URL?.replace(/\/+$/, "");
// A CI run seeds from the loopback fixture feeds only: without them the seed would fall back to public feeds and the
// run would depend on the network. Stop here, before anything is wiped; the workflow prints the seed log when it dies.
if (process.env.GITHUB_ACTIONS === "true" && !fixtureBase) {
  console.error("seed: KIPPLE_SEED_FEEDS_URL is empty in CI; refusing to seed from public feeds");
  process.exit(2);
}
const SEED = fixtureBase ? { folder: "Dev seed", feeds: FIXTURE_FEEDS.map(([t, n]) => [t, `${fixtureBase}/feed/${n}.xml`]) } : site ? { folder: "Less noise", feeds: SITE_FEEDS } : { folder: "Dev seed", feeds: FEEDS };

// The data dir is wiped on every run without --keep, so only ever delete a directory this script
// created (it leaves a sentinel file; older runs are recognised by their seed.opml layout) or an
// empty one. Anything else needs --force, and even then
// never a filesystem root, the home directory or the temp directory itself.
function wipeDataDir() {
  if (!existsSync(dataDir)) return;
  const resolved = resolve(dataDir);
  const forbidden = [parse(resolved).root, resolve(homedir()), resolve(tmpdir())].map((p) => p.toLowerCase());
  if (forbidden.includes(resolved.toLowerCase())) {
    console.error(`refusing to delete ${resolved}: set KIPPLE_DEV_DATA to a dedicated directory`);
    process.exit(1);
  }
  const entries = readdirSync(dataDir);
  const empty = entries.length === 0;
  // Runs from before the sentinel existed left seed.opml plus only these entries.
  const legacy =
    entries.includes("seed.opml") && entries.every((e) => ["data", "kipple", "kipple.exe", "seed.opml"].includes(e));
  const ours = entries.includes(SENTINEL);
  if (!ours && !empty && !legacy && !force) {
    console.error(
      `refusing to delete ${resolved}: it was not created by this script (no ${SENTINEL}).\n` +
        "Point KIPPLE_DEV_DATA at a new directory, run with --keep, or pass --force to delete it anyway.",
    );
    process.exit(1);
  }
  rmSync(dataDir, { recursive: true, force: true });
}

// The dev port is Kipple's own default, so a real Kipple may already listen there. Refuse rather than start a second
// server that cannot bind, and never mistake that instance for the one this script starts (waitReady below).
async function refuseIfTaken() {
  try {
    await fetch(`http://${addr}/healthz`, { signal: AbortSignal.timeout(1500) });
  } catch (e) {
    if (e?.name !== "TimeoutError") return; // connection refused: the address is free
    // A listener that accepts but does not answer is still taken.
  }
  console.error(
    `refusing to start: something already answers on http://${addr} (another Kipple?).\n` +
      "Stop it, or set KIPPLE_DEV_PORT to a free port (for example KIPPLE_DEV_PORT=1920) and point `npm run dev` at it with KIPPLE_DEV_BACKEND.",
  );
  process.exit(1);
}

await refuseIfTaken();
if (!keep) wipeDataDir();
mkdirSync(kippleData, { recursive: true });
writeFileSync(join(dataDir, SENTINEL), "Created by web/scripts/seed.mjs; deleted and recreated on each run without --keep.\n");

// The web build is embedded in the binary, so build it first when it is missing or older than its sources.
if (!/^(1|true|yes)$/i.test(process.env.KIPPLE_SEED_NO_BUILD ?? "")) {
  const status = buildWebIfStale(root);
  if (status !== 0) process.exit(status);
}

const bin = join(dataDir, process.platform === "win32" ? "kipple.exe" : "kipple");
console.log("building Kipple ...");
const build = spawnSync("go", ["build", "-o", bin, "./cmd/kipple"], { cwd: root, stdio: "inherit" });
if (build.status !== 0) process.exit(build.status ?? 1);

const opmlPath = join(dataDir, "seed.opml");
const outlines = SEED.feeds.map(([t, u]) => `    <outline type="rss" text="${t}" title="${t}" xmlUrl="${u}"/>`).join("\n");
writeFileSync(opmlPath, `<?xml version="1.0"?>\n<opml version="2.0"><head><title>Kipple seed</title></head><body>\n  <outline text="${SEED.folder}">\n${outlines}\n  </outline>\n</body></opml>\n`);

const server = spawn(bin, ["serve", "--listen", addr, "--data", kippleData], { stdio: fresh ? ["ignore", "inherit", "pipe"] : "inherit" });
if (fresh) {
  // Keep a copy of the server log where a script (web/uat/wizard.mjs) or a person can read it.
  const log = createWriteStream(join(dataDir, "server-stderr.log"));
  server.stderr.on("data", (chunk) => {
    process.stderr.write(chunk);
    log.write(chunk);
  });
}
// However this script ends, a failed seed included, the server ends with it.
process.on("exit", () => server.kill());
const stop = () => process.exit(0);
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
server.on("exit", (code) => process.exit(code ?? 0));

/**
 * Where the design feeds are served: KIPPLE_SEED_FEEDS_URL, or a fixture feed server this script starts on 1994. When
 * 1994 is taken it uses a free port instead, never the server already there, which may be an older build without the
 * design feeds. The feeds keep that address, so a --keep run that gets another port shows them as failing.
 */
async function designFeedBase() {
  if (fixtureBase) return fixtureBase;
  const server = await serveFixtureFeeds(1994).catch((e) => {
    if (e.code !== "EADDRINUSE") throw e;
    return serveFixtureFeeds(0);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function waitReady() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://${addr}/healthz`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("server did not become ready");
}

const origin = `http://${addr}`;
const hdr = { "Content-Type": "application/json", "X-Kipple-Client": "web", Origin: origin };

/**
 * A new data folder starts in setup mode: make the dev account the way the wizard does (a password, no Cloudflare
 * Access), skip the onboarding steps, and turn the log down to warnings. A kept folder already has its account.
 */
async function ensureDevAccount() {
  const inst = await (await fetch(`${origin}/api/instance`, { headers: { Accept: "application/json" } })).json();
  if (!inst.setup) return;
  const made = await fetch(`${origin}/api/setup/account`, { method: "POST", headers: hdr, body: JSON.stringify({ username: DEV_USER, password: DEV_PASSWORD }) });
  if (made.status !== 201) throw new Error(`seed: creating the dev account failed (${made.status} ${await made.text()})`);
  const cookie = made.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  for (const [path, body] of [["/api/onboarding/complete", {}], ["/api/settings", { "server.log_level": "warn" }]]) {
    const r = await fetch(`${origin}${path}`, { method: path === "/api/settings" ? "PATCH" : "POST", headers: { ...hdr, Cookie: cookie }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`seed: ${path}: ${r.status} ${await r.text()}`);
  }
}

/** Signs in as the seed's account; returns `post(path, body)`, `put(path, body)` and `get(path)` for the API. A refused request ends the seed. */
async function apiSession() {
  const login = await fetch(`${origin}/api/auth/login`, { method: "POST", headers: hdr, body: JSON.stringify({ username: DEV_USER, password: DEV_PASSWORD }) });
  const cookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  if (!login.ok || !cookie) throw new Error(`seed sign-in failed (${login.status})`);
  const call = async (method, path, body) => {
    const r = await fetch(`${origin}${path}`, { method, headers: { ...hdr, Cookie: cookie, Accept: "application/json" }, body: body && JSON.stringify(body) });
    if (!r.ok) throw new Error(`seed: ${method} ${path}: ${r.status} ${await r.text()}`);
    return r.json();
  };
  const post = (path, body) => call("POST", path, body);
  const put = (path, body) => call("PUT", path, body);
  const get = (path) => call("GET", path);
  /** Imports an OPML document the way the app does (a multipart upload). */
  const importOpml = async (xml) => {
    const form = new FormData();
    form.append("file", new Blob([xml], { type: "text/x-opml" }), "seed.opml");
    const r = await fetch(`${origin}/api/opml`, { method: "POST", headers: { "X-Kipple-Client": "web", Origin: origin, Cookie: cookie }, body: form });
    if (!r.ok) throw new Error(`/api/opml: ${r.status} ${await r.text()}`);
  };
  return { post, put, get, importOpml };
}

// The fixture feeds are on loopback, which a feed may fetch only when it is allowed to, so they go in through the API.
async function addFixtureFeeds() {
  const { post } = await apiSession();
  const folder = await post("/api/folders", { name: SEED.folder, parent_id: null });
  for (const [title, url] of SEED.feeds) await post("/api/feeds", { url, title, folder_id: folder.id, allow_private_net: true });
  await post("/api/refresh", {});
}

// The design review's library (design-feeds.mjs) in its folders, then some state: stars, reads, a mute filter and a
// saved search, so the Starred, Muted and saved-search views are not empty.
async function addDesignFeeds(base) {
  const { post, put, get, importOpml } = await apiSession();
  const folders = new Map();
  const folderOf = async (path) => {
    let parent = null;
    for (let i = 0; i < path.length; i++) {
      const key = path.slice(0, i + 1).join("/");
      if (!folders.has(key)) folders.set(key, (await post("/api/folders", { name: path[i], parent_id: parent })).id);
      parent = folders.get(key);
    }
    return parent;
  };
  for (const name of DESIGN_EMPTY_FOLDERS) await folderOf([name]);
  const ids = {};
  for (const f of DESIGN_FEEDS.filter((x) => !x.fails)) {
    const added = await post("/api/feeds", { url: designFeedUrl(f, base), title: f.title, folder_id: await folderOf(f.folder), allow_private_net: true });
    ids[f.slug] = added.feed.id;
  }
  const dead = DESIGN_FEEDS.filter((x) => x.fails).map((f) => `<outline type="rss" text="${f.title}" title="${f.title}" xmlUrl="${designFeedUrl(f, base)}"/>`);
  await importOpml(`<?xml version="1.0"?><opml version="2.0"><head><title>design</title></head><body>${dead.join("")}</body></opml>`);
  await post("/api/filters", {
    name: "Sponsored", enabled: true, scope: "global", folder_id: null, feed_id: null, kind: "text", terms: ["Sponsored"], fields: ["title"],
    case_sensitive: false, whole_word: true, fold_diacritics: true, invert: false, action: "mute",
  });
  await post("/api/saved-searches", { name: "Bridges", q: "bridges" });
  await post("/api/refresh", {});
  /** The newest articles of a feed, once it has at least `n`. */
  const fetched = async (slug, n) => {
    for (let i = 0; i < 60; i++) {
      const items = (await get(`/api/items?view=all&feed=${ids[slug]}&limit=100`)).items ?? [];
      if (items.length >= n) return items;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`seed: the design feed ${slug} had fewer than ${n} articles after 30 s`);
  };
  const ledger = await fetched("ledger", 100);
  const essays = await fetched("essays", 2);
  // Read the older half of the first page, so a list shows read and unread rows together; star a few of each.
  await post("/api/items/mark-read", { ids: ledger.slice(50).map((it) => it.id), read: true, reason: "bulk" });
  for (const it of [...ledger.slice(1, 4), ...ledger.slice(60, 62), ...essays.slice(0, 2)]) await put(`/api/items/${it.id}/star`, { starred: true });
}

await waitReady();
if (fresh) {
  console.log(`\nKipple is running at http://${addr} in SETUP MODE (no account). Its log is ${join(dataDir, "server-stderr.log")}.`);
  console.log("Open the address and create the account. Ctrl-C stops the server.");
} else {
  await ensureDevAccount();
  if (design) await addDesignFeeds(await designFeedBase());
  else if (fixtureBase) await addFixtureFeeds();
  else {
    const imp = spawnSync(bin, ["import", "--data", kippleData, opmlPath], { stdio: "inherit" });
    if (imp.status !== 0) throw new Error("seed: the import failed, so no feeds were added");
  }
  console.log(`\nKipple is running at http://${addr}  (sign in as ${DEV_USER} / ${DEV_PASSWORD})`);
  console.log("Feeds fetch over the next minute. Run `npm run dev` for the hot-reloading UI. Ctrl-C stops the server.");
}
