import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WIDE_QUERY } from "@/lib/useMedia";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager } from "@tanstack/react-query";
import App, { makeQueryClient } from "@/App";
import { authStore } from "@/api/client";
import { keys } from "@/api/queryKeys";
import { initialLive, liveStore } from "@/api/events";
import { resetDevicePrefs, updateDevicePrefs } from "@/lib/devicePrefs";
import { resetUndo } from "@/lib/undo";
import { clearToasts } from "@/shell/toasts";
import { setBrowserOnline } from "@/lib/offlineState";
import { clearListMemory } from "./ListPane";
import { bootstrap, card, detail, json, mockFetch, pageOf } from "@/test/mockApi";

class NoES {
  addEventListener() {}
  close() {}
}

const BASE = 1_790_000_000;
const items = () => [1, 2, 3, 4, 5].map((n) => card(n, { published_at: BASE - n * 3600, sort_at: BASE - n * 3600 }));

function routes(extra: Parameters<typeof mockFetch>[0] = {}) {
  const open = (n: number) => () => json({ session_key: "k", item: detail(n, { read: true }) });
  return mockFetch({
    "GET /api/bootstrap": () => json(bootstrap),
    "GET /api/items": () => json(pageOf(items(), null, "2000")),
    "GET /api/status": () => json({ runs: [], inflight: 0, unread_total: 3 }),
    "POST /api/refresh": () => json({ run_id: "r1", total: 1 }, 202),
    "POST /api/items/mark-read": () => json({ changed: ["1001"], restored: [] }),
    ...Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`GET /api/items/${1000 + n}`, () => json(detail(n))])),
    ...Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`POST /api/items/${1000 + n}/open`, open(n)])),
    ...extra,
  });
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
const rowOf = (n: number) => document.querySelector(`[data-item-id="${1000 + n}"]`);
const rowLink = (n: number) => rowOf(n)?.querySelector("a") as HTMLElement;

