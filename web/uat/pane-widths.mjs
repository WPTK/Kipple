// UAT: on a small laptop the sidebar is an icon rail and the reader keeps a readable column.
//
//   npm run seed                       in one terminal (builds the web app if needed, serves it on 127.0.0.1:1919)
//   node uat/pane-widths.mjs           in another
//   node uat/pane-widths.mjs --url http://127.0.0.1:7091 --screenshots <dir> --browser webkit --headed
//
// On the desktop run, with an article open beside the list:
//   P1  at 1024 px the sidebar is a rail (about 64 px) with a Show sidebar button, and the article pane is at least
//       480 px wide;
//   P2  Show sidebar opens the sidebar, focus lands on the Hide sidebar button that replaces it, and the choice is still
//       there after a reload (it is kept on this device); Hide sidebar goes back and focus lands on Show sidebar;
//   P3  at 1100 px the sidebar is the full one (240 px) whatever was kept below 1100 px, and it has a Hide sidebar button;
//       Hide sidebar collapses it to the rail, focus lands on Show sidebar, and the choice is still there after a reload.
//   P4  a double-click on the sidebar's edge resets its width, and a drag right after it still moves the edge;
//   P5  with text at 1.5 and four digits of unread the list's title stays on one line, the controls under it.
// It only runs against a loopback address with the seed's credentials unless --allow-remote is given.
// Exit code: 0 clean, 1 findings, 2 setup error.
import { start } from "./common.mjs";

const t = await start(import.meta.url, 17, { serviceWorkers: "block" });
const { check, step } = t;

const patch = (page, b) =>
  page.evaluate((x) => fetch("/api/device", { method: "PATCH", headers: { "Content-Type": "application/json", "X-Kipple-Client": "web" }, body: JSON.stringify(x) }).then((r) => r.status), b);

