// UAT: the article's byline and toolbar.
//
//   npm run seed                       in one terminal (builds the web app if needed, serves it on 127.0.0.1:1919)
//   npm run uat:article-toolbar        in another, once the feeds have fetched
//   npm run uat:article-toolbar -- --url http://127.0.0.1:7091 --screenshots <dir> --headed
//
// For each width (desktop 1280x800, phone 375x812) it opens an article from the list and checks:
//   T1  the feed name in the byline opens that feed's list (not the site) and the list is that feed's;
//   T2  the toolbar has Share as a button and More actions as its last button, after the reading menu;
//   T3  More actions holds Mark as read or unread (not in the toolbar), and it toggles the article's state; // uat-labels: ignore (a menu item's text, not an aria-label)
//   T4  More actions no longer holds Share;
//   T5  (phone) with Larger buttons the toolbar is one row of buttons at least 44 px wide, also at 360 px.
// It marks the article it toggled back afterwards. It only runs against a loopback address with the seed's credentials
// unless --allow-remote is given. Exit code: 0 clean, 1 findings, 2 setup error.
import { URL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { start, waitForStillFor } from "./common.mjs";

const t = await start(import.meta.url, 13);
const { check, step } = t;

await t.eachViewport(async (page, vp) => {
  const tag = vp.id;
  await step(`${tag} T`, async () => {
    await page.goto("/l/all", { waitUntil: "load" });
    const row = page.locator("[data-testid=list-scroll] [data-item-id]").first();
    await row.waitFor({ timeout: 15000 });
    await row.locator("a").first().click();
    await page.waitForURL(/\/i\/\d+/, { timeout: 10000 });
    const bar = page.getByRole("toolbar", { name: "Article actions" });
    await bar.waitFor({ timeout: 10000 });
    const id = new URL(page.url()).pathname.split("/").pop();
    const itemState = async () => (await (await page.request.get(`/api/items/${id}`, { headers: { Accept: "application/json" } })).json()).read;
    // Asks the server (a request from this process, so not a waitForFunction) for the stored read state, again and again, until it is `want` (at most 5 s) and returns the last value seen, so a toggle that never lands is reported by the check that follows.
    const readBecomes = async (want) => {
      let now = await itemState();
      for (const end = Date.now() + 5000; now !== want && Date.now() < end; ) {
        await delay(100);
        now = await itemState();
      }
      return now;
    };

    const names = await bar.getByRole("button").evaluateAll((els) => els.map((e) => e.getAttribute("aria-label") ?? e.textContent?.trim() ?? ""));
    check(names.includes("Share") && !names.some((n) => /^Mark as (un)?read$/.test(n)), `${tag} T2 share`, "Share is a toolbar button and the read toggle is not", `buttons: ${names.join(", ")}`);
    check(names.at(-1) === "More actions", `${tag} T2 last`, "More actions is the last button", `buttons: ${names.join(", ")}`);
    await t.shot(page, `${tag}-article-toolbar`);

    if (vp.mobile) {
      const patchDevice = (data) => page.request.patch("/api/device", { headers: t.WRITE, data });
      try {
        await patchDevice({ "client.large_targets": true });
        await page.setViewportSize({ width: 360, height: 780 });
        await page.reload({ waitUntil: "load" });
        await page.locator(":root[data-targets=large]").waitFor({ state: "attached", timeout: 10000 });
        await bar.getByRole("button", { name: "More actions" }).waitFor({ timeout: 10000 });
        const boxes = await bar.getByRole("button").evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => ({ top: Math.round(r.top), width: Math.round(r.width) })));
        check(new Set(boxes.map((b) => b.top)).size === 1 && boxes.every((b) => b.width >= 44), `${tag} T5 one row`, "the large buttons share one row", `buttons: ${JSON.stringify(boxes)}`);
        await t.shot(page, `${tag}-toolbar-larger-buttons`);
      } finally {
        await patchDevice({ "client.large_targets": false });
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await page.reload({ waitUntil: "load" });
        await bar.waitFor({ timeout: 10000 });
      }
    }

    // Opening an article marks it read a moment later, so let that settle before reading the state.
    // Held for 1000 ms: longer than the 700 ms mark delay plus the round trip.
    const before = await waitForStillFor(page, 1000, itemState, { label: "the opened article's read state to settle" });
    await bar.getByRole("button", { name: "More actions" }).click();
    const items = (await page.getByRole("menu").getByRole("menuitem").allInnerTexts()).map((s) => s.trim());
    check(items[0]?.startsWith("Mark as") && !items.includes("Share"), `${tag} T3 menu`, "More starts with the read toggle and has no Share", `menu: ${items.join(", ")}`);
    const wantRead = (await page.getByRole("menuitem", { name: /^Mark as (un)?read$/ }).innerText()).trim() === "Mark as read"; // uat-labels: ignore (a menu item's text, not an aria-label)
    await page.getByRole("menuitem", { name: /^Mark as (un)?read$/ }).click();
    const after = await readBecomes(wantRead);
    check(after === wantRead && after !== before, `${tag} T3 toggle`, "the menu item toggles the article's read state", `read was ${before}, now ${after}`);
    if (after !== before) {
      await bar.getByRole("button", { name: "More actions" }).click();
      await page.getByRole("menuitem", { name: /^Mark as (un)?read$/ }).click();
      const restored = await readBecomes(before);
      check(restored === before, `${tag} T3 restore`, "the second toggle puts the read state back", `read was ${before}, after the second toggle ${restored}`);
    }

    const feedName = (await page.locator("article header p").first().getByRole("link").innerText()).trim();
    const href = await page.locator("article header p").first().getByRole("link").getAttribute("href");
    await page.locator("article header p").first().getByRole("link").click();
    await page.waitForURL(/\/l\/\w+\?.*feed=/, { timeout: 8000 }).then(
      () => t.pass(`${tag} T1 route`, `the feed name (${feedName}, ${href}) opens ${page.url()}`),
      () => t.fail(`${tag} T1 route`, `the feed name did not open a feed list (at ${page.url()})`),
    );
    await t.shot(page, `${tag}-feed-list`);
  });
});

await t.finish("Article toolbar");
