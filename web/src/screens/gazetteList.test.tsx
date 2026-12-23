import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "vitest-axe";
import App, { makeQueryClient } from "@/App";
import { authStore } from "@/api/client";
import { initialLive, liveStore } from "@/api/events";
import { DEFAULT_PAPER_NAME } from "@/layouts/gazette";
import { LEAD_WINDOW } from "@/layouts/gazettePlan";
import { devicePrefsStore, resetDevicePrefs, setListOverride, updateDevicePrefs } from "@/lib/devicePrefs";
import { profileOf } from "@/lib/deviceSync";
import { updatePrefs, prefsStore } from "@/lib/prefs";
import { resetUndo } from "@/lib/undo";
import { clearToasts } from "@/shell/toasts";
import { themeStore } from "@/theme/theme";
import { bootstrap, card, json, mockFetch, pageOf } from "@/test/mockApi";
import { fingerOnly, wide } from "@/test/media";
import { rememberListTop } from "@/lib/listPlace";
import { clearListMemory, resetScrollReadForTests } from "./ListPane";

// The Gazette as the list screen draws it: the fetch, the paper's name, reading in place, keys and loading more.

class NoES {
  addEventListener() {}
  close() {}
}

const IMG = "/img/x.jpg";
const BASE = 1_790_000_000;
const at = (n: number) => ({ published_at: BASE - n * 3600, sort_at: BASE - n * 3600 });
const many = (from: number, n: number) => Array.from({ length: n }, (_, i) => card(from + i, { image: (from + i) % 3 === 0 ? IMG : null, ...at(from + i) }));
const few = () => many(1, 8);

function routes(items: (url: URL) => ReturnType<typeof pageOf> = () => pageOf(few()), extra: Parameters<typeof mockFetch>[0] = {}) {
  return mockFetch({
    "GET /api/bootstrap": () => json(bootstrap),
    "GET /api/items": (u) => json(items(u)),
    "GET /api/settings": () => json({ settings: [], values: {} }),
    "POST /api/items/mark-read": (_u, init) => json({ changed: JSON.parse(String(init?.body)).ids, restored: [] }),
    ...extra,
  });
}

function go(path: string) {
  window.history.replaceState({ idx: 0 }, "", path);
  return render(<App client={makeQueryClient({ retry: false })} />);
}

/** Story ids in DOM order, which is the paper's reading order. */
const storyIds = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>("article[data-item-id]")].map((a) => a.dataset.itemId);
const itemCalls = (calls: { method: string; url: URL }[]) => calls.filter((c) => c.method === "GET" && c.url.pathname === "/api/items");