await t.eachViewport(async (page, vp) => {
  if (vp.mobile) return;
  page.setDefaultTimeout(8000);
  const open = async (w) => {
    await page.setViewportSize({ width: w, height: 768 });
    await page.goto("/l/all", { waitUntil: "load" });
    const row = page.locator("[data-testid=list-scroll] [data-item-id]").first();
    await row.waitFor({ timeout: 15000 });
    await page.goto(await row.locator("a").first().getAttribute("href"), { waitUntil: "load" });
    await page.getByRole("toolbar", { name: "Article actions" }).waitFor({ timeout: 10000 });
  };
  const geometry = () =>
    page.evaluate(() => {
      const nav = document.querySelector('nav[aria-label="Primary"]');
      const bar = document.querySelector('[role="toolbar"][aria-label="Article actions"]');
      return {
        sidebar: nav ? Math.round(nav.getBoundingClientRect().width) : 0,
        reader: bar ? Math.round(bar.getBoundingClientRect().width) : 0,
        focus: document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName ?? "",
      };
    });
  await patch(page, { "client.sidebar_expanded": null, "client.sidebar_collapsed": null });

  await step("rail at 1024", async () => {
    await open(1024);
    const g = await geometry();
    check(await page.getByRole("button", { name: "Show sidebar" }).isVisible(), "P1 toggle", "a Show sidebar button is on screen at 1024 px", "there is none");
    check(g.sidebar <= 80, "P1 rail", "the sidebar is an icon rail at 1024 px", `the sidebar is ${g.sidebar} px wide`);
    check(g.reader >= 479, "P1 reader", "the article pane is at least 480 px wide at 1024 px", `the article pane is ${g.reader} px wide`);
    await t.shot(page, "pane-widths-1024-rail");
  });

  await step("open and close the rail", async () => {
    await page.getByRole("button", { name: "Show sidebar" }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Hide sidebar" }).waitFor();
    let g = await geometry();
    check(g.focus === "Hide sidebar", "P2 focus open", "focus is on Hide sidebar after Show sidebar", `focus is on ${g.focus}`);
    check(g.sidebar >= 200, "P2 open", "the sidebar is the full one once opened", `the sidebar is ${g.sidebar} px wide`);
    await t.shot(page, "pane-widths-1024-open");
    await page.reload({ waitUntil: "load" });
    await page.getByRole("button", { name: "Hide sidebar" }).waitFor();
    check(true, "P2 kept", "the open sidebar is kept after a reload", "");
    await page.getByRole("button", { name: "Hide sidebar" }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Show sidebar" }).waitFor();
    g = await geometry();
    check(g.focus === "Show sidebar", "P2 focus close", "focus is on Show sidebar after Hide sidebar", `focus is on ${g.focus}`);
  });

  await step("full sidebar at 1100, and it collapses", async () => {
    await patch(page, { "client.sidebar_expanded": false });
    await open(1100);
    let g = await geometry();
    check(await page.getByRole("button", { name: "Hide sidebar" }).isVisible(), "P3 toggle", "a Hide sidebar button is on screen at 1100 px", "there is none");
    check(g.sidebar >= 200, "P3 sidebar", "the sidebar is the full one at 1100 px", `the sidebar is ${g.sidebar} px wide`);
    await page.getByRole("button", { name: "Hide sidebar" }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Show sidebar" }).waitFor();
    g = await geometry();
    check(g.focus === "Show sidebar", "P3 focus", "focus is on Show sidebar after Hide sidebar at 1100 px", `focus is on ${g.focus}`);
    check(g.sidebar <= 80, "P3 rail", "the sidebar is an icon rail once collapsed at 1100 px", `the sidebar is ${g.sidebar} px wide`);
    await page.reload({ waitUntil: "load" });
    await page.getByRole("button", { name: "Show sidebar" }).waitFor();
    g = await geometry();
    check(g.sidebar <= 80, "P3 kept", "the collapsed sidebar is still the rail after a reload", `the sidebar is ${g.sidebar} px wide`);
    await page.setViewportSize({ width: 1024, height: 768 });
    check(await page.getByRole("button", { name: "Show sidebar" }).isVisible(), "P3 apart", "below 1100 px the sidebar is still the rail (its own choice)", "");
  });
  await patch(page, { "client.sidebar_expanded": null, "client.sidebar_collapsed": null });

  await step("drag the edge after a double-click", async () => {
    await page.setViewportSize({ width: 1280, height: 768 });
    await page.goto("/l/unread", { waitUntil: "load" });
    const edge = page.getByRole("separator", { name: "Resize sidebar" });
    await edge.waitFor();
    const width = async () => Number(await edge.getAttribute("aria-valuenow"));
    for (const y of [250, 600]) {
      let b = await edge.boundingBox();
      await page.mouse.dblclick(b.x + 5, y);
      const from = await width();
      b = await edge.boundingBox();
      await page.mouse.move(b.x + 5, y);
      await page.mouse.down();
      await page.mouse.move(b.x + 35, y, { steps: 6 });
      await page.mouse.move(b.x + 65, y, { steps: 6 });
      await page.mouse.up();
      check((await width()) === from + 60, `P4 drag ${y}`, "a drag after a double-click moves the edge", `it went from ${from} to ${await width()}, not ${from + 60}`);
    }
    await edge.dblclick();
  });

  await step("a word of the title stays whole", async () => {
    await page.route("**/api/bootstrap", async (route) => {
      const r = await route.fetch();
      const b = await r.json();
      await route.fulfill({ response: r, json: { ...b, counts: { ...b.counts, unread: 1437 } } });
    });
    await page.goto("/l/unread", { waitUntil: "load" });
    await page.evaluate(() => document.documentElement.style.setProperty("--kp-scale", "1.5"));
    const title = page.locator("[data-title-row] h1");
    await title.waitFor();
    await page.getByRole("button", { name: /Show and sort/ }).first().click();
    await page.getByRole("menuitemradio", { name: /Inbox/ }).first().click();
    await page.keyboard.press("Escape");
    await page.getByText("Select an article to read it here.").waitFor();
    await page.waitForFunction(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))));
    const lines = await title.evaluate((h) => Math.round(h.getBoundingClientRect().height / parseFloat(getComputedStyle(h).lineHeight)));
    check(lines === 1, "P5 title", "Unread stays on one line in a narrow list at text size 1.5", `it takes ${lines} lines`);
    await t.shot(page, "pane-widths-title");
    await page.unroute("**/api/bootstrap");
    await patch(page, { "client.layout": null });
  });
});

await t.finish("pane-widths");