beforeEach(() => {
  vi.stubGlobal("EventSource", NoES);
  clearToasts();
  clearListMemory();
  authStore.set("unknown");
  liveStore.set(initialLive);
  resetDevicePrefs();
  resetUndo();
  updateDevicePrefs({ peekSeen: true, layout: "inbox" });
  media(WIDE_QUERY);
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("reader pane: per-article state", () => {
  it("a full-text request still running for one article does not switch off the button on the next", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    routes({
      "POST /api/items/1001/fulltext": async () => {
        await held;
        return json({ status: "skipped", mode: 1, effective: 0 });
      },
    });
    go("/i/1001?from=unread");
    await screen.findByTestId("article-body");
    const user = userEvent.setup();
    const ft = () => screen.getByRole("button", { name: "Full text" });
    await user.click(ft());
    await waitFor(() => expect(ft()).toHaveAttribute("aria-disabled", "true"));
    expect(ft()).toHaveFocus(); // switched off while busy, but never native disabled: focus stays (#492)
    await user.click(screen.getByRole("button", { name: "Next article" }));
    await waitFor(() => expect(window.location.pathname).toBe("/i/1002"));
    await screen.findByRole("heading", { level: 1, name: "Article number 2" });
    expect(ft()).not.toHaveAttribute("aria-disabled");
    release();
  });

  it("the star button keeps its name, and its pressed state says the rest", async () => {
    routes({ "PUT /api/items/1001/star": () => json({ starred: true, restored: false }) });
    go("/i/1001?from=unread");
    await screen.findByTestId("article-body");
    const star = within(screen.getByRole("toolbar", { name: "Article actions" })).getByRole("button", { name: "Star" });
    expect(star).toHaveAttribute("aria-pressed", "false");
    await userEvent.setup().click(star);
    await waitFor(() => expect(star).toHaveAttribute("aria-pressed", "true"));
    expect(star).toHaveAccessibleName("Star");
  });
});

describe("Next on the last loaded article", () => {
  const list = (fail: () => boolean) => ({
    "GET /api/items": (u: URL) => {
      if (!u.searchParams.get("cursor")) return json(pageOf(items(), "c1", "2000"));
      return fail() ? json({ error: "down" }, 500) : json(pageOf([card(6, { published_at: BASE - 6 * 3600, sort_at: BASE - 6 * 3600 })]));
    },
    "GET /api/items/1006": () => json(detail(6)),
    "POST /api/items/1006/open": () => json({ session_key: "k", item: detail(6, { read: true }) }),
  });

  it("says the next page could not be loaded, not that the list ended, and goes on once it loads", async () => {
    media(); // a phone: the article stands alone, so only its own Next asks for more
    let down = true;
    routes(list(() => down));
    go("/i/1005?from=unread");
    await screen.findByTestId("article-body");
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Next article" }));
    expect((await screen.findAllByText(/Couldn.t load more articles/)).length).toBeGreaterThan(0);
    expect(screen.queryByText("End of list")).toBeNull();
    expect(window.location.pathname).toBe("/i/1005");
    // The list has more; Next asks again and goes on.
    down = false;
    await user.click(screen.getByRole("button", { name: "Next article" }));
    await waitFor(() => expect(window.location.pathname).toBe("/i/1006"));
  });
});

describe("on a phone, an article that cannot be shown", () => {
  it.each([
    ["is gone", () => json({ error: { code: "not_found", message: "gone" } }, 404), "Article not found"],
    ["fails to load", () => json({ error: { code: "internal", message: "down" } }, 500), "Couldn't open this article"],
  ])("%s: Next and Previous stay, so the reader can go on", async (_what, answer, heading) => {
    media();
    routes({ "GET /api/items/1002": answer });
    go("/i/1001?from=unread");
    await screen.findByTestId("article-body");
    const user = userEvent.setup();
    const next = () => screen.getByRole("button", { name: "Next article" });
    await user.click(next());
    expect(next()).toBeInTheDocument(); // while it loads too: the bar does not flash away between two articles
    await screen.findByRole("heading", { level: 1, name: heading });
    await user.click(next());
    await screen.findByRole("heading", { level: 1, name: "Article number 3" });
    await user.click(screen.getByRole("button", { name: "Previous article" }));
    await screen.findByRole("heading", { level: 1, name: heading });
    await user.click(screen.getByRole("button", { name: "Previous article" }));
    await screen.findByRole("heading", { level: 1, name: "Article number 1" });
  });

  it("opened by its address alone has no list to go on in, and no bar of buttons that do nothing", async () => {
    media();
    routes({ "GET /api/items/1002": () => json({ error: { code: "not_found", message: "gone" } }, 404) });
    go("/i/1002");
    await screen.findByRole("heading", { level: 1, name: "Article not found" });
    expect(screen.queryByRole("toolbar", { name: "Article actions" })).toBeNull();
  });
});

describe("the end of an article (#650)", () => {
  it("names the next article and the position, and Next goes there", async () => {
    media();
    routes();
    go("/i/1002?from=unread");
    const end = await screen.findByTestId("article-end");
    expect(end).toHaveTextContent("Article 2 of 5");
    const user = userEvent.setup();
    await user.click(within(end).getByRole("button", { name: "Next: Article number 3" }));
    await waitFor(() => expect(window.location.pathname).toBe("/i/1003"));
  });

  it("on the last article with nothing more, Next is off, the footer names the list it ended, and no toast shows", async () => {
    media();
    routes();
    go("/i/1005?from=unread");
    const end = await screen.findByTestId("article-end");
    expect(end).toHaveTextContent("Article 5 of 5");
    expect(end).toHaveTextContent("End of unread");
    expect(within(end).queryByRole("button")).toBeNull();
    const next = screen.getByRole("button", { name: "Next article" });
    expect(next).toHaveAttribute("aria-disabled", "true");
    await userEvent.setup().click(next);
    expect(window.location.pathname).toBe("/i/1005");
    expect(screen.queryByText("End of list")).toBeNull();
  });

  it("beside the list, the footer's Next leaves focus on the toolbar's Next while the next article loads", async () => {
    routes(); // wide: the pane
    go("/i/1002?from=unread");
    const end = await screen.findByTestId("article-end");
    await userEvent.setup().click(within(end).getByRole("button", { name: "Next: Article number 3" }));
    await waitFor(() => expect(window.location.pathname).toBe("/i/1003"));
    expect(screen.getByRole("button", { name: "Next article" })).toHaveFocus();
  });

  it("names an untitled next article Untitled, not more articles", async () => {
    media();
    routes({ "GET /api/items": () => json(pageOf([card(1, { published_at: BASE - 3600, sort_at: BASE - 3600 }), card(2, { title: "", published_at: BASE - 7200, sort_at: BASE - 7200 })], null, "2000")) });
    go("/i/1001?from=unread");
    const end = await screen.findByTestId("article-end");
    expect(within(end).getByRole("button", { name: "Next: Untitled" })).toBeInTheDocument();
    // The title is set apart, so one in a right-to-left script does not turn the words around it.
    expect(within(end).getByText("Untitled").tagName).toBe("BDI");
  });

  it("with more on the server, the last loaded article counts so far and its footer loads the next", async () => {
    media();
    routes({
      "GET /api/items": (u: URL) =>
        u.searchParams.get("cursor") ? json(pageOf([card(6, { published_at: BASE - 6 * 3600, sort_at: BASE - 6 * 3600 })])) : json(pageOf(items(), "c1", "2000")),
      "GET /api/items/1006": () => json(detail(6)),
      "POST /api/items/1006/open": () => json({ session_key: "k", item: detail(6, { read: true }) }),
    });
    go("/i/1005?from=unread");
    const end = await screen.findByTestId("article-end");
    expect(end).toHaveTextContent("Article 5 of 5 so far");
    expect(screen.getByRole("button", { name: "Next article" })).not.toHaveAttribute("aria-disabled");
    await userEvent.setup().click(within(end).getByRole("button", { name: "Next: more articles" }));
    await waitFor(() => expect(window.location.pathname).toBe("/i/1006"));
  });
});

describe("addresses from the feed", () => {
  it("a non-http article or site address is never opened or linked, from the list or the article", async () => {
    const bad = "javascript:alert(1)";
    const feed = { id: "1", title: "Example Feed", site_url: bad };
    routes({
      "GET /api/items": () => json(pageOf([card(1, { url: bad }), card(2)], null, "2000")),
      "GET /api/items/1001": () => json(detail(1, { url: bad, feed })),
      "POST /api/items/1001/open": () => json({ session_key: "k", item: detail(1, { read: true, url: bad, feed }) }),
    });
    const open = vi.fn();
    vi.stubGlobal("open", open);
    go("/l/unread");
    await screen.findByRole("link", { name: "Article number 2" });
    const user = userEvent.setup();
    await user.click(rowLink(1)); // opens row 1 beside the list
    await screen.findByTestId("article-body");
    await user.click(within(screen.getByRole("toolbar", { name: "Article actions" })).getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Open original" }));
    expect(open).not.toHaveBeenCalled();
    // The source name opens the feed's list, never the site address (a script).
    const source = screen.getByText("Example Feed", { selector: "header a" });
    expect(source).toHaveAttribute("href", "/l?feed=1");

    // An ordinary address still opens.
    await user.click(rowLink(2));
    await waitFor(() => expect(window.location.pathname).toBe("/i/1002"));
    await user.click(within(screen.getByRole("toolbar", { name: "Article actions" })).getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Open original" }));
    expect(open).toHaveBeenCalledWith("https://example.com/a/2", "_blank", "noopener,noreferrer");
  });
});

describe("reader pane: one persistent list", () => {
  it("opening an article does not remount the list: rows swiped away stay away", async () => {
    routes({ "POST /api/items/mark-read": () => json({ changed: ["1002", "1003", "1004", "1005"], restored: [], count: 4, undoable: true }) });
    go("/l/unread");
    await screen.findByText("Article number 5");
    const user = userEvent.setup();
    await user.click(rowLink(1)); // opens row 1 in the pane
    await screen.findByTestId("article-body");
    await user.click(within(rowOf(1) as HTMLElement).getByRole("button", { name: /^More actions: / }));
    await user.click(await screen.findByRole("menuitem", { name: "Mark below as read" })); // rows 2-5 leave the Unread list
    await waitFor(() => expect(rowOf(5)).toBeNull());
    // Go to the list route and back into an article: the list must not come back to life.
    await user.click(rowLink(1));
    await waitFor(() => expect(window.location.pathname).toBe("/i/1001"));
    expect(rowOf(5)).toBeNull();
    expect(rowOf(2)).toBeNull();
  });

  it("keeps the same list element across the list and article routes", async () => {
    routes();
    go("/l/unread");
    await screen.findByText("Article number 1");
    const before = screen.getByTestId("list-scroll");
    await userEvent.setup().click(screen.getByText("Article number 2"));
    await screen.findByTestId("article-body");
    expect(screen.getByTestId("list-scroll")).toBe(before);
  });

  it("hidden rows survive leaving the list on a phone", async () => {
    media();
    routes({ "POST /api/items/mark-read": () => json({ changed: ["1002", "1003", "1004", "1005"], restored: [], count: 4, undoable: true }) });
    go("/l/unread");
    await screen.findByText("Article number 5");
    const user = userEvent.setup();
    await user.click(within(rowOf(1) as HTMLElement).getByRole("button", { name: /^More actions: / }));
    await user.click(await screen.findByRole("menuitem", { name: "Mark below as read" }));
    await waitFor(() => expect(screen.queryByText("Article number 5")).toBeNull());
    await user.click(screen.getByText("Article number 1"));
    await screen.findByTestId("article-body");
    await user.click(screen.getByRole("button", { name: "Back" }));
    await screen.findByText("Article number 1");
    expect(screen.queryByText("Article number 5")).toBeNull();
  });
});

describe("reader pane: Escape", () => {
  it("Esc closes the open article, returns to the list and keeps focus on its row", async () => {
    routes();
    go("/i/1002?from=unread");
    await screen.findByTestId("article-body");
    await waitFor(() => expect(rowOf(2)).not.toBeNull());
    await userEvent.setup().keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement?.closest('[data-item-id="1002"]')).not.toBeNull());
    expect(window.location.pathname).not.toMatch(/^\/i\//);
  });
});

describe("reader pane: closing an article Next reached", () => {
  const read = async () => {
    routes();
    go("/l/unread");
    await screen.findByText("Article number 5");
    const user = userEvent.setup();
    rowLink(1).focus();
    await user.keyboard("{Enter}");
    await screen.findByTestId("article-body");
    screen.getByRole("button", { name: "Next article" }).focus();
    for (const n of [2, 3]) {
      await user.keyboard("{Enter}");
      await screen.findByRole("heading", { level: 1, name: `Article number ${n}` });
    }
    return user;
  };
  const closed = async () => {
    await waitFor(() => expect(window.location.pathname).toBe("/l/unread"));
    // Past the frames in which the shell and the list give focus on the way back.
    await act(async () => void (await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))))));
    expect(rowLink(3)).toHaveFocus();
    expect(rowOf(3)).toHaveAttribute("data-selected", "true");
  };

  it("Esc gives the focus to its row, not to the row it was opened from", async () => {
    const user = await read();
    await user.keyboard("{Escape}");
    await closed();
  });

  it("so does the browser's Back", async () => {
    await read();
    act(() => window.history.back());
    await closed();
  });

  it("a link of the sidebar that closes it takes the focus to the heading, past no row", async () => {
    const user = await read();
    document.querySelector<HTMLElement>('nav a[href="/l/unread"]')!.focus();
    const visited: string[] = [];
    const note = (e: FocusEvent) => visited.push((e.target as Element).tagName);
    document.addEventListener("focusin", note);
    try {
      await user.keyboard("{Enter}");
      await waitFor(() => expect(window.location.pathname).toBe("/l/unread"));
      await act(async () => void (await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))))));
    } finally {
      document.removeEventListener("focusin", note);
    }
    expect(document.activeElement).toBe(document.querySelector("[data-route-heading]"));
    expect(visited).toEqual(["H1"]);
  });
});