beforeEach(() => {
  clearToasts();
  clearListMemory();
  resetScrollReadForTests();
  updatePrefs({ markReadOnScroll: false });
  authStore.set("unknown");
  liveStore.set(initialLive);
  resetDevicePrefs();
  resetUndo();
  updateDevicePrefs({ peekSeen: true, layout: "gazette" });
  vi.stubGlobal("EventSource", NoES);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Gazette fetch order", () => {
  it("asks for newest first even when this device reads oldest first", async () => {
    wide();
    updateDevicePrefs({ order: "oldest" });
    const { calls } = routes();
    go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    const reqs = itemCalls(calls);
    expect(reqs.length).toBeGreaterThan(0);
    for (const r of reqs) expect(r.url.searchParams.get("order")).toBeNull();
    // The order toggle would do nothing here: it is greyed (aria-disabled, still focusable) with the menu's reason, and a click leaves the order alone.
    const toggle = screen.getByRole("button", { name: "Oldest first" });
    expect(toggle).toHaveAttribute("aria-disabled", "true");
    expect(toggle).toHaveAccessibleDescription("The Gazette is always newest first.");
    await userEvent.click(toggle);
    expect(devicePrefsStore.get().order).toBe("oldest");
  });

  it("asks for newest first when the feed itself is set to oldest first", async () => {
    setListOverride("feed", "1", "order", "oldest");
    setListOverride("feed", "1", "layout", "gazette");
    updateDevicePrefs({ layout: "magazine" });
    const { calls } = routes();
    go("/l/all?feed=1");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    for (const r of itemCalls(calls)) expect(r.url.searchParams.get("order")).toBeNull();
  });

  it("the same settings in another layout still ask for oldest first", async () => {
    wide();
    updateDevicePrefs({ order: "oldest", layout: "magazine" });
    const { calls } = routes();
    go("/l/unread");
    await screen.findByText("Article number 1");
    expect(itemCalls(calls).every((r) => r.url.searchParams.get("order") === "oldest")).toBe(true);
    expect(screen.getByRole("button", { name: "Oldest first" })).toHaveAttribute("aria-pressed", "true");
  });

  it("the Show and sort menu says the Gazette is always newest first", async () => {
    routes();
    go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    await userEvent.click(screen.getByRole("button", { name: /^Show and sort, Gazette layout/ }));
    expect(await screen.findByText(/The Gazette is always newest first/)).toBeInTheDocument();
    // Order and Group by stay in the menu, greyed but focusable, each naming the reason; choosing one changes nothing.
    const newest = screen.getByRole("menuitemradio", { name: "Newest first" });
    const oldest = screen.getByRole("menuitemradio", { name: "Oldest first" });
    expect(oldest).toHaveAttribute("aria-disabled", "true");
    expect(oldest).toHaveAccessibleDescription("The Gazette is always newest first.");
    expect(newest).toHaveAttribute("aria-disabled", "true");
    const week = screen.getByRole("menuitemradio", { name: "Week" });
    expect(week).toHaveAttribute("aria-disabled", "true");
    expect(week).toHaveAccessibleDescription("The Gazette prints its own pages.");
    const before = devicePrefsStore.get();
    await userEvent.click(oldest);
    await userEvent.click(week);
    expect(devicePrefsStore.get().order).toBe(before.order);
    expect(devicePrefsStore.get().group).toBe(before.group);
  });
});

describe("Gazette on the list screen", () => {
  it("loads more until the front page can be planned, then prints it", async () => {
    const first = many(1, 50);
    const second = many(51, LEAD_WINDOW - 50 + 30);
    const { calls } = routes((u) => (u.searchParams.get("cursor") === "c1" ? pageOf(second) : pageOf(first, "c1")));
    const { container } = go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    expect(itemCalls(calls).filter((c) => c.url.searchParams.get("cursor") === "c1")).toHaveLength(1);
    expect(new Set(storyIds(container)).size).toBe(first.length + second.length);
    expect(screen.getByText("That's the Gazette.")).toBeInTheDocument();
  });

  it("prints the name this device gave the paper", async () => {
    updateDevicePrefs({ paperName: "Morning Notes" });
    routes();
    go("/l/unread");
    expect(await screen.findByRole("heading", { name: "Morning Notes" })).toBeInTheDocument();
    expect(screen.getByText("That's Morning Notes.")).toBeInTheDocument();
  });

  it("a story's menu stars and marks it where it stands, and offers no mark above or below (#314)", async () => {
    wide();
    const stars: string[] = [];
    routes(() => pageOf(few()), {
      "PUT /api/items/1002/star": (_u, init) => {
        stars.push(String(init?.body));
        return json({ starred: true, restored: false });
      },
    });
    const { container } = go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    const before = storyIds(container);
    const user = userEvent.setup();
    const story = container.querySelector<HTMLElement>('article[data-item-id="1002"]')!;
    fireEvent.contextMenu(within(story).getByRole("link"), { button: 2 });
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryByRole("menuitem", { name: /above|below/ })).toBeNull();
    await user.click(within(menu).getByRole("menuitem", { name: "Star" }));
    await waitFor(() => expect(stars).toHaveLength(1));
    await user.click(within(story).getByRole("button", { name: /More actions/ }));
    await user.click(await screen.findByRole("menuitem", { name: "Mark as read" }));
    await waitFor(() => expect(story).toHaveAttribute("data-read"));
    expect(storyIds(container)).toEqual(before);
  });

  it("a search shows rows, not a paper", async () => {
    routes(() => pageOf(few()), { "GET /api/saved-searches": () => json({ saved_searches: [] }) });
    const { container } = go("/search?q=article");
    // Relevance order: Editorial rows under one "Best matches first" header.
    await screen.findByText("Best matches first");
    expect(container.querySelectorAll("[data-index]").length).toBeGreaterThan(1);
    expect(container.querySelector("[data-gazette]")).toBeNull();
  });

  it("passes axe in a dark and a very light theme", async () => {
    routes();
    for (const scheme of ["midnight", "paper"]) {
      themeStore.set((t) => ({ ...t, mode: "fixed", fixed: scheme }));
      const { container, unmount } = go("/l/unread");
      await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
      expect(await axe(container)).toHaveNoViolations();
      unmount();
    }
  });
});

