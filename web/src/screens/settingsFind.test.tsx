import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WIDE_QUERY } from "@/lib/useMedia";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "vitest-axe";
import App, { makeQueryClient } from "@/App";
import { authStore } from "@/api/client";
import { initialLive, liveStore } from "@/api/events";
import type { SettingMeta } from "@/api/admin";
import { DEFAULT_PREFS, prefsStore } from "@/lib/prefs";
import { DEFAULT_THEME_SETTINGS } from "@/theme/settings";
import { clearToasts } from "@/shell/toasts";
import { themeStore } from "@/theme/theme";
import { bootstrap, card, json, mockFetch, pageOf } from "@/test/mockApi";

// Searching Settings: the field, the results in place of the list or page, ?q= kept in the address, and a chosen result
// opening its group with the setting focused and marked (?find=).

class NoES {
  addEventListener() {}
  close() {}
}

const SETTINGS: SettingMeta[] = [
  {
    key: "links.strip_tracking",
    kind: "bool",
    group: "reading",
    label: "Remove tracking from links",
    description: "Cuts the tracking parts out of a link.",
    value: true,
    default: true,
    surface: "settings",
  },
  {
    key: "refresh.interval_minutes",
    kind: "int",
    group: "sync",
    label: "How often to check feeds",
    description: "Minutes between checks.",
    value: 30,
    default: 30,
    min: 5,
    max: 1440,
    step: 5,
    unit: "minutes",
    surface: "settings",
  },
];

function routes() {
  return mockFetch({
    "GET /api/bootstrap": () => json(bootstrap),
    "GET /api/items": () => json(pageOf([card(1)])),
    "GET /api/settings": () => json({ settings: SETTINGS, values: Object.fromEntries(SETTINGS.map((s) => [s.key, s.value])) }),
    "GET /api/filters": () => json({ filters: [] }),
    "GET /api/devices": () => json({ devices: [] }),
  });
}

function go(path: string) {
  window.history.replaceState({ idx: 0 }, "", path);
  return render(<App client={makeQueryClient({ retry: false })} />);
}

function wide(on: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: on && query.includes(WIDE_QUERY),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  }));
}

beforeEach(() => {
  authStore.set("unknown");
  liveStore.set(initialLive);
  prefsStore.set({ ...DEFAULT_PREFS });
  themeStore.set({ ...DEFAULT_THEME_SETTINGS });
  vi.stubGlobal("EventSource", NoES);
  routes();
});
afterEach(() => {
  cleanup();
  clearToasts();
  vi.unstubAllGlobals();
});

