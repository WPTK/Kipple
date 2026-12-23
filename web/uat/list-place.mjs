// UAT: a list comes back to the article it was left at, where that article was, in every layout.
//
//   npm run seed                       in one terminal (builds the web app if needed, serves it on 127.0.0.1:1919)
//   node uat/list-place.mjs            in another (from web/)
//   node uat/list-place.mjs --url http://127.0.0.1:7091 --screenshots <dir> --browser webkit --headed
//
// The flow serves twelve feeds of fourteen stories each on a loopback port (one story in five has a picture that does not
// load, so the page gets shorter under the list) and puts each in a folder of its own inside
// "UAT list place": more than one page of articles, more than the Gazette plans at once, and more than the six sections
// the Digest opens with. For each width (desktop 1280x800, phone 375x812), in All of that folder, in every layout:
//   L1  scrolled to just before the end of what the list opened with, then reloaded: the article at the top is where it
//       was, to the pixel (the list has to load more to be able to scroll there);
//   L2  the same from further down than the list opened with;
//   L3  from there to Feeds and back, and to Settings and back: the article is where it was, both times;
//   L4  a story opened from the middle of the screen and closed again (Esc beside the list, Back on a phone): it is where
//       it was, and it has the focus;
//   L5  Next pressed nine times in an article opened from the top, then Back (phone) or Esc: the article reached is whole
//       in view;
//   L6  left at its top and reloaded, the list asks for no more than it did when it first opened;
//   L7  the Digest: Sections changed to Feeds and back to Folders, the list left alone: the article stays where it was,
//       and a reload finds it there too;
//   L8  scrolled to the very end and reloaded: the article at the top is where it was;
//   L9  Unread: an article opened, Next pressed three times, then Back or Esc and a reload: the first article on screen
//       still to be read is where it was (cut off by the top or not), and the list asks for no more than it took to get there;
//   L10 Unread: the same article reloaded while it is open, then Back or Esc: no more than the next part is asked for,
//       and the list is not at its top;
//   L12 Unread, in the layouts of rows: the first article marked read, then Undo: the list is at its top both times;
//       further down, an article marked read, then Undo, and Mark above and Mark all as read, then Undo, at rest and at
//       once: the article is where it was, and still is after a look at Feeds;
//   L13 Unread, in the layouts of rows: an article leaves while the list is being scrolled: the scroll goes on;
//   L11 a phone held sideways, Cards and the Gazette, in All (WebKit's own scrolling shows in a long list): at places down
//       the list, to Feeds and back three times in a row, then reloaded: the article is where it was each time.
// After each of these nothing around the list has scrolled: the header and the tab bar are where they belong.
// Turning the device is rotate.mjs.
// It only runs against a loopback address with the seed's credentials unless --allow-remote is given.
// Exit code: 0 clean, 1 findings, 2 setup error.
import { createServer } from "node:http";
import { poll, start, waitForFrames, waitForStillFor } from "./common.mjs";

const t = await start(import.meta.url, 40);
const { check, step } = t;

const PARENT = "UAT list place";
const FEEDS = 12;
const STORIES = 14;
const LAYOUTS = ["magazine", "cards", "headlines", "compact", "inbox", "gazette", "digest"];
/** An article counts as where it was within this many px: a browser rounds the scroll position. */
const CLOSE = 2;
/** Real time, not a wait for the app: how long after a mark Undo is pressed, and the pace of a finger. */
const pause = (page, ms) => page.waitForTimeout(ms);

