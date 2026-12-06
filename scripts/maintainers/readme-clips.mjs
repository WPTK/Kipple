// Makes the README's moving pictures: five short animated WebP clips of the real app, written into docs/screenshots.
//
//   KIPPLE_SEED_SET=site npm run seed              (in one terminal; wait two minutes for the feeds and their icons)
//   node ../scripts/maintainers/readme-clips.mjs   (in another, from web/)
//
//   clip-themes.webp         desktop: the Aa panel switches the colour theme five times, then back
//   clip-fonts.webp          phone: the Aa panel switches the reading font of an open article, then back
//   clip-layouts.webp        desktop: the list switches between five layouts, then back
//   clip-scrolling.webp      phone, dark: scrolls a list of photos, opens one, scrolls its text, goes back
//   clip-starter-feeds.webp  desktop: first-run setup on a new, empty server, ticking starter feeds, landing in the app
//
// Needs ffmpeg on PATH (it encodes the WebP files), Chromium for Playwright (`npx playwright install chromium`, as for
// `npm run uat`) and, for the starter-feeds clip, Go on PATH: that clip builds Kipple and starts its own throwaway server
// on a free 127.0.0.1 port with an empty data folder, so it starts in setup mode, and stops it at the end (--bin <path>
// uses a built kipple binary instead). That clip fetches the starter feeds from the internet.
//
// Options: --url <address> of the seeded instance when it is not 127.0.0.1:1919; --out <dir> (default ../docs/screenshots);
// --only themes,fonts,... to make some of the clips; --review <dir> also writes, per clip, a contact sheet of ten
// frames with their times and a GIF copy, to look at before committing.
//
// Frames are taken one at a time (move the pointer or the scroll position a step, wait until the page is still and its
// pictures have loaded, take a screenshot), never recorded in real time, so motion is smooth at 20 frames a second. A
// dot drawn into the page shows where each press lands. Each clip ends on its first frame, so it loops without a jump.
// Re-make the clips when the screens they show change, not at every release (docs/maintainers/RELEASING.md).
/* global document, window, requestAnimationFrame, getComputedStyle, createImageBitmap, OffscreenCanvas, innerWidth, innerHeight -- used inside page.evaluate */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium, loopbackOrigin, signIn } from "./lib/shots.mjs";

const { values: opt } = parseArgs({
  options: {
    url: { type: "string", default: "http://127.0.0.1:1919" },
    out: { type: "string", default: "../docs/screenshots" },
    only: { type: "string" },
    review: { type: "string" },
    bin: { type: "string" },
  },
});

const ffmpeg = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" });
if (ffmpeg.error || ffmpeg.status !== 0) {
  console.error("readme-clips needs ffmpeg on PATH to encode the clips, and none was found. Install it (https://ffmpeg.org/download.html) and run this again.");
  process.exit(2);
}
if (!/libwebp_anim/.test(ffmpeg.stdout)) {
  console.error("the ffmpeg on PATH has no libwebp_anim encoder, which the animated WebP clips need: install a full build of ffmpeg.");
  process.exit(2);
}

if (opt.bin && !existsSync(resolve(opt.bin))) {
  console.error(`--bin ${opt.bin}: no such file`);
  process.exit(2);
}

const FPS = 20;
const DESKTOP = { width: 1100, height: 700 };
const PHONE = { width: 390, height: 844, mobile: true };
const root = fileURLToPath(new URL("../../", import.meta.url));

const CLIPS = { themes, fonts, layouts, scrolling, "starter-feeds": starterFeeds };
const chosen = opt.only ? opt.only.split(",").map((s) => s.trim()) : Object.keys(CLIPS);
for (const name of chosen) {
  if (!CLIPS[name]) {
    console.error(`no clip called "${name}": choose from ${Object.keys(CLIPS).join(", ")}`);
    process.exit(2);
  }
}
const origin = loopbackOrigin(opt.url);
const out = resolve(opt.out);
mkdirSync(out, { recursive: true });
if (opt.review) mkdirSync(opt.review, { recursive: true });
const work = mkdtempSync(join(tmpdir(), "kipple-clips-"));

// ---------------------------------------------------------------------------------------------------------------------
// The clips