describe("Settings search", () => {
  it("is a search landmark with a named field; typing lists results, keeps ?q= and passes axe", async () => {
    wide(false);
    const { container } = go("/settings");
    const user = userEvent.setup();
    const box = await screen.findByRole("searchbox", { name: "Search settings" });
    expect(screen.getByRole("search")).toBeInTheDocument();
    await user.type(box, "text size");
    expect(window.location.search).toBe("?q=text+size");
    const result = await screen.findByRole("link", { name: /Text size/ });
    expect(result).toHaveAttribute("href", "/settings/appearance?find=appearance.text-size");
    expect(result).toHaveTextContent("Setting in Appearance, Reading appearance");
    expect(screen.getByRole("heading", { level: 2, name: /\d+ results?/ })).toBeInTheDocument();
    expect(within(screen.getByRole("search")).getByRole("status")).toHaveTextContent(/^\d+ results?$/);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("says in words when nothing matches, and Escape clears the field and the address", async () => {
    wide(false);
    go("/settings?q=zzzz");
    const user = userEvent.setup();
    const box = await screen.findByRole("searchbox", { name: "Search settings" });
    expect(box).toHaveValue("zzzz");
    expect(screen.getAllByText("No results match zzzz")).toHaveLength(2); // the visible message and the status
    expect(within(screen.getByRole("search")).getByRole("status")).toHaveTextContent("No results match zzzz");
    await user.click(box);
    await user.keyboard("{Escape}");
    expect(box).toHaveValue("");
    expect(window.location.search).toBe("");
    expect(screen.getByRole("navigation", { name: "Settings sections" })).toBeInTheDocument();
  });

  it("says so when ?find= names a setting that does not exist, and drops it from the address", async () => {
    wide(true);
    go("/settings/appearance?find=server.removed_key");
    expect(await screen.findByText("That setting was not found")).toBeInTheDocument();
    await waitFor(() => expect(window.location.search).toBe(""));
  });

  it("says nothing for a ?find= that names a setting that exists", async () => {
    wide(true);
    go("/settings/appearance?find=server.links.strip_tracking");
    await waitFor(() => expect(document.getElementById("setting-server.links.strip_tracking")).toHaveAttribute("data-found"));
    expect(screen.queryByText("That setting was not found")).toBeNull();
  });

  it("finds a server setting once its list has loaded, and OPML through Feeds and folders", async () => {
    wide(false);
    go("/settings?q=tracking");
    expect(await screen.findByRole("link", { name: /Remove tracking from links/ })).toHaveAttribute("href", "/settings/appearance?find=server.links.strip_tracking");
    cleanup();
    go("/settings?q=opml");
    expect(await screen.findByRole("link", { name: /Feeds and folders/ })).toBeInTheDocument();
  });

  it("opens the chosen result's group with the setting focused and marked, and the mark clears on the next input", async () => {
    wide(false);
    go("/settings?q=tracking");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("link", { name: /Remove tracking from links/ }));
    expect(window.location.pathname).toBe("/settings/appearance");
    const anchor = await waitFor(() => {
      const el = document.getElementById("setting-server.links.strip_tracking");
      expect(el).not.toBeNull();
      expect(el).toHaveFocus();
      expect(el).toHaveAttribute("data-found"); // set a frame after the focus
      return el!;
    });
    expect(within(anchor).getByRole("switch")).toBeInTheDocument();
    await user.click(within(anchor).getByRole("switch"));
    expect(anchor).not.toHaveAttribute("data-found");
  });

  it("drops the listeners that clear the mark when the page goes away before any input", async () => {
    wide(false);
    go("/settings?q=tracking");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("link", { name: /Remove tracking from links/ }));
    await waitFor(() => expect(document.getElementById("setting-server.links.strip_tracking")).toHaveAttribute("data-found"));
    const removed = vi.spyOn(document, "removeEventListener");
    cleanup();
    const captured = removed.mock.calls.filter((c) => c[2] === true).map((c) => c[0]);
    expect(["change", "input", "pointerdown"].every((t) => captured.includes(t))).toBe(true);
  });

  it("on a wide screen the field sits above the rail and results replace the page; Back keeps the words", async () => {
    wide(true);
    go("/settings/sync?q=feeds");
    const user = userEvent.setup();
    const box = await screen.findByRole("searchbox", { name: "Search settings" });
    expect(box.compareDocumentPosition(screen.getByRole("navigation", { name: "Settings sections" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 2, name: "Sync & Feeds" })).toBeNull();
    await user.click(await screen.findByRole("link", { name: /^Feed health/ }));
    expect(window.location.pathname).toBe("/settings/sync");
    expect(window.location.search).toBe("?find=sync.feed-health");
    window.history.back();
    await waitFor(() => expect(window.location.search).toBe("?q=feeds"));
    await waitFor(() => expect(screen.getByRole("searchbox", { name: "Search settings" })).toHaveValue("feeds"));
  });
});

const ABOUT = {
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
  access_enabled: false,
  public_url_set: false,
  web_build: "dev",
  legacy_env: [],
};

const later = <T,>(v: T, ms = 60): Promise<T> => new Promise((r) => setTimeout(() => r(v), ms));

describe("Arriving at a result whose control waits on another query", () => {
  it("focuses and marks an About control that appears after the About facts load", async () => {
    wide(false);
    mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf([card(1)])),
      "GET /api/settings": () => json({ settings: SETTINGS, values: {} }),
      "GET /api/about": async () => json(await later(ABOUT)),
    });
    go("/settings/about?find=about.keyboard");
    const anchor = await waitFor(
      () => {
        const el = document.getElementById("setting-about.keyboard");
        expect(el).not.toBeNull();
        expect(el).toHaveFocus();
        return el!;
      },
      { timeout: 3000 },
    );
    expect(anchor).toHaveAttribute("data-found");
  });

  it("focuses This device's name when the device list arrives late", async () => {
    wide(false);
    mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf([card(1)])),
      "GET /api/settings": () => json({ settings: SETTINGS, values: {} }),
      "GET /api/auth/me": () => json({ username: "dev", password_set: true, access_enabled: false, access_email: null }),
      "GET /api/devices": async () =>
        json(await later({ devices: [{ id: "me", name: "Laptop", current: true, user_agent: "", client: "", created_at: 1_700_000_000, last_seen_at: 1_700_000_000, overrides: 0 }] })),
    });
    go("/settings/account?find=account.device-name");
    await waitFor(
      () => {
        const el = document.getElementById("setting-account.device-name");
        expect(el).not.toBeNull();
        expect(el).toHaveFocus();
      },
      { timeout: 3000 },
    );
  });

  it("opens the proxy disclosure when the result names a field inside it", async () => {
    wide(false);
    const conn = (key: string, label: string, value: unknown, def: unknown): SettingMeta => ({ key, kind: "json", group: "connection", label, description: label, value, default: def, surface: "settings" });
    const list = [conn("security.trusted_proxies", "Proxy addresses", [], []), conn("security.cloudflare_access", "Cloudflare Access", {}, {})];
    mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf([card(1)])),
      "GET /api/settings": () => json({ settings: list, values: { "security.trusted_proxies": [], "security.cloudflare_access": {} } }),
    });
    go("/settings/advanced?find=server.security.trusted_proxies");
    await waitFor(
      () => {
        const el = document.getElementById("setting-server.security.trusted_proxies");
        expect(el).not.toBeNull();
        expect(el).toHaveFocus();
      },
      { timeout: 3000 },
    );
  });

  it("wide: clearing the search field keeps focus there instead of jumping back to the earlier result", async () => {
    wide(true);
    go("/settings/appearance?find=appearance.text-size");
    const user = userEvent.setup();
    await waitFor(() => expect(document.getElementById("setting-appearance.text-size")).toHaveFocus());
    const box = await screen.findByRole("searchbox", { name: "Search settings" });
    await user.click(box);
    await user.keyboard("t");
    expect(window.location.search).toBe("?q=t");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.getByRole("heading", { level: 2, name: "Appearance" })).toBeInTheDocument());
    await new Promise((r) => setTimeout(r, 100));
    expect(box).toHaveFocus();
  });
});

describe("Search leaves out what this account does not have", () => {
  it("does not list Sign out when Kipple opens without a password, and does when there is one", async () => {
    wide(false);
    mockFetch({
      "GET /api/bootstrap": () => json({ ...bootstrap, user: { ...bootstrap.user, password_set: false, auth_mode: "open" } }),
      "GET /api/items": () => json(pageOf([card(1)])),
      "GET /api/settings": () => json({ settings: SETTINGS, values: {} }),
    });
    go("/settings?q=sign");
    await screen.findByRole("searchbox", { name: "Search settings" });
    await waitFor(() => expect(screen.queryByRole("link", { name: /^Sign out/ })).toBeNull());
    expect(screen.getAllByRole("link", { name: /^Web password/ }).length).toBeGreaterThan(0);
    cleanup();
    routes();
    go("/settings?q=sign");
    expect(await screen.findByRole("link", { name: /^Sign out/ })).toHaveAttribute("href", "/settings/account?find=account.sign-out");
  });
});
