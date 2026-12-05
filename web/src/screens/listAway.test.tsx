import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App, { makeQueryClient } from "@/App";
import { authStore } from "@/api/client";
import { initialLive, liveStore } from "@/api/events";
import { rowMenuStore } from "@/gestures/rowMenu";
import { AWAY_MS } from "@/lib/away";
import { resetDevicePrefs, updateDevicePrefs } from "@/lib/devicePrefs";
import { LIST_PLACE_KEY, newPageLoad } from "@/lib/listPlace";
import { WIDE_QUERY } from "@/lib/useMedia";
import { DEFAULT_PREFS, prefsStore } from "@/lib/prefs";
import { resetUndo } from "@/lib/undo";
import { clearToasts } from "@/shell/toasts";
import { bootstrap, card, detail, json, mockFetch, pageOf } from "@/test/mockApi";
import { wide } from "@/test/media";
import { clearListMemory } from "./ListPane";

// Where the list opens (#965): at the newest article after five minutes or more away, where it was after less, and
// where it was after an article read inside the app, however long that took.

class NoES {
  addEventListener() {}
  close() {}
}

const MINUTE = 60_000;
type Items = ReturnType<typeof card>[];
/** The newest id the list loads with; the thirty articles below are under it. */
const AS_OF = "1030";
const thirty = (): Items => Array.from({ length: 30 }, (_, i) => card(i + 1));
/** An article that arrived after the list loaded and sorts above everything in it. */
const arrival = (n: number): ReturnType<typeof card> => card(n, { sort_at: Math.floor(Date.now() / 1000) + n, published_at: Math.floor(Date.now() / 1000) + n });

