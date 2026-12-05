import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WIDE_QUERY } from "@/lib/useMedia";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient } from "@tanstack/react-query";
import App, { makeQueryClient } from "@/App";
import type { SettingMeta } from "@/api/admin";
import { authStore } from "@/api/client";
import { initialLive, liveStore } from "@/api/events";
import { keys } from "@/api/queries";
import type { Bootstrap } from "@/api/types";
import { rowMenuStore } from "@/gestures/rowMenu";
import { TOUCH_QUERY } from "@/ui/menu";
import { resetDevicePrefs, devicePrefsStore, updateDevicePrefs } from "@/lib/devicePrefs";
import { itemActions } from "@/lib/itemActions";
import { DEFAULT_PREFS, applyPrefs, prefsStore } from "@/lib/prefs";
import { resetUndo, undoLast } from "@/lib/undo";
import { INFO_MS, ACTION_MS, clearToasts, toast, toastMs, Toasts } from "@/shell/toasts";
import { bootstrap, card, detail, json, mockFetch, pageOf } from "@/test/mockApi";
import { AWAY_MS, clearListMemory, NewArticlesPill } from "./ListPane";

/** Select mode starts from the Feed actions menu. */
async function startSelect(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Feed actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Select feeds" }));
}

class NoES {
  addEventListener() {}
  close() {}
}

function go(path: string) {
  window.history.replaceState({ idx: 0 }, "", path);
  return render(<App client={makeQueryClient({ retry: false })} />);
}

function media(...on: string[]) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: on.some((q) => query.includes(q)),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  }));
}
const WIDE = WIDE_QUERY;

const feedBase = bootstrap.feeds[0] as Bootstrap["feeds"][number];
const feed = (id: string, folder: string, title: string, over: Partial<Bootstrap["feeds"][number]> = {}) => ({ ...feedBase, id, folder_id: folder, title, ...over });
const boot3: Bootstrap = {
  ...bootstrap,
  settings: { "library.favorites": [] },
  folders: [
    { id: "1", name: "News", position: 0, is_default: true, unread: 3 },
    { id: "2", name: "Tech", position: 1, is_default: false, unread: 2 },
  ],
  feeds: [feed("1", "1", "Alpha", { starred_count: 2 }), feed("2", "1", "Bravo", { starred_count: 1 }), feed("3", "1", "Charlie"), feed("4", "2", "Delta")],
};

/** The favorites list of the last save sent to the server. */
const lastFavoritesSent = (calls: { method: string; url: URL; init?: RequestInit }[]): Record<string, string>[] | undefined => {
  const sent = calls.filter((c) => c.method === "PATCH" && c.url.pathname === "/api/settings");
  const last = sent[sent.length - 1];
  return last ? JSON.parse(String(last.init?.body))["library.favorites"] : undefined;
};

function routes(extra: Parameters<typeof mockFetch>[0] = {}, boot: Bootstrap = bootstrap) {
  return mockFetch({
    "GET /api/bootstrap": () => json(boot),
    "GET /api/items": () => json(pageOf([card(1), card(2), card(3)])),
    "GET /api/items/1001": () => json(detail(1)),
    "POST /api/items/1001/open": () => json({ session_key: "k", item: detail(1, { read: true }) }),
    "POST /api/items/mark-read": (_u, init) => json({ changed: JSON.parse(String(init?.body)).ids, restored: [] }),
    "GET /api/settings": () => json({ settings: [], values: {} }),
    "PATCH /api/settings": (_u, init) => json({ settings: [], values: JSON.parse(String(init?.body)) }),
    "GET /api/filters": () => json({ filters: [] }),
    "GET /api/devices": () => json({ devices: [] }),
    ...extra,
  });
}

beforeEach(() => {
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
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the "N new articles" pill', () => {
  it("stays mounted and only toggles its state, keeping the last count while it fades", () => {
    const click = vi.fn();
    const { rerender } = render(<NewArticlesPill count={2} onClick={click} />);
    const pill = screen.getByRole("button", { name: "2 new articles" });
    expect(pill).toHaveAttribute("data-open", "true");
    rerender(<NewArticlesPill count={0} onClick={click} />);
    // Same node (no unmount, no layout change), hidden from assistive tech and the tab order, text kept for the fade.
    const hidden = screen.getByText("2 new articles");
    expect(hidden).toBe(pill);
    expect(hidden).toHaveAttribute("data-open", "false");
    expect(hidden).toHaveAttribute("aria-hidden", "true");
    expect(hidden).toHaveAttribute("tabindex", "-1");
    rerender(<NewArticlesPill count={1} onClick={click} />);
    expect(screen.getByRole("button", { name: "1 new article" })).toBe(pill);
  });
});

describe("back to the newest stories", () => {
  const listScroll = () => screen.getByTestId("list-scroll");
  const spyScroll = () => vi.spyOn(listScroll(), "scrollTo");
  const setVisibility = (state: "visible" | "hidden") => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
  };
  afterEach(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  });

  it("a tap on the list header scrolls the list to the top; a tap on a header control does not", async () => {
    routes();
    go("/l/unread");
    await screen.findByText("Article number 1");
    const scroll = spyScroll();
    const header = listScroll().closest("main")?.querySelector("header") as HTMLElement;
    fireEvent.click(header);
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ top: 0 }));
    scroll.mockClear();
    fireEvent.click(within(header).getByRole("button", { name: "List actions" }));
    expect(scroll).not.toHaveBeenCalled();
  });

  it("closing a header menu's sheet by its backdrop leaves the list where it is", async () => {
    media(TOUCH_QUERY);
    routes();
    go("/l/unread");
    await screen.findByText("Article number 1");
    const scroll = spyScroll();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "List actions" }));
    await screen.findByRole("menu");
    const backdrop = document.querySelector("[data-menu-backdrop]") as HTMLElement;
    expect(backdrop).not.toBeNull();
    fireEvent.click(backdrop);
    expect(scroll).not.toHaveBeenCalled();
  });

  it("coming back after half an hour away starts at the top; a short break keeps the place", async () => {
    routes();
    go("/l/unread");
    await screen.findByText("Article number 1");
    const scroll = spyScroll();
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    setVisibility("hidden");
    now += 5 * 60 * 1000;
    setVisibility("visible");
    expect(scroll).not.toHaveBeenCalled();
    setVisibility("hidden");
    now += AWAY_MS;
    setVisibility("visible");
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ top: 0 }));
  });
});