/** Desktop: the Wikipedia article open in the Inbox layout; the Aa panel steps through five colour themes, light and dark. */
async function themes({ storageState, findFeed }) {
  const page = await open(DESKTOP, "light", storageState);
  await openFeed(page, findFeed("Wikipedia Featured Article"));
  await chooseLayout(page, "Inbox");
  await openFirstArticle(page);
  const aa = page.getByRole("button", { name: "Reading appearance" }).first();
  const theme = page.getByLabel("Theme");
  const picks = ["midnight", "airmail", "cocoa-mid", "newsprint", "fountain"];
  // Every theme once, unrecorded, so none paints for the first time mid-clip.
  await aa.click();
  for (const id of [...picks, "__follow"]) await theme.selectOption(id).then(() => settle(page));
  await aa.click();
  await settle(page);

  const rec = new Recorder(page, "themes", DESKTOP, { border: "light" });
  await rec.hold(0.6);
  await rec.tap(aa);
  await rec.hold(0.3);
  await rec.move(theme);
  for (const id of picks) {
    await rec.press(() => theme.selectOption(id));
    await rec.hold(0.55);
  }
  await rec.press(() => theme.selectOption("__follow"));
  await rec.hold(0.4);
  await rec.tap(aa);
  await rec.home();
  await rec.hold(0.4);
  return rec;
}

/** Phone: the Wikipedia article's text; the Aa sheet steps through reading fonts that look clearly different. */
async function fonts({ storageState, findFeed }) {
  const page = await open(PHONE, "light", storageState);
  await openFeed(page, findFeed("Wikipedia Featured Article"));
  await openFirstArticle(page);
  // The article's first paragraph of real text near the top, so the lines above the sheet are prose.
  const para = page.locator('article[aria-labelledby="article-title"] p').filter({ hasText: /.{200}/ }).first();
  await scrollTo(para, (await scrollTop(para)) + (await para.evaluate((el) => el.getBoundingClientRect().top)) - 64);
  const aa = page.getByRole("button", { name: "Reading appearance" }).first();
  const font = page.getByLabel("Reading font");
  const picks = ["literata", "easy", "jetbrains-mono", "arvo", "vollkorn"];
  await aa.tap();
  for (const id of [...picks, "default"]) await font.selectOption(id).then(() => settle(page));
  await page.locator("[data-sheet-catcher]").click({ position: { x: 200, y: 100 } });
  await settle(page);

  const rec = new Recorder(page, "fonts", PHONE, { border: "light" });
  await rec.hold(0.6);
  await rec.tap(aa);
  await rec.hold(0.3);
  await rec.move(font);
  for (const id of picks) {
    await rec.press(() => font.selectOption(id));
    await rec.hold(0.7);
  }
  await rec.press(() => font.selectOption("default"));
  await rec.hold(0.5);
  // A tap on the article above the sheet closes it.
  await rec.tap({ x: 200, y: 120 }, () => page.locator("[data-sheet-catcher]").click({ position: { x: 200, y: 120 } }));
  await rec.home();
  await rec.hold(0.4);
  return rec;
}

/**
 * Desktop: Unread, switched between the layouts that look most different from each other: photo cards, lead
 * pictures, the page, sections (one per feed) and rows, then back to the cards. Hacker News is marked read first: its
 * articles are a link and a comment count with no picture or text, and being the newest they would fill the top.
 */
async function layouts({ storageState, findFeed }) {
  const page = await open(DESKTOP, "light", storageState);
  await markRead(page, origin, { scope: { feed_id: findFeed("Hacker News").id }, read: true });
  await page.goto("/l/unread");
  await page.locator("article[data-item-id]").first().waitFor({ timeout: 20000 });
  const picks = ["Editorial", "Gazette", "Digest", "Inbox", "Cards"];
  // Every layout once, unrecorded, so their pictures are cached, ending on the first. Digest gets a section per feed
  // rather than one per folder: the seed has a single folder.
  const button = page.getByRole("button", { name: /^Show and sort/ });
  for (const l of picks) {
    await chooseLayout(page, l);
    if (l !== "Digest") continue;
    await button.click();
    await page.getByRole("group", { name: "Sections" }).getByRole("menuitemradio", { name: /^Feeds/ }).click();
    await page.keyboard.press("Escape");
    await page.evaluate(() => document.activeElement?.blur());
    await settle(page);
  }

  const rec = new Recorder(page, "layouts", DESKTOP, { border: "light" });
  await rec.hold(0.6);
  for (const l of picks) {
    await rec.tap(button, undefined, 0.3);
    await rec.hold(0.1);
    await rec.tap(page.getByRole("menuitemradio", { name: new RegExp(`^${l}`) }), undefined, 0.25);
    await rec.hold(l === "Cards" ? 0.2 : 0.75);
  }
  await rec.home(0.35);
  await rec.hold(0.4);
  return rec;
}

