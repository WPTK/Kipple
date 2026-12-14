// Makes the README's moving pictures: five short animated WebP clips of the real app, written into docs/screenshots.
//
//   node ../scripts/maintainers/readme-clips.mjs --review <a scratch folder>     (from web/)
//
//   clip-starter-feeds.webp  desktop: reading what the ten starter feeds brought (Unread, then the Design & UI folder),
//                            then the feed picker they were added from
//   clip-themes.webp         desktop: an Airport Spotting article beside its list; the Aa panel switches the theme six times
//   clip-layouts.webp        desktop: Unread through the Cards, Gazette, Editorial, Digest and Inbox layouts, and back
//   clip-fonts.webp          phone: the Aa panel switches the reading font of a 9to5Mac (or Storied Colors) article
//                            four times, then back
//   clip-scrolling.webp      phone, dark: Electrek's photos as cards, scrolled; one opened, its text scrolled, and back
//
// No article is the opened one in more than one clip. Every clip films one throwaway Kipple that the script builds (the
// web app first, when web/dist is missing or stale) and starts itself, on a free 127.0.0.1 port with an
// empty data folder in the temp folder, and stops at the end. It creates an account with a made-up password (never
// printed), adds the ten starter feeds (starter/feeds.json) with a folder per category, and waits for their articles,
// pictures and feed icons; it stops (exit code 2) when the feeds a clip films brought nothing. Ctrl+C stops the server
// and deletes the temp folder. The feeds come from the internet, so the articles are whatever the publishers put out that
// day: look at every clip before committing it. Hacker Noon, the London Review of Books and AirlineGeeks are marked read
// before each clip (OFF_CAMERA), so Unread shows the feeds that bring photographs and none of today's headlines can be
// grim or political.
//
// Needs Go and npm on PATH (or --bin <a built kipple binary>), ffmpeg on PATH (it encodes the WebP files), Chromium for
// Playwright (`npx playwright install chromium`, as for `npm run uat`) and internet access.
//
// Options: --out <dir> (default the repository's docs/screenshots, wherever the script is run from); --only
// themes,fonts,... to make some of the clips; --review <dir> also writes, per clip, a contact sheet of ten frames with
// their times and a GIF copy, to look at before committing; --bin <path> uses that kipple binary instead of building one.
//
// Frames are taken one at a time (move the pointer or the scroll position a step, wait until the page is still and its
// pictures have loaded, take a screenshot), never recorded in real time, so motion is smooth at 20 frames a second (15 in the two clips full of photographs). A
// dot drawn into the page shows where each press lands. Each clip ends on its first frame, so it loops without a jump.
// Re-make the clips when the screens they show change, not at every release (docs/maintainers/RELEASING.md).
/* global document, window, requestAnimationFrame, getComputedStyle, createImageBitmap, OffscreenCanvas, innerWidth, innerHeight -- used inside page.evaluate */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildWebIfStale } from "../../web/scripts/web-build.mjs";
import { chromium } from "./lib/shots.mjs";

