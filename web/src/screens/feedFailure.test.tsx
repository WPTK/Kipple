import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App, { makeQueryClient } from "@/App";
import { authStore } from "@/api/client";
import { liveStore, initialLive } from "@/api/events";
import type { Feed } from "@/api/types";
import { bootstrap, card, json, mockFetch, pageOf } from "@/test/mockApi";
import { emptyCopy } from "./ListPane";
import { failureCopy, failureLine, failureNoteFeeds, failureNoteText, feedName, namedFailureLine, showsFailure } from "@/lib/feedStatus";

// A feed Kipple cannot fetch says so, with the reason, where the person meets it (issue #476).

class NoES {
  addEventListener() {}
  close() {}
}

const failing: Feed = { ...bootstrap.feeds[0]!, unread: 0, status: "erroring", last_error: "lookup feeds.example.test: no such host", last_error_class: "dns" };

function go(path: string, feed: Feed = failing, items: ReturnType<typeof card>[] = [], extra: Feed[] = [], itemsHandler?: () => Response | Promise<Response>) {
  mockFetch({
    "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [feed, ...extra], counts: { unread: 0, starred: 0 } }),
    "GET /api/items": itemsHandler ?? (() => json(pageOf(items))),
  });
  window.history.replaceState({ idx: 0 }, "", path);
  return render(<App client={makeQueryClient({ retry: false })} />);
}

