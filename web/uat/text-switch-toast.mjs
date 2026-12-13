// UAT: the message after switching an article's text stays clear of the line that switches back (#995).
//
//   npm run seed                          in one terminal (builds the web app if needed, serves it on 127.0.0.1:1919)
//   node uat/text-switch-toast.mjs        in another, once the feeds have fetched
//   node uat/text-switch-toast.mjs --url http://127.0.0.1:7091 --screenshots <dir> --headed
//
// On the phone width of the run, at 375x812, 320x568, 812x375 and 667x375, it opens an article and switches its text to
// the web page, with the server's answer written in by hand (the seed's articles have no page to fetch) so that the
// feed's choice changes too, which is what puts up the message with its two ways back. It checks:
//   T1  the message is up, and the line under the byline that switches back ("Show feed text") is not covered by it: the
//       two boxes do not meet;
//   T2  the line's button is the element at its own centre, so a tap reaches it while the message is up;
//   T3  on a short screen (812x375, 667x375) the message is one row.
// It only runs against a loopback address with the seed's credentials unless --allow-remote is given.
// Exit code: 0 clean, 1 findings, 2 setup error.
import { start } from "./common.mjs";

const t = await start(import.meta.url, 12);
const { check, step } = t;

await t.eachViewport(async (page, vp) => {
  const tag = vp.id;
  page.setDefaultTimeout(8000);
  if (!vp.mobile) return;
  const { feeds } = await t.boot(page);
  const list = await (await page.request.get(`/api/items?view=all&limit=20`, { headers: { Accept: "application/json" } })).json();
  const card = list.items.find((i) => i.url && feeds.some((f) => f.id === i.feed_id));
  if (!card) return t.fail(`${tag} setup`, "no seeded article with a web address");

  // The server's answer to "show the web page" when it also changes the feed's choice.
  await page.route(/\/api\/items\/[^/]+\/fulltext(\?.*)?$/, (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const fulltext = { mode: 1, effective: 1, available: true, error: null, showing: "web", feed_mode: "web", source: "article" };
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ status: "ok", mode: 1, effective: 1, error: null, showing: "web", feed_mode: "web", source: "article", content_html: "<p>The web page's text.</p>", word_count: 4, reading_minutes: 1, fulltext, replaced: { mode: null, feed_mode: "feed" } }),
    });
  });

  for (const [w, h] of [[375, 812], [320, 568], [812, 375], [667, 375], [568, 320]]) {
    await step(`${tag} T ${w}x${h}`, async () => {
      const where = `${tag} ${w}x${h}`;
      await page.setViewportSize({ width: w, height: h });
      await page.goto(`/i/${card.id}`, { waitUntil: "load" });
      const line = page.getByTestId("full-text-line");
      await line.waitFor({ timeout: 15000 });
      await line.getByRole("button", { name: "Show web page" }).click();
      const toast = page.getByTestId("toast-region").getByRole("button", { name: "Just this article" });
      await toast.waitFor({ timeout: 10000 });
      const sw = line.getByRole("button", { name: "Show feed text" });
      await sw.waitFor();
      const m = await page.evaluate(() => {
        const box = (el) => {
          const r = el.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
        };
        const card = [...document.querySelectorAll('[data-testid="toast-region"] button')].find((b) => b.textContent.trim() === "Just this article").parentElement;
        const line = document.querySelector('[data-testid="full-text-line"]');
        const btn = [...line.querySelectorAll("button")].find((b) => b.textContent.trim() === "Show feed text");
        const r = btn.getBoundingClientRect();
        const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { toast: box(card), line: box(line), btn: box(btn), hit: !!at && btn.contains(at), rows: Math.round(card.getBoundingClientRect().height) };
      });
      const meet = m.toast.left < m.line.right && m.toast.right > m.line.left && m.toast.top < m.line.bottom && m.toast.bottom > m.line.top;
      check(!meet, `${where} T1`, "the message does not cover the line that switches back", `the message ${JSON.stringify(m.toast)} meets the line ${JSON.stringify(m.line)}`);
      check(m.hit, `${where} T2`, "the line's button is under a tap", "something else is at the centre of Show feed text");
      if (h <= 500 && w > h) check(m.rows <= 70, `${where} T3`, `the message is one row (${m.rows} px)`, `the message is ${m.rows} px tall`);
      await t.shot(page, `${tag}-text-switch-${w}x${h}`);
    });
  }
});

await t.finish("Text switch message");
