// UAT: the feed management screens say what they mean (design review #666 #667 #669 #670 #671 #674).
//
//   npm run seed                       in one terminal
//   npm run uat:feed-repair            in another
//   npm run uat:feed-repair -- --url http://127.0.0.1:7091 --screenshots <dir> --browser webkit --headed
//
// For each width (desktop 1280x800, phone 375x812) it signs in with a fresh browser and checks:
//   R1  Feed health: a one-line summary that doubles as the filter, and "Update list" in the header, within reach at the top;
//       Show all, which goes when it is pressed, hands the keyboard's place to the filter it ended;
//   R2  Feed health: a failing feed's row has Edit address and Try now, the reason in words, and the server's own text
//       only behind Details;
//   R3  Edit feed: grouped into Basics, This feed's schedule and On this device; every inherited choice names what it follows
//       with its value; Save is "Save" and off until something changes; the off switch is "Pause this feed"; (uat-labels: ignore, the Edit feed dialog's Save)
//   R4  Delete feed: the confirmation says how many articles go and that it can't be undone, and the button names it;
//   R5  Add feed: Title and Folder sit under Options; an address on the reader's own network shows its checkbox as it is
//       typed; while Kipple looks, the line says so and the address is read-only;
//   R6  Feed health: a feed whose site was busy (429) says until when Kipple waits, its next fetch is not sooner, and
//       Refresh now says it was not fetched. Try now keeps the focus while it fetches, and feeds deleted in bulk
//       elsewhere leave the open page.
//   R7  A paused feed with no articles says it is paused and offers no Refresh now. Feed health: once the failing feed's
//       site answers again, Try now repairs it and its row's menu button takes the focus.
//   R8  A feed whose site asks for a login: the reason says so, the row and Edit feed say where to type it,
//       Refresh now there keeps the focus while it fetches, a login that can't be one is refused at its field and in
//       view, and a good one is tried at once. Its Delete feed says that its filter is deleted too.
// It adds one feed that fails (a small server of its own on 127.0.0.1, answering 500), one for R7 and R8 each and, for R6, one on 127.0.0.2 (the
// wait holds every feed of its host, so not the seed's), and removes them afterwards; every
// dialog is closed with Escape and the Add feed submit is answered by the browser itself. It only runs against a loopback address with the seed's credentials unless --allow-remote is given.
// Exit code: 0 clean, 1 findings, 2 setup error.
import { createServer } from "node:http";
import { expect } from "@playwright/test";
import { addFailingFeed, start, waitForFrames } from "./common.mjs";

const t = await start(import.meta.url, 28, { serviceWorkers: "block" }); // the service worker would send what page.route answers or holds back
const { check, step } = t;

const TITLE = "UAT repair failing";
await t.eachViewport(async (page, vp) => {
  const failing = await addFailingFeed(t, page, TITLE);
  try {
    await viewport(page, vp, failing);
  } finally {
    await failing.stop();
  }
});

