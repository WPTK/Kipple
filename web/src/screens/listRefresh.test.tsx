import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App, { makeQueryClient } from "@/App";
import { authStore } from "@/api/client";
import { handleServerEvent, initialLive, liveStore } from "@/api/events";
import type { QueryClient } from "@tanstack/react-query";
import { keys, patchItems, scopeKey } from "@/api/queries";
import { rowMenuStore } from "@/gestures/rowMenu";
import { AWAY_MS } from "@/lib/away";
import { resetDevicePrefs, updateDevicePrefs } from "@/lib/devicePrefs";
import { trackLastInput } from "@/lib/lastInput";
import { DEFAULT_PREFS, prefsStore } from "@/lib/prefs";
import { offlineStore } from "@/lib/offlineState";
import { resetUndo } from "@/lib/undo";
import * as toasts from "@/shell/toasts";
import { bootstrap, card, detail, json, mockFetch, pageOf } from "@/test/mockApi";
import { fingerOnly, wide } from "@/test/media";
import { clearListMemory } from "./ListPane";
import { LOOK_DELAY_MS, LOOK_GAP_MS } from "./useNewArrivals";

// Articles arrive while a list is open (#966). At the top with nothing in hand the list loads them with no prompt.
// Anywhere else nothing moves: the title bar says how many sort above the reader, and a press on it loads them.

class NoES {
  addEventListener() {}
  close() {}
}

/** The newest id the open list loaded with (the server's `as_of`); the articles below are the ones it already had. */
const AS_OF = "1005";
/** Local noon: the cards are dated back from here an hour apart, so the list has one day header over the first five. */
const NOON = new Date(2026, 9, 15, 12, 0, 0);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true, now: NOON });
  toasts.clearToasts();
  clearListMemory();
  rowMenuStore.set(null);
  authStore.set("unknown");
  liveStore.set(initialLive);
  resetDevicePrefs();
  resetUndo();
  prefsStore.set({ ...DEFAULT_PREFS });
  updateDevicePrefs({ peekSeen: true });
  vi.stubGlobal("EventSource", NoES);
});
afterEach(() => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  vi.useRealTimers();
  delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let client: QueryClient;
type Items = ReturnType<typeof card>[];

function open(items: () => Items, path = "/l/unread", over: Parameters<typeof mockFetch>[0] = {}) {
  const fetched = mockFetch({
    "GET /api/bootstrap": () => json(bootstrap),
    "GET /api/items": () => json(pageOf(items(), null, AS_OF)),
    "GET /api/items/1001": () => json(detail(1)),
    "POST /api/items/1001/open": () => json({ session_key: "k", item: detail(1, { read: true }) }),
    "GET /api/settings": () => json({ settings: [], values: {} }),
    "GET /api/filters": () => json({ filters: [] }),
    "GET /api/devices": () => json({ devices: [] }),
    ...over,
  });
  window.history.replaceState({ idx: 0 }, "", path);
  client = makeQueryClient({ retry: false });
  render(<App client={client} />);
  return { ...fetched, loads: () => fetched.calls.filter((c) => c.url.pathname === "/api/items").length };
}

/** An article that arrived after the list loaded, published `hoursAgo` (by default after everything in it). */
const arrival = (n: number, hoursAgo = -n / 60): ReturnType<typeof card> => {
  const at = Math.floor(Date.now() / 1000 - hoursAgo * 3600);
  return card(n, { sort_at: at, published_at: at });
};
const five = (): Items => [1, 2, 3, 4, 5].map((n) => card(n));

/** A refresh the reader asked for ends. */
const refreshEnds = () =>
  act(() => {
    handleServerEvent(client, { type: "run.start", data: { run_id: "5", kind: "manual", total: 1 } });
    handleServerEvent(client, { type: "run.done", data: { run_id: "5", new_items: 1, errors: 0 } });
  });
const fetchDone = (ids: string[], trigger = "scheduled", over: Record<string, unknown> = {}) =>
  act(() => void handleServerEvent(client, { type: "fetch.done", data: { feed_id: "1", run_ids: [], outcome: "ok", new_items: ids.length, new_item_ids: ids, trigger, ...over } } as never));

/** Let what an arrival set going (the wait before the look, its request, the work after it) settle. */
const settle = (ms = LOOK_DELAY_MS + 200) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

const list = () => screen.getByTestId("list-scroll");
/** Where the reader is, without a scroll of their own. Every row, the day header too, is measured 800 px tall here. */
const place = (top: number) => Object.defineProperty(list(), "scrollTop", { configurable: true, writable: true, value: top });
/** Part-way down: the second article is at the top. */
const DOWN = 1700;
const title = () => document.querySelector<HTMLButtonElement>("[data-title-target] button")!;
/** What the title bar says about new articles. */
const count = () => document.getElementById("list-arrivals")!.textContent;
const countIs = (text: string) => waitFor(() => expect(count()).toBe(text));
const setVisibility = (state: "visible" | "hidden") => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
};
/** The reader scrolls the list to `top`, as a browser reports it. */
const readerScrollsTo = (top: number) => {
  place(top);
  fireEvent.wheel(list());
  fireEvent.scroll(list());
};
/** A list whose reads can be held back, or made to fail. */
function gated() {
  const server = { items: five(), broken: false, hold: null as Promise<void> | null, release: () => undefined as void };
  const opened = open(() => server.items, "/l/unread", {
    "GET /api/items": async () => {
      if (server.hold) await server.hold;
      return server.broken ? json({ error: "down" }, 500) : json(pageOf(server.items, null, AS_OF));
    },
  });
  const stop = () => {
    server.hold = new Promise<void>((r) => (server.release = r));
  };
  const go = () => {
    server.hold = null;
    server.release();
  };
  return { server, stop, go, ...opened };
}

describe("arrivals while the list is at its top and idle", () => {
  it.each([["a scheduled poll", "scheduled"], ["a new feed's first fetch", "subscribe"], ["an import", "import"], ["a feed's own refresh", "feed_manual"]])(
    "%s is loaded with no prompt, no count and not a word aloud",
    async (_, trigger) => {
      const say = vi.spyOn(toasts, "announce");
      let items = five();
      open(() => items);
      await screen.findByText("Article number 1");
      const seen: (string | null)[] = [];
      new MutationObserver(() => seen.push(count())).observe(document.getElementById("list-arrivals")!, { childList: true, characterData: true, subtree: true });
      items = [arrival(9), ...items];
      fetchDone(["1009"], trigger);
      await screen.findByText("Article number 9");
      await settle(60);
      expect(seen.filter(Boolean)).toEqual([]);
      expect(say.mock.calls.filter((c) => c[0] === "List updated")).toEqual([]);
      expect(liveStore.get().pendingByFeed).toEqual({});
    },
  );

  it("a refresh the reader asked for is loaded too, and says the list was updated", async () => {
    const say = vi.spyOn(toasts, "announce");
    let items = five();
    open(() => items);
    await screen.findByText("Article number 1");
    items = [arrival(9), ...items];
    refreshEnds();
    await screen.findByText("Article number 9");
    await waitFor(() => expect(say).toHaveBeenCalledWith("List updated"));
  });

  it("says the list was updated for a refresh that ended while the reader was down it, once what it brought loads", async () => {
    const say = vi.spyOn(toasts, "announce");
    let items = five();
    open(() => items);
    await screen.findByText("Article number 1");
    place(DOWN);
    items = [arrival(9), ...items];
    fetchDone(["1009"]);
    refreshEnds();
    await countIs("1 new");
    expect(say).not.toHaveBeenCalledWith("List updated");
    readerScrollsTo(0);
    await screen.findByText("Article number 9");
    await waitFor(() => expect(say).toHaveBeenCalledWith("List updated"));
  });

  it("says nothing of a refresh that brought this list nothing when something arrives later", { timeout: 15_000 }, async () => {
    const say = vi.spyOn(toasts, "announce");
    let items = five();
    const { loads } = open(() => items);
    await screen.findByText("Article number 1");
    place(DOWN);
    const before = loads();
    refreshEnds();
    await waitFor(() => expect(loads()).toBe(before + 1));
    readerScrollsTo(0);
    await settle();
    items = [arrival(9), ...items];
    fetchDone(["1009"]);
    await screen.findByText("Article number 9", undefined, { timeout: 6000 });
    await settle(100);
    expect(say).not.toHaveBeenCalledWith("List updated");
  });

  it("a row marked read while the new start is being read is not in it", async () => {
    const { server, stop, go, loads } = gated();
    await screen.findByText("Article number 1");
    server.items = [arrival(9), ...server.items];
    stop();
    const before = loads();
    fetchDone(["1009"]);
    await waitFor(() => expect(loads()).toBe(before + 1));
    await act(async () => {
      patchItems(client, [card(2).id], { read: true });
      await new Promise((r) => setTimeout(r, 20)); // drawn
    });
    go();
    await screen.findByText("Article number 9");
    expect(screen.getByText("Article number 1")).toBeInTheDocument();
    expect(screen.queryByText("Article number 2")).toBeNull();
  });

  it("leaves the list as it is when the look finds nothing new for it", async () => {
    const { loads } = open(five);
    await screen.findByText("Article number 1");
    const row = screen.getByText("Article number 1").closest("[data-item-id]");
    const before = loads();
    fetchDone([], "subscribe", { new_items: 5 });
    await settle();
    expect(loads()).toBe(before + 1);
    expect(screen.getByText("Article number 1").closest("[data-item-id]")).toBe(row);
    expect(count()).toBe("");
  });

  it("a retention trim is nothing to look for", async () => {
    const { loads } = open(five);
    await screen.findByText("Article number 1");
    const before = loads();
    fetchDone([], "retention", { outcome: "trim_only", new_items: 0, trimmed_items: 4 });
    await settle();
    expect(loads()).toBe(before);
    expect(count()).toBe("");
  });

  it("does not replace the list under a finger, and does when it lifts", async () => {
    let items = five();
    open(() => items);
    await screen.findByText("Article number 1");
    fireEvent.pointerDown(list());
    items = [arrival(9), ...items];
    fetchDone(["1009"]);
    await countIs("1 new");
    expect(screen.queryByText("Article number 9")).toBeNull();
    fireEvent.pointerUp(window);
    await screen.findByText("Article number 9");
    await countIs("");
  });

  it.each([
    ["Starred", "/l/starred", () => undefined],
    ["an oldest-first list", "/l/unread", () => updateDevicePrefs({ order: "oldest" })],
  ])("looks for nothing in %s: nothing is new to it", async (_, path, setUp) => {
    setUp();
    const { loads } = open(five, path);
    await screen.findByText("Article number 1");
    const before = loads();
    refreshEnds();
    fetchDone(["1009"]);
    await settle();
    expect(loads()).toBe(before);
    expect(count()).toBe("");
  });
});

