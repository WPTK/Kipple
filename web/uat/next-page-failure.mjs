// UAT: the next page of a list that cannot be loaded, or comes late.
//
//   npm run seed                       in one terminal (builds the web app if needed, serves it on 127.0.0.1:1919)
//   node uat/next-page-failure.mjs     in another, once the feeds have fetched
//   node uat/next-page-failure.mjs --url http://127.0.0.1:7091 --screenshots <dir> --headed
//
// For each width (desktop 1280x800, phone 375x812) it opens the last article of the first page of the library, makes every
// later page of the list fail (as a dropped connection does) and checks:
//   N1  Next says the articles could not be loaded, not "End of list", and stays on the article;
//   N2  once the pages load again, Next goes on to the first article of the next page.
// Then it holds the next page back, opens an unread article from the list, stars it, lets the page come and goes back:
//   N3  the article is read and starred in the list, as the server has it.
// It only runs against a loopback address with the seed's credentials unless --allow-remote is given.
// Exit code: 0 clean, 1 findings, 2 setup error.
import { URL } from "node:url";
import { forgetPlaces, poll, start, waitForFrames } from "./common.mjs";

const t = await start(import.meta.url, 14, { serviceWorkers: "block" }); // the service worker would answer what page.route fails
const { check, step } = t;

await t.eachViewport(async (page, vp) => {
  const tag = vp.id;
  await step(`${tag} N`, async () => {
    // The list asks for 50 articles at a time; the seed holds more than that.
    const first = await (await page.request.get("/api/items?view=all&limit=50", { headers: { Accept: "application/json" } })).json();
    if (!first.next_cursor) return t.fail(`${tag} N setup`, "the library holds no second page of articles");
    const last = first.items.at(-1).id;
    const laterPages = (u) => u.pathname === "/api/items" && u.searchParams.has("cursor");
    await page.route(laterPages, (route) => route.abort("connectionfailed"));

    await page.goto(`/i/${last}?from=all`, { waitUntil: "load" });
    const bar = page.getByRole("toolbar", { name: "Article actions" });
    await bar.waitFor({ timeout: 15000 });
    await page.getByTestId("article-body").waitFor({ timeout: 15000 });
    await bar.getByRole("button", { name: "Next article" }).click();
    const said = await page
      .getByText(/Couldn.t load more articles/)
      .first()
      .waitFor({ timeout: 10000 })
      .then(() => true, () => false);
    const ended = await page.getByText("End of list").count();
    const where = new URL(page.url()).pathname;
    check(said && ended === 0 && where === `/i/${last}`, `${tag} N1 failure`, 'Next says the articles could not be loaded, not "End of list", and stays on the article', `${said ? "said so" : "no such message"}, ${ended} "End of list", at ${where}`);
    await t.shot(page, `${tag}-next-page-failure`);

    await page.unroute(laterPages);
    await bar.getByRole("button", { name: "Next article" }).click();
    const moved = await page.waitForURL((u) => /^\/i\/\d+$/.test(u.pathname) && u.pathname !== `/i/${last}`, { timeout: 15000 }).then(() => true, () => false);
    check(moved, `${tag} N2 retry`, "once the pages load again, Next goes on to the next article", `still at ${new URL(page.url()).pathname}`);
  });

  await step(`${tag} N3`, async () => {
    const cards = async (q) => (await (await page.request.get(`/api/items?${q}`, { headers: { Accept: "application/json" } })).json()).items;
    const { id } = (await cards("view=all&limit=50")).at(-1);
    const put = async (read, starred) => {
      await page.request.post("/api/items/mark-read", { headers: t.WRITE, data: { ids: [id], read } });
      await page.request.put(`/api/items/${id}/star`, { headers: t.WRITE, data: { starred } });
    };
    const laterPages = (u) => u.pathname === "/api/items" && u.searchParams.has("cursor");
    let release = () => {};
    const held = new Promise((r) => (release = r));
    await forgetPlaces(page);
    await put(false, false);
    try {
      await page.route(laterPages, async (route) => {
        await held;
        await route.continue();
      });
      await page.goto("/l/all", { waitUntil: "load" });
      const list = page.getByTestId("list-scroll");
      await list.locator("[data-item-id]").first().waitFor({ timeout: 15000 });
      const asked = page.waitForRequest((r) => laterPages(new URL(r.url())), { timeout: 15000 });
      const row = list.locator(`[data-item-id="${id}"]`).first();
      for (let i = 0; i < 60 && !(await row.count()); i++) {
        await list.evaluate((e) => (e.scrollTop += e.clientHeight));
        await waitForFrames(page);
      }
      await row.scrollIntoViewIfNeeded();
      await asked;
      await row.locator("a").first().dispatchEvent("click");
      const bar = page.getByRole("toolbar", { name: "Article actions" });
      await page.getByTestId("article-body").waitFor({ timeout: 15000 });
      await bar.getByRole("button", { name: "Star", exact: true }).click();
      const saved = async () => (await cards(`ids=${id}`))[0];
      for (let i = 0; i < 50 && !((await saved()).read && (await saved()).starred); i++) await poll(100);
      const came = page.waitForResponse((r) => laterPages(new URL(r.url())), { timeout: 15000 });
      release();
      await came;
      await waitForFrames(page);
      if (vp.mobile) await page.goBack();
      else await page.keyboard.press("Escape");
      await row.waitFor({ timeout: 15000 });
      await waitForFrames(page);
      const shown = await row.evaluate((e) => ({ unread: !!e.querySelector('[data-unread="true"]'), starred: !!e.querySelector('button[aria-pressed="true"]') }));
      const now = await saved();
      check(now.read && now.starred && !shown.unread && shown.starred, `${tag} N3 late page`, "an article opened and starred while the next page was loading is read and starred in the list", `server: ${JSON.stringify({ read: now.read, starred: now.starred })}, list: ${JSON.stringify(shown)}`);
      await t.shot(page, `${tag}-next-page-late`);
    } finally {
      release();
      await page.unroute(laterPages);
      await put(false, false);
    }
  });
});

await t.finish("Next page failure");
