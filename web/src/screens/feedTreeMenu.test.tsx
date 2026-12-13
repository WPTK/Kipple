import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App, { makeQueryClient } from "@/App";
import type { Bootstrap } from "@/api/types";
import { closeRowMenu } from "@/gestures/rowMenu";
import { closeFeedEditor } from "@/lib/feedEditor";
import { trackLastInput } from "@/lib/lastInput";
import { resetDevicePrefs, updateDevicePrefs } from "@/lib/devicePrefs";
import { setBrowserOnline } from "@/lib/offlineState";
import { resetUndo } from "@/lib/undo";
import { clearToasts } from "@/shell/toasts";
import { clearListMemory } from "./ListPane";
import { bootstrap, json, mockFetch, pageOf } from "@/test/mockApi";
import { wide } from "@/test/media";

// The feed menu on a sidebar feed row: right click, long press, Menu key and Shift+F10, with no button and no new Tab stop (#989).

class NoES {
  addEventListener() {}
  close() {}
}

const feedBase = bootstrap.feeds[0] as Bootstrap["feeds"][number];
const feed = (id: string, folder: string, title: string, unread: number, over: Partial<Bootstrap["feeds"][number]> = {}) => ({ ...feedBase, id, folder_id: folder, title, unread, ...over });
const library = (over: Partial<Bootstrap> = {}): Bootstrap => ({
  ...bootstrap,
  counts: { unread: 7, starred: 0, muted: 0 },
  folders: [
    { id: "1", name: "News", position: 0, is_default: true, unread: 3 },
    { id: "2", name: "Tech", position: 1, is_default: false, unread: 4 },
    { id: "3", name: "Quiet", position: 2, is_default: false, unread: 0 },
  ],
  feeds: [feed("1", "1", "Alpha", 3), feed("4", "1", "Bravo", 0, { site_url: "" }), feed("2", "2", "Delta", 4), feed("3", "3", "Echo", 0, { site_url: "javascript:alert(1)" })],
  ...over,
});

/** The library with Echo, which starts in Quiet, in another folder: what the server answers after the move. */
const echoIn = (folder: string): Bootstrap => ({ ...library(), feeds: library().feeds.map((f) => (f.id === "3" ? { ...f, folder_id: folder } : f)) });

function go(path: string, boot = library(), afterMove?: Bootstrap, routes: Parameters<typeof mockFetch>[0] = {}) {
  let moved = false;
  // The server drops a deleted feed from the bootstrap that follows.
  const gone = new Set<string>();
  const drop = (b: Bootstrap): Bootstrap => ({ ...b, feeds: b.feeds.filter((f) => !gone.has(f.id)) });
  const http = mockFetch({
    "GET /api/bootstrap": () => json(drop(moved && afterMove ? afterMove : boot)),
    "GET /api/settings": () => json({ settings: [], values: {} }),
    "GET /api/devices": () => json({ devices: [] }),
    "GET /api/items": () => json(pageOf([])),
    "GET /api/status": () => json({ runs: [], inflight: 0, unread_total: 7 }),
    "POST /api/feeds/delete-preview": () => json({ articles: 312 }),
    "POST /api/feeds/delete": (_url, init) => {
      for (const id of (JSON.parse(String(init?.body)) as { ids: string[] }).ids) gone.add(id);
      return json({ deleted: 1 });
    },
    "POST /api/feeds/1/refresh": () => json({ new_items: 2, pending: false, error: null }),
    "POST /api/items/mark-read": () => json({ changed: ["100"], restored: [] }),
    "POST /api/reorder": () => {
      moved = true;
      return json({ changed_feeds: ["3"], changed_folders: [] });
    },
    ...routes,
  });
  window.history.replaceState({ idx: 0 }, "", path);
  render(<App client={makeQueryClient({ retry: false })} />);
  return http;
}

beforeEach(() => {
  vi.stubGlobal("EventSource", NoES);
  clearToasts();
  clearListMemory();
  closeRowMenu();
  closeFeedEditor();
  resetDevicePrefs();
  resetUndo();
  wide();
  updateDevicePrefs({ peekSeen: true, layout: "inbox", linkTarget: "new" });
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
});


const tree = async () => within(await screen.findByRole("tree", { name: "Feeds" }));
const row = async (name: RegExp) => (await tree()).findByRole("treeitem", { name });
const tabStops = () => [...document.querySelectorAll<HTMLElement>('[role="treeitem"]')].filter((el) => el.tabIndex === 0).length;
const items = () => screen.getAllByRole("menuitem").map((m) => m.textContent?.trim());
const sent = (http: ReturnType<typeof go>, path: string) => http.calls.filter((c) => c.url.pathname === path).map((c) => JSON.parse(String(c.init?.body ?? "null")) as unknown);

describe("the feed menu on a sidebar feed row", () => {
  it("opens from a right click with the shared items, and adds no button or Tab stop", async () => {
    go("/l/unread");
    const alpha = await row(/^Alpha/);
    const stops = tabStops();
    expect(within(alpha).queryByRole("button", { name: /More actions/ })).toBeNull();
    fireEvent.contextMenu(alpha);
    await screen.findByRole("menu");
    expect(items()).toEqual(["Edit feed", "Refresh now", "Mark all 3 as read", "Open website", "Move to folder", "Delete feed"]);
    expect(tabStops()).toBe(stops);
    expect(document.querySelectorAll('[role="treeitem"] [data-row-actions]:not([tabindex="-1"])')).toHaveLength(0);
  });

  it("opens from the Menu key on the focused row, and Escape puts the focus back on the row", async () => {
    go("/l/unread");
    const user = userEvent.setup();
    const alpha = await row(/^Alpha/);
    trackLastInput();
    await user.tab();
    alpha.focus();
    await user.keyboard("{Escape}");
    await act(async () => {
      fireEvent.keyDown(alpha, { key: "ContextMenu" });
      fireEvent.contextMenu(alpha);
    });
    await screen.findByRole("menu");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(alpha));
  });

  it("opens from a long press on touch", async () => {
    go("/l/unread");
    const alpha = await row(/^Alpha/);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    fireEvent.pointerDown(alpha, { pointerType: "touch", pointerId: 1, clientX: 5, clientY: 5 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    expect(await screen.findByRole("menu")).toBeInTheDocument();
  });

  it("deletes a feed from the row, and goes to Unread when its list was open", async () => {
    const http = go("/l/all?feed=4");
    const user = userEvent.setup();
    fireEvent.contextMenu(await row(/^Bravo/));
    await screen.findByRole("menu");
    await user.click(await screen.findByRole("menuitem", { name: "Delete feed" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(await within(dialog).findByRole("button", { name: "Delete feed and 312 articles" }));
    await waitFor(() => expect(sent(http, "/api/feeds/delete")).toEqual([{ ids: ["4"], delete_starred: false }]));
    await waitFor(() => expect(window.location.pathname).toBe("/l/unread"));
    expect(window.location.search).not.toContain("feed=4");
  });
});
