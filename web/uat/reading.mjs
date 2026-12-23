// UAT: reading typography of an article (design review, Read package).
//
//   npm run seed                       in one terminal
//   npm run uat:reading                in another
//   npm run uat:reading -- --url http://127.0.0.1:7091 --screenshots <dir> --headed
//
// The flow serves its own feeds on a loopback port (two articles: one with every block an article can have, one with a
// tall picture; and a feed with an Arabic name and one Arabic article), so it needs no particular seed. On a phone (375x812) and a desktop (1280x800) it
// opens them and checks what the browser computes:
//   R1  bullet lists show discs (circles when nested) and numbered lists decimals (the base style reset clears them);
//   R2  the title is 1.75 rem, the body headings step down from it (h2 1.2 em) and all are weight 650;
//   R3  (the embed poster keeps 16:9 in landscape) a tall picture on its own line, bare or in a div, a figure or a link, is capped at min(70% of the window,
//       40 rem), is drawn contained and centred; an icon in a line of text and a row of icons keep their own size and
//       are not centred; a picture keeps the width attribute it was given (12 px on a 24 px file), and a capped one is as narrow
//       as its drawn shape, also when it was given only a width; a caption starts under its picture's edge;
//   R4  code and tables wider than the column are focusable and named ("Code"; a table keeps its caption as its name,
//       otherwise "Table"), axe's scrollable-region-focusable finds nothing, and a table in a figure is not centred text;
//       a table that starts to overflow when the text grows becomes focusable;
//   R5  on a wide desktop, where the column is narrower than the pane, in a reading font far wider than the app font,
//       the header and the body are one width and the column holds about 66 characters of that font (the Standard density);
//   R6  an Arabic article from a feed with an Arabic name lays out right to left (the feed line, its title, byline, and
//       the body, whose paragraphs have no dir of their own) while the word "Unread" stays left to right;
//   R7  table headers start-align, a number cell sits on the end edge, and a cell of running text keeps at least 10 em;
//   R8  a wide table's caption is in the window, over the start of the table;
//   R9  a video without a preview picture: Play has a frame of its own with no word drawn in it, the link under it is not covered
//       by Play, nothing is asked of another site before Play is pressed, and the page does not move when it is;
//   R10 Listen reads on with its controls in the window and the spoken paragraph clear of them; a reader who scrolls away is left
//       there, and the page follows again from the next press of a control; Tab through the controls does not move the page, a link
//       that takes focus is clear of them, and no text moves when it is highlighted (a quote, a list, a table's cells);
//   R11 in a list an Arabic title and summary start at the right edge, a title has room for the tails of its letters, and
//       nothing of a longer title's fourth line shows under the third.
// It only runs against a loopback address with the seed's credentials unless --allow-remote is given.
// Exit code: 0 clean, 1 findings, 2 setup error.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { deflateSync } from "node:zlib";
import { start, waitForStillFor } from "./common.mjs";

const require = createRequire(import.meta.url);
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
const t = await start(import.meta.url, 25);
const { check, step } = t;

const FEED = "UAT feed reading";
const ESSAY = "UAT reading essay with every block";
const ARABIC = "عنوان باللغة العربية يمتد عبر السطر";
const PICTURES = "UAT reading a tall picture";
const ALOUD = "UAT reading aloud with a video";
const SHAPES = "UAT reading aloud in every shape";
const LONG = `UAT reading a title that is cut ${"ÉÀÊ gypsy jogging ".repeat(14)}`.trim();
// The cleanup every flow runs finds feeds by a "UAT feed " title, which this name cannot start with, and the library list has no
// addresses to match: so the flow removes this feed itself when each viewport is done (and addFeed removes a leftover of an earlier run).
const ARABIC_FEED = "مدونة عربية للتجربة";

/** A solid-colour PNG, so the flow needs no image files. */
function png(w, h, [r, g, b]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head[8] = 8;
  head[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => [r, g, b]).flat())]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const IMAGES = { "/img/icon.png": png(24, 24, [200, 60, 60]), "/img/wide.png": png(400, 200, [60, 160, 90]), "/img/tall.png": png(400, 1000, [60, 120, 200]) };