describe("toasts", () => {
  it("info toasts last 8 s, an action toast 15 s, an error until dismissed", () => {
    expect(toastMs({ kind: "info" })).toBe(INFO_MS);
    expect(INFO_MS).toBeGreaterThanOrEqual(8000);
    expect(toastMs({ kind: "info", action: { label: "Undo", run() {} } })).toBe(ACTION_MS);
    expect(ACTION_MS).toBe(15000);
    expect(toastMs({ kind: "error" })).toBeNull();
  });

  it("dismisses on the clock, holds while hovered or focused, and errors need a click", async () => {
    vi.useFakeTimers();
    render(<Toasts />);
    act(() => void toast("Link copied"));
    expect(screen.getByText("Link copied")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(7900));
    expect(screen.getByText("Link copied")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(200));
    expect(screen.queryByText("Link copied")).toBeNull();

    act(() => void toast("Hold me"));
    const box = screen.getByText("Hold me").parentElement as HTMLElement;
    fireEvent.pointerEnter(box);
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByText("Hold me")).toBeInTheDocument();
    fireEvent.pointerLeave(box);
    act(() => vi.advanceTimersByTime(8100));
    expect(screen.queryByText("Hold me")).toBeNull();

    act(() => void toast("Something failed", "error"));
    act(() => vi.advanceTimersByTime(120_000));
    expect(screen.getByText("Something failed")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Something failed")).toBeNull();
  });

  it("uses the themed toast surface, not the plain card look", () => {
    render(<Toasts />);
    act(() => void toast("Styled"));
    const box = screen.getByText("Styled").parentElement as HTMLElement;
    expect(box.className).toContain("var(--kp-toast-bg)");
    expect(box.className).toContain("border-accent");
  });
});

describe("read state in the Unread list", () => {
  const menuFor = async (user: ReturnType<typeof userEvent.setup>, n: number) => {
    const row = document.querySelector(`[data-item-id="${1000 + n}"]`) as HTMLElement;
    await user.click(within(row).getByRole("button", { name: /^More actions: / }));
  };

  it("labels the row menu and the article button by their action", async () => {
    routes();
    go("/l/unread");
    await screen.findByText("Article number 1");
    const user = userEvent.setup();
    await menuFor(user, 1);
    expect(await screen.findByRole("menuitem", { name: "Mark as read" })).toBeInTheDocument();
  });

  it("a row marked read from its menu leaves the Unread list after about 1.5 s, and Undo brings it back", async () => {
    routes();
    go("/l/unread");
    await screen.findByText("Article number 1");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    await menuFor(user, 1);
    await user.click(await screen.findByRole("menuitem", { name: "Mark as read" }));
    await waitFor(() => expect(screen.getByText("Marked read")).toBeInTheDocument());
    // Still there, dimmed, for a moment (with the undo toast up)...
    await act(async () => void (await vi.advanceTimersByTimeAsync(1000)));
    expect(screen.getByText("Article number 1")).toBeInTheDocument();
    // ...then gone.
    await act(async () => void (await vi.advanceTimersByTimeAsync(900)));
    await waitFor(() => expect(screen.queryByText("Article number 1")).toBeNull());
    expect(screen.getByText("Article number 2")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByText("Article number 1")).toBeInTheDocument();
  });

  it("Undo inside the 1.5 s keeps the row from ever leaving", async () => {
    routes();
    go("/l/unread");
    await screen.findByText("Article number 1");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
    await menuFor(user, 1);
    await user.click(await screen.findByRole("menuitem", { name: "Mark as read" }));
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(3000)));
    expect(screen.getByText("Article number 1")).toBeInTheDocument();
  });

  it("phone: marked read, then an article is opened (the list unmounts), then Undo: the row is back when the list returns", async () => {
    routes();
    const first = go("/l/unread");
    await screen.findByText("Article number 1");
    const user = userEvent.setup();
    await menuFor(user, 1);
    await user.click(await screen.findByRole("menuitem", { name: "Mark as read" }));
    await waitFor(() => expect(screen.getByText("Marked read")).toBeInTheDocument());
    // Within 1.5 s the list goes away (a phone shows the article as a new screen): the row is remembered as gone.
    first.unmount();
    await act(async () => void (await undoLast()));
    go("/l/unread");
    expect(await screen.findByText("Article number 1")).toBeInTheDocument();
    expect(screen.getByText("Article number 2")).toBeInTheDocument();
  });

  it("a remembered-hidden row that comes back unread (not marked on purpose) is shown again on return", async () => {
    routes();
    const first = go("/l/unread");
    await screen.findByText("Article number 1");
    const user = userEvent.setup();
    await menuFor(user, 1);
    await user.click(await screen.findByRole("menuitem", { name: "Mark as read" }));
    first.unmount();
    // Undone somewhere the list could not hear (its intent is gone): the server serves it unread again.
    const { readIntent } = await import("@/lib/itemActions");
    act(() => readIntent.set(new Set()));
    go("/l/unread");
    expect(await screen.findByText("Article number 1")).toBeInTheDocument();
  });

  it("an article marked unread again is a normal unread row (and menu items say what they do)", async () => {
    routes();
    go("/l/unread");
    await screen.findByText("Article number 1");
    const user = userEvent.setup();
    await menuFor(user, 1);
    await user.click(await screen.findByRole("menuitem", { name: "Mark as read" }));
    await menuFor(user, 1);
    await user.click(await screen.findByRole("menuitem", { name: "Mark as unread" }));
    expect(document.querySelector('[data-item-id="1001"] [data-unread="true"]')).not.toBeNull();
  });

  it("marking unread makes the article show up in the Unread list even if it was not in that snapshot", async () => {
    const qc = new QueryClient();
    const unread = { view: "unread" as const };
    const all = { view: "all" as const };
    qc.setQueryData(keys.items(unread), { pages: [pageOf([card(2)])], pageParams: [""] });
    qc.setQueryData(keys.items(all), { pages: [pageOf([card(1), card(2, { read: true })])], pageParams: [""] });
    mockFetch({ "POST /api/items/mark-read": () => json({ changed: ["1002"], restored: [] }) });
    await itemActions(qc).setRead(["1002"], false, "key");
    // The read article is unread now, so the stale Unread snapshot must reload the next time it is shown.
    expect(qc.getQueryState(keys.items(unread))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(keys.items(all))?.isInvalidated).toBe(false);
  });

  it("the feed name in the article opens that feed's list, not the website", async () => {
    routes();
    media(WIDE);
    go("/i/1001?from=unread");
    await screen.findByTestId("article-body");
    const link = within(screen.getByRole("heading", { level: 1 }).closest("header") as HTMLElement).getAllByRole("link")[0] as HTMLElement;
    expect(link.getAttribute("href")).toMatch(/^\/l\?feed=/);
  });

  it("the read/unread item in the article's More menu is labelled by its action and the byline shows the state", async () => {
    routes();
    media(WIDE);
    go("/i/1001?from=unread");
    await screen.findByTestId("article-body");
    // Opening marks it read, and a read article says nothing (a "Read" word beside the toggle looked like a button).
    await waitFor(() => expect(screen.queryByTestId("read-state")).toBeNull());
    await userEvent.setup().click(within(screen.getByRole("toolbar", { name: "Article actions" })).getByRole("button", { name: "More actions" }));
    expect(await screen.findByRole("menuitem", { name: "Mark as unread" })).toBeInTheDocument();
  });

  it("an unread article says Unread in the byline as plain text, not as a pill (#425)", async () => {
    routes({ "POST /api/items/mark-read": () => json({ changed: ["1001"], restored: [] }) });
    media(WIDE);
    go("/i/1001?from=unread");
    await screen.findByTestId("article-body");
    await waitFor(() => expect(screen.queryByTestId("read-state")).toBeNull());
    const user = userEvent.setup();
    await user.click(within(screen.getByRole("toolbar", { name: "Article actions" })).getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Mark as unread" }));
    const state = await screen.findByTestId("read-state");
    expect(state).toHaveTextContent("Unread");
    // No border or pill shape that would make it look like a second button.
    expect(state.className).not.toMatch(/\b(border|rounded-full)\b/);
  });
});

