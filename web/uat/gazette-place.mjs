// UAT: the Gazette keeps the reader's place when the page changes under them, with the browser's scroll anchoring
// off (the page keeps the story at the top still itself, web/src/screens/pageSeen.ts).
//
//   npm run seed                            in one terminal (serves the seed on 127.0.0.1:1919)
//   npm run uat:gazette-place               in another
//   npm run uat:gazette-place -- --url http://127.0.0.1:7091 --browser webkit --headed
//
// For each width (desktop 1280x800, phone 375x812), in the Gazette of All, scrolled a few screens down:
//   G0  the list's scroller computes overflow-anchor: none (the browser does not move the scroll position on its own);
//   G1  the text gets smaller (the root font size, which is what the text size setting changes): the story the reader
//       was on is where it was (smaller text can bring another column's cut-off story into view above it, so the check
//       follows that story, not "whoever is at the top");
//   G2  the text goes back to its size: the story of G1 is where it first was, or the story that was at the top after the
//       shrink is where that was;
//   G3  a story above the screen gets shorter (as when its picture fails and its box goes): the same story is at the
//       top, where it was; and none of G1 to G3 marked anything read (mark as read while scrolling is on);
//   G4  desktop: a story gets shorter above the story at the top, in a column shorter than the tallest in its block (the
//       page's height does not change): the same story is at the top, where it was, and nothing is marked read;
//   G5  the reader scrolls a screen on: the story that was at the top is marked read.
// It only runs against a loopback address with the seed's credentials unless --allow-remote is given.
// Exit code: 0 clean, 1 findings, 2 setup error.
import { start, waitForStillFor } from "./common.mjs";

const t = await start(import.meta.url, 8);
const { check, step } = t;

const scroller = (page) => page.getByTestId("list-scroll");
/**
 * The story at the top of the screen (the highest one whose top is in the list, where the reader's eye is), its top's
 * distance from the list's top, and how far the list is scrolled.
 */
const topOf = (page) =>
  scroller(page).evaluate((el) => {
    const top = el.getBoundingClientRect().top;
    let best = null;
    for (const a of el.querySelectorAll("article[data-item-id]")) {
      const r = a.getBoundingClientRect();
      if (r.top < top - 0.5 || r.top >= el.getBoundingClientRect().bottom) continue;
      if (!best || r.top < best.y) best = { id: a.getAttribute("data-item-id"), y: r.top };
    }
    return { id: best?.id ?? null, y: best ? Math.round(best.y - top) : null, scrollTop: Math.round(el.scrollTop) };
  });
/** One story's top from the list's top (null when it is not on the page). */
const yOf = (page, id) =>
  scroller(page).evaluate((el, want) => {
    const a = el.querySelector(`article[data-item-id="${CSS.escape(want)}"]`);
    return a ? Math.round(a.getBoundingClientRect().top - el.getBoundingClientRect().top) : null;
  }, id);
/** What "the page has settled" reads: the story at the top, the page's height and how many stories are marked read. */
const settled = (page) =>
  scroller(page).evaluate((el) => ({
    top: (() => {
      const list = el.getBoundingClientRect();
      let best = null;
      for (const a of el.querySelectorAll("article[data-item-id]")) {
        const r = a.getBoundingClientRect();
        if (r.top < list.top - 0.5 || r.top >= list.bottom) continue;
        if (!best || r.top < best.y) best = { id: a.getAttribute("data-item-id"), y: Math.round(r.top - list.top) };
      }
      return best;
    })(),
    scrollTop: Math.round(el.scrollTop),
    height: el.scrollHeight,
    read: el.querySelectorAll("article[data-read]").length,
  }));