let base = "";
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const wide = (n) => `<tr>${Array.from({ length: 8 }, (_, i) => `<${n}>${n === "th" ? `Column ${i + 1}` : i === 1 ? "6,650" : `Cell text number ${i + 1} in the row`}</${n}>`).join("")}</tr>`;
const tall = () => `<img src="${base}/img/tall.png" width="400" height="1000" alt="">`;
const icon = () => `<img src="${base}/img/icon.png" width="24" height="24" alt="">`;
// The 24 px picture, asked to be 12 px wide: the width attribute decides, not the picture's own size.
const small = () => `<img src="${base}/img/icon.png" width="12" height="12" alt="">`;
const essayHtml = () =>
  [
    "<h2>A second-level heading</h2>",
    `<p>A line of text with an icon ${icon()} inside it, and a small one ${small()} too.</p>`,
    `<p>${icon()}${icon()}${icon()}</p>`,
    "<ul><li>An item<ul><li>A nested item</li></ul></li><li>Another</li></ul>",
    "<ol><li>First step</li><li>Second step</li></ol>",
    `<pre><code>func main() {\n\tfmt.Println("a line of code wide enough to need sideways scrolling on a phone screen, and on a desktop pane too, which it should do")\n}</code></pre>`,
    `<table><caption>Rivers by length</caption><thead>${wide("th")}</thead><tbody>${wide("td")}</tbody></table>`,
    `<table><thead>${wide("th")}</thead><tbody>${wide("td")}</tbody></table>`,
    `<figure><table><thead>${wide("th")}</thead><tbody>${wide("td")}</tbody></table><figcaption>A table in a figure</figcaption></figure>`,
    tall(),
    `<div>${tall()}</div>`,
    `<figure>${tall()}<figcaption>A tall picture</figcaption></figure>`,
    // Only a width: the width is a cap, the file's own shape sets the box.
    `<figure><img src="${base}/img/tall.png" width="300" alt=""><figcaption>A tall picture given only a width</figcaption></figure>`,
    `<p><a href="https://example.com/">${tall()}</a></p>`,
    `<p><img src="${base}/img/wide.png" width="200" height="100" alt=""></p>`,
    "<table><thead><tr><th>River</th><th>Length</th><th>Bridges</th><th>Notes</th></tr></thead><tbody><tr><td>Long one</td><td>6,650 km</td><td>41</td><td>A cell with more text than the others</td></tr></tbody></table>",
    // Fits the column at the normal text size; R4 grows the text until it does not.
    "<table><tr><td>Alpha</td><td>Beta</td><td>Gamma</td></tr></table>",
    "<p>The last paragraph.</p>",
  ].join("");
const aloudHtml = () =>
  `<iframe src="https://player.vimeo.com/video/76979871" width="640" height="360"></iframe>${Array.from({ length: 20 }, (_, n) => `<p>Paragraph ${n + 1}. ${"A sentence about the river and the bridge over it. ".repeat(8)}</p>`).join("")}`;
const shapesHtml = () =>
  `<p>A paragraph with <a href="https://example.com/">a link</a>.</p><blockquote>A quote with bare text.</blockquote><blockquote><p>A quote with a paragraph.</p></blockquote><ul><li>An item</li></ul><ol><li>A step</li></ol><dl><dt>A term</dt><dd>What it means.</dd></dl><table><caption>A caption</caption><tr><td>1</td><td>2</td></tr></table><table><tr><td>A cell.</td></tr><tr><td><p>A paragraph in a cell.</p></td></tr></table>Bare text.<div dir="rtl">نص عربي.</div>${"<p>The end is further down. </p>".repeat(40)}`;
/** Runs in the page before the app: a speech engine that says nothing, and ends a piece only when the flow says so. */
const silentVoice = () => {
  let now = null;
  const synth = { speaking: false, paused: false, pending: false, getVoices: () => [], addEventListener() {}, removeEventListener() {}, pause() {}, resume() {} };
  synth.speak = (u) => ((now = u), (synth.speaking = true));
  synth.cancel = () => ((now = null), (synth.speaking = false));
  Object.defineProperty(window, "speechSynthesis", { value: synth, configurable: true });
  window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; this.lang = ""; this.voice = null; } };
  window.kpEndPiece = () => { const u = now; now = null; u?.onend?.(); };
};
const server = createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  if (IMAGES[path]) return void res.writeHead(200, { "Content-Type": "image/png" }).end(IMAGES[path]);
  if (path !== "/feed.xml" && path !== "/uat-feed-arabic.xml") return void res.writeHead(404).end();
  const item = (title, n, html, author = "") =>
    `<item><title>${esc(title)}</title><link>${base}/page/${n}</link><guid isPermaLink="false">uat-reading-${n}</guid><pubDate>${new Date(Date.now() - n * 60000).toUTCString()}</pubDate>${author ? `<dc:creator>${esc(author)}</dc:creator>` : ""}<description>${esc(html)}</description></item>`;
  const channel = (title, items) => `<?xml version="1.0"?><rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title>${title}</title><link>${base}/</link><description>t</description>${items}</channel></rss>`;
  res
    .writeHead(200, { "Content-Type": "application/rss+xml; charset=utf-8" })
    .end(
      path === "/uat-feed-arabic.xml"
        ? channel(ARABIC_FEED, item(ARABIC, 2, "<p>نص عربي في المقالة، فقرة كاملة من اليمين إلى اليسار، من غير سمة اتجاه.</p>", "كاتب عربي"))
        : channel(FEED, item(ESSAY, 1, essayHtml()) + item(PICTURES, 3, `<p>${tall()}</p>`) + item(ALOUD, 4, aloudHtml()) + item(SHAPES, 5, shapesHtml()) + item(LONG, 6, "<p>Text.</p>")),
    );
});
await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
base = `http://127.0.0.1:${server.address().port}`;