describe("coming back to the Gazette", () => {
  // jsdom has no layout: here the stories stand STORY px tall one under the other, in a page as tall as the test says,
  // and the list scrolls no further than that page lets it.
  const STORY = 700;
  const VIEW = 800;
  let tall = 20_000;
  let scrolled = 0;
  beforeEach(() => {
    tall = 20_000;
    scrolled = 0;
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => tall });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => VIEW });
    Object.defineProperty(HTMLElement.prototype, "scrollTop", { configurable: true, get: () => scrolled, set: (y: number) => (scrolled = Math.max(0, Math.min(y, tall - VIEW))) });
    // Looked up again only for a story not seen yet: this runs for every story at every look.
    let order = new Map<Element, number>();
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      if (this.matches("article[data-item-id]") && !order.has(this)) order = new Map([...document.querySelectorAll("article[data-item-id]")].map((a, i) => [a, i]));
      const i = order.get(this) ?? -1;
      const top = i < 0 ? 0 : i * STORY - scrolled;
      const height = i < 0 ? VIEW : STORY;
      return { x: 0, y: top, top, bottom: top + height, left: 0, right: 375, width: 375, height, toJSON() {} } as DOMRect;
    });
  });
  afterEach(() => {
    delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
    delete (HTMLElement.prototype as { scrollTop?: number }).scrollTop;
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, value: 800 });
  });

  /** Read the paper down to 5000 px, leave, and come back to a page that is only `short` px tall until `moreCame`. */
  async function leaveAt5000AndReturn(short: number) {
    let answer = () => {};
    const rest = new Promise<void>((done) => (answer = done));
    routes(undefined, { "GET /api/items": async (u) => (u.searchParams.has("cursor") ? rest.then(() => json(pageOf(many(121, 5)))) : json(pageOf(many(1, 120), "2"))) });
    const first = go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    const s1 = screen.getByTestId("list-scroll");
    act(() => {
      s1.scrollTop = 5000;
      s1.dispatchEvent(new Event("scroll"));
    });
    first.unmount();
    tall = short;
    scrolled = 0;
    go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    /** The next articles arrive, and the page is as tall as before. */
    const moreCame = async () => {
      tall = 20_000;
      answer();
      await waitFor(() => expect(screen.getByTestId("list-scroll")).toHaveAttribute("aria-busy", "false"));
      await act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
    };
    return { scroller: screen.getByTestId("list-scroll"), moreCame };
  }

  it("holds the place until the pages are tall enough to scroll there", async () => {
    const { scroller, moreCame } = await leaveAt5000AndReturn(1000);
    expect(scroller.scrollTop).toBe(200);
    await moreCame();
    expect(scroller.scrollTop).toBe(5000);
  });

  it("never jumps after a scroll that came from elsewhere (the article's next button, find in page)", async () => {
    const { scroller, moreCame } = await leaveAt5000AndReturn(1000);
    act(() => {
      scroller.scrollTop = 100;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await moreCame();
    expect(scroller.scrollTop).toBe(100);
  });

  it("never jumps once the reader has scrolled the shorter page", async () => {
    const { scroller, moreCame } = await leaveAt5000AndReturn(1000);
    act(() => {
      fireEvent.wheel(scroller, { deltaY: 300 });
      scroller.scrollTop = 150;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await moreCame();
    expect(scroller.scrollTop).toBe(150);
  });
});

describe("mark as read while scrolling in the Gazette", () => {
  // Stories `story` px tall, one under the other in DOM order; the list is 800 px tall from y = 0.
  let story = 100;
  /** A fraction of a pixel the stories sit off the whole-pixel grid (device pixel ratio, sub-pixel scrolling). */
  let subpixel = 0;
  beforeEach(() => {
    story = 100;
    subpixel = 0;
    // performance too: the list asks it whether the reader is still scrolling.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"], shouldAdvanceTime: true });
    updatePrefs({ markReadOnScroll: true });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const all = [...document.querySelectorAll("article[data-item-id]")];
      const i = all.indexOf(this);
      const list = document.querySelector<HTMLElement>('[data-testid="list-scroll"]');
      const scroll = list?.scrollTop ?? 0;
      // The pull-to-refresh offset moves the scrolled content, the stories with it.
      const pull = Number(/translateY\(([-\d.]+)px\)/.exec((list?.firstElementChild as HTMLElement | null)?.style.transform ?? "")?.[1] ?? 0);
      // The pages' box is as tall as its stories.
      const pages = this instanceof HTMLElement && this.hasAttribute("data-page-box");
      const top = i < 0 ? (pages ? -scroll : 0) : i * story - scroll + subpixel + pull;
      const bottom = i < 0 ? (pages ? top + all.length * story : 800) : top + story;
      return { x: 0, y: top, top, bottom, left: 0, right: 375, width: 375, height: bottom - top, toJSON() {} } as DOMRect;
    });
    // A ResizeObserver the test can fire again, as a browser does whenever an observed box changes size. Like a
    // browser's, it reports the boxes it starts watching once, together, after the code that observed them has run.
    observers.clear();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        els = new Set<Element>();
        due = false;
        constructor(public cb: ResizeObserverCallback) {}
        observe(el: Element) {
          this.els.add(el);
          observers.add(this);
          if (this.due) return;
          this.due = true;
          queueMicrotask(() => {
            this.due = false;
            this.fire();
          });
        }
        fire() {
          if (!this.els.size) return;
          const entry = (target: Element) => ({ target, get contentRect() { return target.getBoundingClientRect(); } }) as ResizeObserverEntry;
          this.cb([...this.els].map(entry), this as unknown as ResizeObserver);
        }
        unobserve(el: Element) {
          this.els.delete(el);
        }
        disconnect() {
          this.els.clear();
          observers.delete(this);
        }
      },
    );
  });
  const observers = new Set<{ fire: () => void }>();
  /** The page's boxes changed size (it was laid out, more pages came, the text size changed). */
  const resized = () => act(() => observers.forEach((o) => o.fire()));
  /** One animation frame, in which the list looks at the stories after a scroll. */
  const frame = () => act(() => new Promise((r) => requestAnimationFrame(() => r(undefined))));

  const marked = (calls: { method: string; url: URL; init?: RequestInit }[]) =>
    calls
      .filter((c) => c.method === "POST" && c.url.pathname === "/api/items/mark-read")
      .map((c) => JSON.parse(String(c.init?.body)) as { ids: string[]; reason: string });
  /** The reader scrolls the list to `y`. */
  const scrollTo = (y: number) =>
    act(() => {
      const s = screen.getByTestId("list-scroll");
      s.scrollTop = y;
      s.dispatchEvent(new Event("scroll"));
    });
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const settle = () => pass(900);

  it("marks the stories that were on screen and then scrolled above the top, and no others", async () => {
    const { calls } = routes(() => pageOf(many(1, 20)));
    const { container } = go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    const order = storyIds(container);
    expect(order).toHaveLength(20);
    resized();
    // A jump straight to 1500 px: stories 0 to 7 were on screen, 8 to 14 never were, and all of them are above the top.
    scrollTo(1500);
    await waitFor(() => expect(marked(calls)).toHaveLength(1), { timeout: 3000 });
    expect(marked(calls)[0]?.reason).toBe("scroll");
    expect(new Set(marked(calls)[0]?.ids)).toEqual(new Set(order.slice(0, 8)));
  });

  it("the browser's scroll anchoring is off in every layout: the list makes up for what changes height itself", async () => {
    routes(() => pageOf(many(1, 20)));
    go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    const list = screen.getByTestId("list-scroll");
    expect(list.className).toContain("[overflow-anchor:none]");
    act(() => updateDevicePrefs({ layout: "compact" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: DEFAULT_PAPER_NAME })).toBeNull());
    expect(list.className).toContain("[overflow-anchor:none]");
  });

  it("marks what was scrolled past just before the list closes", async () => {
    const { calls } = routes(() => pageOf(many(1, 20)));
    const view = go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    const order = storyIds(view.container);
    resized();
    scrollTo(1500);
    await frame();
    view.unmount(); // a phone opening a story, well within the settle time
    await waitFor(() => expect(marked(calls)).toHaveLength(1));
    expect(new Set(marked(calls)[0]?.ids)).toEqual(new Set(order.slice(0, 8)));
  });

  it("a page that reflowed while away comes back to the same story and marks nothing", async () => {
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => 20_000 });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 800 });
    try {
      const { calls } = routes(() => pageOf(many(1, 20)));
      const first = go("/l/unread");
      await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
      const order = storyIds(first.container);
      // The reader stops at 1000 px: stories 10 to 17 are on screen, unread.
      resized();
      scrollTo(1000);
      await settle();
      first.unmount();
      // A rotation or a text size change while away: the stories are half as tall, so 10 to 17 would sit above 1000 px.
      story = 50;
      go("/l/unread");
      await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
      const scroller = screen.getByTestId("list-scroll");
      expect(scroller.scrollTop).toBe(500);
      // The browser reports the restore's own scroll.
      act(() => void scroller.dispatchEvent(new Event("scroll")));
      await settle();
      const ids = marked(calls).flatMap((m) => m.ids);
      expect(ids.some((id) => order.slice(10, 18).includes(id!))).toBe(false);
    } finally {
      delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight;
      delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
    }
  });

  it("switching from the Gazette to rows and back starts from what is on screen", async () => {
    const { calls } = routes(() => pageOf(many(1, 20)));
    go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    resized();
    const list = screen.getByTestId("list-scroll");
    act(() => updateDevicePrefs({ layout: "compact" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: DEFAULT_PAPER_NAME })).toBeNull());
    act(() => {
      list.scrollTop = 1500; // where the rows left the list
    });
    act(() => updateDevicePrefs({ layout: "gazette" }));
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    resized();
    // A scroll event with no movement by the reader: the stories seen at the top before the switch are not passed.
    act(() => void list.dispatchEvent(new Event("scroll")));
    await settle();
    expect(marked(calls)).toHaveLength(0);
  });

  it("switching from the Gazette to rows after scrolling marks nothing the rows put above the top", async () => {
    const { calls } = routes(() => pageOf(many(1, 20)));
    go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    resized();
    // The reader scrolls a little and stops: stories 0 to 8 are seen, none is above the top.
    scrollTo(50);
    await frame();
    await settle();
    const list = screen.getByTestId("list-scroll");
    act(() => {
      list.scrollTop = 1500; // the rows are laid out differently: the seen stories' rows land above the top
    });
    act(() => updateDevicePrefs({ layout: "compact" }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: DEFAULT_PAPER_NAME })).toBeNull());
    await settle();
    expect(marked(calls)).toHaveLength(0);
  });

  it("a story pushed just past the top and pulled back before scrolling stops is not marked", async () => {
    const { calls } = routes(() => pageOf(many(1, 20)));
    go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    resized();
    scrollTo(150); // the first story goes above the top
    await frame();
    scrollTo(0); // and comes back, within the same gesture
    await frame();
    await settle();
    expect(marked(calls)).toHaveLength(0);
  });

  it("a text size change while the list is open starts from what is on screen", async () => {
    const { calls } = routes(() => pageOf(many(1, 20)));
    const { container } = go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    const order = storyIds(container);
    resized();
    // The reader stops at 450 px: stories 0 to 3 are scrolled past (and marked), 4 to 11 are on screen.
    scrollTo(450);
    await frame();
    await settle();
    expect(new Set(marked(calls).flatMap((m) => m.ids))).toEqual(new Set(order.slice(0, 4)));
    // Smaller text from the open article's controls: the stories halve, so 4 to 8 now sit above 450 px. The list scrolls
    // back so story 5, the first whose top was on screen, stays 50 px below the top (it is at 250 px now).
    story = 50;
    resized();
    expect(screen.getByTestId("list-scroll").scrollTop).toBe(200);
    scrollTo(201); // the next small scroll
    await frame();
    await settle();
    expect(new Set(marked(calls).flatMap((m) => m.ids))).toEqual(new Set(order.slice(0, 4)));
  });

  it("a change while the reader scrolls, or holds the list, is kept still only once they stop", async () => {
    routes(() => pageOf(many(1, 20)));
    go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    resized();
    const list = screen.getByTestId("list-scroll");
    scrollTo(450);
    await frame();
    await settle();
    // Mid-scroll, a finger on the list, the stories halve: the list does not scroll itself under the reader. (A finger,
    // not only the scroll's own 150 ms, so the test does not hang on how fast the machine runs it.)
    act(() => void list.dispatchEvent(Object.assign(new Event("touchstart"), { touches: [] })));
    scrollTo(460);
    await frame();
    story = 50;
    resized();
    await pass(300);
    expect(list.scrollTop).toBe(460);
    // Once they let go and stop, it scrolls back so story 5, 40 px below the top at 460, is there again (at 250 px now).
    act(() => void window.dispatchEvent(new Event("touchend")));
    await waitFor(() => expect(list.scrollTop).toBe(210));
    // A finger resting on the list holds it too, until it lifts.
    act(() => void list.dispatchEvent(new Event("pointerdown")));
    story = 100;
    resized();
    await pass(300);
    expect(list.scrollTop).toBe(210);
    act(() => void window.dispatchEvent(new Event("pointerup")));
    await waitFor(() => expect(list.scrollTop).toBe(460));
  });

  it("drops what is owed once the story it was owed for has left the screen", async () => {
    routes(() => pageOf(many(1, 20)));
    go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    resized();
    const list = screen.getByTestId("list-scroll");
    scrollTo(450);
    await frame();
    await settle();
    act(() => void list.dispatchEvent(Object.assign(new Event("touchstart"), { touches: [] })));
    scrollTo(460);
    await frame();
    story = 50; // the stories above the top halve while the finger is down: the list owes a scroll
    resized();
    // The fling carries the reader far past the story that was owed it.
    scrollTo(3000);
    await frame();
    act(() => void window.dispatchEvent(new Event("touchend")));
    await pass(400);
    expect(list.scrollTop).toBe(3000);
  });

  it("a context menu that swallows the release lets the list keep the place again", async () => {
    routes(() => pageOf(many(1, 20)));
    go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    resized();
    const list = screen.getByTestId("list-scroll");
    scrollTo(460);
    await frame();
    await settle();
    act(() => void list.dispatchEvent(new Event("pointerdown")));
    story = 50;
    resized();
    await pass(300);
    expect(list.scrollTop).toBe(460); // held while the button is down
    act(() => void list.dispatchEvent(new Event("contextmenu"))); // no pointerup follows
    await waitFor(() => expect(list.scrollTop).toBe(210));
  });

  it("a story node replaced under the finger lets the list keep the place again", async () => {
    routes(() => pageOf(many(1, 20)));
    const { container } = go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    resized();
    const list = screen.getByTestId("list-scroll");
    scrollTo(460);
    await frame();
    await settle();
    const last = [...container.querySelectorAll("article[data-item-id]")].at(-1)!;
    act(() => void last.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    story = 50;
    resized();
    await pass(300);
    expect(list.scrollTop).toBe(460);
    // The touched node goes (a re-plan moved it to another column): its release is never sent to the page.
    await act(async () => {
      last.remove();
      await Promise.resolve();
    });
    await waitFor(() => expect(list.scrollTop).toBe(210));
  });

  it("a reader at the top stays at the top when the stories move", async () => {
    routes(() => pageOf(many(1, 20)));
    go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    resized();
    story = 50;
    resized();
    await pass(300);
    expect(screen.getByTestId("list-scroll").scrollTop).toBe(0);
  });

  it("a pull to refresh let go is not taken for a move: the next scroll marks what it passes", async () => {
    const { calls } = routes(() => pageOf(many(1, 20)));
    const { container } = go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    const order = storyIds(container);
    resized();
    const list = screen.getByTestId("list-scroll");
    const touch = (type: string, y: number) =>
      act(() => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, "touches", { value: type === "touchend" ? [] : [{ clientX: 100, clientY: y }] });
        list.dispatchEvent(ev);
      });
    // A short pull, not far enough to refresh: the content is held 65 px down, and looked at there.
    touch("touchstart", 100);
    touch("touchmove", 110);
    touch("touchmove", 230);
    expect((list.firstElementChild as HTMLElement).style.transform).toBe("translateY(65px)");
    resized();
    touch("touchend", 230);
    expect((list.firstElementChild as HTMLElement).style.transform).toBe("");
    // The first story (0-100) was in view; a scroll of 150 px carries it above the top.
    scrollTo(150);
    await frame();
    await settle();
    expect(marked(calls).flatMap((m) => m.ids)).toEqual([order[0]]);
  });

  it("a reflow during a fling, looked at before the ResizeObserver reports, marks nothing it moved", async () => {
    const { calls } = routes(() => pageOf(many(1, 20)));
    go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    resized();
    scrollTo(50); // stories 0 to 8 seen, none above the top
    await frame();
    // The page reflows between two frames of the fling (the stories halve), and the browser runs the next scroll and
    // its animation frame before it delivers the resize. The settle comes first here too: a re-plan that keeps the
    // page's size is never reported at all.
    story = 50;
    scrollTo(60);
    await frame();
    await settle();
    expect(marked(calls)).toHaveLength(0);
    resized();
    expect(marked(calls)).toHaveLength(0);
  });

  it("sub-pixel positions that differ between scroll frames are the same layout", async () => {
    const { calls } = routes(() => pageOf(many(1, 20)));
    const { container } = go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    const order = storyIds(container);
    // The stories sit at x.5 within the pages, and each frame reports them a hair either side of it.
    subpixel = 0.499;
    resized();
    subpixel = 0.501;
    scrollTo(150); // the first story goes above the top
    await frame();
    subpixel = 0.499;
    scrollTo(160);
    await frame();
    await settle();
    expect(marked(calls).flatMap((m) => m.ids)).toEqual([order[0]]);
  });

  it("more pages appended before scrolling settles keep a story the reader scrolled past", async () => {
    // The first page is enough for a front page and keeps more to come; the next one waits until the test lets it go.
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const { calls } = routes();
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://127.0.0.1");
      calls.push({ method: (init?.method ?? "GET").toUpperCase(), url, init });
      if (url.pathname === "/api/bootstrap") return json(bootstrap);
      if (url.pathname === "/api/items/mark-read") return json({ changed: JSON.parse(String(init?.body)).ids, restored: [] });
      if (url.pathname === "/api/items" && url.searchParams.get("cursor") === "c1") {
        await gate;
        return json(pageOf(many(LEAD_WINDOW + 1, 60)));
      }
      if (url.pathname === "/api/items") return json(pageOf(many(1, LEAD_WINDOW), "c1"));
      throw new Error(`unmocked request: ${url.pathname}`);
    });
    const { container } = go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    const before = storyIds(container);
    resized();
    scrollTo(150); // the first story goes above the top
    await frame();
    // The next page arrives mid-scroll: new pages are added below, nothing already printed moves.
    await act(async () => release());
    await waitFor(() => expect(storyIds(container).length).toBeGreaterThan(before.length));
    expect(storyIds(container).slice(0, before.length)).toEqual(before);
    resized();
    scrollTo(160);
    await frame();
    await settle();
    expect(marked(calls).flatMap((m) => m.ids)).toEqual([before[0]]);
  });

  it("turning the setting off with a settle pending, then on again, marks nothing from before", async () => {
    const { calls } = routes(() => pageOf(many(1, 20)));
    go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    resized();
    scrollTo(150); // the first story is scrolled past, its settle pending
    await frame();
    act(() => updatePrefs({ markReadOnScroll: false }));
    await settle();
    act(() => updatePrefs({ markReadOnScroll: true }));
    scrollTo(151); // any later scroll
    await frame();
    await settle();
    expect(marked(calls)).toHaveLength(0);
  });

  it("after a reload that returns to the remembered place, scrolling on marks the stories it passes (#560)", async () => {
    const { calls } = routes(() => pageOf(many(1, 20)));
    // The page was left with story 6 at the top; the reload has to bring it back there.
    rememberListTop("unread", { id: String(card(7).id), y: 0 });
    const { container } = go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    const order = storyIds(container);
    await waitFor(() => expect(screen.getByTestId("list-scroll").scrollTop).toBe(order.indexOf(String(card(7).id)) * story));
    resized();
    const back = screen.getByTestId("list-scroll").scrollTop;
    // Two screens on: the stories that were on screen at the place are above the top now.
    scrollTo(back + 1000);
    await frame();
    await waitFor(() => expect(marked(calls)).toHaveLength(1), { timeout: 3000 });
    const first = order.indexOf(String(card(7).id));
    expect(new Set(marked(calls)[0]?.ids)).toEqual(new Set(order.slice(first, first + 8)));
  });
});