const server = createServer((req, res) => {
  const n = Number(/^\/(\d+)\.xml$/.exec(req.url ?? "")?.[1] ?? 0);
  if (!n) return void res.writeHead(404).end();
  // Titles and texts of different lengths, so the rows have different heights.
  const item = (i) =>
    `<item><title>Place ${n}-${i} ${"a title that goes on ".repeat((n + i) % 5)}</title><link>http://127.0.0.1/${n}/${i}</link><guid isPermaLink="false">uat-place-${n}-${i}</guid><pubDate>${new Date(Date.now() - (i * FEEDS + n) * 1200_000).toUTCString()}</pubDate><description>${"Some words of the story. ".repeat(1 + ((n * i) % 9))}${(n + i) % 5 ? "" : `&lt;img src="${base}/gone/${n}-${i}.png" width="1200" height="800"/&gt;`}</description></item>`;
  res
    .writeHead(200, { "Content-Type": "application/rss+xml; charset=utf-8" })
    .end(`<?xml version="1.0"?><rss version="2.0"><channel><title>UAT feed place ${n}</title><link>http://127.0.0.1/</link><description>t</description>${Array.from({ length: STORIES }, (_, i) => item(i + 1)).join("")}</channel></rss>`);
});
await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

/** The folder with everything in it, made anew; returns its id. */
async function library(page) {
  const folder = async (data) => {
    const made = await page.request.post("/api/folders", { data, headers: t.WRITE });
    if (!made.ok()) throw new Error(`the folder ${data.name} was not made: ${made.status()} ${await made.text()}`);
    return (await made.json()).id;
  };
  const parent = await folder({ name: PARENT });
  for (let n = 1; n <= FEEDS; n++) {
    const folderId = await folder({ name: `UAT place ${n}`, parent_id: parent });
    const add = await page.request.post("/api/feeds", { headers: t.WRITE, data: { url: `${base}/${n}.xml`, title: `UAT feed place ${n}`, folder_id: folderId, allow_private_net: true } });
    if (!add.ok()) throw new Error(`feed ${n} was not added: ${add.status()} ${await add.text()}`);
  }
  await page.request.post("/api/refresh", { headers: t.WRITE, data: {} });
  const count = async () => {
    let n = 0;
    let cursor = null;
    do {
      const q = new URLSearchParams({ view: "all", folder: parent, limit: "100", ...(cursor ? { cursor } : {}) });
      const body = await (await page.request.get(`/api/items?${q}`, { headers: { Accept: "application/json" } })).json();
      n += body.items?.length ?? 0;
      cursor = body.next_cursor;
    } while (cursor);
    return n;
  };
  const end = Date.now() + 60_000;
  while ((await count()) < FEEDS * STORIES) {
    if (Date.now() > end) throw new Error(`${await count()} of ${FEEDS * STORIES} articles arrived in 60 s`);
    await poll(500);
  }
  return parent;
}

const scroller = (page) => page.getByTestId("list-scroll");
/**
 * The article at the top of the list and how far its top is from the list's, and what is scrolled where. In rows that is
 * the highest in view. A page (the Gazette, the Digest) has columns, which change height each on their own (a picture
 * above the list has its room back after a reload, until it fails again), so only one article can stay where it was:
 * there it is the highest that is not cut off, if there is one.
 */
const look = (page) =>
  scroller(page).evaluate((el) => {
    const list = el.getBoundingClientRect();
    const columns = el.querySelector("[data-page-box]") !== null;
    let best = null;
    for (const a of el.querySelectorAll("[data-item-id]")) {
      const r = a.getBoundingClientRect();
      if (r.bottom <= list.top + 1 || r.top >= list.bottom) continue;
      const cut = columns && r.top < list.top - 1;
      if (!best || (cut === best.cut ? r.top < best.top : best.cut)) best = { id: a.dataset.itemId, top: r.top, cut };
    }
    // Everything around the list that could scroll and must not: the app's frame, the page.
    let around = 0;
    for (let p = el.parentElement; p; p = p.parentElement) around += Math.abs(p.scrollTop);
    return { id: best?.id ?? null, y: best ? Math.round(best.top - list.top) : null, scrollTop: Math.round(el.scrollTop), height: el.scrollHeight, end: el.scrollHeight - el.clientHeight, busy: el.getAttribute("aria-busy"), around, listAt: Math.round(list.top) };
  });
const yOf = (page, id) =>
  scroller(page).evaluate((el, want) => {
    const a = el.querySelector(`[data-item-id="${CSS.escape(want)}"]`);
    return a ? Math.round(a.getBoundingClientRect().top - el.getBoundingClientRect().top) : null;
  }, id);
