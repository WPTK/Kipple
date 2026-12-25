import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App, { makeQueryClient } from "@/App";
import { authStore } from "@/api/client";
import { handleServerEvent, initialLive, liveStore } from "@/api/events";
import type { ServerEvent } from "@/api/types";
import { keys } from "@/api/queries";
import { updateDevicePrefs } from "@/lib/devicePrefs";
import { DEFAULT_PREFS, prefsStore, updatePrefs } from "@/lib/prefs";
import { clearToasts } from "@/shell/toasts";
import { bootstrap, card, detail, json, mockFetch, pageOf } from "@/test/mockApi";
import { LIST_PLACE_KEY } from "@/lib/listPlace";
import { clearListMemory } from "./ListPane";

class NoES {
  addEventListener() {}
  close() {}
}

/** Remembers HTMLElement.prototype's own descriptors for `names`; the returned function puts them back (or removes the
 * property where there was none, so the one on Element.prototype shows through again). */
function keepProps(names: string[]): () => void {
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  const was = names.map((n) => [n, Object.getOwnPropertyDescriptor(proto, n)] as const);
  return () => {
    for (const [n, d] of was) {
      if (d) Object.defineProperty(proto, n, d);
      else delete proto[n];
    }
  };
}

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

/** Animation frames that run only when the test asks for one, so what a frame shows never hangs on the machine's pace. */
function framesByHand(): () => Promise<void> {
  const waiting = new Map<number, FrameRequestCallback>();
  let ids = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => (waiting.set(++ids, cb), ids));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => waiting.delete(id));
  return async () => {
    const due = [...waiting.values()];
    waiting.clear();
    act(() => due.forEach((cb) => cb(performance.now())));
    await pass(0);
  };
}

function go(path: string) {
  window.history.replaceState({ idx: 0 }, "", path);
  return render(<App client={makeQueryClient({ retry: false })} />);
}

/** The cards are dated back from now an hour apart, and the list puts a header at each change of day, so where the
 * headers fall (and so which row is at a given offset) depends on the time of day a test runs at. Every test here
 * runs at this local noon instead, with the clock running on from it. The timeouts are faked with it, so a test that
 * lets time pass steps the clock instead of waiting on the machine. */
const NOON = new Date(2026, 9, 15, 12, 0, 0);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], shouldAdvanceTime: true, now: NOON });
  authStore.set("unknown");
  liveStore.set(initialLive);
  vi.stubGlobal("EventSource", NoES);
  clearToasts();
  clearListMemory();
  prefsStore.set(DEFAULT_PREFS);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  prefsStore.set(DEFAULT_PREFS);
});

describe("mark-read-on-scroll only marks rows actually seen", () => {
  it("a jump that skips straight past rows never renders them does not mark those rows read", async () => {
    updatePrefs({ markReadOnScroll: true });
    const cards = Array.from({ length: 60 }, (_, i) => card(i + 1));
    const { calls } = mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf(cards)),
      "POST /api/items/mark-read": (_u, init) => json({ changed: JSON.parse(String(init?.body)).ids, restored: [] }),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      go("/l/unread");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      const scroller = screen.getByTestId("list-scroll");
      // Jump straight to the far end, the way a restored stale offset (or any other programmatic jump) would,
      // without ever rendering the rows in between.
      act(() => {
        scroller.scrollTop = 50_000;
        scroller.dispatchEvent(new Event("scroll"));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      act(() => {
        scroller.dispatchEvent(new Event("scroll"));
      });
      // Let the 700ms settle timer fire.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(800);
      });
      const marked = calls
        .filter((c) => c.method === "POST" && c.url.pathname === "/api/items/mark-read")
        .flatMap((c) => JSON.parse(String(c.init?.body)).ids as string[]);
      // The middle of the list was never on screen at any point (mount rendered only the top handful, then the
      // jump landed at the bottom): none of those ids may have been sent as "scrolled past".
      const middleIds = cards.slice(15, 45).map((c) => c.id);
      expect(marked.some((id) => middleIds.includes(id))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("navigating away before the 700ms settle still marks genuinely-seen rows read (flush on unmount)", async () => {
    updatePrefs({ markReadOnScroll: true });
    const cards = Array.from({ length: 30 }, (_, i) => card(i + 1));
    const detailRoutes: Record<string, () => Response> = {};
    for (const c of cards) {
      detailRoutes[`GET /api/items/${c.id}`] = () =>
        json({ ...c, content_html: "<p>body</p>", fulltext: { mode: null, effective: 0, available: false, error: null }, enclosures: [], feed: { id: "1", title: "Example Feed", site_url: "https://example.com" }, trimmed: false });
      detailRoutes[`POST /api/items/${c.id}/open`] = () => json({ session_key: "k", item: { ...c, read: true } });
    }
    const { calls } = mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf(cards)),
      ...detailRoutes,
      "POST /api/items/mark-read": (_u, init) => json({ changed: JSON.parse(String(init?.body)).ids, restored: [] }),
    });
    const { container } = go("/l/unread");
    await screen.findByText("Article number 1");
    const scroller = screen.getByTestId("list-scroll");
    // Every row is as tall as the list here: the first article comes on screen, then is scrolled past.
    for (const top of [900, 6000])
      act(() => {
        scroller.scrollTop = top;
        scroller.dispatchEvent(new Event("scroll"));
      });
    // Well under the 700ms settle: nothing has been sent yet.
    expect(calls.some((c) => c.method === "POST" && c.url.pathname === "/api/items/mark-read")).toBe(false);
    // Navigate to an article (on a narrow layout, ListPane unmounts) before the settle timer ever fires. Click
    // whichever row is actually rendered after the scroll (the exact index depends on the layout's row height
    // estimate); the point is that ANY navigation away must flush the pending settle, not just one specific id.
    const link = container.querySelector<HTMLElement>("[data-item-id] a");
    expect(link).not.toBeNull();
    act(() => link?.click());
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url.pathname === "/api/items/mark-read")).toBe(true));
  });
});

describe("a place in a list that is fetched again", () => {
  // jsdom lays nothing out and its scrollTo does nothing: here the list has room to scroll, and does, as in a browser.
  let restoreProps = () => {};
  /** Where the list scrolled itself to. */
  const scrolls: number[] = [];
  beforeEach(() => {
    scrolls.length = 0;
    restoreProps = keepProps(["scrollHeight"]);
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, value: 50_000 });
    vi.spyOn(Element.prototype, "scrollTo").mockImplementation(function (this: Element, opts?: ScrollToOptions | number) {
      if (typeof opts !== "object" || opts.top === undefined) return;
      scrolls.push(opts.top);
      this.scrollTop = opts.top;
      this.dispatchEvent(new Event("scroll"));
    });
  });
  afterEach(() => restoreProps());

  it("resets to the top once the list actually refetches, instead of holding an old place over new rows", async () => {
    const cards = Array.from({ length: 30 }, (_, i) => card(i + 1));
    let asOf = "100";
    mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf(cards, null, asOf)),
      "GET /api/feeds": () => json([]),
    });
    const qc = makeQueryClient({ retry: false });
    window.history.replaceState({ idx: 0 }, "", "/l/unread");
    render(<App client={qc} />);
    await screen.findByText("Article number 1");
    const scroller = screen.getByTestId("list-scroll");
    act(() => {
      scroller.scrollTop = 900;
      scroller.dispatchEvent(new Event("scroll"));
    });

    // Leave the list (in-app navigation, not a full remount — ListPane unmounts, the module-scope memory of the
    // place does not) while a background invalidation elsewhere (a mute, mark-all-read, a resync) marks
    // it stale without an immediate refetch, the way dropFromLists/invalidateLists do it: the cache keeps the
    // old as_of right up until something remounts the query and its own refetch-on-mount lands.
    const user = userEvent.setup();
    await user.click(screen.getByRole("link", { name: /Feeds/ }));
    await act(async () => {
      await qc.invalidateQueries({ queryKey: keys.items({ view: "unread" }), refetchType: "none" });
    });
    asOf = "200";
    // The place the device holds for the list, as the reader left it.
    localStorage.setItem(LIST_PLACE_KEY, JSON.stringify({ unread: { id: cards[9]!.id, at: Date.now() } }));

    await user.click(within(screen.getByRole("navigation", { name: "Primary" })).getByRole("link", { name: /Articles/ }));
    // The first paint still serves the stale cached page (as_of "100", as when the reader left): the list comes back
    // scrolled down. Its own refetch on mount lands moments later with as_of "200", and the list goes to its top.
    const back = await screen.findByTestId("list-scroll");
    await waitFor(() => expect(scrolls).toContain(900));
    await waitFor(() => expect(back.scrollTop).toBe(0));
    // At its top the list has no place to come back to: one kept would be stamped as fresh when the page is left.
    expect(JSON.parse(localStorage.getItem(LIST_PLACE_KEY) ?? "{}").unread).toBeUndefined();
  });

  it("does not throw a reader back to the top when the list's data changes later in the visit", async () => {
    const cards = Array.from({ length: 30 }, (_, i) => card(i + 1));
    mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf(cards, null, "100")),
      "GET /api/feeds": () => json([]),
    });
    const qc = makeQueryClient({ retry: false });
    window.history.replaceState({ idx: 0 }, "", "/l/unread");
    render(<App client={qc} />);
    await screen.findByText("Article number 1");
    act(() => {
      const s = screen.getByTestId("list-scroll");
      s.scrollTop = 900;
      s.dispatchEvent(new Event("scroll"));
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole("link", { name: /Feeds/ }));
    // Back with nothing changed: the place is good, and no later change of the list is judged against it.
    await user.click(within(screen.getByRole("navigation", { name: "Primary" })).getByRole("link", { name: /Articles/ }));
    const back = await screen.findByTestId("list-scroll");
    await pass(50);
    expect(back.scrollTop).toBe(900);
    // Later in the same visit the list's watermark moves (a resync, a bulk mark elsewhere refetching the list).
    act(() => {
      qc.setQueryData(keys.items({ view: "unread" }), { pageParams: [""], pages: [pageOf(cards, null, "300")] });
    });
    await pass(50);
    expect(back.scrollTop).toBe(900);
  });
});

