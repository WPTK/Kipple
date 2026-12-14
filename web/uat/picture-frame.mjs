// UAT: a list row measures the same box as the picture frame it draws (#1008). A row decides whether its picture fits
// from an invisible copy of the frame (the FrameProbe, [data-frame-probe]); jsdom cannot show that the copy and the
// drawn frame are the same box, so this flow does.
//
//   npm run seed                              in one terminal (builds the web app if needed, serves it on 127.0.0.1:1919)
//   node uat/picture-frame.mjs                in another
//   node uat/picture-frame.mjs --url http://127.0.0.1:7091 --screenshots <dir> --browser webkit --headed
//
// The flow serves its own feed on a loopback port: sixteen articles, each with its own lead picture (a 1200 x 800 PNG,
// big enough to be kept in every frame). For each width (desktop 1280x800, phone 375x812; on the desktop also 700x800,
// where the list is narrower than Editorial's 34rem switch) and each layout that shapes its picture, it reads every
// mounted row's innermost [data-frame-probe] box and the drawn frame (the picture, or in the Gazette the frame around
// it) with getBoundingClientRect, and checks:
//   P1  Cards (the grid on the desktop, the 2:1 frame where a card swipes), Editorial (below and above its 34rem
//       switch) and the Gazette (its photos and leads, at the page's column counts and on the phone): the two boxes have
//       the same width and height to within 1 px;
//   P2  the flow saw the cases it names (each layout and shape above), so a check that found no row cannot pass.
// It only runs against a loopback address with the seed's credentials unless --allow-remote is given.
// Exit code: 0 clean, 1 findings, 2 setup error.
import { createServer } from "node:http";
import { URL } from "node:url";
import { deflateSync } from "node:zlib";
import { start, waitForPageStill } from "./common.mjs";

const t = await start(import.meta.url, 19);
const { check, step } = t;

const FEED_TITLE = "UAT feed picture frame";
const COUNT = 16;

/** A solid PNG, `w` x `h` (no dependency: the chunks and their checksums by hand). */
function png(w, h) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  const row = Buffer.alloc(1 + w * 3, 0x60);
  row[0] = 0;
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const PICTURE = png(1200, 800);

let base = "";
const server = createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  if (path.startsWith("/img/")) return void res.writeHead(200, { "Content-Type": "image/png" }).end(PICTURE);
  if (path !== "/feed.xml") return void res.writeHead(404).end();
  const item = (n) => {
    const body = `&lt;p&gt;Story ${n}. ${"A paragraph of text for a story with a picture. ".repeat(4)}&lt;/p&gt;&lt;img src="${base}/img/${n}.png" width="1200" height="800"/&gt;`;
    return `<item><title>UAT picture frame story ${n}</title><link>${base}/page/${n}</link><guid isPermaLink="false">uat-picture-frame-${n}</guid><pubDate>${new Date(Date.now() - n * 60_000).toUTCString()}</pubDate><description>${body}</description></item>`;
  };
  res
    .writeHead(200, { "Content-Type": "application/rss+xml; charset=utf-8" })
    .end(`<?xml version="1.0"?><rss version="2.0"><channel><title>UAT picture frame</title><link>${base}/</link><description>t</description>${Array.from({ length: COUNT }, (_, i) => item(i + 1)).join("")}</channel></rss>`);
});
await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
base = `http://127.0.0.1:${server.address().port}`;

/** Every mounted row's probe box and drawn frame, as the page lays them out now. */
const measure = (page) =>
  page.getByTestId("list-scroll").evaluate((scroller) => {
    const rect = (el) => {
      const r = el.getBoundingClientRect();
      return { w: r.width, h: r.height };
    };
    const rows = [];
    for (const row of scroller.querySelectorAll("[data-item-id]")) {
      const probe = row.querySelector("[data-frame-probe]");
      const img = row.querySelector("img");
      if (!probe || !img) continue;
      let inner = probe;
      while (inner.firstElementChild) inner = inner.firstElementChild;
      // The Gazette draws its picture inside a frame that carries the shape; Cards and Editorial give it to the picture.
      const drawn = /aspect-/.test(img.parentElement?.className ?? "") ? img.parentElement : img;
      rows.push({ cls: drawn.className, imgcls: img.className, img: rect(img), nat: [img.naturalWidth, img.naturalHeight], id: row.getAttribute("data-item-id"), slot: row.getAttribute("data-slot"), aspect: /aspect-[^\s]+/.exec(drawn.className)?.[0] ?? "", probe: rect(inner), drawn: rect(drawn), left: Math.round(row.getBoundingClientRect().left) });
    }
    return { container: scroller.clientWidth, rows };
  });