describe("arrivals while the reader is elsewhere", () => {
  it("part-way down, nothing moves: the title bar counts them, and a press loads them and goes to the newest", async () => {
    const say = vi.spyOn(toasts, "announce");
    let items = five();
    open(() => items);
    await screen.findByText("Article number 1");
    place(DOWN);
    const scroll = vi.spyOn(list(), "scrollTo");
    items = [arrival(9), ...items];
    fetchDone(["1009"]);
    await countIs("1 new");
    expect(screen.queryByText("Article number 9")).toBeNull();
    expect(scroll).not.toHaveBeenCalled();
    expect(say).not.toHaveBeenCalled();
    // The status is there from the start and never takes the focus; the press is the title's.
    expect(document.getElementById("list-arrivals")).toHaveAttribute("role", "status");
    expect(document.activeElement).toBe(document.body);
    expect(title()).toHaveAccessibleDescription("1 new Go to the newest articles");
    await userEvent.setup().click(title());
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ top: 0 }));
    await screen.findByText("Article number 9");
    await countIs("");
    expect(say).toHaveBeenCalledWith("List updated");
  });

  it("nothing is laid over the rows: the count is in the list's header", async () => {
    let items = five();
    open(() => items);
    await screen.findByText("Article number 1");
    place(DOWN);
    items = [arrival(9), ...items];
    fetchDone(["1009"]);
    await countIs("1 new");
    const status = document.getElementById("list-arrivals")!;
    expect(status.closest("header")).not.toBeNull();
    expect(list().parentElement!.querySelector("button[data-open]")).toBeNull();
    expect(screen.queryByTestId("new-pill-wrap")).toBeNull();
  });

  it("names where a press on the title goes in an oldest-first list: to the oldest articles", async () => {
    updateDevicePrefs({ order: "oldest" });
    open(five);
    await screen.findByText("Article number 1");
    expect(title()).toHaveAccessibleDescription(/Go to the oldest articles/);
    expect(title().title).toBe("Go to the oldest articles");
  });

  it("does not count an article that sorts below the reader, however late it arrived", async () => {
    let items = five();
    open(() => items);
    await screen.findByText("Article number 1");
    place(DOWN + 1600); // the fourth article is at the top
    const backdated = arrival(9, 4.5); // between the fourth and fifth
    items = [...items.slice(0, 4), backdated, ...items.slice(4)];
    fetchDone(["1009"]);
    await settle();
    expect(count()).toBe("");
    const fresher = arrival(10, 1.5); // between the first and second: above the reader
    items = [items[0]!, fresher, ...items.slice(1)];
    fetchDone(["1010"]);
    await waitFor(() => expect(count()).toBe("1 new"));
  });

  it("says there are more when what was read ends above the reader", async () => {
    let items = five();
    let more = false;
    open(() => items, "/l/unread", { "GET /api/items": () => json(pageOf(items, more ? "next" : null, AS_OF)) });
    await screen.findByText("Article number 1");
    place(DOWN);
    more = true;
    items = [arrival(10), arrival(9)];
    fetchDone(["1010", "1009"]);
    await countIs("2+ new");
  });

  it("offers nothing for articles older than the list's own newest: an unread one after the loaded ones were read", async () => {
    let items = five();
    const { loads } = open(() => items);
    await screen.findByText("Article number 1");
    place(DOWN);
    items = [card(4)]; // below as_of: not an arrival
    const before = loads();
    refreshEnds();
    await waitFor(() => expect(loads()).toBe(before + 1));
    await settle(60);
    expect(count()).toBe("");
  });

  it("stops counting an article read on another device, in a list of unread ones", async () => {
    let items = five();
    open(() => items);
    await screen.findByText("Article number 1");
    place(DOWN);
    items = [arrival(9), ...items];
    fetchDone(["1009"]);
    await countIs("1 new");
    act(() => void handleServerEvent(client, { type: "items.state", data: { ids: ["1009"], read: true } } as never));
    await countIs("");
  });

  it("does not count an article the list already holds", async () => {
    open(five);
    await screen.findByText("Article number 1");
    place(DOWN);
    fetchDone(["1002"]);
    await settle();
    expect(count()).toBe("");
  });

  it("keeps the list, and counts, while a row has the focus; loads once the focus has left it", async () => {
    let items = five();
    open(() => items);
    const row = await screen.findByText("Article number 2");
    act(() => row.closest<HTMLElement>("[data-item-id]")?.querySelector<HTMLElement>("a, button")?.focus());
    expect(list().contains(document.activeElement)).toBe(true);
    items = [arrival(9), ...items];
    refreshEnds();
    await countIs("1 new");
    expect(screen.queryByText("Article number 9")).toBeNull();
  });

  it("loads with the focus on the list itself: no row is in hand", async () => {
    let items = five();
    open(() => items);
    await screen.findByText("Article number 1");
    act(() => list().focus());
    expect(document.activeElement).toBe(list());
    items = [arrival(9), ...items];
    fetchDone(["1009"]);
    await screen.findByText("Article number 9");
  });

  it("keeps the list, and counts, while a menu is open", async () => {
    let items = five();
    open(() => items);
    await screen.findByText("Article number 1");
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    document.body.appendChild(menu);
    items = [arrival(9), ...items];
    refreshEnds();
    await countIs("1 new");
    await settle();
    expect(screen.queryByText("Article number 9")).toBeNull();
    menu.remove();
  });

  it("keeps the list, and counts, while a row rests open from a swipe", async () => {
    // Gesture time: a slow drag, not a flick.
    const real = performance.now.bind(performance);
    let later = 0;
    vi.spyOn(performance, "now").mockImplementation(() => real() + later);
    let items = five();
    open(() => items);
    await screen.findByText("Article number 1");
    const row = document.querySelector('[data-item-id="1001"]')!.closest<HTMLElement>(".swipe-content")!;
    const ptr = (type: "pointerDown" | "pointerMove" | "pointerUp", x: number) => {
      later += 300;
      fireEvent[type](row, { pointerType: "touch", pointerId: 1, clientX: x, clientY: 100, isPrimary: true });
    };
    ptr("pointerDown", 300);
    ptr("pointerMove", 270);
    ptr("pointerMove", 220);
    ptr("pointerUp", 220);
    expect(row.style.transform).toBe("translateX(-144px)");
    items = [arrival(9), ...items];
    fetchDone(["1009"]);
    await countIs("1 new");
    await settle();
    expect(screen.queryByText("Article number 9")).toBeNull();
  });

  it("on a phone, a row the reader moved the focus to holds the list", async () => {
    fingerOnly();
    let items = five();
    open(() => items);
    await screen.findByText("Article number 2");
    fireEvent.keyDown(document.body, { key: "Tab" });
    act(() => list().querySelector<HTMLElement>('[data-item-id="1002"] a')!.focus());
    items = [arrival(9), ...items];
    fetchDone(["1009"]);
    await countIs("1 new");
    await settle();
    expect(screen.queryByText("Article number 9")).toBeNull();
  });

  it("a return after five minutes leaves the list behind an open Mark all dialog, which marks what it said", async () => {
    const MARK = "Mark everything unread as read";
    let items = five();
    let asOf = AS_OF;
    const { calls } = open(() => items, "/l/unread", {
      "GET /api/items": () => json(pageOf(items, null, asOf)),
      "POST /api/items/mark-read": () => json({ changed: [], restored: [] }),
    });
    await screen.findByText("Article number 1");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "List actions" }));
    await user.click(await screen.findByRole("menuitem", { name: MARK }));
    await screen.findByRole("button", { name: MARK });
    items = [arrival(9), ...items];
    asOf = "1009";
    fetchDone(["1009"]);
    hiddenFor(AWAY_MS);
    await settle(1000);
    expect(screen.queryByText("Article number 9")).toBeNull();
    await user.click(screen.getByRole("button", { name: MARK }));
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url.pathname === "/api/items/mark-read")).toBe(true));
    expect(JSON.parse(String(calls.find((c) => c.method === "POST" && c.url.pathname === "/api/items/mark-read")!.init?.body)).max_id).toBe(AS_OF);
  });

  it("Mark all marks what it said when asked, though a press on the title loads new articles behind its dialog", async () => {
    const MARK = "Mark everything unread as read";
    let items = five();
    let asOf = AS_OF;
    let release: () => void = () => undefined;
    let hold: Promise<void> | null = null;
    const { calls } = open(() => items, "/l/unread", {
      "GET /api/items": async () => {
        const body = pageOf(items, null, asOf);
        if (hold) await hold;
        return json(body);
      },
      "POST /api/items/mark-read": () => json({ changed: [], restored: [] }),
    });
    await screen.findByText("Article number 1");
    place(DOWN);
    items = [arrival(9), ...items];
    asOf = "1009";
    fetchDone(["1009"]);
    await countIs("1 new");
    hold = new Promise<void>((r) => (release = r));
    const user = userEvent.setup();
    await user.click(title());
    await user.click(screen.getByRole("button", { name: "List actions" }));
    await user.click(await screen.findByRole("menuitem", { name: MARK }));
    await screen.findByRole("button", { name: MARK });
    hold = null;
    release();
    await settle(500);
    await user.click(screen.getByRole("button", { name: MARK }));
    const post = () => calls.find((c) => c.method === "POST" && c.url.pathname === "/api/items/mark-read");
    await waitFor(() => expect(post()).toBeDefined());
    expect(JSON.parse(String(post()!.init?.body)).max_id).toBe(AS_OF);
  });

  it("keeps an open article's list as it is: the count, and no reload, even at the top", async () => {
    wide();
    let items = five();
    open(() => items, "/i/1001?from=unread");
    await screen.findByRole("link", { name: "Article number 2" });
    items = [arrival(9), ...items];
    refreshEnds();
    await countIs("1 new");
    await settle();
    expect(screen.queryByText("Article number 9")).toBeNull();
  });

  it("on a phone, Back from an article returns to the list as it was left: a refresh that ended meanwhile does not reload it", async () => {
    const items = five();
    const { loads } = open(() => items);
    await userEvent.setup().click(await screen.findByRole("link", { name: /Article number 1/ }));
    await waitFor(() => expect(window.location.pathname).toBe("/i/1001"));
    refreshEnds();
    await settle();
    const before = loads();
    // The article's Next and Previous hold the list, so a refresh does not mark it stale.
    expect(client.getQueryState(keys.items({ view: "unread" }))?.isInvalidated).toBe(false);
    window.history.back();
    await screen.findByText("Article number 2");
    await settle();
    expect(loads()).toBe(before);
  });

  // On a busy phone the list is back at its place only after it has looked at what arrived.
  it.each([
    ["the row last opened holds nothing", 16],
    ["its frames come late", 100],
  ])("on a phone, Back to the top of a list with articles waiting loads them: %s", async (_, frame) => {
    fingerOnly();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), frame));
    let items = five();
    open(() => items);
    await userEvent.setup().click(await screen.findByRole("link", { name: /Article number 1/ }));
    await waitFor(() => expect(window.location.pathname).toBe("/i/1001"));
    items = [arrival(9), ...items];
    fetchDone(["1009"]);
    await settle();
    expect(screen.queryByText("Article number 9")).toBeNull();
    act(() => window.history.back());
    await screen.findByText("Article number 9");
  });

  it("with a mouse, a return after five minutes loads what arrived: the row last opened holds nothing", async () => {
    let items = five();
    open(() => items);
    await userEvent.setup().click(await screen.findByRole("link", { name: /Article number 1/ }));
    await waitFor(() => expect(window.location.pathname).toBe("/i/1001"));
    act(() => window.history.back());
    await screen.findByText("Article number 2");
    items = [arrival(9), ...items];
    fetchDone(["1009"]);
    // At the top, yet counted: the selection holds the list while the reader is here.
    await countIs("1 new");
    hiddenFor(AWAY_MS);
    await screen.findByText("Article number 9", undefined, { timeout: 3000 });
  });

  it("on a touch screen with a keyboard, Back with a key to the top of a list with articles waiting keeps the list: the row it gives focus to is in hand", async () => {
    fingerOnly();
    const stop = trackLastInput();
    try {
      let items = five();
      open(() => items);
      await userEvent.setup().click(await screen.findByRole("link", { name: /Article number 1/ }));
      await waitFor(() => expect(window.location.pathname).toBe("/i/1001"));
      items = [arrival(9), ...items];
      fetchDone(["1009"]);
      await settle();
      fireEvent.keyDown(document.body, { key: "Escape" });
      act(() => window.history.back());
      await screen.findByText("Article number 2");
      await waitFor(() => expect(document.activeElement?.closest("[data-item-id]")?.getAttribute("data-item-id")).toBe("1001"));
      await countIs("1 new");
      await settle();
      expect(screen.queryByText("Article number 9")).toBeNull();
    } finally {
      stop();
    }
  });

  it("a list come back to part-way down loads again once the reader is back at its top", async () => {
    fingerOnly();
    // jsdom lays nothing out: without a height to scroll over, the virtualizer clamps every scroll to the top.
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => 100_000 });
    let items = five();
    open(() => items, "/l/unread", Object.fromEntries([2, 3, 4, 5].map((n) => [`GET /api/items/100${n}`, () => json(detail(n))])));
    await screen.findByText("Article number 1");
    readerScrollsTo(DOWN);
    await settle(500);
    await userEvent.setup().click(list().querySelector<HTMLElement>("[data-item-id] a")!);
    await waitFor(() => expect(window.location.pathname).toMatch(/^\/i\//));
    act(() => window.history.back());
    await screen.findByTestId("list-scroll");
    readerScrollsTo(DOWN);
    await settle(500);
    items = [arrival(9), ...items];
    fetchDone(["1009"]);
    await countIs("1 new");
    readerScrollsTo(0);
    await screen.findByText("Article number 9");
  });

  it("keeps the scrollbar's gutter, so the list's width (the layouts' container) never depends on its height", async () => {
    // jsdom lays nothing out, so the rule itself is what can be asserted: a picture dropped or restored changes the
    // height, which with a classic scrollbar would move the width across a breakpoint and flip the picture again.
    open(() => five());
    await screen.findByText("Article number 1");
    expect(list().className).toContain("[scrollbar-gutter:stable]");
    // The header above it reserves the same gutter, so the header and the rows share one usable width.
    expect(list().closest("main")?.querySelector("header")?.className).toContain("[scrollbar-gutter:stable]");
  });

  it("waits for the tab to be shown before looking, then looks once", async () => {
    let items = five();
    const { loads } = open(() => items);
    await screen.findByText("Article number 1");
    place(DOWN);
    setVisibility("hidden");
    items = [arrival(9), ...items];
    const before = loads();
    refreshEnds();
    await settle();
    expect(loads()).toBe(before);
    setVisibility("visible");
    await countIs("1 new");
    await settle();
    expect(loads()).toBe(before + 1);
  });

  it("coming back after a long time away loads the new articles once, not twice", async () => {
    let items = five();
    const { loads } = open(() => items);
    await screen.findByText("Article number 1");
    place(DOWN);
    setVisibility("hidden");
    items = [arrival(9), ...items];
    const before = loads();
    refreshEnds();
    vi.setSystemTime(Date.now() + AWAY_MS);
    setVisibility("visible");
    await screen.findByText("Article number 9");
    await settle();
    expect(loads()).toBe(before + 1);
    expect(count()).toBe("");
  });

  it("opened with nothing kept and articles waiting, reads its start once: the load is the newest there is", async () => {
    liveStore.set((s) => ({ ...s, pendingByFeed: { "1": 1 }, pendingIds: { "1": ["1009"] } }));
    const { calls } = open(() => [arrival(9), ...five()]);
    await screen.findByText("Article number 9");
    await settle(LOOK_DELAY_MS + 500);
    expect(calls.filter((c) => c.url.pathname === "/api/items" && new Headers(c.init?.headers).has("X-Kipple-Fresh"))).toEqual([]);
  });

  it("reads its start once too while another list is still being read", async () => {
    const { calls } = open(() => [arrival(9), ...five()], "/settings", {
      "GET /api/items": ({ searchParams }: URL) => (searchParams.has("q") ? new Promise<Response>(() => undefined) : json(pageOf([arrival(9), ...five()], null, AS_OF))),
    });
    await settle();
    fetchDone(["1009"]);
    const go = (path: string) =>
      act(() => {
        window.history.pushState({ idx: 1 }, "", path);
        window.dispatchEvent(new PopStateEvent("popstate", { state: { idx: 1 } }));
      });
    const reads = (which: string) => calls.filter((c) => c.url.pathname === "/api/items" && c.url.search.startsWith(which)).length;
    const kept = reads("?view=unread&limit=50"); // what is read to have offline
    go("/search?q=held");
    await waitFor(() => expect(reads("?view=all&q=held")).toBe(1));
    go("/l/unread");
    await screen.findByText("Article number 9");
    await settle(LOOK_GAP_MS + 500);
    expect(reads("?view=unread&limit=50")).toBe(1 + kept);
  });

  it("asks for the unread counts again, so the header does not stay behind", async () => {
    const { calls } = open(five);
    await screen.findByText("Article number 1");
    const boots = () => calls.filter((c) => c.url.pathname === "/api/bootstrap").length;
    const before = boots();
    fetchDone(["1009"]);
    await waitFor(() => expect(boots()).toBe(before + 1), { timeout: 3000 });
  });
});