describe("coming back to a long list (#94)", () => {
  // jsdom has no layout, so the rows get the height Chromium measured for a text-only Editorial row at 1280 px (232),
  // against the layout's estimate of 190, and the list an 800 px viewport. jsdom's scrollTo is a no-op (setup.ts);
  // here it scrolls and fires "scroll" the way a browser does, because the bug needs the scroll event that restoring
  // the offset causes. What this cannot show is paint: it reads the rows' transforms, not where a browser drew them.
  const ROW = 232;
  const VIEWPORT = 800;
  let restoreBox = () => {};
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.dataset.testid === "list-scroll" ? VIEWPORT : ROW;
      },
    });
    // How far the list can scroll: the virtualizer never scrolls past it (jsdom's own is 0).
    restoreBox = keepProps(["clientHeight", "scrollHeight"]);
    const box = { clientHeight: VIEWPORT, scrollHeight: 100 * ROW };
    for (const [name, value] of Object.entries(box)) {
      Object.defineProperty(HTMLElement.prototype, name, {
        configurable: true,
        get(this: HTMLElement) {
          return this.dataset.testid === "list-scroll" ? value : 0;
        },
      });
    }
    // Reports the same heights; setup.ts's own observer reports 800 for everything.
    class SizedRO {
      constructor(private cb: ResizeObserverCallback) {}
      observe(el: HTMLElement) {
        const h = el.offsetHeight;
        this.cb([{ target: el, contentRect: { width: 375, height: h }, borderBoxSize: [{ inlineSize: 375, blockSize: h }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", SizedRO);
  });
  afterEach(() => {
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, value: 800 });
    restoreBox();
  });

  const rowsOf = (scroller: HTMLElement) =>
    [...scroller.querySelectorAll<HTMLElement>("[data-index]")]
      .map((el) => ({
        id: el.querySelector<HTMLElement>("[data-item-id]")?.dataset.itemId ?? `header ${el.dataset.index}`,
        top: Number(/translateY\((-?[\d.]+)px\)/.exec(el.style.transform)?.[1]),
      }))
      .sort((a, b) => a.top - b.top);
  const rowAt = (scroller: HTMLElement, offset: number) => rowsOf(scroller).find((r) => r.top <= offset && offset < r.top + ROW)?.id;
  /** How far apart the mounted rows stand: all ROW when none kept its estimated height. Not counting the list's Tab
   * stop (the first row here), which stays mounted however far the list has scrolled from it. */
  const steps = (scroller: HTMLElement) => {
    const stop = scroller.querySelector("[data-item-id] a:not([tabindex='-1'])")?.closest<HTMLElement>("[data-item-id]")?.dataset.itemId;
    const rows = rowsOf(scroller).filter((r) => r.id !== stop);
    expect(rows.length).toBeGreaterThan(2);
    return [...new Set(rows.slice(1).map((r, i) => r.top - (rows[i] as { top: number }).top))];
  };

  it("goes back to where it was when Mark above as read is undone", async () => {
    vi.spyOn(Element.prototype, "scrollTo").mockImplementation(function (this: Element, opts?: ScrollToOptions | number) {
      if (typeof opts !== "object" || opts.top === undefined) return;
      this.scrollTop = Math.max(0, opts.top);
      this.dispatchEvent(new Event("scroll"));
    });
    const cards = Array.from({ length: 40 }, (_, i) => card(i + 1));
    const above = cards.slice(0, 9).map((c) => c.id);
    mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf(cards, null, "100")),
      "POST /api/items/mark-read": () => json({ changed: above, count: above.length, ledger_ids: [], restored: [], kept: [], undoable: true }),
    });
    window.history.replaceState({ idx: 0 }, "", "/l/unread");
    render(<App client={makeQueryClient({ retry: false })} />);
    await screen.findByText("Article number 1");
    const scroller = screen.getByTestId("list-scroll");
    for (let y = ROW; y <= 2200; y += ROW) {
      act(() => {
        scroller.scrollTop = y;
        scroller.dispatchEvent(new Event("scroll"));
      });
      await pass(20);
    }
    await pass(500);
    const was = scroller.scrollTop;
    /** How far below the top of the list the article is. */
    const placeOf = (id: string) => rowsOf(scroller).find((r) => r.id === id)!.top - scroller.scrollTop;
    const at = cards[9]!.id;
    const y = placeOf(at);
    expect(Math.abs(y)).toBeLessThan(VIEWPORT);

    const user = userEvent.setup();
    const row = scroller.querySelector<HTMLElement>(`[data-item-id="${at}"]`)!;
    await user.click(within(row).getByRole("button", { name: /^More actions/ }));
    await user.click(await screen.findByRole("menuitem", { name: "Mark above as read" }));
    await pass(600);
    expect(scroller.scrollTop).toBeLessThan(was - 1000);
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await pass(600);
    expect(placeOf(at)).toBe(y);
    expect(scroller.scrollTop).toBe(was);
  });

  it("goes back there though the list, too short at first, gets shorter and long again before it is looked at", async () => {
    let height = 100 * ROW;
    const end = () => height - VIEWPORT;
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.dataset.testid === "list-scroll" ? height : 0;
      },
    });
    vi.spyOn(Element.prototype, "scrollTo").mockImplementation(function (this: Element, opts?: ScrollToOptions | number) {
      if (typeof opts !== "object" || opts.top === undefined) return;
      this.scrollTop = Math.min(end(), Math.max(0, opts.top));
      setTimeout(() => this.dispatchEvent(new Event("scroll")), 0);
    });
    const cards = Array.from({ length: 40 }, (_, i) => card(i + 1));
    const above = cards.slice(0, 9).map((c) => c.id);
    mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf(cards, null, "100")),
      "POST /api/items/mark-read": () => json({ changed: above, count: above.length, ledger_ids: [], restored: [], kept: [], undoable: true }),
    });
    window.history.replaceState({ idx: 0 }, "", "/l/unread");
    render(<App client={makeQueryClient({ retry: false })} />);
    await screen.findByText("Article number 1");
    const scroller = screen.getByTestId("list-scroll");
    for (let y = ROW; y <= 2200; y += ROW) {
      act(() => {
        scroller.scrollTop = y;
        scroller.dispatchEvent(new Event("scroll"));
      });
      await pass(20);
    }
    await pass(500);
    const was = scroller.scrollTop;
    const row = scroller.querySelector<HTMLElement>(`[data-item-id="${cards[9]!.id}"]`)!;
    await userEvent.click(within(row).getByRole("button", { name: /^More actions/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Mark above as read" }));
    await pass(600);
    // The rows come back low, as they left: the list can go no further than its end.
    height = VIEWPORT + 163;
    await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await pass(100);
    expect(scroller.scrollTop).toBe(163);
    // What stood below them goes, the browser takes the list to its new end, and the rows are as high as they were.
    act(() => {
      height = 100 * ROW;
      scroller.scrollTop = 119;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await pass(600);
    expect(scroller.scrollTop).toBe(was);
  });

  describe("after a look at something else on a phone, Undo of Mark above as read", () => {
    const cards = Array.from({ length: 40 }, (_, i) => card(i + 1));
    const list = () => screen.getByTestId("list-scroll");
    const yOf = (id: string) => (rowsOf(list()).find((r) => r.id === id)?.top ?? NaN) - list().scrollTop;
    /** Reads down to `far` and marks the articles above the one there, which takes the list to its top. `items` answers
     * for the list, with `above` while they are marked. */
    async function markAbove(asOf: () => string, far = 2200, items = (_url: URL, _marked: string[]) => pageOf(cards, null, asOf())) {
      // As a browser does, the list hears of a scroll of its own later, not in the middle of it.
      vi.spyOn(Element.prototype, "scrollTo").mockImplementation(function (this: Element, opts?: ScrollToOptions | number) {
        if (typeof opts !== "object" || opts.top === undefined) return;
        this.scrollTop = Math.max(0, opts.top);
        setTimeout(() => this.dispatchEvent(new Event("scroll")), 0);
      });
      const nth = Math.floor(far / ROW);
      const above = cards.slice(0, nth).map((c) => c.id);
      let marked: string[] = [];
      mockFetch({
        "GET /api/bootstrap": () => json(bootstrap),
        "GET /api/items": (url) => json(items(url, marked)),
        "GET /api/feeds": () => json([]),
        ...Object.fromEntries(cards.map((c, i) => [`GET /api/items/${c.id}`, () => json(detail(i + 1))])),
        "POST /api/items/mark-read": (_url, init) => ((marked = (JSON.parse(String(init?.body)) as { read: boolean }).read ? above : []), json({ changed: above, count: above.length, ledger_ids: [], restored: [], kept: [], undoable: true })),
      });
      const qc = makeQueryClient({ retry: false });
      window.history.replaceState({ idx: 0 }, "", "/l/unread");
      render(<App client={qc} />);
      await screen.findByText("Article number 1");
      for (let y = ROW; y <= far; y += ROW) {
        act(() => {
          list().scrollTop = y;
          list().dispatchEvent(new Event("scroll"));
        });
        await pass(20);
      }
      await pass(500);
      const was = list().scrollTop;
      const row = list().querySelector<HTMLElement>(`[data-item-id="${cards[nth]!.id}"]`)!;
      const y = yOf(cards[nth]!.id);
      await userEvent.click(within(row).getByRole("button", { name: /^More actions/ }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Mark above as read" }));
      await pass(600);
      expect(list().scrollTop).toBeLessThan(was - 1000);
      return { was, y, qc, first: cards[nth]!.id };
    }
    const open = async (n: number) => {
      await userEvent.click(await screen.findByText(`Article number ${n}`));
      await waitFor(() => expect(screen.queryByTestId("list-scroll")).toBeNull());
      await pass(100);
    };
    const back = async () => {
      act(() => window.history.back());
      await screen.findByTestId("list-scroll");
      await pass(600);
    };
    const undo = async () => {
      await userEvent.click(await screen.findByRole("button", { name: "Undo" }));
      await pass(600);
    };

    it("goes back to where the list was", async () => {
      const { was } = await markAbove(() => "100");
      await open(11);
      await back();
      expect(list().scrollTop).toBeLessThan(was - 1000);
      await undo();
      expect(list().scrollTop).toBe(was);
    });

    it("goes back to where the list was, on its second page, when it was read again without the articles", async () => {
      const { qc, first, y } = await markAbove(() => "2000", 35 * ROW, (url, marked) => {
        const unread = cards.filter((c) => !marked.includes(c.id));
        const from = Number(url.searchParams.get("cursor") ?? 0);
        return pageOf(unread.slice(from, from + 30), from + 30 < unread.length ? String(from + 30) : null, "2000");
      });
      await userEvent.click(screen.getByRole("link", { name: /Feeds/ }));
      await act(async () => {
        await qc.invalidateQueries({ queryKey: keys.items({ view: "unread" }), refetchType: "none" });
      });
      await userEvent.click(within(screen.getByRole("navigation", { name: "Primary" })).getByRole("link", { name: /Articles/ }));
      await screen.findByTestId("list-scroll");
      await pass(600);
      expect(rowsOf(list()).find((r) => !r.id.startsWith("header"))!.id).toBe(first);
      await undo();
      await pass(600);
      expect(yOf(first)).toBe(y);
    });

    it("stays at the article read last with Next", async () => {
      await markAbove(() => "100");
      await open(11);
      for (let i = 0; i < 6; i++) {
        act(() => screen.getAllByRole("button", { name: "Next article" })[0]!.click());
        await pass(100);
      }
      await back();
      const y = () => yOf(cards[16]!.id);
      const at = y();
      expect(at).toBeGreaterThan(0);
      expect(at).toBeLessThan(VIEWPORT - ROW);
      await undo();
      expect(y()).toBe(at);
    });

    it("goes back to where the list was when it is read again for the Undo, and something has arrived", async () => {
      const read = new Set<string>();
      let arrived = false;
      let answer = () => {};
      const later = new Promise<void>((r) => (answer = r));
      vi.spyOn(Element.prototype, "scrollTo").mockImplementation(function (this: Element, opts?: ScrollToOptions | number) {
        if (typeof opts !== "object" || opts.top === undefined) return;
        this.scrollTop = Math.max(0, opts.top);
        setTimeout(() => this.dispatchEvent(new Event("scroll")), 0);
      });
      mockFetch({
        "GET /api/bootstrap": () => json(bootstrap),
        "GET /api/feeds": () => json([]),
        "GET /api/items": async (url) => {
          const from = Number(url.searchParams.get("cursor") ?? 0);
          if (from) await later;
          const items = cards.slice(from, from + 20).filter((c) => !read.has(c.id));
          return json(pageOf(arrived && !from ? [card(0), ...items] : items, from + 20 < cards.length ? String(from + 20) : null, arrived ? "2001" : "2000"));
        },
        ...Object.fromEntries(cards.map((c, i) => [`GET /api/items/${c.id}`, () => json(detail(i + 1))])),
        ...Object.fromEntries(cards.map((c) => [`POST /api/items/${c.id}/open`, () => (read.add(c.id), json({ session_key: "k", item: { ...c, read: true } }))])),
        "POST /api/items/mark-read": (_url, init) => {
          const b = JSON.parse(String(init?.body)) as { ids?: string[]; read: boolean };
          const its = b.ids ?? cards.slice(12).map((c) => c.id);
          for (const id of its) if (b.read) read.add(id);
          else read.delete(id);
          return json({ changed: its, count: its.length, ledger_ids: [], restored: [], kept: [], undoable: true });
        },
      });
      window.history.replaceState({ idx: 0 }, "", "/l/unread");
      render(<App client={makeQueryClient({ retry: false })} />);
      await screen.findByText("Article number 1");
      for (let y = ROW; y <= 10 * ROW; y += ROW) {
        act(() => {
          list().scrollTop = y;
          list().dispatchEvent(new Event("scroll"));
        });
        await pass(20);
      }
      await pass(500);
      const was = list().scrollTop;
      const row = list().querySelector<HTMLElement>(`[data-item-id="${cards[11]!.id}"]`)!;
      await userEvent.click(within(row).getByRole("button", { name: /^More actions/ }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Mark below as read" }));
      await pass(300);
      answer(); // its second page, which was asked for before the mark or after it
      await pass(600);
      await open(11);
      arrived = true;
      await undo();
      await back();
      expect(Math.abs(list().scrollTop - was)).toBeLessThanOrEqual(ROW);
    });

    it("stays at the top of a list read again since", async () => {
      let asOf = "100";
      const { qc } = await markAbove(() => asOf);
      await userEvent.click(screen.getByRole("link", { name: /Feeds/ }));
      await act(async () => {
        await qc.invalidateQueries({ queryKey: keys.items({ view: "unread" }), refetchType: "none" });
      });
      asOf = "200";
      await userEvent.click(within(screen.getByRole("navigation", { name: "Primary" })).getByRole("link", { name: /Articles/ }));
      await screen.findByTestId("list-scroll");
      await pass(600);
      expect(list().scrollTop).toBe(0);
      await undo();
      expect(list().scrollTop).toBe(0);
    });
  });

  describe("a list read again while the reader is in it, without the articles read there", () => {
    const all = Array.from({ length: 60 }, (_, i) => card(i + 1));
    const list = () => screen.getByTestId("list-scroll");
    const yOf = (n: number) => (rowsOf(list()).find((r) => r.id === all[n - 1]!.id)?.top ?? NaN) - list().scrollTop;
    const scrollTo = async (y: number) => {
      act(() => {
        list().scrollTop = y;
        list().dispatchEvent(new Event("scroll"));
      });
      await pass(20);
    };
    /** The first `early` articles have been read in the list, which stands at the 8th or so, and all below the 12th are marked read:
     * the list's next page has come without them. `slow`: what an answer for the list waits for from then on. */
    async function start(early = 5) {
      vi.spyOn(Element.prototype, "scrollTo").mockImplementation(function (this: Element, opts?: ScrollToOptions | number) {
        if (typeof opts !== "object" || opts.top === undefined) return;
        this.scrollTop = Math.max(0, opts.top);
        setTimeout(() => this.dispatchEvent(new Event("scroll")), 0);
      });
      const read = new Set<string>();
      const net = { slow: Promise.resolve(), asked: 0 };
      const below = all.slice(12).map((c) => c.id);
      mockFetch({
        "GET /api/bootstrap": () => json(bootstrap),
        "GET /api/feeds": () => json([]),
        "GET /api/items": async (url) => {
          net.asked++;
          await net.slow;
          const from = Number(url.searchParams.get("cursor") ?? 0);
          const left = all.map((c, i) => ({ c, i })).filter(({ c, i }) => i >= from && !read.has(c.id));
          const page = left.slice(0, 20);
          return json(pageOf(page.map(({ c }) => c), left.length > 20 ? String(page.at(-1)!.i + 1) : null, "2000"));
        },
        "POST /api/items/mark-read": (_url, init) => {
          const b = JSON.parse(String(init?.body)) as { read: boolean };
          for (const id of below) if (b.read) read.add(id);
          else read.delete(id);
          return json({ changed: below, count: below.length, ledger_ids: [], restored: [], kept: [], undoable: true });
        },
        ...Object.fromEntries(all.map((c, i) => [`GET /api/items/${c.id}`, () => json(detail(i + 1))])),
        ...Object.fromEntries(all.map((c) => [`POST /api/items/${c.id}/open`, () => (read.add(c.id), json({ session_key: "k", item: { ...c, read: true } }))])),
      });
      const qc = makeQueryClient({ retry: false });
      const event = (data: object) => act(() => handleServerEvent(qc, { type: "items.state", data } as unknown as ServerEvent));
      window.history.replaceState({ idx: 0 }, "", "/l/unread");
      render(<App client={qc} />);
      await screen.findByText("Article number 1");
      const ids = all.slice(0, early).map((c) => c.id);
      for (const id of ids) read.add(id);
      event({ ids, read: true });
      for (let y = ROW; y <= 8 * ROW; y += ROW) await scrollTo(y);
      await pass(500);
      const row = list().querySelector<HTMLElement>(`[data-item-id="${all[11]!.id}"]`)!;
      await userEvent.click(within(row).getByRole("button", { name: /^More actions/ }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Mark below as read" }));
      await pass(800);
      expect(rowsOf(list()).some((r) => r.id === all[0]!.id)).toBe(true); // those read there are still in it
      return { read, net, event, below };
    }
    const undo = async () => userEvent.click(await screen.findByRole("button", { name: "Undo" }));
    const gone = () => expect(rowsOf(list()).some((r) => r.id === all[0]!.id)).toBe(false);

    it("stays where it is when another device marks articles unread", async () => {
      const { read, event, below } = await start();
      const y = yOf(9);
      expect(y).toBeGreaterThan(-ROW);
      for (const id of below) read.delete(id);
      event({ ids: below, read: false });
      await pass(800);
      gone();
      expect(yOf(9)).toBe(y);
    });

    it("stays where it is when the answer to an Undo takes its time", async () => {
      const { net } = await start();
      const y = yOf(9);
      let answer = () => {};
      net.slow = new Promise<void>((r) => (answer = r));
      await undo();
      await pass(1500);
      expect(yOf(9)).toBe(y);
      answer();
      await pass(800);
      gone();
      expect(yOf(9)).toBe(y);
    });

    it("goes to the next article when the one at its top is among those read", async () => {
      await start(9);
      const y = yOf(10);
      expect(y).toBeGreaterThan(0);
      await undo();
      await pass(800);
      gone();
      expect(yOf(10)).toBeGreaterThan(-ROW);
      expect(yOf(10)).toBeLessThanOrEqual(y);
    });

    it("comes back to the next article when Undo takes the one reached with Next out of it, without loading all of it", async () => {
      const { net } = await start();
      await userEvent.click(await screen.findByText("Article number 9"));
      await waitFor(() => expect(screen.queryByTestId("list-scroll")).toBeNull());
      await pass(100);
      act(() => screen.getAllByRole("button", { name: "Next article" })[0]!.click());
      await pass(200);
      await undo();
      await pass(800);
      net.asked = 0;
      act(() => window.history.back());
      await screen.findByTestId("list-scroll");
      await pass(800);
      expect(rowsOf(list()).some((r) => r.id === all[9]!.id)).toBe(false);
      expect(yOf(11)).toBe((VIEWPORT - ROW) / 2);
      expect(net.asked).toBeLessThan(3);
    });

    it("stays where the reader has scrolled to before the answer came", async () => {
      const { net } = await start();
      let answer = () => {};
      net.slow = new Promise<void>((r) => (answer = r));
      await undo();
      await pass(1500);
      fireEvent.wheel(list());
      await scrollTo(list().scrollTop + ROW + 40);
      await pass(500);
      const y = yOf(10);
      expect(y).toBeLessThan(VIEWPORT);
      answer();
      await pass(800);
      gone();
      expect(yOf(10)).toBe(y);
    });
  });

  it("leaves out the articles marked read again while their Undo is still being saved", async () => {
    const cards = Array.from({ length: 6 }, (_, i) => card(i + 1));
    const above = cards.slice(0, 3).map((c) => c.id);
    let saved = () => {};
    mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf(cards, null, "100")),
      "POST /api/items/mark-read": async (_url, init) => {
        if (!(JSON.parse(String(init?.body)) as { read: boolean }).read) await new Promise<void>((r) => (saved = r));
        return json({ changed: above, count: above.length, ledger_ids: [], restored: [], kept: [], undoable: true });
      },
    });
    go("/l/unread");
    await screen.findByText("Article number 4");
    const user = userEvent.setup();
    const markAbove = async () => {
      const row = document.querySelector<HTMLElement>(`[data-item-id="${cards[3]!.id}"]`)!;
      await user.click(within(row).getByRole("button", { name: /^More actions/ }));
      await user.click(await screen.findByRole("menuitem", { name: "Mark above as read" }));
      await waitFor(() => expect(screen.queryByText("Article number 1")).toBeNull());
    };
    await markAbove();
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await screen.findByText("Article number 1");
    await markAbove();
    act(() => saved());
    await pass(500);
    expect(screen.queryByText("Article number 1")).toBeNull();
  });

  it("does not take articles brought back above the screen by Undo for scrolled past", async () => {
    vi.spyOn(Element.prototype, "scrollTo").mockImplementation(function (this: Element, opts?: ScrollToOptions | number) {
      if (typeof opts !== "object" || opts.top === undefined) return;
      this.scrollTop = Math.max(0, opts.top);
      this.dispatchEvent(new Event("scroll"));
    });
    updatePrefs({ markReadOnScroll: true });
    const cards = Array.from({ length: 40 }, (_, i) => card(i + 1));
    const above = cards.slice(0, 2).map((c) => c.id);
    const { calls } = mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf(cards, null, "100")),
      "POST /api/items/mark-read": () => json({ changed: above, count: above.length, ledger_ids: [], restored: [], kept: [], undoable: true }),
    });
    go("/l/unread");
    await screen.findByText("Article number 1");
    const scroller = screen.getByTestId("list-scroll");
    const user = userEvent.setup();
    const row = scroller.querySelector<HTMLElement>(`[data-item-id="${cards[2]!.id}"]`)!;
    await user.click(within(row).getByRole("button", { name: /^More actions/ }));
    await user.click(await screen.findByRole("menuitem", { name: "Mark above as read" }));
    await waitFor(() => expect(rowsOf(scroller).some((r) => above.includes(r.id))).toBe(false));
    await pass(500);
    act(() => {
      scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
      scroller.scrollTop = 60;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await pass(200);
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await pass(2000);
    expect(scroller.scrollTop).toBeGreaterThan(2 * ROW);
    const sent = calls.filter((c) => c.url.pathname === "/api/items/mark-read").map((c) => JSON.parse(String(c.init?.body)) as { ids: string[]; reason?: string });
    expect(sent.filter((b) => b.reason === "scroll" && b.ids.some((id) => above.includes(id)))).toEqual([]);
  });

  it("shows the articles again when Mark above as read is undone after a look at another screen", async () => {
    const cards = Array.from({ length: 6 }, (_, i) => card(i + 1));
    const above = cards.slice(0, 3).map((c) => c.id);
    mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf(cards, null, "100")),
      "GET /api/feeds": () => json([]),
      "POST /api/items/mark-read": () => json({ changed: above, count: above.length, ledger_ids: [], restored: [], kept: [], undoable: true }),
    });
    go("/l/unread");
    await screen.findByText("Article number 4");
    const user = userEvent.setup();
    const row = document.querySelector<HTMLElement>(`[data-item-id="${cards[3]!.id}"]`)!;
    await user.click(within(row).getByRole("button", { name: /^More actions/ }));
    await user.click(await screen.findByRole("menuitem", { name: "Mark above as read" }));
    await waitFor(() => expect(screen.queryByText("Article number 1")).toBeNull());
    await user.click(screen.getByRole("link", { name: /Feeds/ }));
    await user.click(within(screen.getByRole("navigation", { name: "Primary" })).getByRole("link", { name: /Articles/ }));
    await screen.findByText("Article number 4");
    expect(screen.queryByText("Article number 1")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByText("Article number 1")).toBeInTheDocument();
  });

  it.each([
    ["and has stayed that way", 1000, true],
    ["and the page is left 400 ms later", 400, true],
    ["but not by a layout of the page's last moment", 0, false],
    ["but not by a layout 100 ms before the page goes", 100, false],
    ["but not by a layout 200 ms before the page goes", 200, false],
  ])("is at the article it shows once the one cut off by the top gets so short that it would be gone, %s", async (_, ms, counts) => {
    // Its picture does not load: the room kept for it goes.
    const cards = Array.from({ length: 40 }, (_, i) => card(i + 1));
    const cut = cards[8]!.id;
    const SHORT = 90;
    let gone = false;
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.dataset.testid === "list-scroll") return VIEWPORT;
        return gone && this.querySelector(`[data-item-id="${cut}"]`) ? SHORT : ROW;
      },
    });
    const observers = new Set<() => void>();
    class LiveRO {
      private readonly els = new Set<HTMLElement>();
      private readonly look = () => this.els.forEach((el) => this.report(el));
      constructor(private cb: ResizeObserverCallback) {
        observers.add(this.look);
      }
      private report(el: HTMLElement) {
        const h = el.offsetHeight;
        this.cb([{ target: el, contentRect: { width: 375, height: h }, borderBoxSize: [{ inlineSize: 375, blockSize: h }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      observe(el: HTMLElement) {
        this.els.add(el);
        this.report(el);
      }
      unobserve(el: HTMLElement) {
        this.els.delete(el);
      }
      disconnect() {
        this.els.clear();
        observers.delete(this.look);
      }
    }
    vi.stubGlobal("ResizeObserver", LiveRO);
    vi.spyOn(Element.prototype, "scrollTo").mockImplementation(function (this: Element, opts?: ScrollToOptions | number) {
      if (typeof opts !== "object" || opts.top === undefined) return;
      this.scrollTop = opts.top;
      setTimeout(() => this.dispatchEvent(new Event("scroll"))); // a browser reports it with the next frame
    });
    mockFetch({ "GET /api/bootstrap": () => json(bootstrap), "GET /api/items": () => json(pageOf(cards, null, "100")) });
    localStorage.removeItem(LIST_PLACE_KEY);
    try {
      go("/l/unread");
      await screen.findByText("Article number 1");
      const scroller = screen.getByTestId("list-scroll");
      const topOf = (id: string) => rowsOf(scroller).find((r) => r.id === id)!.top - scroller.scrollTop;
      act(() => {
        scroller.scrollTop = 9 * ROW + 200; // a day's header is the first row: 32 px of the ninth article are left
        scroller.dispatchEvent(new Event("scroll"));
      });
      await pass(500);
      const under = cards[9]!.id;
      const [cutAt, underAt] = [topOf(cut), topOf(under)];
      expect(cutAt).toBe(-200);
      vi.setTimerTickMode("manual"); // from here only the steps below move the clock
      gone = true;
      act(() => observers.forEach((look) => look()));
      for (let t = 0; t < ms; t += 50) await pass(50);
      // What is on screen under it has not moved, and the 32 px of it are still there.
      expect(topOf(under)).toBe(underAt);
      expect(topOf(cut)).toBe(underAt - SHORT);
      act(() => void window.dispatchEvent(new Event("pagehide")));
      expect(JSON.parse(localStorage.getItem(LIST_PLACE_KEY)!).unread).toMatchObject({ id: cut, y: counts ? underAt - SHORT : cutAt });
    } finally {
      localStorage.removeItem(LIST_PLACE_KEY);
    }
  });

  /** Read about 2200 px down a 40-row list a row at a time, go to Feeds (`whileAway` runs there), and come back. */
  async function readLeaveAndReturn(whileAway?: () => void) {
    vi.spyOn(Element.prototype, "scrollTo").mockImplementation(function (this: Element, opts?: ScrollToOptions | number) {
      if (typeof opts !== "object" || opts.top === undefined) return;
      this.scrollTop = opts.top;
      this.dispatchEvent(new Event("scroll"));
    });
    const cards = Array.from({ length: 40 }, (_, i) => card(i + 1));
    mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf(cards, null, "100")),
      "GET /api/feeds": () => json([]),
    });
    window.history.replaceState({ idx: 0 }, "", "/l/unread");
    render(<App client={makeQueryClient({ retry: false })} />);
    await screen.findByText("Article number 1");
    // Read down the list a row at a time, so every row passed is measured.
    const scroller = screen.getByTestId("list-scroll");
    for (let y = ROW; y <= 2200; y += ROW) {
      act(() => {
        scroller.scrollTop = y;
        scroller.dispatchEvent(new Event("scroll"));
      });
      await pass(20);
    }
    const offset = scroller.scrollTop;
    const leftAt = rowAt(scroller, offset);
    expect(leftAt).toBeDefined();

    const user = userEvent.setup();
    await user.click(screen.getByRole("link", { name: /Feeds/ }));
    if (whileAway) act(whileAway);
    await user.click(within(screen.getByRole("navigation", { name: "Primary" })).getByRole("link", { name: /Articles/ }));
    await screen.findByTestId("list-scroll");
    // Longer than the virtualizer's 150 ms "is scrolling" window.
    await pass(250);
    return { offset, leftAt, scroller: screen.getByTestId("list-scroll") };
  }

  it("puts the rows back without gaps and at the row the reader left", async () => {
    const { offset, leftAt, scroller } = await readLeaveAndReturn();
    // The rows mounted at the return are not left at their 190 px estimate...
    expect(steps(scroller)).toEqual([ROW]);
    // ...and the reader is back on the row they left, not rows above or below it: the rows above the offset keep the
    // heights measured on the way down.
    expect(scroller.scrollTop).toBe(offset);
    expect(rowAt(scroller, scroller.scrollTop)).toBe(leftAt);
  });

  it("measures the rows again without gaps when the saved heights no longer apply (text size changed while away)", async () => {
    // The heights from the way down are dropped, so the rows on screen are measured on the spot, straight after
    // the restored offset scrolled the list (when the virtualizer's own measuring skips them). The offset no longer
    // points at the same rows, so the list goes back to the article the reader left instead.
    const { leftAt, scroller } = await readLeaveAndReturn(() => updatePrefs({ textSize: 1.25 }));
    expect(steps(scroller)).toEqual([ROW]);
    expect(rowAt(scroller, scroller.scrollTop)).toBe(leftAt);
  });

  it("after a reload near the end of what the list opens with, waits for the next articles to scroll all the way", async () => {
    // The list scrolls no further than the articles it has: the one the reader was on is third from the end of them.
    const shown = Array.from({ length: 20 }, (_, i) => card(i + 1));
    const next = Array.from({ length: 20 }, (_, i) => card(i + 21));
    const place = { id: shown[17]!.id, y: -30 };
    let rows = shown.length + 1; // and the day's header
    vi.spyOn(Element.prototype, "scrollTo").mockImplementation(function (this: Element, opts?: ScrollToOptions | number) {
      if (typeof opts !== "object" || opts.top === undefined) return;
      this.scrollTop = Math.min(opts.top, rows * ROW - VIEWPORT);
      setTimeout(() => this.dispatchEvent(new Event("scroll"))); // a browser reports it with the next frame
    });
    let answer = () => {};
    const slow = new Promise<void>((done) => (answer = done));
    mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": async (u) => (u.searchParams.has("cursor") ? slow.then(() => json(pageOf(next, null, "100"))) : json(pageOf(shown, "2", "100"))),
    });
    localStorage.setItem(LIST_PLACE_KEY, JSON.stringify({ unread: { ...place, at: Date.now() } }));
    try {
      go("/l/unread");
      await screen.findByText("Article number 18");
      await pass(500);
      const scroller = screen.getByTestId("list-scroll");
      const yOf = () => (rowsOf(scroller).find((r) => r.id === place.id)?.top ?? NaN) - scroller.scrollTop;
      expect(yOf()).toBeGreaterThan(0); // as far as it goes for now
      rows += next.length;
      answer();
      await pass(500);
      expect(yOf()).toBe(place.y);
      expect(JSON.parse(localStorage.getItem(LIST_PLACE_KEY)!).unread).toMatchObject(place);
    } finally {
      localStorage.removeItem(LIST_PLACE_KEY);
    }
  });

  describe("in a list that drops articles, the device keeps one a reload still finds", () => {
    const N = 40;
    const held = (key: string): { id: string; y: number } | undefined => JSON.parse(localStorage.getItem(LIST_PLACE_KEY) ?? "{}")[key];
    /** The list `view` scrolled to 2200 px, 112 px into its ninth article (a day's header is the first row). */
    async function readDown(view: "unread" | "starred") {
      vi.spyOn(Element.prototype, "scrollTo").mockImplementation(function (this: Element, opts?: ScrollToOptions | number) {
        if (typeof opts !== "object" || opts.top === undefined) return;
        this.scrollTop = opts.top;
        this.dispatchEvent(new Event("scroll"));
      });
      const cards = Array.from({ length: N }, (_, i) => card(i + 1, { starred: view === "starred" }));
      mockFetch({
        "GET /api/bootstrap": () => json(bootstrap),
        "GET /api/items": () => json(pageOf(cards, null, "100")),
        ...Object.fromEntries(
          cards.flatMap((c) => [
            [`GET /api/items/${c.id}`, () => json({ ...c, content_html: "<p>body</p>", fulltext: { mode: null, effective: 0, available: false, error: null }, enclosures: [], feed: { id: "1", title: "Example Feed", site_url: "https://example.com" }, trimmed: false })],
            [`POST /api/items/${c.id}/open`, () => json({ session_key: "k", item: { ...c, read: true } })],
            [`PUT /api/items/${c.id}/star`, () => json({ ...c, starred: false })],
            [`DELETE /api/items/${c.id}/star`, () => json({ ...c, starred: false })],
          ]),
        ),
      });
      go(`/l/${view}`);
      await screen.findByText("Article number 1");
      const scroller = screen.getByTestId("list-scroll");
      for (const y of [600, 1200, 1800, 2200]) {
        act(() => {
          scroller.dispatchEvent(new Event("wheel"));
          scroller.scrollTop = y;
          scroller.dispatchEvent(new Event("scroll"));
        });
        await pass(20);
      }
      await pass(500);
      expect(held(view)).toMatchObject({ id: "1009", y: 9 * ROW - 2200 });
    }
    const open = async (id: string) => {
      act(() => screen.getByTestId("list-scroll").querySelector<HTMLElement>(`[data-item-id="${id}"] a`)!.click());
      await screen.findByTestId("article-body");
      await pass(100);
    };
    const next = async () => {
      act(() => screen.getAllByRole("button", { name: "Next article" })[0]!.click());
      await pass(100);
    };
    const back = async () => {
      act(() => window.history.back());
      const list = await screen.findByTestId("list-scroll");
      await pass(1000);
      return list;
    };
    const yOf = (list: HTMLElement, id: string) => rowsOf(list).find((r) => r.id === id)!.top - list.scrollTop;
    afterEach(() => localStorage.removeItem(LIST_PLACE_KEY));

    it("after reading on with Next and going back: the first article from the top still to be read, where it is", async () => {
      await readDown("unread");
      await open("1010");
      for (let i = 0; i < 5; i++) await next();
      const list = await back();
      // 1010 to 1015 are read, and 1015, the last, is in the middle; 1013 and 1014 are above it.
      expect(yOf(list, "1014")).toBeGreaterThan(-ROW);
      expect(held("unread")).toMatchObject({ id: "1016", y: yOf(list, "1016") });
    });

    it("while the article that was at the top is open, and as Next reads the one the device kept", async () => {
      await readDown("unread");
      await open("1009");
      expect(held("unread")).toMatchObject({ id: "1010", y: 10 * ROW - 2200 });
      await next();
      expect(held("unread")).toMatchObject({ id: "1011", y: 10 * ROW - 2200 });
      await next();
      expect(held("unread")).toMatchObject({ id: "1012", y: 10 * ROW - 2200 });
    });

    it("in Starred, an article whose star was taken off since the list came to rest", async () => {
      await readDown("starred");
      act(() => screen.getByTestId("list-scroll").querySelector<HTMLElement>('[data-item-id="1009"] button[aria-pressed="true"]')!.click());
      await pass(100);
      act(() => window.dispatchEvent(new Event("pagehide")));
      expect(held("starred")).toMatchObject({ id: "1010" });
    });
  });
});