try {
  await t.eachViewport(async (page, vp) => {
    const tag = vp.id;
    const patch = (b) =>
      page.evaluate((x) => fetch("/api/device", { method: "PATCH", headers: { "Content-Type": "application/json", "X-Kipple-Client": "web" }, body: JSON.stringify(x) }).then((r) => r.status), b);
    const seen = new Set();
    const errors = [];
    // This flow is the deliberate exception to common.mjs isResizeObserverNotice: it fails on the ResizeObserver loop notice on purpose.
    // Not through onPageError: that helper drops the ResizeObserver "undelivered notifications" notice, which is the one
    // error this flow exists to catch (a frame that renders synchronously inside a ResizeObserver callback raises it).
    page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
    const sizes = vp.mobile ? [[vp.width, vp.height]] : [[vp.width, vp.height], [700, 800]];

    await step(`${tag} P`, async () => {
      for (const f of (await t.boot(page)).feeds.filter((x) => x.title === FEED_TITLE)) await page.request.delete(`/api/feeds/${f.id}`, { headers: t.WRITE });
      const added = await t.addLocalFeed(page, `${base}/feed.xml`, FEED_TITLE, (items) => items.length >= COUNT && items.every((i) => i.image));
      if (added.error) return t.fail(`${tag} P setup`, added.error);
      try {
        // The Gazette leads with a picture in a list of one feed, and prints a row of photos on an unpinned front page of
        // everything (this feed's stories are the newest there): both are walked.
        const walks = [["cards", `/l/all?feed=${added.feedId}`], ["magazine", `/l/all?feed=${added.feedId}`], ["gazette", `/l/all?feed=${added.feedId}`], ["gazette", "/l/all"]];
        for (const [layout, path] of walks) {
          const set = await patch({ "client.layout": layout, "client.list_images": true });
          if (set !== 200) return t.fail(`${tag} P setup`, `${layout} was not set as the layout (${set})`);
          for (const [w, h] of sizes) {
            const where = `${tag} P1 ${layout} ${path === "/l/all" ? "all" : "feed"} ${w}x${h}`;
            await page.setViewportSize({ width: w, height: h });
            await page.goto(path, { waitUntil: "load" });
            const rows = page.locator("[data-item-id]");
            await rows.first().waitFor({ timeout: 20000 });
            // The pictures are drawn once the list has asked for them: wait for rows that have a probe and a picture.
            const ready = await page.waitForFunction(() => [...document.querySelectorAll("[data-list-scroller] [data-item-id]")].some((r) => r.querySelector("[data-frame-probe]") && r.querySelector("img")), null, { timeout: 20000 }).then(() => true, () => false);
            if (!ready) { t.fail(where, "no row drew a picture with a probe"); continue; }
            await waitForPageStill(page);
            const m = await measure(page);
            const bad = m.rows.filter((r) => Math.abs(r.probe.w - r.drawn.w) > 1 || Math.abs(r.probe.h - r.drawn.h) > 1);
            check(m.rows.length > 0 && bad.length === 0, where, `${m.rows.length} row(s): the probe box is the drawn frame's box (container ${m.container}px)`, `${bad.length} of ${m.rows.length} row(s) differ: ${bad.slice(0, 3).map((r) => `${r.id} probe ${r.probe.w}x${r.probe.h} drawn ${r.drawn.w}x${r.drawn.h} (${r.aspect || r.slot}) frame class "${r.cls}" img ${r.img.w}x${r.img.h} natural ${r.nat} img class "${r.imgcls}"`).join("; ")}`);
            for (const r of m.rows) seen.add(`${layout}|${r.slot ?? ""}|${r.aspect}|${m.container >= 544 ? "wide" : "narrow"}`);
            await t.shot(page, `${tag}-picture-frame-${layout}-${path === "/l/all" ? "all" : "feed"}-${w}`);
          }
        }
        const cases = [...seen];
        const has = (re) => cases.some((c) => re.test(c));
        const want = vp.mobile
          ? [["Cards, a swiping card's 2:1 frame", /^cards\|\|aspect-\[2\/1\]/], ["Editorial below 34rem", /^magazine\|\|.*\|narrow/], ["Gazette photo", /^gazette\|photo/], ["Gazette lead", /^gazette\|(co-)?lead/]]
          : [["Cards, the grid's 16:9 frame", /^cards\|\|aspect-video/], ["Editorial below 34rem", /^magazine\|\|.*\|narrow/], ["Editorial above 34rem", /^magazine\|\|.*\|wide/], ["Gazette photo", /^gazette\|photo/], ["Gazette lead", /^gazette\|(co-)?lead/]];
        for (const [name, re] of want) check(has(re), `${tag} P2 ${name}`, "the flow measured it", `no row of this kind was measured (saw ${cases.join(", ") || "nothing"})`);
        check(errors.length === 0, `${tag} P3 page errors`, "none", errors.slice(0, 3).join("; "));
      } finally {
        await patch({ "client.layout": null, "client.list_images": null });
        await page.setViewportSize({ width: vp.width, height: vp.height });
      }
    });
  });
} finally {
  server.close();
}

await t.finish("picture frame");