const { values: opt } = parseArgs({
  options: {
    out: { type: "string" },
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
// Tall enough that the sidebar shows the six category folders.
const DESKTOP = { width: 1100, height: 834 };
const PHONE = { width: 390, height: 844, mobile: true };
// Where the dot rests on a phone: the blank stretch of the header between the title (or Back) and the buttons, off the
// text.
const PHONE_REST = { x: 165, y: 22 };
// The same on a desktop, in the starter-feeds clip: the header of the list, between "Unread" and its buttons (blank
// on the picker too).
const DESKTOP_REST = { x: 460, y: 30 };
const root = fileURLToPath(new URL("../../", import.meta.url));

// Starter feeds marked read before every clip. Hacker Noon's headlines are mostly AI and crypto pitches; the London
// Review of Books and AirlineGeeks bring no pictures, and their headlines are often about wars and politics.
const OFF_CAMERA = ["Hacker Noon", "London Review of Books", "AirlineGeeks"];
// The feed the themes and scrolling clips film. The fonts clip takes the first of FONT_FEEDS with an article no other
// clip opened; the starter-feeds clip opens START_FOLDER from the sidebar.
const CLIP_FEEDS = { themes: ["Airport Spotting"], scrolling: ["Electrek"] };
// Storied Colors comes second: its feed carries a line or two of each article, rarely a paragraph to read.
const FONT_FEEDS = ["9to5Mac", "Storied Colors"];
const START_FOLDER = "Design & UI";
// What a clip cannot be filmed without, checked once the feeds are in: a folder by name, feeds by title, or one of
// several feeds.
const NEEDS = { "starter-feeds": { folder: START_FOLDER }, themes: { feeds: CLIP_FEEDS.themes }, fonts: { anyOf: FONT_FEEDS }, scrolling: { feeds: CLIP_FEEDS.scrolling } };

const CLIPS = { "starter-feeds": null, themes, layouts, fonts, scrolling };
const chosen = opt.only ? opt.only.split(",").map((s) => s.trim()) : Object.keys(CLIPS);
for (const name of chosen) {
  if (!(name in CLIPS)) {
    console.error(`no clip called "${name}": choose from ${Object.keys(CLIPS).join(", ")}`);
    process.exit(2);
  }
}
const out = opt.out ? resolve(opt.out) : join(root, "docs", "screenshots");
mkdirSync(out, { recursive: true });
if (opt.review) mkdirSync(opt.review, { recursive: true });
// Set in the run at the foot of the file: the browser, the temp folder for frames, the server and the binary, the
// started servers, and the account's cookies with the feeds and folders it has once the starter feeds are in.
let browser;
let work;
let base;
const servers = [];
let app;
// The articles a clip has opened: no article is the opened one in more than one clip.
const shown = new Set();

// ---------------------------------------------------------------------------------------------------------------------
// The clips

/**
 * Desktop: the app in use on the starter feeds' articles, then the feed picker they came from. Filmed in the order it
 * happens and turned round before encoding (Recorder.rotate), so the clip opens on the reader: Unread full of
 * photographs with an article open beside the list and the sidebar showing the six category folders. The list
 * scrolls, a card is opened and its text scrolled, and the Design & UI folder is opened from the sidebar with its first
 * article. A fade to the new server's feed picker, magnified so the feed names read at README size (the account is
 * created off camera): Select all, a scroll down the ten feeds, "Add 10 feeds", and the press lands back on the first
 * frame. The wait for the feeds, their pictures and icons is not filmed. Unread's lead article, which the layouts clip
 * opens, is left alone; the clips filmed after this one skip the articles it opened (`shown`).
 */
async function starterFeeds(page) {
  const wizard = page.locator('[data-testid="wizard"]');
  await page.locator("[data-category] input[type=checkbox]").first().waitFor({ timeout: 20000 });
  await page.evaluate(() => document.activeElement?.blur());
  // The picker is a column 36rem wide: magnified 1.5 times it fills most of the frame. CSS zoom on the column, not the
  // page, so the text is drawn sharp at the larger size and the dot (drawn on the root element) keeps its size. The
  // column goes with the picker after Add.
  await wizard.locator(":scope > div").evaluate((el) => (el.style.zoom = "1.5"));
  await settle(page);

  // A tall window of photographs: 15 frames a second keeps it near 1.5 MB.
  const rec = new Recorder(page, "starter-feeds", DESKTOP, { border: "light", quality: 45, fps: 15, rest: DESKTOP_REST });
  let ok;
  await rec.hold(0.4);
  await rec.tap(page.getByRole("button", { name: "Select all" }), undefined, 0.35);
  const add = page.getByRole("button", { name: /^Add \d+ feeds$/ });
  // Down the ticked feeds to the button.
  await rec.reveal(add, 0.9);
  // The press lands in the button's right padding, beside its label, so the ring does not cover the count. It is
  // filmed on the picker; the wait for the feeds is not. The ring spreads over Unread.
  const box = await add.boundingBox();
  await rec.tap(
    { x: Math.round(box.x + box.width - 10), y: Math.round(box.y + box.height / 2) },
    async () => {
      await add.click();
      await page.getByRole("navigation", { name: "Primary" }).first().waitFor({ timeout: 60000 });
      await waitForFeeds(page);
      await resetReads(page);
      await page.goto("/l/unread");
      await collapseFolders(page);
      // Unread's lead article is the one the layouts clip opens.
      const lead = await page.locator("article[data-item-id]").first().getAttribute("data-item-id");
      ok = (id) => id !== lead && !shown.has(id);
      await openArticle(page, await firstPictured(page, ok));
    },
    0.3,
  );
  await rec.home(0.4);
  // The clip starts here (Recorder.rotate below).
  const reading = rec.count;
  await rec.hold(0.7);
  // The dot moves to the list's right edge, where a scroll would be, and the list scrolls past a few photographs.
  const list = page.locator("article[data-item-id]").first();
  const edge = await list.boundingBox();
  await rec.move({ x: Math.round(edge.x + edge.width - 12), y: Math.round(DESKTOP.height * 0.6) }, 0.35);
  await rec.scroll(list, 0, 760, 1.3);
  await rec.hold(0.2);
  const card = await cardNearMiddle(page, ok);
  await rec.tap(page.locator(`article[data-item-id="${card}"] a[href^="/i/"]`).first(), () => openArticle(page, card), 0.35);
  await rec.hold(0.5);
  // The dot to the reading pane's right edge, and the article scrolls.
  const title = page.locator("#article-title");
  await rec.move({ x: DESKTOP.width - 60, y: Math.round(DESKTOP.height * 0.6) }, 0.3);
  await rec.scroll(title, 0, Math.min(520, await scrollMax(title)), 1.1);
  await rec.hold(0.2);
  // A folder in the sidebar; the one press opens it and its first article with a picture, so the reading pane is
  // never filmed empty.
  const folder = sidebarFolder(page, START_FOLDER);
  await rec.tap(
    folder,
    async () => {
      await folder.click();
      await page.waitForURL(/folder=/);
      await openArticle(page, await firstPictured(page, ok));
    },
    0.4,
  );
  await rec.hold(0.9);
  // The reading part first, a fade to the picker, and the picker last: its press on Add lands on the first frame.
  await rec.rotate(reading, 0.4);
  return rec;
}

/**
 * Desktop: Airport Spotting's newest article with a picture in its text, open beside the feed's list of photographs and
 * scrolled so the pane starts at the heading or paragraph above that picture; the Aa panel opens at once and steps
 * through six colour themes. The order goes from light to dark and back through the brown ones, so black is never
 * followed by white.
 */
async function themes() {
  const page = await open(DESKTOP, "light");
  const feed = findFeed(CLIP_FEEDS.themes[0]);
  await page.goto(`/l/all?feed=${feed.id}`);
  await collapseFolders(page);
  const id = await pickArticle(page, feed, (html) => /<img/i.test(html));
  await openArticle(page, id);
  // The pane starts at the top of the first heading or paragraph that ends at most 260 px above the article's first
  // picture (the picture itself when there is none), so the frame never opens on the last line of a paragraph.
  const pic = page.locator('article[aria-labelledby="article-title"] img').first();
  const from = await pic.evaluate((img) => {
    const at = img.getBoundingClientRect().top;
    const tops = [...img.closest("article").querySelectorAll("h2, h3, h4, p")]
      .map((e) => e.getBoundingClientRect())
      .filter((r) => r.height > 0 && r.bottom <= at + 1 && r.top >= at - 260)
      .map((r) => r.top);
    return tops.length ? Math.min(...tops) : at;
  });
  await scrollTo(pic, (await scrollTop(pic)) + from - (await paneTop(pic)) - 20);
  await settle(page);
  const aa = page.getByRole("button", { name: "Reading appearance" }).first();
  const theme = page.getByLabel("Theme");
  const picks = ["airmail", "fountain", "midnight", "cocoa-mid", "cocoa-kraft"];
  // Every theme once, unrecorded, so none paints for the first time mid-clip.
  await aa.click();
  for (const t of [...picks, "__follow"]) await theme.selectOption(t).then(() => settle(page));
  await aa.click();
  await settle(page);

  const rec = new Recorder(page, "themes", DESKTOP, { border: "light" });
  // The panel opens by 0.3 s: nothing to wait for on a still frame.
  await rec.hold(0.05);
  await rec.tap(aa, undefined, 0.2);
  await rec.hold(0.3);
  await rec.move(theme, undefined, "right");
  for (const t of picks) {
    await rec.press(() => theme.selectOption(t));
    await rec.hold(0.6);
  }
  await rec.press(() => theme.selectOption("__follow"));
  await rec.hold(0.4);
  await rec.tap(aa);
  await rec.home();
  await rec.hold(0.4);
  return rec;
}

/**
 * Desktop: Unread in the layouts that look most different from each other. With nothing open, the photo cards and the
 * Gazette page fill the width; then the page's lead article is opened, and with it beside the list come Editorial,
 * Digest (a section per category folder), Inbox and the cards as one column. A press on Unread closes the article and
 * the cards fill the width again. A layout that has a reading pane is only ever shown with an article in it.
 */
async function layouts() {
  const page = await open(DESKTOP, "light");
  await page.goto("/l/unread");
  await page.locator("article[data-item-id]").first().waitFor({ timeout: 20000 });
  await collapseFolders(page);
  const before = ["Gazette"];
  const beside = ["Editorial", "Digest", "Inbox", "Cards"];
  // Every layout once, unrecorded, so their pictures are cached, ending on the cards. Digest's sections are the folders.
  const button = page.getByRole("button", { name: /^Show and sort/ });
  for (const l of [...before, ...beside]) {
    await chooseLayout(page, l);
    if (l !== "Digest") continue;
    await button.click();
    await page.getByRole("group", { name: "Sections" }).getByRole("menuitemradio", { name: /^Folders/ }).click();
    await page.keyboard.press("Escape");
    await page.evaluate(() => document.activeElement?.blur());
    await settle(page);
  }

  const rec = new Recorder(page, "layouts", DESKTOP, { border: "light" });
  const step = async (l) => {
    await rec.tap(button, undefined, 0.3);
    await rec.hold(0.1);
    await rec.tap(page.getByRole("menuitemradio", { name: new RegExp(`^${l}`) }), undefined, 0.25);
    await page.evaluate(() => document.activeElement?.blur());
    await rec.hold(0.8);
  };
  await rec.hold(0.7);
  for (const l of before) await step(l);
  // The first article in view that no other clip has opened: the page's lead, unless a clip filmed before this one
  // opened it (the lead can change while the clips are filmed, when a feed brings a newer article).
  const links = page.locator('article[data-item-id] a[href^="/i/"]');
  const viewHeight = page.viewportSize().height;
  let lead, leadId;
  for (let i = 0, n = await links.count(); i < n && !lead; i++) {
    const box = await links.nth(i).boundingBox();
    if (!box || box.y < 0 || box.y + box.height > viewHeight) continue;
    const id = await links.nth(i).evaluate((a) => a.closest("article[data-item-id]").getAttribute("data-item-id"));
    if (!shown.has(id)) [lead, leadId] = [links.nth(i), id];
  }
  if (!lead) throw new Error("layouts: every article in view on the Unread page is one another clip opened already");
  shown.add(leadId);
  await rec.tap(lead, () => lead.click().then(() => page.locator("#article-title").waitFor({ timeout: 15000 })), 0.35);
  await rec.hold(0.7);
  for (const l of beside) await step(l);
  // Unread in the sidebar closes the article; the cards fill the width again.
  const unread = page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: /^Unread/ }).first();
  await rec.tap(unread, () => unread.click().then(() => page.waitForURL(/\/l\/unread$/)), 0.35);
  await page.evaluate(() => document.activeElement?.blur());
  await settle(page);
  await rec.home(0.35);
  await rec.hold(0.3);
  // Opening the article marked it read, which dims it among the cards; the fade brings back the first frame.
  await rec.fadeToFirst(0.2, 0.3);
  return rec;
}

/**
 * Phone: the newest article of the first of FONT_FEEDS that has a paragraph of real text and that no other clip opened,
 * scrolled so the screen starts at that paragraph; the Aa sheet steps through four reading fonts that differ at a
 * glance (a monospace, a serif, the easy-to-read one, a slab), and back to the default. After each change the
 * paragraph is put back at the top of the screen, so the lines above the sheet are always the same text.
 */
async function fonts() {
  const page = await open(PHONE, "light");
  let feed;
  let id;
  for (const title of FONT_FEEDS) {
    feed = findFeed(title);
    id = await pickArticle(page, feed, (html) => /<p[^>]*>[^<]{200}/i.test(html)).catch(() => null);
    if (id) break;
  }
  if (!id) throw new Error(`no article of ${FONT_FEEDS.join(" or ")} today has a long paragraph: choose another feed for the fonts clip`);
  // Straight to the article: the newest one that fits may be far down the feed's list, out of the rendered rows.
  shown.add(id);
  await page.goto(`/i/${id}`);
  await page.locator("#article-title").waitFor({ timeout: 15000 });
  await settle(page);
  const para = page.locator('article[aria-labelledby="article-title"] p').filter({ hasText: /.{200}/ }).first();
  const anchor = async () => {
    await scrollTo(para, (await scrollTop(para)) + (await para.evaluate((el) => el.getBoundingClientRect().top)) - 56);
    await settle(page);
  };
  await anchor();
  const aa = page.getByRole("button", { name: "Reading appearance" }).first();
  const font = page.getByLabel("Reading font");
  const picks = ["jetbrains-mono", "vollkorn", "easy", "arvo"];
  await aa.tap();
  for (const id of [...picks, "default"]) await font.selectOption(id).then(() => settle(page));
  await page.locator("[data-sheet-catcher]").click({ position: { x: 200, y: 100 } });
  await settle(page);
  await anchor();

  const rec = new Recorder(page, "fonts", PHONE, { border: "light", rest: PHONE_REST });
  await rec.hold(0.4);
  await rec.tap(aa);
  await rec.hold(0.3);
  // The dot rests at the select's right end, off the font's name.
  await rec.move(font, undefined, "right");
  for (const id of picks) {
    await rec.press(() => font.selectOption(id).then(() => settle(page)).then(anchor));
    await rec.hold(1);
  }
  await rec.press(() => font.selectOption("default").then(() => settle(page)).then(anchor));
  await rec.hold(0.6);
  // A tap on the article above the sheet closes it.
  await rec.tap({ x: 200, y: 120 }, () => page.locator("[data-sheet-catcher]").click({ position: { x: 200, y: 120 } }));
  await rec.home();
  await rec.hold(0.4);
  return rec;
}

/** Phone, Midnight: Electrek's photos in the Cards layout, scrolled; one opened, its text scrolled, and back. */
async function scrolling() {
  const page = await open(PHONE, "dark");
  await page.goto(`/l/all?feed=${findFeed(CLIP_FEEDS.scrolling[0]).id}`);
  await page.locator('article[data-item-id] a[href^="/i/"]').first().waitFor({ timeout: 20000 });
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

  // Every scrolled frame is a new picture full of photographs, so this clip is encoded a little lower and at 15 frames
  // a second to stay near 1.4 MB; the pictures still look clean.
  const rec = new Recorder(page, "scrolling", PHONE, { border: "dark", quality: 58, fps: 15, rest: PHONE_REST });
  await rec.hold(0.6);
  await rec.scroll(list(), 0, depth, 1.6);
  await rec.hold(0.3);
  const card = await cardNearMiddle(page, (id) => !shown.has(id));
  shown.add(card);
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
  // The dot leaves the Back button at once for its place in the header, right of the list's title.
  await rec.home(0.4);
  await rec.hold(0.2);
  const at = await scrollTop(list());
  await rec.scroll(list(), at, 0, 0.9);
  await rec.hold(0.4);
  return rec;
}

// ---------------------------------------------------------------------------------------------------------------------
// The server, the account and the feeds

/**
 * Builds Kipple (or takes --bin) and starts it with an empty data folder on a free loopback port: setup mode. The web
 * app is built first when web/dist is missing or stale (the binary embeds it), with the check seed.mjs uses.
 */
async function startFreshServer() {
  let bin = opt.bin && resolve(opt.bin);
  if (!bin) {
    if (buildWebIfStale(root) !== 0) throw Object.assign(new Error("the web app did not build (npm run build in web/, output above): Kipple would serve its placeholder page"), { exitCode: 2 });
    bin = join(work, process.platform === "win32" ? "kipple.exe" : "kipple");
    console.log("building Kipple ...");
    const b = spawnSync("go", ["build", "-o", bin, "./cmd/kipple"], { cwd: root, stdio: "inherit" });
    if (b.error || b.status !== 0) throw Object.assign(new Error("go build failed: readme-clips needs Go on PATH, or --bin <kipple binary>"), { exitCode: 2 });
  }
  const port = await new Promise((ok, fail) => {
    const srv = createServer();
    srv.once("error", fail);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => ok(port));
    });
  });
  const data = join(work, "data");
  mkdirSync(data, { recursive: true });
  // Kipple reads no variable now; none of the shell's old KIPPLE_ ones is passed on (the server refuses to start with a moved
  // data path or port). The port and folder are flags.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith("KIPPLE_")));
  const fail = (message) => Object.assign(new Error(message), { exitCode: 2 });
  // A file that cannot run fails at once on Windows (spawn throws) and a moment later elsewhere (an "error" event).
  let child;
  try {
    child = spawn(bin, ["serve", "--listen", `127.0.0.1:${port}`, "--data", data], { env, stdio: ["ignore", "ignore", "inherit"] });
  } catch (e) {
    throw fail(`could not start ${bin}: ${e.message}`);
  }
  let failed = null;
  child.on("error", (e) => (failed = e));
  servers.push(child);
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    if (failed) throw fail(`could not start ${bin}: ${failed.message}`);
    if (child.exitCode !== null || child.signalCode !== null) {
      throw fail(`${bin} serve stopped before it answered, ${child.signalCode ? `killed by ${child.signalCode}` : `with exit code ${child.exitCode}`}`);
    }
    try {
      if ((await fetch(`${url}/healthz`)).ok) return url;
    } catch {
      /* not up yet */
    }
    if (i > 150) throw fail(`${bin} serve did not answer at ${url}/healthz within 30 s`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** Creates the account with a made-up password, never printed, and leaves the page on the feed picker. */
async function createAccount(page) {
  await page.goto("/");
  await page.getByLabel("Username").fill("reader");
  await page.getByLabel("Password", { exact: true }).fill(randomBytes(12).toString("base64url"));
  await page.getByRole("button", { name: "Create my account" }).click();
  await page.locator("[data-category] input[type=checkbox]").first().waitFor({ timeout: 20000 });
}

/** Off camera, when the starter-feeds clip is not made: every starter feed, a folder per category. */
async function addStarterFeeds(page) {
  await page.getByRole("button", { name: "Select all" }).click();
  await page.getByRole("button", { name: /^Add \d+ feeds$/ }).click();
  await page.getByRole("navigation", { name: "Primary" }).first().waitFor({ timeout: 60000 });
  await waitForFeeds(page);
}

/**
 * After "Add": waits (up to three minutes) until every feed has articles, then (up to four more) until Kipple has
 * found their icons by itself, and keeps the account's cookies, feeds and folders for the clips. Logs how long each
 * took, and which feeds came without, for the record. Stops (exit code 2) after the articles wait, without waiting for
 * icons, when no feed has articles or one that a chosen clip films (NEEDS) has none: no internet, most likely.
 */
async function waitForFeeds(page) {
  const t0 = Date.now();
  const poll = async (what, done, limit) => {
    for (;;) {
      const boot = await api(page, "/api/bootstrap");
      const missing = boot.feeds.filter((f) => !done(f)).map((f) => f.title);
      if (!missing.length || Date.now() - t0 > limit) {
        console.log(`starter feeds: ${what} after ${((Date.now() - t0) / 1000).toFixed(0)} s${missing.length ? `, none for ${missing.join(", ")}` : ""}`);
        return boot;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  };
  const got = await poll("articles", (f) => f.unread > 0, 180000);
  const has = (title) => got.feeds.some((f) => f.title === title && f.unread > 0);
  const lacking = [];
  for (const name of chosen) {
    const need = NEEDS[name] ?? {};
    if (need.folder && !(got.folders.find((f) => f.name === need.folder)?.unread > 0)) lacking.push(`${name} (the ${need.folder} folder)`);
    for (const t of need.feeds ?? []) if (!has(t)) lacking.push(`${name} (${t})`);
    if (need.anyOf && !need.anyOf.some(has)) lacking.push(`${name} (${need.anyOf.join(" or ")})`);
  }
  const empty = got.feeds.filter((f) => !(f.unread > 0)).map((f) => f.title);
  if (lacking.length || empty.length === got.feeds.length) {
    const what = lacking.length ? `the ${lacking.join(", ")} clip${lacking.length > 1 ? "s" : ""} cannot be filmed` : "there is nothing to film";
    throw Object.assign(new Error(`no articles after ${((Date.now() - t0) / 1000).toFixed(0)} s from ${empty.join(", ") || "any feed"}, so ${what}: check the internet connection and run this again`), { exitCode: 2 });
  }
  const boot = await poll("icons", (f) => !!f.icon, 420000);
  app = { storageState: await page.context().storageState(), feeds: boot.feeds, folders: boot.folders };
}

/** A starter feed by its title, as Kipple has it. */
function findFeed(title) {
  const found = app.feeds.find((f) => f.title === title);
  if (!found) throw new Error(`no starter feed titled "${title}": starter/feeds.json changed, so choose another feed for this clip`);
  return found;
}

/** GET from the API as the page's account. */
async function api(page, path, params) {
  const res = await page.request.get(`${base}${path}`, params ? { params } : undefined);
  if (!res.ok()) throw new Error(`GET ${path}: ${res.status()}`);
  return res.json();
}

/** POST /api/items/mark-read with this body, as the web app sends it. */
async function markRead(page, data) {
  const res = await page.request.post(`${base}/api/items/mark-read`, { data, headers: { "X-Kipple-Client": "web", Origin: base } });
  if (!res.ok()) throw new Error(`mark-read failed: ${res.status()} ${await res.text()}`);
}

/** Every article of the account, as the list API gives them. */
async function allItems(page) {
  const items = [];
  for (let cursor = ""; ; ) {
    const list = await api(page, "/api/items", { view: "all", limit: 200, ...(cursor ? { cursor } : {}) });
    items.push(...list.items);
    if (!list.next_cursor) return items;
    cursor = list.next_cursor;
  }
}

/**
 * Every article unread (opening one marks it read, which dims it in a list, so each clip starts the same), then the
 * OFF_CAMERA feeds read.
 */
async function resetReads(page) {
  const ids = (await allItems(page)).filter((i) => i.read).map((i) => i.id);
  if (ids.length) await markRead(page, { ids, read: false });
  for (const title of OFF_CAMERA) await markRead(page, { scope: { feed_id: findFeed(title).id }, read: true });
}

/**
 * The newest article of `feed` that has a picture in the list, that no other clip opened and whose text passes `test`,
 * with no advertising in it: the articles change every day, so the clips choose by feed, never by title. A link to an
 * app store, or a post "brought to you by" someone, counts as advertising.
 */
async function pickArticle(page, feed, test) {
  const list = await api(page, "/api/items", { view: "all", feed: feed.id, limit: 40 });
  for (const item of list.items) {
    if (!item.image || shown.has(item.id)) continue;
    const html = (await api(page, `/api/items/${item.id}`)).content_html ?? "";
    if (test(html) && !/sponsor|advertis|brought to you by|apps\.apple\.com|play\.google\.com/i.test(html)) return item.id;
  }
  throw new Error(`no article of ${feed.title} today has what this clip needs: choose another feed for it`);
}

// ---------------------------------------------------------------------------------------------------------------------
// Pages and waits

/** A new page at the clip's size and colour scheme, signed in as the account, its reads reset. */
async function open(device, scheme, storageState = app?.storageState) {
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
  if (storageState) await resetReads(page);
  return page;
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

/** The sidebar shows the six category folders closed, so all of them fit. */
async function collapseFolders(page) {
  const all = page.getByRole("button", { name: /^(Collapse|Expand) all folders$/ });
  await all.waitFor({ timeout: 15000 });
  if ((await all.getAttribute("aria-label")).startsWith("Collapse")) await all.click();
  await page.evaluate(() => document.activeElement?.blur());
}

function sidebarFolder(page, name) {
  return page.getByRole("navigation", { name: "Primary" }).getByRole("link", { name: new RegExp(`^${name}\\b`) }).first();
}

/** Opens the article with this id from the list on screen. */
async function openArticle(page, id) {
  shown.add(id);
  await page.locator(`article[data-item-id="${id}"] a[href^="/i/"]`).first().click();
  await page.locator("#article-title").waitFor({ timeout: 15000 });
  await page.evaluate(() => document.activeElement?.blur());
  await settle(page);
}

/** The id of the first article in the list on screen whose picture has loaded and that `ok` accepts. */
async function firstPictured(page, ok = () => true) {
  await page.locator("article[data-item-id]").first().waitFor({ timeout: 20000 });
  await settle(page);
  const ids = await page.evaluate(() =>
    [...document.querySelectorAll("article[data-item-id]")].filter((a) => [...a.querySelectorAll("img")].some((i) => i.naturalWidth > 200)).map((a) => a.getAttribute("data-item-id")),
  );
  const id = ids.find(ok);
  if (!id) throw new Error("no article in the list has a picture (or every one with a picture is another clip's)");
  return id;
}

/** The id of the whole card nearest the middle of the window that has a loaded picture and that `ok` accepts. */
async function cardNearMiddle(page, ok = () => true) {
  const ids = await page.evaluate(() => {
    const mid = window.innerHeight * 0.45;
    return [...document.querySelectorAll("article[data-item-id]")]
      .filter((c) => [...c.querySelectorAll("img")].some((i) => i.naturalWidth > 200))
      .map((c) => ({ c, r: c.getBoundingClientRect() }))
      .filter(({ r }) => r.top > 60 && r.bottom < window.innerHeight - 70)
      .sort((a, b) => Math.abs(a.r.top + a.r.height / 2 - mid) - Math.abs(b.r.top + b.r.height / 2 - mid))
      .map(({ c }) => c.getAttribute("data-item-id"));
  });
  const id = ids.find(ok);
  if (!id) throw new Error("no whole card with a picture on screen to open (or every one is another clip's)");
  return id;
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
  if (y === "max") return s.scrollHeight - s.clientHeight;
  if (y === "top") return s === document.scrollingElement ? 0 : s.getBoundingClientRect().top;
  if (y !== undefined) s.scrollTop = y;
  return s.scrollTop;
}
const scrollTo = (locator, y) => locator.evaluate(scrollerScript, y);
const scrollTop = (locator) => locator.evaluate(scrollerScript);
const scrollMax = (locator) => locator.evaluate(scrollerScript, "max");
// Where the scroller's visible area starts in the window.
const paneTop = (locator) => locator.evaluate(scrollerScript, "top");

// ---------------------------------------------------------------------------------------------------------------------
// Frames

const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

/**
 * Takes a clip's frames into a folder of numbered PNG files, `fps` to the second (20 unless a clip of many photographs
 * needs fewer to stay small). A held moment repeats the last frame; the pointer dot is an element drawn over the page,
 * moved a step per frame.
 */
class Recorder {
  constructor(page, name, device, { border, quality = 72, fps = FPS, rest }) {
    Object.assign(this, { page, name, device, border, quality, fps, count: 0, last: null, first: null });
    this.dir = join(work, name);
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(this.dir, { recursive: true });
    // The dot rests off the controls (right of centre unless the clip says where), and comes back there at the end so
    // the clip loops.
    this.rest = rest ?? { x: Math.round(device.width * (device.mobile ? 0.7 : 0.6)), y: Math.round(device.height * (device.mobile ? 0.62 : 0.55)) };
    this.at = { ...this.rest };
    this.dot = { scale: 1, ring: 0 };
  }

  file(i) {
    return join(this.dir, `f${String(i).padStart(5, "0")}.png`);
  }

  put(png) {
    writeFileSync(this.file(this.count), png);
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
    for (let i = Math.round(seconds * this.fps); i > 0; i--) this.put(this.last);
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

  /** The centre of a locator (or, with `edge` "right", a little in from its right end), or a point as given. */
  async point(target, edge) {
    if (typeof target.x === "number") return target;
    const box = await target.boundingBox();
    if (!box) throw new Error(`${this.name}: nothing to point at`);
    const x = edge === "right" ? box.x + box.width - Math.min(22, box.width / 4) : box.x + box.width / 2;
    return { x: Math.round(x), y: Math.round(box.y + box.height / 2) };
  }

  /** Glides the dot to a control (eased). */
  async move(target, seconds = 0.45, edge) {
    const to = await this.point(target, edge);
    const from = { ...this.at };
    const n = Math.max(2, Math.round(seconds * this.fps));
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

  /** Scrolls `locator`'s scroller from one position to another, eased, a frame per step. */
  async scroll(locator, from, to, seconds) {
    const n = Math.max(2, Math.round(seconds * this.fps));
    for (let i = 1; i <= n; i++) {
      await scrollTo(locator, Math.round(from + (to - from) * ease(i / n)));
      await settle(this.page, 10000);
      await this.frame();
    }
  }

  /** Scrolls the page smoothly, in `seconds`, until the control is well inside the window, when it is not already. */
  async reveal(locator, seconds = 0.6) {
    const box = await locator.boundingBox();
    const h = this.device.height;
    if (box && box.y > 80 && box.y + box.height < h - 80) return;
    const from = await scrollTop(locator);
    const by = box ? box.y + box.height / 2 - h * 0.55 : 0;
    await this.scroll(locator, from, from + by, seconds);
  }

  /**
   * Cross-fades from the last frame back to the first, so a clip that ends elsewhere still loops without a jump, then
   * holds the first frame `after` seconds.
   */
  async fadeToFirst(seconds, after = 0.3) {
    for (const png of await this.blend(this.last, this.first, seconds)) this.put(png);
    if (after > 0) await this.hold(after);
  }

  /**
   * Turns the clip round: the frames from `at` on come first, then a cross-fade of `seconds` from the last of them to
   * frame 0, then the frames before `at`. A clip filmed in the order things happen can so open on its middle; the
   * frame before `at` must be the same picture as the one at `at`, so the turned clip still loops without a jump.
   */
  async rotate(at, seconds) {
    const tmp = (i) => join(this.dir, `t${String(i).padStart(5, "0")}.png`);
    const n = this.count;
    for (let i = 0; i < n; i++) renameSync(this.file(i), tmp(i));
    // The last blend is frame 0 itself, which follows.
    const blends = (await this.blend(readFileSync(tmp(n - 1)), readFileSync(tmp(0)), seconds)).slice(0, -1);
    let k = 0;
    for (let i = at; i < n; i++) renameSync(tmp(i), this.file(k++));
    for (const png of blends) writeFileSync(this.file(k++), png);
    for (let i = 0; i < at; i++) renameSync(tmp(i), this.file(k++));
    this.count = k;
    this.first = readFileSync(this.file(0));
    this.last = readFileSync(this.file(k - 1));
  }

  /** The frames of a cross-fade from PNG `a` to PNG `b` in `seconds`, ending on `b`. */
  async blend(a, b, seconds) {
    const n = Math.max(2, Math.round(seconds * this.fps));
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
    return blends.map((s) => Buffer.from(s, "base64"));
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
  // -reinit_filter 0: the cross-faded frames are PNG files of another pixel format than the screenshots, and a filter
  // graph rebuilt mid-clip would drop every frame before them (the GIF copy kept only the fade).
  ffmpegRun([
    "-framerate", String(rec.fps), "-reinit_filter", "0", "-i", join(rec.dir, "f%05d.png"), "-i", join(rec.dir, "mask.png"), "-i", join(rec.dir, "border.png"),
    "-filter_complex", "[1]format=gray[m];[0][m]alphamerge[a];[a][2]overlay=format=auto,format=yuva420p",
    "-c:v", "libwebp_anim", "-lossless", "0", "-quality", String(rec.quality), "-compression_level", "6", "-loop", "0", "-an", file,
  ]);
  const bytes = statSync(file).size;
  const seconds = rec.count / rec.fps;
  const loops = await same(rec.first, rec.last);
  const moves = await animates(file, width, height);
  console.log(`clip-${name}.webp  ${width}x${height}  ${seconds.toFixed(2)} s  ${(bytes / 1024).toFixed(0)} KB${loops ? "" : "  (last frame differs from the first)"}${moves ? "" : "  (DOES NOT ANIMATE)"}`);
  if (!moves) process.exitCode = 1;
  if (opt.review) {
    const sheet = join(opt.review, `clip-${name}-sheet.png`);
    writeFileSync(sheet, await contactSheet(rec));
    ffmpegRun(["-framerate", String(rec.fps), "-reinit_filter", "0", "-i", join(rec.dir, "f%05d.png"), "-vf", "split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle", "-loop", "0", join(opt.review, `clip-${name}.gif`)]);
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
    .map((i) => `<figure><img src="data:image/png;base64,${readFileSync(join(rec.dir, files[i])).toString("base64")}" width="${thumb}"><figcaption>${(i / rec.fps).toFixed(2)} s</figcaption></figure>`)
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

// Ctrl+C (once): the same clean-up as the end of a run, then exit 130. A second Ctrl+C stops at once.
let interrupted = false;
// cleanUp's one run, declared here because the run below calls it before the function's own place in the file.
let cleaning;
process.once("SIGINT", () => {
  interrupted = true;
  console.error("stopped by Ctrl+C: stopping the server and deleting the temp folder");
  cleanUp().finally(() => process.exit(130));
});

try {
  try {
    // handleSIGINT off: Playwright's own Ctrl+C handler would exit before the clean-up has run.
    browser = await chromium.launch({ handleSIGINT: false }).catch((e) => {
      throw new Error(`Chromium for Playwright did not start (install it with npx playwright install chromium from web/): ${firstLine(e)}`);
    });
    work = mkdtempSync(join(tmpdir(), "kipple-clips-"));
    base = await startFreshServer();
    const page = await open(DESKTOP, "light");
    await createAccount(page);
    if (chosen.includes("starter-feeds")) await finish("starter-feeds", await starterFeeds(page));
    else {
      await addStarterFeeds(page);
      await page.context().close();
    }
    for (const name of chosen) if (CLIPS[name]) await finish(name, await CLIPS[name]());
  } finally {
    await cleanUp();
  }
} catch (e) {
  // After Ctrl+C the run fails on the closed browser; the SIGINT handler has said why.
  if (!interrupted) {
    console.error(firstLine(e));
    process.exitCode = e?.exitCode ?? 1;
  }
}

function firstLine(e) {
  return String(e?.message ?? e).split("\n")[0];
}

/** Closes the browser, stops the servers and deletes the temp folder, once, however often it is called. */
function cleanUp() {
  cleaning ??= (async () => {
    await browser?.close().catch(() => {});
    // The server must have exited before its binary and data folder can be deleted (Windows keeps them locked until
    // then). A server that never started, or already stopped, is not waited for; one that ignores the kill gets 10 s.
    await Promise.all(servers.filter((s) => s.pid !== undefined && s.exitCode === null && s.signalCode === null).map(stopServer));
    if (work) {
      try {
        rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
      } catch (e) {
        console.warn(`could not delete the temp folder ${work}: ${firstLine(e)}`);
      }
    }
  })();
  return cleaning;
}

/**
 * Stops a server and waits for it to exit, at most 10 s; then kills it outright, gives the kill 2 s to land (so the
 * binary is unlocked before the temp folder is deleted) and lets Node exit without it.
 */
function stopServer(s) {
  return new Promise((done) => {
    const timer = setTimeout(() => {
      s.kill("SIGKILL");
      s.unref();
      setTimeout(done, 2000);
    }, 10000);
    s.once("exit", () => {
      clearTimeout(timer);
      done();
    });
    s.kill();
  });
}