describe("rows that change shape under the reader (a turned phone)", () => {
  // As in "coming back to a long list" above, jsdom has no layout: every row is `row` px tall and the list `width` px
  // wide and 800 px high, and turning the phone changes both and has every observer report again, as a browser does.
  let row = 232;
  let width = 375;
  const observed: { cb: ResizeObserverCallback; el: HTMLElement; ro: unknown }[] = [];
  let restoreProps = () => {};
  const report = (o: (typeof observed)[number]) => {
    const h = o.el.offsetHeight;
    o.cb([{ target: o.el, contentRect: { width, height: h }, borderBoxSize: [{ inlineSize: width, blockSize: h }] } as unknown as ResizeObserverEntry], o.ro as ResizeObserver);
  };
  beforeEach(() => {
    row = 232;
    width = 375;
    observed.length = 0;
    restoreProps = keepProps(["offsetHeight", "clientWidth", "clientHeight", "scrollHeight"]);
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.dataset.testid === "list-scroll" ? 800 : row;
      },
    });
    // The list's own box, which a browser changes at once when the phone turns (before any observer reports).
    const box = { clientWidth: () => width, clientHeight: () => 800, scrollHeight: () => 100 * row };
    for (const [name, value] of Object.entries(box)) {
      Object.defineProperty(HTMLElement.prototype, name, {
        configurable: true,
        get(this: HTMLElement) {
          return this.dataset.testid === "list-scroll" ? value() : 0;
        },
      });
    }
    class TurningRO {
      constructor(private cb: ResizeObserverCallback) {}
      observe(el: HTMLElement) {
        const o = { cb: this.cb, el, ro: this };
        observed.push(o);
        report(o);
      }
      unobserve(el: HTMLElement) {
        const i = observed.findIndex((o) => o.el === el && o.ro === this);
        if (i >= 0) observed.splice(i, 1);
      }
      disconnect() {
        for (let i = observed.length - 1; i >= 0; i--) if (observed[i]?.ro === this) observed.splice(i, 1);
      }
    }
    vi.stubGlobal("ResizeObserver", TurningRO);
    vi.spyOn(Element.prototype, "scrollTo").mockImplementation(function (this: Element, opts?: ScrollToOptions | number) {
      if (typeof opts !== "object" || opts.top === undefined) return;
      this.scrollTop = opts.top;
      this.dispatchEvent(new Event("scroll"));
    });
  });
  afterEach(() => restoreProps());

  /** The article whose row covers the top of the list (rows are placed by their transforms). */
  const topArticle = (scroller: HTMLElement) =>
    [...scroller.querySelectorAll<HTMLElement>("[data-index]")]
      .map((el) => ({ id: el.querySelector<HTMLElement>("[data-item-id]")?.dataset.itemId, top: Number(/translateY\((-?[\d.]+)px\)/.exec(el.style.transform)?.[1]) }))
      .find((r) => r.id && r.top <= scroller.scrollTop && scroller.scrollTop < r.top + row)?.id;
  const scrollTo = (scroller: HTMLElement, y: number) =>
    act(() => {
      scroller.scrollTop = y;
      scroller.dispatchEvent(new Event("scroll"));
    });

  it("keeps the article at the top and marks nothing read the reader did not scroll past", async () => {
    updatePrefs({ markReadOnScroll: true });
    const cards = Array.from({ length: 40 }, (_, i) => card(i + 1));
    const { calls } = mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf(cards, null, "100")),
      "POST /api/items/mark-read": (_u, init) => json({ changed: JSON.parse(String(init?.body)).ids, restored: [] }),
    });
    go("/l/unread");
    await screen.findByText("Article number 1");
    const scroller = screen.getByTestId("list-scroll");
    // Read down the list a row at a time, and let the settle mark what was scrolled past.
    for (let y = row; y <= 2200; y += row) {
      scrollTo(scroller, y);
      await pass(20);
    }
    await pass(800);
    const top = topArticle(scroller);
    expect(top).toBeDefined();
    const sentBefore = calls.filter((c) => c.url.pathname === "/api/items/mark-read").length;

    // Turned: wider, and every row shorter, so the same offset would put rows the reader has on screen above the top.
    row = 120;
    width = 812;
    act(() => [...observed].forEach(report));
    await pass(250);
    expect(topArticle(scroller)).toBe(top);

    // A short scroll settles as any scroll does: it may mark what was above the top already, never a row below it.
    scrollTo(scroller, scroller.scrollTop + 10);
    await pass(900);
    const marked = calls
      .filter((c) => c.url.pathname === "/api/items/mark-read")
      .slice(sentBefore)
      .flatMap((c) => JSON.parse(String(c.init?.body)).ids as string[]);
    const topIndex = cards.findIndex((c) => c.id === top);
    expect(marked.filter((id) => cards.findIndex((c) => c.id === id) >= topIndex)).toEqual([]);
  });

  it("keeps the focus on a card drawn anew in another number of columns", async () => {
    updateDevicePrefs({ layout: "cards" });
    mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf(Array.from({ length: 20 }, (_, i) => card(i + 1)), null, "100")),
    });
    try {
      go("/l/unread");
      const link = await screen.findByRole("link", { name: /^Article number 3\b/ });
      act(() => link.focus());
      width = 812;
      act(() => [...observed].forEach(report));
      await pass(250);
      expect(link.isConnected).toBe(false);
      expect(screen.getByRole("link", { name: /^Article number 3\b/ })).toHaveFocus();
    } finally {
      updateDevicePrefs({ layout: "magazine" });
    }
  });

  it("the Gazette gives the focus back to the article closed on a phone, once it knows its width", async () => {
    // As a browser does: a size is told after the frame in which it was asked for.
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private cb: ResizeObserverCallback) {}
        observe(el: HTMLElement) {
          setTimeout(() => this.cb([{ target: el, contentRect: { width, height: el.offsetHeight }, borderBoxSize: [{ inlineSize: width, blockSize: el.offsetHeight }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver), 50);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    updateDevicePrefs({ layout: "gazette" });
    mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf(Array.from({ length: 12 }, (_, i) => card(i + 1)), null, "100")),
      "GET /api/items/1003": () => json(detail(3)),
      "POST /api/items/1003/open": () => json({ session_key: "k", item: detail(3, { read: true }) }),
    });
    try {
      go("/l/unread");
      const story = await screen.findByRole("link", { name: /^Article number 3\b/ });
      act(() => story.click());
      await screen.findByTestId("article-body");
      act(() => window.history.back());
      await waitFor(() => expect(window.location.pathname).toBe("/l/unread"));
      await waitFor(() => expect(screen.getByRole("link", { name: /^Article number 3\b/ })).toHaveFocus());
    } finally {
      updateDevicePrefs({ layout: "magazine" });
    }
  });

  it("marks none of the rows above a place restored within the first screenful", async () => {
    updatePrefs({ markReadOnScroll: true });
    const cards = Array.from({ length: 40 }, (_, i) => card(i + 1));
    localStorage.setItem(LIST_PLACE_KEY, JSON.stringify({ unread: { id: cards[2]!.id, at: Date.now() - 60_000 } }));
    // As a browser does: the scroll position moves at once, and its scroll event comes a frame later.
    vi.spyOn(Element.prototype, "scrollTo").mockImplementation(function (this: Element, opts?: ScrollToOptions | number) {
      if (typeof opts !== "object" || opts.top === undefined) return;
      this.scrollTop = opts.top;
      setTimeout(() => this.dispatchEvent(new Event("scroll")), 16);
    });
    const { calls } = mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf(cards, null, "100")),
      "POST /api/items/mark-read": (_u, init) => json({ changed: JSON.parse(String(init?.body)).ids, restored: [] }),
    });
    go("/l/unread");
    await screen.findByText("Article number 1");
    await waitFor(() => expect(screen.getByTestId("list-scroll").scrollTop).toBeGreaterThan(0));
    await pass(900);
    const marked = calls.filter((c) => c.url.pathname === "/api/items/mark-read").flatMap((c) => JSON.parse(String(c.init?.body)).ids as string[]);
    expect(marked).not.toContain(cards[0]!.id);
    expect(marked).not.toContain(cards[1]!.id);
  });

  it("marks what was on screen when End is pressed, and nothing below it or drawn on the way to the end", async () => {
    // Taller than the layout guesses (160 px), by enough that the end guessed at first shows one more article above.
    row = 210;
    const frame = framesByHand();
    updatePrefs({ markReadOnScroll: true });
    const cards = Array.from({ length: 60 }, (_, i) => card(i + 1));
    const shown = () => [...document.querySelectorAll<HTMLElement>("[data-index]")];
    // As a browser does: a row is drawn at the height the layout guesses, and its own height is known a frame later.
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private cb: ResizeObserverCallback) {}
        observe(el: Element) {
          setTimeout(() => this.cb([{ target: el, contentRect: { width, height: (el as HTMLElement).offsetHeight }, borderBoxSize: [{ inlineSize: width, blockSize: (el as HTMLElement).offsetHeight }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver), 16);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    vi.spyOn(Element.prototype, "scrollTo").mockImplementation(function (this: Element, opts?: ScrollToOptions | number) {
      if (typeof opts !== "object" || opts.top === undefined) return;
      this.scrollTop = opts.top;
      setTimeout(() => this.dispatchEvent(new Event("scroll")), 0);
    });
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return parseFloat(shown()[0]?.parentElement?.style.height ?? "0");
      },
    });
    const { calls } = mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf(cards, null, "100")),
      "POST /api/items/mark-read": (_u, init) => json({ changed: JSON.parse(String(init?.body)).ids, restored: [] }),
    });
    go("/l/unread");
    const first = await screen.findByRole("link", { name: /^Article number 1\b/ });
    await pass(300);
    act(() => first.focus());
    const onScreen = shown()
      .filter((el) => Number(/translateY\((-?[\d.]+)px\)/.exec(el.style.transform)?.[1]) < 800)
      .flatMap((el) => el.querySelector<HTMLElement>("[data-item-id]")?.dataset.itemId ?? []);
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).keyboard("{End}");
    // The end guessed at first is drawn, then the rows there are measured, then the list goes to the end that makes.
    for (let i = 0; i < 20; i++) {
      await frame();
      await pass(16);
    }
    await pass(1500);
    expect(shown().at(-1)).toHaveTextContent("Article number 60");
    const marked = calls.filter((c) => c.url.pathname === "/api/items/mark-read").flatMap((c) => JSON.parse(String(c.init?.body)).ids as string[]);
    expect(onScreen.length).toBeGreaterThan(1);
    expect(marked).toEqual(onScreen);
  });

  it("marks the articles a held arrow key passes, however fast it repeats", async () => {
    updatePrefs({ markReadOnScroll: true });
    const cards = Array.from({ length: 60 }, (_, i) => card(i + 1));
    // A press comes with every frame, and a scroll needs two to come to rest, so each press takes over the scroll of the
    // one before.
    const frame = framesByHand();
    const { calls } = mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf(cards, null, "100")),
      "POST /api/items/mark-read": (_u, init) => json({ changed: JSON.parse(String(init?.body)).ids, restored: [] }),
    });
    go("/l/unread");
    const first = await screen.findByRole("link", { name: /^Article number 1\b/ });
    await pass(300);
    act(() => first.focus());
    for (let i = 0; i < 60; i++) {
      fireEvent.keyDown(document.activeElement as Element, { key: "ArrowDown" });
      await frame();
    }
    for (let i = 0; i < 5; i++) await frame();
    await pass(1500);
    const scroller = screen.getByTestId("list-scroll");
    // The first article not wholly above the top: a day's header can be what covers it.
    const top = [...scroller.querySelectorAll<HTMLElement>("[data-index]")].find((el) => el.querySelector("[data-item-id]") && Number(/translateY\((-?[\d.]+)px\)/.exec(el.style.transform)?.[1]) + row > scroller.scrollTop);
    const at = cards.findIndex((c) => c.id === top?.querySelector<HTMLElement>("[data-item-id]")?.dataset.itemId);
    const marked = calls.filter((c) => c.url.pathname === "/api/items/mark-read").flatMap((c) => JSON.parse(String(c.init?.body)).ids as string[]);
    expect(at).toBeGreaterThan(10);
    expect(marked).toEqual(cards.slice(0, at).map((c) => c.id));
  });

  it("comes back to the same article when the list it replaces saves its heights only after the new one mounted", async () => {
    const cards = Array.from({ length: 40 }, (_, i) => card(i + 1));
    mockFetch({ "GET /api/bootstrap": () => json(bootstrap), "GET /api/items": () => json(pageOf(cards, null, "100")) });
    const listOf = (r: ReturnType<typeof render>) => r.container.querySelector<HTMLElement>('[data-testid="list-scroll"]')!;
    // One app's list, mounted three times (the same data, so each comes back to its offset).
    const qc = makeQueryClient({ retry: false });
    window.history.replaceState({ idx: 0 }, "", "/l/unread");
    // The desktop list: read down, then leave (its heights are saved for this width).
    const first = render(<App client={qc} />);
    await screen.findByText("Article number 1");
    scrollTo(listOf(first), 10 * row);
    await pass(50);
    first.unmount();
    // Turned: the phone list takes its place, comes back to the article and is scrolled a little further.
    row = 120;
    width = 812;
    const turned = render(<App client={qc} />);
    await within(turned.container).findAllByText(/Article number/);
    await pass(250);
    scrollTo(listOf(turned), listOf(turned).scrollTop + 2 * row);
    await pass(50);
    const top = topArticle(listOf(turned));
    expect(top).toBeDefined();
    // Turned back: the desktop list mounts before the phone list has gone, as when the layouts swap.
    row = 232;
    width = 375;
    const back = render(<App client={qc} />);
    turned.unmount();
    await within(back.container).findAllByText(/Article number/);
    await pass(250);
    expect(topArticle(listOf(back))).toBe(top);
  });

  it("comes back to the same article when the turned rows start on a fraction of a pixel", async () => {
    const cards = Array.from({ length: 40 }, (_, i) => card(i + 1));
    mockFetch({ "GET /api/bootstrap": () => json(bootstrap), "GET /api/items": () => json(pageOf(cards, null, "100")) });
    // A browser keeps the scroll position on whole (device) pixels, so a scroll to a row's fractional start lands short.
    vi.spyOn(Element.prototype, "scrollTo").mockImplementation(function (this: Element, opts?: ScrollToOptions | number) {
      if (typeof opts !== "object" || opts.top === undefined) return;
      this.scrollTop = Math.floor(opts.top);
      setTimeout(() => this.dispatchEvent(new Event("scroll"))); // a browser reports it with the next frame
    });
    go("/l/unread");
    await screen.findByText("Article number 1");
    const scroller = screen.getByTestId("list-scroll");
    scrollTo(scroller, 10 * row);
    await pass(50);
    const top = topArticle(scroller);
    expect(top).toBeDefined();

    row = 120.4;
    width = 812;
    act(() => [...observed].forEach(report));
    await pass(250);
    row = 232;
    width = 375;
    act(() => [...observed].forEach(report));
    await pass(250);
    expect(topArticle(scroller)).toBe(top);
  });
});