describe("sidebar", () => {
  it("has no Feed health entry, keeps Settings at the bottom, and has no Settings gear in the list header", async () => {
    routes();
    media(WIDE);
    go("/l/unread");
    await screen.findByText("Article number 1");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(within(nav).queryByRole("link", { name: /Feed health/ })).toBeNull();
    const links = within(nav).getAllByRole("link");
    expect(links[links.length - 1]).toHaveAccessibleName("Settings"); // pinned at the bottom
    const header = screen.getByRole("heading", { level: 1, name: "Unread" }).closest("header") as HTMLElement;
    expect(within(header).queryByRole("link", { name: "Settings" })).toBeNull(); // the sidebar has it
    // The controls sit in a box capped at 25rem and left-aligned, so a full-width grid layout cannot push them right.
    expect(header.querySelector(".max-w-\\[25rem\\]")).not.toBeNull();
  });

  // The archive feed ("Unsubscribed (starred)") holds starred articles of unsubscribed feeds. The server no
  // longer lists it, but a bootstrap cached before that (offline) still can: it must show up nowhere.
  const archive = feed("9", "3", "Unsubscribed (starred)", { is_archive: true, status: "archive", unread: 4, starred_count: 4 });
  const withArchive: Bootstrap = {
    ...boot3,
    folders: [...boot3.folders, { id: "3", name: "Holding", position: 2, is_default: false, unread: 0 }],
    feeds: [...boot3.feeds.slice(0, 1), { ...archive, folder_id: "1" }, ...boot3.feeds.slice(1), archive],
  };

  it("never lists the archive feed, nor a folder that only holds it", async () => {
    routes({}, withArchive);
    media(WIDE);
    go("/l/unread");
    await screen.findByText("Article number 1");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(within(nav).getByRole("link", { name: /Alpha/ })).toBeInTheDocument();
    expect(within(nav).queryByText("Unsubscribed (starred)")).toBeNull();
    expect(within(nav).queryByRole("link", { name: /Holding/ })).toBeNull();
    expect(within(nav).queryByRole("button", { name: "Collapse Holding" })).toBeNull();
  });

  it("with no feeds the welcome appears once: the list has it, the sidebar a link, the reader pane no placeholder, Search says to add a feed", async () => {
    routes({ "GET /api/items": () => json(pageOf([])) }, { ...bootstrap, feeds: [], folders: bootstrap.folders });
    media(WIDE);
    go("/l/unread");
    expect(await screen.findByRole("heading", { name: "No feeds yet" })).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { name: "No feeds yet" })).toHaveLength(1);
    expect(screen.queryByText("Select an article to read it here.")).toBeNull();
    // The header keeps the title and the Show tabs; the controls that act on a list of articles wait for a feed.
    expect(screen.getByRole("navigation", { name: "Show" })).toBeInTheDocument();
    for (const name of ["Oldest first", "List actions", /^Show and sort/]) expect(screen.queryByRole("button", { name })).toBeNull();
  });

  it("Search with no feeds says to add a feed first, not that nothing matched", async () => {
    routes({ "GET /api/items": () => json(pageOf([])) }, { ...bootstrap, feeds: [] });
    media(WIDE);
    go("/search?q=news");
    expect(await screen.findByRole("heading", { name: "Add a feed first" })).toBeInTheDocument();
    expect(screen.queryByText(/No results/)).toBeNull();
  });

  it('says "No feeds yet" when the archive feed is the only feed', async () => {
    routes({}, { ...bootstrap, feeds: [{ ...archive, folder_id: "1" }] });
    media(WIDE);
    go("/l/unread");
    const nav = await screen.findByRole("navigation", { name: "Primary" });
    expect(await within(nav).findByText(/No feeds yet\./)).toBeInTheDocument();
    expect(within(nav).getByRole("link", { name: "Add a feed" })).toBeInTheDocument();
    expect(within(nav).queryByText("Unsubscribed (starred)")).toBeNull();
  });

  it("[ and ] skip the archive feed and the folder that only holds it", async () => {
    routes({}, withArchive);
    media(WIDE);
    go("/l/unread?feed=1");
    const next = await screen.findByRole("button", { name: /^Next feed/ });
    await userEvent.setup().click(next);
    await waitFor(() => expect(window.location.search).toBe("?feed=2"));
    go("/l/unread?folder=2");
    expect(await screen.findByRole("button", { name: "Next folder" })).toBeDisabled();
  });

  it("folders collapse and expand, and the choice is kept on this device", async () => {
    routes({}, boot3);
    media(WIDE);
    go("/l/unread");
    await screen.findByText("Article number 1");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const user = userEvent.setup();
    expect(within(nav).getByRole("link", { name: /Alpha/ })).toBeInTheDocument();
    await user.click(within(nav).getByRole("button", { name: "Collapse News" }));
    expect(within(nav).queryByRole("link", { name: /Alpha/ })).toBeNull();
    expect(within(nav).getByRole("link", { name: /Delta/ })).toBeInTheDocument(); // other folders unaffected
    expect(within(nav).getByRole("button", { name: "Expand News" })).toHaveAttribute("aria-expanded", "false");
    expect(devicePrefsStore.get().collapsedFolders).toEqual(["1"]);
    await user.click(within(nav).getByRole("button", { name: "Expand News" }));
    expect(within(nav).getByRole("link", { name: /Alpha/ })).toBeInTheDocument();
    expect(devicePrefsStore.get().collapsedFolders).toEqual([]);
  });

  it("a favorited folder collapses and expands from Favorites, in step with its place in the Feeds list", async () => {
    routes({}, boot3);
    media(WIDE);
    go("/l/unread");
    await screen.findByText("Article number 1");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const user = userEvent.setup();
    await user.click(within(nav).getByRole("button", { name: /^(Add|Remove) News (to|from) favorites$/ }));
    const fav = await within(nav).findByRole("region", { name: "Favorites" });
    expect(within(fav).getByRole("link", { name: /Alpha/ })).toBeInTheDocument();
    await user.click(within(fav).getByRole("button", { name: "Collapse News" }));
    expect(within(fav).queryByRole("link", { name: /Alpha/ })).toBeNull();
    expect(within(fav).getByRole("button", { name: "Expand News" })).toHaveAttribute("aria-expanded", "false");
    expect(devicePrefsStore.get().collapsedFolders).toEqual(["1"]);
    expect(within(nav).queryByRole("link", { name: /Alpha/ })).toBeNull(); // one state per folder, per device
    await user.click(within(fav).getByRole("button", { name: "Expand News" }));
    expect(within(fav).getByRole("link", { name: /Alpha/ })).toBeInTheDocument();
    expect(devicePrefsStore.get().collapsedFolders).toEqual([]);
  });

  it("favorites are pinned in a Favorites section and saved to the account", async () => {
    const { calls } = routes({}, boot3);
    media(WIDE);
    go("/l/unread");
    await screen.findByText("Article number 1");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const user = userEvent.setup();
    expect(within(nav).queryByRole("region", { name: "Favorites" })).toBeNull();
    await user.click(within(nav).getByRole("button", { name: /^(Add|Remove) Delta (to|from) favorites$/ }));
    await user.click(within(nav).getByRole("button", { name: /^(Add|Remove) News (to|from) favorites$/ }));
    const fav = await within(nav).findByRole("region", { name: "Favorites" });
    // A favorited folder lists its feeds beneath it (the folder starts expanded).
    expect(within(fav).getAllByRole("link").map((l) => l.textContent)).toEqual(["Delta", "News", "Alpha", "Bravo", "Charlie"].map((t) => expect.stringContaining(t)));
    expect(lastFavoritesSent(calls)).toEqual([
      { t: "feed", id: "4" },
      { t: "folder", id: "1" },
    ]);
    await user.click(within(fav).getByRole("button", { name: /^(Add|Remove) Delta (to|from) favorites$/ }));
    await waitFor(() => expect(lastFavoritesSent(calls)).toEqual([{ t: "folder", id: "1" }]));
  });

  it("with a server that has library.favorites, a star PATCHes the setting", async () => {
    const { calls } = routes({}, boot3);
    media(WIDE);
    go("/l/unread");
    await screen.findByText("Article number 1");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    await userEvent.setup().click(within(nav).getByRole("button", { name: /^(Add|Remove) Bravo (to|from) favorites$/ }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH" && c.url.pathname === "/api/settings")).toBe(true));
    const patch = calls.find((c) => c.method === "PATCH");
    expect(JSON.parse(String(patch?.init?.body))).toEqual({ "library.favorites": [{ t: "feed", id: "2" }] });
    expect(await within(nav).findByRole("region", { name: "Favorites" })).toBeInTheDocument();
  });

  it("a favorite the server refuses is taken back, not kept on this device", async () => {
    const { calls } = routes({ "PATCH /api/settings": () => json({ error: "invalid_settings", issues: [{ key: "library.favorites", message: "too many items" }], keys: ["library.favorites"] }, 400) }, boot3);
    media(WIDE);
    go("/l/unread");
    await screen.findByText("Article number 1");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    await userEvent.setup().click(within(nav).getByRole("button", { name: /^(Add|Remove) Bravo (to|from) favorites$/ }));
    await waitFor(() => expect(lastFavoritesSent(calls)).toEqual([{ t: "feed", id: "2" }]));
    await waitFor(() => expect(within(nav).queryByRole("region", { name: "Favorites" })).toBeNull());
  });

  it("the unread badge follows the device setting and shows thousands as 4.3k in the sidebar", async () => {
    routes({}, { ...boot3, counts: { unread: 4321, starred: 0 } });
    media(WIDE);
    go("/l/unread");
    await screen.findByText("Article number 1");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(within(nav).getAllByTestId("unread-count")[0]).toHaveTextContent("4.3k");
    act(() => updateDevicePrefs({ unreadBadge: "off" }));
    expect(within(nav).queryAllByTestId("unread-count")).toHaveLength(0);
    act(() => updateDevicePrefs({ unreadBadge: "dot" }));
    expect(within(nav).getAllByTestId("unread-dot").length).toBeGreaterThan(0);
  });

  it("the tab bar on a phone shows the same badge setting, stopping at 99+ so its width stays fixed", async () => {
    routes({}, { ...boot3, counts: { unread: 1500, starred: 0 } });
    go("/l/unread");
    await screen.findByText("Article number 1");
    const tabs = screen.getByRole("navigation", { name: "Primary" });
    expect(within(tabs).getByTestId("unread-count")).toHaveTextContent("99+");
    act(() => updateDevicePrefs({ unreadBadge: "off" }));
    expect(within(tabs).queryByTestId("unread-count")).toBeNull();
  });

  it("a wide saved sidebar is capped so the list and article keep their room and their gutters, and the handle says so", async () => {
    routes();
    media(WIDE);
    vi.stubGlobal("innerWidth", 1000);
    updateDevicePrefs({ sidebarWidth: 420 });
    go("/l/unread");
    await screen.findByText("Article number 1");
    const side = screen.getByRole("separator", { name: "Resize sidebar" });
    // 1000 less the list (336), the article (316) and the two 24 px gutters.
    expect(side).toHaveAttribute("aria-valuemax", "300");
    expect(side).toHaveAttribute("aria-valuenow", "300");
    expect((side.closest("nav")?.parentElement as HTMLElement).style.width).toBe("300px");
  });

  it("the sidebar cap leaves the room a notch takes at the right, and its Large targets and text size take", async () => {
    routes();
    media(WIDE);
    vi.stubGlobal("innerWidth", 1000);
    updateDevicePrefs({ sidebarWidth: 420 });
    // The main area applies the right safe-area inset as padding; the sidebar reads it from there.
    const real = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => (el.id === "main" ? ({ paddingRight: "59px" } as CSSStyleDeclaration) : real(el, pseudo)));
    go("/l/unread");
    await screen.findByText("Article number 1");
    const side = screen.getByRole("separator", { name: "Resize sidebar" });
    expect(side).toHaveAttribute("aria-valuemax", "241"); // 1000 - 59 - (336 + 316 + 48)
    // Large targets: the list header and the toolbar need 408 and 400 px, so the sidebar is down to its floor.
    act(() => prefsStore.set({ ...DEFAULT_PREFS, largeTargets: true }));
    await waitFor(() => expect(side).toHaveAttribute("aria-valuemax", "200"));
  });

  it("the list handle never offers more than leaves the article its 316 px and its gutter, and its value is the width on screen", async () => {
    routes();
    media(WIDE);
    boxWidth(700);
    updateDevicePrefs({ listWidth: 600 });
    go("/l/unread");
    await screen.findByText("Article number 1");
    const list = screen.getByRole("separator", { name: "Resize article list" });
    expect(list).toHaveAttribute("aria-valuemax", "360");
    expect(list).toHaveAttribute("aria-valuenow", "360");
    expect((list.parentElement as HTMLElement).style.width).toBe("360px");
  });

  it("dragging the article list does not write the preference until release", async () => {
    routes();
    media(WIDE);
    boxWidth(1400);
    go("/l/unread");
    await screen.findByText("Article number 1");
    const list = screen.getByRole("separator", { name: "Resize article list" });
    const before = devicePrefsStore.get().listWidth;
    fireEvent.pointerDown(list, { pointerId: 1, clientX: 300, button: 0 });
    fireEvent.pointerMove(list, { pointerId: 1, clientX: 340 });
    fireEvent.pointerMove(list, { pointerId: 1, clientX: 380 });
    expect(devicePrefsStore.get().listWidth).toBe(before);
    fireEvent.pointerUp(list, { pointerId: 1, clientX: 380 });
    expect(devicePrefsStore.get().listWidth).not.toBe(before);
  });

  it("the sidebar and the article list are resizable and remember their widths", async () => {
    routes();
    media(WIDE);
    boxWidth(1400);
    go("/l/unread");
    await screen.findByText("Article number 1");
    const side = screen.getByRole("separator", { name: "Resize sidebar" });
    fireEvent.keyDown(side, { key: "ArrowRight" });
    expect(devicePrefsStore.get().sidebarWidth).toBe(256);
    const list = screen.getByRole("separator", { name: "Resize article list" });
    fireEvent.keyDown(list, { key: "ArrowRight", shiftKey: true });
    expect(devicePrefsStore.get().listWidth).toBeGreaterThan(300);
    fireEvent.doubleClick(list);
    expect(devicePrefsStore.get().listWidth).toBeNull();
  });
});