describe("the paper's name setting", () => {
  it("is a text field in Settings, saved for this device and synced with its profile", async () => {
    routes();
    go("/settings/appearance");
    const field = await screen.findByRole("textbox", { name: "Name of the Gazette" });
    expect(field).toHaveAttribute("placeholder", DEFAULT_PAPER_NAME);
    await userEvent.type(field, "The Daily Kipple");
    expect(devicePrefsStore.get().paperName).toBe("The Daily Kipple");
    expect(profileOf({ theme: themeStore.get(), prefs: prefsStore.get(), dp: devicePrefsStore.get() })["client.paper_name"]).toBe("The Daily Kipple");
    expect(within(field.parentElement!).getByText(/Empty uses The Gazette/)).toBeInTheDocument();
    // A pasted line separator would break the masthead and the server would refuse it: it is not saved, and says so.
    fireEvent.change(field, { target: { value: "The Daily\u2028Kipple" } });
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(await within(field.parentElement!).findByRole("alert")).toHaveTextContent(/must fit on one line/);
    expect(devicePrefsStore.get().paperName).toBe("The Daily Kipple");
    fireEvent.change(field, { target: { value: "Morning Notes" } });
    expect(field).not.toHaveAttribute("aria-invalid");
    expect(devicePrefsStore.get().paperName).toBe("Morning Notes");
  });
});