async function addFeed(page, path, title, count) {
  for (const f of (await t.boot(page)).feeds.filter((x) => x.title === title)) await page.request.delete(`/api/feeds/${f.id}`, { headers: t.WRITE });
  const added = await t.addLocalFeed(page, `${base}${path}`, title, (items) => items.length >= count);
  if (added.error) throw new Error(added.error);
  return added.feedId;
}

async function open(page, feedId, title) {
  await page.goto(`/l/all?feed=${feedId}`, { waitUntil: "load" });
  const rows = page.locator("[data-testid=list-scroll] [data-item-id]");
  await rows.first().waitFor({ timeout: 15000 });
  await rows.filter({ hasText: title }).first().locator("a").first().click();
  await page.waitForURL(/\/i\/\d+/, { timeout: 10000 });
  await page.getByTestId("article-body").waitFor({ timeout: 10000 });
  // Article pictures load lazily; the checks measure every one, the last of them far down a long article.
  await page.evaluate(() => document.querySelectorAll("[data-testid=article-body] img").forEach((i) => (i.loading = "eager")));
  await page.waitForFunction(() => [...document.querySelectorAll("[data-testid=article-body] img")].every((i) => i.complete));
  await bodyStill(page); // the observers and enhancers run after the first paint
}

/**
 * The article body has stopped changing: its rectangle (so also the pane's scroll and any resize), its running
 * animations and the size of its markup (the observers and enhancers add attributes and wrappers after the first paint)
 * are unchanged for 200 ms.
 */
const bodyStill = (page) =>
  waitForStillFor(page, 200, () =>
    page.evaluate(() => {
      const b = document.querySelector("[data-testid=article-body]");
      const r = b?.getBoundingClientRect();
      return [r ? [r.x, r.y, r.width, r.height].map(Math.round) : null, b?.scrollHeight, b?.innerHTML.length, document.getAnimations().length];
    }),
    { label: "the article body to stop changing" },
  );