/** The list has articles, has stopped moving and loading, and waits for no picture on screen. */
const ready = async (page) => {
  await scroller(page).locator("[data-item-id]").first().waitFor({ timeout: 15000 });
  await waitForFrames(page);
  await page.waitForFunction(
    () => {
      const el = document.querySelector('[data-testid="list-scroll"]');
      if (!el || el.getAttribute("aria-busy") === "true") return false;
      const list = el.getBoundingClientRect();
      return [...el.querySelectorAll("img")].every((i) => {
        const r = i.getBoundingClientRect();
        return (i.hasAttribute("src") && i.complete) || r.bottom < list.top || r.top > list.bottom;
      });
    },
    null,
    { timeout: 15000 },
  );
  return waitForStillFor(page, 400, () => look(page), { label: "the list to stop moving and loading" });
};
/** Scrolls the list to `px` as a reader would, a wheel event before each step, and lets the place be recorded (at most 400 ms later). */
const readerScroll = async (page, px) => {
  for (let i = 0; i < 100; i++) {
    const left = await scroller(page).evaluate((el, to) => {
      const by = Math.max(-500, Math.min(500, to - el.scrollTop));
      // No distance in it: WebKit scrolls by that of its own accord, for an event a script made too.
      el.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
      el.scrollTop += by;
      return new Promise((r) => requestAnimationFrame(() => r(to - el.scrollTop)));
    }, px);
    if (Math.abs(left) < 2) break;
    // At the end of what is loaded: more is on its way.
    if (left > 0) await waitForFrames(page);
  }
  return ready(page);
};