/** The test setup reports every element as 375 px wide; a wide layout needs a wide box. */
const boxWidth = (w: number) =>
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, top: 0, left: 0, right: w, bottom: 800, width: w, height: 800, toJSON() {} } as DOMRect);

describe("manage feeds", () => {
  const reorderCalls = (calls: { method: string; url: URL; init?: RequestInit }[]) =>
    calls.filter((c) => c.url.pathname === "/api/reorder").map((c) => JSON.parse(String(c.init?.body)));

  it("the grip moves a feed with the arrow keys, saves in one reorder call and says Saved", async () => {
    const { calls } = routes({ "POST /api/reorder": () => json({ changed_feeds: ["1", "2"], changed_folders: [] }) }, boot3);
    go("/feeds");
    await screen.findByText("Alpha");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const grip = screen.getByRole("button", { name: /Reorder Alpha/ });
    fireEvent.keyDown(grip, { key: "ArrowDown" });
    await waitFor(() => expect(reorderCalls(calls)).toEqual([{ feeds: [{ folder_id: "1", ids: ["2", "1", "3"] }] }]));
    expect(await screen.findByText("Saved")).toBeInTheDocument();
  });

  it("a save queued behind one the server refused is dropped, not sent, and the server's order comes back", async () => {
    let refuse: (r: Response) => void = () => {};
    const { calls } = routes({ "POST /api/reorder": () => new Promise<Response>((r) => (refuse = r)) }, boot3);
    go("/feeds");
    await screen.findByText("Alpha");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.keyDown(screen.getByRole("button", { name: /Reorder Alpha/ }), { key: "ArrowDown" });
    await waitFor(() => expect(reorderCalls(calls)).toHaveLength(1));
    // A second move while the first is still saving: planned on top of the first, so it waits behind it.
    fireEvent.keyDown(screen.getByRole("button", { name: /Reorder Alpha/ }), { key: "ArrowDown" });
    const boots = calls.filter((c) => c.url.pathname === "/api/bootstrap").length;
    refuse(json({ error: "bad_request", message: "no such feed 9" }, 400));
    await waitFor(() => expect(calls.filter((c) => c.url.pathname === "/api/bootstrap").length).toBeGreaterThan(boots));
    expect(reorderCalls(calls)).toEqual([{ feeds: [{ folder_id: "1", ids: ["2", "1", "3"] }] }]);
    // The refetch paints the server's order again.
    await waitFor(() => expect(screen.getAllByRole("button", { name: /^Reorder (Alpha|Bravo|Charlie)\./ })[0]).toHaveAccessibleName(/^Reorder Alpha\./));
    // Nothing more was sent once the queue drained.
    await new Promise((r) => setTimeout(r, 50));
    expect(reorderCalls(calls)).toHaveLength(1);
  });

  it("a folder collapsed on this device still shows all its feeds in Edit and Select, and stays collapsed afterwards", async () => {
    routes({}, boot3);
    updateDevicePrefs({ collapsedFolders: ["1"] });
    go("/feeds");
    await screen.findByText("News");
    expect(screen.queryByText("Alpha")).toBeNull();
    const user = userEvent.setup();
    // Edit swaps the folder's chevron for a grip, so a collapsed folder's feeds must be shown or they're unreachable.
    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByText("Alpha")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Done editing" }));
    expect(screen.queryByText("Alpha")).toBeNull();
    // Select all / shift-click range over every feed, so none may be hidden while selecting.
    await startSelect(user);
    expect(screen.getByText("Alpha")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByText("Alpha")).toBeNull();
    expect(devicePrefsStore.get().collapsedFolders).toEqual(["1"]);
  });

  it("keyboard reorder keeps focus on the moved row's grip (the keyed row is moved, which drops focus)", async () => {
    routes({ "POST /api/reorder": () => json({ changed_feeds: ["1", "2"], changed_folders: [] }) }, boot3);
    go("/feeds");
    await screen.findByText("Alpha");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const grip = screen.getByRole("button", { name: /Reorder Alpha/ });
    grip.focus();
    fireEvent.keyDown(grip, { key: "ArrowDown" });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: /Reorder Alpha/ })));
    // ...and again, from the new place, so a second press works without touching the mouse.
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowDown" });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: /Reorder Alpha/ })));
  });

  it("the Move buttons keep focus on the same button, or on the grip once it is disabled at the end", async () => {
    // A server that remembers the new order, so the refetch after the save agrees with what was moved.
    const live = { ...boot3, feeds: [...boot3.feeds] };
    routes(
      {
        "GET /api/bootstrap": () => json(live),
        "POST /api/reorder": (_u, init) => {
          const ids: string[] = JSON.parse(String(init?.body)).feeds[0].ids;
          live.feeds = [...ids.map((id) => boot3.feeds.find((f) => f.id === id)!), ...boot3.feeds.filter((f) => !ids.includes(f.id))];
          return json({ changed_feeds: ids, changed_folders: [] });
        },
      },
      boot3,
    );
    go("/feeds");
    await screen.findByText("Alpha");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.click(screen.getByRole("button", { name: "Show move buttons" }));
    await user.click(screen.getByRole("button", { name: "Move Alpha down" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Move Alpha down" })));
    await user.click(screen.getByRole("button", { name: "Move Alpha down" }));
    // Alpha is now last: its Down button is disabled, so focus goes to its grip rather than the page.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: /Reorder Alpha/ })));
  });

  it("a move the server refuses names what could not be moved", async () => {
    const spy = vi.spyOn(await import("@/shell/toasts"), "toast");
    routes({ "POST /api/reorder": () => json({ error: "folder_cycle", message: "no" }, 400) }, boot3);
    go("/feeds");
    await screen.findByText("Alpha");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.click(screen.getByRole("button", { name: "Show move buttons" }));
    await user.click(screen.getByRole("button", { name: "Move Alpha down" }));
    await waitFor(() => expect(spy.mock.calls.some(([m]) => String(m).startsWith("Couldn't move that feed."))).toBe(true));
    spy.mockRestore();
  });

  it("stars a feed and a folder into Favorites, at the top, in the order they are kept", async () => {
    const { calls } = routes({}, boot3);
    go("/feeds");
    await screen.findByText("Alpha");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^(Add|Remove) Delta (to|from) favorites$/ }));
    await user.click(screen.getByRole("button", { name: /^(Add|Remove) News (to|from) favorites$/ }));
    await user.click(screen.getByRole("button", { name: "Edit" }));
    const fav = await screen.findByRole("region", { name: "Favorites" });
    expect(within(fav).getAllByRole("link").map((l) => l.textContent)).toEqual([expect.stringContaining("Delta"), expect.stringContaining("News")]);
    // Move the second favorite up with its keyboard handle.
    fireEvent.keyDown(within(fav).getByRole("button", { name: /Reorder favorite News/ }), { key: "ArrowUp" });
    await waitFor(() => expect(lastFavoritesSent(calls)?.[0]).toEqual({ t: "folder", id: "1" }));
  });

  it("a favorited folder collapses and expands in Favorites, but is a plain row in Edit and Select", async () => {
    routes({}, boot3);
    go("/feeds");
    await screen.findByText("Alpha");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^(Add|Remove) News (to|from) favorites$/ }));
    const fav = await screen.findByRole("region", { name: "Favorites" });
    expect(within(fav).getByRole("link", { name: /^Alpha/ })).toBeInTheDocument();
    await user.click(within(fav).getByRole("button", { name: "Collapse News" }));
    expect(within(fav).queryByRole("link", { name: /^Alpha/ })).toBeNull();
    expect(devicePrefsStore.get().collapsedFolders).toEqual(["1"]);
    await user.click(within(fav).getByRole("button", { name: "Expand News" }));
    expect(within(fav).getByRole("link", { name: /^Alpha/ })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(within(await screen.findByRole("region", { name: "Favorites" })).queryByRole("button", { name: /^(Collapse|Expand) News$/ })).toBeNull();
    expect(within(screen.getByRole("region", { name: "Favorites" })).queryByRole("link", { name: /^Alpha/ })).toBeNull();
  });

  it("selects with checkboxes, shift-click ranges and whole folders, then bulk-moves in one reorder call", async () => {
    const { calls } = routes({ "POST /api/reorder": () => json({ changed_feeds: ["2", "3"], changed_folders: [] }) }, boot3);
    go("/feeds");
    await screen.findByText("Alpha");
    const user = userEvent.setup();
    await startSelect(user);
    // The button keeps its name below 400px, where its text is hidden (issue #47).
    const toggle = screen.getByRole("button", { name: "Done" });
    expect(toggle).not.toHaveAttribute("aria-pressed"); // the name carries the state
    expect(screen.getByText("0 selected")).toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: "Select Bravo" }));
    await user.keyboard("{Shift>}");
    await user.click(screen.getByRole("checkbox", { name: "Select Charlie" }));
    await user.keyboard("{/Shift}");
    expect(screen.getByText("2 selected")).toBeInTheDocument();
    // A folder checkbox ticks all its feeds (and is tri-state).
    const folder = screen.getByRole("checkbox", { name: "Select all feeds in News" }) as HTMLInputElement;
    expect(folder.indeterminate).toBe(true);
    await user.click(folder);
    expect(screen.getByText("3 selected")).toBeInTheDocument();
    await user.click(folder);
    expect(screen.getByText("0 selected")).toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: "Select Bravo" }));
    await user.click(screen.getByRole("checkbox", { name: "Select Charlie" }));
    await user.click(screen.getByRole("button", { name: "Move" }));
    const dlg = await screen.findByRole("dialog", { name: "Move 2 feeds" });
    await user.selectOptions(within(dlg).getByLabelText("Move to folder"), "Tech");
    await user.click(within(dlg).getByRole("button", { name: "Move" }));
    await waitFor(() => expect(reorderCalls(calls)).toEqual([{ feeds: [{ folder_id: "2", ids: ["4", "2", "3"] }] }]));
  });

  it("while selecting, a tap anywhere on a feed or folder row ticks it and opens nothing", async () => {
    routes({}, boot3);
    go("/feeds");
    await screen.findByText("Alpha");
    const user = userEvent.setup();
    await startSelect(user);
    // Nothing to open or edit from here: no links, no Add feed, no menu.
    expect(screen.queryByRole("link", { name: /Alpha|Bravo|News/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add feed" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Feed actions" })).toBeNull();
    await user.click(screen.getByText("Bravo")); // the title, not the checkbox
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    await user.click(screen.getByText("News"));
    expect(screen.getByText("3 selected")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Done" })).toBeInTheDocument();
  });

  it("bulk delete confirms the count and the starred total, offers deleting starred too, and says what a failed call may have done", async () => {
    const sent: unknown[] = [];
    routes(
      {
        "POST /api/feeds/delete": (_u, init) => (sent.push(JSON.parse(String(init?.body))), json({ error: "internal", message: "database is busy" }, 500)),
      },
      boot3,
    );
    go("/feeds");
    await screen.findByText("Alpha");
    const user = userEvent.setup();
    await startSelect(user);
    await user.click(screen.getByRole("checkbox", { name: "Select Alpha" }));
    await user.click(screen.getByRole("checkbox", { name: "Select Bravo" }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    const dlg = await screen.findByRole("dialog", { name: "Delete 2 feeds?" });
    expect(within(dlg).getByText(/hold 3 starred articles in total/)).toBeInTheDocument(); // 2 + 1
    await user.click(within(dlg).getByRole("checkbox", { name: /Delete starred articles too/ }));
    await user.click(within(dlg).getByRole("button", { name: "Delete 2 feeds" }));
    expect(await within(dlg).findByText(/Kipple's server had a problem/)).toBeInTheDocument();
    expect(within(dlg).getByText(/Some of the feeds may be gone already/)).toBeInTheDocument();
    expect(within(dlg).getByRole("button", { name: "Try again" })).toBeEnabled();
    expect(sent).toEqual([{ ids: ["1", "2"], delete_starred: true }]); // one call for the whole set
  });

  it("bulk delete never deletes a folder, even one it leaves with no feeds", async () => {
    const del: string[] = [];
    routes({ "POST /api/feeds/delete": (_u, init) => (del.push(...JSON.parse(String(init?.body)).ids.map((id: string) => "feed " + id)), json({ deleted: 4 })) }, boot3);
    go("/feeds");
    await screen.findByText("Alpha");
    const user = userEvent.setup();
    await startSelect(user);
    await user.click(screen.getByRole("button", { name: "Select all" }));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    const dlg = await screen.findByRole("dialog", { name: "Delete 4 feeds?" });
    expect(within(dlg).queryByText(/folder/i)).toBeNull();
    await user.click(within(dlg).getByRole("checkbox", { name: /Delete starred articles too/ }));
    await user.click(within(dlg).getByRole("button", { name: "Delete 4 feeds" }));
    await waitFor(() => expect(del).toContain("feed 4"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(del.some((d) => d.startsWith("folder"))).toBe(false);
  });

  it("Feed health is a row on the Feeds screen", async () => {
    routes({}, boot3);
    go("/feeds");
    await screen.findByText("Alpha");
    expect(screen.getByRole("link", { name: "Feed health" })).toHaveAttribute("href", "/health");
  });

  it("the Feed index and Feed health rows end in a chevron, as the other rows that open a screen do", async () => {
    routes({}, boot3);
    go("/feeds");
    await screen.findByText("Alpha");
    for (const name of ["Feed index", "Feed health"]) {
      const chevron = screen.getByRole("link", { name }).querySelector("svg.lucide-chevron-right");
      expect(chevron, name).not.toBeNull();
      expect(chevron).toHaveAttribute("aria-hidden", "true");
    }
  });

  it("the feed editor offers Automatic, Web page and Feed text, also while every feed is set to be fetched, and saves the choice", async () => {
    const boot = { ...boot3, settings: { "fetch.fulltext_all": true } };
    const feed = { ...boot.feeds[0], fulltext_mode: "adapt", url: "https://a.example/feed", url_original: null, custom_title: null, position: 0, enabled: true, disabled_reason: null, dedup_mode: "auto", rekey_pending: false, user_agent: null, has_http_auth: false, ignore_http_cache: false, disable_http2: false, allow_insecure_tls: false, allow_private_net: false, next_fetch_at: 0 };
    const { calls } = routes({ "GET /api/feeds/1": () => json(feed), "PATCH /api/feeds/1": () => json({ ...feed, fulltext_mode: "feed" }) }, boot);
    go("/feeds");
    await screen.findByText("Alpha");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.click(screen.getByRole("button", { name: "Edit Alpha" }));
    const dlg = await screen.findByRole("dialog", { name: "Edit feed" });
    const choice = await within(dlg).findByRole("group", { name: "Full text" });
    expect(within(choice).getAllByRole("radio").map((r) => r.closest("label")?.textContent)).toEqual(["Automatic", "Web page", "Feed text"]);
    expect(within(choice).getByRole("radio", { name: "Automatic" })).toBeChecked();
    expect(within(choice).getByRole("radio", { name: "Feed text" })).toBeEnabled();
    expect(within(dlg).getByText(/Automatic follows "Fetch the full article for every feed"/)).toBeInTheDocument();
    await user.click(within(choice).getByRole("radio", { name: "Feed text" }));
    await user.click(within(dlg).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls.filter((c) => c.method === "PATCH").map((c) => JSON.parse(String(c.init?.body)))).toEqual([{ fulltext_mode: "feed" }]));
  });
});

describe("Settings and the Aa menu", () => {
  const meta = (m: Partial<SettingMeta> & Pick<SettingMeta, "key" | "kind">): SettingMeta => ({ value: null, default: null, label: m.key, description: "", group: "library", surface: "settings", ...m });

  it("shows the full-article setting with its help about performance", async () => {
    const s = meta({
      key: "fetch.fulltext_all",
      kind: "bool",
      label: "Fetch the full article for every feed",
      description: "Download the page of each new article and show its full text. This uses a little more bandwidth and time on each refresh.",
      value: false,
      default: false,
    });
    routes({ "GET /api/settings": () => json({ settings: [s], values: { [s.key]: false } }) });
    go("/settings/sync");
    const sw = await screen.findByRole("switch", { name: /Fetch the full article for every feed/ });
    expect(sw).not.toBeChecked();
    // The first sentence is the help; the cost is behind More.
    await userEvent.setup().click(screen.getByRole("button", { name: /More about Fetch the full article/ }));
    expect(screen.getByText(/more bandwidth and time on each refresh/)).toBeInTheDocument();
  });

  it("has the new device settings, narrower on a wide screen, and one Reading font control (the same setting as the Aa menu)", async () => {
    routes();
    media(WIDE);
    go("/settings");
    const user = userEvent.setup();
    // Wide: the rail and the first group, Appearance, side by side.
    await screen.findByRole("heading", { name: "Settings" });
    expect(await screen.findByRole("heading", { level: 2, name: "Appearance" })).toBeInTheDocument();
    expect(within(screen.getByRole("navigation", { name: "Settings sections" })).getByRole("link", { name: "Appearance" })).toHaveAttribute("aria-current", "page");
    // The Reading font is back in Settings (it had been dropped for the Aa menu only): one control, no Interface font.
    expect(screen.getAllByRole("combobox", { name: /font/i })).toHaveLength(1);
    expect(screen.getByRole("combobox", { name: "Reading font" })).toBeInTheDocument();
    expect(document.querySelector(".ui-font")).not.toBeNull(); // Settings keeps the system UI font
    expect(document.querySelector(".max-w-\\[720px\\]")).not.toBeNull();
    await user.click(screen.getByRole("radio", { name: "Wide" }));
    expect(devicePrefsStore.get().articleWidth).toBe("wide");
    await user.click(screen.getByRole("radio", { name: "Same tab" }));
    expect(devicePrefsStore.get().linkTarget).toBe("same");
    await user.click(screen.getByRole("radio", { name: "Dot only" }));
    expect(devicePrefsStore.get().unreadBadge).toBe("dot");
    // Text spacing is not a second spacing picker: its own name and one-line explanation.
    expect(screen.getByRole("group", { name: "Text spacing" })).toBeInTheDocument();
    expect(screen.getByText("Adds extra space between letters, words and lines")).toBeInTheDocument();
    expect(screen.queryByText("Reading spacing")).toBeNull();
  });

  it("a font chosen in the Aa menu applies to articles at once, and to the whole app with Also use it in lists and the sidebar", async () => {
    routes();
    media(WIDE);
    go("/l/unread");
    await screen.findByText("Article number 1");
    const user = userEvent.setup();
    await user.click(screen.getAllByRole("button", { name: "Reading appearance" })[0] as HTMLElement);
    const dlg = await screen.findByRole("dialog", { name: "Reading appearance" });
    await user.selectOptions(within(dlg).getByLabelText(/Reading font|Font/), "inter");
    expect(prefsStore.get().font).toBe("inter"); // one store write: nothing to refresh
    applyPrefs(prefsStore.get()); // what initPrefs' subscription does on every change
    const root = document.documentElement;
    expect(root.style.getPropertyValue("--kp-reading-font")).toContain("Inter");
    expect(root.style.getPropertyValue("--kp-app-font")).toBe("");
    await user.click(within(dlg).getByRole("switch", { name: /Also use it in lists and the sidebar/ }));
    applyPrefs(prefsStore.get());
    expect(root.style.getPropertyValue("--kp-app-font")).toContain("Inter");
    // Text spacing lives in Settings, so the Aa menu has one spacing control only.
    expect(within(dlg).getByRole("group", { name: "Spacing" })).toBeInTheDocument();
    expect(within(dlg).queryByRole("group", { name: "Text spacing" })).toBeNull();
  });

  it("the article column follows the Article width setting", async () => {
    routes();
    media(WIDE);
    updateDevicePrefs({ articleWidth: "wide" });
    go("/i/1001?from=unread");
    const article = (await screen.findByTestId("article-body")).closest("article") as HTMLElement;
    expect(article.style.getPropertyValue("--kp-col")).toBe("62rem");
    act(() => updateDevicePrefs({ articleWidth: "full" }));
    expect(article.style.getPropertyValue("--kp-col")).toBe("100%");
    act(() => updateDevicePrefs({ articleWidth: "narrow" }));
    expect(article.style.getPropertyValue("--kp-col")).toBe("34rem");
  });
});

describe("share", () => {
  it("the article toolbar's Share button opens the share sheet, or copies the link with a toast", async () => {
    routes();
    media(WIDE);
    const share = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, share });
    go("/i/1001?from=unread");
    await screen.findByTestId("article-body");
    const user = userEvent.setup();
    await user.click(within(screen.getByRole("toolbar", { name: "Article actions" })).getByRole("button", { name: "Share" }));
    expect(share).toHaveBeenCalledWith({ title: "Article number 1", url: "https://example.com/a/1" });
  });

  it("copies the link where there is no share sheet", async () => {
    routes();
    media(WIDE);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { userAgent: "test", clipboard: { writeText } });
    go("/i/1001?from=unread");
    await screen.findByTestId("article-body");
    fireEvent.click(within(screen.getByRole("toolbar", { name: "Article actions" })).getByRole("button", { name: "Share" })); // (user-event would install its own clipboard stub)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("https://example.com/a/1"));
    expect(await screen.findByText("Link copied")).toBeInTheDocument();
  });
});

describe("layout names", () => {
  it("labels the layouts Editorial and Headlines, ids unchanged", async () => {
    routes();
    media(WIDE);
    go("/l/unread");
    await screen.findByText("Article number 1");
    expect(screen.getByRole("button", { name: "Show and sort, Editorial layout" })).toBeInTheDocument();
    act(() => updateDevicePrefs({ layout: "headlines" }));
    expect(await screen.findByRole("button", { name: "Show and sort, Headlines layout" })).toBeInTheDocument();
    expect(devicePrefsStore.get().layout).toBe("headlines");
  });
});
