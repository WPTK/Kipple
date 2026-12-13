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
    expect(screen.getByRole("heading", { level: 2, name: /\d+ settings?/ })).toBeInTheDocument();
    expect(within(screen.getByRole("search")).getByRole("status")).toHaveTextContent(/^\d+ settings?$/);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("says in words when nothing matches, and Escape clears the field and the address", async () => {
    wide(false);
    go("/settings?q=zzzz");
    const user = userEvent.setup();
    const box = await screen.findByRole("searchbox", { name: "Search settings" });
    expect(box).toHaveValue("zzzz");
    expect(screen.getAllByText("No settings match zzzz")).toHaveLength(2); // the visible message and the status
    expect(within(screen.getByRole("search")).getByRole("status")).toHaveTextContent("No settings match zzzz");
    await user.click(box);
    await user.keyboard("{Escape}");
    expect(box).toHaveValue("");
    expect(window.location.search).toBe("");
    expect(screen.getByRole("navigation", { name: "Settings sections" })).toBeInTheDocument();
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
      return el!;
    });
    expect(anchor).toHaveAttribute("data-found");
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