await t.eachViewport(async (page, vp) => {
  const patch = (b) =>
    page.evaluate((x) => fetch("/api/device", { method: "PATCH", headers: { "Content-Type": "application/json", "X-Kipple-Client": "web" }, body: JSON.stringify(x) }).then((r) => r.status), b);
  let asked = 0;
  page.on("request", (r) => (asked += r.method() === "GET" && new URL(r.url()).pathname === "/api/items" ? 1 : 0));

  let folder = "";
  await step(`${vp.id} setup`, async () => {
    folder = await library(page);
  });
  if (!folder) return;
  const list = `/l/all?folder=${folder}`;
  /** Every article of the folder, unread again. */
  const allUnread = async () => {
    const ids = [];
    let cursor = null;
    do {
      const q = new URLSearchParams({ view: "all", folder, limit: "100", ...(cursor ? { cursor } : {}) });
      const body = await (await page.request.get(`/api/items?${q}`, { headers: { Accept: "application/json" } })).json();
      ids.push(...body.items.map((i) => i.id));
      cursor = body.next_cursor;
    } while (cursor);
    await page.request.post("/api/items/mark-read", { headers: t.WRITE, data: { ids, read: false } });
  };
  /** To another screen and back. */
  const away = async (where) => {
    await page.locator(`a[href="${where}"]`).first().click();
    await scroller(page).waitFor({ state: "detached", timeout: 15000 });
    await page.goBack();
    await ready(page);
  };

  for (const layout of LAYOUTS) {
    const tag = `${vp.id} ${layout}`;
    let listAt = null;
    /** `id` is where it was, and nothing but the list has scrolled. */
    const held = async (name, what, id, y) => {
      const now = await yOf(page, id);
      const at = await look(page);
      const near = now !== null && Math.abs(now - y) <= CLOSE;
      await check(near, `${tag} ${name}`, `${what}: the article is where it was`, `article ${id} was ${y} px from the top, now ${now === null ? "not drawn" : `${now} px`}; the list is at ${at.scrollTop} of ${at.end}, with ${at.id} at ${at.y} px`);
      await framed(name, what, at);
    };
    const framed = (name, what, at) =>
      check(at.around === 0 && at.listAt === listAt, `${tag} ${name} frame`, `${what}: nothing around the list has scrolled`, `the app is scrolled ${at.around} px and the list starts at ${at.listAt} px, not ${listAt} px`);
    const reload = async () => {
      await page.reload({ waitUntil: "load" });
      await ready(page);
    };

    let from = null;
    await step(`${tag} L1`, async () => {
      const on = await patch({ "client.layout": layout, "client.digest_sections": "folder" });
      if (on !== 200) return t.fail(`${tag} setup`, `the layout was not set (${on})`);
      await page.goto(list, { waitUntil: "load" });
      await page.evaluate(() => localStorage.removeItem("kipple.listPlace.v1"));
      // Twice: a list opened from a cached layout may load for the old one first.
      await reload();
      const tip = page.getByRole("button", { name: "Dismiss tip" }); // it takes room above the list on a first visit
      if (await tip.isVisible()) await tip.click();
      asked = 0;
      await reload();
      const opened = await look(page);
      listAt = opened.listAt;
      const first = asked;
      asked = 0;
      await reload();
      check(asked <= first, `${tag} L6`, "left at its top, the list loads no more when it comes back", `it asked ${asked} times, and ${first} when it opened`);
      from = opened.end;
      const here = await readerScroll(page, from - 60);
      if (here.scrollTop < 400) return t.fail(`${tag} L1 setup`, `the list did not scroll far enough: ${JSON.stringify(here)}`);
      await reload();
      await held("L1", "reloaded near the end of what it opened with", here.id, here.y);
      await t.shot(page, `${vp.id}-${layout}-L1`);
    });

    let place = null;
    await step(`${tag} L2`, async () => {
      if (from === null) return;
      place = await readerScroll(page, from + 900);
      await reload();
      await held("L2", "reloaded further down", place.id, place.y);
    });

    await step(`${tag} L3`, async () => {
      if (!place) return;
      for (const [where, what] of [["/feeds", "Feeds"], ["/settings", "Settings"]]) {
        await away(where);
        await held(`L3 ${what}`, `back from ${what}`, place.id, place.y);
      }
    });

    /** Opens an article of the list. Not with the mouse: Playwright may scroll the list to where it wants to press. */
    const open = async (id) => {
      await scroller(page).locator(`[data-item-id="${id}"] a`).first().dispatchEvent("click");
      await page.getByTestId("article-body").waitFor({ timeout: 15000 });
    };
    /** Back to the list from an article: Esc beside it, Back on a phone. */
    const close = async () => {
      if (vp.mobile) await page.goBack();
      else await page.keyboard.press("Escape");
      await page.getByTestId("article-body").waitFor({ state: "detached", timeout: 15000 });
      await ready(page);
    };
    await step(`${tag} L4`, async () => {
      if (!place) return;
      const pick = await scroller(page).evaluate((el) => {
        const v = el.getBoundingClientRect();
        for (const a of el.querySelectorAll("[data-item-id]")) {
          const r = a.getBoundingClientRect();
          if (r.top > v.top + 80 && r.bottom < v.bottom - 80) return a.dataset.itemId;
        }
        return null;
      });
      if (!pick) return t.fail(`${tag} L4 setup`, "no article is whole in the middle of the list");
      const y = await yOf(page, pick);
      await open(pick);
      if (!vp.mobile) await ready(page);
      await close();
      await held("L4", "an article opened and closed", pick, y);
      const focus = await page.evaluate(() => document.activeElement?.closest("[data-item-id]")?.getAttribute("data-item-id") ?? document.activeElement?.tagName);
      check(focus === pick, `${tag} L4 focus`, "the article closed has the focus", `the focus is on ${focus}, not ${pick}`);
    });

    const readOn = async (times) => {
      const next = page.getByRole("button", { name: "Next article", exact: true }).first();
      for (let i = 0; i < times; i++) {
        const was = await page.title();
        await next.click();
        // The address changes before the article does; every article has a title of its own.
        await page.waitForFunction((t) => document.title !== t && !document.title.startsWith("Loading article"), was, { timeout: 15000 });
        await page.getByTestId("article-body").waitFor({ timeout: 15000 });
      }
    };
    await step(`${tag} L5`, async () => {
      if (!place) return;
      await readerScroll(page, 0);
      await open((await look(page)).id);
      await readOn(9);
      const id = decodeURIComponent(new URL(page.url()).pathname.split("/").pop());
      await close();
      const [y, h, room] = await scroller(page).evaluate((el, want) => {
        const r = el.querySelector(`[data-item-id="${CSS.escape(want)}"]`)?.getBoundingClientRect();
        return [r ? Math.round(r.top - el.getBoundingClientRect().top) : null, Math.round(r?.height ?? 0), el.clientHeight];
      }, id);
      check(y !== null && y >= -CLOSE && (y + h <= room + CLOSE || h > room), `${tag} L5`, "back from the article Next reached, it is whole in view", `article ${id} is at ${y} px, ${h} px tall, in a list ${room} px tall`);
      await framed("L5", "back from the article Next reached", await look(page));
      await t.shot(page, `${vp.id}-${layout}-L5`);
    });

    await step(`${tag} L8`, async () => {
      if (!place) return;
      const end = await readerScroll(page, 1e6);
      await reload();
      await held("L8", "reloaded at the end", end.id, end.y);
    });

    await step(`${tag} L9`, async () => {
      if (!place) return;
      await allUnread();
      await page.goto("/feeds", { waitUntil: "load" });
      asked = 0;
      await page.goto(`/l/unread?folder=${folder}`, { waitUntil: "load" });
      await ready(page);
      await readerScroll(page, 1500);
      /** The articles on screen, from the top; one cut off by the top comes after those whose top shows. */
      const onScreen = () =>
        scroller(page).evaluate((el) => {
          const v = el.getBoundingClientRect();
          const all = [...el.querySelectorAll("[data-item-id]")].map((a) => ({ id: a.dataset.itemId, r: a.getBoundingClientRect() })).filter(({ r }) => r.bottom > v.top + 1 && r.top < v.bottom - 1);
          return all.map(({ id, r }) => ({ id, y: Math.round(r.top - v.top) })).sort((a, b) => Number(a.y < -1) - Number(b.y < -1) || a.y - b.y);
        });
      const shown = await onScreen();
      await open(shown[0].id);
      await readOn(3);
      await close();
      const unread = [];
      for (const a of await onScreen()) if (!(await (await page.request.get(`/api/items/${a.id}`, { headers: { Accept: "application/json" } })).json()).read) unread.push(a);
      let cost = asked;
      asked = 0;
      await reload();
      // Rows go by the first one, a page by the first whose top shows.
      const now = await onScreen();
      const kept = [unread[0], unread.at(-1)].filter((a) => a && now.some((b) => b.id === a.id && Math.abs(b.y - a.y) <= CLOSE));
      check(!unread.length || kept.length > 0, `${tag} L9`, "Unread, reloaded after reading on with Next: the first article still to be read is where it was", `still to be read were ${JSON.stringify(unread)}, now on screen ${JSON.stringify(now)}`);
      const back = await look(page);
      check(asked <= cost && back.scrollTop > 8, `${tag} L9 asked`, "Unread, reloaded after reading on with Next: the list is not at its top and loads no more than it took to get there", `it asked ${asked} times, and ${cost} on the way there; the list is at ${back.scrollTop} px`);

      const at = (await onScreen())[0];
      asked = 0;
      await open(at.id);
      await readOn(2);
      cost += asked;
      asked = 0;
      await page.reload({ waitUntil: "load" });
      await page.getByTestId("article-body").waitFor({ timeout: 15000 });
      if (!vp.mobile) await ready(page);
      await close();
      const after = await look(page);
      // Three articles fewer above its end: the list may be near enough to it to ask for the next part, as in any scroll.
      const ahead = layout === "digest" ? 4 : 1;
      check(asked <= cost + ahead && after.scrollTop > 8, `${tag} L10`, "Unread, the article reloaded, then closed: the list is not at its top and loads no more than it took to get there, and the next part", `it asked ${asked} times, and ${cost} on the way there; the list is at ${after.scrollTop} px`);
    });
  }

  // The Gazette and the Digest keep the stories marked read where they are.
  for (const layout of LAYOUTS.filter((l) => l !== "gazette" && l !== "digest")) {
    const tag = `${vp.id} ${layout}`;
    await step(`${tag} L12`, async () => {
      await allUnread();
      await patch({ "client.layout": layout });
      await page.goto("/feeds", { waitUntil: "load" });
      await page.goto(`/l/unread?folder=${folder}`, { waitUntil: "load" });
      await ready(page);
      /** The articles whole in view: focus on a button of one that is cut off would scroll the list. */
      const whole = () =>
        scroller(page).evaluate((el) => {
          const v = el.getBoundingClientRect();
          const all = [...el.querySelectorAll("[data-item-id]")].map((a) => ({ id: a.dataset.itemId, r: a.getBoundingClientRect() }));
          return all.filter(({ r }) => r.top >= v.top && r.bottom <= v.bottom).map(({ id, r }) => ({ id, y: Math.round(r.top - v.top) })).sort((a, b) => a.y - b.y);
        });
      const marked = (press) => Promise.all([page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/items/mark-read", { timeout: 15000 }), press()]);
      /** `ms`: how long after the server has answered, instead of when the list is at rest. */
      const choose = async (id, name, ms) => {
        // Not with the mouse: Playwright may scroll the list to the button.
        await scroller(page).locator(`[data-item-id="${id}"]`).getByRole("button", { name: /^More actions/ }).evaluate((b) => b.focus({ preventScroll: true }));
        await page.keyboard.press("Enter");
        await marked(() => page.getByRole("menuitem", { name, exact: true }).dispatchEvent("click"));
        if (ms !== undefined) return pause(page, ms);
        if (name === "Mark as read") await scroller(page).locator(`[data-item-id="${id}"]`).waitFor({ state: "detached", timeout: 15000 });
        return ready(page);
      };
      const undo = async () => {
        await marked(() => page.getByRole("button", { name: "Undo", exact: true }).click());
        await ready(page);
      };
      const stands = async (when, a) => {
        const y = await yOf(page, a.id);
        check(y !== null && Math.abs(y - a.y) <= CLOSE, `${tag} L12 ${when}`, `Unread, ${when}: the article is where it was`, `article ${a.id} was ${a.y} px from the top, now ${y === null ? "not drawn" : `${y} px`}; the list is at ${(await look(page)).scrollTop}`);
      };
      // It opened at the place it was left at. Rows first measured on the way up can be higher than was guessed: again, then.
      for (let i = 0; i < 5 && (await readerScroll(page, 0)).scrollTop > 0; i++);
      const [top] = await whole();
      const atTop = await choose(top.id, "Mark as read");
      check(atTop.scrollTop <= CLOSE, `${tag} L12 top`, "Unread, the first article marked read: the list is still at its top", `it is at ${atTop.scrollTop} px`);
      await undo();
      await stands("the first article marked read, undone", top);

      await readerScroll(page, 1500);
      const [one] = await whole();
      if (!one) return t.fail(`${tag} L12 setup`, "no article is whole in view");
      await choose(one.id, "Mark as read");
      await undo();
      await stands("an article marked read, undone", one);
      const without = await choose(one.id, "Mark above as read");
      if (without.scrollTop > 1100) return t.fail(`${tag} L12 setup`, `the articles above did not leave the list: ${JSON.stringify(without)}`);
      await undo();
      await stands("Mark above as read, undone", one);
      // Undone while the rows are still on their way out, and just after.
      for (const ms of [0, 100, 250]) {
        await choose(one.id, "Mark above as read", ms);
        await undo();
        await stands(`Mark above as read, undone ${ms} ms later`, one);
      }
      for (const ms of [0, 250, undefined]) {
        await page.getByRole("button", { name: "List actions", exact: true }).click();
        await page.getByRole("menuitem", { name: /^Mark all .*as read$/ }).click();
        await marked(() => page.getByRole("dialog").getByRole("button", { name: /^Mark/ }).click());
        if (ms === undefined) await scroller(page).locator("[data-item-id]").first().waitFor({ state: "detached", timeout: 15000 });
        await pause(page, ms ?? 500);
        await undo();
        await stands(`Mark all as read, undone ${ms === undefined ? "with the list empty" : `${ms} ms later`}`, one);
      }
      await away("/feeds");
      await stands("Mark above as read, undone, then a look at Feeds", one);
      if (vp.mobile) return;
      // With an article open beside the list, that one stays, wherever the reader has gone on to since.
      const last = (await whole()).at(-1);
      await choose(last.id, "Mark above as read");
      await scroller(page).locator(`[data-item-id="${last.id}"] a`).first().dispatchEvent("click");
      await page.getByTestId("article-body").waitFor({ timeout: 15000 });
      await ready(page);
      const beside = { id: last.id, y: await yOf(page, last.id) };
      await undo();
      await stands("Mark above as read, undone beside an open article", beside);
      const close = async () => {
        await page.keyboard.press("Escape");
        await page.getByTestId("article-body").waitFor({ state: "detached", timeout: 15000 });
        return ready(page);
      };
      await close();
      const back = { id: last.id, y: await yOf(page, last.id) };
      await choose(last.id, "Mark above as read");
      await scroller(page).locator(`[data-item-id="${last.id}"] a`).first().dispatchEvent("click");
      await page.getByTestId("article-body").waitFor({ timeout: 15000 });
      await ready(page);
      await close();
      await undo();
      await stands("Mark above as read, undone after an article was opened and closed", back);
    });

    await step(`${tag} L13`, async () => {
      await allUnread();
      await patch({ "client.layout": layout });
      await page.goto("/feeds", { waitUntil: "load" });
      await page.goto(`/l/unread?folder=${folder}`, { waitUntil: "load" });
      await ready(page);
      for (const which of ["at the top", "further down"]) {
        await readerScroll(page, 900);
        // The list moves on a little at a time, with no input event of its own: a scroll bar does that, and so does a finger
        // that was down before the article left. Between frames, as theirs does, so each frame starts with its scroll event.
        const { id, height } = await scroller(page).evaluate((el, first) => {
          const v = el.getBoundingClientRect();
          const all = [...el.querySelectorAll("[data-item-id]")].map((a) => ({ a, r: a.getBoundingClientRect() })).sort((x, y) => x.r.top - y.r.top);
          // Whole in view: WebKit scrolls to a button that is not, as its menu closes and gives it the focus back.
          const whole = all.filter(({ r }) => r.top >= v.top && r.bottom <= v.bottom);
          const { a } = first ? whole[0] : whole.at(-1);
          return { id: a.dataset.itemId, height: Math.round((a.closest("[data-index]") ?? a).getBoundingClientRect().height) };
        }, which === "at the top");
        await scroller(page).locator(`[data-item-id="${id}"]`).getByRole("button", { name: /^More actions/ }).evaluate((b) => b.focus({ preventScroll: true }));
        await page.keyboard.press("Enter");
        await page.getByRole("menuitem", { name: "Mark as read", exact: true }).dispatchEvent("click");
        // Chromium can be sent a finger's touches: one slow drag from before the article leaves until after it has.
        const cdp = vp.mobile ? await page.context().newCDPSession(page).catch(() => null) : null;
        const drag = async () => {
          const touch = (type, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: y === undefined ? [] : [{ x: 190, y, id: 1 }] });
          const top = () => scroller(page).evaluate((el) => el.scrollTop);
          const from = await top();
          await pause(page, 700);
          await touch("touchStart", 600);
          for (let y = 595; y >= 200; y -= 5) {
            await touch("touchMove", y);
            await pause(page, 20);
          }
          await pause(page, 100);
          const moved = Math.round((await top()) - from);
          await touch("touchEnd");
          // The first 15 px or so tell a drag from a tap.
          return { asked: 385, moved, left: (await scroller(page).locator(`[data-item-id="${id}"]`).count()) === 0 };
        };
        const { asked, moved, left } = cdp ? await drag() : await scroller(page).evaluate(async (el, id) => {
          const from = el.scrollTop;
          const t0 = performance.now();
          let asked = 0;
          let gone = 0;
          while (performance.now() - t0 < 6000 && (!gone || performance.now() - gone < 500)) {
            el.scrollTop += 2;
            asked += 2;
            await new Promise((r) => setTimeout(r, 12));
            if (!gone && !el.querySelector(`[data-item-id="${id}"]`)) gone = performance.now();
          }
          return { asked, moved: Math.round(el.scrollTop - from), left: !!gone };
        }, id);
        // An article that leaves from above the top takes its height with it, and what is asked for within one slow frame as
        // it does can be lost. A list that is put back as it moves loses two thirds. It can be more than was asked for: a
        // row higher than was guessed is made up for.
        const ok = left && moved >= 0.75 * asked - height;
        check(ok, `${tag} L13 ${which}`, `Unread, the article ${which} marked read and leaving while the list scrolls: the scroll goes on`, `asked for ${asked} px, moved ${moved} px, the article is ${height} px high${left ? "" : " and did not leave"}`);
        await ready(page);
      }
    });
  }

  await step(`${vp.id} digest L7`, async () => {
    const tag = `${vp.id} digest`;
    await patch({ "client.layout": "digest" });
    await page.goto(list, { waitUntil: "load" });
    await ready(page);
    const at = await readerScroll(page, 1500);
    if (at.scrollTop < 400) return t.fail(`${tag} L7 setup`, `the Digest did not scroll far enough: ${JSON.stringify(at)}`);
    // Other sections put other articles around it, so the one that stays is the first whose top is in view.
    const here = await scroller(page).evaluate((el) => {
      const top = el.getBoundingClientRect().top;
      const all = [...el.querySelectorAll("[data-item-id]")].map((a) => ({ id: a.dataset.itemId, y: Math.round(a.getBoundingClientRect().top - top) }));
      return all.filter((a) => a.y >= 0).sort((a, b) => a.y - b.y)[0];
    });
    await page.reload({ waitUntil: "load" });
    await ready(page);
    // The last is drawn at once, from what is loaded already.
    for (const [sections, ...looks] of [["Feeds", "changed", "reloaded"], ["Folders", "changed", "reloaded"], ["Feeds", "changed again"], ["Folders", "changed back at once"]]) {
      await page.getByRole("button", { name: /layout/i }).first().click();
      await page.getByRole("menu").getByRole("menuitemradio", { name: sections, exact: true }).click();
      await page.keyboard.press("Escape");
      await page.getByRole("menu").waitFor({ state: "detached", timeout: 5000 });
      for (const when of looks) {
        if (when === "reloaded") await page.reload({ waitUntil: "load" });
        await ready(page);
        const y = await yOf(page, here.id);
        check(y !== null && Math.abs(y - here.y) <= CLOSE, `${tag} L7 ${sections} ${when}`, `Sections set to ${sections}, ${when}: the article is where it was`, `article ${here.id} was ${here.y} px from the top, now ${y === null ? "not drawn" : `${y} px`}`);
      }
    }
  });

  if (vp.mobile)
    await step(`${vp.id} L11`, async () => {
      const upright = page.viewportSize();
      await page.setViewportSize({ width: 874, height: 402 });
      for (const layout of ["cards", "gazette"]) {
        await patch({ "client.layout": layout });
        await page.goto("/l/all", { waitUntil: "load" });
        await ready(page);
        await readerScroll(page, 1e6);
        // The last of them on the way up.
        for (const [px, tag] of [[1300, "1300"], [2876, "2876"], [5000, "5000"], [11153, "11153"], [1300, "up to 1300"]]) {
          const at = await readerScroll(page, px);
          for (const how of ["back", "back again", "back a third time", "reloaded"]) {
            if (how === "reloaded") {
              await page.reload({ waitUntil: "load" });
              await ready(page);
            } else await away("/feeds");
            const y = await yOf(page, at.id);
            check(y !== null && Math.abs(y - at.y) <= CLOSE, `${vp.id} L11 ${layout} ${tag} ${how}`, `sideways, ${how}: the article is where it was`, `article ${at.id} was ${at.y} px from the top, now ${y === null ? "not drawn" : `${y} px`}; the list is at ${(await look(page)).scrollTop}, and was at ${at.scrollTop}`);
          }
        }
      }
      await page.setViewportSize(upright);
    });
  await patch({ "client.layout": null, "client.digest_sections": null });
});

server.close();
await t.finish("list place");