/** Phone, Midnight: NASA's pictures in the Cards layout, scrolled; one opened, its text scrolled, and back. */
async function scrolling({ storageState, findFeed }) {
  const page = await open(PHONE, "dark", storageState);
  await openFeed(page, findFeed("NASA Image of the Day"));
  await chooseLayout(page, "Cards");
  const list = () => page.locator("article[data-item-id]").first();
  // Scroll the whole way once, unrecorded, so every picture on the way is loaded, then back to the top.
  const depth = 1150;
  for (let y = 0; y <= depth + 800; y += 300) {
    await scrollTo(list(), y);
    await settle(page);
  }
  await scrollTo(list(), 0);
  await settle(page);

  // Every scrolled frame is a new picture full of photographs, so this clip is encoded a little lower to stay near
  // 1.2 MB; at 60 the pictures still look clean.
  const rec = new Recorder(page, "scrolling", PHONE, { border: "dark", quality: 60 });
  await rec.hold(0.6);
  await rec.scroll(list(), 0, depth, 1.6);
  await rec.hold(0.3);
  // The card nearest the middle of the screen.
  const card = await page.evaluate(() => {
    const cards = [...document.querySelectorAll("article[data-item-id]")];
    const mid = window.innerHeight * 0.45;
    const best = cards.map((c) => ({ c, r: c.getBoundingClientRect() })).filter(({ r }) => r.top > 60 && r.bottom < window.innerHeight - 70).sort((a, b) => Math.abs(a.r.top + a.r.height / 2 - mid) - Math.abs(b.r.top + b.r.height / 2 - mid))[0];
    return best ? best.c.getAttribute("data-item-id") : null;
  });
  if (!card) throw new Error("scrolling: no whole card on screen to open");
  const link = page.locator(`article[data-item-id="${card}"] a[href^="/i/"]`).first();
  await rec.tap(link);
  await page.locator("#article-title").waitFor({ timeout: 15000 });
  await settle(page);
  await rec.hold(0.6);
  const title = page.locator("#article-title");
  await rec.scroll(title, 0, 240, 0.7);
  await rec.hold(0.5);
  await rec.tap(page.getByRole("button", { name: "Back" }).first());
  await page.locator(`article[data-item-id="${card}"]`).waitFor({ timeout: 15000 });
  await settle(page);
  await rec.hold(0.3);
  const at = await scrollTop(list());
  await rec.scroll(list(), at, 0, 0.9);
  await rec.home();
  await rec.hold(0.4);
  return rec;
}

/** Desktop: a new, empty server; the account is created, starter feeds are ticked and added, and the app fills in. */
async function starterFeeds() {
  const server = await startFreshServer();
  const page = await open(DESKTOP, "light", undefined, server);
  await page.goto("/");
  const username = page.getByLabel("Username");
  await username.waitFor({ timeout: 20000 });
  await settle(page);
  // Throwaway credentials for this throwaway local server, made up here and never printed.
  const name = "reader";
  const password = randomBytes(9).toString("base64url");

  const rec = new Recorder(page, "starter-feeds", DESKTOP, { border: "light" });
  await rec.hold(0.6);
  await rec.tap(username, undefined, 0.35);
  await rec.type(name);
  await rec.tap(page.getByLabel("Password", { exact: true }), undefined, 0.35);
  await rec.type(password);
  await rec.hold(0.15);
  // Each press waits for the next screen to be whole before the next frame, so no loading state is filmed.
  const boxes = page.locator("[data-category] input[type=checkbox]");
  const create = page.getByRole("button", { name: "Create my account" });
  await rec.tap(create, () => create.click().then(() => boxes.first().waitFor({ timeout: 20000 })), 0.35);
  await rec.hold(0.4);
  // Three feeds that fit on the first screen, from two categories.
  const picks = [0, 2, 3];
  for (const i of picks) {
    await rec.tap(boxes.nth(i), undefined, 0.3);
    await rec.hold(0.05);
  }
  const add = page.getByRole("button", { name: /^Add \d+ feeds?$/ });
  await rec.reveal(add);
  await rec.hold(0.15);
  // Then the app once the feeds have fetched, with their unread counts and icons (the wait is not filmed: it takes a while).
  await rec.tap(add, () => add.click().then(() => waitForFeeds(page, server, picks.length)), 0.35);
  await rec.hold(0.5);
  await rec.tap(page.getByRole("link", { name: /^Feeds/ }).first(), undefined, 0.4);
  await page.waitForURL(/\/feeds/);
  await settle(page);
  await rec.hold(1.3);
  await rec.fadeToFirst(0.5);
  return rec;
}