// Longer than the delay before the page reports marks read (about 700 ms) plus the round trip, so a mark a wrong move
// caused would show up inside the window.
const STILL = 1000;
/** Waits for the change just made to reach the page (two frames), then until the page has held still for STILL. */
async function settle(page) {
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
  return waitForStillFor(page, STILL, () => settled(page));
}
/** Waits until the page's height is no longer `was` (a change the test made has reached the layout), then until it settles. */
async function settleAfterHeightChange(page, was, what) {
  await page
    .waitForFunction(([sel, h]) => document.querySelector(sel)?.scrollHeight !== h, ['[data-testid="list-scroll"]', was], { timeout: 5000 })
    .catch(() => {
      throw new Error(`waited 5000 ms for the page's height to change from ${was} after ${what}, it did not`);
    });
  return settle(page);
}
const readerScroll = async (page, px) => {
  for (let done = 0; done < px; done += 400) {
    await scroller(page).evaluate((el, by) => {
      el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: by }));
      el.scrollBy(0, by);
      return new Promise((r) => requestAnimationFrame(() => r()));
    }, Math.min(400, px - done));
  }
  await settle(page);
};
const same = (a, b) => a.id === b.id && Math.abs(a.y - b.y) <= 2;

await t.eachViewport(async (page, vp) => {
  const tag = vp.id;
  const patch = (b) =>
    page.evaluate((x) => fetch("/api/device", { method: "PATCH", headers: { "Content-Type": "application/json", "X-Kipple-Client": "web" }, body: JSON.stringify(x) }).then((r) => r.status), b);
  // The stories the list marks read as the reader scrolls past them.
  const marks = new Set();
  const onRequest = (r) => {
    if (r.method() !== "POST" || !r.url().endsWith("/api/items/mark-read")) return;
    const body = r.postDataJSON();
    if (body?.reason === "scroll") for (const id of body.ids ?? []) marks.add(String(id));
  };
  await step(`${tag} G`, async () => {
    const on = await patch({ "client.layout": "gazette", "ui.mark_read_on_scroll": true });
    if (on !== 200) return t.fail(`${tag} G setup`, `the Gazette and mark as read while scrolling not set (${on})`);
    page.on("request", onRequest);
    try {
      await page.goto("/l/all", { waitUntil: "load" });
      await page.evaluate(() => localStorage.removeItem("kipple.listPlace.v1"));
      await page.reload({ waitUntil: "load" });
      await scroller(page).locator("article[data-item-id]").first().waitFor({ timeout: 15000 });
      await settle(page);
      check((await scroller(page).evaluate((el) => getComputedStyle(el).overflowAnchor)) === "none", `${tag} G0`, "the Gazette's scroller turns scroll anchoring off");
      // A third of the way down: smaller text shortens the page, and a place near its end would be clamped by it.
      await readerScroll(page, Math.min(1600, Math.round((await scroller(page).evaluate((el) => el.scrollHeight - el.clientHeight)) / 3)));
      const here = await topOf(page);
      if (!here.id || here.scrollTop < 300) return t.fail(`${tag} G setup`, `the Gazette did not scroll far enough: ${JSON.stringify(here)}`);
      const before = new Set(marks);

      // The page keeps the story it anchored on in place; it is not always the one topOf reports afterwards (smaller
      // text can bring a story cut off by the top edge in another column into view above it). So G1 follows the same
      // story. For G2 that is the same story again where the text size changes the list's width too (the desktop's
      // sidebar), which draws the list anew at the place the reader left it, and else the one at the top after the shrink.
      const height0 = (await settled(page)).height;
      await page.evaluate(() => (document.documentElement.style.fontSize = "13px"));
      await settleAfterHeightChange(page, height0, "the text got smaller");
      const smaller = await topOf(page);
      const hereNow = await yOf(page, here.id);
      check(hereNow !== null && Math.abs(hereNow - here.y) <= 2, `${tag} G1`, "smaller text keeps the story the reader was on where it was", `story ${here.id} was ${here.y} px from the top, now ${hereNow}`);
      const height1 = (await settled(page)).height;
      await page.evaluate(() => (document.documentElement.style.fontSize = ""));
      await settleAfterHeightChange(page, height1, "the text went back to its size");
      const smallerNow = await yOf(page, smaller.id);
      const hereAgain = await yOf(page, here.id);
      const near = (now, was) => now !== null && Math.abs(now - was) <= 2;
      check(near(hereAgain, here.y) || near(smallerNow, smaller.y), `${tag} G2`, "the text back to its size keeps the story at the top where it was", `story ${here.id} was ${here.y} px from the top at first, now ${hereAgain}; story ${smaller.id} was ${smaller.y} px from it in smaller text, now ${smallerNow}`);
      const back = await topOf(page);

      // A story above the screen, in the column of the story at the top, gets half as tall, as one does when its
      // picture fails to load and its box goes (the seed's feeds carry no pictures).
      const shrunk = await scroller(page).evaluate((el, id) => {
        const k = el.querySelector(`[data-item-id="${CSS.escape(id)}"]`).getBoundingClientRect();
        const above = [...el.querySelectorAll("article[data-item-id]")].find((a) => {
          const r = a.getBoundingClientRect();
          return r.bottom <= Math.min(k.top, el.getBoundingClientRect().top) && r.left < k.right && r.right > k.left && r.height > 60;
        });
        if (!above) return null;
        above.style.height = `${Math.round(above.getBoundingClientRect().height / 2)}px`;
        above.style.overflow = "hidden";
        return above.getAttribute("data-item-id");
      }, back.id);
      if (!shrunk) return t.fail(`${tag} G3 setup`, "no story above the screen to shorten");
      await settle(page);
      const after = await topOf(page);
      check(same(back, after), `${tag} G3`, "a story above the screen getting shorter keeps the story at the top where it was", `${JSON.stringify(back)} -> ${JSON.stringify(after)}`);
      const moved = [...marks].filter((id) => !before.has(id));
      check(moved.length === 0, `${tag} G1-G3 marks`, "nothing the page moved was marked read", `marked ${moved.join(", ")}`);

      // A column shorter than the tallest in its block: a story in it getting shorter moves the stories under it and
      // leaves the page's height as it was. On a phone every block has one column.
      const target = await scroller(page).evaluate((el) => {
        const list = el.getBoundingClientRect().top;
        const seen = [];
        const tops = [...el.querySelectorAll("article[data-item-id]")].map((a) => a.getBoundingClientRect().top);
        for (const grid of el.querySelectorAll("[data-page] .grid")) {
          seen.push([...grid.children].map((c) => c.querySelectorAll("article[data-item-id]").length).join("+"));
          const cols = [...grid.children].map((c) => [...c.querySelectorAll("article[data-item-id]")]);
          if (cols.length < 2) continue;
          const ends = cols.map((c) => (c.length ? c[c.length - 1].getBoundingClientRect().bottom : -Infinity));
          const tallest = Math.max(...ends);
          for (const [i, c] of cols.entries()) {
            // Not the one tallest column (another as tall holds the block's height when this one shrinks).
            if (ends[i] > tallest - 1 && ends.filter((e) => e > tallest - 1).length === 1) continue;
            for (let j = 1; j < c.length; j++) {
              const at = Math.round(c[j].getBoundingClientRect().top - list + el.scrollTop - 4);
              // Scrolled there it sits 4 px under the top; a story in another column that starts at the same height or
              // above it (and still in the list) would be the one at the top instead, and topOf names that one.
              const own = c[j].getBoundingClientRect().top;
              const rival = tops.filter((x) => x !== own && x - own > -4.5 && x - own < 0.5).length > 0 || tops.filter((x) => x === own).length > 1;
              if (!rival && c[j - 1].getBoundingClientRect().height > 60 && at >= 300 && at <= el.scrollHeight - el.clientHeight - 50)
                return { id: c[j].getAttribute("data-item-id"), at };
            }
          }
        }
        return { blocks: seen.join(" ") };
      });
      if (!target.id && vp.width >= 640) return t.fail(`${tag} G4 setup`, `no story under another in a column shorter than the tallest (stories per column: ${target.blocks})`);
      if (target.id) await inAShorterColumn(target);
      else t.pass(`${tag} G4`, "one column on a phone: nothing shorter than the tallest");

      // The reader scrolls a screen on: the unread stories in view that the scroll carries above the top are marked read.
      // First to the first unread story below the top (what was passed on the way here is read).
      await scroller(page).evaluate((el) => {
        const list = el.getBoundingClientRect().top;
        const next = [...el.querySelectorAll("article[data-item-id]:not([data-read])")].find((a) => a.getBoundingClientRect().top > list);
        if (!next) return;
        const at = Math.round(next.getBoundingClientRect().top - list + el.scrollTop - 50);
        el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: at - el.scrollTop }));
        el.scrollTop = at;
      });
      await settle(page);
      const on5 = await scroller(page).evaluate((el) => {
        const by = Math.min(el.clientHeight + 100, el.scrollHeight - el.clientHeight - el.scrollTop);
        const list = el.getBoundingClientRect();
        const ids = [...el.querySelectorAll("article[data-item-id]:not([data-read])")]
          .filter((a) => {
            const r = a.getBoundingClientRect();
            return r.bottom > list.top && r.top < list.bottom && r.bottom - list.top <= by;
          })
          .map((a) => a.getAttribute("data-item-id"));
        return { by, ids, scrollTop: el.scrollTop, end: el.scrollHeight - el.clientHeight };
      });
      if (!on5.ids.length) return t.fail(`${tag} G5 setup`, `no unread story in view to scroll past (${JSON.stringify(on5)})`);
      await readerScroll(page, on5.by);
      // The marks go out after a short delay: wait for them (or for the timeout, when the check below names the misses).
      await waitForStillFor(page, STILL, () => on5.ids.filter((id) => !marks.has(id)).join(","), 8000);
      const missed = on5.ids.filter((id) => !marks.has(id));
      check(missed.length === 0, `${tag} G5`, "the stories the reader scrolls past are still marked read", `not marked: ${missed.join(", ")}`);
    } finally {
      page.off("request", onRequest);
      await page.evaluate(() => (document.documentElement.style.fontSize = ""));
      await patch({ "client.layout": null, "ui.mark_read_on_scroll": null });
      // Put back what this flow marked read, for the flows after it.
      if (marks.size) await page.request.post("/api/items/mark-read", { headers: t.WRITE, data: { ids: [...marks], read: false } }).catch(() => {});
    }
  });

  /** G4: the reader scrolls `target` to the top, and the story above it in its column gets half as tall. */
  async function inAShorterColumn(target) {
    // Set, not scrollBy: in WebKit a scrollBy of -1183.5 from 1553 landed at the top.
    await scroller(page).evaluate((el, at) => {
      el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: at - el.scrollTop }));
      el.scrollTop = at;
    }, target.at);
    await settle(page);
    const there = await topOf(page);
    if (there.id !== target.id) return t.fail(`${tag} G4 setup`, `the story is not at the top: ${JSON.stringify(there)} (wanted ${target.id})`);
    const marked = new Set(marks);
    const grew = await scroller(page).evaluate((el, id) => {
      const above = el.querySelector(`[data-item-id="${CSS.escape(id)}"]`).previousElementSibling;
      const height = el.scrollHeight;
      above.style.height = `${Math.round(above.getBoundingClientRect().height / 2)}px`;
      above.style.overflow = "hidden";
      return el.scrollHeight - height;
    }, target.id);
    await settle(page);
    const kept = await topOf(page);
    check(grew === 0, `${tag} G4 height`, "the page's height did not change", `it changed by ${grew} px`);
    check(same(there, kept), `${tag} G4`, "a story getting shorter in a column shorter than the tallest keeps the story at the top where it was", `${JSON.stringify(there)} -> ${JSON.stringify(kept)}`);
    const moved = [...marks].filter((id) => !marked.has(id));
    check(moved.length === 0, `${tag} G4 marks`, "nothing the page moved was marked read", `marked ${moved.join(", ")}`);
  }
});

await t.finish("Gazette place");