beforeEach(() => {
  localStorage.clear();
  clearToasts();
  clearListMemory();
  rowMenuStore.set(null);
  authStore.set("unknown");
  liveStore.set(initialLive);
  resetDevicePrefs();
  resetUndo();
  prefsStore.set({ ...DEFAULT_PREFS });
  updateDevicePrefs({ peekSeen: true });
  vi.stubGlobal("EventSource", NoES);
  // jsdom lays nothing out: without a height to scroll over, the virtualizer clamps every scroll to the top.
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => 100_000 });
});
afterEach(() => {
  delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** `path` null: the page loads at the address already in history. */
function open(items: () => Items, path: string | null = "/l/unread", over: Parameters<typeof mockFetch>[0] = {}) {
  const fetched = mockFetch({
    "GET /api/bootstrap": () => json(bootstrap),
    "GET /api/items": () => json(pageOf(items(), null, AS_OF)),
    ...Object.fromEntries(
      thirty().flatMap((_, i) => [
        [`GET /api/items/${1001 + i}`, () => json(detail(i + 1))],
        [`POST /api/items/${1001 + i}/open`, () => json({ session_key: "k", item: detail(i + 1, { read: true }) })],
      ]),
    ),
    "POST /api/items/mark-read": (_u, init) => json({ changed: JSON.parse(String(init?.body)).ids, restored: [] }),
    "GET /api/settings": () => json({ settings: [], values: {} }),
    "GET /api/filters": () => json({ filters: [] }),
    "GET /api/devices": () => json({ devices: [] }),
    ...over,
  });
  if (path !== null) window.history.replaceState({ idx: 0 }, "", path);
  render(<App client={makeQueryClient({ retry: false })} />);
  return { ...fetched, loads: () => fetched.calls.filter((c) => c.url.pathname === "/api/items").length };
}

const settle = (ms = 80) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const list = () => screen.getByTestId("list-scroll");
/** The reader scrolls the list to `top`, as a browser reports it. */
function readerScrollsTo(top: number) {
  Object.defineProperty(list(), "scrollTop", { configurable: true, writable: true, value: top });
  fireEvent.wheel(list());
  fireEvent.scroll(list());
}
/** Go to another address inside the app, as a link does. */
const goTo = (path: string) =>
  act(() => {
    window.history.pushState({ idx: 1 }, "", path);
    window.dispatchEvent(new PopStateEvent("popstate", { state: { idx: 1 } }));
  });
const setVisibility = (state: "visible" | "hidden") => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
};
/** The tab is hidden for `ms`, during which `meanwhile` happens, and then shown again. */
function away(ms: number, meanwhile: () => void = () => undefined) {
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  setVisibility("hidden");
  meanwhile();
  now += ms;
  setVisibility("visible");
  return clock;
}
/** Where the list scrolled itself to. */
function scrolls() {
  const spy = vi.spyOn(Element.prototype, "scrollTo");
  return () => spy.mock.calls.map((c) => (c[0] as ScrollToOptions).top);
}
const storedPlace = (): { id: string } | undefined => (JSON.parse(localStorage.getItem(LIST_PLACE_KEY) ?? "{}") as Record<string, { id: string }>).unread;
const keep = (id: string, scrolledAgo: number, leftAgo: number) =>
  localStorage.setItem(LIST_PLACE_KEY, JSON.stringify({ unread: { id, at: Date.now() - scrolledAgo, left: Date.now() - leftAgo } }));

describe("a fresh page load", () => {
  it("opens at the newest article when the place was left five minutes ago or more, and forgets the place", async () => {
    keep("1007", AWAY_MS + MINUTE, AWAY_MS + MINUTE);
    const tops = scrolls();
    open(thirty);
    await screen.findByText("Article number 1");
    await settle();
    expect(tops().some((t) => (t ?? 0) > 0)).toBe(false);
    expect(storedPlace()).toBeUndefined();
    // Leaving again without scrolling must not bring the old place back as a fresh one.
    act(() => void window.dispatchEvent(new Event("pagehide")));
    expect(storedPlace()).toBeUndefined();
  });

  it("restores a place left less than five minutes ago, however long ago the list was last scrolled", async () => {
    keep("1007", 120 * MINUTE, AWAY_MS - MINUTE);
    const tops = scrolls();
    open(thirty);
    await screen.findByText("Article number 1");
    await waitFor(() => expect(tops().some((t) => (t ?? 0) > 0)).toBe(true));
    expect(storedPlace()?.id).toBe("1007");
  });
});

describe("a tab that stayed alive", () => {
  it("returns to the top with the new articles loaded after five minutes or more hidden", async () => {
    let items = thirty();
    open(() => items);
    await screen.findByText("Article number 1");
    readerScrollsTo(900);
    const tops = scrolls();
    // Nothing is heard of the new article while hidden: the stream of a hidden tab is often cut.
    away(AWAY_MS, () => (items = [arrival(31), ...items]));
    await screen.findByText("Article number 31");
    expect(tops()).toContain(0);
    expect(storedPlace()).toBeUndefined();
  });

  it("keeps its place after a shorter absence", async () => {
    let items = thirty();
    const { loads } = open(() => items);
    await screen.findByText("Article number 1");
    readerScrollsTo(900);
    const tops = scrolls();
    const before = loads();
    away(AWAY_MS - 1000, () => (items = [arrival(31), ...items]));
    await settle();
    expect(tops()).not.toContain(0);
    expect(loads()).toBe(before);
    expect(screen.queryByText("Article number 31")).toBeNull();
  });

  it("keeps an open article open, and the list beside it as it is", async () => {
    wide();
    let items = thirty();
    const { loads } = open(() => items, "/i/1001?from=unread");
    await screen.findByText("Article number 2");
    const tops = scrolls();
    const before = loads();
    away(AWAY_MS, () => (items = [arrival(31), ...items]));
    await settle();
    expect(window.location.pathname).toBe("/i/1001");
    expect(tops()).not.toContain(0);
    expect(loads()).toBe(before);
  });

  it("keeps what it has, goes to the top and says nothing when the new articles cannot be fetched", async () => {
    const items = thirty();
    let broken = false;
    open(() => items, "/l/unread", { "GET /api/items": () => (broken ? json({ error: "down" }, 500) : json(pageOf(items, null, AS_OF))) });
    await screen.findByText("Article number 1");
    readerScrollsTo(900);
    const tops = scrolls();
    broken = true;
    away(AWAY_MS);
    await settle();
    expect(tops()).toContain(0);
    expect(screen.getByText("Article number 1")).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't load/)).toBeNull();
  });

  it("leaves the list alone when an article was opened before the return's read answered", async () => {
    wide();
    let items = thirty();
    let hold: Promise<void> | undefined;
    let release = () => undefined as void;
    open(() => items, "/l/unread", {
      "GET /api/items": async () => {
        await hold;
        return json(pageOf(items, null, AS_OF));
      },
    });
    await screen.findByText("Article number 1");
    away(AWAY_MS, () => {
      hold = new Promise<void>((r) => (release = r));
      items = [arrival(31), ...items];
    });
    // Opened with no touch or key on the list (history, a link elsewhere on the page).
    goTo("/i/1001?from=unread");
    await settle();
    release();
    await settle();
    expect(screen.queryByText("Article number 31")).toBeNull();
  });

  it("only goes to the top while offline", async () => {
    const items = thirty();
    const { loads } = open(() => items);
    await screen.findByText("Article number 1");
    readerScrollsTo(900);
    const tops = scrolls();
    const before = loads();
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false });
    away(AWAY_MS);
    await settle();
    expect(tops()).toContain(0);
    expect(loads()).toBe(before);
  });

  it("marks none of the skipped rows read when it goes to the top", async () => {
    prefsStore.set({ ...DEFAULT_PREFS, markReadOnScroll: true });
    let items = thirty();
    const { calls } = open(() => items);
    await screen.findByText("Article number 1");
    const marked = () => calls.filter((c) => c.method === "POST" && c.url.pathname === "/api/items/mark-read").flatMap((c) => JSON.parse(String(c.init?.body)).ids as string[]);
    away(AWAY_MS, () => (items = [arrival(31), arrival(32), arrival(33), ...items]));
    await screen.findByText("Article number 33");
    // The scroll the browser reports for the jump to the top, and the settle after it.
    Object.defineProperty(list(), "scrollTop", { configurable: true, writable: true, value: 0 });
    fireEvent.scroll(list());
    await settle(900);
    expect(marked()).toEqual([]);
  });
});

