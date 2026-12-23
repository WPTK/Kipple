// UAT: a reload (or the app reopened) comes back to the same place in the article list.
//
//   npm run seed                       in one terminal (builds the web app if needed, serves it on 127.0.0.1:1919)
//   npm run uat:scroll-restore         in another
//   npm run uat:scroll-restore -- --url http://127.0.0.1:7091 --screenshots <dir> --browser webkit --headed
//
// Uses the seed's articles (All needs about three screens of them). For each width (desktop 1280x800, phone 375x812)
// it checks:
//   P1  All, scrolled down, then reloaded: the same article is at the top of the list again;
//   P2  an article opened from there and the page reloaded on it: on a phone, Back finds the list at that place; on the
//       desktop, where the article stays open beside the list, its row is in view;
//   P3  scrolled back to the top and reloaded: the list starts at the top;
//   P4  Unread with mark as read on scroll on, scrolled and reloaded: back at the place, and the restore itself marks
//       nothing read (the unread count is the same before and after);
//   P5  the Gazette with mark as read on scroll on, reloaded back to its remembered place: scrolling on from there still
//       marks the stories it passes;
//   P6  scrolled down and left more than five minutes ago, then opened again: the list starts at the top.
// It only runs against a loopback address with the seed's credentials unless --allow-remote is given.
// Exit code: 0 clean, 1 findings, 2 setup error.
import { start, waitForStillFor } from "./common.mjs";

const t = await start(import.meta.url, 16);
const { check, step } = t;

const scroller = (page) => page.getByTestId("list-scroll");
/** The article whose row is highest in view in the list, and how far the list is scrolled. */
const topIn = (el) => {
  const top = el.getBoundingClientRect().top + 1;
  let best = null;
  for (const row of el.querySelectorAll("[data-item-id]")) {
    const r = row.getBoundingClientRect();
    if (r.bottom <= top) continue;
    if (!best || r.top < best.y) best = { id: row.getAttribute("data-item-id"), y: r.top };
  }
  return { id: best?.id ?? null, scrollTop: Math.round(el.scrollTop) };
};
const topOf = (page) => scroller(page).evaluate(topIn);
/** Waits until `id` is the top article (the restore pages in and scrolls); returns the last top seen. */
const waitForTop = async (page, id, ms = 8000) => {
  await page
    .waitForFunction(`(() => { const el = document.querySelector('[data-testid="list-scroll"]'); return !!el && (${topIn})(el).id === ${JSON.stringify(id)}; })()`, undefined, { timeout: ms })
    .catch(() => {}); // the caller's check says what the top was instead
  return topOf(page);
};
const LIST_PLACE_KEY = "kipple.listPlace.v1";
/** The list has stopped moving: its scroll position, height and rows are unchanged for 200 ms. */
const ready = async (page) => {
  await scroller(page).locator("[data-item-id]").first().waitFor({ timeout: 15000 });
  await waitForStillFor(page, 200, () => scroller(page).evaluate((el) => [Math.round(el.scrollTop), el.scrollHeight, el.querySelectorAll("[data-item-id]").length]), { label: "the list's scroll position and rows to stop changing" });
};
/**
 * The place the list has remembered on the device. It is written at most 400 ms after the last scroll event (ListPane),
 * so a value that has held still for 500 ms with the list itself still is the place the scroll left.
 */
const placeSaved = (page) => waitForStillFor(page, 500, async () => [await page.evaluate((k) => localStorage.getItem(k), LIST_PLACE_KEY), await topOf(page)], { label: "the saved place and the top row to stop changing" });
/**
 * Scrolls the list by `px` as a reader would, and lets the place be recorded: a wheel event first (the app remembers
 * only what the reader moved), then the scroll, in steps. A real wheel is not available in every engine (mobile WebKit).
 */
const readerScroll = async (page, px) => {
  const step = px < 0 ? -400 : 400;
  for (let done = 0; Math.abs(done) < Math.abs(px); done += step) {
    await scroller(page).evaluate((el, dy) => {
      el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: dy }));
      el.scrollBy(0, dy);
    }, step);
    await page.waitForTimeout(60); // real time: the steps are paced like a hand on a wheel, the app throttles on the clock
  }
  await placeSaved(page);
};