async function viewport(page, vp, { id: failingId, mend }) {
  const tag = vp.id;
  const writes = [];
  page.on("request", (r) => {
    if (["POST", "PATCH", "PUT", "DELETE"].includes(r.method()) && r.url().includes("/api/") && !r.url().includes("/delete-preview") && new globalThis.URL(r.url()).pathname !== "/api/feeds" && !r.url().includes("/api/stats")) writes.push(`${r.method()} ${new globalThis.URL(r.url()).pathname}`);
  });
  const boot = await (await page.request.get("/api/bootstrap")).json();
  const failing = boot.feeds.find((f) => f.id === failingId && f.last_error);
  const working = boot.feeds.find((f) => !f.last_error && f.status === "ok" && f.id !== failingId);

  await step(`${tag} R1`, async () => {
    await page.goto("/health", { waitUntil: "load" });
    const summary = page.getByTestId("health-summary");
    await summary.waitFor({ timeout: 15000 });
    const text = await t.textOf(summary);
    check(/\d+ feeds? needs? attention/.test(text) && /\d+ working/.test(text), `${tag} R1 summary`, `the summary says "${text}"`, `the summary says "${text}", not how many need attention and how many work`);
    check((await page.getByRole("button", { name: "Update list" }).count()) === 1 && (await page.getByRole("button", { name: "Reload", exact: true }).count()) === 0, `${tag} R1 update`, "Update list replaces Reload", "Reload is still there or Update list is missing");
    const y = (await summary.boundingBox())?.y ?? 9999;
    check(y < 200, `${tag} R1 reach`, `the summary starts at ${Math.round(y)}px`, `the summary starts ${Math.round(y)}px down, too far for the first feed to be in reach`);
    await t.shot(page, `${tag}-health-summary`);
    const attention = summary.getByRole("button", { name: /need.* attention/ });
    if (await attention.count()) {
      await attention.click();
      check((await attention.getAttribute("aria-pressed")) === "true", `${tag} R1 filter`, "the count filters to the feeds that need attention", "the count did not filter");
      await t.shot(page, `${tag}-health-filtered`);
      await summary.getByRole("button", { name: "Show all" }).focus();
      await page.keyboard.press("Enter");
      await expect(attention).toHaveAttribute("aria-pressed", "false", { timeout: 5000 });
      check(await attention.evaluate((el) => el === el.ownerDocument.activeElement), `${tag} R1 focus`, "Show all hands the focus to the filter it ended", "the focus is lost once Show all is gone");
    }
  });

  await step(`${tag} R2`, async () => {
    if (!failing) return t.fail(`${tag} R2`, "the added feed never recorded a failed fetch");
    await page.goto("/health", { waitUntil: "load" });
    await page.getByRole("button", { name: /^Edit address of/ }).first().waitFor({ timeout: 15000 });
    check((await page.getByRole("button", { name: /^Try now/ }).count()) > 0, `${tag} R2 try`, "Try now is on the row", "no Try now on the row");
    const details = page.getByRole("button", { name: "Details", exact: true }).first();
    await details.waitFor({ timeout: 15000 });
    check((await details.getAttribute("aria-expanded")) === "false", `${tag} R2 details`, "the server's text is behind Details", "the server's text is not behind Details");
    await details.click();
    await expect(details).toHaveAttribute("aria-expanded", "true", { timeout: 5000 });
    const panel = page.locator(`[id="${await details.getAttribute("aria-controls")}"]`);
    await panel.waitFor({ timeout: 5000 });
    const raw = (await panel.textContent()) ?? "";
    check(raw.length > 0 && (await panel.isVisible()), `${tag} R2 open`, "Details opens", "Details did not open");
    await t.shot(page, `${tag}-health-failing-row`);
    await page.getByRole("button", { name: /^Edit address of/ }).first().click();
    const dlg = page.getByRole("dialog", { name: "Edit feed" });
    await dlg.getByTestId("feed-reason").waitFor({ timeout: 10000 });
    const focused = await dlg.getByLabel("Feed address").evaluate((el) => el === el.ownerDocument.activeElement);
    check(focused, `${tag} R2 focus`, "Edit feed opens on the address field", "the address field is not focused");
    await t.shot(page, `${tag}-edit-failing-feed`);
    await page.keyboard.press("Escape");
  });

  await step(`${tag} R3`, async () => {
    if (!working) return t.fail(`${tag} R3`, "the library has no working feed");
    await page.goto("/feeds", { waitUntil: "load" });
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByRole("button", { name: new RegExp(`^Edit ${working.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) }).first().click();
    const dlg = page.getByRole("dialog", { name: "Edit feed" });
    await dlg.getByLabel("Feed address").waitFor({ timeout: 10000 });
    for (const name of ["Basics", "This feed's schedule", "On this device"]) {
      check((await dlg.getByRole("region", { name }).count()) === 1, `${tag} R3 ${name}`, `the ${name} group is there`, `no ${name} group`);
    }
    const save = dlg.getByRole("button", { name: "Save", exact: true });
    check(await save.isDisabled(), `${tag} R3 save off`, "Save is off until something changes", "Save is on with nothing changed"); // uat-labels: ignore, the Edit feed dialog's own Save, not a settings Save button
    for (const label of ["Check for new articles", "Articles to keep", "Mark as read after"]) {
      const first = await dlg.getByLabel(label).locator("option").first().textContent();
      check(/^Same as Settings \(.+\)$/.test(first ?? ""), `${tag} R3 ${label}`, `${label} reads "${first}"`, `${label} reads "${first}", not "Same as Settings (value)"`); // uat-labels: ignore
    }
    check((await dlg.getByRole("checkbox", { name: /^Pause this feed/ }).count()) === 1, `${tag} R3 pause`, "Pause this feed", "no Pause this feed");
    await dlg.getByLabel("Title").fill("A changed title");
    check(await save.isEnabled(), `${tag} R3 save on`, "Save turns on after a change", "Save stayed off after a change"); // uat-labels: ignore, the Edit feed dialog's own Save, not a settings Save button
    await t.shot(page, `${tag}-edit-feed`);
    await dlg.getByLabel("Title").fill("");
    await dlg.getByLabel("Title").press("Escape");
  });

  await step(`${tag} R4`, async () => {
    if (!working) return t.fail(`${tag} R4`, "the library has no working feed");
    await page.goto("/feeds", { waitUntil: "load" });
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByRole("button", { name: new RegExp(`^Edit ${working.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) }).first().click();
    const dlg = page.getByRole("dialog", { name: "Edit feed" });
    await dlg.getByRole("button", { name: "Delete feed" }).click();
    const del = page.getByRole("dialog", { name: /^Delete / });
    const button = del.getByRole("button", { name: /^Delete feed( and \d+ articles?)?$/ });
    await button.waitFor({ timeout: 10000 });
    await page.waitForFunction(() => /Removes \d+ articles?\./.test(globalThis.document.querySelector("[role=dialog]")?.textContent ?? "") || /Removes no articles\./.test(globalThis.document.querySelector("[role=dialog]")?.textContent ?? ""), null, { timeout: 10000 }).catch(() => {});
    const text = await t.textOf(del, 600);
    check(/Removes (\d+ articles?|no articles)\. This can't be undone\./.test(text) && !/sync apps/.test(text), `${tag} R4 words`, `the dialog says "${text.slice(0, 160)}"`, `the dialog says "${text.slice(0, 160)}", without the count, "can't be undone" or with "sync apps"`);
    const label = (await button.textContent()) ?? "";
    check(/^Delete feed and \d+ articles?$/.test(label) || /^Delete feed$/.test(label), `${tag} R4 button`, `the button reads "${label}"`, `the button reads "${label}"`);
    await t.shot(page, `${tag}-delete-feed`);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
  });

  await step(`${tag} R5`, async () => {
    await page.goto("/feeds", { waitUntil: "load" });
    await page.getByRole("button", { name: "Add feed" }).first().click();
    const dlg = page.getByRole("dialog", { name: "Add feed" });
    const address = dlg.getByLabel("Feed or website address");
    await address.waitFor({ timeout: 10000 });
    check((await dlg.getByLabel("Title (optional)").count()) === 0, `${tag} R5 options closed`, "Title is under Options", "Title is shown before Options is opened");
    check((await address.getAttribute("placeholder"))?.startsWith("https://example.com/") === true, `${tag} R5 example`, "the address has an example", "the address has no example");
    check((await dlg.getByRole("checkbox", { name: /own network/ }).count()) === 0, `${tag} R5 no private`, "no own-network option for a public address", "the own-network option is shown early");
    await address.fill("http://192.168.1.50/feed.xml");
    await dlg.getByRole("checkbox", { name: /own network/ }).waitFor({ timeout: 5000 });
    check(true, `${tag} R5 private`, "the own-network option appears as the address is typed", "");
    await t.shot(page, `${tag}-add-private`);
    await address.fill("https://example.com/feed.xml");
    check((await dlg.getByRole("checkbox", { name: /own network/ }).count()) === 0, `${tag} R5 public`, "the option goes when the address is public", "the option stays for a public address");
    // The add is answered here, after a pause, so the working state can be seen; nothing reaches the server.
    await page.route("**/api/feeds", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await new Promise((r) => globalThis.setTimeout(r, 2500));
      return route.fulfill({ status: 422, contentType: "application/json", body: JSON.stringify({ error: "no_feed", message: "Kipple found a web page at that address, but the page does not link to a feed." }) });
    });
    await dlg.getByRole("button", { name: "Add feed" }).click();
    const looking = dlg.getByText(/^Looking for a feed at example\.com/);
    check(await looking.waitFor({ timeout: 3000 }).then(() => true, () => false), `${tag} R5 looking`, "a line says Kipple is looking", "no line says Kipple is looking");
    check(await address.evaluate((el) => el.readOnly), `${tag} R5 readonly`, "the address is read-only while it looks", "the address is still editable while it looks");
    await t.shot(page, `${tag}-add-looking`);
    await dlg.getByText(/does not link to a feed/).waitFor({ timeout: 8000 });
    await page.unroute("**/api/feeds");
    await dlg.getByRole("button", { name: "Options" }).click();
    check((await dlg.getByLabel("Title (optional)").count()) === 1 && (await dlg.getByLabel("Folder").count()) === 1, `${tag} R5 options`, "Options holds Title and Folder", "Options is missing Title or Folder");
    await page.keyboard.press("Escape");
  });

  check(writes.length === 0, `${tag} writes`, "the screens wrote nothing to the server", `the screens wrote: ${writes.join(", ")}`);

  await step(`${tag} R6`, async () => {
    const name = "UAT repair waiting";
    const asked = "UAT repair asked to wait";
    let wait = false;
    // Enough articles that the purge of a delete outlasts the page's first look after it.
    const items = (path) => Array.from({ length: 400 }, (_, i) => `<item><title>One ${i}</title><link>http://127.0.0.2${path}/${i}</link><guid>${path}/${i}</guid></item>`).join("");
    const server = createServer((req, res) => {
      if (wait) return res.writeHead(429, { "Retry-After": "7200" }).end();
      res.writeHead(200, { "Content-Type": "application/rss+xml" }).end(`<?xml version="1.0"?><rss version="2.0"><channel><title>x</title><link>http://127.0.0.2/</link><description>t</description>${items(req.url)}</channel></rss>`);
    });
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.2", resolve));
    const ids = [];
    try {
      const add = async (path, title) => {
        const r = await page.request.post("/api/feeds", { headers: t.WRITE, data: { url: `http://127.0.0.2:${server.address().port}/${path}`, title, allow_private_net: true } });
        ids.push((await r.json()).feed.id);
      };
      await add("asked", asked);
      await add("waits", name);
      wait = true;
      // full=1 reaches the site even while a wait from an earlier width or run still holds it.
      await page.request.post(`/api/feeds/${ids[0]}/refresh?full=1`, { headers: t.WRITE });
      await page.goto("/health", { waitUntil: "load" });
      await page.getByRole("searchbox", { name: "Search feeds" }).fill(name);
      await page.getByText("Showing 1 of", { exact: false }).waitFor({ state: "attached", timeout: 15000 });
      const list = page.locator("main");
      const text = await t.textOf(list, 2000);
      check(/The site was busy, so Kipple waits until .*\d.* before it asks again\./.test(text), `${tag} R6 why`, "the feed says why it waits and until when", `the feed does not say until when it waits: "${text}"`);
      check(/in 2 hours/.test(text), `${tag} R6 next`, "its next fetch is at the end of the wait", `its next fetch is not at the end of the wait: "${text}"`);
      await t.shot(page, `${tag}-health-waiting`);
      await page.getByRole("button", { name: `Actions for ${name}` }).click();
      await page.getByRole("menuitem", { name: "Refresh now" }).click();
      const said = page.getByText(`${name} was not fetched. The site was busy, so Kipple waits until`, { exact: false }).first();
      check(await said.waitFor({ state: "attached", timeout: 10000 }).then(() => true, () => false), `${tag} R6 refresh`, "Refresh now says the feed was not fetched", "Refresh now does not say the feed was not fetched");

      await page.getByRole("searchbox", { name: "Search feeds" }).fill("UAT repair");
      const tryNow = page.getByRole("button", { name: `Try now, ${asked}` });
      await tryNow.waitFor({ timeout: 10000 });
      // The answer is kept back until the button shows that it is busy.
      await page.route("**/refresh", async (route) => {
        await expect(tryNow).toBeDisabled({ timeout: 5000 }).catch(() => {});
        await waitForFrames(page, 2);
        await route.continue();
      });
      await tryNow.focus();
      const answered = page.waitForResponse((r) => r.url().endsWith(`/api/feeds/${ids[0]}/refresh`), { timeout: 15000 });
      await page.keyboard.press("Enter");
      await answered;
      await expect(tryNow).toBeEnabled({ timeout: 5000 });
      await page.unroute("**/refresh");
      check(await tryNow.evaluate((el) => el === el.ownerDocument.activeElement), `${tag} R6 focus`, "Try now keeps the focus", "the focus left Try now while it fetched");

      const row = page.getByRole("button", { name: `Actions for ${asked}` });
      await page.request.post("/api/feeds/delete", { headers: t.WRITE, data: { ids } });
      check(await row.waitFor({ state: "detached", timeout: 15000 }).then(() => true, () => false), `${tag} R6 deleted`, "feeds deleted in bulk elsewhere leave the page", "feeds deleted in bulk elsewhere stay on the page");
    } finally {
      for (const id of ids) await page.request.delete(`/api/feeds/${id}`, { headers: t.WRITE }).catch(() => {});
      server.close();
      server.closeAllConnections();
    }
  });

  await step(`${tag} R7`, async () => {
    const server = createServer((_req, res) => res.writeHead(200, { "Content-Type": "application/rss+xml" }).end('<?xml version="1.0"?><rss version="2.0"><channel><title>x</title><link>http://127.0.0.1/</link><description>t</description></channel></rss>'));
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    let id;
    try {
      const add = await page.request.post("/api/feeds", { headers: t.WRITE, data: { url: `http://127.0.0.1:${server.address().port}/empty`, title: "UAT repair empty", allow_private_net: true } });
      id = (await add.json()).feed.id;
      await page.request.patch(`/api/feeds/${id}`, { headers: t.WRITE, data: { enabled: false } });
      for (const path of ["/l", "/l/all"]) {
        await page.goto(`${path}?feed=${id}`, { waitUntil: "load" });
        const why = page.getByText("This feed is paused. Resume it in Feed health to fetch its articles.");
        check(await why.waitFor({ timeout: 15000 }).then(() => true, () => false), `${tag} R7 paused ${path}`, "a paused feed's empty list says it is paused", "a paused feed's empty list does not say it is paused");
        check((await page.getByRole("button", { name: "Refresh now" }).count()) === 0, `${tag} R7 refresh ${path}`, "no Refresh now, which the server refuses", "Refresh now is offered for a paused feed");
      }
      await t.shot(page, `${tag}-paused-empty`);
    } finally {
      if (id) await page.request.delete(`/api/feeds/${id}`, { headers: t.WRITE }).catch(() => {});
      server.close();
      server.closeAllConnections();
    }

    mend();
    await page.goto("/health", { waitUntil: "load" });
    const tryNow = page.getByRole("button", { name: `Try now, ${TITLE}` });
    await tryNow.waitFor({ timeout: 15000 });
    await tryNow.focus();
    await page.keyboard.press("Enter");
    await tryNow.waitFor({ state: "detached", timeout: 20000 });
    const at = await page.evaluate(() => globalThis.document.activeElement?.getAttribute("aria-label") ?? globalThis.document.activeElement?.tagName);
    check(at === `Actions for ${TITLE}`, `${tag} R7 focus`, "the repaired feed's menu button takes the focus", `the focus is on "${at}" once the feed is repaired`);
    await t.shot(page, `${tag}-repaired-focus`);
  });

  await step(`${tag} R8`, async () => {
    const name = "UAT repair login";
    let locked = false;
    const server = createServer((req, res) => {
      if (locked && req.headers.authorization !== `Basic ${globalThis.btoa("reader:uat-pass")}`) return res.writeHead(401, { "WWW-Authenticate": 'Basic realm="uat"' }).end();
      res.writeHead(200, { "Content-Type": "application/rss+xml" }).end('<?xml version="1.0"?><rss version="2.0"><channel><title>x</title><link>http://127.0.0.1/</link><description>t</description></channel></rss>');
    });
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    let id;
    try {
      const add = await page.request.post("/api/feeds", { headers: t.WRITE, data: { url: `http://127.0.0.1:${server.address().port}/login`, title: name, allow_private_net: true } });
      id = (await add.json()).feed.id;
      const filter = { name, enabled: true, scope: "feed", feed_id: id, folder_id: null, kind: "text", terms: ["uat-nothing"], fields: ["title"], case_sensitive: false, whole_word: true, fold_diacritics: true, invert: false, action: "mute" };
      check((await page.request.post("/api/filters", { headers: t.WRITE, data: filter })).ok(), `${tag} R8 filter`, "the feed has a filter", "the filter could not be made");
      locked = true;
      await page.request.post(`/api/feeds/${id}/refresh?full=1`, { headers: t.WRITE });
      await page.goto("/health", { waitUntil: "load" });
      await page.getByText("Type the login in Edit feed, under Advanced.", { exact: true }).first().waitFor({ timeout: 15000 });
      await t.shot(page, `${tag}-login-row`);
      await page.getByRole("button", { name: `Edit feed ${name}`, exact: true }).click();
      const dlg = page.getByRole("dialog", { name: "Edit feed" });
      const why = await t.textOf(dlg.getByTestId("feed-reason"));
      check(/The site asks for a login\..*Type it under Advanced, in Login for this feed\./.test(why), `${tag} R8 why`, "the reason names the login and where to type it", `the reason says "${why}"`);

      const refresh = dlg.getByRole("button", { name: "Refresh now" });
      await page.route("**/refresh", async (route) => {
        await expect(refresh).toBeDisabled({ timeout: 5000 }).catch(() => {});
        await waitForFrames(page, 2);
        await route.continue();
      });
      await refresh.focus();
      const answered = page.waitForResponse((r) => r.url().endsWith(`/api/feeds/${id}/refresh`), { timeout: 15000 });
      await page.keyboard.press("Enter");
      await answered;
      await expect(refresh).toBeEnabled({ timeout: 5000 });
      await page.unroute("**/refresh");
      check(await refresh.evaluate((el) => el === el.ownerDocument.activeElement), `${tag} R8 focus`, "Refresh now keeps the focus", "the focus left Refresh now while it fetched");

      await dlg.getByRole("button", { name: "Delete feed" }).click();
      const del = page.getByRole("dialog", { name: /^Delete / });
      check(await del.getByText("Its 1 filter is deleted too.").waitFor({ timeout: 5000 }).then(() => true, () => false), `${tag} R8 delete`, "Delete feed says its filter goes too", "Delete feed does not say that its filter goes too");
      await t.shot(page, `${tag}-delete-with-filter`);
      await del.getByRole("button", { name: "Cancel" }).click();

      await dlg.getByRole("button", { name: "Advanced" }).click();
      const login = dlg.getByLabel("Login for this feed");
      await login.fill("no-colon");
      await dlg.getByRole("button", { name: "Save", exact: true }).click();
      const refused = dlg.getByText("Type the login as user:password.", { exact: true });
      await refused.waitFor({ timeout: 10000 });
      await waitForFrames(page);
      const seen = await refused.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return el.contains(el.ownerDocument.elementFromPoint(r.left + r.width / 2, r.bottom - 3));
      });
      check(seen && (await login.evaluate((el) => el === el.ownerDocument.activeElement)), `${tag} R8 refused`, "the refusal is in view at its field, which has the focus", "the refusal is out of view, or its field has no focus");
      await t.shot(page, `${tag}-login-refused`);
      await login.fill("reader:uat-pass");
      await dlg.getByRole("button", { name: "Save", exact: true }).click();
      const saved = page.getByText("Login saved. Kipple is fetching it now.").first();
      check(await saved.waitFor({ state: "attached", timeout: 10000 }).then(() => true, () => false), `${tag} R8 saved`, "the message says that the feed is fetched now", "no message says that the feed is fetched now");
      const row = page.getByRole("button", { name: `Edit feed ${name}`, exact: true });
      check(await row.waitFor({ state: "detached", timeout: 15000 }).then(() => true, () => false), `${tag} R8 fetched`, "the feed works at once", "the feed still fails after its login was saved");
    } finally {
      if (id) await page.request.delete(`/api/feeds/${id}`, { headers: t.WRITE }).catch(() => {});
      server.close();
      server.closeAllConnections();
    }
  });
}

await t.finish("feed-repair");