describe("reader pane: Close article", () => {
  it("a click on Close article returns to the list and keeps focus on its row", async () => {
    routes();
    go("/i/1002?from=unread");
    await screen.findByTestId("article-body");
    await waitFor(() => expect(rowOf(2)).not.toBeNull());
    await userEvent.setup().click(screen.getByRole("button", { name: "Close article" }));
    await waitFor(() => expect(document.activeElement?.closest('[data-item-id="1002"]')).not.toBeNull());
    expect(window.location.pathname).not.toMatch(/^\/i\//);
  });

  it("a row that is clicked takes the focus where the browser gives it none", async () => {
    routes();
    go("/l/unread");
    await waitFor(() => expect(rowOf(1)).not.toBeNull());
    rowLink(3).focus();
    rowLink(3).blur();
    act(() => rowLink(2).click()); // a click made by script focuses nothing, as a real one does in Safari
    await waitFor(() => expect(window.location.pathname).toBe("/i/1002"));
    await waitFor(() => expect(document.activeElement?.closest('[data-item-id="1002"]')).not.toBeNull());
  });

  it("keeps focus on Close article when the article arrives while it has focus", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    routes({
      "GET /api/items/1002": async () => {
        await held;
        return json(detail(2));
      },
    });
    go("/i/1002?from=unread");
    await screen.findByText("Loading article");
    const close = screen.getByRole("button", { name: "Close article" });
    close.focus();
    expect(close).toHaveFocus();
    expect(close.closest('[aria-busy="true"]')).toBeNull(); // not inside the live region that says the article is loading
    release();
    await screen.findByTestId("article-body");
    expect(screen.getByRole("button", { name: "Close article" })).toHaveFocus();
  });

  it("is there from the first frame while the article loads", async () => {
    routes({ "GET /api/items/1002": () => new Promise<Response>(() => {}) });
    go("/i/1002?from=unread");
    await screen.findByText("Loading article");
    expect(screen.getByRole("button", { name: "Close article" })).toBeInTheDocument();
  });

  it("is there when the article fails to load, and closes it", async () => {
    routes({ "GET /api/items/1002": () => new Response("", { status: 500 }) });
    go("/i/1002?from=unread");
    await screen.findByRole("alert");
    await waitFor(() => expect(rowOf(2)).not.toBeNull());
    await userEvent.setup().click(screen.getByRole("button", { name: "Close article" }));
    await waitFor(() => expect(window.location.pathname).not.toMatch(/^\/i\//));
  });

  it("is absent on a phone, where the page has Back", async () => {
    media();
    routes();
    go("/i/1002?from=unread");
    await screen.findByTestId("article-body");
    expect(screen.queryByRole("button", { name: "Close article" })).toBeNull();
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
  });

  it("is backed by a solid or blurred fill, so body text passing under it stays clear", async () => {
    routes();
    go("/i/1002?from=unread");
    await screen.findByTestId("article-body");
    expect(screen.getByRole("button", { name: "Close article" }).className).toMatch(/\bbg-bg\/\d+\b/);
  });
});

describe("reader pane: sort order", () => {
  it("the Oldest first toggle re-sorts the list while an article is open", async () => {
    const { calls } = routes();
    go("/i/1001?from=unread");
    await screen.findByTestId("article-body");
    await screen.findByRole("link", { name: "Article number 2" });
    await userEvent.setup().click(screen.getByRole("button", { name: "Oldest first" }));
    await waitFor(() => expect(calls.some((c) => c.url.pathname === "/api/items" && c.url.searchParams.get("order") === "oldest")).toBe(true));
    expect(screen.getByRole("button", { name: "Oldest first" })).toHaveAttribute("aria-pressed", "true");
  });

  it("an article opened from a newest-first list follows the device preference when it is oldest", async () => {
    updateDevicePrefs({ order: "oldest" });
    const { calls } = routes();
    go("/i/1001?from=unread");
    await screen.findByTestId("article-body");
    await waitFor(() => expect(calls.some((c) => c.url.pathname === "/api/items" && c.url.searchParams.get("order") === "oldest")).toBe(true));
  });
});

describe("an article that fails to load", () => {
  it("still offers the original link from the list's own cached card, and Try again refetches", async () => {
    let fail = true;
    const { calls } = routes({
      "GET /api/items/1001": () => (fail ? new Response("", { status: 500 }) : json(detail(1))),
    });
    go("/l/unread");
    await screen.findByText("Article number 1");
    await userEvent.setup().click(rowLink(1));
    await screen.findByRole("heading", { name: "Couldn't open this article" });
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    await userEvent.setup().click(screen.getByRole("button", { name: "Read the original" }));
    expect(open).toHaveBeenCalledWith("https://example.com/a/1", "_blank", "noopener,noreferrer");

    fail = false;
    const before = calls.filter((c) => c.url.pathname === "/api/items/1001").length;
    await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(calls.filter((c) => c.url.pathname === "/api/items/1001").length).toBeGreaterThan(before));
    await screen.findByText("Body of article 1");
  });

  it("offline on a phone: says the article isn't saved here, with Go back first and Try again second, not a skeleton forever (#95)", async () => {
    media();
    let offline = false;
    routes({
      "GET /api/items/1001": () => {
        if (offline) throw new TypeError("Failed to fetch");
        return json(detail(1));
      },
    });
    go("/l/unread");
    await screen.findByText("Article number 1");
    offline = true;
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    setBrowserOnline(false);
    onlineManager.setOnline(false);
    try {
      await userEvent.setup().click(screen.getByText("Article number 1"));
      await screen.findByRole("heading", { level: 1, name: "You're offline" });
      expect(screen.getByText("This article isn't saved on this device. Go back, or try again when you're connected.")).toBeInTheDocument();
      expect(screen.queryByText("Couldn't open this article")).toBeNull();
      expect(document.title).toBe("You're offline - Kipple");
      // The top bar's Back stays; the way out in the message leads, and Try again follows it.
      expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
      const out = screen.getByRole("button", { name: "Go back" });
      const again = screen.getByRole("button", { name: "Try again" });
      expect(out.compareDocumentPosition(again) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(out.className).toContain("bg-accent");
      expect(again.className).not.toContain("bg-accent");
      // The original is on the web: offline it cannot open either, so it is not offered.
      expect(screen.queryByRole("button", { name: "Read the original" })).toBeNull();
      // Go back leaves the article for the list it came from.
      await userEvent.setup().click(out);
      await screen.findByText("Article number 1");
      expect(screen.queryByRole("heading", { name: "You're offline" })).toBeNull();
    } finally {
      onlineManager.setOnline(true);
      setBrowserOnline(true);
      vi.restoreAllMocks();
    }
  });

  it("offline beside the list: the same message, with Try again alone (the list is already there)", async () => {
    let offline = false;
    routes({
      "GET /api/items/1001": () => {
        if (offline) throw new TypeError("Failed to fetch");
        return json(detail(1));
      },
    });
    go("/l/unread");
    await screen.findByText("Article number 1");
    offline = true;
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    setBrowserOnline(false);
    onlineManager.setOnline(false);
    try {
      await userEvent.setup().click(screen.getByText("Article number 1"));
      await screen.findByRole("heading", { level: 1, name: "You're offline" });
      expect(screen.queryByRole("button", { name: "Go back" })).toBeNull();
      expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    } finally {
      onlineManager.setOnline(true);
      setBrowserOnline(true);
      vi.restoreAllMocks();
    }
  });

  it("an article already on the screen stays when its refetch fails with no connection; online the same failure is still an error", async () => {
    let fail = false;
    routes({
      "GET /api/items/1001": () => {
        if (fail) throw new TypeError("Failed to fetch");
        return json(detail(1));
      },
    });
    window.history.replaceState({ idx: 0 }, "", "/i/1001?from=unread");
    const client = makeQueryClient({ retry: false });
    render(<App client={client} />);
    await screen.findByText("Body of article 1");
    const refetch = () => client.invalidateQueries({ queryKey: keys.item("1001") });
    fail = true;
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    setBrowserOnline(false);
    onlineManager.setOnline(false);
    try {
      await refetch();
      // Offline the copy on the screen is the answer: no error replaces it.
      await waitFor(() => expect(client.getQueryState(keys.item("1001"))?.fetchStatus).toBe("idle"));
      expect(client.getQueryState(keys.item("1001"))?.status).toBe("error");
      expect(screen.getByText("Body of article 1")).toBeInTheDocument();
      expect(screen.queryByText("You're offline")).toBeNull();
      expect(screen.queryByText("Couldn't open this article")).toBeNull();
    } finally {
      onlineManager.setOnline(true);
      setBrowserOnline(true);
      vi.restoreAllMocks();
    }
    // Online, a failed refetch is still an error (the article may have changed or gone).
    await refetch();
    await screen.findByRole("heading", { level: 1, name: "Couldn't open this article" });
  });

  it("a real failure while online keeps the generic message", async () => {
    routes({ "GET /api/items/1001": () => new Response("", { status: 500 }) });
    go("/i/1001?from=unread");
    await screen.findByRole("heading", { level: 1, name: "Couldn't open this article" });
    expect(screen.getByText("The article couldn't be loaded.", { exact: false })).toBeInTheDocument();
    expect(screen.queryByText("You're offline")).toBeNull();
  });

  it("on a phone the Back button is there while the article is still loading", async () => {
    media();
    routes({ "GET /api/items/1001": () => new Promise<Response>(() => {}) });
    go("/i/1001");
    await screen.findByText("Loading article");
    expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
  });
});