/** The tab is hidden, and shown again `ms` later. */
const clockNow = Date.now.bind(Date);
function hiddenFor(ms: number) {
  const show = (state: "visible" | "hidden") => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
  };
  show("hidden");
  const later = Date.now() - clockNow() + ms; // on top of any earlier absence in this test
  vi.spyOn(Date, "now").mockImplementation(() => clockNow() + later);
  show("visible");
}

describe("arrivals in a page layout (the Gazette)", () => {
  beforeEach(() => updateDevicePrefs({ layout: "gazette", pageTipSeen: true }));

  it("counts only what sorts above the newest story in view, not a back-dated arrival below it", async () => {
    let items = five();
    open(() => items);
    await screen.findByText("Article number 1");
    const real = Element.prototype.getBoundingClientRect;
    const box = (top: number, height = 100) => ({ x: 0, y: top, left: 0, right: 400, width: 400, height, top, bottom: top + height, toJSON: () => ({}) }) as DOMRect;
    // The first two stories are above the view: the third is the newest one in it.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if ((this as HTMLElement).dataset.testid === "list-scroll") return box(0, 800);
      const id = (this as HTMLElement).dataset.itemId;
      if (!id) return real.call(this);
      return box(id === "1001" || id === "1002" ? -500 : 10);
    });
    readerScrollsTo(DOWN);
    items = [...items.slice(0, 3), arrival(9, 3.5), ...items.slice(3)];
    fetchDone(["1009"]);
    await settle(900);
    expect(count()).toBe("");
    items = [items[0]!, arrival(10, 1.5), ...items.slice(1)];
    fetchDone(["1010"]);
    await waitFor(() => expect(count()).toBe("1 new"), { timeout: 6000 });
  });

  it("goes to the top at once on each press of the title during a read", async () => {
    const g = gated();
    await screen.findByText("Article number 1");
    place(DOWN);
    g.stop();
    g.server.items = [arrival(9), ...g.server.items];
    const before = g.loads();
    fetchDone(["1009"]);
    await waitFor(() => expect(g.loads()).toBe(before + 1));
    const scroll = vi.spyOn(list(), "scrollTo");
    const user = userEvent.setup();
    await user.click(title());
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ top: 0 }));
    expect(count()).toBe("Loading…");
    scroll.mockClear();
    await user.click(title());
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ top: 0 }));
    g.go();
    await screen.findByText("Article number 9");
  });

  it("keeps its place after a short absence, and returns to the top with what arrived after five minutes or more", async () => {
    let items = five();
    open(() => items);
    await screen.findByText("Article number 1");
    place(DOWN);
    const scroll = vi.spyOn(list(), "scrollTo");
    items = [arrival(9), ...items];
    hiddenFor(AWAY_MS - 1000);
    await settle();
    expect(scroll).not.toHaveBeenCalledWith(expect.objectContaining({ top: 0 }));
    expect(screen.queryByText("Article number 9")).toBeNull();
    hiddenFor(AWAY_MS);
    await screen.findByText("Article number 9");
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ top: 0 }));
  });

  it("loads them with no prompt while the page is at its top and idle", async () => {
    let items = five();
    open(() => items);
    await screen.findByText("Article number 1");
    items = [arrival(9), ...items];
    fetchDone(["1009"]);
    await screen.findByText("Article number 9");
    expect(count()).toBe("");
  });

  it("keeps the page while the reader is down it, counts, and loads on a press of the title", async () => {
    let items = five();
    open(() => items);
    await screen.findByText("Article number 1");
    place(DOWN);
    items = [arrival(9), ...items];
    fetchDone(["1009"]);
    await countIs("1 new");
    await settle();
    expect(screen.queryByText("Article number 9")).toBeNull();
    await userEvent.setup().click(title());
    await screen.findByText("Article number 9");
  });
});