beforeEach(() => {
  authStore.set("unknown");
  liveStore.set(initialLive);
  vi.stubGlobal("EventSource", NoES);
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("a failing feed", () => {
  it("says it can't be fetched, and why, instead of All caught up", () => {
    expect(emptyCopy({ view: "unread", feed: "1" }, 0, failing)).toEqual({
      title: "Kipple can't fetch this feed",
      body: "This address does not exist.",
      health: true,
    });
    expect(emptyCopy({ view: "all", feed: "1" }, 0, { ...failing, status: "dead", last_error: "HTTP 410" }).title).toBe("This feed is gone");
    expect(emptyCopy({ view: "all", feed: "1" }, 0, { ...failing, status: "failing" }).title).toBe("Kipple can't fetch this feed");
    // New articles waiting mean a fetch worked since: the list says so, not the old failure.
    expect(emptyCopy({ view: "unread", feed: "1" }, 2, failing).body).toBe("2 new articles arrived. Tap the title to load them.");
  });

  it("keeps the usual copy for a working feed, a search and the starred list", () => {
    expect(emptyCopy({ view: "unread", feed: "1" }, 0, { ...failing, status: "ok", last_error: null }).title).toBe("All caught up");
    expect(emptyCopy({ view: "unread", feed: "1" }, 0, { ...failing, status: "throttled", last_error: null }).title).toBe("All caught up");
    expect(emptyCopy({ view: "unread", feed: "1", q: "zzz" }, 0, failing).title).toBe('No results for "zzz"');
    expect(emptyCopy({ view: "starred", feed: "1" }, 0, failing).title).toBe("No starred articles");
  });

  it("shows the reason and a way to Feed health in the feed's empty list", async () => {
    go("/l?feed=1");
    const box = (await screen.findByText("Kipple can't fetch this feed")).closest("[role=status]") as HTMLElement;
    expect(box).toHaveTextContent("This address does not exist.");
    expect(box).not.toHaveTextContent("no such host");
    expect(within(box).getByRole("button", { name: /^Edit address of/ })).toBeInTheDocument();
    expect(within(box).getByRole("button", { name: /^Try now/ })).toBeInTheDocument();
    expect(within(box).queryByRole("link", { name: "Open Feed health" })).toBeNull();
    expect(screen.queryByText("All caught up")).not.toBeInTheDocument();
  });

  it("shows the reason on its Feeds row", async () => {
    go("/feeds");
    const row = await screen.findByRole("link", { name: /Example Feed/ });
    expect(row).toHaveTextContent("Having trouble");
    expect(within(row).getByText(/This address does not exist\./)).toBeInTheDocument();
    expect(row).not.toHaveTextContent("no such host");
  });

  it("puts the reason and a Feed health link above a failing feed's list that still has articles", async () => {
    go("/l/all?feed=1", failing, [card(1), card(2)]);
    const note = await screen.findByTestId("feed-failure-note");
    expect(note).toHaveTextContent("Kipple can't fetch this feed: This address does not exist.");
    expect(within(note).getByRole("link", { name: "Feed health" })).toHaveAttribute("href", "/health");
  });

  it("stays out of a working feed's list", async () => {
    go("/l/all?feed=1", { ...failing, status: "ok", last_error: null }, [card(1)]);
    await screen.findByText(card(1).title);
    expect(screen.queryByTestId("feed-failure-note")).not.toBeInTheDocument();
  });

  it("names the failing feeds in a folder's list", async () => {
    go(`/l/all?folder=${failing.folder_id}`, failing, [card(1)]);
    const note = await screen.findByTestId("feed-failure-note");
    expect(note).toHaveTextContent(`${failing.title} can't be fetched: This address does not exist.`);
  });

  it("a note about one failing feed says when Kipple tries it again, on a line of its own that is not clamped", async () => {
    const retryAt = Math.floor(Date.now() / 1000) + 3600;
    mockFetch({
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [failing], counts: { unread: 0, starred: 0 } }),
      "GET /api/items": () => json(pageOf([card(1)])),
      "GET /api/health/feeds": () => json({ feeds: [{ id: failing.id, enabled: true, next_fetch_at: retryAt, last_success_at: null, consecutive_failures: 3 }], reader_last_seen_at: null, snapshot: { last_at: null, last_error: null }, clock: { ahead_s: 0 }, db: {}, unread_total: 0 }),
    });
    window.history.replaceState({ idx: 0 }, "", `/l/all?folder=${failing.folder_id}`);
    render(<App client={makeQueryClient({ retry: false })} />);
    const note = await screen.findByTestId("feed-failure-note");
    // The line keeps its height before the time arrives, then says it.
    const line = within(note).getByTestId("feed-failure-retry");
    expect(line.className).toContain("min-h-5");
    expect(line.className).not.toContain("line-clamp");
    expect(await within(note).findByText("Trying again in 1 hour.")).toBe(line);
    // The sentence is clamped without it; the tooltip still has both.
    const sentence = note.querySelector("p") as HTMLElement;
    expect(sentence).toHaveTextContent(`${failing.title} can't be fetched: This address does not exist.`);
    expect(sentence).not.toHaveTextContent("Trying again");
    expect(sentence.getAttribute("title")).toContain("This address does not exist. Trying again in 1 hour.");
  });

  it("a note about several failing feeds has no retry line and asks Feed health for nothing", async () => {
    const dead: Feed = { ...failing, id: "2", title: "Gone Feed", status: "dead", last_error: "HTTP 410", last_error_class: "gone" };
    const { calls } = mockFetch({
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [failing, dead], counts: { unread: 0, starred: 0 } }),
      "GET /api/items": () => json(pageOf([card(1)])),
    });
    window.history.replaceState({ idx: 0 }, "", `/l/all?folder=${failing.folder_id}`);
    render(<App client={makeQueryClient({ retry: false })} />);
    const note = await screen.findByTestId("feed-failure-note");
    expect(note).toHaveTextContent("2 feeds in this folder have fetch problems");
    expect(within(note).queryByTestId("feed-failure-retry")).toBeNull();
    expect(calls.some((c) => c.url.pathname === "/api/health/feeds")).toBe(false);
  });

  it("is not a live region, and is two clamped lines with the full text as its tooltip", async () => {
    go("/l/all?feed=1", failing, [card(1)]);
    const note = await screen.findByTestId("feed-failure-note");
    expect(note.closest("[role=status],[aria-live]")).toBeNull();
    const p = note.querySelector("p") as HTMLElement;
    expect(p.className).toContain("line-clamp-2");
    expect(p.getAttribute("title")).toContain("This address does not exist.");
  });

  it("stays out of a search, Starred and Muted", async () => {
    for (const path of ["/search?q=zzz&feed=1", "/l/starred?feed=1", "/l/muted?feed=1"]) {
      const { unmount } = go(path, failing, [card(1)]);
      await screen.findByText(card(1).title);
      expect(screen.queryByTestId("feed-failure-note"), path).not.toBeInTheDocument();
      unmount();
    }
  });

  it("is not drawn while the list is loading, and not over a feed's empty list", async () => {
    const first = go("/l/all?feed=1", failing, [], [], () => new Promise<Response>(() => {}));
    await screen.findByLabelText("Articles");
    expect(screen.queryByTestId("feed-failure-note")).not.toBeInTheDocument();
    first.unmount();
    go("/l/all?feed=1");
    await screen.findByText("Kipple can't fetch this feed");
    expect(screen.queryByTestId("feed-failure-note")).not.toBeInTheDocument();
  });

  it("stays quiet in a feed's unread list when new articles are waiting", async () => {
    liveStore.set({ ...initialLive, pendingByFeed: { "1": 2 } });
    go("/l/unread?feed=1", failing, [card(1)]);
    await screen.findByText(card(1).title);
    expect(screen.queryByTestId("feed-failure-note")).not.toBeInTheDocument();
  });
});

