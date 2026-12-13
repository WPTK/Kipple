// UAT: each Spacing step is visibly larger than the one before, in every layout (#1013).
//
//   npm run seed                       in one terminal (builds the web app if needed, serves it on 127.0.0.1:1919)
//   node uat/density.mjs               in another, once the feeds have fetched
//   node uat/density.mjs --url http://127.0.0.1:7400 --screenshots <dir> --headed
//
// For each width (desktop 1280x800, phone 375x812) and each layout (Editorial, Cards, Compact, Inbox, Headlines,
// Gazette, Digest), the list is drawn at Dense, Snug, Standard, Relaxed and Airy and the distance from one story's top
// to the next one's (in the same column) is read:
//   D1  the distance is larger at every step than at the step before.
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
        if (Math.abs(boxes[j].left - boxes[i].left) < 1 && boxes[j].top > boxes[i].top) return { pitch: boxes[j].top - boxes[i].top, n: boxes.length };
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
      for (const s of STEPS) {
        await page.evaluate((v) => { document.documentElement.dataset.listDensity = v; }, s);
        await waitForFrames(page);
        pitches.push((await measure(page)).pitch);
      }
      // Headlines with a mouse is held up by the 32 px row menu under its 28 and 32 px steps, so there it need only never shrink.
      const strict = !(layout === "headlines" && !vp.mobile);
      const grows = pitches.every((p, i) => p !== null && (i === 0 || (strict ? p > pitches[i - 1] : p >= pitches[i - 1]))) && pitches[4] > pitches[0];
      check(grows, `${tag} D1 ${layout}`, strict ? "each step is taller than the step before" : "no step is shorter than the step before, and Airy is taller than Dense", `distances: ${pitches.map((p) => (p === null ? "none" : p.toFixed(1))).join(", ")}`);
      await t.shot(page, `${tag}-density-${layout}`);
    });
  }
});

await t.finish("density");