// ---------------------------------------------------------------------------------------------------------------------
// Pages and waits

/** A new page at the clip's size and colour scheme, signed in when `storageState` is given. */
async function open(device, scheme, storageState, base = origin) {
  const ctx = await browser.newContext({
    baseURL: base,
    colorScheme: scheme,
    viewport: { width: device.width, height: device.height },
    deviceScaleFactor: 1,
    isMobile: !!device.mobile,
    hasTouch: !!device.mobile,
    // The app's own transitions are left out: the clip's motion comes from the frames, one step at a time.
    reducedMotion: "reduce",
    storageState,
    serviceWorkers: "block",
  });
  const page = await ctx.newPage();
  // Opening an article marks it read, which dims it in a list; every article starts unread, so each run looks the same.
  if (storageState) {
    const ids = [];
    for (let cursor = ""; ; ) {
      const list = await (await page.request.get(`${base}/api/items`, { params: { view: "all", limit: 200, ...(cursor ? { cursor } : {}) } })).json();
      ids.push(...list.items.filter((i) => i.read).map((i) => i.id));
      if (!list.next_cursor) break;
      cursor = list.next_cursor;
    }
    if (ids.length) await markRead(page, base, { ids, read: false });
  }
  return page;
}

/** POST /api/items/mark-read with this body, as the web app sends it. */
async function markRead(page, base, data) {
  const res = await page.request.post(`${base}/api/items/mark-read`, { data, headers: { "X-Kipple-Client": "web", Origin: base } });
  if (!res.ok()) throw new Error(`mark-read failed: ${res.status()} ${await res.text()}`);
}

async function chooseLayout(page, name) {
  await page.getByRole("button", { name: /^Show and sort/ }).click();
  await page.getByRole("menuitemradio", { name: new RegExp(`^${name}`) }).click();
  await page.keyboard.press("Escape");
  // Close the first-run swipe hint on a phone and drop the focus ring the menu left on its button.
  await page.getByRole("button", { name: /^(dismiss|close)/i }).first().click({ timeout: 1000 }).catch(() => {});
  await page.evaluate(() => document.activeElement?.blur());
  await settle(page);
}

async function openFeed(page, feed) {
  await page.goto(`/l/all?feed=${encodeURIComponent(feed.id)}`);
  await page.locator('article[data-item-id] a[href^="/i/"]').first().waitFor({ timeout: 20000 });
}

async function openFirstArticle(page) {
  await page.locator('article[data-item-id] a[href^="/i/"]').first().click();
  await page.locator("#article-title").waitFor({ timeout: 15000 });
  await page.evaluate(() => document.activeElement?.blur());
  await settle(page);
}

/**
 * Waits until the page is still: web fonts loaded, every picture on screen loaded and decoded, no skeleton or busy
 * region on screen and no animation running, then two painted frames.
 */
