import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import App, { makeQueryClient } from "@/App";
import { authStore } from "@/api/client";
import { initialLive, liveStore } from "@/api/events";
import type { SettingMeta } from "@/api/admin";
import type { About } from "@/api/about";
import { DEFAULT_PREFS, prefsStore } from "@/lib/prefs";
import { DEFAULT_THEME_SETTINGS } from "@/theme/settings";
import { themeStore } from "@/theme/theme";
import { bootstrap, card, json, mockFetch, pageOf } from "@/test/mockApi";
import { SETTINGS_GROUPS, groupById, type SettingsGroupId } from "./settingsGroups";
import { allEntries } from "./settingsIndex";
import { searchSettings } from "./settingsIndex/search";
import { SERVER_GROUP_PAGE } from "./settingsIndex/server";

// The coverage test for the Settings index. Every control on a Settings page sits inside a SettingAnchor (or is a row of
// the person's own data, marked data-search-skip); every anchor has an entry in the index; every entry has its anchor
// on its page; and every server setting is found by its label. A new setting that is not registered fails here.

class NoES {
  addEventListener() {}
  close() {}
}

const meta = (m: Partial<SettingMeta> & Pick<SettingMeta, "key" | "kind" | "group" | "label">): SettingMeta => ({
  value: null,
  default: null,
  description: `About ${m.label}`,
  surface: "settings",
  ...m,
});

/** One setting for each server group a page draws, and the four address and access fields (the proxy ones set, so their disclosure starts open). */
const SETTINGS: SettingMeta[] = [
  meta({ key: "links.strip_tracking", kind: "bool", group: "reading", label: "Remove tracking from links", value: true, default: true }),
  meta({ key: "x.refresh_note", kind: "bool", group: "sync", label: "Check feeds in the background", value: true, default: true }),
  meta({ key: "x.keep_note", kind: "bool", group: "library", label: "Keep a safety copy", value: true, default: true }),
  meta({ key: "x.picture_note", kind: "bool", group: "images", label: "Resize pictures", value: true, default: true }),
  meta({ key: "stats.enabled", kind: "bool", group: "stats", label: "Record my reading", value: true, default: true }),
  meta({ key: "stats.week_start", kind: "enum", group: "stats", label: "First day of the week", value: "sunday", default: "sunday", options: [{ value: "sunday", label: "Sunday" }, { value: "monday", label: "Monday" }] }),
  meta({ key: "tz", kind: "text", group: "account", label: "Time zone", value: "America/New_York", default: "America/New_York" }),
  meta({ key: "greader.icon_urls", kind: "bool", group: "advanced", label: "Send feed icons to sync apps", value: true, default: true }),
  // The server settings Settings, Advanced draws (an enum and an int; the old environment variables are settings now).
  meta({ key: "server.log_level", kind: "enum", group: "advanced", label: "Log detail", value: "info", default: "info", options: [{ value: "debug", label: "Debug" }, { value: "info", label: "Info" }, { value: "warn", label: "Warnings" }, { value: "error", label: "Errors only" }] }),
  meta({ key: "server.fetch_workers", kind: "int", group: "advanced", label: "Feeds fetched at once", value: 4, default: 4, min: 1, max: 32, step: 1 }),
  meta({ key: "server.public_url", kind: "text", group: "connection", label: "Public address", value: "", default: "" }),
  meta({ key: "security.allowed_hosts", kind: "json", group: "connection", label: "Other names for this server", value: ["nas.local"], default: [] }),
  meta({ key: "security.trusted_proxies", kind: "json", group: "connection", label: "Proxy addresses", value: ["192.0.2.10"], default: [] }),
  meta({ key: "security.cloudflare_access", kind: "json", group: "connection", label: "Cloudflare Access", value: { team_domain: "team.cloudflareaccess.com", aud: "abc" }, default: {} }),
  // Not drawn on a Settings page: a device default, a hidden one and a reader-menu one.
  meta({ key: "ui.font_body", kind: "enum", group: "reading", label: "Reading font", scope: "device" }),
  meta({ key: "x.hidden", kind: "bool", group: "advanced", label: "A hidden setting", surface: "hidden" }),
];

const ABOUT: About = {
  version: "v2.0.0",
  commit: "0123456789abcdef0123456789abcdef01234567",
  build_date: "2026-10-01T12:00:00Z",
  go_version: "go1.27.0",
  os_arch: "linux/amd64",
  schema_version: 25,
  schema_latest: 25,
  sqlite_version: "3.50.0",
  started_at: "2026-10-01T13:00:00Z",
  uptime_s: 7200,
  data_dir_writable: true,
  tz: "America/New_York",
  auth_mode: "password",
  access_enabled: true,
  public_url_set: false,
  web_build: "dev",
  legacy_env: [],
};

const DEVICES = [
  { id: "me", name: "Laptop", current: true, user_agent: "", client: "", created_at: 1_700_000_000, last_seen_at: 1_700_000_000, overrides: 0 },
  { id: "phone", name: "Phone", current: false, user_agent: "", client: "", created_at: 1_700_000_000, last_seen_at: 1_700_000_000, overrides: 2 },
];