describe("which failures are current", () => {
  const dead: Feed = { ...failing, id: "2", title: "Gone Feed", status: "dead", last_error: "HTTP 410", last_error_class: "gone" };
  const fine: Feed = { ...failing, id: "3", title: "Fine Feed", status: "ok", last_error: null };
  const all = [failing, dead, fine];
  const folders = bootstrap.folders;

  it("is one rule: an error, unless new articles wait from that feed in an unread list", () => {
    expect(showsFailure("unread", 0, failing)).toBe(true);
    expect(showsFailure("unread", 2, failing)).toBe(false);
    expect(showsFailure("all", 2, failing)).toBe(true);
    expect(showsFailure("unread", 0, fine)).toBe(false);
  });

  const pick = (scope: Parameters<typeof failureNoteFeeds>[0]["scope"], over: Partial<Parameters<typeof failureNoteFeeds>[0]> = {}) =>
    failureNoteFeeds({ scope, pendingOf: () => 0, feeds: all, folders, loaded: true, empty: false, ...over }).map((x) => x.title);

  it("counts and names only current failures in a folder, the worst first", () => {
    expect(pick({ view: "all", folder: failing.folder_id })).toEqual(["Gone Feed", failing.title]);
  });

  it("decides the whole note: loaded, not a search, Starred or Muted, not a feed's empty list", () => {
    const feed = { view: "all" as const, feed: "1" };
    expect(pick(feed)).toEqual([failing.title]);
    expect(pick(feed, { loaded: false })).toEqual([]);
    expect(pick(feed, { empty: true })).toEqual([]);
    expect(pick({ view: "all", feed: "1", q: "x" })).toEqual([]);
    expect(pick({ view: "starred", feed: "1" })).toEqual([]);
    expect(pick({ view: "muted", feed: "1" })).toEqual([]);
    expect(pick({ view: "unread", feed: "1" }, { pendingOf: () => 2 })).toEqual([]);
    // An empty folder has no empty-state sentence about failures, so the note is the only place it is said.
    expect(pick({ view: "all", folder: failing.folder_id }, { empty: true })).toEqual(["Gone Feed", failing.title]);
    expect(emptyCopy({ view: "all", folder: failing.folder_id }, 0).title).toBe("No articles yet");
  });

  it("judges each feed of a folder by its own waiting articles", () => {
    const folder = { view: "unread" as const, folder: failing.folder_id };
    expect(pick(folder)).toEqual(["Gone Feed", failing.title]);
    // New articles waiting from the dead feed only: a fetch worked there since, so it leaves the note; the other stays.
    expect(pick(folder, { pendingOf: (id) => (id === dead.id ? 3 : 0) })).toEqual([failing.title]);
    expect(pick(folder, { pendingOf: () => 1 })).toEqual([]);
    // In All, waiting articles say nothing about a failure.
    expect(pick({ view: "all", folder: failing.folder_id }, { pendingOf: () => 1 })).toEqual(["Gone Feed", failing.title]);
  });

  it("says the count once and names up to three feeds", () => {
    const five = ["A", "B", "C", "D", "E"].map((t, i) => ({ ...failing, id: `x${i}`, title: t }));
    expect(failureNoteText(five, true)).toBe("5 feeds in this folder have fetch problems: A, B, C and 2 more.");
    expect(failureNoteText(five.slice(0, 3), true)).toBe("3 feeds in this folder have fetch problems: A, B, C.");
    expect(failureNoteText([dead], true)).toBe("Gone Feed is gone: The site says this feed no longer exists.");
    expect(failureNoteText([dead], false)).toBe("This feed is gone: The site says this feed no longer exists.");
  });

  it("names a feed whose title is empty", () => {
    const untitled = { ...dead, title: "" };
    expect(feedName(untitled)).toBe("Unnamed feed");
    expect(namedFailureLine(untitled)).toBe("Unnamed feed is gone: The site says this feed no longer exists.");
    expect(failureNoteText([untitled], true)).toBe("Unnamed feed is gone: The site says this feed no longer exists.");
    expect(failureNoteText([untitled, { ...failing, title: "" }], true)).toBe("2 feeds in this folder have fetch problems: Unnamed feed, Unnamed feed.");
  });

  it("words a feed's own line like its empty list, and a folder's line with the feed's name", () => {
    expect(failureLine(dead)).toBe(`${failureCopy(dead)?.title}: The site says this feed no longer exists.`);
    expect(failureLine({ ...dead, last_error: null })).toBe("");
    expect(namedFailureLine(failing)).toBe(`${failing.title} can't be fetched: This address does not exist.`);
    expect(namedFailureLine({ ...failing, status: "failing" })).toBe(`${failing.title} can't be fetched: This address does not exist.`);
    expect(namedFailureLine({ ...failing, last_error: null })).toBe("");
  });

  it("a folder's list drops a feed that has new articles waiting, as that feed's own unread list does", async () => {
    liveStore.set({ ...initialLive, pendingByFeed: { "2": 2 } });
    go(`/l/unread?folder=${failing.folder_id}`, failing, [card(1)], [dead, fine]);
    const note = await screen.findByTestId("feed-failure-note");
    expect(note).toHaveTextContent(`${failing.title} can't be fetched: This address does not exist.`);
    expect(note).not.toHaveTextContent("Gone Feed");
  });

  it("a folder's note names the dead feed first", async () => {
    go(`/l/all?folder=${failing.folder_id}`, failing, [card(1)], [dead, fine]);
    const note = await screen.findByTestId("feed-failure-note");
    expect(note).toHaveTextContent(`2 feeds in this folder have fetch problems: Gone Feed, ${failing.title}.`);
  });

  it("a folder whose feeds all recovered has no note", async () => {
    go(`/l/all?folder=${failing.folder_id}`, fine, [card(1)]);
    await screen.findByText(card(1).title);
    expect(screen.queryByTestId("feed-failure-note")).not.toBeInTheDocument();
  });
});