describe("a list left for another screen", () => {
  it("is stamped as it is left, not when the app is hidden later", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    open(thirty);
    await screen.findByText("Article number 1");
    readerScrollsTo(900);
    await settle(500);
    expect(storedPlace()).toBeDefined();
    now += 20 * MINUTE;
    goTo("/settings");
    await waitFor(() => expect(screen.queryByTestId("list-scroll")).toBeNull());
    const leftList = now;
    now += 20 * MINUTE;
    act(() => void window.dispatchEvent(new Event("pagehide")));
    expect(storedPlace()).toMatchObject({ left: leftList });
  });
});

describe("the list on screen at a return from five minutes or more away", () => {
  it("keeps where the reader then is when it is drawn again for a new width", async () => {
    let isWide = false;
    const changes = new Set<() => void>();
    vi.stubGlobal("matchMedia", (query: string) => ({
      get matches() {
        return isWide && query.includes(WIDE_QUERY);
      },
      media: query,
      onchange: null,
      addEventListener: (_: string, cb: () => void) => void changes.add(cb),
      removeEventListener: (_: string, cb: () => void) => void changes.delete(cb),
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    }));
    open(thirty);
    await screen.findByText("Article number 1");
    // Left once before the absence, and come back to.
    goTo("/settings");
    await waitFor(() => expect(screen.queryByTestId("list-scroll")).toBeNull());
    goTo("/l/unread");
    await screen.findByText("Article number 1");
    await settle();
    // Offline, so the return keeps the rows it has and only goes to the top.
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false });
    const clock = away(AWAY_MS);
    await settle();
    readerScrollsTo(900);
    await settle(500);
    const tops = scrolls();
    const before = list();
    isWide = true;
    act(() => {
      for (const cb of [...changes]) cb();
    });
    await waitFor(() => expect(list()).not.toBe(before));
    await waitFor(() => expect(tops()).toContain(900));
    clock.mockRestore();
  });
});