async function settle(page, ms = 20000) {
  await page.evaluate(async (ms) => {
    const onScreen = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
    };
    const until = Date.now() + ms;
    for (;;) {
      await document.fonts.ready;
      const images = [...document.images].filter(onScreen);
      const loading = images.some((i) => !i.complete);
      const busy = [...document.querySelectorAll('[data-skeleton], [aria-busy="true"]')].some(onScreen);
      const moving = document.getAnimations().some((a) => a.playState === "running" && a.effect?.getTiming?.().iterations !== Infinity);
      if ((!loading && !busy && !moving) || Date.now() > until) {
        await Promise.all(images.map((i) => i.decode().catch(() => {})));
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  }, ms);
}

/** Sets (when `y` is given) and returns the scroll position of the element's nearest scrolling ancestor, or the page's. */
function scrollerScript(el, y) {
  let s = document.scrollingElement;
  for (let e = el.parentElement; e; e = e.parentElement) {
    const o = getComputedStyle(e).overflowY;
    if ((o === "auto" || o === "scroll") && e.scrollHeight > e.clientHeight) {
      s = e;
      break;
    }
  }
  if (y !== undefined) s.scrollTop = y;
  return s.scrollTop;
}
const scrollTo = (locator, y) => locator.evaluate(scrollerScript, y);
const scrollTop = (locator) => locator.evaluate(scrollerScript);

/**
 * Waits (up to three minutes) until `n` feeds have articles and an icon, then reloads the page so it shows them all at
 * once, and waits for the icons to draw.
 */
async function waitForFeeds(page, base, n) {
  await page.getByRole("navigation", { name: "Primary" }).first().waitFor({ timeout: 30000 });
  const until = Date.now() + 180000;
  for (;;) {
    const boot = await (await page.request.get(`${base}/api/bootstrap`)).json();
    const ready = boot.feeds.filter((f) => f.unread > 0 && f.icon).length;
    if (ready >= n) break;
    if (Date.now() > until) {
      console.warn(`starter-feeds: after three minutes only ${ready} of ${n} feeds had articles and an icon; filming them as they are`);
      break;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  await page.reload();
  await page.getByRole("navigation", { name: "Primary" }).first().waitFor({ timeout: 30000 });
  await settle(page);
  await page.waitForFunction(() => document.querySelectorAll("[data-letter]").length === 0, null, { timeout: 15000 }).catch(() => console.warn("starter-feeds: a feed still shows a letter tile instead of its icon"));
  await settle(page);
}

/** Builds Kipple (or takes --bin) and starts it with an empty data folder on a free loopback port: setup mode. */
async function startFreshServer() {
  let bin = opt.bin && resolve(opt.bin);
  if (!bin) {
    bin = join(work, process.platform === "win32" ? "kipple.exe" : "kipple");
    console.log("building Kipple for the starter-feeds clip ...");
    const b = spawnSync("go", ["build", "-o", bin, "./cmd/kipple"], { cwd: root, stdio: "inherit" });
    if (b.error || b.status !== 0) throw new Error("go build failed: the starter-feeds clip needs Go on PATH, or --bin <kipple binary>");
  }
  const port = await new Promise((ok, fail) => {
    const srv = createServer();
    srv.once("error", fail);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => ok(port));
    });
  });
  const data = join(work, "setup-data");
  rmSync(data, { recursive: true, force: true });
  mkdirSync(data, { recursive: true });
  const env = { ...process.env, KIPPLE_ADDR: `127.0.0.1:${port}`, KIPPLE_DATA: data, KIPPLE_LOG_LEVEL: "warn" };
  for (const k of ["KIPPLE_USERNAME", "KIPPLE_PASSWORD", "KIPPLE_API_PASSWORD"]) delete env[k];
  const child = spawn(bin, ["serve"], { env, stdio: ["ignore", "ignore", "inherit"] });
  servers.push(child);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) return base;
    } catch {
      /* not up yet */
    }
    if (i > 150) throw new Error("the setup-mode server did not start");
    await new Promise((r) => setTimeout(r, 200));
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Frames

const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

/**
 * Takes a clip's frames into a folder of numbered PNG files, 20 to the second. A held moment repeats the last frame;
 * the pointer dot is an element drawn over the page, moved a step per frame.
 */
class Recorder {
  constructor(page, name, device, { border, quality = 72 }) {
    Object.assign(this, { page, name, device, border, quality, count: 0, last: null, first: null });
    this.dir = join(work, name);
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(this.dir, { recursive: true });
    // The dot rests off the controls, right of centre, and comes back there at the end so the clip loops.
    this.rest = { x: Math.round(device.width * (device.mobile ? 0.7 : 0.6)), y: Math.round(device.height * (device.mobile ? 0.62 : 0.55)) };
    this.at = { ...this.rest };
    this.dot = { scale: 1, ring: 0 };
  }

  put(png) {
    writeFileSync(join(this.dir, `f${String(this.count).padStart(5, "0")}.png`), png);
    this.count++;
    this.last = png;
    if (!this.first) this.first = png;
  }

  async frame() {
    await this.draw();
    await this.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    this.put(await this.page.screenshot({ type: "png" }));
  }

  async hold(seconds) {
    if (!this.last) await this.frame();
    for (let i = Math.round(seconds * FPS); i > 0; i--) this.put(this.last);
  }

