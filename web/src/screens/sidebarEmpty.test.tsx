import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import App, { makeQueryClient } from "@/App";
import type { Bootstrap } from "@/api/types";
import { WIDE_QUERY } from "@/lib/useMedia";
import { resetDevicePrefs, updateDevicePrefs } from "@/lib/devicePrefs";
import { bootstrap, card, json, mockFetch, pageOf } from "@/test/mockApi";
import { clearListMemory } from "./ListPane";

// A favorited folder with nothing in it says Empty, as on the Feeds screen (issue #1014).

class NoES {
  addEventListener() {}
  close() {}
}

const feedBase = bootstrap.feeds[0] as Bootstrap["feeds"][number];
const boot: Bootstrap = {
  ...bootstrap,
  settings: {
    "library.favorites": [
      { t: "folder", id: "1" },
      { t: "folder", id: "2" },
    ],
  },
  folders: [
    { id: "1", name: "News", position: 0, is_default: true, unread: 3 },
    { id: "2", name: "Quiet", position: 1, is_default: false, unread: 0 },
  ],
  feeds: [{ ...feedBase, id: "1", folder_id: "1", title: "Alpha", unread: 3 }],
};

beforeEach(() => {
  vi.stubGlobal("EventSource", NoES);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes(WIDE_QUERY),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  }));
  clearListMemory();
  resetDevicePrefs();
  updateDevicePrefs({ peekSeen: true });
  mockFetch({
    "GET /api/bootstrap": () => json(boot),
    "GET /api/items": () => json(pageOf([card(1)])),
    "GET /api/settings": () => json({ settings: [], values: {} }),
    "GET /api/devices": () => json({ devices: [] }),
    "GET /api/status": () => json({ runs: [], inflight: 0, unread_total: 3 }),
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a folder with nothing in it, in the sidebar", () => {
  it("says Empty in Favorites, and its name says empty; a folder with feeds does not", async () => {
    window.history.replaceState({ idx: 0 }, "", "/l/unread");
    render(<App client={makeQueryClient({ retry: false })} />);
    await screen.findByText("Article number 1");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const fav = await within(nav).findByRole("region", { name: "Favorites" });
    const quiet = within(fav).getByRole("treeitem", { name: "Quiet, empty" });
    expect(within(quiet).getByText("Empty")).toBeInTheDocument();
    const news = within(fav).getByRole("treeitem", { name: /^News/ });
    expect(news).not.toHaveAccessibleName(/empty/);
    expect(within(news).queryByText("Empty")).toBeNull();
  });
});