describe("a list left for another list, while the page is hidden", () => {
  async function leftForFeed() {
    open(thirty);
    await screen.findByText("Article number 1");
    readerScrollsTo(900);
    await settle(500);
    goTo("/l/unread?feed=1");
    await waitFor(() => expect(window.location.search).toBe("?feed=1"));
    await settle();
  }

  it("opens at its newest article after five minutes or more, as a reloaded page does", async () => {
    await leftForFeed();
    away(AWAY_MS).mockRestore();
    await settle();
    const tops = scrolls();
    goTo("/l/unread");
    await screen.findByText("Article number 1");
    await settle(300);
    expect(tops()).not.toContain(900);
  });

  it("opens at its newest article after five minutes or more with an article open over the other list", async () => {
    await leftForFeed();
    const link = list().querySelector<HTMLElement>("[data-item-id] a")!;
    await userEvent.setup().click(link);
    await waitFor(() => expect(window.location.pathname).toMatch(/^\/i\//));
    away(AWAY_MS).mockRestore();
    const tops = scrolls();
    goTo("/l/unread");
    await screen.findByText("Article number 1");
    await settle(300);
    expect(tops()).not.toContain(900);
  });
});

describe("a list left for another screen, while the page is hidden", () => {
  async function leftForSettings() {
    open(thirty);
    await screen.findByText("Article number 1");
    readerScrollsTo(900);
    await settle(500);
    goTo("/settings");
    await waitFor(() => expect(screen.queryByTestId("list-scroll")).toBeNull());
  }

  it("opens at its newest article after five minutes or more, as a reloaded page does", async () => {
    await leftForSettings();
    away(AWAY_MS).mockRestore();
    const tops = scrolls();
    goTo("/l/unread");
    await screen.findByText("Article number 1");
    await settle(300);
    expect(tops()).not.toContain(900);
    expect(storedPlace()).toBeUndefined();
  });

  it("keeps its place after a shorter absence", async () => {
    await leftForSettings();
    away(AWAY_MS - 1000).mockRestore();
    const tops = scrolls();
    goTo("/l/unread");
    await screen.findByTestId("list-scroll");
    await waitFor(() => expect(tops()).toContain(900));
  });
});

describe("a page loaded on an article (a reload, or a tab the browser threw away)", () => {
  function loadOnArticle() {
    window.history.replaceState({ idx: 0 }, "", "/l/unread");
    window.history.pushState({ idx: 1 }, "", "/i/1001?from=unread");
    newPageLoad();
    open(thirty, null);
  }

  it("goes back to the list's place, however long ago the list was left", async () => {
    keep("1007", 120 * MINUTE, AWAY_MS + MINUTE);
    const tops = scrolls();
    loadOnArticle();
    await screen.findByText("Article number 1");
    act(() => window.history.back());
    await screen.findByTestId("list-scroll");
    await waitFor(() => expect(tops().some((t) => (t ?? 0) > 0)).toBe(true));
    expect(storedPlace()?.id).toBe("1007");
  });

  it("stamps the place of the list the article covers when the page is hidden", async () => {
    keep("1007", MINUTE, MINUTE);
    loadOnArticle();
    await screen.findByText("Article number 1");
    const hiddenAt = Date.now();
    setVisibility("hidden");
    expect((storedPlace() as { left?: number } | undefined)?.left).toBeGreaterThanOrEqual(hiddenAt);
  });
});

describe("a list only seen under an article opened from another screen", () => {
  it("opens at its newest article when its place was left five minutes ago or more", async () => {
    localStorage.setItem(LIST_PLACE_KEY, JSON.stringify({ all: { id: "1007", at: Date.now() - AWAY_MS - MINUTE, left: Date.now() - AWAY_MS - MINUTE } }));
    window.history.replaceState({ idx: 0 }, "", "/settings");
    newPageLoad();
    open(thirty, null);
    await settle();
    goTo("/i/1001?from=all");
    await screen.findByText("Article number 1");
    goTo("/settings");
    await waitFor(() => expect(window.location.pathname).toBe("/settings"));
    await settle();
    const tops = scrolls();
    goTo("/l/all");
    await screen.findByTestId("list-scroll");
    await settle(300);
    expect(tops().some((t) => (t ?? 0) > 0)).toBe(false);
  });
});

describe("an article read inside the app", () => {
  it("is come back from to the same place, however long it took", async () => {
    const items = thirty();
    open(() => items);
    await screen.findByText("Article number 1");
    readerScrollsTo(900);
    await settle(500);
    const link = list().querySelector<HTMLElement>("[data-item-id] a")!;
    await userEvent.setup().click(link);
    await waitFor(() => expect(window.location.pathname).toMatch(/^\/i\//));
    const clock = away(60 * MINUTE);
    const tops = scrolls();
    act(() => window.history.back());
    await screen.findByTestId("list-scroll");
    await waitFor(() => expect(tops()).toContain(900));
    await settle(600); // nothing sends it to the top afterwards either
    clock.mockRestore();
    expect(tops()).not.toContain(0);
  });
});

describe("a search result read inside the app", () => {
  it("is come back from to the same place and row, however long it took", async () => {
    open(thirty, "/search?q=story");
    await screen.findByText("Article number 1");
    readerScrollsTo(900);
    await settle(500);
    const link = list().querySelector<HTMLElement>("[data-item-id] a")!;
    const id = link.closest<HTMLElement>("[data-item-id]")!.dataset.itemId;
    await userEvent.setup().click(link);
    await waitFor(() => expect(window.location.pathname).toMatch(/^\/i\//));
    const clock = away(60 * MINUTE);
    const tops = scrolls();
    act(() => window.history.back());
    await screen.findByTestId("list-scroll");
    await waitFor(() => expect(tops()).toContain(900));
    await settle(600);
    clock.mockRestore();
    expect(tops()).not.toContain(0);
    expect(list().querySelector(`[data-item-id="${id}"] [data-selected], [data-item-id="${id}"][data-selected]`)).not.toBeNull();
  });
});
