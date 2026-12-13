// UAT: under forced colors (Windows High Contrast) the focus ring of a control that is also in a state (#987).
//
//   npm run seed                          in one terminal (builds the web app if needed, serves it on 127.0.0.1:1919)
//   node uat/forced-focus.mjs             in another
//   node uat/forced-focus.mjs --url http://127.0.0.1:7091 --screenshots <dir> --browser webkit --headed
//
// For each width (desktop 1280x800, phone 375x812), with forced colors on and the keyboard moving focus:
//   K1  a ticked checkbox
//   K2  an on switch
//   K3  the current navigation link
//   K4  a checked menu item
//   each draws a focus ring that differs from the outline of its state: another colour, or sits another distance away.
// It changes nothing it does not put back (a tick it sets is cleared). It only runs against a loopback address with the
// seed's credentials unless --allow-remote is given. Exit code: 0 clean, 1 findings, 2 setup error.
import { start, startSelect, waitForPageStill } from "./common.mjs";

const t = await start(import.meta.url, 14);
const { check, step } = t;

/**
 * Put focus on `loc` with the keyboard, so the browser calls it visible: a key away and a key back (a menu item: the
 * arrows). Safari's Tab skips links and Option-Tab reaches them, so each pair is tried with and without Option.
 */
async function byKey(page, loc) {
  const visible = () => loc.evaluate((el) => document.activeElement === el && el.matches(":focus-visible"));
  const menu = await loc.evaluate((el) => !!el.getAttribute("role")?.startsWith("menuitem"));
  const pairs = menu ? [["ArrowDown", "ArrowUp"]] : [["Tab", "Shift+Tab"], ["Alt+Tab", "Alt+Shift+Tab"], ["Shift+Tab", "Tab"], ["Alt+Shift+Tab", "Alt+Tab"]];
  // A key first, so the page's input tracker says "keyboard"; then focus the control and ask for it to count as visible.
  await page.keyboard.press("Tab");
  await loc.evaluate((el) => el.focus({ focusVisible: true }));
  await waitForPageStill(page);
  if (await visible()) return true;
  for (const [away, back] of pairs) {
    await loc.evaluate((el) => el.focus());
    await page.keyboard.press(away);
    await page.keyboard.press(back);
    await waitForPageStill(page);
    if (await visible()) return true;
  }
  return false;
}

/** The outline a node draws, its backdrop (the first opaque background up the tree) and what the engine calls its colours. */
const paint = (loc) =>
  loc.evaluate((el) => {
    const s = getComputedStyle(el);
    // An outside ring lies on what is behind the control; an inside one (a negative offset) on the control itself.
    let back = "rgba(0, 0, 0, 0)";
    for (let a = parseFloat(s.outlineOffset) < 0 ? el : el.parentElement; a; a = a.parentElement) {
      const c = getComputedStyle(a).backgroundColor;
      if (c !== "rgba(0, 0, 0, 0)" && c !== "transparent") {
        back = c;
        break;
      }
    }
    return { style: s.outlineStyle, w: parseFloat(s.outlineWidth), color: s.outlineColor, offset: parseFloat(s.outlineOffset), back, tag: el.tagName.toLowerCase() };
  });


await t.eachViewport(async (page, vp) => {
  const tag = vp.id;
  await page.emulateMedia({ forcedColors: "active" });

  /** The ring `ring` draws while `el` has the focus, against the outline `state` draws for its state. */
  async function ringVsState(id, what, el, ring, state) {
    const st = await paint(state); // before the focus: when ring and state are one node, the focus replaces the outline
    const keyed = await byKey(page, el);
    const r = await paint(ring);
    const shown = r.style !== "none" && r.w > 0;
    // Another colour than the state's outline, and than what it is drawn on.
    const apart = r.color !== st.color && r.color !== r.back;
    check(keyed && shown && apart, id, `${what} shows a focus ring other than its state's outline`, `focused ${keyed}; ring ${JSON.stringify(r)}; state outline ${JSON.stringify(st)}`);
    await t.shot(page, `${tag}-${id}`);
  }

  /** Tick or switch `el` on for the check; returns what puts it back. */
  const turnOn = async (el) => {
    const was = await el.isChecked();
    if (!was) await el.evaluate((x) => x.click());
    return async () => {
      if ((await el.isChecked()) !== was) await el.evaluate((x) => x.click());
    };
  };

  await step(`${tag} K1`, async () => {
    await page.goto("/feeds", { waitUntil: "load" });
    await startSelect(page);
    const box = page.getByRole("checkbox", { name: /^Select / }).first();
    await box.waitFor({ timeout: 15000 });
    await turnOn(box);
    await ringVsState(`${tag} K1`, "a ticked checkbox", box, box, box.locator("xpath=ancestor::label[1]"));
  });

  await step(`${tag} K2`, async () => {
    await page.goto("/settings/sync", { waitUntil: "load" });
    const sw = page.getByRole("switch").first();
    await sw.waitFor({ timeout: 15000 });
    const putBack = await turnOn(sw);
    try {
      await ringVsState(`${tag} K2`, "an on switch", sw, sw.locator("xpath=following-sibling::span[1]"), sw.locator("xpath=ancestor::label[1]"));
    } finally {
      await putBack();
    }
  });

  await step(`${tag} K3`, async () => {
    await page.goto("/feeds", { waitUntil: "load" });
    const here = page.locator('a[aria-current="page"]:visible').first();
    await here.waitFor({ timeout: 15000 });
    await ringVsState(`${tag} K3`, "the current navigation link", here, here, here);
  });

  await step(`${tag} K4`, async () => {
    await page.goto("/l/unread", { waitUntil: "load" });
    await page.getByRole("button", { name: /^Show and sort/ }).first().click();
    const item = page.getByRole("menuitemradio", { checked: true }).first();
    await item.waitFor({ timeout: 10000 });
    await ringVsState(`${tag} K4`, "a checked menu item", item, item, item);
    await page.keyboard.press("Escape");
  });
});
await t.finish("forced focus, state controls");
