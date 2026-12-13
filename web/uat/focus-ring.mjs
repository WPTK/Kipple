// UAT: the focus ring is the keyboard's, and every ring takes the shape of its control (issue #971). WebKit with touch
// input is the run that matters (Safari on a phone); chromium runs it too.
//
//   npm run seed                       in one terminal (builds the web app if needed, serves it on 127.0.0.1:1919)
//   node uat/focus-ring.mjs --browser webkit [--url http://127.0.0.1:7091] [--screenshots <dir>] [--headed]
//
// For each width (desktop 1280x800 with a mouse, phone 375x812 with touch) it signs in with a fresh browser and:
//   F1  A pressed segment shows no ring, also when the browser calls that focus visible (what a script that puts focus
//       back gets from some Safari versions, asked for here with focus({ focusVisible: true })); reached with Tab it
//       shows one, and the next press takes it away. In WebKit, Option-Tab (Safari's way to buttons) shows one too.
//       Shift held on its own after a press brings none.
//   F2  The same for a stepper's plus button.
//   F3  A field that is typed into keeps its ring after a press.
//   F4  A panel opened by a press rings nothing that is not typed into, and gives focus back without a ring; opened and
//       closed with keys it rings both.
//   S1  A segment has its own corners, concentric with its group's, the group clips nothing, and the selected ring is
//       drawn on the segment.
//   S2  A selected segment reached with Tab shows both rings: neither replaces the other.
//   F5  The arrow keys move through a row of segments, and through the theme cards, with the ring (WebKit calls none of
//       the focuses it moves that way visible).
//   F6  Tab right after a new number in the "Mark old articles as read" sheet lands on the sheet's next control, not on the
//       sheet itself (no wait between typing and Tab).
//   S3  A stepper button's ring is not cut by any box around it.
//   R1  In the Digest, Enter on "N more" puts focus on the first article it brought in, with the ring.
//   R2  In Latest by feed, Back after a headline opened with Enter gives the headline back its ring; opened by a press,
//       it comes back with none.
// It changes only device settings in its own throwaway browser (the stepper it presses is the "try another number" one,
// which saves nothing; the Digest is set for R1 and cleared after), and R2 marks the two headlines it opens read. It only
// runs against a loopback address with the seed's credentials unless --allow-remote is given. Exit code: 0 clean,
// 1 findings, 2 setup error. First time on a machine: `npx playwright install webkit`.
import { start, waitForPageStill } from "./common.mjs";

const t = await start(import.meta.url, 30);
const { check, step } = t;

/** Whether `loc` draws a ring: an outline on the control, or for a radio inside a drawn choice, on that choice. */
const ringOf = (loc) =>
  loc.evaluate((el) => {
    const host = el.type === "radio" ? el.closest("label") : el;
    const s = getComputedStyle(host);
    return { shown: s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0, how: `${s.outlineStyle} ${s.outlineWidth} offset ${s.outlineOffset}, shadow ${s.boxShadow}` };
  });
const isFocused = (loc) => loc.evaluate((el) => el === document.activeElement);
const activeRing = (page) =>
  page.evaluate(() => {
    const a = document.activeElement;
    const host = a?.type === "radio" ? a.closest("label") : a;
    const s = host ? getComputedStyle(host) : null;
    return { what: a ? `${a.tagName.toLowerCase()} ${a.getAttribute("aria-label") ?? ""}`.trim() : "nothing", shown: !!s && s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0 };
  });

/** Whether what has focus draws a ring, on itself or, for a row's link (.row-link), on the ::before that covers the row. */
const rowRing = (page) =>
  page.evaluate(() => {
    const a = document.activeElement;
    const shown = (s) => s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0;
    return {
      what: a ? `${a.tagName.toLowerCase()} in ${a.closest("[data-item-id]")?.getAttribute("data-item-id") ?? "no row"}` : "nothing",
      row: a?.closest("[data-item-id]")?.getAttribute("data-item-id") ?? null,
      shown: !!a && (shown(getComputedStyle(a)) || shown(getComputedStyle(a, "::before"))),
    };
  });

