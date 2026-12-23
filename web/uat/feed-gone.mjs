// UAT: a feed deleted elsewhere (a sync app, another tab) while the reader is in a list that holds its articles.
//
//   npm run seed                       in one terminal (builds the web app if needed, serves it on 127.0.0.1:1919)
//   node uat/feed-gone.mjs             in another
//   node uat/feed-gone.mjs --url http://127.0.0.1:7091 --screenshots <dir> --headed
//
// The flow serves two feeds on a loopback port in a folder, and deletes one of them through the API while an
// article of the other is open. For each width (desktop 1280x800, phone 375x812), in the Magazine layout and in the Digest:
//   F1  the list is not read again by the next article, the one before, a dropped connection or, in the Digest, the
//       sections further down, and Previous goes back to the first article;
//   F2  the list opened again after another one has the articles of the deleted feed no more;
// with a search for the feeds' articles, at each width:
//   F4  the results are not read again by a dropped connection, by an article opened from them or on the way back, and
//       every row is still there; searched again after another list, they are without the deleted feed;
// and on the desktop, with the deleted feed's own list beside an open article:
//   F3  the list says the feed is not found, and the article keeps the tab's title, the focus and the page's only h1;
//       focus that was on a row of the list goes to what the list says.
// Chromium and WebKit: Firefox does not hand over the body of an answer this flow reads. It only runs against a loopback
// address with the seed's credentials unless --allow-remote is given. Exit code: 0
// clean, 1 findings, 2 setup error.
import { createServer } from "node:http";
import { start, waitForFrames } from "./common.mjs";

const t = await start(import.meta.url, 16);
const { check, step } = t;

// Hours ago, newest first.
const HOURS = { goes: [4, 6], stays: [1, 2, 3, 5] };
// For the Digest alone, each in a folder of its own: with these it has more sections than it reads at first.
const MORE = Array.from({ length: 7 }, (_, i) => `x${i + 1}`);
for (const f of MORE) HOURS[f] = [20, 21, 22];
let run = 0;
const server = createServer((req, res) => {
  const [, feed, n] = /^\/(stays|goes|x\d)-(\d+)\.xml$/.exec(req.url ?? "") ?? [];
  if (!feed) return void res.writeHead(404).end();
  const base = `http://${req.headers.host}`;
  const items = HOURS[feed].map(
    (h, i) => `<item><title>UAT ${feed} story ${i + 1}</title><link>${base}/page/${feed}/${n}/${i}</link><guid isPermaLink="false">uat-gone-${feed}-${n}-${i}</guid><pubDate>${new Date(Date.now() - h * 3600_000).toUTCString()}</pubDate><description>Story ${i + 1} of ${feed}.</description></item>`,
  );
  res.writeHead(200, { "Content-Type": "application/rss+xml; charset=utf-8" }).end(`<?xml version="1.0"?><rss version="2.0"><channel><title>UAT feed ${feed}</title><link>${base}/</link><description>t</description>${items.join("")}</channel></rss>`);
});
await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