  async draw() {
    const size = this.device.mobile ? 34 : 20;
    await this.page.evaluate(({ x, y, scale, ring, size }) => {
      let dot = document.getElementById("clip-pointer");
      if (!dot) {
        dot = document.createElement("div");
        dot.id = "clip-pointer";
        const halo = document.createElement("div");
        halo.id = "clip-pointer-ring";
        for (const el of [halo, dot]) {
          Object.assign(el.style, { position: "fixed", zIndex: "2147483647", pointerEvents: "none", borderRadius: "50%", boxSizing: "border-box", transform: "translate(-50%, -50%)" });
          document.documentElement.append(el);
        }
        Object.assign(dot.style, { width: `${size}px`, height: `${size}px`, background: "rgba(255,255,255,0.55)", border: "2px solid rgba(20,20,20,0.75)", boxShadow: "0 0 0 2px rgba(255,255,255,0.8), 0 2px 8px rgba(0,0,0,0.35)" });
        Object.assign(halo.style, { width: `${size * 2.6}px`, height: `${size * 2.6}px`, border: "3px solid rgba(255,140,0,0.95)" });
      }
      const halo = document.getElementById("clip-pointer-ring");
      dot.style.left = halo.style.left = `${x}px`;
      dot.style.top = halo.style.top = `${y}px`;
      dot.style.transform = `translate(-50%, -50%) scale(${scale})`;
      halo.style.opacity = ring > 0 ? String(1 - ring) : "0";
      halo.style.transform = `translate(-50%, -50%) scale(${0.35 + 0.65 * ring})`;
    }, { ...this.at, ...this.dot, size });
  }

  /** The centre of a locator, or a point as given. */
  async point(target) {
    if (typeof target.x === "number") return target;
    const box = await target.boundingBox();
    if (!box) throw new Error(`${this.name}: nothing to point at`);
    return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
  }