describe("the Gazette on a touch screen", () => {
  it("draws a Star on every story where the only pointer is a finger, and none where there is a mouse", async () => {
    routes();
    const first = go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    expect(screen.queryByRole("button", { name: /^Star:/ })).toBeNull();
    first.unmount();
    fingerOnly();
    const { container } = go("/l/unread");
    await screen.findByRole("heading", { name: DEFAULT_PAPER_NAME });
    const stories = container.querySelectorAll("article[data-item-id]");
    expect(stories.length).toBeGreaterThan(0);
    for (const story of stories) {
      const star = within(story as HTMLElement).getByRole("button", { name: /^Star: / });
      expect(star).toHaveClass("hit-row");
    }
  });
});

it("asks for no more articles before its stories are drawn, when an empty page puts the end in reach", async () => {
  // As in a browser: the list's width is known a moment after the page is made, and the first look at the end sees the
  // page as it is by then. Its end is in reach only while no story is drawn.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private cb: ResizeObserverCallback) {}
      observe(target: Element) {
        setTimeout(() => act(() => this.cb([{ target, contentRect: target.getBoundingClientRect() } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver)), 60);
      }
      unobserve() {}
      disconnect() {}
    },
  );
  let looks = 0;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      live = true;
      constructor(private cb: (looks: { isIntersecting: boolean }[]) => void) {}
      observe() {
        setTimeout(() => {
          if (!this.live) return;
          looks += 1;
          act(() => this.cb([{ isIntersecting: !document.querySelector("article[data-item-id]") }]));
        }, 0);
      }
      unobserve() {}
      disconnect() {
        this.live = false;
      }
      takeRecords() {
        return [];
      }
    },
  );
  // One page holds all the front page needs, so nothing else asks for a second.
  const { calls } = routes((u) => pageOf(many(u.searchParams.has("cursor") ? LEAD_WINDOW + 1 : 1, LEAD_WINDOW), "c1"));
  const { container } = go("/l/unread");
  await waitFor(() => expect(storyIds(container).length).toBeGreaterThan(0));
  await act(() => new Promise((r) => setTimeout(r, 150)));
  expect(looks).toBeGreaterThan(0);
  expect(itemCalls(calls).filter((c) => c.url.searchParams.has("cursor"))).toHaveLength(0);
});
