import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "vitest-axe";
import App, { makeQueryClient } from "@/App";
import { ApiError, authStore } from "@/api/client";
import { initialLive, liveStore } from "@/api/events";
import type { HealthResponse, SettingMeta } from "@/api/admin";
import { DEFAULT_PREFS, applyPrefs, parsePrefs, prefsStore } from "@/lib/prefs";
import { FONTS } from "@/lib/fonts";
import { LAYOUT_HINTS, LAYOUT_IDS, LAYOUT_LABELS, devicePrefsStore, parseDevicePrefs } from "@/lib/devicePrefs";
import { bootstrap, card, json, mockFetch, pageOf } from "@/test/mockApi";
import { healthFilter, healthSort } from "./HealthScreen";
import * as toasts from "@/shell/toasts";
import { diffForm, grantNotice, grantsDropped, savedAddressMessage } from "./feeds/FeedEditor";
import { deleteCopy } from "./feeds/BulkActions";
import { addError } from "./feeds/AddFeedDialog";
import { countOpmlFeeds } from "./feeds/OpmlDialog";

class NoES {
  addEventListener() {}
  close() {}
}

const meta = (m: Partial<SettingMeta> & Pick<SettingMeta, "key" | "kind">): SettingMeta => ({
  value: null,
  default: null,
  label: m.key,
  description: `About ${m.key}`,
  group: "reading",
  surface: "settings",
  ...m,
});

const SETTINGS: SettingMeta[] = [
  meta({ key: "ui.mark_read_on_scroll", kind: "bool", scope: "device", label: "Mark articles read as I scroll", value: false, default: false }),
  meta({ key: "ui.theme_day", kind: "enum", scope: "device", label: "Day theme", value: "paper", default: "paper", options: [{ value: "paper", label: "Paper" }] }),
  meta({ key: "ui.theme_night", kind: "enum", scope: "device", label: "Night theme", value: "midnight", default: "midnight", options: [{ value: "midnight", label: "Midnight" }] }),
  meta({
    key: "ui.list_density",
    kind: "enum",
    scope: "device",
    label: "Spacing",
    value: "standard",
    default: "standard",
    options: ["dense", "snug", "standard", "relaxed", "airy"].map((v) => ({ value: v, label: v })),
  }),
  meta({ key: "links.strip_tracking", kind: "bool", label: "Remove tracking from links", value: true, default: true }),
  meta({ key: "refresh.interval_minutes", kind: "int", group: "sync", label: "How often to check feeds", value: 30, default: 30, min: 5, max: 1440, step: 5, unit: "minutes" }),
  meta({
    key: "fetch.user_agent_mode",
    kind: "enum",
    group: "sync",
    label: "Browser identity for feeds",
    value: "on_failure",
    default: "on_failure",
    options: [
      { value: "on_failure", label: "Only when a feed refuses to load" },
      { value: "default", label: "Always identify as Kipple" },
      { value: "always", label: "Always look like a browser" },
    ],
  }),
  meta({
    key: "retention.default",
    kind: "enum",
    group: "library",
    label: "Articles to keep per feed",
    value: 500,
    default: 500,
    options: [50, 100, 250, 500, 1000, 0].map((n) => ({ value: n, label: n === 0 ? "Unlimited" : String(n) })),
  }),
  meta({ key: "tz", kind: "text", group: "account", label: "Time zone", value: "America/New_York", default: "America/New_York" }),
  meta({ key: "greader.icon_urls", kind: "bool", group: "advanced", label: "Send feed icons to sync apps", value: true, default: true }),
];

const settingsBody = (list = SETTINGS) => ({ settings: list, values: Object.fromEntries(list.map((s) => [s.key, s.value])) });

const feedDetail = (over: Record<string, unknown> = {}) => ({
  ...bootstrap.feeds[0],
  url: "https://example.com/feed.xml",
  url_original: null,
  custom_title: null,
  position: 0,
  enabled: true,
  disabled_reason: null,
  dedup_mode: "auto",
  rekey_pending: false,
  user_agent: null,
  has_http_auth: false,
  ignore_http_cache: false,
  disable_http2: false,
  allow_insecure_tls: false,
  allow_private_net: false,
  next_fetch_at: 0,
  ...over,
});

function base(extra: Parameters<typeof mockFetch>[0] = {}) {
  return mockFetch({
    "GET /api/bootstrap": () => json(bootstrap),
    "GET /api/items": () => json(pageOf([card(1)])),
    "GET /api/settings": () => json(settingsBody()),
    "GET /api/filters": () => json({ filters: [] }),
    "GET /api/devices": () => json({ devices: [] }),
    ...extra,
  });
}

function go(path: string) {
  window.history.replaceState({ idx: 0 }, "", path);
  return render(<App client={makeQueryClient({ retry: false })} />);
}

