// UAT: each Spacing step is visibly larger than the one before, in every layout (#1013).
//
//   npm run seed                       in one terminal (builds the web app if needed, serves it on 127.0.0.1:1919)
//   node uat/density.mjs               in another, once the feeds have fetched
//   node uat/density.mjs --url http://127.0.0.1:7400 --screenshots <dir> --headed
//
// For each width (desktop 1280x800, phone 375x812) and each layout (Editorial, Cards, Compact, Inbox, Headlines,
// Gazette, Digest), the list is drawn at Dense, Snug, Standard, Relaxed and Airy and the distance from one story's top
// to the next one's (in the same column) is read:
//   D1  the distance is larger at every step than at the step before;
//   D2  in the Aa panel the five steps stand on one row, for lists and reading together and for each of the two, also in a wide font.
// Exit code: 0 clean, 1 findings, 2 setup error.
import { start, waitForFrames } from "./common.mjs";

const t = await start(import.meta.url, 10);
const { check, step } = t;

const STEPS = ["dense", "snug", "standard", "relaxed", "airy"];
const LAYOUTS = ["magazine", "cards", "compact", "inbox", "headlines", "gazette", "digest"];

/** The top-to-top distance of the first two stories that stand in one column. */
const measure = (page) =>
  page.getByTestId("list-scroll").evaluate((el) => {
    const boxes = [...el.querySelectorAll("[data-item-id]")].map((a) => a.getBoundingClientRect());
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        // Not to the pixel: on a touch screen the swipe hint slides the first row a little to the side.
        if (Math.abs(boxes[j].left - boxes[i].left) < boxes[i].width / 2 && boxes[j].top > boxes[i].top) return { pitch: boxes[j].top - boxes[i].top, n: boxes.length };
      }
    }
    return { pitch: null, n: boxes.length };
  });

await t.eachViewport(async (page, vp) => {
  const tag = vp.id;
  page.setDefaultTimeout(8000);
  for (const layout of LAYOUTS) {
    await step(`${tag} D1 ${layout}`, async () => {
      const set = await page.evaluate((x) => fetch("/api/device", { method: "PATCH", headers: { "Content-Type": "application/json", "X-Kipple-Client": "web" }, body: JSON.stringify({ "client.layout": x }) }).then((r) => r.status), layout);
      if (set !== 200) throw new Error(`the layout was not set (${set})`);
      await page.goto("/l/all", { waitUntil: "load" });
      await page.getByTestId("list-scroll").locator("[data-item-id]").nth(1).waitFor({ timeout: 15000 });
      const pitches = [];
      // The list opens at Standard: Dense shows once the distance is smaller than that, each later step once it has grown.
      const standard = (await measure(page)).pitch;
      const shows = (pitch) => pitch !== null && (pitches.length ? pitch > pitches.at(-1) : pitch < standard);
      for (const s of STEPS) {
        await page.evaluate((v) => { document.documentElement.dataset.listDensity = v; }, s);
        // The list moves its rows a few frames after they have grown, later on a busy machine: look until the step shows.
        let pitch = null;
        for (let look = 0; look < 60 && !shows(pitch); look++) {
          await waitForFrames(page);
          pitch = (await measure(page)).pitch;
        }
        pitches.push(pitch);
      }
      const grows = pitches.every((p, i) => p !== null && (i === 0 || p > pitches[i - 1]));
      check(grows, `${tag} D1 ${layout}`, "each step is taller than the step before", `distances: ${pitches.map((p) => (p === null ? "none" : p.toFixed(1))).join(", ")}`);
      await t.shot(page, `${tag}-density-${layout}`);
    });
  }
  await step(`${tag} D2`, async () => {
    await page.getByRole("button", { name: "Reading appearance" }).first().click();
    const panel = page.getByRole("dialog", { name: "Reading appearance" });
    await panel.getByRole("button", { name: "Adjust separately" }).click();
    await panel.getByRole("group", { name: "Lists" }).waitFor();
    // Windows and Apple system fonts are narrow; many other devices have one as wide as Verdana.
    for (const font of ["system", "wide"]) {
      if (font === "wide") await page.addStyleTag({ content: '[role="dialog"] * { font-family: Verdana, "DejaVu Sans", sans-serif !important; }' });
      for (const name of [/^Spacing/, "Lists", "Reading"]) {
        const rows = await panel.getByRole("group", { name, exact: true }).locator("label").evaluateAll((ls) => ls.map((l) => Math.round(l.getBoundingClientRect().top)));
        check(rows.length === 5 && new Set(rows).size === 1, `${tag} D2 ${font} ${name}`, "the five steps stand on one row", `tops: ${rows.join(", ")}`);
      }
      await t.shot(page, `${tag}-spacing-panel-${font}`);
    }
  });
});

await t.finish("density");