describe("a feed that was never fetched", () => {
  const fresh: Feed = { ...failing, status: "ok", last_error: null, last_error_class: null, unread: 0 };

  function goEmpty(path: string, articles: ReturnType<typeof card>[] | ((url: URL) => ReturnType<typeof card>[]), refresh: () => Response | Promise<Response> = () => json({ new_items: 0 })) {
    const m = mockFetch({
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [fresh], counts: { unread: 0, starred: 0 } }),
      "GET /api/items": (url) => json(pageOf(url.searchParams.get("view") !== "all" ? [] : typeof articles === "function" ? articles(url) : articles)),
      "POST /api/feeds/1/refresh": refresh,
    });
    window.history.replaceState({ idx: 0 }, "", path);
    render(<App client={makeQueryClient({ retry: false })} />);
    return m;
  }

  it("says No articles yet on Unread, not All caught up", async () => {
    goEmpty("/l?feed=1", []);
    expect(await screen.findByText("No articles yet")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Refresh now" })).toBeInTheDocument();
    expect(screen.queryByText("All caught up")).not.toBeInTheDocument();
  });

  it("says No articles yet on All, and Refresh now fetches the feed", async () => {
    const m = goEmpty("/l/all?feed=1", []);
    const button = await screen.findByRole("button", { name: "Refresh now" });
    await userEvent.setup().click(button);
    await waitFor(() => expect(m.calls.some((c) => c.method === "POST" && c.url.pathname === "/api/feeds/1/refresh")).toBe(true));
  });

  it("keeps the keyboard's place on Refresh now while it fetches, and hands it to the list when the articles arrive", async () => {
    let arrived = false;
    let answer!: () => void;
    const fetching = new Promise<void>((r) => (answer = r));
    const m = goEmpty("/l/all?feed=1", () => (arrived ? [card(1)] : []), async () => {
      await fetching;
      return json({ new_items: 1 });
    });
    const button = await screen.findByRole("button", { name: "Refresh now" });
    button.focus();
    const user = userEvent.setup();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "true"));
    expect(button).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(m.calls.filter((c) => c.url.pathname === "/api/feeds/1/refresh")).toHaveLength(1);
    arrived = true;
    answer();
    act(() => liveStore.set((s) => ({ ...s, arrivals: { "1": 1 } })));
    await screen.findByText(card(1).title);
    expect(screen.queryByRole("button", { name: "Refresh now" })).toBeNull();
    expect(screen.getByTestId("list-scroll")).toHaveFocus();
  });

  it("hands the keyboard's place to the list when the fetch fails and Refresh now makes way for the repair", async () => {
    let failed = false;
    mockFetch({
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [failed ? failing : fresh], counts: { unread: 0, starred: 0 } }),
      "GET /api/items": () => json(pageOf([])),
      "POST /api/feeds/1/refresh": () => {
        failed = true;
        return json({ new_items: 0, error: failing.last_error });
      },
    });
    window.history.replaceState({ idx: 0 }, "", "/l/all?feed=1");
    render(<App client={makeQueryClient({ retry: false })} />);
    (await screen.findByRole("button", { name: "Refresh now" })).focus();
    await userEvent.setup().keyboard("{Enter}");
    const list = within(screen.getByTestId("list-scroll"));
    await list.findByRole("button", { name: /^Try now/ });
    expect(list.queryByRole("button", { name: "Refresh now" })).toBeNull();
    expect(screen.getByTestId("list-scroll")).toHaveFocus();
  });

  it("does not blame the length picked on All, which has no part in it", async () => {
    goEmpty("/l/all?feed=1&len=short", []);
    expect(await screen.findByText("No articles yet")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh now" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Show any length" })).not.toBeInTheDocument();
  });

  it.each(["all", "unread"])("says nothing of the length on %s before it knows whether the feed has any article", async (view) => {
    let look!: () => void;
    const looked = new Promise<void>((r) => (look = r));
    const mock = mockFetch({
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [fresh], counts: { unread: 0, starred: 0 } }),
      "GET /api/items": async (url) => {
        if (!url.searchParams.has("max_minutes")) await looked;
        return json(pageOf([]));
      },
    });
    window.history.replaceState({ idx: 0 }, "", `/l/${view}?feed=1&len=short`);
    render(<App client={makeQueryClient({ retry: false })} />);
    // A slow look is a list still loading, not a blank one that says it is done.
    await waitFor(() => expect(mock.calls.filter((c) => c.url.pathname === "/api/items" && !c.url.searchParams.has("max_minutes"))).toHaveLength(1));
    const list = within(screen.getByTestId("list-scroll"));
    expect(list.queryByText("Loading")).toBeNull();
    expect(await list.findByText("Loading")).toBeInTheDocument();
    expect(screen.getByTestId("list-scroll")).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByText("No articles of this length")).toBeNull();
    look();
    expect(await screen.findByText("No articles yet")).toBeInTheDocument();
    expect(screen.getByTestId("list-scroll")).toHaveAttribute("aria-busy", "false");
  });

  it("keeps Refresh now, and the keyboard's place on it, while the feed is looked at once more", async () => {
    let asOf = "1000";
    const gate: { hold?: Promise<void> } = {};
    const m = mockFetch({
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [fresh], counts: { unread: 0, starred: 0 } }),
      "GET /api/items": async (url) => {
        if (url.searchParams.get("view") === "muted") await gate.hold;
        return json(pageOf([], null, asOf));
      },
    });
    window.history.replaceState({ idx: 0 }, "", "/l/all?feed=1");
    const client = makeQueryClient({ retry: false });
    render(<App client={client} />);
    const button = await screen.findByRole("button", { name: "Refresh now" });
    button.focus();
    const looks = () => m.calls.filter((c) => c.url.searchParams.get("view") === "muted").length;
    const before = looks();
    asOf = "1001";
    let look!: () => void;
    gate.hold = new Promise<void>((r) => (look = r));
    await act(() => client.invalidateQueries({ queryKey: ["items"] }));
    await waitFor(() => expect(looks()).toBeGreaterThan(before));
    expect(screen.getByText("No articles yet")).toBeInTheDocument();
    expect(button).toBeInTheDocument();
    expect(button).toHaveFocus();
    look();
  });

  it("blames the length when the look at the feed fails", async () => {
    mockFetch({
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [fresh], counts: { unread: 0, starred: 0 } }),
      "GET /api/items": (url) => (url.searchParams.has("max_minutes") ? json(pageOf([])) : json({ error: "internal" }, 500)),
    });
    window.history.replaceState({ idx: 0 }, "", "/l/all?feed=1&len=short");
    render(<App client={makeQueryClient({ retry: false })} />);
    expect(await screen.findByText("No articles of this length")).toBeInTheDocument();
  });

  it("keeps No articles yet until the list has read what arrived, then shows it without blaming the length", async () => {
    let arrived = false;
    const m = mockFetch({
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [{ ...fresh, unread: arrived ? 1 : 0 }], counts: { unread: arrived ? 1 : 0, starred: 0 } }),
      "GET /api/items": (url) => json(pageOf(arrived && url.searchParams.get("view") === "all" ? [card(1)] : [], null, arrived ? "1001" : "1000")),
      "POST /api/feeds/1/refresh": () => {
        arrived = true;
        return json({ new_items: 1 });
      },
    });
    window.history.replaceState({ idx: 0 }, "", "/l/all?feed=1&len=short");
    render(<App client={makeQueryClient({ retry: false })} />);
    const said: string[] = [];
    const watch = new MutationObserver(() => said.push(screen.queryByTestId("list-scroll")?.textContent ?? ""));
    watch.observe(document.body, { childList: true, subtree: true, characterData: true });
    await userEvent.setup().click(await screen.findByRole("button", { name: "Refresh now" }));
    await waitFor(() => expect(m.calls.filter((c) => c.url.pathname === "/api/bootstrap").length).toBeGreaterThan(1));
    act(() => liveStore.set((s) => ({ ...s, arrivals: { "1": 1 } })));
    await screen.findByText(card(1).title);
    watch.disconnect();
    expect(said.filter((t) => t.includes("No articles of this length"))).toEqual([]);
  });

  it("does not offer Refresh now when a length limit emptied All", async () => {
    const m = goEmpty("/l/all?feed=1&len=short", (url) => (url.searchParams.has("max_minutes") ? [] : [card(1)]));
    await waitFor(() => expect(m.calls.filter((c) => c.url.pathname === "/api/items").length).toBeGreaterThan(1));
    await screen.findByText("No articles of this length");
    expect(screen.queryByRole("button", { name: "Refresh now" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Show any length" })).toHaveAttribute("href", "/l/all?feed=1");
  });

  it("keeps All caught up for a feed whose articles are all read", async () => {
    goEmpty("/l?feed=1", [card(1)]);
    expect(await screen.findByText("All caught up")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Refresh now" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Show all articles" })).toBeInTheDocument();
  });
});
