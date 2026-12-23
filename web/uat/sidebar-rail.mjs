// UAT: the icon rail scrolls on a short landscape screen, so every row can be reached (issue #994).
//
//   npm run seed                       in one terminal (builds the web app if needed, serves it on 127.0.0.1:1919)
//   node uat/sidebar-rail.mjs          in another
//   node uat/sidebar-rail.mjs --url http://127.0.0.1:7091 --screenshots <dir> --browser webkit --headed
//
// On the desktop run, with the rail shown (a window 900 to 1099 px wide):
//   R1  at 912x420 and 956x440 the rail scrolls, and after scrolling to its end the whole Settings row is on screen;
//   R2  at 1000x800 the rail does not scroll and Settings sits at the bottom edge as before.
// With the sidebar open (1280x800) at the largest text size, in the page's own font and in a wide one:
//   R3  no icon is squeezed and no row is wider than the sidebar.
// It only runs against a loopback address with the seed's credentials unless --allow-remote is given.
// Exit code: 0 clean, 1 findings, 2 setup error.
import { start } from "./common.mjs";

const t = await start(import.meta.url, 11);
const { check, step } = t;

await t.eachViewport(async (page, vp) => {
  if (vp.mobile) return;
  page.setDefaultTimeout(8000);
  const measure = () =>
    page.evaluate(() => {
      const nav = document.querySelector('nav[aria-label="Primary"]');
      const settings = nav?.querySelector('a[href="/settings"]');
      const r = settings?.getBoundingClientRect();
      return {
        scrolls: nav ? nav.scrollHeight > nav.clientHeight + 1 : false,
        top: r ? Math.round(r.top) : -1,
        bottom: r ? Math.round(r.bottom) : -1,
        height: r ? Math.round(r.height) : 0,
        window: window.innerHeight,
      };
    });
  const open = async (width, height) => {
    await page.setViewportSize({ width, height });
    await page.goto("/l/all", { waitUntil: "load" });
    await page.locator('nav[aria-label="Primary"] a[href="/settings"]').waitFor();
  };

  for (const [w, h] of [
    [912, 420],
    [956, 440],
  ]) {
    await step(`short screen ${w}x${h}`, async () => {
      await open(w, h);
      check((await measure()).scrolls, `R1 scrolls ${w}x${h}`, "the rail scrolls", "the rail has nothing to scroll, so its rows are cut off");
      await page.locator('nav[aria-label="Primary"] a[href="/settings"]').scrollIntoViewIfNeeded();
      const g = await measure();
      check(g.top >= 0 && g.bottom <= g.window, `R1 settings ${w}x${h}`, "the whole Settings row is on screen after scrolling", `Settings spans ${g.top} to ${g.bottom} in a ${g.window} px window`);
      check(g.height >= 44, `R1 target ${w}x${h}`, "the Settings row keeps its 44 px height", `it is ${g.height} px`);
      await t.shot(page, `sidebar-rail-${w}x${h}`);
    });
  }

  await step("large text 1280x800", async () => {
    await open(1280, 800);
    for (const font of ["", "Verdana, 'DejaVu Sans', sans-serif"]) {
      await page.evaluate((f) => {
        document.documentElement.style.setProperty("--kp-scale", "1.5");
        const style = document.createElement("style");
        style.textContent = f ? `* { font-family: ${f} !important; }` : "";
        document.head.append(style);
      }, font);
      const rows = await page.evaluate(() =>
        [...document.querySelectorAll('nav[aria-label="Primary"] > div:not([data-reveal-root]) a')].map((a) => {
          const icon = a.querySelector("svg").getBoundingClientRect();
          return { name: a.textContent, icon: Math.round(icon.width), tall: Math.round(icon.height), over: a.scrollWidth - a.clientWidth };
        }),
      );
      const bad = rows.filter((r) => r.icon !== r.tall || r.over > 0);
      check(rows.length > 5 && !bad.length, `R3 ${font ? "wide" : "own"} font`, "every icon is whole and every row holds its text", JSON.stringify(bad.length ? bad : rows));
      await t.shot(page, `sidebar-large-text-${font ? "wide" : "own"}`);
    }
  });

  await step("tall screen 1000x800", async () => {
    await open(1000, 800);
    const g = await measure();
    check(!g.scrolls, "R2 still", "the rail does not scroll on a tall screen", "it scrolls");
    check(g.bottom <= g.window && g.bottom >= g.window - 24, "R2 bottom", "Settings sits at the bottom of the rail", `Settings ends at ${g.bottom} in a ${g.window} px window`);
  });
});

await t.finish("sidebar-rail");