describe("turning mark-read-on-scroll off", () => {
  it("does not mark the pending scrolled-past rows read when the setting is switched off before the settle", async () => {
    updatePrefs({ markReadOnScroll: true });
    const cards = Array.from({ length: 30 }, (_, i) => card(i + 1));
    const { calls } = mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf(cards)),
      "POST /api/items/mark-read": (_u, init) => json({ changed: JSON.parse(String(init?.body)).ids, restored: [] }),
    });
    go("/l/unread");
    await screen.findByText("Article number 1");
    act(() => {
      const s = screen.getByTestId("list-scroll");
      s.scrollTop = 6000;
      s.dispatchEvent(new Event("scroll"));
    });
    act(() => updatePrefs({ markReadOnScroll: false }));
    await pass(900);
    expect(calls.some((c) => c.method === "POST" && c.url.pathname === "/api/items/mark-read")).toBe(false);
  });
});

describe("the remembered place when a list is left (#578)", () => {
  it("a list that is gone from the page when its place timer fires does not forget the place", async () => {
    localStorage.setItem(LIST_PLACE_KEY, JSON.stringify({ unread: { id: "1007", at: Date.now() } }));
    const cards = Array.from({ length: 30 }, (_, i) => card(i + 1));
    mockFetch({
      "GET /api/bootstrap": () => json(bootstrap),
      "GET /api/items": () => json(pageOf(cards)),
    });
    go("/l/unread");
    await screen.findByText("Article number 1");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const s = screen.getByTestId("list-scroll");
      act(() => {
        s.dispatchEvent(new Event("wheel"));
        s.scrollTop = 900;
        s.dispatchEvent(new Event("scroll"));
      });
      // React takes the list out of the page a moment before it runs the effect cleanup that clears the timer; a
      // detached list reads as scrolled to its top.
      s.remove();
      s.scrollTop = 0;
      await act(async () => {
        vi.advanceTimersByTime(500);
      });
      // Rows are 800 px tall here: at 900 px the reader was on the first article, under its day's header.
      expect(JSON.parse(localStorage.getItem(LIST_PLACE_KEY) ?? "{}").unread?.id).toBe("1001");
    } finally {
      vi.useRealTimers();
      localStorage.removeItem(LIST_PLACE_KEY);
    }
  });
});
