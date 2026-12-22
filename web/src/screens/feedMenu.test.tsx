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
import { FeedRowMenu, type FeedMenuActions } from "./feeds/feedMenu";

// The feed menu: one list of actions, two taps from wherever a feed is shown (issue #969).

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
  updateDevicePrefs({ peekSeen: true, layout: "inbox", linkTarget: "new" });
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
});

const items = () => screen.getAllByRole("menuitem").map((m) => m.textContent?.trim());
const menuButton = async (name: string) => screen.findByRole("button", { name: `More actions for ${name}` });
const sent = (http: ReturnType<typeof go>, path: string) => http.calls.filter((c) => c.url.pathname === path).map((c) => JSON.parse(String(c.init?.body ?? "null")) as unknown);
const FEED_MENU = ["Edit feed", "Refresh now", "Mark all 3 as read", "Open website", "Move to folder", "Delete feed"];

describe("Mark all as read from the feed menu", () => {
  it("sends the as_of read when the question opened, so a later article stays unread (#988)", async () => {
    let asOf = "500";
    const http = go("/feeds", library(), undefined, { "GET /api/items": () => json(pageOf([], null, asOf)) });
    const user = userEvent.setup();
    await user.click(await menuButton("Alpha"));
    await user.click(await screen.findByRole("menuitem", { name: "Mark all 3 as read" }));
    const confirm = await screen.findByRole("dialog", { name: "Mark all as read" });
    // An article arrives while the question is open: the server's as_of moves on.
    asOf = "900";
    await user.click(within(confirm).getByRole("button", { name: "Mark all as read" }));
    await waitFor(() => expect(sent(http, "/api/items/mark-read")).toHaveLength(1));
    expect(sent(http, "/api/items/mark-read")[0]).toMatchObject({ scope: { feed_id: "1", view: "unread" }, max_id: "500" });
  });

  it("does not open the question when the as_of cannot be read", async () => {
    const http = go("/feeds", library(), undefined, { "GET /api/items": () => json({ error: "boom" }, 500) });
    const user = userEvent.setup();
    await user.click(await menuButton("Alpha"));
    await user.click(await screen.findByRole("menuitem", { name: "Mark all 3 as read" }));
    expect(await within(screen.getByTestId("toast-region")).findByText(/mark that feed read/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Mark all as read" })).toBeNull();
    expect(sent(http, "/api/items/mark-read")).toHaveLength(0);
  });
});

describe("the feed menu on the Feeds screen", () => {
  it("is on every feed row, in one order, with Delete feed last, after a separator, in the danger style", async () => {
    go("/feeds");
    for (const name of ["Alpha", "Bravo", "Delta", "Echo"]) await menuButton(name);
    await userEvent.setup().click(await menuButton("Alpha"));
    const menu = await screen.findByRole("menu");
    expect(items()).toEqual(FEED_MENU);
    // A bottom sheet covers the row, so the menu names its feed.
    expect(menu.firstElementChild).toHaveTextContent("Alpha");
    const remove = screen.getByRole("menuitem", { name: "Delete feed" });
    expect(remove).toHaveClass("text-danger");
    expect(remove.previousElementSibling).toHaveAttribute("role", "separator");
  });

  it("opens the site in Open website, and leaves it out for a feed with no usable address", async () => {
    go("/feeds");
    const user = userEvent.setup();
    await user.click(await menuButton("Alpha"));
    const site = await screen.findByRole("menuitem", { name: "Open website" });
    expect(site).toHaveAttribute("href", "https://example.com/");
    expect(site).toHaveAttribute("target", "_blank");
    expect(site).toHaveAttribute("rel", "noopener noreferrer");
    await user.keyboard("{Escape}");
    for (const name of ["Bravo", "Echo"]) {
      await user.click(await menuButton(name));
      await screen.findByRole("menu");
      // Nothing unread there either, so no Mark all.
      expect(items()).toEqual(["Edit feed", "Refresh now", "Move to folder", "Delete feed"]);
      await user.keyboard("{Escape}");
    }
  });

  it("leaves Open website out offline, where it could not open, as an article's links are", async () => {
    go("/feeds");
    const user = userEvent.setup();
    await menuButton("Alpha");
    act(() => setBrowserOnline(false));
    try {
      await user.click(await menuButton("Alpha"));
      await screen.findByRole("menu");
      expect(items()).toEqual(FEED_MENU.filter((i) => i !== "Open website"));
    } finally {
      act(() => setBrowserOnline(true));
    }
  });

  it("deletes a feed in two taps and a confirmation naming it and its articles, and moves focus to its neighbour", async () => {
    const http = go("/feeds");
    const user = userEvent.setup();
    await user.click(await menuButton("Bravo"));
    await user.click(await screen.findByRole("menuitem", { name: "Delete feed" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Bravo?" });
    // The title names the one feed: no list repeats it.
    expect(within(dialog).queryByRole("list", { name: "Feeds to delete" })).toBeNull();
    expect(sent(http, "/api/feeds/delete")).toHaveLength(0);
    await user.click(await within(dialog).findByRole("button", { name: "Delete feed and 312 articles" }));
    await waitFor(() => expect(sent(http, "/api/feeds/delete")).toEqual([{ ids: ["4"], delete_starred: false }]));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "More actions for Alpha" })));
    expect(window.location.pathname).toBe("/feeds");
  });

  it("after deleting the last feed a narrowed folder shows, puts the focus on the nearest folder still shown", async () => {
    // Under Unread only, Gadgets (in Tech) shows Delta alone: Golf is read. Tech keeps Foxtrot.
    const boot = library({
      folders: [...library().folders, { id: "5", name: "Gadgets", position: 3, is_default: false, unread: 4, parent_id: "2" }],
      feeds: [...library().feeds.filter((f) => f.id !== "2"), feed("6", "2", "Foxtrot", 2), feed("2", "5", "Delta", 4), feed("7", "5", "Golf", 0)],
    });
    const http = go("/feeds", boot);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Feed actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Show only unread feeds" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "More actions for Golf" })).toBeNull());
    await user.click(await menuButton("Delta"));
    await user.click(await screen.findByRole("menuitem", { name: "Delete feed" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(await within(dialog).findByRole("button", { name: "Delete feed and 312 articles" }));
    await waitFor(() => expect(sent(http, "/api/feeds/delete")).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Folder actions for Gadgets" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Folder actions for Tech" })));
  });

  it("edits, refreshes, marks read and moves from the menu", async () => {
    const http = go("/feeds", library(), echoIn("1"));
    const user = userEvent.setup();
    const pick = async (name: string, item: string) => {
      await user.click(await menuButton(name));
      await user.click(await screen.findByRole("menuitem", { name: item }));
    };
    await pick("Alpha", "Refresh now");
    expect(await within(screen.getByTestId("toast-region")).findByText("Alpha: 2 new articles")).toBeInTheDocument();

    await pick("Alpha", "Mark all 3 as read");
    expect(sent(http, "/api/items/mark-read")).toHaveLength(0); // it asks first
    // The count was the feed's when the menu was drawn; the confirmation marks what is unread when it is confirmed, so it names no number.
    const confirm = await screen.findByRole("dialog", { name: "Mark all as read" });
    await user.click(within(confirm).getByRole("button", { name: "Mark all as read" }));
    await waitFor(() => expect(sent(http, "/api/items/mark-read")).toHaveLength(1));
    expect(sent(http, "/api/items/mark-read")[0]).toMatchObject({ scope: { feed_id: "1", view: "unread" } });
    expect(await screen.findByRole("button", { name: "Undo" })).toBeInTheDocument();

    const before = await menuButton("Echo");
    await pick("Echo", "Move to folder");
    const move = await screen.findByRole("dialog", { name: "Move Echo" });
    await user.selectOptions(within(move).getByRole("combobox", { name: "Move to folder" }), "1");
    await user.click(within(move).getByRole("button", { name: "Move" }));
    await waitFor(() => expect(sent(http, "/api/reorder")).toEqual([{ feeds: [{ folder_id: "1", ids: ["1", "4", "3"] }] }]));
    expect(await within(screen.getByTestId("toast-region")).findByText("Moved Echo to News")).toBeInTheDocument();
    // The row is drawn anew in the other folder, and the focus follows it there: the dialog's own return cannot.
    await waitFor(() => expect(before.isConnected).toBe(false));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "More actions for Echo" })));

    await pick("Alpha", "Edit feed");
    expect(await screen.findByRole("dialog", { name: "Edit feed" })).toBeInTheDocument();
  });

  it("shows at once that Refresh now started, and shows a server that is still fetching", async () => {
    let answer!: (r: Response) => void;
    go("/feeds", library(), undefined, { "POST /api/feeds/1/refresh": () => new Promise<Response>((r) => (answer = r)) });
    const user = userEvent.setup();
    await user.click(await menuButton("Alpha"));
    await user.click(await screen.findByRole("menuitem", { name: "Refresh now" }));
    const toasts = within(screen.getByTestId("toast-region"));
    expect(await toasts.findByText("Refreshing Alpha…")).toBeInTheDocument();
    await waitFor(() => expect(answer).toBeTypeOf("function"));
    answer(json({ new_items: 0, pending: true, error: null }));
    expect(await toasts.findByText("Still fetching Alpha. Check Feed health in a moment.")).toBeInTheDocument();
    expect(toasts.queryByText("Refreshing Alpha…")).toBeNull();
  });

  it("after a delete retry that finds the feed already gone, does not send the focus to another row", async () => {
    let tries = 0;
    const boot = library({ feeds: [...library().feeds, feed("5", "1", "Charlie", 0)] });
    go("/feeds", boot, undefined, {
      // The first answer is lost, though the server deleted Charlie; the retry finds it gone.
      "GET /api/bootstrap": () => json(tries ? library() : boot),
      "POST /api/feeds/delete": () => (++tries === 1 ? json({ error: "unavailable" }, 503) : json({ deleted: 0 })),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const user = userEvent.setup();
    await user.click(await menuButton("Charlie"));
    await user.click(await screen.findByRole("menuitem", { name: "Delete feed" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Charlie?" });
    await user.click(await within(dialog).findByRole("button", { name: "Delete feed and 312 articles" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "More actions for Charlie" })).toBeNull());
    await user.click(await within(dialog).findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(document.activeElement).not.toBe(screen.getByRole("button", { name: "More actions for Alpha" }));
  });

  it("after a move, puts the focus on the feed's new row however long the list takes to come back", async () => {
    let moved = false;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const http = go("/feeds", library(), undefined, {
      // The list after the move comes back slowly, well past how long the focus waits for a row.
      "GET /api/bootstrap": () => (moved ? new Promise((r) => setTimeout(() => r(json(echoIn("1"))), 1600)) : json(library())),
      "POST /api/reorder": () => {
        moved = true;
        return json({ changed_feeds: ["3"], changed_folders: [] });
      },
    });
    const user = userEvent.setup();
    const before = await menuButton("Echo");
    await user.click(before);
    await user.click(await screen.findByRole("menuitem", { name: "Move to folder" }));
    const move = await screen.findByRole("dialog", { name: "Move Echo" });
    await user.selectOptions(within(move).getByRole("combobox", { name: "Move to folder" }), "1");
    await user.click(within(move).getByRole("button", { name: "Move" }));
    // The list has been asked for again; its slow answer is then let through.
    await waitFor(() => expect(http.calls.filter((c) => c.url.pathname === "/api/bootstrap")).toHaveLength(2));
    await act(() => vi.advanceTimersByTimeAsync(1600));
    await waitFor(() => expect(before.isConnected).toBe(false), { timeout: 3000 });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "More actions for Echo" })));
  });

  it("after a move into a closed folder, puts the focus on that folder's actions button", async () => {
    updateDevicePrefs({ collapsedFolders: ["2"] });
    go("/feeds", library(), echoIn("2"));
    const user = userEvent.setup();
    await user.click(await menuButton("Echo"));
    await user.click(await screen.findByRole("menuitem", { name: "Move to folder" }));
    const move = await screen.findByRole("dialog", { name: "Move Echo" });
    await user.selectOptions(within(move).getByRole("combobox", { name: "Move to folder" }), "2");
    await user.click(within(move).getByRole("button", { name: "Move" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "More actions for Echo" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Folder actions for Tech" })));
  });

  it("opens the same menu on a long press, and with a mouse on the context menu, without opening the feed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    go("/feeds");
    await menuButton("Alpha");
    const link = screen.getByRole("link", { name: /^Alpha/ });
    // No callout from the browser over the app's own menu.
    expect(link.className).toContain("[-webkit-touch-callout:none]");
    const touch = { pointerType: "touch", pointerId: 1, clientX: 50, clientY: 50, isPrimary: true };
    fireEvent.pointerDown(link, touch);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(520);
    });
    await screen.findByRole("menu");
    expect(items()).toEqual(FEED_MENU);
    fireEvent.pointerUp(link, touch);
    fireEvent.click(link);
    expect(window.location.pathname).toBe("/feeds");
    vi.useRealTimers();
    act(() => closeRowMenu());
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    fireEvent.pointerDown(link, { pointerType: "mouse", pointerId: 2, button: 2 });
    fireEvent.contextMenu(link);
    await screen.findByRole("menu");
    expect(items()).toEqual(FEED_MENU);
  });

  it("opened with the context-menu key on a focused row, gives focus back to the row's menu button on Escape", async () => {
    go("/feeds");
    await menuButton("Alpha");
    const stop = trackLastInput();
    const link = screen.getByRole("link", { name: /^Alpha/ });
    link.focus();
    fireEvent.keyDown(link, { key: "ContextMenu" });
    fireEvent.contextMenu(link);
    await screen.findByRole("menu");
    stop();
    await userEvent.setup().keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "More actions for Alpha" })));
  });

  it("opened by a long press while another row has focus, leaves focus off the row's menu button on close", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    go("/feeds");
    await menuButton("Alpha");
    screen.getByRole("link", { name: /^Bravo/ }).focus();
    const link = screen.getByRole("link", { name: /^Alpha/ });
    const touch = { pointerType: "touch", pointerId: 1, clientX: 50, clientY: 50, isPrimary: true };
    fireEvent.pointerDown(link, touch);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(520);
    });
    await screen.findByRole("menu");
    fireEvent.pointerUp(link, touch);
    await userEvent.setup().keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await act(() => vi.advanceTimersByTimeAsync(20));
    expect(document.activeElement).not.toBe(screen.getByRole("button", { name: "More actions for Alpha" }));
  });

  it("is on a favorite feed's row and on the feeds under a favorite folder, each opening its own", async () => {
    go("/feeds", library({ settings: { "library.favorites": [{ t: "folder", id: "2" }, { t: "feed", id: "1" }] } }));
    const favorites = await screen.findByRole("region", { name: "Favorites" });
    const user = userEvent.setup();
    for (const name of ["Delta", "Alpha"]) {
      await user.click(within(favorites).getByRole("button", { name: `More actions for ${name}` }));
      await screen.findByRole("menu");
      expect(screen.getAllByRole("menu")).toHaveLength(1);
      expect(items()?.at(-1)).toBe("Delete feed");
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    }
    // The tree's row for the same feed is its own menu.
    expect(screen.getAllByRole("button", { name: "More actions for Alpha" })).toHaveLength(2);
  });

  it("after a move out of a favorite folder from the row under it, puts the focus on the feed's row in the tree", async () => {
    const favs = { settings: { "library.favorites": [{ t: "folder", id: "2" }] } };
    const deltaIn = (folder: string) => library({ ...favs, feeds: library().feeds.map((f) => (f.id === "2" ? { ...f, folder_id: folder } : f)) });
    go("/feeds", library(favs), deltaIn("1"));
    const favorites = await screen.findByRole("region", { name: "Favorites" });
    const user = userEvent.setup();
    const before = within(favorites).getByRole("button", { name: "More actions for Delta" });
    await user.click(before);
    await user.click(await screen.findByRole("menuitem", { name: "Move to folder" }));
    const move = await screen.findByRole("dialog", { name: "Move Delta" });
    await user.selectOptions(within(move).getByRole("combobox", { name: "Move to folder" }), "1");
    await user.click(within(move).getByRole("button", { name: "Move" }));
    await waitFor(() => expect(before.isConnected).toBe(false));
    await waitFor(() => expect(document.activeElement).toBe(document.getElementById("feed-row-menu-2")));
  });

  it("after a delete from a favorite's row, puts the focus on the screen's actions button", async () => {
    const http = go("/feeds", library({ settings: { "library.favorites": [{ t: "feed", id: "4" }] } }));
    const favorites = await screen.findByRole("region", { name: "Favorites" });
    const user = userEvent.setup();
    await user.click(within(favorites).getByRole("button", { name: "More actions for Bravo" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete feed" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Bravo?" });
    await user.click(await within(dialog).findByRole("button", { name: "Delete feed and 312 articles" }));
    await waitFor(() => expect(sent(http, "/api/feeds/delete")).toEqual([{ ids: ["4"], delete_starred: false }]));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Feed actions" })));
  });

  it("leaves Edit and Select as they are", async () => {
    go("/feeds");
    const user = userEvent.setup();
    await menuButton("Alpha");
    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.queryByRole("button", { name: /^More actions for / })).toBeNull();
    expect(screen.getByRole("button", { name: "Edit Alpha" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Done editing" }));
    await user.click(screen.getByRole("button", { name: "Feed actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Select feeds" }));
    expect(screen.queryByRole("button", { name: /^More actions for / })).toBeNull();
  });
});

describe("the feed menu on a feed's own list", () => {
  const openActions = async () => {
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "List actions" }));
    await screen.findByRole("menu");
    return user;
  };

  it("is the This feed group of the list's actions, with the list's own Mark all not repeated", async () => {
    go("/l/unread?feed=1");
    await screen.findByRole("heading", { level: 1, name: "Alpha" });
    await openActions();
    expect(screen.getByText("This feed")).toBeInTheDocument();
    expect(items()?.slice(-5)).toEqual(["Edit feed", "Refresh now", "Open website", "Move to folder", "Delete feed"]);
    expect(screen.getAllByRole("menuitem", { name: /^Mark/ })).toHaveLength(1);
  });

  it.each(["/l/starred?feed=1", "/l/muted?feed=1", "/l/unread?feed=1&len=short"])("offers the feed-wide Mark all where the list's own does not cover the feed (%s)", async (path) => {
    go(path);
    await openActions();
    expect(items()?.slice(-6)).toEqual(FEED_MENU);
  });

  it("moves and edits the feed from there, and stays on its list", async () => {
    const http = go("/l/unread?feed=1");
    await screen.findByRole("heading", { level: 1, name: "Alpha" });
    let user = await openActions();
    await user.click(screen.getByRole("menuitem", { name: "Move to folder" }));
    const move = await screen.findByRole("dialog", { name: "Move Alpha" });
    await user.selectOptions(within(move).getByRole("combobox", { name: "Move to folder" }), "2");
    await user.click(within(move).getByRole("button", { name: "Move" }));
    await waitFor(() => expect(sent(http, "/api/reorder")).toEqual([{ feeds: [{ folder_id: "2", ids: ["2", "1"] }] }]));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(window.location.pathname + window.location.search).toBe("/l/unread?feed=1");
    user = await openActions();
    await user.click(screen.getByRole("menuitem", { name: "Edit feed" }));
    expect(await screen.findByRole("dialog", { name: "Edit feed" })).toBeInTheDocument();
  });

  it("is not on the list of a folder or of the whole library", async () => {
    go("/l/unread?folder=2");
    await screen.findByRole("heading", { level: 1, name: "Tech" });
    await openActions();
    expect(screen.queryByText("This feed")).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Delete feed" })).toBeNull();
  });

  it("deletes the feed in two taps and a confirmation, then goes to Unread", async () => {
    const http = go("/l/all?feed=1");
    const user = await openActions();
    await user.click(screen.getByRole("menuitem", { name: "Delete feed" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete Alpha?" });
    expect(within(dialog).queryByRole("list", { name: "Feeds to delete" })).toBeNull();
    await user.click(await within(dialog).findByRole("button", { name: "Delete feed and 312 articles" }));
    await waitFor(() => expect(sent(http, "/api/feeds/delete")).toEqual([{ ids: ["1"], delete_starred: false }]));
    await waitFor(() => expect(window.location.pathname + window.location.search).toBe("/l/unread"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});

describe("FeedRowMenu props other screens build on (frozen contract)", () => {
  const actions = (): FeedMenuActions => ({ edit: vi.fn(), refresh: vi.fn(), markRead: vi.fn(), move: vi.fn(), remove: vi.fn() });
  const rows = (props: Partial<Parameters<typeof FeedRowMenu>[0]> = {}) => {
    const a = actions();
    render(<FeedRowMenu feed={library().feeds[0] as Bootstrap["feeds"][number]} actions={a} from="side" {...props} />);
    return a;
  };

  it("names its trigger 'More actions for <feed>' by default and by triggerLabel when given", () => {
    rows();
    expect(screen.getByRole("button", { name: "More actions for Alpha" })).toBeInTheDocument();
    cleanup();
    rows({ triggerLabel: "Feed menu" });
    expect(screen.getByRole("button", { name: "Feed menu" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "More actions for Alpha" })).toBeNull();
  });

  it('anchor="hidden" takes the trigger out of the tab order and the accessibility tree; the default leaves it in', () => {
    rows({ anchor: "hidden" });
    const hidden = document.getElementById("feed-row-menu-side") as HTMLElement;
    expect(hidden).toHaveAttribute("tabindex", "-1");
    expect(hidden).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByRole("button", { name: "More actions for Alpha" })).toBeNull();
    cleanup();
    rows();
    const shown = document.getElementById("feed-row-menu-side") as HTMLElement;
    expect(shown).not.toHaveAttribute("tabindex");
    expect(shown).not.toHaveAttribute("aria-hidden");
  });

  it.each(["disabled", "dead"])("leaves Refresh now out of the menu of a feed that is switched off (%s), and keeps it otherwise", async (status) => {
    rows({ feed: { ...(library().feeds[0] as Bootstrap["feeds"][number]), status } });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "More actions for Alpha" }));
    await screen.findByRole("menu");
    expect(items()).not.toContain("Refresh now");
    expect(items()).toContain("Edit feed");
    await user.keyboard("{Escape}");
    cleanup();
    closeRowMenu();
    rows();
    await user.click(screen.getByRole("button", { name: "More actions for Alpha" }));
    await screen.findByRole("menu");
    expect(items()).toContain("Refresh now");
  });

  it("draws extra after Move to folder between separators, with Delete feed still last", async () => {
    const a = rows({ extra: <button role="menuitem" onClick={() => undefined}>Screen item</button> });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "More actions for Alpha" }));
    await screen.findByRole("menu");
    const list = items();
    expect(list.slice(-3)).toEqual(["Move to folder", "Screen item", "Delete feed"]);
    const extra = screen.getByRole("menuitem", { name: "Screen item" });
    expect(extra.previousElementSibling).toHaveAttribute("role", "separator");
    expect(extra.nextElementSibling).toHaveAttribute("role", "separator");
    await user.click(screen.getByRole("menuitem", { name: "Delete feed" }));
    expect(a.remove).toHaveBeenCalledWith(expect.objectContaining({ id: "1" }), "side");
  });
});