await t.eachViewport(async (page, vp) => {
  const tag = vp.id;
  const patch = (b) =>
    page.evaluate((x) => fetch("/api/device", { method: "PATCH", headers: { "Content-Type": "application/json", "X-Kipple-Client": "web" }, body: JSON.stringify(x) }).then((r) => r.status), b);

  /** Marking on scroll waits 700 ms after the scroll settles, then sends: the unread count holds still for a second once it is done. */
  const marksLanded = (ms = 1000) => waitForStillFor(page, ms, async () => (await t.boot(page)).counts.unread, { label: "the unread count to stop changing" });

  let place = null;
  await step(`${tag} P1`, async () => {
    await page.goto("/l/all", { waitUntil: "load" });
    await ready(page);
    await readerScroll(page, 3000);
    place = await topOf(page);
    if (!place.id || place.scrollTop < 500) return t.fail(`${tag} P1 setup`, `the list did not scroll far enough: ${JSON.stringify(place)}`);
    await page.reload({ waitUntil: "load" });
    await ready(page);
    const back = await waitForTop(page, place.id);
    check(back.id === place.id, `${tag} P1`, "after a reload the same article is at the top", `top was ${place.id}, after the reload ${back.id} (scrolled ${back.scrollTop})`);
    await t.shot(page, `${tag}-reloaded`);
  });

  await step(`${tag} P2`, async () => {
    if (!place?.id) return t.fail(`${tag} P2 setup`, "no place from P1");
    const row = scroller(page).locator(`[data-item-id="${place.id}"]`);
    const yOf = () => row.evaluate((el) => Math.round(el.getBoundingClientRect().top - el.closest('[data-testid="list-scroll"]').getBoundingClientRect().top));
    await row.locator("a.row-link").first().click({ trial: true }); // brings the row into view, as the press would
    const pressedAt = await yOf();
    await row.locator("a.row-link").first().click();
    await page.getByTestId("article-body").waitFor({ timeout: 15000 });
    await page.reload({ waitUntil: "load" });
    await page.getByTestId("article-body").waitFor({ timeout: 15000 });
    if (!vp.mobile) {
      // Beside the list, the open article decides what the list shows: its row is in view.
      await ready(page);
      const inViewNow = (id) => {
        const r = document.querySelector(`[data-testid="list-scroll"] [data-item-id="${id}"]`);
        if (!r) return false;
        const s = r.closest('[data-testid="list-scroll"]').getBoundingClientRect();
        const b = r.getBoundingClientRect();
        return b.bottom > s.top && b.top < s.bottom;
      };
      await page.waitForFunction(inViewNow, place.id, { timeout: 8000 }).catch(() => {}); // the check below says if it never came
      const inView = await page.evaluate(inViewNow, place.id);
      check(inView, `${tag} P2`, "reloaded with an article open beside the list, its row is in view", "the open article's row is not in view after the reload");
      return;
    }
    await page.goBack({ waitUntil: "load" });
    await ready(page);
    await row.waitFor({ timeout: 8000 }).catch(() => {}); // the check below says if it never came
    const y = (await row.count()) ? await yOf() : null;
    check(y !== null && Math.abs(y - pressedAt) <= 2, `${tag} P2`, "back from an article reloaded, the list is at its place", `article ${place.id} was pressed ${pressedAt} px from the top, now ${y === null ? "not drawn" : `${y} px`}`);
  });

  await step(`${tag} P3`, async () => {
    await page.goto("/l/all", { waitUntil: "load" });
    await ready(page);
    const at = (await topOf(page)).scrollTop;
    await readerScroll(page, -(at + 800));
    await page.reload({ waitUntil: "load" });
    await ready(page);
    const now = await waitForStillFor(page, 1500, () => topOf(page), { label: "the top row of a list left at its top to stop changing" }); // nothing may move a list left at its top (a negative, so time-bound)
    check(now.scrollTop === 0, `${tag} P3`, "a list left at its top starts at the top", `the list starts scrolled ${now.scrollTop} px`);
  });

  await step(`${tag} P4`, async () => {
    const on = await patch({ "ui.mark_read_on_scroll": true });
    if (on !== 200) return t.fail(`${tag} P4 setup`, `mark as read on scroll not turned on (${on})`);
    try {
      await page.goto("/l/unread", { waitUntil: "load" });
      await ready(page);
      await readerScroll(page, 2400);
      const here = await topOf(page);
      await marksLanded(); // the marks of the scroll itself land
      const before = (await t.boot(page)).counts.unread;
      await page.reload({ waitUntil: "load" });
      await ready(page);
      const back = await waitForTop(page, here.id);
      await marksLanded(2000); // a restore that marked anything would show as a change here (a negative, so time-bound)
      const after = (await t.boot(page)).counts.unread;
      check(back.id === here.id, `${tag} P4 place`, "Unread comes back to its place", `top was ${here.id}, now ${back.id}`);
      check(after === before, `${tag} P4 marks`, "the restore marks nothing read", `unread went from ${before} to ${after}`);
    } finally {
      await patch({ "ui.mark_read_on_scroll": null });
    }
  });

  await step(`${tag} P5`, async () => {
    const on = await patch({ "ui.mark_read_on_scroll": true, "client.layout": "gazette" });
    if (on !== 200) return t.fail(`${tag} P5 setup`, `mark as read on scroll and the Gazette not set (${on})`);
    /** The ids of All that are read, from the server's pages. */
    const readIds = async () => {
      const read = new Set();
      let cursor = null;
      do {
        const q = new URLSearchParams({ view: "all", limit: "100", ...(cursor ? { cursor } : {}) });
        const body = await (await page.request.get(`/api/items?${q}`, { headers: { Accept: "application/json" } })).json();
        for (const i of body.items ?? []) if (i.read) read.add(i.id);
        cursor = body.next_cursor;
      } while (cursor && read.size < 2000);
      return read;
    };
    /** Marks every read article of All unread, so the scroll below has unread stories to pass. */
    const markAllUnread = async () => {
      const stale = [...(await readIds())];
      for (let i = 0; i < stale.length; i += 100) {
        await page.evaluate(
          (x) => fetch("/api/items/mark-read", { method: "POST", headers: { "Content-Type": "application/json", "X-Kipple-Client": "web" }, body: JSON.stringify({ ids: x, read: false }) }),
          stale.slice(i, i + 100),
        );
      }
    };
    try {
      // A first visit leaves a place well down the Gazette ...
      await page.goto("/l/all", { waitUntil: "load" });
      await markAllUnread();
      await page.evaluate(() => localStorage.removeItem("kipple.listPlace.v1"));
      await page.reload({ waitUntil: "load" });
      await ready(page);
      await readerScroll(page, 800);
      const left = await topOf(page);
      if (!left.id || left.scrollTop < 400) return t.fail(`${tag} P5 setup`, `the Gazette did not scroll far enough: ${JSON.stringify(left)}`);
      // ... and a later visit, with that place kept, comes back to it with everything unread again.
      await page.goto("/l/all", { waitUntil: "load" });
      await markAllUnread();
      await page.reload({ waitUntil: "load" });
      await ready(page);
      const back = await topOf(page);
      check(back.scrollTop > 0, `${tag} P5 place`, "the Gazette comes back to its place, not the top", `the Gazette starts scrolled ${back.scrollTop} px`);
      // A place near the end of a short Gazette leaves nothing to scroll over, and then nothing can be passed.
      const room = await scroller(page).evaluate((el) => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop));
      if (room < 600) return t.fail(`${tag} P5 setup`, `only ${room} px are left to scroll from the restored place`);
      const opened = await readIds();
      await readerScroll(page, room - 100);
      await marksLanded();
      const here = await topOf(page);
      const marked = [...(await readIds())].filter((x) => !opened.has(x));
      check(here.scrollTop > back.scrollTop + 400 && marked.length > 0, `${tag} P5`, "after the restore, scrolling on marks the stories it passes", `scrolled from ${back.scrollTop} to ${here.scrollTop} px and ${marked.length} story(ies) were marked read`);
    } finally {
      await patch({ "ui.mark_read_on_scroll": null, "client.layout": null });
    }
  });

  await step(`${tag} P6`, async () => {
    await page.goto("/l/all", { waitUntil: "load" });
    await ready(page);
    await readerScroll(page, 2400);
    // A page of the same origin that is not the app: leaving for it stamps the place, and the stamp is then aged.
    await page.goto("/healthz", { waitUntil: "load" });
    const aged = await page.evaluate(
      ([k, ms]) => {
        const all = JSON.parse(localStorage.getItem(k) ?? "{}");
        for (const p of Object.values(all)) {
          p.at -= ms;
          if (p.left) p.left -= ms;
        }
        localStorage.setItem(k, JSON.stringify(all));
        return !!all.all?.left;
      },
      [LIST_PLACE_KEY, 6 * 60_000],
    );
    if (!aged) return t.fail(`${tag} P6 setup`, "leaving the list did not stamp its place");
    await page.goto("/l/all", { waitUntil: "load" });
    await ready(page);
    const now = await waitForStillFor(page, 1500, () => topOf(page), { label: "the top row of a list left long ago to stop changing" }); // nothing may bring the old place back (a negative, so time-bound)
    check(now.scrollTop === 0, `${tag} P6`, "a list left more than five minutes ago starts at the top", `the list starts scrolled ${now.scrollTop} px`);
  });
});

await t.finish("scroll restore");