beforeEach(() => {
  authStore.set("unknown");
  liveStore.set(initialLive);
  prefsStore.set({ ...DEFAULT_PREFS });
  vi.stubGlobal("EventSource", NoES);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const body = (c: { init?: RequestInit }) => JSON.parse(String(c.init?.body));

describe("Settings renderer", () => {
  // One test per group, each opened by its own URL: moving between groups is covered in settingsNav.test.tsx.
  it("draws the reading settings under Appearance", async () => {
    base();
    const { container } = go("/settings/appearance");
    // Settings is a lazy chunk: under a busy full run its first import can take longer than findBy's default.
    await screen.findByRole("heading", { level: 1, name: "Appearance" });
    for (const h of ["Reading appearance", "Lists", "Articles", "Accessibility"]) expect(screen.getByRole("heading", { level: 2, name: h })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Reading" })).toBeNull();
    expect(await screen.findByRole("switch", { name: /Remove tracking from links/ })).toBeChecked();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("offers every layout as radio cards that say what each looks like, and saves the pick for this device", async () => {
    base();
    go("/settings/appearance");
    const group = await screen.findByRole("group", { name: "Layout" });
    const radios = within(group).getAllByRole("radio");
    expect(radios.map((r) => (r as HTMLInputElement).value).sort()).toEqual([...LAYOUT_IDS].sort());
    for (const id of LAYOUT_IDS) expect(within(group).getByRole("radio", { name: new RegExp(LAYOUT_LABELS[id]) })).toHaveAccessibleName(expect.stringContaining(LAYOUT_HINTS[id]));
    expect(radios.filter((r) => (r as HTMLInputElement).checked)).toHaveLength(1);
    expect(group).toHaveAccessibleDescription(/override it from the Show and sort button/);
    try {
      const user = userEvent.setup();
      await user.click(within(group).getByRole("radio", { name: /Headlines/ }));
      expect(within(group).getByRole("radio", { name: /Headlines/ })).toBeChecked();
      expect(devicePrefsStore.get().layout).toBe("headlines");
      expect(radios.filter((r) => (r as HTMLInputElement).checked)).toHaveLength(1);
      const at = LAYOUT_IDS.indexOf("headlines");
      await user.keyboard("{ArrowDown}"); // arrow keys move through the layouts like any radio group
      const next = LAYOUT_IDS[(at + 1) % LAYOUT_IDS.length];
      expect(within(group).getByRole("radio", { checked: true })).toHaveProperty("value", next);
      expect(devicePrefsStore.get().layout).toBe(next);
      await user.keyboard("{ArrowUp}");
      expect(devicePrefsStore.get().layout).toBe("headlines");
    } finally {
      devicePrefsStore.set(parseDevicePrefs(null)); // the pick must not reach the next test
    }
  });

  it("does not list a device-scoped key a second time: this device's own control already shows it", async () => {
    base();
    go("/settings/appearance");
    await screen.findByRole("heading", { level: 1, name: "Appearance" });
    expect(await screen.findByRole("switch", { name: /Remove tracking from links/ })).toBeInTheDocument(); // the server rows have loaded
    // A generic row would show the metadata description (the fixtures describe each key as "About <key>").
    for (const key of ["ui.theme_day", "ui.theme_night", "ui.list_density"]) expect(screen.queryByText("About " + key), key).toBeNull();
    expect(screen.getByText("About links.strip_tracking")).toBeInTheDocument(); // a global key in the same group still is drawn
  });

  it("has one Pictures setting, Show or Hide, saved for this device", async () => {
    base();
    go("/settings/appearance");
    const group = await screen.findByRole("group", { name: "Pictures" });
    expect(within(group).getByRole("radio", { name: "Show" })).toBeChecked();
    expect(screen.getByText(/Editorial and Cards always show pictures/)).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: /Thumbnails in Inbox/ })).toBeNull();
    await userEvent.click(within(group).getByRole("radio", { name: "Hide" }));
    expect(devicePrefsStore.get().listImages).toBe(false);
    expect(within(group).getByRole("radio", { name: "Hide" })).toBeChecked();
  });

  it("draws every kind from the metadata, in the group each server group belongs to", async () => {
    base();
    const { container } = go("/settings/sync");
    await screen.findByRole("heading", { level: 2, name: "Checking feeds" });
    expect(screen.getByRole("heading", { level: 2, name: "Storage" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Every 30 minutes" })).toBeChecked(); // a number: presets
    expect(screen.getByRole("radio", { name: "Always identify as Kipple" })).toBeInTheDocument(); // enum with 3 options: segmented
    expect(screen.getByRole("combobox", { name: "Articles to keep per feed" })).toHaveValue("500"); // enum with 6: select
    expect(screen.queryByRole("heading", { name: "Image cache" })).toBeNull(); // a server group with nothing in it is left out
    expect(await axe(container)).toHaveNoViolations();
    cleanup();

    go("/settings/account");
    expect(await screen.findByRole("heading", { level: 2, name: "Sign-in" })).toBeInTheDocument();
    cleanup();
    go("/settings/statistics");
    expect(await screen.findByRole("textbox", { name: "Time zone" })).toHaveValue("America/New_York");
    cleanup();

    // Advanced has a page of its own now, so its settings show without a second click.
    go("/settings/advanced");
    expect(await screen.findByRole("switch", { name: /Send feed icons/ })).toBeInTheDocument();
  });

  it("patches optimistically, and puts a 400 message next to the control", async () => {
    let interval = 30;
    const { calls } = base({
      "PATCH /api/settings": (_u, init) => {
        const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (b["refresh.interval_minutes"] === 35) {
          return json({ error: "invalid_settings", message: "invalid settings: refresh.interval_minutes", keys: ["refresh.interval_minutes"], issues: [{ key: "refresh.interval_minutes", message: "must be an integer from 5 to 1440" }] }, 400);
        }
        if (b["links.strip_tracking"] === false) return json(settingsBody(SETTINGS.map((s) => (s.key === "links.strip_tracking" ? { ...s, value: false } : s))));
        if ("refresh.interval_minutes" in b) interval = Number(b["refresh.interval_minutes"]);
        return json(settingsBody());
      },
    });
    go("/settings/appearance");
    const user = userEvent.setup();
    const sw = await screen.findByRole("switch", { name: /Remove tracking from links/ });
    await user.click(sw);
    expect(sw).not.toBeChecked(); // optimistic
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH" && body(c)["links.strip_tracking"] === false)).toBe(true));
    // A non-default value offers a per-setting reset.
    const reset = await screen.findByRole("button", { name: "Reset to default: Remove tracking from links" });
    await user.click(reset);
    await waitFor(() => expect(calls.filter((c) => c.method === "PATCH").some((c) => body(c)["links.strip_tracking"] === null)).toBe(true));

    // The refresh interval is in another group: back to the list, then into Sync & Feeds.
    await user.click(screen.getByRole("link", { name: "Back to Settings" }));
    await user.click(await screen.findByRole("link", { name: /^Sync & Feeds/ }));
    await user.click(within(await screen.findByRole("group", { name: "How often to check feeds" })).getByRole("radio", { name: "Custom" }));
    await user.click(await screen.findByRole("button", { name: "Increase How often to check feeds" }));
    const alert = (await screen.findByText("must be an integer from 5 to 1440")).closest("[role=alert]");
    expect(alert).not.toBeNull();
    expect(interval).toBe(30);
  });
});

describe("Accessibility section", () => {
  it("has the six controls plus large targets and titles-only, and they drive the document", async () => {
    base();
    go("/settings/appearance");
    const user = userEvent.setup();
    const section = await screen.findByRole("region", { name: "Accessibility" });
    const w = within(section);
    // One font choice only (the Aa menu): the Accessibility section points at it instead of adding a second one.
    expect(w.queryByRole("switch", { name: /Easy-to-read font/ })).toBeNull();
    expect(w.queryByRole("combobox", { name: /font/i })).toBeNull();
    expect(w.getByRole("group", { name: "Text spacing" })).toBeInTheDocument();
    expect(w.getByText("Adds extra space between letters, words and lines")).toBeInTheDocument();
    expect(w.getByRole("group", { name: "Reduce motion" })).toBeInTheDocument();
    expect(await w.findByRole("switch", { name: /Mark articles read as I scroll/ })).not.toBeChecked();
    expect(w.getByRole("switch", { name: /Listen to articles/ })).toBeDisabled(); // jsdom has no speechSynthesis

    await user.click(w.getByRole("radio", { name: "More" }));
    await user.click(w.getByRole("radio", { name: "On" }));
    await user.click(w.getByRole("switch", { name: /Larger buttons/ }));
    applyPrefs(prefsStore.get());
    const root = document.documentElement;
    expect(root.dataset.spacing).toBe("roomy");
    expect(root.dataset.motion).toBe("on");
    expect(root.dataset.targets).toBe("large");
    // Headlines is a layout, not a switch; the old "Titles only" switch and its stored return layout are gone.
    expect(w.queryByRole("switch", { name: /Titles only in lists/ })).toBeNull();
    const old = parseDevicePrefs(JSON.stringify({ layout: "headlines", layoutBeforeTitlesOnly: "cards" }));
    expect(old.layout).toBe("headlines");
    expect(old).not.toHaveProperty("layoutBeforeTitlesOnly");
  });
});

describe("Prefs and fonts", () => {
  it("lists every CLAUDE.md font, with Atkinson labelled Easy to read", () => {
    const labels = FONTS.map((f) => f.label).join("|");
    for (const n of ["Literata", "Charter", "Vollkorn", "Gentium Book Plus", "Source Serif 4", "Arvo", "Inter", "Manrope", "Host Grotesk", "Inter Tight", "Open Sans", "Unbounded", "News Cycle", "Neuton", "Spectral", "Castoro", "Gelasio", "Source Sans 3", "JetBrains Mono", "Source Code Pro", "New York", "SF Pro", "SF Mono", "Georgia", "Menlo"]) {
      expect(labels).toContain(n);
    }
    expect(FONTS.find((f) => f.id === "easy")?.group).toBe("Easy to read");
  });

  it("parses stored prefs defensively", () => {
    expect(parsePrefs('{"font":"vollkorn","spacing":"roomy","motion":"on","rate":1.5,"largeTargets":true,"listen":true}')).toMatchObject({
      font: "vollkorn",
      spacing: "roomy",
      motion: "on",
      rate: 1.5,
      largeTargets: true,
      listen: true,
    });
    expect(parsePrefs('{"font":"nope","spacing":"x","motion":"y","rate":9}')).toMatchObject({ font: "default", spacing: "normal", motion: "system", rate: 1 });
  });
});

describe("Reading menu", () => {
  it("opens from the list header and changes font, size and density live", async () => {
    base();
    go("/l/unread");
    const user = userEvent.setup();
    await screen.findByText("Article number 1");
    await user.click(screen.getByRole("button", { name: "Reading appearance" }));
    const panel = await screen.findByRole("dialog", { name: "Reading appearance" });
    expect(within(panel).queryByRole("slider")).toBeNull(); // no sliders
    await user.selectOptions(within(panel).getByRole("combobox", { name: /Reading font/ }), "vollkorn");
    await user.click(within(panel).getByRole("radio", { name: "Larger" }));
    await user.click(within(panel).getAllByRole("radio", { name: "Airy" })[0] as HTMLElement);
    expect(prefsStore.get()).toMatchObject({ font: "vollkorn", textSize: 1.25, listDensity: "airy", readingDensity: "airy" });
  });
});

describe("Add feed", () => {
  it("walks the choose flow and shows the first-fetch result", async () => {
    const posts: unknown[] = [];
    base({
      "POST /api/feeds": (_u, init) => {
        const b = JSON.parse(String(init?.body)) as { url: string };
        posts.push(b);
        if (b.url === "https://site.test")
          return json({ status: "choose", candidates: [{ url: "https://site.test/a.xml", title: "Posts", type: "rss" }, { url: "https://site.test/b.xml", title: "Comments", type: "rss" }] });
        return json({ status: "ok", feed: feedDetail({ title: "Comments" }), fetch: { outcome: "ok", new_items: 12 } });
      },
    });
    const { container } = go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add feed" }));
    const dlg = await screen.findByRole("dialog", { name: "Add feed" });
    expect(await axe(container)).toHaveNoViolations();
    await user.type(within(dlg).getByLabelText("Feed or website address"), "https://site.test");
    await user.click(within(dlg).getByRole("button", { name: "Add feed" }));
    await user.click(await within(dlg).findByRole("radio", { name: /Comments/ }));
    await user.click(within(dlg).getByRole("button", { name: "Add selected feed" }));
    await screen.findByRole("dialog", { name: "Feed added" });
    expect(screen.getByText(/12 articles/)).toBeInTheDocument();
    // The pick goes back with the address entered: the server scopes the private-network switch to that site.
    expect(posts).toEqual([{ url: "https://site.test" }, { url: "https://site.test/b.xml", discovered_from: "https://site.test" }]);
  });

  it.each([
    [{ outcome: "ok", new_items: 1 }, "First fetch finished: 1 article."],
    [{ outcome: "ok", new_items: 250, trimmed_items: 150 }, "First fetch finished: 250 articles. Older ones were left out. Edit feed sets how many to keep."],
    [{ outcome: "ok", new_items: 250, trimmed_items: 1 }, "First fetch finished: 250 articles. Older ones were left out. Edit feed sets how many to keep."],
    // A feed of 5,000 entries: the server reads the newest 2,000, so the number it trimmed is not the number left out.
    [{ outcome: "ok", new_items: 250, trimmed_items: 1750 }, "First fetch finished: 250 articles. Older ones were left out. Edit feed sets how many to keep."],
  ])("counts the articles that were kept from the first fetch: %o", async (fetched, text) => {
    base({ "POST /api/feeds": () => json({ status: "ok", feed: feedDetail(), fetch: fetched }) });
    go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add feed" }));
    const dlg = await screen.findByRole("dialog", { name: "Add feed" });
    await user.type(within(dlg).getByLabelText("Feed or website address"), "https://site.test/f");
    await user.click(within(dlg).getByRole("button", { name: "Add feed" }));
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it("sends the address first entered with a pick from a second list", async () => {
    const posts: unknown[] = [];
    base({
      "POST /api/feeds": (_u, init) => {
        const b = JSON.parse(String(init?.body)) as { url: string };
        posts.push(b);
        if (b.url === "https://site.test")
          return json({ status: "choose", candidates: [{ url: "https://site.test/a.xml", title: "Posts", type: "rss" }, { url: "https://hub.test/", title: "Hub", type: "rss" }] });
        if (b.url === "https://hub.test/")
          return json({ status: "choose", candidates: [{ url: "https://hub.test/x.xml", title: "X", type: "rss" }, { url: "https://hub.test/y.xml", title: "Y", type: "rss" }] });
        return json({ status: "ok", feed: feedDetail({ title: "Y" }), fetch: { outcome: "ok", new_items: 1 } });
      },
    });
    go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add feed" }));
    const dlg = await screen.findByRole("dialog", { name: "Add feed" });
    await user.type(within(dlg).getByLabelText("Feed or website address"), "https://site.test");
    await user.click(within(dlg).getByRole("button", { name: "Add feed" }));
    await user.click(await within(dlg).findByRole("radio", { name: /Hub/ }));
    await user.click(within(dlg).getByRole("button", { name: "Add selected feed" }));
    await user.click(await within(dlg).findByRole("radio", { name: /^Y/ }));
    await user.click(within(dlg).getByRole("button", { name: "Add selected feed" }));
    await screen.findByRole("dialog", { name: "Feed added" });
    expect(posts).toEqual([
      { url: "https://site.test" },
      { url: "https://hub.test/", discovered_from: "https://site.test" },
      { url: "https://hub.test/y.xml", discovered_from: "https://site.test" },
    ]);
  });

  it("leaves a blank title to the feed and shows the name the feed gives itself", async () => {
    const posts: Record<string, unknown>[] = [];
    let added = false;
    const fresh = { ...bootstrap.feeds[0], id: "99", title: "Daily News", unread: 0 };
    base({
      // Once added, the feed list has the name the first fetch gave the feed (it finished after the add answered).
      "GET /api/bootstrap": () => json(added ? { ...bootstrap, feeds: [...bootstrap.feeds, fresh] } : bootstrap),
      "POST /api/feeds": (_u, init) => {
        posts.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        added = true;
        return json({ status: "ok", feed: feedDetail({ id: "99", title: "news.example" }), fetch: { pending: true } });
      },
    });
    go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add feed" }));
    const dlg = await screen.findByRole("dialog", { name: "Add feed" });
    await user.click(within(dlg).getByRole("button", { name: "Options" }));
    const title = within(dlg).getByLabelText("Title (optional)");
    expect(title).toHaveAttribute("placeholder", "Filled in from the feed");
    expect(title).toHaveAccessibleDescription(/Empty uses the feed's own title/);
    await user.type(title, "Mine");
    expect(title).toHaveAccessibleDescription(/Replaces the feed's own title/);
    await user.clear(title);
    // The limit is the server's: 200 characters, counted as code points (an emoji is one, not two UTF-16 units).
    await user.type(within(dlg).getByLabelText("Feed or website address"), "https://news.example/feed.xml");
    await user.click(title);
    await user.paste("📰".repeat(200));
    expect(title).toHaveValue("📰".repeat(200));
    expect(within(dlg).getByRole("button", { name: "Add feed" })).toBeEnabled();
    await user.paste("x");
    expect(title).toHaveAccessibleDescription(/at most 200 characters; this one has 201/);
    expect(within(dlg).getByRole("button", { name: "Add feed" })).toBeDisabled();
    // Options cannot be closed on the reason, so shortening the title later does not fold it away under the focused field.
    await user.click(within(dlg).getByRole("button", { name: "Options" }));
    expect(within(dlg).getByRole("button", { name: "Options" })).toHaveAttribute("aria-expanded", "true");
    await user.click(title);
    await user.keyboard("{Backspace}");
    expect(within(dlg).getByLabelText("Title (optional)")).toHaveValue("📰".repeat(200));
    expect(within(dlg).getByRole("button", { name: "Options" })).toHaveAttribute("aria-expanded", "true");
    await user.clear(title);
    await user.clear(within(dlg).getByLabelText("Feed or website address"));
    await user.type(within(dlg).getByLabelText("Feed or website address"), "https://news.example/feed.xml");
    await user.click(within(dlg).getByRole("button", { name: "Add feed" }));
    const done = await screen.findByRole("dialog", { name: "Feed added" });
    expect(posts).toEqual([{ url: "https://news.example/feed.xml" }]);
    expect(await within(done).findByText("Daily News")).toBeInTheDocument();
  });

  it("says a feed already exists, and explains a failed discovery", async () => {
    base({
      "POST /api/feeds": (_u, init) => {
        const b = JSON.parse(String(init?.body)) as { url: string };
        return b.url.includes("dup")
          ? json({ status: "exists", feed: feedDetail() })
          : json({ error: "no_feed", message: "Kipple found a web page at that address, but the page does not link to a feed." }, 422);
      },
    });
    go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add feed" }));
    const dlg = await screen.findByRole("dialog", { name: "Add feed" });
    await user.type(within(dlg).getByLabelText("Feed or website address"), "https://nothing.test");
    await user.click(within(dlg).getByRole("button", { name: "Add feed" }));
    expect(await within(dlg).findByRole("alert")).toHaveTextContent("the page does not link to a feed");
    await user.clear(within(dlg).getByLabelText("Feed or website address"));
    expect(within(dlg).queryByRole("alert")).toBeNull();
    expect(within(dlg).getByLabelText("Feed or website address")).not.toHaveAttribute("aria-invalid", "true");
    await user.type(within(dlg).getByLabelText("Feed or website address"), "https://dup.test");
    await user.click(within(dlg).getByRole("button", { name: "Add feed" }));
    await screen.findByRole("dialog", { name: "You already have this feed" });
  });

  it("takes a bare site address, and offers the private-network switch after a refusal", async () => {
    const posts: Record<string, unknown>[] = [];
    base({
      "POST /api/feeds": (_u, init) => {
        const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
        posts.push(b);
        if (!b.allow_private_net)
          return json({ error: "private_address", message: 'That address is on a private network. Tick "Allow addresses on my own network" and add it again.' }, 400);
        return json({ status: "ok", feed: feedDetail({ title: "NAS" }), fetch: { outcome: "ok", new_items: 1 } });
      },
    });
    go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add feed" }));
    const dlg = await screen.findByRole("dialog", { name: "Add feed" });
    expect(within(dlg).queryByRole("checkbox", { name: /Allow addresses on my own network/ })).toBeNull();
    await user.type(within(dlg).getByLabelText("Feed or website address"), "nas.lan/feed");
    await user.click(within(dlg).getByRole("button", { name: "Add feed" }));
    expect(await within(dlg).findByRole("alert")).toHaveTextContent("private network");
    expect(posts[0]).toEqual({ url: "nas.lan/feed" });
    await user.click(within(dlg).getByRole("checkbox", { name: /Allow addresses on my own network/ }));
    await user.click(within(dlg).getByRole("button", { name: "Add feed" }));
    await screen.findByRole("dialog", { name: "Feed added" });
    expect(posts[1]).toEqual({ url: "nas.lan/feed", allow_private_net: true });
  });

  it.each(["feed:http://192.168.1.5/rss", "http:192.168.1.5/rss", "feed:https://nas.example/feed"])("offers the own-network option for %s, an address only the server can read", async (typed) => {
    const posts: Record<string, unknown>[] = [];
    base({
      "POST /api/feeds": (_u, init) => {
        const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
        posts.push(b);
        return b.allow_private_net ? json({ status: "ok", feed: feedDetail({ title: "NAS" }), fetch: { outcome: "ok", new_items: 1 } }) : json({ error: "private_address", message: "That address is on a private network." }, 400);
      },
    });
    go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add feed" }));
    const dlg = await screen.findByRole("dialog", { name: "Add feed" });
    await user.type(within(dlg).getByLabelText("Feed or website address"), typed);
    await user.click(within(dlg).getByRole("button", { name: "Add feed" }));
    await user.click(await within(dlg).findByRole("checkbox", { name: /Allow addresses on my own network/ }));
    await user.click(within(dlg).getByRole("button", { name: "Add feed" }));
    await screen.findByRole("dialog", { name: "Feed added" });
    expect(posts).toEqual([{ url: typed }, { url: typed, allow_private_net: true }]);
  });

  it("drops the own-network option when the address changes to another site, and keeps it for another page of the same one", async () => {
    const posts: Record<string, unknown>[] = [];
    base({
      "POST /api/feeds": (_u, init) => {
        const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
        posts.push(b);
        return String(b.url).startsWith("nas.example") ? json({ error: "private_address", message: "That address is on a private network." }, 400) : json({ error: "not_found", message: "No feed there." }, 400);
      },
    });
    go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add feed" }));
    const dlg = await screen.findByRole("dialog", { name: "Add feed" });
    const address = within(dlg).getByLabelText("Feed or website address");
    const option = () => within(dlg).queryByRole("checkbox", { name: /Allow addresses on my own network/ });
    const add = async () => {
      const n = posts.length;
      await user.click(within(dlg).getByRole("button", { name: "Add feed" }));
      await waitFor(() => expect(posts).toHaveLength(n + 1));
      await within(dlg).findByRole("alert");
    };
    await user.type(address, "http://192.168.1.5/feed");
    await user.click(option()!);
    await user.type(address, ".xml");
    expect(option()).toBeChecked();
    await add();
    expect(posts[0]).toEqual({ url: "http://192.168.1.5/feed.xml", allow_private_net: true });
    await user.clear(address);
    await user.type(address, "https://example.com/feed");
    expect(option()).toBeNull();
    await add();
    expect(posts[1]).toEqual({ url: "https://example.com/feed" });
    // An address still being typed does not lose the tick of the site it ends up on.
    await user.clear(address);
    await user.type(address, "http://192.168.1.5:99999/feed");
    expect(option()).toBeNull();
    await user.clear(address);
    await user.type(address, "http://192.168.1.5:8080/feed");
    expect(option()).toBeChecked();
    // Offered after a refusal, for that address only.
    await user.clear(address);
    await user.type(address, "nas.example/feed");
    await add();
    expect(option()).not.toBeChecked();
    await user.clear(address);
    await user.type(address, "https://example.com/feed");
    expect(option()).toBeNull();
  });

  it("explains each kind of failed add in plain words", () => {
    const err = (code: string, message?: string) => new ApiError(422, code, message ? { error: code, message } : { error: code });
    expect(addError(err("timeout"))).toBe("The site took too long to answer. Try again later.");
    expect(addError(err("unreachable", "the site answered HTTP 404 Not Found"))).toBe("The site answered HTTP 404 Not Found.");
    expect(addError(err("not_feed"))).toMatch(/doesn't answer with a feed/);
    expect(addError(err("feed_exists", "You already have this feed: My News in the folder Tech. The address you entered redirects to it."))).toBe(
      "You already have this feed: My News in the folder Tech. The address you entered redirects to it.",
    );
    expect(addError(err("feed_exists"))).toBe("You already have this feed. The address you entered leads to it.");
    expect(addError(err("invalid_url", "that is not a web address; enter a feed or site address such as https://example.com/feed"))).toBe(
      "That is not a web address; enter a feed or site address such as https://example.com/feed.",
    );
  });

  it("shows the first-run state when there are no feeds", async () => {
    mockFetch({
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [], counts: { unread: 0, starred: 0 } }),
      "GET /api/items": () => json(pageOf([])),
    });
    go("/l/unread");
    expect(await screen.findByRole("button", { name: "Add your first feed" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import feeds from a file (OPML)" })).toBeInTheDocument();
  });
});

describe("Feed editor", () => {
  it("changes the feed URL, sending only what changed", async () => {
    const { calls } = base({
      "GET /api/feeds/1": () => json(feedDetail()),
      "PATCH /api/feeds/1": (_u, init) => {
        const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return b.url === "https://example.com/dup" ? json({ error: "url_exists", message: "You already have this feed: Other Feed in the folder News. That address cannot be used for this feed too.", feed_id: "9" }, 409) : json(feedDetail({ url: b.url ?? "https://example.com/feed.xml" }));
      },
    });
    const { container } = go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.click(await screen.findByRole("button", { name: "Edit Example Feed" }));
    const dlg = await screen.findByRole("dialog", { name: "Edit feed" });
    const url = await within(dlg).findByLabelText("Feed address");
    expect(await axe(container)).toHaveNoViolations();
    await user.clear(url);
    await user.type(url, "https://example.com/dup");
    await user.click(within(dlg).getByRole("button", { name: "Save" }));
    expect(await within(dlg).findByText(/You already have this feed: Other Feed in the folder News/)).toBeInTheDocument();
    await user.clear(url);
    await user.type(url, "https://example.com/new.xml");
    await user.click(within(dlg).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit feed" })).toBeNull());
    const saves = calls.filter((c) => c.method === "PATCH").map(body);
    expect(saves[saves.length - 1]).toEqual({ url: "https://example.com/new.xml" });
    // Opening the editor is a GET, not a no-op PATCH: the first PATCH is the duplicate-URL attempt.
    expect(saves[0]).toEqual({ url: "https://example.com/dup" });
    expect(calls.some((c) => c.method === "GET" && c.url.pathname === "/api/feeds/1")).toBe(true);
  });

  it("keeps unsafe options behind a warned disclosure", async () => {
    base({ "GET /api/feeds/1": () => json(feedDetail()) });
    go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.click(await screen.findByRole("button", { name: "Edit Example Feed" }));
    const dlg = await screen.findByRole("dialog", { name: "Edit feed" });
    await within(dlg).findByLabelText("Feed address");
    expect(within(dlg).queryByRole("checkbox", { name: /invalid security certificate/ })).toBeNull();
    await user.click(within(dlg).getByRole("button", { name: "Unsafe options" }));
    expect(within(dlg).getByText(/weaken protections/)).toBeInTheDocument();
    expect(within(dlg).getByRole("checkbox", { name: /invalid security certificate/ })).not.toBeChecked();
  });

  it("confirms delete with the starred count and the delete-starred choice", async () => {
    const withStars = { ...bootstrap, feeds: [{ ...bootstrap.feeds[0], starred_count: 3 }] };
    const { calls } = mockFetch({
      "GET /api/bootstrap": () => json(withStars),
      "GET /api/feeds/1": () => json(feedDetail({ starred_count: 3 })),
      "DELETE /api/feeds/1": () => new Response(null, { status: 204 }),
    });
    go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.click(await screen.findByRole("button", { name: "Edit Example Feed" }));
    await user.click(await screen.findByRole("button", { name: "Delete feed" }));
    const dlg = await screen.findByRole("dialog", { name: "Delete Example Feed?" });
    // The editor reads the same copy as the Feeds screen's delete dialog, and follows the box.
    expect(within(dlg).getByText(deleteCopy(1, 3).starredWarning)).toBeInTheDocument();
    expect(within(dlg).getByText(deleteCopy(1, 3).starredHelp)).toBeInTheDocument();
    expect(within(dlg).getByText(deleteCopy(1, 3).consequence)).toBeInTheDocument();
    await user.click(within(dlg).getByRole("checkbox", { name: /Delete starred articles too/ }));
    expect(within(dlg).getByText(deleteCopy(1, 3, true).starredWarning)).toBeInTheDocument();
    expect(within(dlg).getByText(deleteCopy(1, 3, true).consequence)).toBeInTheDocument();
    await user.click(within(dlg).getByRole("button", { name: "Delete feed" }));
    await waitFor(() => expect(calls.some((c) => c.method === "DELETE" && c.url.searchParams.get("delete_starred") === "1")).toBe(true));
  });

  it("diffForm produces a minimal PATCH", () => {
    const d = feedDetail() as never;
    expect(diffForm(d, { title: "", url: "https://example.com/feed.xml", folder: "1", interval: "", retention: "", autoRead: "", text: "adapt", enabled: true, dedup: "auto", userAgent: "", auth: "", clearAuth: false, ignoreCache: false, noHttp2: false, insecureTls: false, privateNet: false, keepGrants: false })).toEqual({});
    expect(diffForm(d, { title: "Mine", url: "https://example.com/feed.xml", folder: "1", interval: "60", retention: "0", autoRead: "90", text: "web", enabled: false, dedup: "link", userAgent: "x", auth: "u:p", clearAuth: false, ignoreCache: true, noHttp2: true, insecureTls: true, privateNet: true, keepGrants: false })).toEqual({
      custom_title: "Mine",
      interval_minutes: 60,
      retention: 0,
      auto_read_days: 90,
      fulltext_mode: "web",
      enabled: false,
      dedup_mode: "link",
      user_agent: "x",
      http_auth: "u:p",
      ignore_http_cache: true,
      disable_http2: true,
      allow_insecure_tls: true,
      allow_private_net: true,
    });
  });

  it("diffForm sends the on/off flag to a server that names no full text choice", () => {
    const d = feedDetail({ fulltext_mode: undefined }) as never;
    expect(diffForm(d, { title: "", url: "https://example.com/feed.xml", folder: "1", interval: "", retention: "", autoRead: "", text: "web", enabled: true, dedup: "auto", userAgent: "", auth: "", clearAuth: false, ignoreCache: false, noHttp2: false, insecureTls: false, privateNet: false, keepGrants: false })).toEqual({ fulltext: true });
  });

  it("offers a server that names no full text choice only the two it can store, its off shown as Feed text", async () => {
    base({ "GET /api/feeds/1": () => json(feedDetail({ fulltext: false, fulltext_mode: undefined })) });
    go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.click(await screen.findByRole("button", { name: "Edit Example Feed" }));
    const group = await screen.findByRole("group", { name: "Full text" });
    expect(within(group).getByRole("radio", { name: "Feed text" })).toBeChecked();
    expect(within(group).queryByRole("radio", { name: "Automatic" })).toBeNull();
    expect(within(group).queryByText(/Automatic/)).toBeNull();
  });

  it("a new address keeps the unsafe options only when asked to, and says when the server turned them off", () => {
    const d = feedDetail({ allow_private_net: true, allow_insecure_tls: true }) as never;
    const base = { title: "", folder: "1", interval: "", retention: "", autoRead: "", text: "adapt" as const, enabled: true, dedup: "auto" as const, userAgent: "", auth: "", clearAuth: false, ignoreCache: false, noHttp2: false, insecureTls: true, privateNet: true };
    // Left to the server: kept on a move within the feed's site, cleared on a move to another site.
    expect(diffForm(d, { ...base, url: "http://nas.lan/feed", keepGrants: false })).toEqual({ url: "http://nas.lan/feed" });
    // Kept: both are sent as shown, so a URL-only edit of a LAN feed keeps its grant wherever it points.
    expect(diffForm(d, { ...base, url: "http://nas2/feed", keepGrants: true })).toEqual({ url: "http://nas2/feed", allow_insecure_tls: true, allow_private_net: true });
    expect(diffForm(d, { ...base, url: "http://nas2/feed", keepGrants: true, insecureTls: false })).toEqual({ url: "http://nas2/feed", allow_insecure_tls: false, allow_private_net: true });
    // Unchanged address: the keep switch sends nothing.
    expect(diffForm(d, { ...base, url: "https://example.com/feed.xml", keepGrants: true })).toEqual({});
    expect(grantNotice({ privateNet: true, insecureTls: false })).toBe("This feed can reach addresses on your own network. If the new address is on another site, that is turned off unless you keep it.");
    expect(grantNotice({ privateNet: true, insecureTls: true })).toMatch(/own network and accept an invalid security certificate\./);
    expect(grantsDropped({ privateNet: true, insecureTls: false }, { allow_private_net: false, allow_insecure_tls: false })).toBe(true);
    expect(grantsDropped({ privateNet: true, insecureTls: false }, { allow_private_net: true, allow_insecure_tls: false })).toBe(false);
    expect(savedAddressMessage({ has_http_auth: true }, { privateNet: false, insecureTls: false }, { enabled: true, allow_private_net: false, allow_insecure_tls: false, has_http_auth: false })).toBe(
      "Feed address updated. It is on another site or host, or has no secure connection, so its saved login was removed. Kipple is fetching it now.",
    );
    expect(savedAddressMessage({ has_http_auth: false }, { privateNet: false, insecureTls: false }, { enabled: true, allow_private_net: false, allow_insecure_tls: false, has_http_auth: false })).toBe("Feed address updated. Kipple is fetching it now.");
    // A paused feed is not fetched, whatever its address.
    expect(savedAddressMessage({ has_http_auth: false }, { privateNet: false, insecureTls: false }, { enabled: false, allow_private_net: false, allow_insecure_tls: false, has_http_auth: false })).toBe(
      "Feed address updated. The feed is paused, so Kipple fetches it once you resume it.",
    );
  });

  it("editing a granted feed's address offers Keep for the new address and sends the grant when it is on", async () => {
    const toast = vi.spyOn(toasts, "toast");
    const granted = feedDetail({ allow_private_net: true });
    const { calls } = base({
      "GET /api/feeds/1": () => json(granted),
      "PATCH /api/feeds/1": (_u, init) => {
        const b = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return json({ ...granted, url: b.url, allow_private_net: b.allow_private_net === true });
      },
    });
    go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.click(await screen.findByRole("button", { name: "Edit Example Feed" }));
    const dlg = await screen.findByRole("dialog", { name: "Edit feed" });
    const url = await within(dlg).findByLabelText("Feed address");
    expect(within(dlg).queryByRole("checkbox", { name: /Keep for the new address/ })).toBeNull();
    await user.clear(url);
    await user.type(url, "http://nas2/feed");
    expect(within(dlg).getByText(/This feed can reach addresses on your own network/)).toBeInTheDocument();
    await user.click(within(dlg).getByRole("checkbox", { name: /Keep for the new address/ }));
    await user.click(within(dlg).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit feed" })).toBeNull());
    expect(calls.filter((c) => c.method === "PATCH").map(body).at(-1)).toEqual({ url: "http://nas2/feed", allow_private_net: true, allow_insecure_tls: false });
    expect(toast).toHaveBeenLastCalledWith("Feed address updated. Kipple is fetching it now.");

    // Without Keep, a server that turned the grant off (another site) is reported, not silent.
    await user.click(await screen.findByRole("button", { name: "Edit Example Feed" }));
    const dlg2 = await screen.findByRole("dialog", { name: "Edit feed" });
    const url2 = await within(dlg2).findByLabelText("Feed address");
    await user.clear(url2);
    await user.type(url2, "https://elsewhere.example/feed");
    await user.click(within(dlg2).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit feed" })).toBeNull());
    expect(calls.filter((c) => c.method === "PATCH").map(body).at(-1)).toEqual({ url: "https://elsewhere.example/feed" });
    expect(toast).toHaveBeenLastCalledWith("Feed address updated. It is on another site, so its unsafe options were turned off. Kipple is fetching it now.");
    toast.mockRestore();
  });
});

describe("Folders and OPML", () => {
  it("creates a folder and reorders with buttons (no drag needed)", async () => {
    const two = { ...bootstrap, folders: [...bootstrap.folders, { id: "2", name: "Tech", position: 1, is_default: false, unread: 0 }] };
    const { calls } = mockFetch({
      "GET /api/bootstrap": () => json(two),
      "POST /api/folders": () => json({ id: "3", name: "Fun", position: 2, is_default: false, unread: 0 }),
      "POST /api/reorder": () => json({ changed_feeds: [], changed_folders: ["1", "2"] }),
    });
    go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.click(await screen.findByRole("button", { name: "Feed actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "New folder" }));
    await user.type(await screen.findByLabelText("Name"), "Fun");
    await user.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url.pathname === "/api/folders")).toBe(true));

    await user.click(screen.getByRole("button", { name: "Show move buttons" }));
    await user.click(await screen.findByRole("button", { name: "Move folder Tech up" }));
    await waitFor(() => expect(calls.filter((c) => c.url.pathname === "/api/reorder").map(body)).toEqual([{ folders: ["2", "1"] }]));
  });

  it("the Select help names the mouse shortcuts, and is empty on touch", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("pointer: fine"), media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }));
    mockFetch({ "GET /api/bootstrap": () => json(bootstrap) });
    go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Feed actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Select feeds" }));
    expect(await screen.findByText(/Shift-click selects a range/)).toBeInTheDocument();
    vi.unstubAllGlobals();
  });

  it("Enter in the New folder name creates the folder", async () => {
    const { calls } = mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "POST /api/folders": () => json({ id: "3", name: "Fun", position: 2, is_default: false, unread: 0 }),
    });
    go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Feed actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "New folder" }));
    await user.type(await screen.findByLabelText("Name"), "Fun{Enter}");
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url.pathname === "/api/folders")).toBe(true));
    // Esc on a dialog opened from the menu puts the focus back on the menu's button, not on the page.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(screen.getByRole("button", { name: "Feed actions" })).toHaveFocus());
    await user.click(screen.getByRole("button", { name: "Feed actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Select feeds" }));
    expect(screen.queryByText(/Shift-click/)).toBeNull();
  });

  it("Cancel on Folder settings leaves its layout, order and opening view alone", async () => {
    const two = { ...bootstrap, folders: [...bootstrap.folders, { id: "2", name: "Tech", position: 1, is_default: false, unread: 0 }] };
    mockFetch({ "GET /api/bootstrap": () => json(two) });
    go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Folder actions for Tech" }));
    await user.click(await screen.findByRole("menuitem", { name: "Folder settings" }));
    await user.selectOptions(await screen.findByLabelText("Opens in"), "all");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(devicePrefsStore.get().overrides.folder["2"]).toBeUndefined();
  });

  it("an import opened from the first-run button returns the focus to that button", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    mockFetch({ "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [] }) });
    go("/feeds");
    const user = userEvent.setup();
    const btn = await screen.findByRole("button", { name: "Import feeds from a file (OPML)" });
    await user.click(btn);
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await vi.advanceTimersByTimeAsync(150); // the focus retry runs for a moment
    expect(screen.getByRole("button", { name: "Import feeds from a file (OPML)" })).toHaveFocus();
  });

  it("with no feeds, a folder you made is still listed", async () => {
    const empty = { ...bootstrap, feeds: [], folders: [...bootstrap.folders, { id: "2", name: "Tech", position: 1, is_default: false, unread: 0 }] };
    mockFetch({ "GET /api/bootstrap": () => json(empty) });
    go("/feeds");
    expect(await screen.findByText("Tech")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Select" })).toBeNull(); // nothing to select
  });

  it("reorders a folder's feeds with one reorder call carrying the folder id", async () => {
    const two = { ...bootstrap, feeds: [bootstrap.feeds[0], { ...bootstrap.feeds[0], id: "2", title: "Second Feed" }] };
    const { calls } = mockFetch({
      "GET /api/bootstrap": () => json(two),
      "POST /api/reorder": () => json({ changed_feeds: ["1", "2"], changed_folders: [] }),
    });
    go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    await user.click(await screen.findByRole("button", { name: "Show move buttons" }));
    await user.click(await screen.findByRole("button", { name: "Move Second Feed up" }));
    await waitFor(() => expect(calls.filter((c) => c.url.pathname === "/api/reorder").map(body)).toEqual([{ feeds: [{ folder_id: "1", ids: ["2", "1"] }] }]));
  });

  it("imports OPML with the mark-older option and shows the summary", async () => {
    const { calls } = base({
      "POST /api/opml": () =>
        json({ folders_created: 2, feeds_added: 5, feeds_existing: [{ url: "https://a", feed_id: "1" }], folders_merged_case: [], memberships_dropped: [{ url: "https://b", kept: "News", dropped: ["Tech"] }], run_id: "7" }),
    });
    go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Feed actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Import feeds from a file (OPML)" }));
    const dlg = await screen.findByRole("dialog", { name: "Import feeds from a file (OPML)" });
    await user.upload(within(dlg).getByLabelText("OPML file"), new File(["<opml/>"], "feeds.opml", { type: "text/xml" }));
    await user.type(within(dlg).getByLabelText(/Mark older articles as read/), "7");
    await user.click(within(dlg).getByRole("button", { name: "Import" }));
    const done = await screen.findByRole("dialog", { name: "Import finished" });
    expect(within(done).getByText(/5 feeds added/)).toBeInTheDocument();
    expect(within(done).getByText("1 feed was already in Kipple and was left as it is")).toBeInTheDocument();
    expect(within(done).getByText("1 feed was listed in more than one folder. It stays in the first.")).toBeInTheDocument();
    const post = calls.find((c) => c.url.pathname === "/api/opml");
    expect(post?.url.searchParams.get("mark_read_older_than_days")).toBe("7");
  });

  describe("Start fresh on a large file", () => {
    const opml = (n: number) => `<opml><body>${Array.from({ length: n }, (_, i) => `<outline text="F${i}" xmlUrl="https://example.com/${i}.xml"/>`).join("")}</body></opml>`;
    const pick = async (n: number) => {
      const { calls } = base({ "POST /api/opml": () => json({ folders_created: 0, feeds_added: n, feeds_existing: [], folders_merged_case: [], memberships_dropped: [] }) });
      go("/feeds");
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Feed actions" }));
      await user.click(await screen.findByRole("menuitem", { name: "Import feeds from a file (OPML)" }));
      const dlg = await screen.findByRole("dialog", { name: "Import feeds from a file (OPML)" });
      await user.upload(within(dlg).getByLabelText("OPML file"), new File([opml(n)], "feeds.opml", { type: "text/xml" }));
      return { user, dlg, days: () => calls.find((c) => c.url.pathname === "/api/opml")?.url.searchParams.get("mark_read_older_than_days") ?? null };
    };

    it("offers it for a big file, leaves the field empty until pressed, then fills 7", async () => {
      const { user, dlg } = await pick(30);
      const days = within(dlg).getByLabelText(/Mark older articles as read/);
      const button = await within(dlg).findByRole("button", { name: "Start fresh: mark everything older than 7 days read" });
      expect(days).toHaveValue("");
      await user.click(button);
      expect(days).toHaveValue("7");
      expect(button).toHaveFocus();
    });

    it("does not offer it for a small file", async () => {
      const { dlg } = await pick(5);
      await waitFor(() => expect(within(dlg).getByRole("button", { name: "Import" })).toBeEnabled());
      expect(within(dlg).queryByRole("button", { name: /Start fresh/ })).toBeNull();
      expect(within(dlg).getByLabelText(/Mark older articles as read/)).toHaveValue("");
    });

    it("sends no days unless it was pressed, and 7 when it was", async () => {
      const first = await pick(30);
      await within(first.dlg).findByRole("button", { name: /Start fresh/ });
      await first.user.click(within(first.dlg).getByRole("button", { name: "Import" }));
      expect(await screen.findByRole("dialog", { name: "Import finished" })).toBeInTheDocument();
      expect(first.days()).toBeNull();
      cleanup();
      const second = await pick(30);
      await second.user.click(await within(second.dlg).findByRole("button", { name: /Start fresh/ }));
      await second.user.click(within(second.dlg).getByRole("button", { name: "Import" }));
      await screen.findByRole("dialog", { name: "Import finished" });
      expect(second.days()).toBe("7");
    });

    it("counts the feeds of a file", () => {
      expect(countOpmlFeeds(opml(0))).toBe(0);
      expect(countOpmlFeeds(opml(21))).toBe(21);
      expect(countOpmlFeeds('<opml><body><outline text="Folder"><outline xmlUrl="https://a/f"/></outline></body></opml>')).toBe(1);
    });

    it("counts outline elements, not text that only looks like one", () => {
      const doc = (body: string) => `<opml><body>${body}</body></opml>`;
      expect(countOpmlFeeds(doc('<!-- <outline xmlUrl="https://a/f"/> --><outline xmlUrl="https://b/f"/>'))).toBe(1);
      expect(countOpmlFeeds(doc('<outline text="x" xmlUrl=""/><outline text="y" title="xmlUrl=&quot;https://c/f&quot;"/>'))).toBe(0);
      expect(countOpmlFeeds(doc('<![CDATA[<outline xmlUrl="https://a/f"/>]]><outline text="x"/><outlineX xmlUrl="https://b/f"/>'))).toBe(0);
      expect(countOpmlFeeds(doc(`<outline text="a b" title="see xmlUrl='https://c/f'"/>`))).toBe(0);
    });

    it("counts a feed whatever the attribute order, quote style or spacing", () => {
      const doc = (body: string) => `<opml><body>${body}</body></opml>`;
      expect(countOpmlFeeds(doc("<outline xmlUrl='https://a/f' text='A'/>"))).toBe(1);
      expect(countOpmlFeeds(doc('<outline text="B" type="rss" xmlUrl = "https://b/f" htmlUrl="https://b/"/>'))).toBe(1);
      expect(countOpmlFeeds(doc(`<outline
  text="C"
  xmlUrl
=
'https://c/f'
/>`))).toBe(1);
      expect(countOpmlFeeds(doc('<outline xmlUrl="https://a/f"/><outline xmlUrl="https://a/f"/><outline XMLURL="https://x/f"/>'))).toBe(2);
    });

    it("counts in linear time: a huge token without an equals sign, and an unterminated comment or quote at the end", () => {
      const doc = (body: string) => `<opml><body>${body}</body></opml>`;
      const good = '<outline text="ok" xmlUrl="https://a/f"/>';
      const timed = (text: string) => {
        const t = performance.now();
        const n = countOpmlFeeds(text);
        return { n, ms: performance.now() - t };
      };
      const token = timed(doc(`<outline ${"a".repeat(1_000_000)}/>${good}`));
      expect(token.n).toBe(1);
      expect(token.ms).toBeLessThan(500);
      const many = good.repeat(20_000);
      const comment = timed(doc(`${many}<!-- ${"x".repeat(500_000)}`));
      expect(comment.n).toBe(20_000);
      expect(comment.ms).toBeLessThan(500);
      const quote = timed(doc(`${many}<outline text="a" xmlUrl="https://b/f${"y".repeat(500_000)}`));
      expect(quote.n).toBe(20_000);
      expect(quote.ms).toBeLessThan(500);
      expect(timed(doc(`<outline ${"= ".repeat(300_000)}/>${good}`)).ms).toBeLessThan(500);
    });

    it("a slower read of an earlier file does not overwrite the newer one", async () => {
      base();
      go("/feeds");
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Feed actions" }));
      await user.click(await screen.findByRole("menuitem", { name: "Import feeds from a file (OPML)" }));
      const dlg = await screen.findByRole("dialog", { name: "Import feeds from a file (OPML)" });
      const small = new File([opml(5)], "a.opml", { type: "text/xml" });
      const text = small.text.bind(small);
      let release = async () => {};
      let started = false;
      small.text = () => new Promise<string>((resolve) => { started = true; release = () => text().then(resolve); });
      const field = within(dlg).getByLabelText("OPML file");
      await user.upload(field, small);
      await user.upload(field, new File([opml(30)], "b.opml", { type: "text/xml" }));
      await within(dlg).findByRole("button", { name: /Start fresh/ });
      expect(started).toBe(true); // the earlier file's read began before the newer pick, and is still waiting
      // Finish it, then one more macrotask so everything chained on that read (the count and the state update) has run.
      await act(async () => {
        await release();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
      // Had the earlier file's 5 feeds been applied, the suggestion (offered for the 30-feed file) would be gone.
      expect(within(dlg).getByRole("button", { name: /Start fresh/ })).toBeInTheDocument();
    });

    it("Start fresh does nothing while an import is running", async () => {
      let finish = () => {};
      const gate = new Promise<void>((resolve) => { finish = resolve; });
      base({ "POST /api/opml": async () => { await gate; return json({ folders_created: 0, feeds_added: 30, feeds_existing: [], folders_merged_case: [], memberships_dropped: [] }); } });
      go("/feeds");
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Feed actions" }));
      await user.click(await screen.findByRole("menuitem", { name: "Import feeds from a file (OPML)" }));
      const dlg = await screen.findByRole("dialog", { name: "Import feeds from a file (OPML)" });
      await user.upload(within(dlg).getByLabelText("OPML file"), new File([opml(30)], "feeds.opml", { type: "text/xml" }));
      const fresh = await within(dlg).findByRole("button", { name: /Start fresh/ });
      await user.click(within(dlg).getByRole("button", { name: "Import" }));
      await within(dlg).findByRole("button", { name: "Importing" });
      expect(fresh).toHaveAttribute("aria-disabled", "true");
      await user.click(fresh);
      expect(within(dlg).getByLabelText(/Mark older articles as read/)).toHaveValue("");
      finish();
      await screen.findByRole("dialog", { name: "Import finished" });
    });
  });

  it("the import summary lists skipped feeds and settings that were not applied", async () => {
    base({
      "POST /api/opml": () =>
        json({
          folders_created: 0, feeds_added: 1, feeds_listed_twice: 2, feeds_existing: [], memberships_dropped: [],
          folders_merged_case: [{ kept: "News", merged: "news" }],
          skipped: [{ url: "ftp://bad", reason: "not a valid http(s) URL" }],
          invalid_attrs: ["https://x/feed: kipple:interval must be a number"],
          ignored_attrs: ["https://y/feed: kipple:allow_insecure_tls"],
        }),
    });
    go("/feeds");
    const user = userEvent.setup({ applyAccept: false });
    await user.click(await screen.findByRole("button", { name: "Feed actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Import feeds from a file (OPML)" }));
    const dlg = await screen.findByRole("dialog", { name: "Import feeds from a file (OPML)" });
    await user.upload(within(dlg).getByLabelText("OPML file"), new File(["<opml/>"], "feeds.opml", { type: "text/xml" }));
    await user.click(within(dlg).getByRole("button", { name: "Import" }));
    const done = await screen.findByRole("dialog", { name: "Import finished" });
    expect(within(done).getByText(/1 feed was skipped/)).toBeInTheDocument();
    const lines = within(done).getAllByRole("listitem").map((li) => li.textContent);
    expect(lines).toContain("ftp://bad: not a valid http(s) URL");
    expect(lines).toContain("https://y/feed: the file skipped certificate checks; Kipple checks them");
    expect(within(done).getByText(/kipple:interval must be a number/)).toBeInTheDocument();
    expect(within(done).getByText(/news into News/)).toBeInTheDocument();
    expect(lines).toContain("2 feeds were listed again under the same address; the repeats were left out");
  });

  it("the import summary offers one button that allows my own network for every feed that needs it", async () => {
    const patched: { id: string; body: unknown }[] = [];
    base({
      "POST /api/opml": () =>
        json({
          folders_created: 0, feeds_added: 2, feeds_existing: [], folders_merged_case: [], memberships_dropped: [],
          feeds_private: [{ url: "http://10.0.0.5/a", feed_id: 11, reason: "private_address", enabled: true }, { url: "http://nas.lan/b", feed_id: 12, reason: "lan_name", enabled: true }],
        }),
      "PATCH /api/feeds/11": (_u, init) => (patched.push({ id: "11", body: JSON.parse(String(init?.body)) }), json({ ...feedDetail(), id: "11", allow_private_net: true })),
      "PATCH /api/feeds/12": (_u, init) => (patched.push({ id: "12", body: JSON.parse(String(init?.body)) }), json({ ...feedDetail(), id: "12", allow_private_net: true })),
    });
    go("/feeds");
    const user = userEvent.setup({ applyAccept: false });
    await user.click(await screen.findByRole("button", { name: "Feed actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Import feeds from a file (OPML)" }));
    const dlg = await screen.findByRole("dialog", { name: "Import feeds from a file (OPML)" });
    await user.upload(within(dlg).getByLabelText("OPML file"), new File(["<opml/>"], "feeds.opml", { type: "text/xml" }));
    await user.click(within(dlg).getByRole("button", { name: "Import" }));
    const done = await screen.findByRole("dialog", { name: "Import finished" });
    expect(within(done).getByText("2 feeds are on your own network")).toBeInTheDocument();
    expect(within(done).getByText("http://10.0.0.5/a")).toBeInTheDocument();
    await user.click(within(done).getByRole("button", { name: "Allow my own network for these 2 feeds" }));
    expect(await within(done).findByText(/Allowed for all 2 feeds/)).toBeInTheDocument();
    expect(patched).toEqual([
      { id: "11", body: { allow_private_net: true, expected_url: "http://10.0.0.5/a" } },
      { id: "12", body: { allow_private_net: true, expected_url: "http://nas.lan/b" } },
    ]);
  });

  it("a feed that is gone or has another address is named and not offered again; a network error is retried", async () => {
    let calls13 = 0;
    const seen: string[] = [];
    base({
      "POST /api/opml": () =>
        json({
          folders_created: 0, feeds_added: 4, feeds_existing: [], folders_merged_case: [], memberships_dropped: [],
          feeds_private: [
            { url: "http://10.0.0.5/a", feed_id: 11, reason: "private_address", enabled: true },
            { url: "http://nas.lan/b", feed_id: 12, reason: "lan_name", enabled: true },
            { url: "http://nas.lan/c", feed_id: 13, reason: "lan_name", enabled: true },
            { url: "http://nas.lan/d", feed_id: 14, reason: "lan_name", enabled: false },
          ],
        }),
      "PATCH /api/feeds/11": () => (seen.push("11"), json({ error: "url_changed", message: "moved" }, 409)),
      "PATCH /api/feeds/12": () => (seen.push("12"), json({ error: "not_found", message: "gone" }, 404)),
      "PATCH /api/feeds/13": () => (seen.push("13"), ++calls13 === 1 ? json({ error: "server", message: "boom" }, 500) : json({ ...feedDetail(), id: "13", allow_private_net: true })),
      "PATCH /api/feeds/14": () => (seen.push("14"), json({ ...feedDetail(), id: "14", allow_private_net: true })),
    });
    go("/feeds");
    const user = userEvent.setup({ applyAccept: false });
    await user.click(await screen.findByRole("button", { name: "Feed actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Import feeds from a file (OPML)" }));
    const dlg = await screen.findByRole("dialog", { name: "Import feeds from a file (OPML)" });
    await user.upload(within(dlg).getByLabelText("OPML file"), new File(["<opml/>"], "feeds.opml", { type: "text/xml" }));
    await user.click(within(dlg).getByRole("button", { name: "Import" }));
    const done = await screen.findByRole("dialog", { name: "Import finished" });
    await user.click(within(done).getByRole("button", { name: "Allow my own network for these 4 feeds" }));
    // 11 changed and 12 is gone: named, not offered again. 13 hit a server error: it and the rest wait for another go.
    expect(await within(done).findByText(/Not changed: http:[/][/]10[.]0[.]0[.]5[/]a now has another address; http:[/][/]nas[.]lan[/]b is gone/)).toBeInTheDocument();
    await user.click(within(done).getByRole("button", { name: "Try the rest again" }));
    expect(await within(done).findByRole("status")).toHaveTextContent("Allowed for 2 of 4 feeds. Kipple is fetching it now. One is turned off, so Kipple fetches it once you turn it on.");
    expect(within(done).queryByRole("button", { name: /again/ })).toBeNull();
    expect(seen).toEqual(["11", "12", "13", "13", "14"]);
  });

  it("a public name that only the file asked to reach my network gets its own line and no bulk button", async () => {
    base({
      "POST /api/opml": () =>
        json({
          folders_created: 0, feeds_added: 1, feeds_existing: [], folders_merged_case: [], memberships_dropped: [],
          feeds_private: [],
          ignored_attrs: ["http://evil.example.com/d: kipple:allow_private_net"],
        }),
    });
    go("/feeds");
    const user = userEvent.setup({ applyAccept: false });
    await user.click(await screen.findByRole("button", { name: "Feed actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Import feeds from a file (OPML)" }));
    const dlg = await screen.findByRole("dialog", { name: "Import feeds from a file (OPML)" });
    await user.upload(within(dlg).getByLabelText("OPML file"), new File(["<opml/>"], "feeds.opml", { type: "text/xml" }));
    await user.click(within(dlg).getByRole("button", { name: "Import" }));
    const done = await screen.findByRole("dialog", { name: "Import finished" });
    expect(within(done).queryByText(/on your own network/)).toBeNull();
    expect(within(done).queryByRole("button", { name: /Allow my own network/ })).toBeNull();
    expect(within(done).getAllByRole("listitem").map((li) => li.textContent)).toContain("http://evil.example.com/d: the file asked to reach your own network; Kipple didn't allow it. Allow it in the feed's settings if you trust it");
  });

  it("does not restrict the picker to types iOS may not know, and checks the file itself", async () => {
    const { calls } = base({ "POST /api/opml": () => json({ folders_created: 0, feeds_added: 1, feeds_existing: [], folders_merged_case: [], memberships_dropped: [] }) });
    go("/feeds");
    // A real browser treats */* as anything; user-event does not, so it is told not to filter.
    const user = userEvent.setup({ applyAccept: false });
    await user.click(await screen.findByRole("button", { name: "Feed actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Import feeds from a file (OPML)" }));
    const dlg = await screen.findByRole("dialog", { name: "Import feeds from a file (OPML)" });
    const pick = within(dlg).getByLabelText("OPML file");
    expect(pick.getAttribute("accept")).toContain("*/*");
    // Not OPML at all: a clear message, and Import stays off.
    await user.upload(pick, new File(["just some notes"], "notes.txt", { type: "text/plain" }));
    expect(await within(dlg).findByText(/doesn.t look like an OPML file/)).toBeInTheDocument();
    expect(within(dlg).getByRole("button", { name: "Import" })).toBeDisabled();
    // No extension but XML inside (iOS Files can hand over such a name): accepted.
    await user.upload(pick, new File(['<?xml version="1.0"?><opml version="2.0"/>'], "subscriptions", { type: "" }));
    await waitFor(() => expect(within(dlg).getByRole("button", { name: "Import" })).toBeEnabled());
    expect(within(dlg).queryByText(/doesn.t look like an OPML file/)).toBeNull();
    await user.click(within(dlg).getByRole("button", { name: "Import" }));
    await screen.findByRole("dialog", { name: "Import finished" });
    expect(calls.some((c) => c.url.pathname === "/api/opml")).toBe(true);
  });

  it("links OPML export as a plain download, and says what the file is called", async () => {
    const toast = vi.spyOn(toasts, "toast");
    base();
    go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Feed actions" }));
    const item = await screen.findByRole("menuitem", { name: "Export feeds to a file (OPML)" });
    expect(item).toHaveAttribute("href", "/api/opml");
    await user.click(item);
    // The browser saves the file without a word, so the note is the only sign that something happened.
    expect(toast).toHaveBeenCalledWith("Downloading your feeds as kipple.opml");
    toast.mockRestore();
  });

  it("Edit and Done are one button, so the keyboard focus stays on it as the mode changes", async () => {
    base();
    go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    expect(screen.getByRole("button", { name: "Done editing" })).toHaveFocus();
    // Add feed is out of the header until Done.
    expect(screen.queryByRole("button", { name: "Add feed" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Done editing" }));
    expect(screen.getByRole("button", { name: "Edit" })).toHaveFocus();
    expect(screen.getByRole("button", { name: "Add feed" })).toBeInTheDocument();
  });

  it("the edit help names the gesture of the main pointer: hold and drag on touch, drag with a mouse", async () => {
    const pointer = (fine: boolean) =>
      vi.stubGlobal("matchMedia", (query: string) => ({ matches: fine && query.includes("pointer: fine"), media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }));
    pointer(false);
    base();
    const touch = go("/feeds");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    expect(await screen.findByText(/^Hold and drag to reorder, or use the move buttons\. Changes save as you drop\./)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show move buttons" })).toBeInTheDocument();
    touch.unmount();
    pointer(true);
    go("/feeds");
    await user.click(await screen.findByRole("button", { name: "Edit" }));
    expect(await screen.findByText(/^Drag to reorder\. Changes save as you drop\./)).toBeInTheDocument();
    expect(screen.queryByText(/Hold and drag/)).toBeNull();
  });

  it("a folder with nothing in it says Empty where a folder with feeds shows its unread count", async () => {
    mockFetch({ "GET /api/bootstrap": () => json({ ...bootstrap, folders: [...bootstrap.folders, { id: "2", name: "Tech", position: 1, is_default: false, unread: 0 }] }) });
    go("/feeds");
    expect(await screen.findByRole("link", { name: /Tech/ })).toHaveTextContent("Empty");
    expect(screen.getByRole("link", { name: /News/ })).not.toHaveTextContent("Empty");
  });
});

const HEALTH: HealthResponse = {
  feeds: [
    { id: "1", title: "Zed Blog", url: "https://zed.test/feed", url_original: null, status: "ok", redirect_pending: false, notices: [], enabled: true, disabled_reason: null, last_success_at: 1000, last_fetch_at: 1000, last_error_at: null, last_error_class: null, last_error: null, last_status: 200, consecutive_failures: 0, current_delay_s: 1800, next_fetch_at: 5000, redirect_to: null, redirect_kind: null, redirect_count: 0, redirect_owner: null, last_new_items_at: 1000, trimmed_unread_count: 0, trimmed_unread_since: null, host_throttled_until: null },
    { id: "2", title: "NPR", url: "https://npr.test/feed", url_original: null, status: "failing", redirect_pending: false, notices: [], enabled: true, disabled_reason: null, last_success_at: 500, last_fetch_at: 900, last_error_at: 900, last_error_class: "http", last_error: "HTTP 404", last_status: 404, consecutive_failures: 20, current_delay_s: 86400, next_fetch_at: 90000, redirect_to: null, redirect_kind: null, redirect_count: 0, redirect_owner: null, last_new_items_at: null, trimmed_unread_count: 0, trimmed_unread_since: null, host_throttled_until: null },
    { id: "3", title: "Moved Site", url: "http://old.test/feed", url_original: null, status: "redirecting", redirect_pending: true, notices: ["moved permanently (301) to https://new.test/feed"], enabled: true, disabled_reason: null, last_success_at: 800, last_fetch_at: 900, last_error_at: null, last_error_class: null, last_error: null, last_status: 301, consecutive_failures: 0, current_delay_s: 1800, next_fetch_at: 4000, redirect_to: "https://new.test/feed", redirect_kind: "permanent", redirect_count: 1, redirect_owner: null, last_new_items_at: 800, trimmed_unread_count: 4, trimmed_unread_since: 100, host_throttled_until: null },
  ],
  reader_last_seen_at: null,
  snapshot: { last_at: null, last_error: "disk full" },
  clock: { ahead_s: 600 },
  db: { db_bytes: 1000, wal_bytes: 0, backup_bytes: 0, imgcache_bytes: 0 },
  unread_total: 10,
};

describe("Feed health", () => {
  it("sorts worst first, filters, and uses plain-English statuses", () => {
    expect(healthSort(HEALTH.feeds, "status", 1).map((f) => f.title)).toEqual(["NPR", "Moved Site", "Zed Blog"]);
    expect(healthSort(HEALTH.feeds, "title", 1).map((f) => f.title)).toEqual(["Moved Site", "NPR", "Zed Blog"]);
    expect(healthFilter(HEALTH.feeds, "attention", "").map((f) => f.title)).toEqual(["NPR"]);
    expect(healthFilter(HEALTH.feeds, "redirects", "").map((f) => f.title)).toEqual(["Moved Site"]);
    expect(healthFilter(HEALTH.feeds, "all", "zed").map((f) => f.title)).toEqual(["Zed Blog"]);
  });

  it("offers a one-tap Update to new URL, shows warnings, and opens the fetch log", async () => {
    const { calls } = base({
      "GET /api/health/feeds": () => json(HEALTH),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: HEALTH_BOOTSTRAP_FEEDS }),
      "PATCH /api/feeds/3": () => json(feedDetail({ url: "https://new.test/feed" })),
      "GET /api/health/feeds/2/log": () => json({ log: [{ id: "55", trigger: "schedule", started_at: 900, duration_ms: 120, outcome: "error", http_status: 404, error_class: "http", error: "HTTP 404", new_items: 0, updated_items: 0, trimmed_items: 0, first_item_id: null, last_item_id: null, bytes: null, final_url: null, note: null, keep: false }] }),
    });
    const { container } = go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    expect(await screen.findByText(/last automatic database snapshot failed: disk full/)).toBeInTheDocument();
    expect(screen.getByText(/clock is about 10 minutes ahead/)).toBeInTheDocument();
    expect(screen.getByText("Failing")).toBeInTheDocument();
    expect(screen.getByText("Moved")).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();

    await user.click(screen.getByRole("button", { name: "Update to new URL" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH" && c.url.pathname === "/api/feeds/3" && body(c).url === "https://new.test/feed")).toBe(true));

    await user.click(screen.getByRole("button", { name: "Actions for NPR" }));
    await user.click(await screen.findByRole("menuitem", { name: "Fetch log" }));
    const dlg = await screen.findByRole("dialog", { name: "Fetch log for NPR" });
    expect(await within(dlg).findByText("The site says this feed isn't there.", { selector: "p.break-words" })).toBeInTheDocument();
  });

  it("says which feed a redirecting address already belongs to, with no update button", async () => {
    base({
      "GET /api/health/feeds": () => json({ ...HEALTH, feeds: HEALTH.feeds.map((f) => (f.id === "3" ? { ...f, redirect_owner: "Zed Blog" } : f)) }),
    });
    go("/health");
    expect(await screen.findByText(/which you already have\./)).toBeInTheDocument();
    expect(screen.getByText("Zed Blog", { selector: "span.font-semibold" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update to new URL" })).toBeNull();
    expect(screen.getByRole("button", { name: "Delete this feed" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Keep both" })).toBeInTheDocument();
  });

  it("Keep both stores the choice and Delete this feed opens the delete confirmation", async () => {
    let kept = 0;
    base({
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [...bootstrap.feeds, { ...bootstrap.feeds[0], id: "3", title: "Moved Site" }] }),
      "GET /api/health/feeds": () => json({ ...HEALTH, feeds: HEALTH.feeds.map((f) => (f.id === "3" ? { ...f, redirect_owner: "Zed Blog" } : f)) }),
      "POST /api/feeds/3/redirect/keep": () => {
        kept++;
        return new Response(null, { status: 204 });
      },
    });
    go("/health");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Keep both" }));
    await waitFor(() => expect(kept).toBe(1));
    await user.click(screen.getByRole("button", { name: "Delete this feed" }));
    const dlg = await screen.findByRole("dialog", { name: "Delete Moved Site?" });
    // The title names the one feed: no list repeats it.
    expect(within(dlg).queryByRole("list", { name: "Feeds to delete" })).toBeNull();
  });

  it("Keep both on a card whose redirect is no longer pending says so and refreshes the list", async () => {
    let fetches = 0;
    base({
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [...bootstrap.feeds, { ...bootstrap.feeds[0], id: "3", title: "Moved Site" }] }),
      "GET /api/health/feeds": () => {
        fetches++;
        return json({ ...HEALTH, feeds: HEALTH.feeds.map((f) => (f.id === "3" ? { ...f, redirect_owner: "Zed Blog" } : f)) });
      },
      "POST /api/feeds/3/redirect/keep": () => json({ error: "no_redirect", message: "nothing to keep" }, 409),
    });
    go("/health");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Keep both" }));
    expect((await screen.findAllByText("That redirect is no longer pending.")).length).toBeGreaterThan(0);
    await waitFor(() => expect(fetches).toBeGreaterThan(1));
  });

  it("Delete this feed says so, rather than opening an empty dialog, when the feed is not in the loaded list", async () => {
    base({
      "GET /api/health/feeds": () => json({ ...HEALTH, feeds: HEALTH.feeds.map((f) => (f.id === "3" ? { ...f, redirect_owner: "Zed Blog" } : f)) }),
    });
    go("/health");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Delete this feed" }));
    // The toast is announced as well as shown, so the text can be on the page more than once.
    expect((await screen.findAllByText("Your feeds are still loading. Try again in a moment.")).length).toBeGreaterThan(0);
    expect(screen.queryByRole("dialog", { name: /^Delete / })).toBeNull();
  });

  it("names a fetch's outcome in words", async () => {
    base({
      "GET /api/health/feeds": () => json(HEALTH),
      "GET /api/health/feeds/1/log": () => json({ log: [{ id: "9", trigger: "schedule", started_at: 900, duration_ms: 10, outcome: "not_modified", http_status: 304, error_class: null, error: null, new_items: 0, updated_items: 0, trimmed_items: 0, first_item_id: null, last_item_id: null, bytes: null, final_url: null, note: null, keep: false }] }),
    });
    go("/health");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Actions for Zed Blog" }));
    await user.click(await screen.findByRole("menuitem", { name: "Fetch log" }));
    const dlg = await screen.findByRole("dialog", { name: "Fetch log for Zed Blog" });
    expect(await within(dlg).findByText("Not modified")).toBeInTheDocument();
    expect(within(dlg).queryByText("not_modified")).toBeNull();
  });

  it("on a phone the sort has a direction button, and Done is labelled while selecting", async () => {
    base({ "GET /api/health/feeds": () => json(HEALTH) });
    go("/health");
    const user = userEvent.setup();
    await screen.findByText("Zed Blog");
    await user.click(screen.getByRole("button", { name: /^Sort ascending/ }));
    expect(screen.getByRole("button", { name: /^Sort descending/ })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Select" }));
    expect(screen.getByRole("button", { name: "Done" })).toHaveTextContent("Done");
  });

  it("says when a sync app last called, the same for every app, and nothing before one has", async () => {
    base({ "GET /api/health/feeds": () => json({ ...HEALTH, reader_last_seen_at: Math.floor(Date.now() / 1000) - 300 }) });
    go("/health");
    expect(await screen.findByText(/A sync app was last seen 5 minutes ago/)).toBeInTheDocument();
  });

  it("never says a sync app will be seen in the future when the browser clock is behind the server's", async () => {
    base({ "GET /api/health/feeds": () => json({ ...HEALTH, reader_last_seen_at: Math.floor(Date.now() / 1000) + 600 }) });
    go("/health");
    expect(await screen.findByText(/A sync app was last seen just now/)).toBeInTheDocument();
    expect(screen.queryByText(/sync app was last seen (in |any moment)/i)).toBeNull();
  });

  it("names no sync app when none has called", async () => {
    base({ "GET /api/health/feeds": () => json(HEALTH) });
    go("/health");
    await screen.findByRole("heading", { name: "Feed health" });
    expect(await screen.findByText(/of 3 feeds/)).toBeInTheDocument();
    expect(screen.queryByText(/sync app/i)).toBeNull();
  });

  it("Mark this fetch read also marks the loaded article lists stale, not just the counts", async () => {
    const { calls } = base({
      "GET /api/health/feeds": () => json(HEALTH),
      "GET /api/health/feeds/1/log": () => json({ log: [{ id: "77", trigger: "schedule", started_at: 900, duration_ms: 120, outcome: "ok", http_status: 200, error_class: null, error: null, new_items: 1437, updated_items: 1002, trimmed_items: 2001, first_item_id: "1001", last_item_id: "1002", bytes: null, final_url: null, note: null, keep: false }] }),
      "POST /api/feeds/1/mark-fetch-read": () => json({ changed: 2 }),
    });
    const client = makeQueryClient({ retry: false });
    client.setQueryData(["items", "unread"], { pages: [pageOf([card(1), card(2)])], pageParams: [undefined] });
    window.history.replaceState({ idx: 0 }, "", "/health");
    render(<App client={client} />);
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    await user.click(await screen.findByRole("button", { name: "Actions for Zed Blog" }));
    await user.click(await screen.findByRole("menuitem", { name: "Fetch log" }));
    const dlg = await screen.findByRole("dialog", { name: "Fetch log for Zed Blog" });
    expect(await within(dlg).findByText("HTTP 200 · 1,437 new · 1,002 updated · 2,001 trimmed · 120 ms")).toBeInTheDocument();
    expect(client.getQueryState(["items", "unread"])?.isInvalidated).toBe(false);
    await user.click(await within(dlg).findByRole("button", { name: "Mark this fetch read" }));
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url.pathname === "/api/feeds/1/mark-fetch-read")).toBe(true));
    await waitFor(() => expect(client.getQueryState(["items", "unread"])?.isInvalidated).toBe(true));
  });

  // Health's own rows come from HealthFeed (a diagnostics shape); the bulk dialogs need the real Feed, matched
  // by id from the bootstrap. This mirrors HEALTH's ids and titles so both fixtures agree.
  const HEALTH_BOOTSTRAP_FEEDS = HEALTH.feeds.map((f) => ({
    id: f.id,
    folder_id: "1",
    title: f.title,
    site_url: f.url,
    icon: null,
    unread: 0,
    status: f.status,
    fulltext: false,
    retention: null,
    interval_minutes: null,
    is_archive: false,
    starred_count: 0,
  }));

  it("a feed's menu is the shared feed menu with the screen's own items in one group before Delete feed", async () => {
    base({
      "GET /api/health/feeds": () => json({ ...HEALTH, feeds: [HEALTH.feeds[2]!, { ...HEALTH.feeds[0]!, status: "disabled", enabled: false }] }),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: HEALTH_BOOTSTRAP_FEEDS.map((f) => (f.id === "1" ? { ...f, status: "disabled" } : f)) }),
    });
    go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    await user.click(await screen.findByRole("button", { name: "Actions for Moved Site" }));
    const menu = await screen.findByRole("menu");
    const names = within(menu).getAllByRole("menuitem").map((i) => i.textContent);
    expect(names).toEqual(["Edit feed", "Refresh now", "Open website", "Move to folder", "Fetch log", "Pause this feed", "Reset trimmed-unread count", "Delete feed"]);
    expect(within(menu).getAllByRole("separator")).toHaveLength(2);
    await user.keyboard("{Escape}");
    // A paused feed offers no Refresh now (the server answers 409) and Resume in place of Pause.
    await user.click(await screen.findByRole("button", { name: "Actions for Zed Blog" }));
    const paused = within(await screen.findByRole("menu")).getAllByRole("menuitem").map((i) => i.textContent);
    expect(paused).toEqual(["Edit feed", "Open website", "Move to folder", "Fetch log", "Resume this feed", "Delete feed"]);
  });

  it("each of the screen's own menu items sends its request, and Edit feed opens the editor", async () => {
    const { calls } = base({
      "GET /api/health/feeds": () => json({ ...HEALTH, feeds: [HEALTH.feeds[2]!] }),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: HEALTH_BOOTSTRAP_FEEDS }),
      "PATCH /api/feeds/3": () => json(feedDetail({ id: "3", enabled: false })),
      "POST /api/feeds/3/trimmed-unread/reset": () => json({ ok: true }),
      "GET /api/feeds/3": () => json(feedDetail({ id: "3", title: "Moved Site" })),
    });
    go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    const open = async () => user.click(await screen.findByRole("button", { name: "Actions for Moved Site" }));
    await open();
    await user.click(await screen.findByRole("menuitem", { name: "Pause this feed" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "PATCH" && c.url.pathname === "/api/feeds/3").map(body)).toEqual([{ enabled: false }]));
    await open();
    await user.click(await screen.findByRole("menuitem", { name: "Reset trimmed-unread count" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "POST" && c.url.pathname === "/api/feeds/3/trimmed-unread/reset")).toHaveLength(1));
    await open();
    await user.click(await screen.findByRole("menuitem", { name: "Edit feed" }));
    expect(await screen.findByRole("dialog", { name: "Edit feed" })).toBeInTheDocument();
  });

  it("a feed's menu still has the screen's own items while the bootstrap has no such feed", async () => {
    const { calls } = base({
      "GET /api/health/feeds": () => json({ ...HEALTH, feeds: [HEALTH.feeds[2]!] }),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [] }),
      "PATCH /api/feeds/3": () => json(feedDetail({ id: "3", enabled: false })),
      "POST /api/feeds/3/trimmed-unread/reset": () => json({ ok: true }),
    });
    go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    await user.click(await screen.findByRole("button", { name: "Actions for Moved Site" }));
    const names = within(await screen.findByRole("menu")).getAllByRole("menuitem").map((i) => i.textContent);
    expect(names).toEqual(["Refresh now", "Fetch log", "Pause this feed", "Reset trimmed-unread count"]);
    await user.click(await screen.findByRole("menuitem", { name: "Pause this feed" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "PATCH" && c.url.pathname === "/api/feeds/3").map(body)).toEqual([{ enabled: false }]));
  });

  it("Delete feed in a feed's menu asks first, names the outcome and deletes the feed (#1006)", async () => {
    const { calls } = base({
      "GET /api/health/feeds": () => json(HEALTH),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: HEALTH_BOOTSTRAP_FEEDS }),
      "POST /api/feeds/delete": (_u: URL, init?: RequestInit) => json({ deleted: JSON.parse(String(init?.body)).ids.length }),
    });
    go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    await user.click(await screen.findByRole("button", { name: "Actions for NPR" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete feed" }));
    const dlg = await screen.findByRole("dialog", { name: "Delete NPR?" });
    expect(calls.some((c) => c.url.pathname === "/api/feeds/delete")).toBe(false);
    await user.click(within(dlg).getByRole("button", { name: "Delete feed" }));
    await waitFor(() => expect(calls.filter((c) => c.url.pathname === "/api/feeds/delete").map((c) => JSON.parse(String(c.init?.body)).ids)).toEqual([["2"]]));
  });

  it("selects feeds and bulk-deletes them in one call; a failed call keeps the dialog open to try again", async () => {
    const { calls } = base({
      "GET /api/health/feeds": () => json(HEALTH),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: HEALTH_BOOTSTRAP_FEEDS }),
      "POST /api/feeds/delete": () => json({ error: "server_error", message: "boom" }, 500),
    });
    go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("checkbox", { name: "Select Zed Blog" }));
    await user.click(screen.getByRole("checkbox", { name: "Select NPR" }));
    expect(screen.getByText("2 selected")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Delete" }));
    const dlg = await screen.findByRole("dialog", { name: "Delete 2 feeds?" });
    await user.click(within(dlg).getByRole("button", { name: "Delete 2 feeds" }));
    expect(await within(dlg).findByRole("button", { name: "Try again" })).toBeEnabled();
    expect(calls.filter((c) => c.method === "POST" && c.url.pathname === "/api/feeds/delete").map((c) => JSON.parse(String(c.init?.body)).ids)).toEqual([["1", "2"]]);
  });

  it("a search that hides ticked feeds drops them from the count and from what a bulk action touches", async () => {
    const { calls } = base({
      "GET /api/health/feeds": () => json(HEALTH),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: HEALTH_BOOTSTRAP_FEEDS }),
      "POST /api/feeds/delete": (_u: URL, init?: RequestInit) => json({ deleted: JSON.parse(String(init?.body)).ids.length }),
    });
    go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("button", { name: "Select all" }));
    expect(screen.getByText("3 selected")).toBeInTheDocument();
    // Only Zed Blog is still on screen: the two hidden feeds stay ticked underneath, but must not be counted or deleted.
    await user.type(screen.getByRole("searchbox", { name: "Search feeds" }), "zed");
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Delete" }));
    const dlg = await screen.findByRole("dialog", { name: "Delete Zed Blog?" });
    await user.click(within(dlg).getByRole("button", { name: "Delete feed" }));
    await waitFor(() => expect(calls.some((c) => c.url.pathname === "/api/feeds/delete")).toBe(true));
    expect(calls.filter((c) => c.url.pathname === "/api/feeds/delete").map((c) => JSON.parse(String(c.init?.body)).ids)).toEqual([["1"]]);
  });

  it("after a bulk Delete Select mode ends and a feed ticked but hidden by the search is not left ticked (#96)", async () => {
    base({
      "GET /api/health/feeds": () => json(HEALTH),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: HEALTH_BOOTSTRAP_FEEDS }),
      "POST /api/feeds/delete": (_u: URL, init?: RequestInit) => json({ deleted: JSON.parse(String(init?.body)).ids.length }),
    });
    go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("checkbox", { name: "Select NPR" }));
    await user.type(screen.getByRole("searchbox", { name: "Search feeds" }), "zed");
    await user.click(screen.getByRole("checkbox", { name: "Select Zed Blog" }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    const dlg = await screen.findByRole("dialog", { name: "Delete Zed Blog?" });
    await user.click(within(dlg).getByRole("button", { name: "Delete feed" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // Same as Turn on/off: Select mode is over, so no selection bar is left for the toast to cover.
    expect(screen.getByRole("button", { name: "Select" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Selected feeds" })).toBeNull();
    await user.clear(screen.getByRole("searchbox", { name: "Search feeds" }));
    await user.click(screen.getByRole("button", { name: "Select" }));
    expect(screen.getByText("0 selected")).toBeInTheDocument();
  });

  it("bulk pauses feeds, then Done clears the selection", async () => {
    const { calls } = base({
      "GET /api/health/feeds": () => json(HEALTH),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: HEALTH_BOOTSTRAP_FEEDS }),
      "PATCH /api/feeds/1": () => json({ ...feedDetail(), enabled: false }),
      "PATCH /api/feeds/2": () => json({ ...feedDetail(), enabled: false }),
      "PATCH /api/feeds/3": () => json({ ...feedDetail(), enabled: false }),
    });
    go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("button", { name: "Select all" }));
    expect(screen.getByText("3 selected")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Pause" }));
    const dlg = await screen.findByRole("dialog", { name: "Pause 3 feeds?" });
    await user.click(within(dlg).getByRole("button", { name: "Pause 3 feeds" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls.filter((c) => c.method === "PATCH").map((c) => c.url.pathname).sort()).toEqual(["/api/feeds/1", "/api/feeds/2", "/api/feeds/3"]);
    // Turning off a feed exits selection: Select is back to its starting state.
    expect(screen.getByRole("button", { name: "Select" })).toBeInTheDocument();
  });

  it("retries the selected feeds one by one and says how many still fail", async () => {
    const toast = vi.spyOn(toasts, "toast");
    const { calls } = base({
      "GET /api/health/feeds": () => json(HEALTH),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: HEALTH_BOOTSTRAP_FEEDS }),
      "POST /api/feeds/1/refresh": () => json({ outcome: "ok", new_items: 0 }),
      "POST /api/feeds/2/refresh": () => json({ outcome: "failed", error_class: "http", error: "HTTP 404" }),
      "POST /api/feeds/3/refresh": () => json({ outcome: "ok", new_items: 1 }),
    });
    go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("button", { name: "Select all" }));
    await user.click(screen.getByRole("button", { name: "Retry now" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Retried 3 feeds. 1 still can't be fetched."));
    expect(calls.filter((c) => c.method === "POST").map((c) => c.url.pathname).sort()).toEqual(["/api/feeds/1/refresh", "/api/feeds/2/refresh", "/api/feeds/3/refresh"]);
    toast.mockRestore();
  });

  it("a paused feed that is ticked is skipped, and the note says so", async () => {
    const toast = vi.spyOn(toasts, "toast");
    const { calls } = base({
      "GET /api/health/feeds": () => json({ ...HEALTH, feeds: HEALTH.feeds.map((f) => (f.id === "3" ? { ...f, enabled: false } : f)) }),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: HEALTH_BOOTSTRAP_FEEDS }),
      "POST /api/feeds/1/refresh": () => json({ outcome: "ok", new_items: 0 }),
      "POST /api/feeds/2/refresh": () => json({ outcome: "ok", new_items: 0 }),
    });
    go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("button", { name: "Select all" }));
    await user.click(screen.getByRole("button", { name: "Retry now" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Retried 2 feeds. 1 paused feed skipped."));
    expect(calls.filter((c) => c.method === "POST").map((c) => c.url.pathname).sort()).toEqual(["/api/feeds/1/refresh", "/api/feeds/2/refresh"]);
    toast.mockRestore();
  });

  it.each([
    ["one of three", [1, 2, 3], "Retried 2 feeds. 1 deleted feed skipped."],
    ["the only one", [2], "1 deleted feed skipped."],
  ])("a feed deleted elsewhere during the run is not one that still fails: %s", async (_what, ticked, said) => {
    const toast = vi.spyOn(toasts, "toast");
    base({
      "GET /api/health/feeds": () => json({ ...HEALTH, feeds: HEALTH.feeds.filter((f) => ticked.includes(Number(f.id))) }),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: HEALTH_BOOTSTRAP_FEEDS }),
      "POST /api/feeds/1/refresh": () => json({ outcome: "ok", new_items: 0 }),
      "POST /api/feeds/2/refresh": () => json({ error: "not_found" }, 404),
      "POST /api/feeds/3/refresh": () => json({ outcome: "ok", new_items: 0 }),
    });
    go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("button", { name: "Select all" }));
    await user.click(screen.getByRole("button", { name: "Retry now" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(said));
    toast.mockRestore();
  });

  it("a feed paused elsewhere during the run is skipped, and the run goes on", async () => {
    const toast = vi.spyOn(toasts, "toast");
    const { calls } = base({
      "GET /api/health/feeds": () => json(HEALTH),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: HEALTH_BOOTSTRAP_FEEDS }),
      "POST /api/feeds/1/refresh": () => json({ outcome: "ok", new_items: 0 }),
      "POST /api/feeds/2/refresh": () => json({ error: "disabled", message: "the feed is disabled; enable it first" }, 409),
      "POST /api/feeds/3/refresh": () => json({ outcome: "ok", new_items: 0 }),
    });
    go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("button", { name: "Select all" }));
    await user.click(screen.getByRole("button", { name: "Retry now" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Retried 2 feeds. 1 paused feed skipped."));
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(3);
    toast.mockRestore();
  });

  it("an error that is not a feed's own outcome (Kipple down, session expired) ends the run and is not counted as a failed feed", async () => {
    const toast = vi.spyOn(toasts, "toast");
    const { calls } = base({
      "GET /api/health/feeds": () => json(HEALTH),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: HEALTH_BOOTSTRAP_FEEDS }),
      "POST /api/feeds/1/refresh": () => json({ error: "server_error", message: "boom" }, 500),
      "POST /api/feeds/2/refresh": () => json({ outcome: "ok", new_items: 0 }),
      "POST /api/feeds/3/refresh": () => json({ outcome: "ok", new_items: 0 }),
    });
    go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("button", { name: "Select all" }));
    await user.click(screen.getByRole("button", { name: "Retry now" }));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    const [text, tone] = toast.mock.calls[0]!;
    expect(tone).toBe("error");
    expect(text).toMatch(/^Couldn't retry the other 3 feeds\./);
    expect(text).not.toContain("still can't be fetched");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    toast.mockRestore();
  });

  it("leaving the screen stops the run: no more feeds are fetched and no toast follows", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const toast = vi.spyOn(toasts, "toast");
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => (release = r));
    const { calls } = base({
      "GET /api/health/feeds": () => json(HEALTH),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: HEALTH_BOOTSTRAP_FEEDS }),
      "POST /api/feeds/1/refresh": async () => {
        await held;
        return json({ outcome: "ok", new_items: 0 });
      },
    });
    const view = go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("button", { name: "Select all" }));
    await user.click(screen.getByRole("button", { name: "Retry now" }));
    await screen.findByText("Retrying 1 of 3");
    view.unmount();
    release();
    await waitFor(() => expect(calls.filter((c) => c.method === "POST")).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(50);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(toast).not.toHaveBeenCalled();
    toast.mockRestore();
  });

  it("after Stop the bar says Stopping and the button is off", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => (release = r));
    base({
      "GET /api/health/feeds": () => json(HEALTH),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: HEALTH_BOOTSTRAP_FEEDS }),
      "POST /api/feeds/1/refresh": async () => {
        await held;
        return json({ outcome: "ok", new_items: 0 });
      },
    });
    go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("button", { name: "Select all" }));
    await user.click(screen.getByRole("button", { name: "Retry now" }));
    await user.click(await screen.findByRole("button", { name: "Stop" }));
    expect(screen.getByRole("button", { name: "Stopping" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByText(/^Retrying \d of/)).not.toBeInTheDocument();
    release();
    expect(await screen.findByRole("button", { name: "Retry now" })).toBeEnabled();
  });

  it("a refresh the server answers with pending is still fetching, not a success, and the button is busy meanwhile", async () => {
    const toast = vi.spyOn(toasts, "toast");
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => (release = r));
    base({
      "GET /api/health/feeds": () => json(HEALTH),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: HEALTH_BOOTSTRAP_FEEDS }),
      "POST /api/feeds/1/refresh": async () => {
        await held;
        return json({ pending: true }, 202);
      },
      "POST /api/feeds/2/refresh": () => json({ outcome: "ok", new_items: 0 }),
      "POST /api/feeds/3/refresh": () => json({ outcome: "ok", new_items: 0 }),
    });
    go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("button", { name: "Select all" }));
    await user.click(screen.getByRole("button", { name: "Retry now" }));
    expect(await screen.findByText("Retrying 1 of 3")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();
    release();
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Retried 3 feeds. 1 still fetching."));
    expect(await screen.findByRole("button", { name: "Retry now" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled();
    toast.mockRestore();
  });

  it("a request that never reaches Kipple ends the run and is not counted as a failed feed", async () => {
    const toast = vi.spyOn(toasts, "toast");
    const { calls } = base({
      "GET /api/health/feeds": () => json(HEALTH),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: HEALTH_BOOTSTRAP_FEEDS }),
      "POST /api/feeds/1/refresh": () => json({ outcome: "ok", new_items: 0 }),
      "POST /api/feeds/2/refresh": () => {
        throw new TypeError("Failed to fetch");
      },
    });
    go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("button", { name: "Select all" }));
    await user.click(screen.getByRole("button", { name: "Retry now" }));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    const [text, tone] = toast.mock.calls[0]!;
    expect(tone).toBe("error");
    expect(text).toMatch(/^Couldn't retry the other 2 feeds\./);
    expect(text).toContain("Retried 1 of 3 feeds.");
    expect(text).not.toContain("still can't be fetched");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
    toast.mockRestore();
  });

  it("Stop ends the run after the feed in flight", async () => {
    const toast = vi.spyOn(toasts, "toast");
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => (release = r));
    const { calls } = base({
      "GET /api/health/feeds": () => json(HEALTH),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: HEALTH_BOOTSTRAP_FEEDS }),
      "POST /api/feeds/1/refresh": async () => {
        await held;
        return json({ outcome: "ok", new_items: 0 });
      },
    });
    go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("button", { name: "Select all" }));
    await user.click(screen.getByRole("button", { name: "Retry now" }));
    await user.click(await screen.findByRole("button", { name: "Stop" }));
    release();
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Stopped. Retried 1 of 3 feeds."));
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
    toast.mockRestore();
  });

  it("with only paused feeds ticked, Retry now is off and says why", async () => {
    base({
      "GET /api/health/feeds": () => json({ ...HEALTH, feeds: HEALTH.feeds.map((f) => ({ ...f, enabled: false })) }),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: HEALTH_BOOTSTRAP_FEEDS }),
    });
    go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("button", { name: "Select all" }));
    expect(screen.getByRole("button", { name: "Retry now" })).toBeDisabled();
    expect(screen.getByText("Paused feeds are not retried. Resume them first.")).toBeInTheDocument();
  });

  it("with no feeds, Feed health offers to add one instead of an empty table", async () => {
    base({
      "GET /api/health/feeds": () => json({ ...HEALTH, feeds: [] }),
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [] }),
    });
    go("/health");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Feed health" });
    expect(await screen.findByRole("heading", { name: "Add a feed first" })).toBeInTheDocument();
    expect(screen.queryByRole("searchbox", { name: "Search feeds" })).toBeNull();
    // Nothing to tick, so no Select (and no "0 selected" bar over "Add a feed first").
    expect(screen.queryByRole("button", { name: "Select" })).toBeNull();
    expect(screen.queryByText("0 selected")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Add a feed" }));
    expect(await screen.findByRole("dialog", { name: "Add feed" })).toBeInTheDocument();
  });
});