/**
 * Away from `loc` and back with the keyboard. Forwards first: WebKit on Linux gives a button focus on a click and then
 * starts the way back from what was pressed inside it, so Shift+Tab lands on that same button and never leaves it
 * (WebKit bug 316027, fixed in the engine in November 2026).
 */
async function tabBack(page, loc) {
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await waitForPageStill(page);
  return isFocused(loc);
}

await t.eachViewport(async (page, vp) => {
  const tag = vp.id;
  const press = (loc) => (vp.mobile ? loc.tap() : loc.click());
  const verb = vp.mobile ? "tap" : "click";

  /**
   * F1 and F2: a press on `target` (the element that takes focus; `pressed` is what is pressed) draws no ring. `quiet` is
   * how long the page must stay still after that press before the keys start.
   */
  async function pressThenTab(where, pressed, target, quiet) {
    await press(pressed);
    await waitForPageStill(page, quiet);
    const after = await ringOf(target);
    check(!after.shown, `${where} ${verb}`, `no ring after a ${verb}`, `a ring after a ${verb}: ${after.how}`);
    await target.evaluate((el) => el.focus({ focusVisible: true }));
    await waitForPageStill(page);
    const forced = await ringOf(target);
    check((await isFocused(target)) && !forced.shown, `${where} put back`, "no ring when the focus is put back and the browser calls it visible", `focused ${await isFocused(target)}, ring ${forced.how}`);
    const back = await tabBack(page, target);
    const keyed = await ringOf(target);
    check(back && keyed.shown, `${where} Tab`, "reached with Tab it shows the ring", `reached ${back}, focus on ${(await activeRing(page)).what}, ring ${keyed.how}`);
    await t.shot(page, `${where.replace(/ /g, "-")}-tab`);
    await press(pressed);
    await waitForPageStill(page);
    const again = await ringOf(target);
    check(!again.shown, `${where} ${verb} again`, `the next ${verb} takes the ring away`, `a ring stays after a ${verb}: ${again.how}`);
    await page.keyboard.press("Shift");
    await waitForPageStill(page);
    const held = await ringOf(target);
    check(!held.shown, `${where} Shift`, `Shift on its own after a ${verb} brings no ring`, `a ring after Shift: ${held.how}`);
    if (page.context().browser().browserType().name() === "webkit") {
      await page.keyboard.press("Alt+Tab");
      await waitForPageStill(page);
      const opt = await activeRing(page);
      check(opt.shown, `${where} Option-Tab`, `Option-Tab after a ${verb} shows the ring (on ${opt.what})`, `no ring on ${opt.what}`);
    }
  }

  await page.goto("/settings/appearance", { waitUntil: "load" });
  const sizes = page.getByRole("group", { name: "Text size" });
  await sizes.waitFor({ timeout: 15000 });
  await sizes.scrollIntoViewIfNeeded();
  const choice = sizes.locator("label").filter({ hasText: /^Default$/ });
  const radio = choice.locator("input");

  await step(`${tag} F1`, () => pressThenTab(`${tag} F1`, choice, radio));

  /** The segments of the group: their corners against the group's, and what is drawn on the chosen one. */
  const shapes = () =>
    sizes.evaluate((fieldset) => {
      const group = fieldset.querySelector("label").parentElement;
      const g = getComputedStyle(group);
      const box = group.getBoundingClientRect();
      const accent = (() => {
        const p = document.createElement("i");
        p.style.color = "var(--kp-accent)";
        document.body.append(p);
        const v = getComputedStyle(p).color;
        p.remove();
        return v;
      })();
      return {
        clips: g.overflowX !== "visible" || g.overflowY !== "visible",
        outer: parseFloat(g.borderTopLeftRadius),
        accent,
        segments: [...group.querySelectorAll("label")].map((l) => {
          const s = getComputedStyle(l);
          const r = l.getBoundingClientRect();
          return {
            corners: [s.borderTopLeftRadius, s.borderTopRightRadius, s.borderBottomRightRadius, s.borderBottomLeftRadius].map(parseFloat),
            top: r.top - box.top,
            left: r.left - box.left,
            right: box.right - r.right,
            on: l.querySelector("input").checked,
            shadow: s.boxShadow,
          };
        }),
      };
    });

  await step(`${tag} S1`, async () => {
    const s = await shapes();
    check(!s.clips, `${tag} S1 clip`, "the group clips nothing", "the group clips its segments");
    const first = s.segments[0];
    const gap = Math.min(first.left, first.top);
    const want = s.outer - gap;
    const odd = s.segments.filter((x) => x.corners.some((c) => Math.abs(c - want) > 0.75));
    check(gap >= 3 && want > 0 && odd.length === 0, `${tag} S1 corners`, `every segment is rounded ${s.segments[0].corners[0]} px inside a ${s.outer} px group, ${gap} px in`, `group radius ${s.outer}, gap ${gap}, segments ${s.segments.map((x) => x.corners.join("/")).join(" ")}`);
    const on = s.segments.find((x) => x.on);
    check(!!on && on.shadow.includes("inset") && on.shadow.includes(s.accent), `${tag} S1 selected`, "the selected ring is drawn on the segment", `selected segment's shadow: ${on?.shadow}`);
    await t.shot(page, `${tag}-S1-segments`);
  });

  await step(`${tag} S2`, async () => {
    await radio.evaluate((el) => el.focus());
    const back = await tabBack(page, radio);
    const s = await shapes();
    const on = s.segments.find((x) => x.on);
    const ring = await radio.evaluate((el) => {
      const c = getComputedStyle(el.closest("label"));
      return { style: c.outlineStyle, width: parseFloat(c.outlineWidth), offset: parseFloat(c.outlineOffset) };
    });
    // The selected ring is the outer 2 px; the focus ring starts a band further in.
    check(back && !!on && on.shadow.includes(s.accent) && on.shadow.split("inset").length === 3 && ring.style === "solid" && -ring.offset - ring.width >= 2 + ring.width - 0.1,
      `${tag} S2`, "selected and focused: both rings, one inside the other", `reached ${back}; shadow ${on?.shadow}; outline ${JSON.stringify(ring)}`);
    await t.shot(page, `${tag}-S2-selected-focused`);
  });

  await step(`${tag} F5`, async () => {
    const theme = page.locator('input[name="theme"]:checked, input[name="theme-day"]:checked').first();
    for (const [what, checked] of [["segment", radio], ["theme card", theme]]) {
      await checked.scrollIntoViewIfNeeded();
      await checked.evaluate((el) => el.focus());
      const back = await tabBack(page, checked);
      const from = await page.evaluate(() => document.activeElement.value + document.activeElement.closest("label").textContent);
      const seen = [];
      // There and back, so the choice ends where it began.
      for (const key of ["ArrowRight", "ArrowLeft"]) {
        await page.keyboard.press(key);
        await waitForPageStill(page);
        const now = await page.evaluate(() => document.activeElement.value + document.activeElement.closest("label")?.textContent);
        seen.push({ key, moved: key === "ArrowRight" ? now !== from : now === from, ring: (await activeRing(page)).shown });
        if (key === "ArrowRight") await t.shot(page, `${tag}-F5-${what.replace(/ /g, "-")}-arrow`);
      }
      check(back && seen.every((x) => x.moved && x.ring), `${tag} F5 ${what}`, `the arrow keys move to the next ${what} and back with its ring`, `reached ${back}; ${JSON.stringify(seen)}`);
    }
  });

  await step(`${tag} F4`, async () => {
    await page.goto("/l/unread", { waitUntil: "load" });
    const trigger = page.getByRole("button", { name: "Reading appearance" }).first();
    await trigger.waitFor({ timeout: 15000 });
    const panel = page.getByRole("dialog", { name: "Reading appearance" });
    await press(trigger);
    await panel.waitFor({ timeout: 10000 });
    await waitForPageStill(page);
    const opened = await activeRing(page);
    check(!opened.shown, `${tag} F4 opened by ${verb}`, `no ring in a panel opened by a ${verb} (focus on ${opened.what})`, `a ring on ${opened.what}`);
    if (vp.mobile) await page.locator("[data-sheet-catcher]").tap({ position: { x: 100, y: 100 } });
    else await press(trigger);
    await panel.waitFor({ state: "detached", timeout: 10000 });
    await waitForPageStill(page);
    const closed = await activeRing(page);
    check(!closed.shown, `${tag} F4 closed by ${verb}`, `no ring once it is closed by a ${verb} (focus on ${closed.what})`, `a ring on ${closed.what}`);
    await trigger.evaluate((el) => el.focus());
    await page.keyboard.press("Enter");
    await panel.waitFor({ timeout: 10000 });
    await waitForPageStill(page);
    const keyed = await activeRing(page);
    check(keyed.shown, `${tag} F4 opened by key`, `opened with Enter it rings ${keyed.what}`, `no ring on ${keyed.what}`);
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "detached", timeout: 10000 });
    await waitForPageStill(page);
    const returned = await activeRing(page);
    check((await isFocused(trigger)) && returned.shown, `${tag} F4 closed by key`, "Escape gives focus back with its ring", `focus on ${returned.what}, ring ${returned.shown}`);
  });

  await step(`${tag} F2`, async () => {
    await page.goto("/settings/sync", { waitUntil: "load" });
    const preview = page.getByRole("button", { name: "Preview", exact: true });
    await preview.waitFor({ timeout: 15000 });
    await press(preview);
    const sheet = page.getByRole("dialog", { name: "Mark old articles as read" });
    await sheet.waitFor({ timeout: 10000 });
    const plus = sheet.getByRole("button", { name: /^Increase / });
    await plus.scrollIntoViewIfNeeded();
    await waitForPageStill(page);
    await pressThenTab(`${tag} F2`, plus, plus);

    await step(`${tag} S3`, async () => {
      await plus.evaluate((el) => el.focus());
      const back = await tabBack(page, plus);
      const cut = await plus.evaluate((el) => {
        const s = getComputedStyle(el);
        const grow = parseFloat(s.outlineOffset) + parseFloat(s.outlineWidth);
        const r = el.getBoundingClientRect();
        for (let a = el.parentElement; a; a = a.parentElement) {
          const c = getComputedStyle(a);
          if (c.overflowX === "visible" && c.overflowY === "visible") continue;
          const b = a.getBoundingClientRect();
          if (r.left - grow < b.left - 0.5 || r.right + grow > b.right + 0.5 || r.top - grow < b.top - 0.5 || r.bottom + grow > b.bottom + 0.5) return a.className;
        }
        return null;
      });
      const { shown } = await ringOf(plus);
      check(back && shown && cut === null, `${tag} S3`, "the ring around a stepper button is whole", `reached ${back}; ring ${shown}; cut by ${cut}`);
    });

    await step(`${tag} F3`, async () => {
      const field = sheet.getByRole("spinbutton");
      await press(field);
      await waitForPageStill(page);
      const ring = await ringOf(field);
      check((await isFocused(field)) && ring.shown, `${tag} F3`, `a number field keeps its ring after a ${verb}`, `focused ${await isFocused(field)}, ring ${ring.how}`);
    });

    await step(`${tag} F6`, async () => {
      // Type a new number and press Tab at once: the sheet counts again, and focus must land on its next control.
      const field = sheet.getByRole("spinbutton");
      await field.focus();
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.type("77");
      await page.keyboard.press("Tab");
      const where = await page.evaluate(() => {
        const a = document.activeElement;
        const d = a?.closest("[role=dialog]");
        return { inside: !!d, dialog: a === d, tag: a?.tagName ?? "none", name: a?.getAttribute("aria-label") ?? a?.textContent?.trim().slice(0, 30) ?? "" };
      });
      check(where.inside && !where.dialog && where.tag !== "BODY", `${tag} F6`, "Tab right after a new number lands on the next control in the sheet", `focus on ${where.tag} "${where.name}", in the sheet ${where.inside}, on the sheet itself ${where.dialog}`);
    });
    await page.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached", timeout: 10000 });
  });

  const device = (b) =>
    page.evaluate((x) => fetch("/api/device", { method: "PATCH", headers: { "Content-Type": "application/json", "X-Kipple-Client": "web" }, body: JSON.stringify(x) }).then((r) => r.status), b);
  const settled = (fn, arg, ms = 8000) => page.waitForFunction(fn, arg, { timeout: ms }).then(() => true, () => false);

  await step(`${tag} R1`, async () => {
    const set = await device({ "client.layout": "digest", "client.digest_rows": 3 });
    if (set !== 200) return t.fail(`${tag} R1 setup`, `the Digest was not set as the layout (${set})`);
    try {
      await page.goto("/l/unread", { waitUntil: "load" });
      await page.locator("section[data-section] article[data-item-id]").first().waitFor({ timeout: 20000 });
      await settled(() => !document.querySelector('[data-testid="digest-skeleton"]'), undefined, 15000);
      // The "N more in <section>" button sits in its section's stop:more:<key> stop; a row's "More actions" button does not.
      const section = page.locator("section[data-section]").filter({ has: page.locator('[data-stop-id^="stop:more:"]') }).first();
      const more = section.locator('[data-stop-id^="stop:more:"]').getByRole("button");
      if (!(await more.count())) return t.fail(`${tag} R1 setup`, "no section of the seeded library has more articles than it shows");
      const before = await section.locator("article[data-item-id]").count();
      // Reached by the arrow keys, not Tab: focused here, then opened with a key.
      await more.focus();
      await page.keyboard.press("Enter");
      const moved = await settled(([n]) => {
        const row = document.activeElement?.closest("article[data-item-id]");
        const rows = [...(row?.closest("section[data-section]")?.querySelectorAll("article[data-item-id]") ?? [])];
        return !!row && rows.indexOf(row) === n;
      }, [before]);
      await waitForPageStill(page);
      const ring = await rowRing(page);
      check(moved && ring.shown, `${tag} R1`, `Enter on "more" puts focus on the first article it brought in, with the ring (${ring.what})`, `moved ${moved}; focus on ${ring.what}; ring ${ring.shown}`);
      await t.shot(page, `${tag}-R1-digest-more`);
    } finally {
      await device({ "client.layout": null, "client.digest_rows": null });
    }
  });

  await step(`${tag} R2`, async () => {
    const ready = async () => {
      await page.getByTestId("feed-index-scroll").locator("[data-feed-index]").waitFor({ timeout: 20000 });
      return settled(() => document.querySelectorAll("section[data-feed-block] article[data-item-id] a").length > 1);
    };
    await page.goto("/feeds/index", { waitUntil: "load" });
    if (!(await ready())) return t.fail(`${tag} R2 setup`, "Latest by feed shows fewer than two headlines");
    // Two headlines, so the second open does not find focus already where it is going.
    for (const [n, how] of [[0, "Enter"], [1, verb]]) {
      const headline = page.locator("section[data-feed-block] article[data-item-id] a").nth(n);
      await headline.scrollIntoViewIfNeeded();
      const id = await headline.evaluate((el) => el.closest("[data-item-id]").getAttribute("data-item-id"));
      if (how === "Enter") {
        await headline.focus();
        await page.keyboard.press("Enter");
      } else await press(headline);
      await page.waitForURL(`**/i/${id}?*`, { timeout: 10000 });
      await page.goBack();
      await ready();
      const back = await settled((i) => document.activeElement?.closest("[data-item-id]")?.getAttribute("data-item-id") === i, id, 5000);
      await waitForPageStill(page);
      const ring = await rowRing(page);
      const want = how === "Enter";
      check(back && ring.shown === want, `${tag} R2 ${how}`, `Back after a headline opened by ${how} focuses it ${want ? "with" : "without"} the ring`, `focus back on it ${back} (on ${ring.what}); ring ${ring.shown}`);
      await t.shot(page, `${tag}-R2-feed-index-${how}`);
    }
  });
});

await t.finish("focus ring");