describe("arrivals that keep coming while a load reads", () => {
  it("reads a look once while the reader is down the list: what overtook it has a look of its own", { timeout: 15_000 }, async () => {
    const g = gated();
    await screen.findByText("Article number 1");
    readerScrollsTo(DOWN);
    g.stop();
    g.server.items = [arrival(9), ...g.server.items];
    const before = g.loads();
    fetchDone(["1009"]);
    await waitFor(() => expect(g.loads()).toBe(before + 1));
    g.server.items = [arrival(10), ...g.server.items];
    fetchDone(["1010"]);
    await settle(LOOK_DELAY_MS + 150);
    g.go();
    await countIs("2 new");
    await settle(500);
    expect(g.loads()).toBe(before + 1);
    await waitFor(() => expect(g.loads()).toBe(before + 2), { timeout: 6000 });
  });

  it("reads a look once at the top too: what overtook it waits for the next look", { timeout: 15_000 }, async () => {
    const g = gated();
    await screen.findByText("Article number 1");
    g.stop();
    g.server.items = [arrival(9), ...g.server.items];
    const before = g.loads();
    fetchDone(["1009"]);
    await waitFor(() => expect(g.loads()).toBe(before + 1));
    g.server.items = [arrival(10), ...g.server.items];
    fetchDone(["1010"]);
    g.go();
    await screen.findByText("Article number 9");
    await settle(500);
    expect(g.loads()).toBe(before + 1);
    await screen.findByText("Article number 10", undefined, { timeout: 6000 });
  });

  it("what overtook the last of a load's reads is looked at after it", { timeout: 30_000 }, async () => {
    let items = five();
    let hold = false;
    const reading: (() => void)[] = [];
    open(() => items, "/l/unread", {
      "GET /api/items": async () => {
        const body = pageOf(items, null, AS_OF); // what the read saw
        if (hold) await new Promise<void>((r) => reading.push(r));
        return json(body);
      },
    });
    await screen.findByText("Article number 1");
    hold = true;
    items = [arrival(6), ...items];
    fetchDone(["1006"]);
    // Each of the load's three reads is overtaken by another arrival.
    for (const n of [7, 8, 9]) {
      // A further read is a new look, made only once the gap between looks is over.
      await waitFor(() => expect(reading).toHaveLength(1), { timeout: LOOK_GAP_MS + 2000 });
      items = [arrival(n), ...items];
      fetchDone([`100${n}`]);
      await settle(n === 9 ? LOOK_DELAY_MS + 150 : 30); // the last one: the look it asks for comes while the read is still out
      hold = n !== 9;
      reading.shift()!();
    }
    await screen.findByText("Article number 8");
    await screen.findByText("Article number 9", undefined, { timeout: 8000 });
  });
});