describe("Account and backup", () => {
  it("shows the sync address and username with Copy, and a generated app password once", async () => {
    const { calls } = base({ "POST /api/account/api-password": () => json({ api_password: "maple river lantern 42" }) });
    go("/settings/account");
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    expect(await screen.findByTestId("sync-address")).toHaveTextContent("/api/greader.php");
    expect(screen.getByTestId("sync-username")).toHaveTextContent("dev");
    await user.click(await screen.findByRole("button", { name: "Generate new app password" }));
    const dlg = await screen.findByRole("dialog", { name: "Generate a new app password" });
    await user.type(within(dlg).getByLabelText("Your web password"), "old passphrase");
    await user.click(within(dlg).getByRole("button", { name: "Generate" }));
    const shown = await screen.findByRole("dialog", { name: "Your new app password" });
    expect(within(shown).getByTestId("api-password")).toHaveTextContent("maple river lantern 42");
    await user.click(within(shown).getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith("maple river lantern 42");
    expect(body(calls.find((c) => c.url.pathname === "/api/account/api-password") as never)).toEqual({ current: "old passphrase", generate: true });
    await user.click(within(shown).getByRole("button", { name: "Done" }));
    expect(screen.queryByText("maple river lantern 42")).toBeNull();
  });

  it("a failed copy of the app password is told beside the password, and goes once it is copied", async () => {
    base({ "POST /api/account/api-password": () => json({ api_password: "maple river lantern 42" }) });
    go("/settings/account");
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("no clipboard"));
    await user.click(await screen.findByRole("button", { name: "Generate new app password" }));
    await user.type(await screen.findByLabelText("Your web password"), "old passphrase{Enter}");
    const shown = await screen.findByRole("dialog", { name: "Your new app password" });
    await user.click(within(shown).getByRole("button", { name: "Copy" }));
    expect(await within(shown).findByRole("alert")).toHaveTextContent("Couldn't copy. Copy the password above by hand before you close this.");
    expect(document.getSelection()?.toString()).toBe("maple river lantern 42");
    expect(screen.queryByText("Couldn't copy.", { exact: false, selector: "[data-testid=toast-region] *" })).toBeNull();
    writeText.mockResolvedValue(undefined);
    await user.click(within(shown).getByRole("button", { name: "Copy" }));
    expect(await within(shown).findByRole("button", { name: "Copied" })).toBeInTheDocument();
    expect(within(shown).queryByRole("alert")).toBeNull();
    // A later copy that fails takes the word Copied back.
    writeText.mockRejectedValue(new Error("no clipboard"));
    await user.click(within(shown).getByRole("button", { name: "Copied" }));
    expect(await within(shown).findByRole("alert")).toBeInTheDocument();
    expect(within(shown).getByRole("button", { name: "Copy" })).toBeInTheDocument();
  });

  it("changes the password with inline validation", async () => {
    const { calls } = base({ "POST /api/account/password": () => json({ error: "bad_password" }, 403) });
    go("/settings/account");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Change web password" }));
    const dlg = await screen.findByRole("dialog", { name: "Change web password" });
    await user.type(within(dlg).getByLabelText("Current password"), "old");
    await user.type(within(dlg).getByLabelText("New password"), "abc");
    expect(within(dlg).getByText("Use at least 8 characters.")).toBeInTheDocument();
    expect(within(dlg).getByRole("button", { name: "Change password" })).toBeDisabled();
    await user.type(within(dlg).getByLabelText("New password"), "defgh");
    await user.click(within(dlg).getByRole("button", { name: "Change password" }));
    expect(await within(dlg).findByRole("alert")).toHaveTextContent("That web password isn't right.");
    expect(calls.some((c) => c.url.pathname === "/api/account/password")).toBe(true);
  });

  it("says busy, not locked out, when the password check could not get its turn", async () => {
    base({ "POST /api/account/password": () => json({ error: "busy" }, 503, { "Retry-After": "5" }) });
    go("/settings/account");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Change web password" }));
    const dlg = await screen.findByRole("dialog", { name: "Change web password" });
    await user.type(within(dlg).getByLabelText("Current password"), "old");
    await user.type(within(dlg).getByLabelText("New password"), "abcdefgh");
    await user.click(within(dlg).getByRole("button", { name: "Change password" }));
    expect(await within(dlg).findByRole("alert")).toHaveTextContent("Sign-in is paused for about 5 seconds: Kipple is busy, or there were several wrong passwords from this address. A correct password is refused until then.");
  });

  /** Opens the export dialog and confirms it with the web password. */
  async function confirmExport(user = userEvent.setup(), password = "my web password") {
    await user.click(await screen.findByRole("button", { name: "Export backup" }));
    const ask = await screen.findByRole("dialog", { name: "Export backup" });
    expect(within(ask).getByRole("button", { name: "Export" })).toBeDisabled();
    await user.type(within(ask).getByLabelText("Your web password"), password);
    await user.click(within(ask).getByRole("button", { name: "Export" }));
    return ask;
  }

  it("asks for the web password before an export and sends it", async () => {
    const { calls } = base({ "POST /api/backup": () => json({ error: "bad_password" }, 403) });
    go("/settings/account");
    const user = userEvent.setup();
    const ask = await confirmExport(user, "wrong one");
    expect(await within(ask).findByRole("alert")).toHaveTextContent("That web password isn't right.");
    expect(body(calls.find((c) => c.url.pathname === "/api/backup") as never)).toEqual({ current: "wrong one" });
    // The dialog stays open for another try, with nothing downloaded.
    expect(screen.queryByRole("dialog", { name: "Download backup" })).toBeNull();
    await user.click(within(ask).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Export backup" })).toBeNull());
  });

  it("confirms an export with its warning and contents, then offers the download link", async () => {
    const { calls } = base({
      "POST /api/backup": () =>
        json({
          token: "t",
          url: "/api/backup/t",
          filename: "kipple-backup-20260925-101500.zip",
          bytes: 5_000_000,
          expires_at: 0,
          expires_in: 300,
          warning: "This file contains your password hashes and secrets. Keep it private.",
          contents: { kipple_version: "0.2.0", schema_version: 6, created_at: "2026-09-25T10:15:00Z", feeds: 120, items: 30000, starred: 42, db_bytes: 4_000_000 },
        }),
    });
    go("/settings/account");
    await confirmExport();
    const dlg = await screen.findByRole("dialog", { name: "Download backup" });
    expect(body(calls.find((c) => c.url.pathname === "/api/backup") as never)).toEqual({ current: "my web password" });
    expect(within(dlg).getByText(/password hashes and secrets/)).toBeInTheDocument();
    expect(within(dlg).getByText(/30,000 \(42 starred\)/)).toBeInTheDocument();
    // The manifest stamps created_at as RFC 3339 text, not Unix seconds (#92).
    expect(within(dlg).getByText("Made").nextElementSibling).toHaveTextContent(/2026/);
    expect(dlg).not.toHaveTextContent("Invalid Date");
    const link = within(dlg).getByRole("link", { name: /kipple-backup-20260925-101500\.zip/ });
    expect(link).toHaveAttribute("href", "/api/backup/t");
    // The password step's controls are gone: focus moves to the download link, not to the page.
    await waitFor(() => expect(link).toHaveFocus());
  });

  it("closes the download and says so once its link has run out", async () => {
    const answer = { token: "t", url: "/api/backup/t", filename: "kipple-backup-x.zip", bytes: 10, expires_at: 0, expires_in: 60, warning: "Keep it private.", contents: { kipple_version: "1", schema_version: 1, created_at: "2026-09-25T10:15:00Z", feeds: 1200, items: 30000, starred: 1042, db_bytes: 5 } };
    const { calls } = base({ "POST /api/backup": () => json(answer) });
    go("/settings/account");
    const user = userEvent.setup();
    await confirmExport(user);
    // The server says how long is left, which is less than the whole five minutes when the export was ready earlier.
    expect(await screen.findByRole("dialog", { name: "Download backup" })).toHaveTextContent("expires in 1 minute.");
    const made = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => made + 57_000); // a press at the last moment would come too late
    expect(await screen.findByText("The download link has expired. Export again.", undefined, { timeout: 3000 })).toBeInTheDocument();
    vi.mocked(Date.now).mockRestore();
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(screen.getByRole("button", { name: "Export backup" })).toHaveFocus());
    await confirmExport(user);
    expect(screen.queryByText("The download link has expired. Export again.")).toBeNull();
    expect(await screen.findByRole("link", { name: /kipple-backup/ })).toBeInTheDocument();
    expect(calls.filter((c) => c.url.pathname === "/api/backup")).toHaveLength(2);
  });

  it("keeps focus on Export while the backup builds, and Cancel stops following the job", async () => {
    const { calls } = base({
      "POST /api/backup": () => json({ job_id: "j9", status: "building" }, 202),
      "GET /api/backup/jobs/j9": () => json({ status: "building" }),
    });
    go("/settings/account");
    const user = userEvent.setup();
    const ask = await confirmExport(user);
    const btn = within(ask).getByRole("button", { name: "Preparing backup" });
    expect(btn).toHaveAttribute("aria-disabled", "true");
    expect(btn).not.toBeDisabled();
    expect(btn).toHaveFocus();
    const post = calls.find((c) => c.url.pathname === "/api/backup");
    expect(post?.init?.signal?.aborted).toBe(false);
    await user.click(within(ask).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Export backup" })).toBeNull());
    expect(post?.init?.signal?.aborted).toBe(true);
  });

  it("waits for a background export job, then shows the same confirmation", async () => {
    let polls = 0;
    base({
      "POST /api/backup": () => json({ job_id: "j1", status: "building" }, 202),
      "GET /api/backup/jobs/j1": () => {
        polls += 1;
        return polls < 2
          ? json({ status: "building" })
          : json({ status: "ready", token: "t2", url: "/api/backup/t2", filename: "kipple-backup-x.zip", bytes: 10, expires_at: 0, expires_in: 300, warning: "Keep it private.", contents: { kipple_version: "1", schema_version: 1, created_at: "2026-09-25T10:15:00Z", feeds: 1, items: 2, starred: 0, db_bytes: 5 } });
      },
    });
    const { exportBackup } = await import("@/api/admin");
    const info = await exportBackup({ intervalMs: 1 });
    expect(info.url).toBe("/api/backup/t2");
    expect(polls).toBe(2);
  });

  it("maps a failed export job to the disk-space message", async () => {
    base({
      "POST /api/backup": () => json({ job_id: "j2", status: "building" }, 202),
      "GET /api/backup/jobs/j2": () => json({ status: "failed", error: "no_space", message: "low" }),
    });
    const { exportBackup } = await import("@/api/admin");
    await expect(exportBackup({ intervalMs: 1 })).rejects.toMatchObject({ status: 507, code: "no_space" });
  });

  it.each([
    [409, { error: "busy", retry_after: 30, message: "busy" }, /busy with a database snapshot.*30 seconds/],
    [507, { error: "no_space", message: "x" }, /enough free disk space/],
    [413, { error: "too_large" }, /larger than 4 GiB/],
  ])("explains backup error %s", async (status, payload, re) => {
    base({ "POST /api/backup": () => json(payload, status as number) });
    go("/settings/account");
    await confirmExport();
    await waitFor(() => expect(screen.getAllByRole("alert").some((a) => re.test(a.textContent ?? ""))).toBe(true));
  });
});