  /** Glides the dot to a control (eased). */
  async move(target, seconds = 0.45) {
    const to = await this.point(target);
    const from = { ...this.at };
    const n = Math.max(2, Math.round(seconds * FPS));
    for (let i = 1; i <= n; i++) {
      const t = ease(i / n);
      this.at = { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
      await this.frame();
    }
  }

  /** The press: the dot dips, the action runs, the page settles, and a ring spreads from the dot as it comes back. */
  async press(action) {
    this.dot.scale = 0.7;
    await this.frame();
    await action();
    await settle(this.page);
    for (const r of [0.25, 0.5, 0.75, 1]) {
      this.dot = { scale: 0.7 + 0.3 * r, ring: r };
      await this.frame();
    }
    this.dot = { scale: 1, ring: 0 };
    await this.frame();
  }

  async tap(target, action, seconds) {
    await this.move(target, seconds);
    const at = { ...this.at };
    await this.press(action ?? (() => (this.device.mobile ? this.page.touchscreen.tap(at.x, at.y) : this.page.mouse.click(at.x, at.y))));
  }

  /** Back to where the dot started. */
  async home(seconds = 0.45) {
    await this.move(this.rest, seconds);
  }

  /** Types into the focused field, `perChar` frames a character. */
  async type(text, perChar = 1) {
    for (const ch of text) {
      await this.page.keyboard.type(ch);
      for (let i = 0; i < perChar; i++) await this.frame();
    }
  }

  /** Scrolls `locator`'s scroller from one position to another, eased, a frame per step. */
  async scroll(locator, from, to, seconds) {
    const n = Math.max(2, Math.round(seconds * FPS));
    for (let i = 1; i <= n; i++) {
      await scrollTo(locator, Math.round(from + (to - from) * ease(i / n)));
      await settle(this.page, 10000);
      await this.frame();
    }
  }

  /** Scrolls the page smoothly until the control is well inside the window, when it is not already. */
  async reveal(locator) {
    const box = await locator.boundingBox();
    const h = this.device.height;
    if (box && box.y > 80 && box.y + box.height < h - 80) return;
    const from = await scrollTop(locator);
    const by = box ? box.y + box.height / 2 - h * 0.55 : 0;
    await this.scroll(locator, from, from + by, 0.6);
  }

  /** Cross-fades from the last frame back to the first, so a clip that ends elsewhere still loops without a jump. */
  async fadeToFirst(seconds) {
    const n = Math.max(2, Math.round(seconds * FPS));
    const [a, b] = [this.last, this.first];
    const blends = await this.page.evaluate(
      async ({ a, b, n }) => {
        const load = async (s) => createImageBitmap(new Blob([Uint8Array.from(atob(s), (c) => c.charCodeAt(0))], { type: "image/png" }));
        const [ia, ib] = [await load(a), await load(b)];
        const outs = [];
        for (let i = 1; i <= n; i++) {
          const c = new OffscreenCanvas(ia.width, ia.height);
          const ctx = c.getContext("2d");
          ctx.drawImage(ia, 0, 0);
          ctx.globalAlpha = i / n;
          ctx.drawImage(ib, 0, 0);
          const bytes = new Uint8Array(await (await c.convertToBlob({ type: "image/png" })).arrayBuffer());
          let s = "";
          for (let k = 0; k < bytes.length; k += 0x8000) s += String.fromCharCode(...bytes.subarray(k, k + 0x8000));
          outs.push(btoa(s));
        }
        return outs;
      },
      { a: a.toString("base64"), b: b.toString("base64"), n },
    );
    for (const s of blends) this.put(Buffer.from(s, "base64"));
    await this.hold(0.3);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Encoding and checks

/** Encodes the frames, checks the result, and with --review writes the contact sheet and the GIF copy. */
async function finish(name, rec) {
  await rec.page.context().close();
  const file = join(out, `clip-${name}.webp`);
  const { width, height } = rec.device;
  const [mask, border] = await cornerImages(width, height, rec.device.mobile ? 36 : 16, rec.border === "dark" ? "#3d444d" : "#d0d7de");
  writeFileSync(join(rec.dir, "mask.png"), mask);
  writeFileSync(join(rec.dir, "border.png"), border);
  // Rounded corners and a thin border, as the README's stills have, so a clip shows where it ends on a page of its colour.
  ffmpegRun([
    "-framerate", String(FPS), "-i", join(rec.dir, "f%05d.png"), "-i", join(rec.dir, "mask.png"), "-i", join(rec.dir, "border.png"),
    "-filter_complex", "[1]format=gray[m];[0][m]alphamerge[a];[a][2]overlay=format=auto,format=yuva420p",
    "-c:v", "libwebp_anim", "-lossless", "0", "-quality", String(rec.quality), "-compression_level", "6", "-loop", "0", "-an", file,
  ]);
  const bytes = statSync(file).size;
  const seconds = rec.count / FPS;
  const loops = await same(rec.first, rec.last);
  const moves = await animates(file, width, height);
  console.log(`clip-${name}.webp  ${width}x${height}  ${seconds.toFixed(2)} s  ${(bytes / 1024).toFixed(0)} KB${loops ? "" : "  (last frame differs from the first)"}${moves ? "" : "  (DOES NOT ANIMATE)"}`);
  if (!moves) process.exitCode = 1;
  if (opt.review) {
    const sheet = join(opt.review, `clip-${name}-sheet.png`);
    writeFileSync(sheet, await contactSheet(rec));
    ffmpegRun(["-framerate", String(FPS), "-i", join(rec.dir, "f%05d.png"), "-vf", "split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle", "-loop", "0", join(opt.review, `clip-${name}.gif`)]);
  }
  rmSync(rec.dir, { recursive: true, force: true });
}

function ffmpegRun(args) {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ffmpeg ${args.join(" ")}`);
}

/** The alpha mask (white rounded rectangle on black) and the border (a stroke on transparent), as PNG files. */
async function cornerImages(w, h, radius, color) {
  const page = await browser.newPage();
  try {
    const [mask, border] = await page.evaluate(
      async ({ w, h, radius, color }) => {
        const png = async (draw) => {
          const c = new OffscreenCanvas(w, h);
          draw(c.getContext("2d"));
          const bytes = new Uint8Array(await (await c.convertToBlob({ type: "image/png" })).arrayBuffer());
          let s = "";
          for (let k = 0; k < bytes.length; k += 0x8000) s += String.fromCharCode(...bytes.subarray(k, k + 0x8000));
          return btoa(s);
        };
        return Promise.all([
          png((ctx) => {
            ctx.fillStyle = "#000";
            ctx.fillRect(0, 0, w, h);
            ctx.fillStyle = "#fff";
            ctx.beginPath();
            ctx.roundRect(0, 0, w, h, radius);
            ctx.fill();
          }),
          png((ctx) => {
            // Half of a centred stroke falls outside the picture, so double the width.
            ctx.beginPath();
            ctx.roundRect(0, 0, w, h, radius);
            ctx.lineWidth = 4;
            ctx.strokeStyle = color;
            ctx.stroke();
          }),
        ]);
      },
      { w, h, radius, color },
    );
    return [Buffer.from(mask, "base64"), Buffer.from(border, "base64")];
  } finally {
    await page.close();
  }
}

/** Whether two frames look the same: no more than one pixel in a thousand differs by more than a few levels. */
async function same(a, b) {
  const page = await browser.newPage();
  try {
    return await page.evaluate(
      async ({ a, b }) => {
        const pixels = async (s) => {
          const bmp = await createImageBitmap(new Blob([Uint8Array.from(atob(s), (c) => c.charCodeAt(0))], { type: "image/png" }));
          const ctx = new OffscreenCanvas(bmp.width, bmp.height).getContext("2d");
          ctx.drawImage(bmp, 0, 0);
          return ctx.getImageData(0, 0, bmp.width, bmp.height).data;
        };
        const [pa, pb] = [await pixels(a), await pixels(b)];
        if (pa.length !== pb.length) return false;
        let off = 0;
        for (let i = 0; i < pa.length; i += 4) {
          if (Math.abs(pa[i] - pb[i]) > 12 || Math.abs(pa[i + 1] - pb[i + 1]) > 12 || Math.abs(pa[i + 2] - pb[i + 2]) > 12) off++;
        }
        return off <= pa.length / 4 / 1000;
      },
      { a: a.toString("base64"), b: b.toString("base64") },
    );
  } finally {
    await page.close();
  }
}

/** Whether the WebP file moves in Chromium: two screenshots a second apart must differ. */
async function animates(file, width, height) {
  const page = await browser.newPage({ viewport: { width, height } });
  try {
    const src = `data:image/webp;base64,${readFileSync(file).toString("base64")}`;
    await page.setContent(`<body style="margin:0;background:#888"><img src="${src}"></body>`);
    await page.waitForFunction(() => document.images[0].complete);
    const shots = [];
    for (let i = 0; i < 3; i++) {
      shots.push(await page.screenshot());
      await page.waitForTimeout(1000);
    }
    return shots.some((s, i) => i > 0 && !s.equals(shots[0]));
  } finally {
    await page.close();
  }
}

/** Ten evenly spaced frames in a grid, each with its time under it. */
async function contactSheet(rec) {
  const idx = Array.from({ length: 10 }, (_, i) => Math.round((i * (rec.count - 1)) / 9));
  const files = readdirSync(rec.dir).filter((f) => /^f\d+\.png$/.test(f)).sort();
  const thumb = rec.device.mobile ? 180 : 330;
  const cells = idx
    .map((i) => `<figure><img src="data:image/png;base64,${readFileSync(join(rec.dir, files[i])).toString("base64")}" width="${thumb}"><figcaption>${(i / FPS).toFixed(2)} s</figcaption></figure>`)
    .join("");
  const page = await browser.newPage({ viewport: { width: 5 * (thumb + 16) + 16, height: 400 } });
  try {
    await page.setContent(
      `<body style="margin:0;padding:8px;background:#777;font:14px system-ui"><div style="display:grid;grid-template-columns:repeat(5,${thumb}px);gap:8px 16px">${cells}</div><style>figure{margin:0}img{display:block;border:1px solid #333}figcaption{color:#fff;text-align:center;padding:2px}</style></body>`,
    );
    await page.waitForFunction(() => [...document.images].every((i) => i.complete));
    return await page.screenshot({ fullPage: true });
  } finally {
    await page.close();
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The run (last, so the class above is defined before the clips use it)

const browser = await chromium.launch();
const servers = [];
try {
  const seeded = chosen.some((n) => n !== "starter-feeds") ? await signIn(browser, origin) : null;
  for (const name of chosen) {
    const rec = await CLIPS[name](seeded);
    await finish(name, rec);
  }
} finally {
  await browser.close();
  // The server must have exited before its binary and data folder can be deleted (Windows keeps them locked until then).
  await Promise.all(servers.map((s) => (s.exitCode === null ? new Promise((r) => s.once("exit", r).kill()) : null)));
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