describe("a read nobody asked for that fails", () => {
  async function failedOnce() {
    const g = gated();
    await screen.findByText("Article number 1");
    g.server.broken = true;
    g.server.items = [arrival(9), ...g.server.items];
    const before = g.loads();
    fetchDone(["1009"]);
    await waitFor(() => expect(g.loads()).toBe(before + 1));
    await settle(100);
    return { ...g, before };
  }

  it("is tried again by itself a few seconds later, not each time the list stirs", { timeout: 20_000 }, async () => {
    const { server, loads, before } = await failedOnce();
    fireEvent.scroll(list());
    fireEvent.focusIn(list());
    await settle(1500);
    expect(loads()).toBe(before + 1);
    server.broken = false;
    await screen.findByText("Article number 9", undefined, { timeout: 8000 });
    expect(loads()).toBe(before + 2);
  });

  it("leaves no wait behind once a read succeeds: the next arrival is looked at as usual", { timeout: 30_000 }, async () => {
    const { server, loads, before } = await failedOnce();
    await waitFor(() => expect(loads()).toBe(before + 2), { timeout: 8000 }); // the first retry fails too: the next is ten seconds off
    await settle(500);
    server.broken = false;
    await userEvent.setup().click(title());
    await screen.findByText("Article number 9");
    server.items = [arrival(10), ...server.items];
    fetchDone(["1010"]);
    await screen.findByText("Article number 10", undefined, { timeout: 6000 });
  });

  it("is tried at once when the connection comes back", async () => {
    const { server } = await failedOnce();
    server.broken = false;
    act(() => void window.dispatchEvent(new Event("online")));
    await screen.findByText("Article number 9", undefined, { timeout: 2000 });
  });
});

describe("the request that reads the list's start", () => {
  const reads = (calls: { url: URL; init?: RequestInit }[], from: number) => calls.filter((c) => c.url.pathname === "/api/items").slice(from);

  it("a look nobody asked for that cannot reach the server leaves the connection notice alone", async () => {
    let down = false;
    let items = five();
    open(() => items, "/l/unread", {
      "GET /api/items": () => {
        if (down) throw new TypeError("Failed to fetch");
        return json(pageOf(items, null, AS_OF));
      },
    });
    await screen.findByText("Article number 1");
    down = true;
    items = [arrival(9), ...items];
    fetchDone(["1009"]);
    await settle();
    expect(offlineStore.get().online).toBe(true);
  });

  it("asks the worker for a live answer, with one size for every look while the reader is down the list", async () => {
    let items = five();
    const { calls } = open(() => items);
    await screen.findByText("Article number 1");
    place(DOWN);
    const from = reads(calls, 0).length;
    items = [arrival(9), ...items];
    fetchDone(["1009"]);
    await countIs("1 new");
    const look = reads(calls, from)[0]!;
    expect(look.url.searchParams.get("limit")).toBe("100");
    expect(new Headers(look.init?.headers).get("X-Kipple-Fresh")).toBe("1");
  });

  it("gives a press twenty seconds to come to an answer", async () => {
    const ctrl = new AbortController();
    const limit = vi.spyOn(AbortSignal, "timeout").mockReturnValue(ctrl.signal);
    const g = gated();
    await screen.findByText("Article number 1");
    place(DOWN);
    g.server.items = [arrival(9), ...g.server.items];
    fetchDone(["1009"]);
    await countIs("1 new");
    g.stop();
    const from = g.loads();
    await userEvent.setup().click(title());
    expect(limit).toHaveBeenCalledWith(20_000);
    expect(reads(g.calls, from)[0]!.init?.signal).toBe(ctrl.signal);
  });

  it("says Kipple is slow when the only answer is the worker's stored copy", async () => {
    let cached = false;
    let items = five();
    open(() => items, "/l/unread", { "GET /api/items": () => json(pageOf(items, null, AS_OF), 200, cached ? { "X-Kipple-Cache": "1" } : {}) });
    await screen.findByText("Article number 1");
    place(DOWN);
    items = [arrival(9), ...items];
    fetchDone(["1009"]);
    await countIs("1 new");
    cached = true;
    await userEvent.setup().click(title());
    expect((await screen.findAllByText("Couldn't load new articles. Kipple is slow to answer.")).length).toBeGreaterThan(0);
  });
});

describe("a refresh that ends while the list is being read", () => {
  it("is said aloud even when it ended during the last of a load's reads", { timeout: 30_000 }, async () => {
    const say = vi.spyOn(toasts, "announce");
    let items = five();
    let hold = false;
    const reading: (() => void)[] = [];
    open(() => items, "/l/unread", {
      "GET /api/items": async () => {
        const body = pageOf(items, null, AS_OF);
        if (hold) await new Promise<void>((r) => reading.push(r));
        return json(body);
      },
    });
    await screen.findByText("Article number 1");
    hold = true;
    items = [arrival(6), ...items];
    fetchDone(["1006"]);
    for (const n of [7, 8, 9]) {
      // A further read is a new look, made only once the gap between looks is over.
      await waitFor(() => expect(reading).toHaveLength(1), { timeout: LOOK_GAP_MS + 2000 });
      if (n === 9) refreshEnds();
      else {
        items = [arrival(n), ...items];
        fetchDone([`100${n}`]);
        await settle(30);
      }
      hold = n !== 9;
      reading.shift()!();
    }
    await screen.findByText("Article number 8");
    await waitFor(() => expect(say).toHaveBeenCalledWith("List updated"), { timeout: 1000 });
  });

  it("is still said aloud once the list has been replaced", async () => {
    const say = vi.spyOn(toasts, "announce");
    const { server, stop, go, loads } = gated();
    await screen.findByText("Article number 1");
    stop();
    server.items = [arrival(9), ...server.items];
    const before = loads();
    fetchDone(["1009"]);
    await waitFor(() => expect(loads()).toBe(before + 1));
    refreshEnds();
    go();
    await screen.findByText("Article number 9");
    await waitFor(() => expect(say).toHaveBeenCalledWith("List updated"));
  });
});