try {
  await t.eachViewport(async (page, vp) => {
    const device = (b) => page.request.patch("/api/device", { headers: t.WRITE, data: b });
    /** A new folder with a subfolder for each group of feeds, fetched. */
    const library = async (groups) => {
      const n = ++run;
      const folder = async (name, parent_id) => {
        const made = await page.request.post("/api/folders", { headers: t.WRITE, data: { name, parent_id } });
        if (!made.ok()) throw new Error(`the folder ${name} was not made: ${made.status()} ${await made.text()}`);
        return (await t.boot(page)).folders.find((f) => f.name === name).id;
      };
      const ids = { folder: await folder(`UAT Gone ${n}`, null) };
      for (const [i, feeds] of groups.entries()) {
        const group = await folder(`UAT Gone ${n} part ${i + 1}`, ids.folder);
        for (const feed of feeds) {
          const added = await t.addLocalFeed(page, `${base}/${feed}-${n}.xml`, `UAT feed ${feed} ${n}`, (items) => items.length === HOURS[feed].length);
          if (added.error) throw new Error(added.error);
          await page.request.patch(`/api/feeds/${added.feedId}`, { headers: t.WRITE, data: { folder_id: group } });
          ids[feed] = added.feedId;
        }
        ids.group ??= group;
      }
      return ids;
    };
    /** Deletes the feed as another client does, and waits until the page has heard of it and asked for the feeds. */
    const deleteElsewhere = async (id) => {
      const heard = page.waitForResponse(async (r) => new URL(r.url()).pathname === "/api/bootstrap" && !(await r.json()).feeds.some((f) => f.id === id), { timeout: 15000 });
      heard.catch(() => {}); // reported by the await below
      const gone = await page.request.delete(`/api/feeds/${id}`, { headers: t.WRITE });
      if (!gone.ok()) throw new Error(`the feed was not deleted: ${gone.status()}`);
      await heard;
      await waitForFrames(page);
    };
    const reconnect = async () => {
      await page.context().setOffline(true);
      await page.waitForFunction(() => !navigator.onLine);
      await page.context().setOffline(false);
      await waitForFrames(page); // what the network's return asks for, it asks for at once
    };
    const article = (title) => page.getByRole("heading", { level: 1, name: title, exact: true }).waitFor({ timeout: 10000 });
    const press = (name) => page.getByRole("button", { name, exact: true }).first().click({ timeout: 5000 });
    const row = (title) => page.locator("article[data-item-id]").filter({ hasText: title });
    /** Another list by the app's own router: a load of the page would forget every list. */
    const goTo = (path) =>
      page.evaluate((p) => {
        history.pushState({ idx: 1 }, "", p);
        dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
      }, path);

    for (const layout of ["magazine", "digest"]) {
      const tag = `${vp.id} ${layout}`;
      await step(tag, async () => {
        const digest = layout === "digest";
        const lib = await library([["goes", "stays"], ...(digest ? MORE.map((f) => [f]) : [])]);
        const set = await device({ "client.layout": layout, "client.digest_sections": "folder", "client.digest_rows": 5 });
        if (!set.ok()) throw new Error(`the layout was not set: ${set.status()}`);
        const list = `/l/unread?folder=${lib.folder}`;
        await page.goto(list, { waitUntil: "load" });
        await row("UAT goes story 1").waitFor({ timeout: 15000 });
        await row("UAT stays story 1").getByRole("link").first().click();
        await article("UAT stays story 1");
        await press("Next article");
        await article("UAT stays story 2");

        const asked = [];
        const onRequest = (r) => new URL(r.url()).pathname === "/api/items" && asked.push(new URL(r.url()).search);
        page.on("request", onRequest);
        const untouched = (what) => {
          const again = asked.filter((q) => !digest || new URLSearchParams(q).get("folder") === lib.group);
          check(again.length === 0, `${tag} F1 ${what}`, "the list is not read again while the reader is in it", `asked for ${again.join(" and ")}`);
        };
        await deleteElsewhere(lib.goes);
        await reconnect();
        if (digest) {
          await goTo(list);
          await page.locator("section[data-section]").last().scrollIntoViewIfNeeded();
          await row(`UAT ${MORE.at(-1)} story 1`).waitFor({ timeout: 15000 });
          await t.shot(page, `${vp.id}-digest-further-down`);
          untouched("sections");
          await row("UAT stays story 2").getByRole("link").first().click({ timeout: 5000 });
          await article("UAT stays story 2");
        }
        await press("Next article");
        await article("UAT stays story 3");
        const back = await (async () => {
          for (const n of [2, 1]) {
            await press("Previous article");
            await article(`UAT stays story ${n}`);
          }
        })().then(() => "", (e) => String(e.message).split("\n")[0]);
        await t.shot(page, `${vp.id}-${layout}-open`);
        page.off("request", onRequest);
        check(back === "", `${tag} F1 previous`, "Previous goes back to the first article", back);
        untouched("list");

        await goTo("/l/starred");
        await page.waitForFunction(() => document.title.startsWith("Starred"), null, { timeout: 10000 });
        await goTo(list);
        await row("UAT stays story 4").waitFor({ timeout: 15000 });
        const gone = await row("UAT goes").first().waitFor({ state: "detached", timeout: 10000 }).then(() => true, () => false);
        await t.shot(page, `${vp.id}-${layout}-next-time`);
        check(gone, `${tag} F2`, "the deleted feed's articles are gone when the list is next opened", "they are still in it");
      });
    }

    await step(`${vp.id} F4`, async () => {
      const lib = await library([["goes", "stays"]]);
      const results = `/search?q=story&view=unread&folder=${lib.folder}`;
      const all = HOURS.goes.length + HOURS.stays.length;
      const rows = (n) => page.waitForFunction((want) => document.querySelectorAll("article[data-item-id]").length === want, n, { timeout: 15000 }).then(() => "", () => page.locator("article[data-item-id]").count().then((have) => `${have} rows, not ${n}`));
      await page.goto(results, { waitUntil: "load" });
      const missing = await rows(all);
      if (missing) throw new Error(`the search found ${missing}`);
      const asked = [];
      const onRequest = (r) => new URL(r.url()).pathname === "/api/items" && asked.push(new URL(r.url()).search);
      page.on("request", onRequest);
      await deleteElsewhere(lib.goes);
      await reconnect();
      await row("UAT stays story 1").getByRole("link").first().click();
      await article("UAT stays story 1");
      await waitForFrames(page);
      await page.goBack();
      await page.getByRole("heading", { level: 1, name: "Search", exact: true }).waitFor({ timeout: 10000 });
      await waitForFrames(page);
      const lost = await rows(all);
      await t.shot(page, `${vp.id}-search-back`);
      page.off("request", onRequest);
      check(asked.length === 0, `${vp.id} F4 search`, "the results are not read again while the reader is in them", `asked for ${asked.join(" and ")}`);
      check(lost === "", `${vp.id} F4 rows`, "every result is still there on the way back from an article", lost);
      await goTo("/l/starred");
      await page.waitForFunction(() => document.title.startsWith("Starred"), null, { timeout: 10000 });
      await goTo(results);
      const kept = await rows(HOURS.stays.length - 1); // without the one that was read
      check(kept === "", `${vp.id} F4 next time`, "the deleted feed's articles are gone when the search is next opened", kept);
    });

    if (vp.width >= 900)
      await step(`${vp.id} F3`, async () => {
        const lib = await library([["goes"]]);
        await page.goto(`/l/unread?feed=${lib.goes}`, { waitUntil: "load" });
        await row("UAT goes story 1").getByRole("link").first().click();
        await article("UAT goes story 1");
        await page.getByRole("button", { name: "Next article", exact: true }).first().focus();
        const names = () => page.evaluate(() => ({ title: document.title, focus: document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent, h1: [...document.querySelectorAll("h1")].map((h) => h.textContent) }));
        const before = await names();
        await deleteElsewhere(lib.goes);
        await page.getByRole("heading", { name: "Feed not found" }).waitFor({ timeout: 10000 });
        await waitForFrames(page);
        const after = await names();
        await t.shot(page, `${vp.id}-feed-not-found`);
        check(JSON.stringify(after) === JSON.stringify(before), `${vp.id} F3`, "the open article keeps the title, the focus and the only h1", `${JSON.stringify(before)} became ${JSON.stringify(after)}`);

        const own = await library([["goes"]]);
        await page.goto(`/l/unread?feed=${own.goes}`, { waitUntil: "load" });
        const link = row("UAT goes story 1").getByRole("link").first();
        await link.click();
        await article("UAT goes story 1");
        await link.focus();
        await deleteElsewhere(own.goes);
        await page.getByRole("heading", { name: "Feed not found" }).waitFor({ timeout: 10000 });
        await waitForFrames(page);
        const on = await page.evaluate(() => document.activeElement?.closest('[role="status"]')?.textContent ?? document.activeElement?.tagName);
        check(on.startsWith("Feed not found"), `${vp.id} F3 list focus`, "focus on a row of the list goes to what the list says", `it is on ${on}`);
      });
    await device({ "client.layout": null, "client.digest_sections": null, "client.digest_rows": null });
  });
} finally {
  server.close();
}

await t.finish("a feed deleted elsewhere");
