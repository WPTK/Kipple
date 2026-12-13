// UAT: searching Settings (#1005).
//
//   npm run seed                       in one terminal (builds the web app if needed, serves it on 127.0.0.1:1919)
//   node uat/settings-search.mjs       in another
//   node uat/settings-search.mjs --url http://127.0.0.1:7091 --screenshots <dir> --browser webkit --headed
//
// For each width (desktop 1280x800, phone 375x812) it opens Settings and checks:
//   Q1  a "Search settings" field sits in a search landmark; typing "font size" lists Text size, keeps the words in ?q=,
//       and says how many settings it found in a status;
//   Q2  choosing the result opens Appearance with Text size focused and marked "Found" (data-found); the next input
//       clears the mark, and Back returns to the results with the words still in the field;
//   Q3  "opml" finds Feeds and folders; words that match nothing say "No settings match ..." in plain text;
//   Q4  Escape in the field clears the words and the address.
// It only runs against a loopback address with the seed's credentials unless --allow-remote is given.
// Exit code: 0 clean, 1 findings, 2 setup error.
import { start, waitForStillFor } from "./common.mjs";

const t = await start(import.meta.url, 15);
const { check } = t;

await t.eachViewport(async (page, vp) => {
  const tag = vp.id;
  await page.goto("/settings", { waitUntil: "load" });
  const box = page.getByRole("searchbox", { name: "Search settings" });
  await box.waitFor({ timeout: 15000 });
  check((await page.getByRole("search").count()) >= 1, `${tag} Q1 landmark`, "the field is in a search landmark", "no search landmark");

  await box.fill("font size");
  const result = page.getByRole("link", { name: /^Text size/ });
  await result.waitFor({ timeout: 10000 });
  check(new URL(page.url()).searchParams.get("q") === "font size", `${tag} Q1 address`, "the words are kept in ?q=", `the address is ${page.url()}`);
  const status = (await page.getByRole("search").getByRole("status").innerText()).trim();
  check(/^\d+ settings?$/.test(status), `${tag} Q1 status`, "the status says how many settings were found", `got "${status}"`);
  await t.shot(page, `${tag}-results`);

  await result.click();
  await page.waitForURL(/\/settings\/appearance\?find=appearance\.text-size/, { timeout: 10000 });
  const anchor = page.locator('[id="setting-appearance.text-size"]');
  await anchor.waitFor({ timeout: 10000 });
  await page.waitForFunction(() => document.activeElement?.id === "setting-appearance.text-size", null, { timeout: 10000 }).catch(() => {});
  check(await anchor.evaluate((el) => el === document.activeElement), `${tag} Q2 focus`, "the chosen setting has focus", "focus is elsewhere");
  check((await anchor.getAttribute("data-found")) !== null, `${tag} Q2 mark`, "the chosen setting is marked", "no data-found on it");
  await waitForStillFor(page, 300, () => anchor.boundingBox().then((b) => (b ? Math.round(b.y) : -1)), { label: "the setting to stop moving" });
  const box1 = await anchor.boundingBox();
  check(box1 !== null && box1.y >= 0 && box1.y + box1.height <= vp.height, `${tag} Q2 view`, "the chosen setting is in view", JSON.stringify(box1));
  await t.shot(page, `${tag}-found`);
  await anchor.locator("label").last().click();
  check((await anchor.getAttribute("data-found")) === null, `${tag} Q2 clears`, "the mark clears on the next input", "data-found is still there");

  await page.goBack();
  await box.waitFor({ timeout: 10000 });
  check((await box.inputValue()) === "font size", `${tag} Q2 back`, "Back brings the results and the words back", `the field reads "${await box.inputValue()}"`);

  await box.fill("opml");
  await page.getByRole("link", { name: /^Feeds and folders/ }).waitFor({ timeout: 10000 }).catch(() => {});
  check((await page.getByRole("link", { name: /^Feeds and folders/ }).count()) === 1, `${tag} Q3 opml`, "opml finds Feeds and folders", "no such result");

  await box.fill("zzqqxx");
  const none = page.getByText("No settings match zzqqxx").first();
  await none.waitFor({ timeout: 10000 }).catch(() => {});
  check((await none.count()) === 1, `${tag} Q3 none`, "words that match nothing say so", "no 'No settings match' message");
  await t.shot(page, `${tag}-none`);

  await box.press("Escape");
  await page.waitForFunction(() => !new URLSearchParams(location.search).has("q"), null, { timeout: 5000 }).catch(() => {});
  check((await box.inputValue()) === "" && !new URL(page.url()).searchParams.has("q"), `${tag} Q4 escape`, "Escape clears the words and the address", `field "${await box.inputValue()}", address ${page.url()}`);
});

await t.finish("Settings search");