describe("a refresh that ends during a read that replaces the list", () => {
  it("says List updated when the read was filling an empty list", async () => {
    const say = vi.spyOn(toasts, "announce");
    const { server, stop, go, loads } = gated();
    server.items = [];
    await screen.findByText("All caught up");
    stop();
    server.items = [arrival(9)];
    const before = loads();
    fetchDone(["1009"]);
    await waitFor(() => expect(loads()).toBe(before + 1), { timeout: 3000 });
    refreshEnds();
    go();
    await screen.findByText("Article number 9", undefined, { timeout: 3000 });
    await settle();
    expect(say).toHaveBeenCalledWith("List updated");
  });

  it("says List updated when the read was made on coming back to the tab", async () => {
    const say = vi.spyOn(toasts, "announce");
    const { server, stop, go, loads } = gated();
    await screen.findByText("Article number 1");
    stop();
    server.items = [arrival(9), ...server.items];
    const before = loads();
    vi.spyOn(Date, "now").mockImplementation(() => clockNow() + AWAY_MS);
    setVisibility("hidden");
    vi.spyOn(Date, "now").mockImplementation(() => clockNow() + 2 * AWAY_MS);
    setVisibility("visible");
    await waitFor(() => expect(loads()).toBe(before + 1), { timeout: 3000 });
    refreshEnds();
    go();
    await screen.findByText("Article number 9", undefined, { timeout: 3000 });
    await settle();
    expect(say).toHaveBeenCalledWith("List updated");
  });

  it("says List updated when the tab comes back after a refresh that ended while it was hidden", async () => {
    const say = vi.spyOn(toasts, "announce");
    let items = five();
    open(() => items);
    await screen.findByText("Article number 1");
    place(DOWN);
    setVisibility("hidden");
    items = [arrival(9), ...items];
    refreshEnds();
    vi.setSystemTime(Date.now() + AWAY_MS);
    setVisibility("visible");
    await screen.findByText("Article number 9", undefined, { timeout: 3000 });
    await settle();
    expect(say).toHaveBeenCalledWith("List updated");
  });

  it("says List updated when an empty list fills after a refresh ended", async () => {
    const say = vi.spyOn(toasts, "announce");
    let items: Items = [];
    open(() => items);
    await screen.findByText("All caught up");
    items = [arrival(9)];
    refreshEnds();
    fetchDone(["1009"]);
    await screen.findByText("Article number 9", undefined, { timeout: 3000 });
    await settle();
    expect(say).toHaveBeenCalledWith("List updated");
  });

  it("stays quiet when an empty list fills with no refresh asked for", async () => {
    const say = vi.spyOn(toasts, "announce");
    let items: Items = [];
    open(() => items);
    await screen.findByText("All caught up");
    items = [arrival(9)];
    fetchDone(["1009"]);
    await screen.findByText("Article number 9", undefined, { timeout: 3000 });
    await settle();
    expect(say).not.toHaveBeenCalledWith("List updated");
  });

  /** A refresh nobody asked for ends: a scheduled poll. */
  const pollEnds = () =>
    act(() => {
      handleServerEvent(client, { type: "run.start", data: { run_id: "6", kind: "scheduled", total: 1 } });
      handleServerEvent(client, { type: "run.done", data: { run_id: "6", new_items: 1, errors: 0 } });
    });
  const updatedCount = (say: { mock: { calls: unknown[][] } }) => say.mock.calls.filter((c) => c[0] === "List updated").length;
  const LATER = LOOK_DELAY_MS + LOOK_GAP_MS + 500;

  it("stays quiet when a scheduled poll ends during a read that fills an empty list", async () => {
    const say = vi.spyOn(toasts, "announce");
    const { server, stop, go, loads } = gated();
    server.items = [];
    await screen.findByText("All caught up");
    stop();
    server.items = [arrival(9)];
    const before = loads();
    fetchDone(["1009"]);
    await waitFor(() => expect(loads()).toBe(before + 1), { timeout: 3000 });
    pollEnds();
    go();
    await screen.findByText("Article number 9", undefined, { timeout: 3000 });
    await settle(LATER);
    expect(updatedCount(say)).toBe(0);
  });

  it("stays quiet when a scheduled poll ends during a read made on coming back to the tab", async () => {
    const say = vi.spyOn(toasts, "announce");
    const { server, stop, go, loads } = gated();
    await screen.findByText("Article number 1");
    stop();
    server.items = [arrival(9), ...server.items];
    const before = loads();
    vi.spyOn(Date, "now").mockImplementation(() => clockNow() + AWAY_MS);
    setVisibility("hidden");
    vi.spyOn(Date, "now").mockImplementation(() => clockNow() + 2 * AWAY_MS);
    setVisibility("visible");
    await waitFor(() => expect(loads()).toBe(before + 1), { timeout: 3000 });
    pollEnds();
    go();
    await screen.findByText("Article number 9", undefined, { timeout: 3000 });
    await settle(LATER);
    expect(updatedCount(say)).toBe(0);
  });

  it("stays quiet when a held-back fill of an empty list had no refresh", async () => {
    const say = vi.spyOn(toasts, "announce");
    const { server, stop, go, loads } = gated();
    server.items = [];
    await screen.findByText("All caught up");
    stop();
    server.items = [arrival(9)];
    const before = loads();
    fetchDone(["1009"]);
    await waitFor(() => expect(loads()).toBe(before + 1), { timeout: 3000 });
    go();
    await screen.findByText("Article number 9", undefined, { timeout: 3000 });
    await settle(LATER);
    expect(updatedCount(say)).toBe(0);
  });

  it("says List updated once when a refresh ends during a read that a press on the title joined", async () => {
    const say = vi.spyOn(toasts, "announce");
    const { server, stop, go, loads } = gated();
    await screen.findByText("Article number 1");
    place(DOWN);
    server.items = [arrival(9), ...server.items];
    fetchDone(["1009"]);
    await countIs("1 new");
    stop();
    const before = loads();
    await userEvent.setup().click(title());
    await waitFor(() => expect(loads()).toBe(before + 1), { timeout: 3000 });
    refreshEnds();
    go();
    await screen.findByText("Article number 9", undefined, { timeout: 3000 });
    await settle(LATER);
    expect(updatedCount(say)).toBe(1);
  });

  it("says List updated when a fill that failed after a refresh loads on its retry", { timeout: 20_000 }, async () => {
    const say = vi.spyOn(toasts, "announce");
    const { server, loads } = gated();
    server.items = [];
    await screen.findByText("All caught up");
    server.broken = true;
    server.items = [arrival(9)];
    const before = loads();
    refreshEnds();
    fetchDone(["1009"]);
    await waitFor(() => expect(loads()).toBe(before + 1), { timeout: 3000 });
    await settle(300);
    expect(updatedCount(say)).toBe(0);
    server.broken = false;
    await screen.findByText("Article number 9", undefined, { timeout: 8000 });
    await settle(LATER);
    expect(say).toHaveBeenCalledWith("List updated");
  });

  it("stays quiet when the tab comes back and there was no refresh", async () => {
    const say = vi.spyOn(toasts, "announce");
    const { server } = gated();
    await screen.findByText("Article number 1");
    server.items = [arrival(9), ...server.items];
    hiddenFor(AWAY_MS);
    await screen.findByText("Article number 9", undefined, { timeout: 3000 });
    await settle(LATER);
    expect(updatedCount(say)).toBe(0);
  });
});

describe("a layout changed while the list is being read", () => {
  it("drops what was read for the old layout", async () => {
    const { server, stop, go, loads } = gated();
    await screen.findByText("Article number 1");
    stop();
    server.items = [arrival(9), ...server.items];
    const before = loads();
    fetchDone(["1009"]);
    await waitFor(() => expect(loads()).toBe(before + 1));
    act(() => updateDevicePrefs({ layout: "digest" }));
    go();
    await settle();
    const rows = client.getQueryData<{ pages: { items: { id: string }[] }[] }>(keys.items({ view: "unread" }));
    expect(rows?.pages[0]?.items.map((i) => i.id) ?? []).not.toContain("1009");
  });
});