try {
  await t.eachViewport(async (page, vp) => {
    const tag = vp.id;
    let feedId;
    let arabicFeedId;
    await step(`${tag} setup`, async () => {
      feedId = await addFeed(page, "/feed.xml", FEED, 5);
      arabicFeedId = await addFeed(page, "/uat-feed-arabic.xml", ARABIC_FEED, 1);
    });
    // The Arabic feed is not named "UAT feed ...", so the shared cleanup would leave it ahead of the seed's feeds in the library.
    const dropArabic = async () => {
      for (const f of (await t.boot(page)).feeds.filter((x) => x.title === ARABIC_FEED)) await page.request.delete(`/api/feeds/${f.id}`, { headers: t.WRITE }).catch(() => {});
    };
    if (feedId === undefined || arabicFeedId === undefined) return dropArabic();

    await step(`${tag} essay`, async () => {
      await open(page, feedId, ESSAY);
      const body = page.getByTestId("article-body");
      const m = await body.evaluate((el) => {
        const cs = (e) => getComputedStyle(e);
        return {
          ul: cs(el.querySelector("ul > li")).listStyleType,
          nested: cs(el.querySelector("ul ul > li")).listStyleType,
          ol: cs(el.querySelector("ol > li")).listStyleType,
          h2: cs(el.querySelector("h2")).fontSize,
          h2w: cs(el.querySelector("h2")).fontWeight,
          body: cs(el).fontSize,
        };
      });
      check(m.ul === "disc" && m.ol === "decimal" && m.nested === "circle", `${tag} R1 markers`, "bullets are discs (circles nested) and numbers decimal", JSON.stringify(m));
      const title = await page.locator("#article-title").evaluate((el) => ({ size: parseFloat(getComputedStyle(el).fontSize), weight: getComputedStyle(el).fontWeight, root: parseFloat(getComputedStyle(document.documentElement).fontSize) }));
      check(Math.abs(title.size - 1.75 * title.root) < 0.6 && title.weight === "650", `${tag} R2 title`, "the title is 1.75 rem at weight 650", `${title.size}px weight ${title.weight}`);
      check(Math.abs(parseFloat(m.h2) - 1.2 * parseFloat(m.body)) < 0.6 && m.h2w === "650", `${tag} R2 h2`, "an h2 is 1.2 em at weight 650", `${m.h2} weight ${m.h2w}`);

      // R3: pictures.
      const pics = await body.evaluate((el) => {
        const b = el.getBoundingClientRect();
        const box = (i) => {
          const r = i.getBoundingClientRect();
          return { w: Math.round(r.width), h: Math.round(r.height), display: getComputedStyle(i).display, mid: Math.round((r.left + r.right) / 2 - (b.left + b.right) / 2) };
        };
        const icons = [...el.querySelectorAll("img[width=\"24\"]")].map(box);
        const talls = [...el.querySelectorAll("img[width=\"400\"]")].map((i) => ({ ...box(i), nw: i.naturalWidth, nh: i.naturalHeight, fit: getComputedStyle(i).objectFit, where: i.parentElement.tagName.toLowerCase() }));
        return { icons, talls, vh: window.innerHeight, rem: parseFloat(getComputedStyle(document.documentElement).fontSize), small: [...el.querySelectorAll("img[width=\"12\"]")].map(box), alone: [...el.querySelectorAll("img[width=\"200\"]")].map(box), only: [...el.querySelectorAll("img[width=\"300\"]")].map(box), captions: [...el.querySelectorAll("figure:has(img) > figcaption")].map((c) => ({ cap: Math.round(c.getBoundingClientRect().left), img: Math.round(c.parentElement.querySelector("img").getBoundingClientRect().left), text: c.textContent })) };
      });
      const cap = Math.min(0.7 * pics.vh, 40 * pics.rem);
      check(pics.icons.length === 4 && pics.icons.every((i) => i.w === 24 && i.h === 24 && Math.abs(i.mid) > 10), `${tag} R3 icons`, "an icon in text and a row of icons keep the 24 px they were given and are not centred", JSON.stringify(pics.icons));
      check(pics.talls.length === 4, `${tag} R3 found`, "all four tall pictures are in the article", `${pics.talls.length} found`);
      check(pics.small.length === 1 && pics.small[0].w === 12 && pics.small[0].h === 12 && pics.small[0].display === "inline", `${tag} R3 width attribute`, "a picture keeps the width it was given (12 px on a 24 px file)", JSON.stringify(pics.small));
      check(pics.alone.length === 1 && pics.alone[0].w === 200 && pics.alone[0].h === 100 && pics.alone[0].display === "block", `${tag} R3 width attribute alone`, "a picture alone on its line keeps the width it was given (200 px on a 400 px file)", JSON.stringify(pics.alone));
      for (const [n, p] of pics.talls.entries()) {
        check(p.h <= cap + 1 && p.w <= p.nw && p.fit === "contain", `${tag} R3 cap ${n + 1} ${p.where}`, `a tall picture in a ${p.where} is capped (${p.h} <= ${cap}) and drawn contained (its shape kept)`, JSON.stringify(p));
        check(Math.abs(p.w - cap * (400 / 1000)) <= 2, `${tag} R3 box ${n + 1} ${p.where}`, `a capped picture in a ${p.where} is as wide as its drawn shape (${Math.round(cap * 0.4)}), not the 400 it was given`, JSON.stringify(p));
        check(p.display === "block" && Math.abs(p.mid) <= 2, `${tag} R3 centred ${n + 1} ${p.where}`, `a tall picture in a ${p.where} is centred`, JSON.stringify(p));
      }
      const only = pics.only[0];
      check(pics.only.length === 1 && Math.abs(only.w - cap * 0.4) <= 2 && only.h <= cap + 1 && Math.abs(only.mid) <= 2, `${tag} R3 width only`, `a tall picture given only a width is as wide as its drawn shape (${Math.round(cap * 0.4)}) and centred`, JSON.stringify(pics.only));
      check(pics.captions.length === 2 && pics.captions.every((c) => Math.abs(c.cap - c.img) <= 2), `${tag} R3 captions`, "a caption starts under its narrowed picture's edge", JSON.stringify(pics.captions));

      // The embed poster is a 16:9 frame, not a picture to cap: in a phone held sideways (844 x 390) the height cap would crop it.
      if (tag === "phone") {
        await page.setViewportSize({ width: 844, height: 390 });
        await bodyStill(page);
        // The server builds the poster from a thumbnail it fetches from the video site, so the flow builds the same markup.
        const poster = await body.evaluate(async (el) => {
          const fig = document.createElement("figure");
          fig.className = "kp-embed";
          const i = document.createElement("img");
          i.alt = "";
          fig.append(i);
          el.append(fig);
          i.src = el.querySelector("img[width=\"200\"]").src; // a picture the page already loads (its policy allows only those)
          await i.decode();
          const r = i.getBoundingClientRect();
          fig.remove();
          return { w: Math.round(r.width), h: Math.round(r.height) };
        });
        check(Math.abs(poster.h - (poster.w * 9) / 16) <= 1, `${tag} R3 poster`, "in landscape the embed poster keeps its 16:9 frame (not cropped by the picture cap)", JSON.stringify(poster));
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await bodyStill(page);
      }

      // R4: code and tables.
      const regions = await body.evaluate((el) => {
        const info = (e) => ({ over: e.scrollWidth > e.clientWidth, tab: e.getAttribute("tabindex"), role: e.getAttribute("role"), name: e.getAttribute("aria-label") });
        const tables = [...el.querySelectorAll("table")];
        return { pre: info(el.querySelector("pre")), captioned: info(tables[0]), plain: info(tables[1]), inFigure: info(tables[2]), figureAlign: getComputedStyle(tables[2].querySelector("td")).textAlign };
      });
      if (tag === "phone") check(regions.pre.over && regions.plain.over, `${tag} R4 overflow`, "on a phone the code and the wide table overflow (so the checks below are real)", JSON.stringify(regions));
      check(regions.pre.over ? regions.pre.tab === "0" && regions.pre.role === "region" && regions.pre.name === "Code" : regions.pre.tab === null, `${tag} R4 code`, "the code block is a focusable region named Code while it overflows", JSON.stringify(regions.pre));
      check(regions.plain.over ? regions.plain.tab === "0" && regions.plain.name === "Table" : regions.plain.tab === null, `${tag} R4 table`, "a wide table is focusable and named Table", JSON.stringify(regions.plain));
      check(regions.captioned.over ? regions.captioned.tab === "0" && regions.captioned.name === null : true, `${tag} R4 caption`, "a captioned table keeps its caption as its name (no aria-label)", JSON.stringify(regions.captioned));
      check(regions.figureAlign !== "center", `${tag} R4 figure`, "a table in a figure is not centred text", regions.figureAlign);
      // The text size grows (as the Aa panel does it, through the font size the body inherits): a table that fitted
      // now overflows and takes focus, and lets go of it when the text comes back.
      const small = () => body.evaluate((el) => { const tb = [...el.querySelectorAll("table")].at(-1); return { over: tb.scrollWidth > tb.clientWidth, tab: tb.getAttribute("tabindex") }; });
      const before = await small();
      await body.evaluate((el) => (el.style.fontSize = "4em"));
      await bodyStill(page);
      const grown = await small();
      await body.evaluate((el) => (el.style.fontSize = ""));
      await bodyStill(page);
      const back = await small();
      check(!before.over && before.tab === null && grown.over && grown.tab === "0" && back.tab === null, `${tag} R4 text size`, "a table that overflows only at a larger text size takes focus then, and lets go when the text is smaller", JSON.stringify({ before, grown, back }));
      if (regions.pre.over) {
        // The ring is the keyboard's: leave the block and come back with Tab.
        await body.locator("pre").focus();
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
        const ring = await body.locator("pre").evaluate((el) => (el === document.activeElement ? getComputedStyle(el).outlineStyle : "not focused"));
        check(ring !== "none" && ring !== "not focused", `${tag} R4 ring`, "a code block reached with Tab shows a focus ring", `outline-style ${ring}`);
      }
      await page.evaluate(AXE); // evaluated, not injected as a script tag: the page's CSP forbids inline scripts
      const axeFindings = await page.evaluate(async () => {
        const r = await window.axe.run(document.querySelector("article[aria-labelledby=article-title]"), { runOnly: ["scrollable-region-focusable"] });
        return r.violations.map((v) => `${v.id}: ${v.nodes.length}`);
      });
      check(axeFindings.length === 0, `${tag} R4 axe`, "axe finds no scrollable region without focus", axeFindings.join("; "));

      // R7: table cells.
      const cells = await body.locator("table").first().evaluate((el) => ({ th: getComputedStyle(el.querySelector("th")).textAlign, num: [...el.querySelectorAll("td")].map((c) => [c.textContent.trim(), c.dataset.kp ?? "", getComputedStyle(c).textAlign]) }));
      const numCell = cells.num.find(([text]) => text === "6,650");
      const cap8 = await body.locator("table").first().evaluate((el) => {
        const g = document.createRange();
        g.selectNodeContents(el.querySelector("caption"));
        const c = g.getBoundingClientRect();
        const b = el.getBoundingClientRect();
        return { over: el.scrollWidth > el.clientWidth, table: [Math.round(b.left), Math.round(b.right)], caption: [Math.round(c.left), Math.round(c.right)] };
      });
      check(cap8.over && cap8.caption[0] - cap8.table[0] < 8 && cap8.caption[1] <= cap8.table[1], `${tag} R8 caption`, "a wide table's caption starts at the table's edge, in the window", JSON.stringify(cap8));
      check(cells.th === "start" || cells.th === "left", `${tag} R7 th`, "table headers start-align", cells.th);
      check(numCell !== undefined && numCell[1] === "num" && (numCell[2] === "right" || numCell[2] === "end"), `${tag} R7 numbers`, "a number cell is marked and sits on the end edge", JSON.stringify(cells.num));
      const notes = await body.evaluate((el) => { const td = [...el.querySelectorAll("td")].find((c) => c.textContent.startsWith("A cell with more text")); return { w: td.getBoundingClientRect().width, em: parseFloat(getComputedStyle(td).fontSize), kp: td.dataset.kp }; });
      check(notes.kp === "text" && notes.w >= 10 * notes.em - 1, `${tag} R7 running text`, "a cell of running text beside cells that do not wrap keeps at least 10 em", JSON.stringify(notes));
      await t.shot(page, `${tag}-essay`);
      await body.locator("figure:has(img[width='300'])").scrollIntoViewIfNeeded();
      await bodyStill(page);
      await t.shot(page, `${tag}-width-only-picture`);
      await body.locator("table").nth(3).scrollIntoViewIfNeeded();
      await t.shot(page, `${tag}-running-text-table`);
    });

    await step(`${tag} pictures`, async () => {
      await open(page, feedId, PICTURES);
      await t.shot(page, `${tag}-tall-picture`);
    });

    await step(`${tag} video`, async () => {
      const outside = [];
      const seen = (r) => /vimeo/.test(new URL(r.url()).hostname) && outside.push(r.url());
      page.on("request", seen);
      await page.route(/vimeo\.com/, (r) => r.fulfill({ contentType: "text/html", body: "<p>the player</p>" }));
      await open(page, feedId, ALOUD);
      const fig = page.locator(".kp-embed").first();
      await fig.scrollIntoViewIfNeeded();
      await bodyStill(page);
      const measure = () => fig.evaluate((el) => {
        const a = el.querySelector("a").getBoundingClientRect();
        const btn = el.querySelector("button");
        const q = btn?.getBoundingClientRect();
        return { link: document.elementFromPoint(a.left + a.width / 2, a.top + a.height / 2)?.closest("a, button")?.tagName, play: q ? [Math.round(q.width), Math.round(q.height)] : null, word: btn?.textContent, name: btn?.getAttribute("aria-label"), height: Math.round(el.getBoundingClientRect().height) };
      });
      const v = await measure();
      check(v.link === "A", `${tag} R9 link`, "the link under the video is not covered by Play", JSON.stringify(v));
      check(v.play !== null && Math.abs(v.play[1] - (v.play[0] * 9) / 16) <= 1 && v.word === "" && v.name?.startsWith("Play"), `${tag} R9 play`, "Play is a 16:9 frame with its name for screen readers and no word drawn in it", JSON.stringify(v));
      await t.shot(page, `${tag}-video`);
      const before = outside.length;
      await fig.locator("button").click();
      await fig.locator("iframe").waitFor();
      const after = await measure();
      check(before === 0 && Math.abs(after.height - v.height) <= 1 && after.link === "A", `${tag} R9 pressed`, "nothing was asked of the video site before Play, and the player takes the frame's place", JSON.stringify({ before, v, after }));
      page.off("request", seen);
      await page.unroute(/vimeo\.com/);
    });

    await step(`${tag} aloud`, async () => {
      await page.addInitScript(silentVoice);
      await page.goto("/settings/appearance", { waitUntil: "load" });
      const listen = page.getByRole("switch", { name: "Listen to articles" });
      await listen.waitFor();
      if (!(await listen.isChecked())) await listen.press("Space");
      await open(page, feedId, ALOUD);
      const bar = page.getByRole("group", { name: "Listen to this article" });
      await bar.getByRole("button", { name: "Listen" }).click();
      await bar.getByRole("button", { name: "Pause" }).waitFor();
      const now = () => page.evaluate(() => {
        const g = document.querySelector('[aria-label="Listen to this article"]');
        const words = document.querySelector(".kp-speaking");
        let sc = g.parentElement;
        while (sc && !(/auto|scroll/.test(getComputedStyle(sc).overflowY) && sc.scrollHeight > sc.clientHeight)) sc = sc.parentElement;
        const r = (e) => { const q = e.getBoundingClientRect(); return [Math.round(q.top), Math.round(q.bottom)]; };
        const stop = [...g.querySelectorAll("button")].find((x) => (x.getAttribute("aria-label") ?? x.textContent) === "Stop");
        const s = stop.getBoundingClientRect();
        return { bar: r(g), words: r(words), text: words.textContent.slice(0, 13), window: r(sc), top: Math.round(sc.scrollTop), stop: stop.contains(document.elementFromPoint(s.left + s.width / 2, s.top + s.height / 2)) };
      });
      const pieces = async (n) => { for (let k = 0; k < n; k++) await page.evaluate(() => window.kpEndPiece()); };
      const inReach = (m) => m.stop && m.words[0] >= m.bar[1] - 1 && m.words[1] <= m.window[1] + 1;
      await pieces(12);
      await bodyStill(page);
      const on = await now();
      check(on.top > 200 && inReach(on), `${tag} R10 follows`, "far into the article Stop is in reach and the paragraph being read is between the bar and the window's end", JSON.stringify(on));
      await t.shot(page, `${tag}-listen`);
      await page.evaluate(() => { let sc = document.querySelector(".kp-speaking"); while (sc && !(/auto|scroll/.test(getComputedStyle(sc).overflowY) && sc.scrollHeight > sc.clientHeight)) sc = sc.parentElement; sc.scrollTop = 0; });
      await page.waitForFunction(() => document.querySelector(".kp-speaking").getBoundingClientRect().top > window.innerHeight);
      await bodyStill(page);
      await pieces(6);
      await bodyStill(page);
      const away = await now();
      check(away.top === 0 && away.text !== on.text && away.stop, `${tag} R10 left alone`, "a reader who scrolled away stays where they are while it reads on, with Stop in reach", JSON.stringify(away));
      await bar.getByRole("button", { name: "Next paragraph" }).click();
      await bodyStill(page);
      const back = await now();
      check(back.top > 200 && inReach(back), `${tag} R10 back`, "a press of Next paragraph brings the page to the words again", JSON.stringify(back));
      // The keys that go through the bar: Safari's Tab leaves buttons out, Option+Tab does not.
      const tab = page.context().browser().browserType().name() === "webkit" ? "Alt+Tab" : "Tab";
      const tops = [back.top];
      const focused = () => page.evaluate(() => document.activeElement.getAttribute("aria-label"));
      const names = [];
      await bar.getByRole("button", { name: "Pause" }).focus();
      for (const key of [tab, tab, tab, tab, `Shift+${tab}`, `Shift+${tab}`]) {
        await page.keyboard.press(key);
        await bodyStill(page);
        names.push(await focused());
        tops.push((await now()).top);
      }
      check(tops.every((y) => y === back.top) && names.join() === "Previous paragraph,Next paragraph,Stop,Speed,Stop,Next paragraph", `${tag} R10 Tab`, "Tab through the controls leaves the page where it is", JSON.stringify({ tops, names }));
      await pieces(6);
      await bodyStill(page);
      const after = await now();
      check(after.top > back.top && inReach(after), `${tag} R10 follows after Tab`, "the page still follows the voice after it", JSON.stringify(after));
      await bar.getByRole("button", { name: "Stop" }).click();
      await bar.getByRole("button", { name: "Listen" }).waitFor();

      await open(page, feedId, SHAPES);
      // Where the first letter of each text is, before and while it is read.
      const letters = () => page.evaluate(() => {
        const b = document.querySelector("[data-testid=article-body]");
        const w = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
        const g = document.createRange();
        const out = {};
        for (let n = w.nextNode(); n; n = w.nextNode()) {
          const text = n.data.trim();
          if (!text || out[text]) continue;
          g.selectNodeContents(n);
          const q = g.getBoundingClientRect();
          out[text] = { left: q.left, right: q.right, top: q.top - b.getBoundingClientRect().top, lit: !!n.parentElement.closest(".kp-speaking") };
        }
        return out;
      });
      const still = await letters();
      await bar.getByRole("button", { name: "Listen" }).click();
      await bar.getByRole("button", { name: "Pause" }).waitFor();
      const read = [];
      const moved = [];
      for (let n = 0; n < 14; n++) {
        const lit = await letters();
        for (const [text, q] of Object.entries(lit)) {
          if (q.lit) read.push(text);
          const d = [q.left - still[text].left, q.right - still[text].right, q.top - still[text].top - (lit["A paragraph with"].top - still["A paragraph with"].top)].map((x) => Math.round(x * 10) / 10);
          if (d.some((x) => Math.abs(x) > 0.5)) moved.push([text, ...d]);
        }
        if (n === 1 || n === 3) await t.shot(page, `${tag}-listen-shape-${n}`);
        await pieces(1);
      }
      check(new Set(read).size >= 14 && moved.length === 0, `${tag} R10 highlight`, "no text moves when it is highlighted", JSON.stringify({ read: [...new Set(read)], moved }));
      await page.evaluate(() => { let sc = document.querySelector(".kp-speaking"); while (sc && !(/auto|scroll/.test(getComputedStyle(sc).overflowY) && sc.scrollHeight > sc.clientHeight)) sc = sc.parentElement; sc.scrollTop = sc.scrollHeight; });
      await bodyStill(page);
      await page.locator("[data-testid=article-body] a").first().evaluate((a) => a.focus());
      await bodyStill(page);
      const link = await page.evaluate(() => [document.activeElement.getBoundingClientRect().top, document.querySelector('[aria-label="Listen to this article"]').getBoundingClientRect().bottom].map(Math.round));
      check(link[0] >= link[1], `${tag} R10 link`, "a link that takes focus is not under the controls", JSON.stringify(link));
      await bar.getByRole("button", { name: "Stop" }).click();
      await bar.getByRole("button", { name: "Listen" }).waitFor();
      await page.goto("/settings/appearance", { waitUntil: "load" });
      await listen.waitFor();
      if (await listen.isChecked()) await listen.press("Space");
    });

    await step(`${tag} arabic row`, async () => {
      await page.goto(`/l/all?feed=${arabicFeedId}`, { waitUntil: "load" });
      const row = page.locator("[data-testid=list-scroll] [data-item-id]").first();
      await row.waitFor({ timeout: 15000 });
      const d = await row.evaluate((el) => {
        const title = el.querySelector("h3");
        const g = document.createRange();
        const first = (e) => { const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT); const n = w.nextNode(); g.setStart(n, 0); g.setEnd(n, 1); return Math.round(e.getBoundingClientRect().right - g.getBoundingClientRect().right); };
        return { title: first(title), summary: first(el.querySelector("p")), time: getComputedStyle(el.querySelector("time")).direction, cut: title.scrollHeight - title.clientHeight };
      });
      check(d.title < 4 && d.summary < 4 && d.time === "ltr", `${tag} R11 row`, "in a list an Arabic title and summary start at their right edge, and the time stays left to right", JSON.stringify(d));
      await page.goto(`/l/all?feed=${feedId}`, { waitUntil: "load" });
      await row.waitFor({ timeout: 15000 });
      // Three pictures: as it is, with everything from the fourth line on made transparent (what differs is that text, painted
      // where it should be cut), and then with more room under the third line (what differs is that line, cut).
      const cut = page.locator("[data-item-id] h3").filter({ hasText: LONG.slice(0, 30) });
      await cut.scrollIntoViewIfNeeded();
      const box = await cut.boundingBox();
      const clip = { x: box.x, y: box.y - 4, width: box.width, height: box.height + 8 };
      const shown = await page.screenshot({ clip });
      const lines = await cut.evaluate((el) => {
        const n = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode();
        const g = document.createRange();
        const tops = [];
        let at = -1;
        for (let i = 0; i < n.length && at < 0; i++) {
          g.setStart(n, i);
          g.setEnd(n, i + 1);
          const q = g.getBoundingClientRect();
          if (q.width && !tops.some((y) => Math.abs(y - q.top) < 5)) tops.push(q.top);
          if (tops.length === 4) at = i;
        }
        if (at < 0) return tops.length;
        const rest = document.createElement("span");
        rest.style.color = "transparent";
        const tail = n.splitText(at);
        tail.replaceWith(rest);
        rest.append(tail);
        return tops.length;
      });
      const without = await page.screenshot({ clip });
      await cut.evaluate((el) => (el.style.cssText = "padding-bottom: 6px; margin-bottom: -6px"));
      const whole = await page.screenshot({ clip });
      check(lines === 4 && shown.equals(without), `${tag} R11 fourth line`, "nothing of a title's fourth line shows under the third", `${lines} lines, the pictures differ`);
      check(without.equals(whole), `${tag} R11 tails`, "the tails of the letters in a title's last line are whole", "the pictures differ");
    });

    await step(`${tag} arabic`, async () => {
      await open(page, arabicFeedId, ARABIC);
      const d = await page.evaluate(() => {
        const body = document.querySelector("[data-testid=article-body]");
        const title = document.getElementById("article-title");
        const dir = (e) => getComputedStyle(e).direction;
        const unread = document.querySelector("[data-testid=read-state]");
        return { feed: dir(title.previousElementSibling), title: dir(title), byline: dir(title.nextElementSibling), body: dir(body), p: dir(body.querySelector("p")), pAttr: body.querySelector("p").getAttribute("dir"), unread: unread ? dir(unread) : "ltr" };
      });
      check(d.pAttr === null && d.feed === "rtl" && d.title === "rtl" && d.byline === "rtl" && d.body === "rtl" && d.p === "rtl", `${tag} R6 rtl`, "an Arabic feed's article runs right to left: the feed line, title, byline, body and paragraphs", JSON.stringify(d));
      check(d.unread === "ltr", `${tag} R6 unread`, "the word Unread stays left to right", d.unread);
      await t.shot(page, `${tag}-arabic`);
    });

    if (tag === "desktop") {
      await step(`${tag} column`, async () => {
        // Wide enough that the pane is wider than the column, and in a face far wider than the app's own.
        await page.setViewportSize({ width: 2200, height: 900 });
        await open(page, feedId, ESSAY);
        await page.evaluate(() => document.documentElement.style.setProperty("--kp-reading-font", '"JetBrains Mono Variable", ui-monospace, monospace'));
        await page.evaluate(async () => { await document.fonts.load('1em "JetBrains Mono Variable"'); await document.fonts.ready; }); // the face the page was just given has loaded
        await bodyStill(page);
        await t.shot(page, `${tag}-wide-mono-column`);
        const col = await page.evaluate(() => {
          const b = document.querySelector("[data-testid=article-body]");
          const h = document.querySelector("article[aria-labelledby=article-title] > header");
          const pane = document.querySelector("article[aria-labelledby=article-title]").getBoundingClientRect().width;
          const probe = document.createElement("span");
          probe.textContent = "0".repeat(100);
          probe.style.cssText = "position:absolute;visibility:hidden;white-space:nowrap";
          b.appendChild(probe);
          const ch = probe.getBoundingClientRect().width / 100;
          probe.remove();
          const w = b.getBoundingClientRect().width;
          return { body: Math.round(w), header: Math.round(h.getBoundingClientRect().width), pane: Math.round(pane), chars: w / ch, bodyFont: getComputedStyle(b).fontFamily, headerFont: getComputedStyle(h).fontFamily };
        });
        check(col.pane > col.body + 100, `${tag} R5 room`, "the pane is wider than the column", JSON.stringify(col));
        check(col.bodyFont !== col.headerFont, `${tag} R5 fonts`, "the header and the body are set in different fonts", `${col.headerFont} / ${col.bodyFont}`);
        check(Math.abs(col.body - col.header) <= 1, `${tag} R5 aligned`, "the header and the body are one width", JSON.stringify(col));
        check(Math.abs(col.chars - 66) <= 3, `${tag} R5 chars`, "the column holds about 66 characters (63 to 69) of the reading font at the Standard density", JSON.stringify(col));
        await page.evaluate(() => document.documentElement.style.removeProperty("--kp-reading-font"));
        await page.setViewportSize({ width: vp.width, height: vp.height });
      });
    }
    await dropArabic();
  });
} finally {
  server.close();
}

await t.finish("Reading typography");