function routes() {
  return mockFetch({
    "GET /api/bootstrap": () => json(bootstrap),
    "GET /api/items": () => json(pageOf([card(1)])),
    "GET /api/settings": () => json({ settings: SETTINGS, values: Object.fromEntries(SETTINGS.map((s) => [s.key, s.value])) }),
    "GET /api/about": () => json(ABOUT),
    "GET /api/filters": () =>
      json({ filters: [{ id: "f1", name: "Mute sports", enabled: true, kind: "words", fields: ["title"], terms: ["sport"], action: "mute", scope: {}, hits: 0 }] }),
    "GET /api/devices": () => json({ devices: DEVICES }),
    "GET /api/auth/me": () => json({ username: "dev", password_set: true, access_enabled: true, access_email: "me@example.com" }),
  });
}

beforeEach(() => {
  authStore.set("unknown");
  liveStore.set(initialLive);
  prefsStore.set({ ...DEFAULT_PREFS, listen: true });
  themeStore.set({ ...DEFAULT_THEME_SETTINGS });
  vi.stubGlobal("EventSource", NoES);
  // Voices exist, so the Listen switch shows its voice and speed too.
  vi.stubGlobal("speechSynthesis", { getVoices: () => [], addEventListener() {}, removeEventListener() {}, speaking: false, cancel() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** The page of one group, once nothing on it is still loading. */
async function pageOf1(group: SettingsGroupId): Promise<HTMLElement> {
  routes();
  window.history.replaceState({ idx: 0 }, "", `/settings/${group}`);
  render(<App client={makeQueryClient({ retry: false })} />);
  await screen.findByRole("heading", { level: 1, name: groupById(group)!.label });
  const main = screen.getByRole("main");
  await waitFor(() => {
    expect(main.querySelector("[data-skeleton], [aria-busy='true']")).toBeNull();
    expect(main.querySelector("[data-setting-anchor]")).not.toBeNull();
  });
  // The groups with server rows or devices wait for them.
  if (group === "account") await screen.findByRole("button", { name: "Remove web password" });
  if (group === "filters") await screen.findByRole("list", { name: "Your filters" });
  if (group === "about") await screen.findByRole("button", { name: "Copy debug info" });
  if (group === "advanced") await waitFor(() => expect(main.querySelector('[id="setting-server.security.cloudflare_access"]')).not.toBeNull());
  return main;
}

const CONTROLS = "input:not([type=hidden]), select, textarea, button, a[href], [role=switch], [role=radio]";

describe("the Settings index covers every page", () => {
  for (const { id: group } of SETTINGS_GROUPS) {
    it(`${group}: every control is in an anchor, every anchor is indexed and every entry has its anchor`, async () => {
      const main = await pageOf1(group);
      const entries = allEntries(SETTINGS);
      const byId = new Map(entries.map((e) => [e.id, e]));

      // (a) A control outside any anchor. The disclosure buttons that fold a list of anchors away and the "More about" buttons carry data-search-skip; nothing else is excused.
      const loose = [...main.querySelectorAll<HTMLElement>(CONTROLS)].filter((el) => !el.closest("header, [data-setting-anchor], [data-search-skip]"));
      expect(loose.map((el) => `${el.tagName.toLowerCase()} ${el.getAttribute("aria-label") ?? el.textContent ?? el.getAttribute("name") ?? ""}`.trim())).toEqual([]);

      const anchors = [...main.querySelectorAll<HTMLElement>("[data-setting-anchor]")];
      const onPage = anchors.map((a) => a.id.replace(/^setting-/, ""));
      expect(new Set(onPage).size, "an anchor id is used twice").toBe(onPage.length);

      // (b) An anchor with no entry, or an entry that puts it on another page or under another heading.
      for (const a of anchors) {
        const id = a.id.replace(/^setting-/, "");
        const e = byId.get(id);
        expect(e, `anchor ${id} has no entry`).toBeDefined();
        expect(e!.group, `entry ${id} names the wrong group`).toBe(group);
        const heading = a.closest("section")?.querySelector("h2, h3")?.textContent ?? groupById(group)!.label;
        expect(e!.section, `entry ${id} names the wrong section`).toBe(heading);
      }

      // (c) An entry of this group with no anchor on its page.
      const missing = entries.filter((e) => e.group === group && !onPage.includes(e.id)).map((e) => e.id);
      expect(missing).toEqual([]);
    });
  }

  it("finds every listed server setting by its label, and none of the ones no page draws", () => {
    const entries = allEntries(SETTINGS);
    for (const s of SETTINGS.filter((s) => s.surface === "settings" && s.scope !== "device")) {
      expect(searchSettings(s.label, entries).map((e) => e.id), s.label).toContain(`server.${s.key}`);
    }
    expect(entries.some((e) => e.id === "server.x.hidden" || e.id === "server.ui.font_body")).toBe(false);
  });

  it("places every server group on a page", () => {
    for (const page of Object.values(SERVER_GROUP_PAGE)) expect(groupById(page.group)).toBeDefined();
  });
});