describe("a press on the title while a read is on its way, or fails", () => {
  /** The reader is part-way down with one new article counted. */
  async function counted() {
    const g = gated();
    await screen.findByText("Article number 1");
    place(DOWN);
    g.server.items = [arrival(9), ...g.server.items];
    fetchDone(["1009"]);
    await countIs("1 new");
    return g;
  }

  it("goes to the top at once, says it is loading, and joins the read already on its way", async () => {
    const { server, stop, go, loads } = gated();
    await screen.findByText("Article number 1");
    place(DOWN);
    stop();
    server.items = [arrival(9), ...server.items];
    const before = loads();
    fetchDone(["1009"]);
    await waitFor(() => expect(loads()).toBe(before + 1)); // the look is out
    const scroll = vi.spyOn(list(), "scrollTo");
    await userEvent.setup().click(title());
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ top: 0 }));
    expect(count()).toBe("Loading…");
    go();
    await screen.findByText("Article number 9");
    await settle();
    expect(loads()).toBe(before + 1);
    expect(count()).toBe("");
  });

  it("takes one read for presses that overlap, and what arrives during it joins its result", async () => {
    const { server, stop, go, loads } = await counted();
    stop();
    const before = loads();
    const user = userEvent.setup();
    await user.click(title());
    const scroll = vi.spyOn(list(), "scrollTo");
    await user.click(title()); // during the read the first press began
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ top: 0 }));
    server.items = [arrival(10), ...server.items];
    fetchDone(["1010"]);
    go();
    await screen.findByText("Article number 10");
    expect(screen.getByText("Article number 9")).toBeInTheDocument();
    await settle();
    // The first read, and one more for what arrived while it was out: no new count, no third read.
    expect(loads()).toBe(before + 2);
    expect(count()).toBe("");
    expect(liveStore.get().pendingByFeed).toEqual({});
  });

  it("says so when the read fails, keeps the count, and the next press tries again", async () => {
    const { server } = await counted();
    server.broken = true;
    const user = userEvent.setup();
    await user.click(title());
    expect((await screen.findAllByText(/Couldn't load new articles\./)).length).toBeGreaterThan(0);
    await countIs("1 new");
    expect(liveStore.get().pendingByFeed).toEqual({ "1": 1 });
    expect(screen.getByText("Article number 1")).toBeInTheDocument();
    server.broken = false;
    await user.click(title());
    await screen.findByText("Article number 9");
    expect(liveStore.get().pendingByFeed).toEqual({});
    await waitFor(() => expect(screen.getByTestId("toast-region")).not.toHaveTextContent(/Couldn't load new articles/));
  });

  it("says nothing when a read the reader did not ask for fails", async () => {
    const { server } = gated();
    await screen.findByText("Article number 1");
    server.broken = true;
    server.items = [arrival(9), ...server.items];
    fetchDone(["1009"]);
    await settle();
    expect(screen.queryByText(/Couldn't load/)).toBeNull();
    expect(screen.getByText("Article number 1")).toBeInTheDocument();
  });

  it("does not replace the list under a reader who took a row in hand at the top before the answer came", async () => {
    const { stop, go } = await counted();
    stop();
    await userEvent.setup().click(title());
    place(0);
    fireEvent.keyDown(document.body, { key: "Tab" });
    act(() => list().querySelector<HTMLElement>("[data-item-id] a")!.focus());
    go();
    await settle();
    expect(screen.queryByText("Article number 9")).toBeNull();
  });

  it("does not move a reader who moved the list again before the answer came", async () => {
    const { stop, go } = await counted();
    stop();
    await userEvent.setup().click(title());
    fireEvent.wheel(list());
    place(DOWN);
    go();
    await countIs("1 new");
    await settle();
    expect(screen.queryByText("Article number 9")).toBeNull();
  });
});

describe("an empty list when feeds finish a fetch", () => {
  const firstFetch = (feed: string) => act(() => void handleServerEvent(client, { type: "fetch.done", data: { feed_id: feed, outcome: "ok", new_items: 5, trigger: "subscribe" } } as never));

  it("fills by itself, once for a burst of feeds, instead of staying on All caught up", async () => {
    let items: Items = [];
    const { loads } = open(() => items);
    await screen.findByText("All caught up");
    const before = loads();
    items = [card(1), card(2)];
    firstFetch("1");
    firstFetch("2");
    firstFetch("3");
    await screen.findByText("Article number 1", undefined, { timeout: 3000 });
    await settle();
    expect(loads()).toBe(before + 1);
  });

  it("says it is loading while it fills by itself, and does not count arrivals read meanwhile (#986)", async () => {
    const g = gated();
    g.server.items = [];
    await screen.findByText("All caught up");
    g.stop();
    fetchDone(["1001", "1002"]);
    await screen.findByText("Loading new articles", undefined, { timeout: 3000 });
    expect(screen.getByText("2 new articles arrived.")).toBeInTheDocument();
    expect(screen.queryByText(/Tap the title/)).toBeNull();
    // Mark all, or another device, reads them before the read comes back.
    act(() => void handleServerEvent(client, { type: "items.state", data: { ids: ["1001", "1002"], read: true } } as never));
    await screen.findByText("No unread articles.");
    expect(screen.queryByText("Loading new articles")).toBeNull();
    g.go();
  });

  it("fills an emptied list that counted an arrival under a mouse selection: the row last opened is gone and holds nothing (#986)", async () => {
    let items = five();
    open(() => items, "/l/all");
    await userEvent.setup().click(await screen.findByRole("link", { name: /Article number 1/ }));
    await waitFor(() => expect(window.location.pathname).toBe("/i/1001"));
    act(() => window.history.back());
    await screen.findByText("Article number 2");
    // An article arrives and is counted, not loaded: the selection holds the list.
    items = [arrival(9), ...items];
    fetchDone(["1009"]);
    await countIs("1 new");
    // The five rows go (muted elsewhere), the reader's selection is still the row they opened, and the list is empty.
    items = [arrival(9)];
    act(() => void handleServerEvent(client, { type: "items.state", data: { ids: ["1001", "1002", "1003", "1004", "1005"], muted: true } } as never));
    await screen.findByText("Article number 9");
  });

  it("keeps asking for a tap on the title when its fill failed (#986)", async () => {
    const g = gated();
    g.server.items = [];
    await screen.findByText("All caught up");
    g.server.broken = true;
    fetchDone(["1001"]);
    await screen.findByText(/Tap the title to load it/);
    expect(screen.queryByText("Loading new articles")).toBeNull();
  });

  it("counts nothing for articles it has just loaded by itself", async () => {
    let items: Items = [];
    open(() => items);
    await screen.findByText("All caught up");
    items = [card(1), card(2)];
    fetchDone(["1001", "1002"]);
    await screen.findByText("Article number 1", undefined, { timeout: 3000 });
    await settle(60);
    expect(count()).toBe("");
  });

  it("is still owed its read when that fails, and keeps what it was told of", async () => {
    let items: Items = [];
    let broken = false;
    const { loads } = open(() => items, "/l/unread", { "GET /api/items": () => (broken ? json({ error: "down" }, 500) : json(pageOf(items, null, AS_OF))) });
    await screen.findByText("All caught up");
    broken = true;
    items = [card(1)];
    const before = loads();
    fetchDone(["1001"]);
    await waitFor(() => expect(loads()).toBeGreaterThan(before), { timeout: 3000 });
    await settle(60);
    expect(liveStore.get().pendingByFeed).toEqual({ "1": 1 });
    expect(liveStore.get().arrivalsHandled[scopeKey({ view: "unread" })] ?? 0).toBe(0);
  });

  it("a failed fill tried again once rows are back does not replace them under a menu opened during the read", async () => {
    let items: Items = [];
    let broken = false;
    let release: () => void = () => undefined;
    let hold: Promise<void> | null = null;
    const { loads } = open(() => items, "/l/unread", {
      "GET /api/items": async () => {
        if (hold) await hold;
        return broken ? json({ error: "down" }, 500) : json(pageOf(items, null, AS_OF));
      },
    });
    await screen.findByText("All caught up");
    broken = true;
    items = [card(1)];
    let before = loads();
    fetchDone(["1001"]);
    await waitFor(() => expect(loads()).toBeGreaterThan(before), { timeout: 3000 });
    await settle(60);
    // The rows come back (an Undo), and the server answers again, slowly.
    act(() => client.setQueryData(keys.items({ view: "unread" }), { pages: [pageOf(five(), null, AS_OF)], pageParams: [""] }));
    await screen.findByText("Article number 5");
    broken = false;
    items = [arrival(9), ...five()];
    hold = new Promise<void>((r) => (release = r));
    before = loads();
    act(() => void window.dispatchEvent(new Event("online")));
    await waitFor(() => expect(loads()).toBeGreaterThan(before), { timeout: 3000 });
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    document.body.appendChild(menu);
    hold = null;
    release();
    await settle();
    expect(screen.queryByText("Article number 9")).toBeNull();
    menu.remove();
  });

  it("tries a failed read again by itself", { timeout: 15_000 }, async () => {
    let items: Items = [];
    let broken = false;
    open(() => items, "/l/unread", { "GET /api/items": () => (broken ? json({ error: "down" }, 500) : json(pageOf(items, null, AS_OF))) });
    await screen.findByText("All caught up");
    broken = true;
    items = [card(1)];
    fetchDone(["1001"]);
    await settle(1500);
    broken = false;
    await screen.findByText("Article number 1", undefined, { timeout: 8000 });
  });

  it("loads what a look found once its rows are gone", { timeout: 15_000 }, async () => {
    let items = five();
    open(() => items);
    await screen.findByText("Article number 1");
    place(DOWN);
    items = [arrival(9), ...items];
    fetchDone(["1009"]);
    await countIs("1 new");
    // The reader has dealt with every row.
    act(() => client.setQueryData(keys.items({ view: "unread" }), { pages: [pageOf([], null, AS_OF)], pageParams: [""] }));
    place(0);
    fireEvent.scroll(list());
    await screen.findByText("Article number 9", undefined, { timeout: 3000 });
  });

  it("fills itself once for articles that wait though a look found none of them, and does not offer them", async () => {
    let items = five();
    const { loads } = open(() => items);
    await screen.findByText("Article number 1");
    // Arrived, and read at once (on another device, or by a filter): the list's start does not have it.
    fetchDone(["1009"]);
    await settle(LOOK_DELAY_MS + 500);
    expect(liveStore.get().pendingByFeed).toEqual({ "1": 1 });
    items = [];
    const before = loads();
    act(() => client.setQueryData(keys.items({ view: "unread" }), { pages: [pageOf([], null, AS_OF)], pageParams: [""] }));
    fireEvent.scroll(list());
    await screen.findByText("No unread articles.", undefined, { timeout: 3000 });
    await settle(1000);
    fireEvent.scroll(list());
    fireEvent.focusIn(list());
    await settle(1000);
    expect(loads()).toBe(before + 1);
    expect(liveStore.get().pendingByFeed).toEqual({});
  });

  it("loads an arrival its rows were gone before it looked at", async () => {
    let items = five();
    open(() => items);
    await screen.findByText("Article number 1");
    items = [arrival(9)];
    fetchDone(["1009"]);
    act(() => client.setQueryData(keys.items({ view: "unread" }), { pages: [pageOf([], null, AS_OF)], pageParams: [""] }));
    await screen.findByText("Article number 9", undefined, { timeout: 3000 });
  });

  it("makes the other cached lists stale when it fills itself", async () => {
    let items: Items = [];
    open(() => items);
    await screen.findByText("All caught up");
    client.setQueryData(keys.items({ view: "all" }), { pages: [pageOf([card(5)], null, AS_OF)], pageParams: [undefined] });
    expect(client.getQueryState(keys.items({ view: "all" }))?.isInvalidated).toBe(false);
    items = [card(1)];
    fetchDone(["1001"]);
    await screen.findByText("Article number 1", undefined, { timeout: 3000 });
    expect(client.getQueryState(keys.items({ view: "all" }))?.isInvalidated).toBe(true);
  });

  it("reads for an arrival that landed while the first request was still pending", async () => {
    let items: Items = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    const { loads } = open(() => items, "/l/unread", {
      // The first answer is the empty one that was in flight when the articles arrived; later ones hold them.
      "GET /api/items": async () => {
        if (!first) return json(pageOf(items, null, AS_OF));
        first = false;
        await gate;
        return json(pageOf([], null, AS_OF));
      },
    });
    await settle(30);
    items = [card(1)];
    firstFetch("1");
    await settle(1000);
    release();
    await screen.findByText("Article number 1", undefined, { timeout: 3000 });
    expect(loads()).toBeGreaterThanOrEqual(2);
  });

  it.each(["list", "digest"] as const)("shows an arrival from before Back, when the article page had asked for the list (%s)", { timeout: 15_000 }, async (layout) => {
    fingerOnly();
    if (layout === "digest") updateDevicePrefs({ layout });
    let items = five();
    const held: (() => void)[] = [];
    let slow = true;
    const { loads } = open(five, "/i/1001?from=unread", {
      "GET /api/items": () => {
        const now = json(pageOf(items, null, AS_OF)); // what there is when it is asked
        return slow ? new Promise<Response>((r) => held.push(() => r(now))) : now;
      },
    });
    await screen.findAllByText("Article number 1");
    await waitFor(() => expect(loads()).toBeGreaterThan(0));
    items = [arrival(9), ...items];
    fetchDone(["1009"]);
    await settle(100);
    fireEvent.keyDown(window, { key: "Escape" });
    await screen.findByTestId("list-scroll");
    slow = false;
    act(() => held.forEach((answer) => answer()));
    await screen.findAllByText("Article number 2");
    expect(await screen.findAllByText("Article number 9", {}, { timeout: LOOK_GAP_MS + 5000 })).not.toHaveLength(0);
    expect(count()).toBe("");
  });

  it("reads an empty Muted list again for fetches that brought in only muted articles", async () => {
    const { loads } = open(() => [], "/l/muted");
    await settle(60);
    const before = loads();
    fetchDone([], "scheduled", { new_items: 2, muted_items: 2 });
    await waitFor(() => expect(loads()).toBeGreaterThan(before), { timeout: 3000 });
  });

  it("does not read for a feed that is not in the list's folder or feed", async () => {
    const { loads } = open(() => [], "/l/unread?feed=2");
    await settle(60);
    const before = loads();
    firstFetch("1");
    await settle(1200);
    expect(loads()).toBe(before);
  });

  it("still fills for an arrival after a feed whose arrivals it had handled is gone, with nothing counted as waiting", async () => {
    // Feed 1 brought two fetches and feed 2 one, all handled; feed 1 has since been deleted. A starred list counts no
    // articles as waiting: only the fetches tell it to read.
    const feed = bootstrap.feeds[0]!;
    liveStore.set((s) => ({ ...s, arrivals: { "1": 2, "2": 1 }, arrivalsHandled: { [scopeKey({ view: "starred" })]: 3 } }));
    let items: Items = [];
    const { loads } = open(() => items, "/l/starred", { "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [{ ...feed, id: "2" }, { ...feed, id: "3" }] }) });
    await screen.findByText("No starred articles");
    await settle(60);
    const before = loads();
    items = [card(2)];
    firstFetch("3");
    await screen.findByText("Article number 2", undefined, { timeout: 3000 });
    expect(loads()).toBe(before + 1);
  });

  it("is not kept from a first arrival by what another list has handled", async () => {
    // Another list (all of Starred) has already taken in five arrivals; this feed's list is empty and has seen none.
    liveStore.set((s) => ({ ...s, arrivalsHandled: { [scopeKey({ view: "starred" })]: 5 } }));
    let items: Items = [];
    const { loads } = open(() => items, "/l/unread?feed=1");
    await settle(60);
    const before = loads();
    items = [card(2)];
    firstFetch("1");
    await settle(1300);
    expect(loads()).toBeGreaterThan(before);
  });
});

describe("a list that takes no arrivals, whose read fails", () => {
  function starred(items: () => Items) {
    const server = { broken: false };
    const opened = open(items, "/l/starred", { "GET /api/items": () => (server.broken ? json({ error: "down" }, 500) : json(pageOf(items(), null, AS_OF))) });
    return { server, ...opened };
  }

  it("tries an empty list's fill again by itself", { timeout: 15_000 }, async () => {
    let items: Items = [];
    const { server, loads } = starred(() => items);
    await screen.findByText("No starred articles");
    server.broken = true;
    items = [card(1)];
    const before = loads();
    fetchDone(["1001"]);
    await waitFor(() => expect(loads()).toBeGreaterThan(before), { timeout: 3000 });
    await settle(200);
    server.broken = false;
    await screen.findByText("Article number 1", undefined, { timeout: 8000 });
  });

  it("reads again after a return from five minutes away that failed, once the connection is back", async () => {
    let items = five();
    const { server, loads } = starred(() => items);
    await screen.findByText("Article number 1");
    server.broken = true;
    items = [card(7), ...items];
    const before = loads();
    hiddenFor(AWAY_MS);
    await waitFor(() => expect(loads()).toBeGreaterThan(before), { timeout: 3000 });
    await settle(200);
    expect(screen.queryByText("Article number 7")).toBeNull();
    server.broken = false;
    act(() => void window.dispatchEvent(new Event("online")));
    await screen.findByText("Article number 7", undefined, { timeout: 2000 });
  });
});
