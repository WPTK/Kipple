import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager } from "@tanstack/react-query";
import { queueStar } from "@/lib/offline";
import { axe } from "vitest-axe";
import App, { makeQueryClient } from "@/App";
import { applyCounts, handleServerEvent } from "@/api/events";
import { WAS_LOADED, keys } from "@/api/queries";
import { authStore } from "@/api/client";
import { initialLive, liveStore, reduceEvent } from "@/api/events";
import type { Bootstrap, Card, Feed, ItemDetail } from "@/api/types";
import { devicePrefsStore, resetDevicePrefs, updateDevicePrefs } from "@/lib/devicePrefs";
import { resetUndo, undoLast } from "@/lib/undo";
import * as toasts from "@/shell/toasts";
import { clearToasts } from "@/shell/toasts";
import { bootstrap, card, detail, json, mockFetch, pageOf } from "@/test/mockApi";
import { fingerOnly } from "@/test/media";
import { clearListMemory, resetScrollReadForTests } from "./ListPane";
import { memoryFor } from "./listMemory";
import { clearDigestPlaces, FIRST_SECTIONS, STEP_SECTIONS } from "./digestSource";
import { AWAY_MS } from "@/lib/away";
import { listPlace, rememberListTop } from "@/lib/listPlace";
import { updatePrefs } from "@/lib/prefs";

// The Digest as the list screen draws it: a section for each folder, loaded on its own, opened out in place.

class NoES {
  addEventListener() {}
  close() {}
}

const BASE = 1_790_000_000;
const NAMES = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta", "Eta", "Theta", "Iota", "Kappa"];

/** A library of folders, each holding one feed with `unread[i]` unread articles (and `pace[i]` new ones a day). */
function library(unread: number[], pace: (number | null)[] = []): Bootstrap {
  const folders = unread.map((n, i) => ({ id: String(10 + i), name: NAMES[i]!, position: i, is_default: i === 0, unread: n }));
  const feeds: Feed[] = unread.map((n, i) => ({
    ...bootstrap.feeds![0]!,
    id: String(20 + i),
    folder_id: String(10 + i),
    title: `${NAMES[i]} Feed`,
    unread: n,
    pace: pace[i] ?? null,
  }));
  return { ...bootstrap, folders, feeds, counts: { unread: unread.reduce((a, b) => a + b, 0), starred: 0 } };
}

/** The unread articles of folder `n` (0-based): ids 1000 * (n + 1) + k, newest first. */
const articlesOf = (n: number, count: number, over: (k: number) => Partial<Card> = () => ({})): Card[] =>
  Array.from({ length: count }, (_, k) =>
    card(1, { id: String(1000 * (n + 1) + k), title: `${NAMES[n]} story ${k + 1}`, feed_id: String(20 + n), source: `${NAMES[n]} Feed`, published_at: BASE - k * 3600, sort_at: BASE - k * 3600, ...over(k) }),
  );

interface Opts {
  boot: Bootstrap;
  counts: number[];
  over?: (n: number, k: number) => Partial<Card>;
  asOf?: (n: number) => string | undefined;
  fail?: Set<number>;
  extra?: Parameters<typeof mockFetch>[0];
}
function routes({ boot, counts, over = () => ({}), asOf = () => "900000", fail = new Set(), extra = {} }: Opts) {
  const folderIndex = (u: URL) => boot.folders.findIndex((f) => f.id === u.searchParams.get("folder") || boot.feeds!.find((x) => x.id === u.searchParams.get("feed"))?.folder_id === f.id);
  return mockFetch({
    "GET /api/bootstrap": () => json(boot),
    "GET /api/items": (u) => {
      const n = folderIndex(u);
      if (n < 0) return json(pageOf([])); // the app's own prefetch for offline reading, not a section
      if (fail.has(n)) return json({ error: "gone" }, 404);
      const all = articlesOf(n, counts[n]!, (k) => over(n, k));
      const limit = Number(u.searchParams.get("limit") ?? 50);
      const from = Number(u.searchParams.get("cursor")?.slice(1) ?? 0);
      const items = all.slice(from, from + limit);
      return json(pageOf(items, from + limit < all.length ? `c${from + limit}` : null, asOf(n)));
    },
    "GET /api/settings": () => json({ settings: [], values: {} }),
    "POST /api/items/mark-read": (_u, init) => json({ changed: JSON.parse(String(init?.body)).ids ?? [], restored: [] }),
    ...extra,
  });
}

function go(path: string, qc = makeQueryClient({ retry: false })) {
  window.history.replaceState({ idx: 0 }, "", path);
  return render(<App client={qc} />);
}
/** The requests for a section's list (not the app's own prefetch for offline reading). */
const itemCalls = (calls: { method: string; url: URL }[]) => calls.filter((c) => c.method === "GET" && c.url.pathname === "/api/items" && (c.url.searchParams.has("folder") || c.url.searchParams.has("feed")));
// A heading is its name, then its unread badge and Mark section read button: the name is the first span.
const headings = (root: ParentNode) => [...root.querySelectorAll("section[data-section] > h2")].map((h) => h.querySelector("span")?.textContent);
const storyIds = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>("article[data-item-id]")].map((a) => a.dataset.itemId);
const section = (root: ParentNode, name: string) => [...root.querySelectorAll<HTMLElement>("section[data-section]")].find((s) => s.querySelector("h2 > span")?.textContent === name)!;

beforeEach(() => {
  clearToasts();
  clearListMemory();
  clearDigestPlaces();
  resetScrollReadForTests();
  updatePrefs({ markReadOnScroll: false });
  authStore.set("unknown");
  liveStore.set(initialLive);
  resetDevicePrefs();
  resetUndo();
  updateDevicePrefs({ peekSeen: true, layout: "digest" });
  vi.stubGlobal("EventSource", NoES);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Digest sections", () => {
  it("draws a section for each folder in sidebar order, each with its first rows and how many more", async () => {
    routes({ boot: library([8, 2, 5]), counts: [8, 2, 5] });
    const { container } = go("/l/unread");
    await screen.findByText("Alpha story 1");
    expect(headings(container)).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(storyIds(container)).toEqual(["1000", "1001", "1002", "2000", "2001", "3000", "3001", "3002"]);
    expect(screen.getByRole("button", { name: "5 more in Alpha" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /more in Beta/ })).toBeNull(); // Beta has only two
    expect(screen.getByRole("button", { name: "2 more in Gamma" })).toBeInTheDocument();
    // A title first, then its source and time; no excerpt.
    const row = container.querySelector<HTMLElement>('[data-item-id="1000"]')!;
    expect(row.querySelector("h3")).toHaveTextContent("Alpha story 1");
    expect(within(row).queryByText(/Excerpt/)).toBeNull();
    expect(container.querySelector("[data-index]")).toBeNull();
  });

  it("shows the rows per section setting", async () => {
    updateDevicePrefs({ digestRows: 5 });
    routes({ boot: library([8]), counts: [8] });
    const { container } = go("/l/unread");
    await screen.findByText("Alpha story 1");
    expect(storyIds(container)).toHaveLength(5);
    expect(screen.getByRole("button", { name: "3 more in Alpha" })).toBeInTheDocument();
  });

  it("opens a section out in place, a batch for each press, loading the next page when it needs one", async () => {
    const { calls } = routes({ boot: library([45, 2]), counts: [45, 2] });
    const user = userEvent.setup();
    const { container } = go("/l/unread");
    await screen.findByText("Alpha story 1");
    const beta = storyIds(section(container, "Beta"));
    await user.click(screen.getByRole("button", { name: "42 more in Alpha" }));
    await waitFor(() => expect(storyIds(section(container, "Alpha"))).toHaveLength(23));
    // The first request returns 20, so the 23 shown needed a second page.
    expect(itemCalls(calls).filter((c) => c.url.searchParams.get("folder") === "10").map((c) => c.url.searchParams.get("cursor"))).toEqual([null, "c20"]);
    expect(storyIds(section(container, "Beta"))).toEqual(beta); // the next section moved down, its own rows did not change
    await user.click(await screen.findByRole("button", { name: "22 more in Alpha" }));
    await waitFor(() => expect(storyIds(section(container, "Alpha"))).toHaveLength(43));
    await user.click(await screen.findByRole("button", { name: "2 more in Alpha" }));
    await waitFor(() => expect(storyIds(section(container, "Alpha"))).toHaveLength(45));
    expect(screen.queryByRole("button", { name: /more in Alpha/ })).toBeNull();
  });

  it("asks for the first sections at open and four more each time the end of the page is reached", async () => {
    const counts = Array.from({ length: 10 }, () => 3);
    const { calls } = routes({ boot: library(counts), counts });
    const { container } = go("/l/unread");
    await waitFor(() => expect(headings(container)).toHaveLength(counts.length));
    const asked = itemCalls(calls).map((c) => c.url.searchParams.get("folder"));
    expect(asked).toHaveLength(counts.length);
    // In sidebar order: the first FIRST_SECTIONS, then STEP_SECTIONS at a time.
    expect(asked.slice(0, FIRST_SECTIONS)).toEqual(Array.from({ length: FIRST_SECTIONS }, (_, i) => String(10 + i)));
    expect(asked.slice(FIRST_SECTIONS, FIRST_SECTIONS + STEP_SECTIONS)).toEqual(Array.from({ length: STEP_SECTIONS }, (_, i) => String(10 + FIRST_SECTIONS + i)));
  });

  it("leaves out a folder with nothing unread, and keeps the order when the counts move", async () => {
    routes({ boot: library([2, 0, 3]), counts: [2, 0, 3] });
    const { container } = go("/l/unread");
    await screen.findByText("Alpha story 1");
    expect(headings(container)).toEqual(["Alpha", "Gamma"]);
  });

  it("Quiet Feeds First puts the folders that get fewer articles a day first, those with no pace last", async () => {
    updateDevicePrefs({ digestOrder: "quiet" });
    routes({ boot: library([3, 3, 3, 3], [9, 1, null, 1]), counts: [3, 3, 3, 3] });
    const { container } = go("/l/unread");
    await screen.findByText("Beta story 1");
    expect(headings(container)).toEqual(["Beta", "Delta", "Alpha", "Gamma"]);
  });

  it("makes a section of each feed when Sections is Feeds", async () => {
    updateDevicePrefs({ digestSections: "feed" });
    const { calls } = routes({ boot: library([3, 3]), counts: [3, 3] });
    const { container } = go("/l/unread");
    await screen.findByText("Beta story 1");
    expect(headings(container)).toEqual(["Alpha Feed", "Beta Feed"]);
    expect(itemCalls(calls).map((c) => c.url.searchParams.get("feed"))).toEqual(["20", "21"]);
  });

  it("shows a picture on the right of a row that has one when Pictures is on", async () => {
    routes({ boot: library([3]), counts: [3], over: (_n, k) => ({ image: k === 0 ? "/img/x.jpg" : null }) });
    const { container } = go("/l/unread");
    await screen.findByText("Alpha story 1");
    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(container.querySelector('[data-item-id="1000"] img')).not.toBeNull();
  });

  it("shows text only rows when Pictures is hidden", async () => {
    updateDevicePrefs({ listImages: false });
    routes({ boot: library([3]), counts: [3], over: () => ({ image: "/img/x.jpg" }) });
    const { container } = go("/l/unread");
    await screen.findByText("Alpha story 1");
    expect(container.querySelectorAll("img")).toHaveLength(0);
  });

  it("a section that fails says so and asks again with Retry, while the others show", async () => {
    const fail = new Set([1]);
    routes({ boot: library([3, 3, 3]), counts: [3, 3, 3], fail });
    const user = userEvent.setup();
    const { container } = go("/l/unread");
    await screen.findByText("Gamma story 1");
    expect(within(section(container, "Beta")).getByRole("alert")).toHaveTextContent("Couldn't load Beta.");
    expect(storyIds(section(container, "Alpha"))).toHaveLength(3);
    fail.clear();
    await user.click(within(section(container, "Beta")).getByRole("button", { name: "Retry" }));
    await screen.findByText("Beta story 1");
    expect(within(section(container, "Beta")).queryByRole("alert")).toBeNull();
    expect(headings(container)).toEqual(["Alpha", "Beta", "Gamma"]);
  });

  it("a search shows rows, not sections", async () => {
    routes({ boot: library([3]), counts: [3], extra: { "GET /api/saved-searches": () => json({ saved_searches: [] }), "GET /api/items": () => json(pageOf(articlesOf(0, 3))) } });
    const { container } = go("/search?q=story");
    await screen.findByText("Best matches first");
    expect(container.querySelector("[data-digest]")).toBeNull();
    expect(container.querySelectorAll("[data-index]").length).toBeGreaterThan(1);
  });

  it("passes axe", async () => {
    routes({ boot: library([8, 2]), counts: [8, 2], over: (_n, k) => ({ image: k === 0 ? "/img/x.jpg" : null }) });
    const { container } = go("/l/unread");
    await screen.findByText("Alpha story 1");
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe("Digest marking", () => {
  const bodies = (calls: { method: string; url: URL; init?: RequestInit }[]) =>
    calls.filter((c) => c.method === "POST" && c.url.pathname === "/api/items/mark-read").map((c) => JSON.parse(String(c.init?.body)));

  it("Mark below acts within the article's section, bounded by that section's as_of", async () => {
    const { calls } = routes({ boot: library([5, 5]), counts: [5, 5], asOf: (n) => String(900 + n), extra: { "POST /api/items/mark-read": () => json({ changed: ["2001", "2002", "2003", "2004"], restored: [] }) } });
    const user = userEvent.setup();
    const { container } = go("/l/unread");
    await screen.findByText("Beta story 1");
    fireEvent.contextMenu(within(container.querySelector<HTMLElement>('[data-item-id="2000"]')!).getByRole("link"), { button: 2 });
    await user.click(await screen.findByRole("menuitem", { name: "Mark below as read" }));
    await waitFor(() => expect(bodies(calls)).toHaveLength(1));
    const b = bodies(calls)[0];
    expect(b.scope).toMatchObject({ folder_id: "11", view: "unread" });
    expect(b.bound).toMatchObject({ side: "below", anchor: { id: "2000" } });
    expect(b.max_id).toBe("901");
    // Only that section's loaded articles below it are shown read; Alpha's are not touched.
    await waitFor(() => expect(container.querySelector('[data-item-id="2002"]')).toHaveAttribute("data-read"));
    expect(container.querySelector('[data-item-id="1002"]')).not.toHaveAttribute("data-read");
    expect(container.querySelector('[data-item-id="2000"]')).not.toHaveAttribute("data-read");
  });

  it("Mark above reaches the articles above it in its section only", async () => {
    const { calls } = routes({ boot: library([5, 5]), counts: [5, 5], extra: { "POST /api/items/mark-read": () => json({ changed: ["2000", "2001"], restored: [] }) } });
    const user = userEvent.setup();
    const { container } = go("/l/unread");
    await screen.findByText("Beta story 1");
    fireEvent.contextMenu(within(container.querySelector<HTMLElement>('[data-item-id="2002"]')!).getByRole("link"), { button: 2 });
    await user.click(await screen.findByRole("menuitem", { name: "Mark above as read" }));
    await waitFor(() => expect(bodies(calls)).toHaveLength(1));
    expect(bodies(calls)[0].bound).toMatchObject({ side: "above", anchor: { id: "2002" } });
    await waitFor(() => expect(container.querySelector('[data-item-id="2000"]')).toHaveAttribute("data-read"));
    expect(container.querySelector('[data-item-id="1000"]')).not.toHaveAttribute("data-read");
  });

  // Section n's articles have ids 1000 * (n + 1) + k, so a bound of 2500 sits between Beta's and Gamma's.
  const markAllRoutes = (fail: Set<string> = new Set()) =>
    routes({
      boot: library([3, 3, 3]),
      counts: [3, 3, 3],
      asOf: (n) => ["5000", "2500", "6000"][n],
      extra: {
        // The server marks what is in the request's list, up to its bound.
        "POST /api/items/mark-read": (_u, init) => {
          const body = JSON.parse(String(init?.body));
          if (body.read === false) return json({ changed: body.ids, restored: [] });
          const key = body.scope.folder_id ?? "all";
          if (fail.has(key)) return json({ error: "gone" }, 404);
          const sections = key === "all" ? [0, 1, 2] : [Number(key) - 10];
          const ids = sections.flatMap((n) => articlesOf(n, 3).map((c) => c.id)).filter((id) => !body.max_id || Number(id) <= Number(body.max_id));
          return json({ changed: ids, restored: [] });
        },
      },
    });
  const markAll = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole("button", { name: "List actions" }));
    await user.click(await screen.findByRole("menuitem", { name: /^Mark (all|everything)/ }));
    // Mark all always asks first, naming the reach.
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: /^Mark (all|everything)/ }));
  };
  const marks = (calls: { method: string; url: URL; init?: RequestInit }[], read = true) => bodies(calls).filter((b) => b.read === read);

  it("Mark all marks the whole list up to the oldest as_of, and each section whose own bound is newer up to that", async () => {
    const { calls } = markAllRoutes();
    const user = userEvent.setup();
    const { container } = go("/l/unread");
    await screen.findByText("Gamma story 1");
    await markAll(user);
    await waitFor(() => expect(marks(calls)).toHaveLength(3));
    expect(marks(calls).map((b) => [b.scope.folder_id ?? "all", b.max_id])).toEqual([["all", "2500"], ["10", "5000"], ["12", "6000"]]);
    // Gamma's articles, newer than the whole list's bound, are marked by Gamma's own request and stay marked.
    await waitFor(() => expect(container.querySelector('[data-item-id="3000"]')).toHaveAttribute("data-read"));
    await waitFor(() => expect(container.querySelectorAll("article[data-item-id]:not([data-read])")).toHaveLength(0));
  });

  it("is one undo group: one toast, one Undo that restores every section", async () => {
    const { calls } = markAllRoutes();
    const user = userEvent.setup();
    const { container } = go("/l/unread");
    await screen.findByText("Gamma story 1");
    await markAll(user);
    const toast = await screen.findByText("Marked 9 as read");
    expect(screen.getAllByRole("button", { name: "Undo" })).toHaveLength(1);
    expect(screen.getAllByText(/^Marked \d+ as read/)).toHaveLength(1);
    await user.click(within(toast.closest("[role=status]") as HTMLElement).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(marks(calls, false)).toHaveLength(1));
    expect([...marks(calls, false)[0].ids].sort()).toEqual([...articlesOf(0, 3), ...articlesOf(1, 3), ...articlesOf(2, 3)].map((c) => c.id).sort());
    await waitFor(() => expect(container.querySelectorAll("article[data-item-id][data-read]")).toHaveLength(0));
  });

  it("is undone by the Undo command too, for every section", async () => {
    const { calls } = markAllRoutes();
    const user = userEvent.setup();
    const { container } = go("/l/unread");
    await screen.findByText("Gamma story 1");
    await markAll(user);
    await screen.findByText("Marked 9 as read");
    await act(async () => void (await undoLast()));
    await waitFor(() => expect(marks(calls, false)).toHaveLength(1));
    await waitFor(() => expect(container.querySelectorAll("article[data-item-id][data-read]")).toHaveLength(0));
  });

  it("when one request fails only its articles go back, with one message", async () => {
    const { calls } = markAllRoutes(new Set(["12"]));
    const user = userEvent.setup();
    const { container } = go("/l/unread");
    await screen.findByText("Gamma story 1");
    await markAll(user);
    await waitFor(() => expect(marks(calls)).toHaveLength(3));
    await screen.findByText("Marked 6 as read");
    await waitFor(() => expect(container.querySelector('[data-item-id="3000"]')).not.toHaveAttribute("data-read"));
    expect(container.querySelector('[data-item-id="1000"]')).toHaveAttribute("data-read");
    expect(screen.getAllByRole("button", { name: "Undo" })).toHaveLength(1);
  });

  it("sends nothing when no section has loaded, since there is no bound, and says so", async () => {
    const announce = vi.spyOn(toasts, "announce");
    const { calls } = routes({ boot: library([3, 3]), counts: [3, 3], fail: new Set([0, 1]) });
    const user = userEvent.setup();
    go("/l/unread");
    await screen.findByText("Couldn't load articles");
    await markAll(user);
    await waitFor(() => expect(announce).toHaveBeenCalledWith("Nothing to mark yet, no section has loaded"));
    expect(marks(calls)).toHaveLength(0);
    announce.mockRestore();
  });});

describe("Digest keys", () => {
  it("the page is one Tab stop, and the arrow keys visit the articles and the More buttons in the order drawn", async () => {
    routes({ boot: library([6, 4]), counts: [6, 4] });
    const { container } = go("/l/unread");
    await screen.findByText("Beta story 1");
    const stops = [...container.querySelectorAll<HTMLElement>("article a")].filter((a) => a.tabIndex !== -1);
    expect(stops).toHaveLength(1);
    expect(stops[0]).toHaveTextContent("Alpha story 1");
    expect(container.querySelectorAll("button[tabindex='-1']").length).toBeGreaterThan(0); // the More buttons are not Tab stops
    const user = userEvent.setup();
    const link = (name: string) => screen.getByRole("link", { name: new RegExp(`^${name}`) });
    link("Alpha story 3").focus();
    await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(screen.getByRole("button", { name: "3 more in Alpha" })).toHaveFocus());
    await user.keyboard("{ArrowDown}");
    // Beta's heading has its Mark section read button, a stop between the sections like "N more".
    await waitFor(() => expect(screen.getByRole("button", { name: "Mark section read: Beta" })).toHaveFocus());
    await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(link("Beta story 1")).toHaveFocus());
    await user.keyboard("{ArrowUp}");
    await waitFor(() => expect(screen.getByRole("button", { name: "Mark section read: Beta" })).toHaveFocus());
    await user.keyboard("{ArrowUp}");
    await waitFor(() => expect(screen.getByRole("button", { name: "3 more in Alpha" })).toHaveFocus());
    await user.keyboard("{ArrowUp}");
    await waitFor(() => expect(link("Alpha story 3")).toHaveFocus());
    // Enter on the button opens the section out, and focus stays on the button.
    await user.keyboard("{ArrowDown}");
    const more = await screen.findByRole("button", { name: "3 more in Alpha" });
    await waitFor(() => expect(more).toHaveFocus());
    await user.keyboard("{Enter}");
    await waitFor(() => expect(storyIds(section(container, "Alpha"))).toHaveLength(6));
    // The button went with the press; focus goes to the first article it brought in, not to the page.
    await waitFor(() => expect(link("Alpha story 4")).toHaveFocus());
  });
});

describe("Digest article order", () => {
  it("Next and Previous follow the page: the sections in order, each article it shows", async () => {
    const boot = library([5, 2]);
    routes({
      boot,
      counts: [5, 2],
      extra: {
        "GET /api/status": () => json({ runs: [], inflight: 0, unread_total: 7 }),
        ...Object.fromEntries(
          [0, 1].flatMap((n) =>
            articlesOf(n, 5).flatMap((c) => [
              [`GET /api/items/${c.id}`, () => json(detail(1, { id: c.id, title: c.title }))],
              [`POST /api/items/${c.id}/open`, () => json({ session_key: "k", item: detail(1, { id: c.id, read: true }) })],
            ]),
          ),
        ),
      },
    });
    const user = userEvent.setup();
    // Opened from the list on a phone: the Digest shows Alpha's first three, then Beta's two.
    go("/l/unread");
    await screen.findByText("Beta story 1");
    await user.click(screen.getByRole("link", { name: /^Alpha story 3/ }));
    await screen.findByTestId("article-body");
    expect(window.location.pathname).toBe("/i/1002");
    await user.click(screen.getByRole("button", { name: "Next article" }));
    await waitFor(() => expect(window.location.pathname).toBe("/i/2000")); // not Alpha's fourth: it is not on the page
    await user.click(screen.getByRole("button", { name: "Previous article" }));
    await waitFor(() => expect(window.location.pathname).toBe("/i/1002"));
  });

  it("Next past the last section on the page says the next section could not be loaded, not that the list ended", async () => {
    // FIRST_SECTIONS sections are on the page; the one after them fails to load. The article is opened by its address, so
    // no list is mounted to ask for that section first: the reader's own Next does.
    const counts = Array.from({ length: FIRST_SECTIONS + 1 }, () => 3);
    const fail = new Set([FIRST_SECTIONS]);
    const { calls } = routes({
      boot: library(counts),
      counts,
      fail,
      extra: {
        "GET /api/status": () => json({ runs: [], inflight: 0, unread_total: 21 }),
        ...Object.fromEntries(
          [FIRST_SECTIONS - 1, FIRST_SECTIONS].flatMap((n) =>
            articlesOf(n, 3).flatMap((c) => [
              [`GET /api/items/${c.id}`, () => json(detail(1, { id: c.id, title: c.title }))],
              [`POST /api/items/${c.id}/open`, () => json({ session_key: "k", item: detail(1, { id: c.id, read: true }) })],
            ]),
          ),
        ),
      },
    });
    const user = userEvent.setup();
    const lastId = 1000 * FIRST_SECTIONS + 2; // the third story of the last section on the page
    const qc = makeQueryClient({ retry: false });
    go(`/i/${lastId}?from=unread`, qc);
    await screen.findByTestId("article-body");
    await waitFor(() => expect(itemCalls(calls)).toHaveLength(FIRST_SECTIONS)); // the page's sections, asked for by the reader's list
    await waitFor(() => expect(qc.isFetching()).toBe(0)); // and answered
    await user.click(screen.getByRole("button", { name: "Next article" }));
    expect((await screen.findAllByText(/Couldn.t load more articles/)).length).toBeGreaterThan(0);
    expect(screen.queryByText("End of list")).toBeNull();
    expect(window.location.pathname).toBe(`/i/${lastId}`);
    // The section loads on the next try, and Next goes on to its first story.
    fail.clear();
    await user.click(screen.getByRole("button", { name: "Next article" }));
    await waitFor(() => expect(window.location.pathname).toBe(`/i/${1000 * (FIRST_SECTIONS + 1)}`));
  });
});

describe("Digest settings in the Show and sort menu", () => {
  it("offers Order, Sections, Pictures and Rows per section for this device, and a choice changes the page", async () => {
    routes({ boot: library([3, 3], [5, 1]), counts: [3, 3] });
    const user = userEvent.setup();
    const { container } = go("/l/unread");
    await screen.findByText("Beta story 1");
    expect(headings(container)).toEqual(["Alpha", "Beta"]);
    await user.click(screen.getByRole("button", { name: /^Show and sort, Digest layout/ }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByText("Digest, for this device")).toBeInTheDocument();
    for (const name of ["Order of sections", "Sections", "Pictures", "Rows per section"]) expect(within(menu).getByRole("group", { name })).toBeInTheDocument();
    await user.click(within(menu).getByRole("menuitemradio", { name: /^Quiet Feeds First/ }));
    await waitFor(() => expect(headings(container)).toEqual(["Beta", "Alpha"]));
    await user.click(screen.getByRole("button", { name: /^Show and sort, Digest layout/ }));
    await user.click(await screen.findByRole("menuitemradio", { name: "5" }));
    expect(devicePrefsStore.get().digestRows).toBe(5);
  });

  it("is not in the menu of another layout", async () => {
    updateDevicePrefs({ layout: "compact" });
    routes({ boot: library([3]), counts: [3], extra: { "GET /api/items": () => json(pageOf(articlesOf(0, 3))) } });
    const user = userEvent.setup();
    go("/l/unread");
    await screen.findByText("Alpha story 1");
    await user.click(screen.getByRole("button", { name: /^Show and sort, Compact layout/ }));
    expect(screen.queryByText("Digest, for this device")).toBeNull();
  });
});

describe("Digest loading states", () => {
  it("keeps asking for sections when the first ones have nothing to show, so later ones are not left unloaded", async () => {
    const counts = [0, 0, 0, 0, 0, 0, 3, 3];
    // The bootstrap counts unread articles; a length filter shows none of them for the first six.
    routes({ boot: library([3, 3, 3, 3, 3, 3, 3, 3]), counts });
    const { container } = go("/l/unread");
    await screen.findByText("Eta story 1");
    expect(headings(container)).toEqual(["Eta", "Theta"]);
    expect(screen.queryByText(/nothing|caught up|no unread/i)).toBeNull();
  });

  it("a section that fails while the others are still loading does not replace the page with its error", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    routes({
      boot: library([3, 3]),
      counts: [3, 3],
      extra: {
        "GET /api/items": async (u) => {
          const n = u.searchParams.get("folder");
          if (n === "10") return json({ error: "gone" }, 404);
          if (n === "11") {
            await gate; // still out when the first section's error is drawn
            return json(pageOf(articlesOf(1, 3), null, "500"));
          }
          return json(pageOf([]));
        },
      },
    });
    const qc = makeQueryClient({ retry: false });
    const { container } = go("/l/unread", qc);
    // The first section has been refused and the second is the one request still out.
    await waitFor(() => expect(qc.getQueryCache().findAll({ predicate: (q) => q.state.status === "error" })).toHaveLength(1));
    await waitFor(() => expect(qc.isFetching()).toBe(1));
    expect(screen.queryByText("Couldn't load articles")).toBeNull();
    release();
    await screen.findByText("Beta story 1");
    expect(screen.queryByText("Couldn't load articles")).toBeNull();
    expect(within(section(container, "Alpha")).getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("when every section fails the page says so, and Try again asks again", async () => {
    const fail = new Set([0, 1]);
    const { calls } = routes({ boot: library([3, 3]), counts: [3, 3], fail });
    go("/l/unread");
    expect(await screen.findByText("Couldn't load articles")).toBeInTheDocument();
    const before = itemCalls(calls).length;
    fail.clear();
    await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Alpha story 1");
    expect(itemCalls(calls).length).toBeGreaterThan(before);
  });

  it("draws as many placeholder rows as the section will have, not more", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    routes({
      boot: library([9, 2]),
      counts: [9, 2],
      extra: {
        "GET /api/items": async (u) => {
          const n = u.searchParams.get("folder");
          if (!n) return json(pageOf([]));
          const i = Number(n) - 10;
          if (i === 1) await gate; // the second section is still out when the first is drawn
          return json(pageOf(articlesOf(i, [9, 2][i]!), null, "500"));
        },
      },
    });
    const { container } = go("/l/unread");
    await screen.findByText("Alpha story 1");
    // Beta has two articles, and rows is three: two placeholders.
    await waitFor(() => expect(container.querySelectorAll('[data-testid="digest-skeleton"]')).toHaveLength(1));
    expect(container.querySelector('[data-testid="digest-skeleton"]')!.children).toHaveLength(2);
    release();
    await screen.findByText("Beta story 1");
  });
});

describe("Digest focus after Retry", () => {
  it("a Retry that fails does not move focus when a later refetch succeeds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const fail = new Set([1]);
    const { calls } = routes({ boot: library([3, 3, 3]), counts: [3, 3, 3], fail });
    const user = userEvent.setup();
    const { container } = go("/l/unread");
    await screen.findByText("Alpha story 1");
    const retry = within(section(container, "Beta")).getByRole("button", { name: "Retry" });
    await user.click(retry); // fails again
    await waitFor(() => expect(itemCalls(calls).filter((c) => c.url.searchParams.get("folder") === "11").length).toBeGreaterThanOrEqual(2));
    await within(section(container, "Beta")).findByRole("button", { name: "Retry" });
    // The reader is elsewhere, and the section then loads on its own (a refetch, not a press).
    const elsewhere = within(section(container, "Alpha")).getAllByRole("link")[0]!;
    elsewhere.focus();
    fail.clear();
    // A reconnect is what refetches a failed section (the client's refetchOnReconnect): the manager must see offline, then online.
    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      await vi.advanceTimersByTimeAsync(50);
    });
    // The refetch did succeed: Beta has its stories, and the reader's focus stayed where it was.
    await screen.findByText("Beta story 1");
    expect(within(section(container, "Beta")).queryByRole("alert")).toBeNull();
    expect(document.activeElement).toBe(elsewhere);
  });
});

describe("Digest more counts", () => {
  it("counts what the section holds once it is all loaded, whatever the bootstrap said", async () => {
    routes({ boot: library([9]), counts: [5] });
    go("/l/unread");
    await screen.findByText("Alpha story 1");
    expect(screen.getByRole("button", { name: "2 more in Alpha" })).toBeInTheDocument();
  });

  it("keeps the count the page opened with when an article shown is read during the visit", async () => {
    routes({ boot: library([30]), counts: [30] });
    const { container } = go("/l/unread");
    await screen.findByText("Alpha story 1");
    expect(screen.getByRole("button", { name: "27 more in Alpha" })).toBeInTheDocument();
    fireEvent.click(within(container.querySelector<HTMLElement>('[data-item-id="1000"]')!).getByRole("link"));
    expect(screen.queryByRole("button", { name: "26 more in Alpha" })).toBeNull();
  });

  it("says More in, with no number, when a length filter makes the unread count the wrong count", async () => {
    routes({ boot: library([30]), counts: [30] });
    go("/l/unread?len=short");
    await screen.findByText("Alpha story 1");
    expect(screen.getByRole("button", { name: "More in Alpha" })).toBeInTheDocument();
  });
});

describe("Digest page memory", () => {
  it("a folder that had nothing unread when the page was left shows when the reader comes back after the cache is gone", async () => {
    routes({ boot: library([2, 0]), counts: [2, 3] });
    const first = go("/l/unread");
    await screen.findByText("Alpha story 1");
    expect(headings(first.container)).toEqual(["Alpha"]);
    first.unmount();
    // Beta gained articles while away; thirty minutes on, the page is a new one.
    routes({ boot: library([2, 3]), counts: [2, 3] });
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 31 * 60_000);
    const second = go("/l/unread");
    await screen.findByText("Beta story 1");
    expect(headings(second.container)).toEqual(["Alpha", "Beta"]);
  });

  it("stays the same page when the reader comes straight back", async () => {
    routes({ boot: library([2, 0]), counts: [2, 3] });
    const first = go("/l/unread");
    await screen.findByText("Alpha story 1");
    first.unmount();
    routes({ boot: library([2, 3]), counts: [2, 3] });
    const second = go("/l/unread");
    await screen.findByText("Alpha story 1");
    expect(headings(second.container)).toEqual(["Alpha"]);
  });

  describe("looking for a remembered place", () => {
    /** Twenty-two folders of three articles each (ids 1000 * (n + 1) + k, in the feed 20 + n). */
    const many = (over: Partial<Card> = {}) => {
      const folders = Array.from({ length: 22 }, (_, i) => ({ id: String(10 + i), name: "S" + i, position: i, is_default: i === 0, unread: 3 }));
      const feeds = folders.map((f, i) => ({ ...bootstrap.feeds![0]!, id: String(20 + i), folder_id: f.id, title: "F" + i, unread: 3 }));
      return { ...bootstrap, folders, feeds, counts: { unread: 66, starred: 0 }, ...over };
    };
    /** The sections asked for, and the reads of the one remembered article (`found`: null answers 404). */
    function open(path: string, found: Partial<ItemDetail> | null, extra: Parameters<typeof mockFetch>[0] = {}, id = "99999") {
      rememberListTop(path.slice(3), { id, y: 0 });
      // Nothing reaches the end of the page: only the place search asks for more sections.
      vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });
      const { calls } = mockFetch({
        "GET /api/bootstrap": () => json(many()),
        "GET /api/items": (u) => {
          const n = Number(u.searchParams.get("folder")) - 10;
          if (!(n >= 0)) return json(pageOf([]));
          const items = Array.from({ length: 3 }, (_, k) => card(1, { id: String(1000 * (n + 1) + k), feed_id: String(20 + n), title: "s" + n + "-" + k }));
          return json(pageOf(items, null, "500"));
        },
        "GET /api/items/99999": () => (found ? json(detail(1, { id: "99999", ...found })) : json({ error: "gone" }, 404)),
        "GET /api/settings": () => json({ settings: [], values: {} }),
        ...extra,
      });
      go(path);
      return calls;
    }
    const read = (calls: { method: string; url: URL }[]) => calls.filter((c) => c.url.pathname === "/api/items/99999").length;
    const asked = (calls: { method: string; url: URL }[]) => new Set(itemCalls(calls).map((c) => c.url.searchParams.get("folder"))).size;

    it("loads no more sections when the remembered article was read since", async () => {
      const calls = open("/l/unread", { feed_id: "27", read: true });
      await waitFor(() => expect(listPlace("unread")).toBeNull());
      expect(read(calls)).toBeGreaterThan(0);
      expect(asked(calls)).toBe(FIRST_SECTIONS);
    });

    it("loads no more sections when the remembered article is gone", async () => {
      const calls = open("/l/unread", null);
      await waitFor(() => expect(listPlace("unread")).toBeNull());
      expect(read(calls)).toBeGreaterThan(0);
      expect(asked(calls)).toBe(FIRST_SECTIONS);
    });

    it("stops at the step that holds the section of an unread article that its section does not show", async () => {
      const calls = open("/l/unread", { feed_id: "28", read: false });
      await waitFor(() => expect(listPlace("unread")).toBeNull());
      expect(read(calls)).toBeGreaterThan(0);
      expect(asked(calls)).toBe(FIRST_SECTIONS + STEP_SECTIONS);
    });

    it("finds an unread article in a later section and loads no section past the step that holds it", async () => {
      const calls = open("/l/unread", null, { "GET /api/items/8001": () => json(detail(1, { id: "8001", feed_id: "27", read: false })) }, "8001");
      await waitFor(() => expect(document.querySelector('[data-item-id="8001"]')).not.toBeNull());
      // Two frames on, the list has come to rest there: found, not given up on.
      await act(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))));
      expect(listPlace("unread")?.id).toBe("8001");
      expect(asked(calls)).toBe(FIRST_SECTIONS + STEP_SECTIONS);
    });

    it("keeps the place and loads no more sections when the article cannot be read now (offline, a server error)", async () => {
      const calls = open("/l/unread", null, { "GET /api/items/99999": () => json({ error: "down" }, 500) });
      await waitFor(() => expect(read(calls)).toBeGreaterThan(1));
      await act(async () => {});
      expect(listPlace("unread")?.id).toBe("99999");
      expect(asked(calls)).toBe(FIRST_SECTIONS);
    });

    it("still brings in new articles by itself when the remembered article cannot be read now", async () => {
      let arrived = false;
      const items = (u: URL) => {
        const n = Number(u.searchParams.get("folder")) - 10;
        if (!(n >= 0)) return json(pageOf([]));
        return json(pageOf(Array.from({ length: 3 }, (_, k) => card(1, { id: arrived && n === 0 && k === 0 ? "88888" : String(1000 * (n + 1) + k), feed_id: String(20 + n), title: arrived && n === 0 && k === 0 ? "Just in" : "s" + n + "-" + k })), null, "500"));
      };
      const calls = open("/l/unread", null, { "GET /api/items": items, "GET /api/items/99999": () => json({ error: "down" }, 500) });
      await waitFor(() => expect(read(calls)).toBeGreaterThan(1));
      await screen.findByText("s0-0");
      arrived = true;
      act(() => void liveStore.set((s) => reduceEvent(s, { type: "fetch.done", data: { feed_id: "20", run_ids: [], outcome: "ok", new_items: 1, new_item_ids: ["88888"], trigger: "scheduled" } })));
      await screen.findByText("Just in", undefined, { timeout: 6000 });
    }, 15_000);

    it("loads sections up to the read article in All, where a read article still shows", async () => {
      const calls = open("/l/all", { feed_id: "28", read: true });
      await waitFor(() => expect(listPlace("all")).toBeNull());
      expect(read(calls)).toBeGreaterThan(0);
      expect(asked(calls)).toBe(FIRST_SECTIONS + STEP_SECTIONS);
    });

    it("loads no more sections for an article of a feed that no section lists (an archive feed)", async () => {
      const archive = { ...bootstrap.feeds![0]!, id: "90", folder_id: "10", title: "Archive", unread: 1, is_archive: true };
      const boot = many();
      const calls = open("/l/unread", { feed_id: "90", read: false }, { "GET /api/bootstrap": () => json({ ...boot, feeds: [...boot.feeds!, archive] }) });
      await waitFor(() => expect(listPlace("unread")).toBeNull());
      expect(read(calls)).toBeGreaterThan(0);
      expect(asked(calls)).toBe(FIRST_SECTIONS);
    });

    it("does not read the article in Reading time, which has every section at once", async () => {
      updateDevicePrefs({ digestSections: "length" });
      const calls = open("/l/unread", { feed_id: "27", read: true });
      await waitFor(() => expect(listPlace("unread")).toBeNull());
      expect(read(calls)).toBe(0);
    });
  });
});

describe("mark as read while scrolling in the Digest", () => {
  const observers = new Set<{ fire: () => void }>();
  beforeEach(() => {
    updatePrefs({ markReadOnScroll: true });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const all = [...document.querySelectorAll("article[data-item-id]")];
      const i = all.indexOf(this);
      const list = document.querySelector<HTMLElement>('[data-testid="list-scroll"]');
      const scroll = list?.scrollTop ?? 0;
      const pages = this instanceof HTMLElement && this.hasAttribute("data-page-box");
      const top = i < 0 ? (pages ? -scroll : 0) : i * 100 - scroll;
      const bottom = i < 0 ? (pages ? top + all.length * 100 : 800) : top + 100;
      return { x: 0, y: top, top, bottom, left: 0, right: 375, width: 375, height: bottom - top, toJSON() {} } as DOMRect;
    });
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

  it("marks the articles that were shown and scrolled above the top, in the order drawn, and no others", async () => {
    const counts = [3, 3, 3, 3];
    const { calls } = routes({ boot: library(counts), counts });
    const { container } = go("/l/unread");
    await screen.findByText("Delta story 1");
    const order = storyIds(container);
    expect(order).toHaveLength(12);
    act(() => observers.forEach((o) => o.fire()));
    // Straight down 650 px: the first six articles are above the top, the first eight were on screen.
    act(() => {
      const scroller = screen.getByTestId("list-scroll");
      scroller.scrollTop = 650;
      scroller.dispatchEvent(new Event("scroll"));
    });
    const marks = () => calls.filter((c) => c.method === "POST" && c.url.pathname === "/api/items/mark-read");
    await waitFor(() => expect(marks()).toHaveLength(1), { timeout: 3000 });
    const body = JSON.parse(String(marks()[0]!.init?.body));
    expect(body.reason).toBe("scroll");
    expect(new Set(body.ids)).toEqual(new Set(order.slice(0, 6)));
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

describe("articles that arrive while the Digest is open (#966)", () => {
  const done = (feed: string, id: string, trigger = "scheduled") =>
    act(() => void liveStore.set((s) => reduceEvent(s, { type: "fetch.done", data: { feed_id: feed, run_ids: [], outcome: "ok", new_items: 1, new_item_ids: [id], trigger } })));
  const title = () => document.querySelector<HTMLButtonElement>("[data-title-target] button")!;
  const count = () => document.getElementById("list-arrivals")!.textContent;
  // The frames too: jsdom times them with setTimeout, and one still to come when the clock is put back would be the last.
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"], shouldAdvanceTime: true }));
  const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  const scrollTo = (top: number) => {
    const el = screen.getByTestId("list-scroll");
    Object.defineProperty(el, "scrollTop", { configurable: true, writable: true, value: top });
    act(() => void el.dispatchEvent(new Event("scroll")));
  };
  /** Two folders; `arrive()` puts a new article at the head of the first. */
  function twoFolders() {
    let arrived = false;
    const fetched = routes({ boot: library([3, 3]), counts: [3, 3], over: (n, k) => (arrived && n === 0 && k === 0 ? { id: "999999", title: "Alpha newest" } : {}) });
    return { ...fetched, arrive: () => void (arrived = true) };
  }

  it.each(["scheduled", "import"])("at its top and idle, loads them with no prompt and not a word aloud (%s)", async (trigger) => {
    const say = vi.spyOn(toasts, "announce");
    const { arrive } = twoFolders();
    go("/l/unread");
    await screen.findByText("Alpha story 1");
    arrive();
    done("20", "999999", trigger);
    await screen.findByText("Alpha newest");
    await waitFor(() => expect(liveStore.get().pendingByFeed).toEqual({}));
    expect(count()).toBe("");
    expect(say).not.toHaveBeenCalledWith("List updated");
  });

  it("scrolled down, says how many wait on the title bar and leaves every card where it is until the title is pressed", async () => {
    const say = vi.spyOn(toasts, "announce");
    const { calls, arrive } = twoFolders();
    const { container } = go("/l/unread");
    await screen.findByText("Alpha story 1");
    scrollTo(900);
    const shown = storyIds(container);
    const before = itemCalls(calls).length;
    arrive();
    done("20", "999999");
    await waitFor(() => expect(count()).toBe("1 new"));
    await wait(500);
    expect(storyIds(container)).toEqual(shown);
    // One look at each section it had asked for, and no more.
    expect(itemCalls(calls)).toHaveLength(before * 2);
    expect(say).not.toHaveBeenCalled();
    await userEvent.setup().click(title());
    await screen.findByText("Alpha newest");
    await waitFor(() => expect(count()).toBe(""));
    expect(say).toHaveBeenCalledWith("List updated");
  });

  /**
   * Three folders, the reader on the second: the first section is above the view, the third below it. `arrive` adds
   * articles, each to a folder and published `at` seconds after the newest the page began with.
   */
  function readingTheSecond(counts = [3, 3, 3]) {
    const added: { n: number; id: string; at: number }[] = [];
    const fetched = routes({
      boot: library(counts),
      counts,
      extra: {
        "GET /api/items": (u) => {
          const folder = u.searchParams.get("folder");
          const asked = folder ? [Number(folder) - 10] : [0, 1, 2]; // no folder: the list as a run of rows
          if (asked.some((n) => n < 0 || n > 2)) return json(pageOf([]));
          const extra = added.filter((a) => asked.includes(a.n)).map((a) => ({ ...articlesOf(a.n, 1)[0]!, id: a.id, title: `Arrival ${a.id}`, published_at: BASE + a.at, sort_at: BASE + a.at }));
          const all = [...extra, ...asked.flatMap((n) => articlesOf(n, counts[n]!))].sort((a, b) => b.sort_at - a.sort_at);
          const limit = Number(u.searchParams.get("limit") ?? 50);
          const from = Number(u.searchParams.get("cursor")?.slice(1) ?? 0);
          return json(pageOf(all.slice(from, from + limit), from + limit < all.length ? `c${from + limit}` : null, "900000"));
        },
      },
    });
    const real = Element.prototype.getBoundingClientRect;
    const box = (top: number) => ({ x: 0, y: top, left: 0, right: 400, width: 400, height: 100, top, bottom: top + 100, toJSON: () => ({}) }) as DOMRect;
    /** Lays the page out with story `first` of the second section at the top of the view (or its first one). */
    const view = (on: boolean, first = "2000") =>
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
        if (!on) return real.call(this);
        if ((this as HTMLElement).dataset.testid === "list-scroll") return { ...box(0), height: 800, bottom: 800 };
        const id = (this as HTMLElement).dataset.itemId;
        if (!id) return real.call(this);
        if (id.length !== 4) return box(2000);
        return box(Number(id) < Number(first) ? -500 : id.startsWith("2") ? 10 : 2000);
      });
    return { ...fetched, view, arrive: (n: number, id: string, at: number) => void added.push({ n, id, at }) };
  }
  /** A look has read each of the three sections again since `before` requests: the count after it is the look's. */
  const looked = (calls: { method: string; url: URL }[], before: number) => waitFor(() => expect(itemCalls(calls).length).toBeGreaterThanOrEqual(before + 3), { timeout: 3000 });

  it("counts only what would land above the section and story the reader is on", async () => {
    const { view, arrive } = readingTheSecond();
    go("/l/unread");
    await screen.findByText("Gamma story 1");
    view(true);
    scrollTo(900);
    arrive(0, "999990", 10); // above the reader's section
    arrive(1, "999991", -5400); // in their section, published before the story they are on
    arrive(2, "999992", 10); // newer than anything, in a section below
    done("20", "999990");
    done("21", "999991");
    done("22", "999992");
    await waitFor(() => expect(count()).toBe("1 new"));
    await wait(500);
    expect(count()).toBe("1 new");
  });

  it("counts a back-dated story that lands past the rows a section above draws: the title brings it into the page", async () => {
    const { view, arrive } = readingTheSecond();
    go("/l/unread");
    await screen.findByText("Gamma story 1");
    view(true);
    scrollTo(900);
    arrive(0, "999990", -90000); // in the section above, older than all three stories it draws
    done("20", "999990");
    await waitFor(() => expect(count()).toBe("1 new"));
  });

  it("asks the server for no bootstrap on a look that only counts what arrived", async () => {
    const { calls, view, arrive } = readingTheSecond();
    go("/l/unread");
    await screen.findByText("Gamma story 1");
    view(true);
    scrollTo(900);
    arrive(0, "999990", 10);
    done("20", "999990");
    await waitFor(() => expect(count()).toBe("1 new"));
    expect(calls.filter((c) => c.url.pathname === "/api/bootstrap" && new Headers(c.init?.headers).has("X-Kipple-Fresh"))).toEqual([]);
  });

  it("goes by where the reader is now: a story that came after the look is still in its own section", async () => {
    const { calls, view, arrive } = readingTheSecond([3, 25, 3]);
    go("/l/unread");
    await screen.findByText("Gamma story 1");
    view(true);
    scrollTo(900);
    const before = itemCalls(calls).length;
    arrive(2, "999992", 10); // below the reader
    done("22", "999992");
    await looked(calls, before);
    await wait(300);
    expect(count()).toBe("");
    await userEvent.setup().click(screen.getByRole("button", { name: "22 more in Beta" }));
    await screen.findByText("Beta story 23");
    view(true, "2022"); // the reader is on a story that was not on the page at the look
    scrollTo(901);
    await wait(400);
    expect(count()).toBe("");
  });

  it("says there may be more when a section above's read ends on a new one with more after it", async () => {
    const { view, arrive } = readingTheSecond();
    go("/l/unread");
    await screen.findByText("Gamma story 1");
    view(true);
    scrollTo(900);
    const ids = Array.from({ length: 21 }, (_, i) => String(999970 + i));
    ids.forEach((id, i) => arrive(0, id, 10 + i));
    ids.forEach((id) => done("20", id));
    await waitFor(() => expect(count()).toBe("20+ new"));
  });

  it.each([
    ["newer than everything", [10, 11, 12]],
    ["published over the past days", [10, -7200, -90000]],
  ])("counts each of three articles one fetch brings to a section above, %s", async (_, ats) => {
    const { view, arrive } = readingTheSecond();
    go("/l/unread");
    await screen.findByText("Gamma story 1");
    view(true);
    scrollTo(900);
    const ids = ["999991", "999992", "999993"];
    ids.forEach((id, i) => arrive(0, id, ats[i]!));
    act(() => void liveStore.set((s) => reduceEvent(s, { type: "fetch.done", data: { feed_id: "20", run_ids: [], outcome: "ok", new_items: 3, new_item_ids: ids, trigger: "scheduled" } })));
    await waitFor(() => expect(count()).toBe("3 new"));
    await wait(500);
    expect(count()).toBe("3 new");
  });

  it("drops what a look in rows found when the page becomes a Digest under the reader", { timeout: 20_000 }, async () => {
    const { view, arrive } = readingTheSecond();
    go("/l/unread");
    await screen.findByText("Gamma story 1");
    act(() => updateDevicePrefs({ layout: "magazine" })); // Editorial, a run of rows
    await screen.findByTestId("list-scroll");
    await wait(300);
    view(true);
    scrollTo(900);
    arrive(2, "999992", 10); // newer than everything by date; in the Digest, below the second section
    done("22", "999992");
    await waitFor(() => expect(count()).toBe("1 new"));
    act(() => updateDevicePrefs({ layout: "digest" }));
    await screen.findByText("Gamma story 1");
    scrollTo(900);
    await wait(500);
    expect(count()).toBe("");
  });

  it("counts nothing for what lands below the reader, and still loads it once they are back at the top", async () => {
    const { calls, view, arrive } = readingTheSecond();
    go("/l/unread");
    await screen.findByText("Gamma story 1");
    const spy = view(true);
    scrollTo(900);
    const before = itemCalls(calls).length;
    arrive(2, "999992", 10);
    done("22", "999992");
    await looked(calls, before);
    await wait(300);
    expect(count()).toBe("");
    expect(screen.queryByText("Arrival 999992")).toBeNull();
    spy.mockRestore();
    scrollTo(0);
    await screen.findByText("Arrival 999992");
    await waitFor(() => expect(liveStore.get().pendingByFeed).toEqual({}));
  });

  it("keeps its place after a short absence, and returns to the top with what arrived after five minutes or more (#965)", async () => {
    const { arrive } = twoFolders();
    go("/l/unread");
    await screen.findByText("Alpha story 1");
    scrollTo(900);
    const scroll = vi.spyOn(screen.getByTestId("list-scroll"), "scrollTo");
    arrive();
    hiddenFor(AWAY_MS - 1000);
    await wait(500);
    expect(scroll).not.toHaveBeenCalledWith(expect.objectContaining({ top: 0 }));
    expect(screen.queryByText("Alpha newest")).toBeNull();
    hiddenFor(AWAY_MS);
    await screen.findByText("Alpha newest");
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ top: 0 }));
  });

  it.each([
    ["an empty page shows a folder that gained unread articles while hidden", [0, 0], [2, 0], ["Alpha"]],
    ["a folder that had none when the page opened is on the new page", [2, 0], [2, 3], ["Alpha", "Beta"]],
  ])("after five minutes away, plans the new page from the server's counts now: %s", async (_, start, now, after) => {
    const counts = [...start];
    let boot = library(counts);
    routes({ boot, counts, extra: { "GET /api/bootstrap": () => json(boot) } });
    const { container } = go("/l/unread");
    await waitFor(() => expect(container.querySelector("[data-testid=list-scroll], [role=status]")).not.toBeNull());
    await wait(300);
    // A resync while the tab was hidden: the server now counts unread articles where the page had none.
    counts.splice(0, counts.length, ...now);
    boot = library(now);
    hiddenFor(AWAY_MS);
    await waitFor(() => expect(headings(container)).toEqual(after));
  });

  it("after five minutes away, plans the new page from the server's answer even when a status patch lands in the cache during the read", async () => {
    const counts = [0, 0];
    let boot = library(counts);
    window.history.replaceState({ idx: 0 }, "", "/l/unread");
    const qc = makeQueryClient({ retry: false });
    routes({
      boot,
      counts,
      extra: {
        "GET /api/bootstrap": (_u, init) => {
          // A status poll's patch of the cached bootstrap, after the away read began and before its answer is back.
          if (new Headers(init?.headers).has("X-Kipple-Fresh")) qc.setQueryData<Bootstrap>(keys.bootstrap, (b) => b && { ...b });
          return json(boot);
        },
      },
    });
    const { container } = render(<App client={qc} />);
    await waitFor(() => expect(container.querySelector("[data-testid=list-scroll], [role=status]")).not.toBeNull());
    await wait(300);
    counts.splice(0, 2, 2, 0);
    boot = library(counts);
    hiddenFor(AWAY_MS);
    await waitFor(() => expect(headings(container)).toEqual(["Alpha"]));
  });

  it("after five minutes away, plans the new page from the server's counts when changes still waiting show the folder as having none", async () => {
    const counts = [0, 0];
    let boot = library(counts);
    window.history.replaceState({ idx: 0 }, "", "/l/unread");
    const qc = makeQueryClient({ retry: false });
    routes({ boot, counts, extra: { "GET /api/bootstrap": () => json(boot) } });
    const { container } = render(<App client={qc} />);
    await waitFor(() => expect(container.querySelector("[data-testid=list-scroll], [role=status]")).not.toBeNull());
    await wait(300);
    // A change is waiting to be sent, so the answer takes the counts the page shows (none) over the server's.
    await queueStar("1000", true);
    counts.splice(0, 2, 2, 0);
    boot = library(counts);
    hiddenFor(AWAY_MS);
    await waitFor(() => expect(headings(container)).toEqual(["Alpha"]));
    // The section's own count is the server's, not the zero the waiting change left on the page.
    expect(await screen.findByRole("heading", { name: "Alpha, 2 unread" })).toBeInTheDocument();
  });

  it.each([
    ["asks for the bootstrap once more when a counts patch landed in the cache during the read", true, 1],
    ["asks for no other bootstrap when nothing landed in the cache during the read", false, 0],
  ])("after five minutes away, %s", async (_, patch, more) => {
    const counts = [0, 0];
    let boot = library(counts);
    window.history.replaceState({ idx: 0 }, "", "/l/unread");
    const qc = makeQueryClient({ retry: false });
    const { calls } = routes({
      boot,
      counts,
      extra: {
        "GET /api/bootstrap": (_u, init) => {
          // A counts event's patch of the cached bootstrap, after the away read began and before its answer is back.
          if (patch && new Headers(init?.headers).has("X-Kipple-Fresh")) qc.setQueryData<Bootstrap>(keys.bootstrap, (b) => b && { ...b, counts: { ...b.counts, unread: 1 } });
          return json(boot);
        },
      },
    });
    const plain = () => calls.filter((c) => c.url.pathname === "/api/bootstrap" && !new Headers(c.init?.headers).has("X-Kipple-Fresh")).length;
    const { container } = render(<App client={qc} />);
    await waitFor(() => expect(container.querySelector("[data-testid=list-scroll], [role=status]")).not.toBeNull());
    await wait(300);
    const before = plain();
    counts.splice(0, 2, 2, 0);
    boot = library(counts);
    hiddenFor(AWAY_MS);
    await waitFor(() => expect(headings(container)).toEqual(["Alpha"]));
    await wait(300);
    expect(plain() - before).toBe(more);
  });

  it("goes to the top at once on each press of the title during a read", async () => {
    let hold: Promise<void> | null = null;
    let release: () => void = () => undefined;
    let arrived = false;
    mockFetch({
      "GET /api/bootstrap": () => json(library([3, 3])),
      "GET /api/items": async (u) => {
        const folder = u.searchParams.get("folder");
        if (!folder) return json(pageOf([]));
        const n = Number(folder) - 10;
        const body = pageOf(articlesOf(n, 3, (k) => (arrived && n === 0 && k === 0 ? { id: "999999", title: "Alpha newest" } : {})), null, "900000");
        if (hold) await hold;
        return json(body);
      },
      "GET /api/settings": () => json({ settings: [], values: {} }),
    });
    go("/l/unread");
    await screen.findByText("Alpha story 1");
    scrollTo(900);
    hold = new Promise<void>((r) => (release = r));
    arrived = true;
    done("20", "999999");
    await wait(700);
    const scroll = vi.spyOn(screen.getByTestId("list-scroll"), "scrollTo");
    const user = userEvent.setup();
    await user.click(title());
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ top: 0 }));
    expect(count()).toBe("Loading…");
    scroll.mockClear();
    await user.click(title());
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ top: 0 }));
    hold = null;
    release();
    await screen.findByText("Alpha newest");
  });

  it("scrolled back to its top, loads what waited without a press", async () => {
    const { arrive } = twoFolders();
    go("/l/unread");
    await screen.findByText("Alpha story 1");
    scrollTo(900);
    arrive();
    done("20", "999999");
    await waitFor(() => expect(count()).toBe("1 new"));
    scrollTo(0);
    await screen.findByText("Alpha newest");
    await waitFor(() => expect(count()).toBe(""));
  });

  it("leaves nothing counted for a section it has not asked for yet: that one is read fresh when reached", async () => {
    // The page's end is never in sight here, so only the first sections are asked for.
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const counts = Array.from({ length: FIRST_SECTIONS + 2 }, () => 3);
    const { calls } = routes({ boot: library(counts), counts });
    go("/l/unread");
    await screen.findByText("Alpha story 1");
    await wait(500);
    expect(itemCalls(calls)).toHaveLength(FIRST_SECTIONS);
    done(String(20 + FIRST_SECTIONS + 1), "999993");
    await waitFor(() => expect(liveStore.get().pendingByFeed).toEqual({}));
    expect(count()).toBe("");
  });

  it("takes in a section that had nothing unread when an article arrives in it, before the counts say so, and does not read again after", async () => {
    // The last folder has nothing unread, so the page draws no section for its feed. The bootstrap never moves here:
    // the counts come after the page is made again.
    const counts = [3, 3, 3, 0];
    let arrived = false;
    const { calls } = routes({ boot: library(counts), counts, extra: { "GET /api/items": (u) => json(pageOf(arrived && u.searchParams.get("folder") === "13" ? [{ ...articlesOf(3, 1)[0]!, id: "999992", title: "Delta newest" }] : u.searchParams.has("folder") ? articlesOf(Number(u.searchParams.get("folder")) - 10, 3) : [], null, "900000")) } });
    go("/l/unread");
    await screen.findByText("Alpha story 1");
    arrived = true;
    act(() => {
      done("20", "999991");
      done("23", "999992");
    });
    await screen.findByText("Delta newest");
    await waitFor(() => expect(liveStore.get().pendingByFeed).toEqual({}));
    await wait(500);
    const after = itemCalls(calls).length;
    scrollTo(0);
    await wait(500);
    expect(itemCalls(calls)).toHaveLength(after);
  });

  it("loads the sections asked for while a look was out, once the look has made the page again", async () => {
    const ends: ((e: { isIntersecting: boolean }[]) => void)[] = [];
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: (e: { isIntersecting: boolean }[]) => void) {
          ends.push(cb);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      },
    );
    const counts = Array.from({ length: FIRST_SECTIONS + STEP_SECTIONS }, () => 3);
    let hold: Promise<void> | null = null;
    let release: () => void = () => undefined;
    let arrived = false;
    const { calls } = routes({
      boot: library(counts),
      counts,
      extra: {
        "GET /api/items": async (u) => {
          const n = Number(u.searchParams.get("folder")) - 10;
          if (!(n >= 0)) return json(pageOf([]));
          const body = pageOf(articlesOf(n, 3, (k) => (arrived && n === 0 && k === 0 ? { id: "999999", title: "Alpha newest" } : {})), null, "900000");
          if (hold && n < FIRST_SECTIONS) await hold;
          return json(body);
        },
      },
    });
    go("/l/unread");
    await screen.findByText("Alpha story 1");
    await wait(300);
    expect(itemCalls(calls)).toHaveLength(FIRST_SECTIONS);
    hold = new Promise<void>((r) => (release = r));
    arrived = true;
    const before = itemCalls(calls).length;
    done("20", "999999");
    // The look is out: it has asked again for each section the page had.
    await waitFor(() => expect(itemCalls(calls).length).toBe(before + FIRST_SECTIONS), { timeout: 3000 });
    act(() => ends.forEach((cb) => cb([{ isIntersecting: true }])));
    await screen.findByText(`${NAMES[FIRST_SECTIONS + STEP_SECTIONS - 1]} story 1`);
    hold = null;
    release();
    await screen.findByText("Alpha newest");
    for (let n = FIRST_SECTIONS; n < FIRST_SECTIONS + STEP_SECTIONS; n++) await screen.findByText(`${NAMES[n]} story 1`, undefined, { timeout: 3000 });
  });

  describe("the end of the page, as the browser reports it", () => {
    type Look = { isIntersecting: boolean };
    /**
     * The page with STEP_SECTIONS more than it opens with, and an observer that works as the browser's does: a first
     * look soon after it starts (`inReach`), later ones when `report` says, none once it is disconnected.
     */
    const open = (inReach: () => boolean, item?: (n: number) => Promise<void> | undefined) => {
      const live = new Set<(looks: Look[]) => void>();
      vi.stubGlobal(
        "IntersectionObserver",
        class {
          constructor(private cb: (looks: Look[]) => void) {}
          observe() {
            live.add(this.cb);
            setTimeout(() => live.has(this.cb) && act(() => this.cb([{ isIntersecting: inReach() }])), 0);
          }
          unobserve() {}
          disconnect() {
            live.delete(this.cb);
          }
          takeRecords() {
            return [];
          }
        },
      );
      const counts = Array.from({ length: FIRST_SECTIONS + STEP_SECTIONS }, () => 3);
      const { calls } = routes({
        boot: library(counts),
        counts,
        extra: {
          "GET /api/items": async (u) => {
            const n = Number(u.searchParams.get("folder")) - 10;
            if (!(n >= 0)) return json(pageOf([]));
            await item?.(n);
            return json(pageOf(articlesOf(n, 3), null, "900000"));
          },
        },
      });
      go("/l/unread");
      return { report: (...looks: boolean[]) => act(() => live.forEach((cb) => cb(looks.map((isIntersecting) => ({ isIntersecting }))))), asked: () => itemCalls(calls).length };
    };
    const lastOfFirst = `${NAMES[FIRST_SECTIONS - 1]} story 1`;

    it("goes by the newest of several looks: one that has left the reach loads nothing more", async () => {
      const { report, asked } = open(() => false);
      await screen.findByText(lastOfFirst);
      await wait(100);
      report(true, false);
      await wait(500);
      expect(asked()).toBe(FIRST_SECTIONS);
    });

    it("goes by the newest of several looks: one that has come into reach loads the next sections", async () => {
      const { report, asked } = open(() => false);
      await screen.findByText(lastOfFirst);
      await wait(100);
      report(false, true);
      await waitFor(() => expect(asked()).toBe(FIRST_SECTIONS + STEP_SECTIONS));
    });

    it("loads nothing more when the end was in reach only while the sections were on their way", async () => {
      let release: () => void = () => undefined;
      const held = new Promise<void>((r) => (release = r));
      // In reach until the last of the first sections is drawn, which pushes the end down.
      const { asked } = open(() => !screen.queryByText(lastOfFirst), (n) => (n === FIRST_SECTIONS - 1 ? held : undefined));
      await screen.findByText("Alpha story 1");
      await wait(100);
      release();
      await screen.findByText(lastOfFirst);
      await wait(500);
      expect(asked()).toBe(FIRST_SECTIONS);
    });

    it("goes on by itself while the end stays in reach after a batch", async () => {
      const { asked } = open(() => true);
      await waitFor(() => expect(asked()).toBe(FIRST_SECTIONS + STEP_SECTIONS));
      await screen.findByText(`${NAMES[FIRST_SECTIONS + STEP_SECTIONS - 1]} story 1`);
    });
  });

  it("fills a page that had nothing unread when an article arrives, before the counts say so", async () => {
    const counts = [0, 0];
    let arrived = false;
    routes({ boot: library(counts), counts, extra: { "GET /api/items": (u) => json(pageOf(arrived && u.searchParams.get("folder") === "10" ? [{ ...articlesOf(0, 1)[0]!, id: "999999", title: "Alpha newest" }] : [], null, "900000")) } });
    go("/l/unread");
    await screen.findByText(/caught up/i);
    arrived = true;
    done("20", "999999");
    await screen.findByText("Alpha newest");
    await waitFor(() => expect(liveStore.get().pendingByFeed).toEqual({}));
  });

  it.each([
    ["were read in their own feed's list", ["999991", "999992"]],
    ["were marked read on arrival by a filter", ["999991"]],
  ])("clears what waited for a feed with nothing unread when the articles that arrived %s", async (_how, ids) => {
    // The articles arrived while the Digest was not open; none of them is unread now.
    const counts = [0, 0];
    const { calls } = routes({ boot: library(counts), counts });
    for (const id of ids) done("21", id);
    go("/l/unread");
    await waitFor(() => expect(liveStore.get().pendingByFeed).toEqual({}), { timeout: 3000 });
    expect(await screen.findByText("No unread articles.")).toBeTruthy();
    await wait(500);
    const after = itemCalls(calls).length;
    title().click();
    await wait(500);
    expect(itemCalls(calls)).toHaveLength(after);
  });

  it("clears what waited for a feed with no section once the reader read it elsewhere and came back, and a tap then reads nothing more", async () => {
    const counts = [3, 0];
    const { calls } = routes({ boot: library(counts), counts });
    go("/l/unread");
    await screen.findByText("Alpha story 1");
    scrollTo(900);
    done("21", "999991");
    done("21", "999992");
    await wait(600);
    // The reader opens the feed, reads both and comes straight back: the page is the one they left.
    const goTo = (path: string) =>
      act(() => {
        window.history.pushState({ idx: 1 }, "", path);
        window.dispatchEvent(new PopStateEvent("popstate", { state: { idx: 1 } }));
      });
    goTo("/settings");
    await wait(100);
    goTo("/l/unread");
    await screen.findByText("Alpha story 1");
    await wait(100); // the list comes to rest at its place first
    scrollTo(0);
    await waitFor(() => expect(liveStore.get().pendingByFeed).toEqual({}), { timeout: 3000 });
    await wait(500);
    const after = itemCalls(calls).length;
    title().click();
    await wait(500);
    expect(itemCalls(calls)).toHaveLength(after);
  });

  it("takes in an article for a feed the bootstrap did not have yet, once the counts say so", async () => {
    // The feed was added after the bootstrap was read: its first articles count once the bootstrap is asked for again,
    // as it is a moment after a fetch.
    const counts = [3, 3, 1];
    let boot = library([3, 3]);
    routes({ boot: library(counts), counts, extra: { "GET /api/bootstrap": () => json(boot) } });
    window.history.replaceState({ idx: 0 }, "", "/l/unread");
    const qc = makeQueryClient({ retry: false });
    render(<App client={qc} />);
    await screen.findByText("Alpha story 1");
    boot = library(counts);
    done("22", "999993");
    await act(() => qc.invalidateQueries({ queryKey: keys.bootstrap }));
    await screen.findByText("Gamma story 1");
    await waitFor(() => expect(liveStore.get().pendingByFeed).toEqual({}));
  });

  it("clears what waited for a section whose articles were all read since the page was planned", async () => {
    const counts = [3, 3];
    let gone = false;
    routes({ boot: library(counts), counts, extra: { "GET /api/items": (u) => json(pageOf(u.searchParams.get("folder") === "11" && gone ? [] : u.searchParams.has("folder") ? articlesOf(Number(u.searchParams.get("folder")) - 10, 3) : [], null, "900000")) } });
    go("/l/unread");
    await screen.findByText("Beta story 1");
    gone = true;
    done("21", "999991");
    await waitFor(() => expect(screen.queryByText("Beta story 1")).toBeNull());
    await waitFor(() => expect(liveStore.get().pendingByFeed).toEqual({}));
  });
});

describe("Digest on a touch screen and its headings", () => {
  it("a heading carries the section's unread count at its right end and says it to a screen reader", async () => {
    routes({ boot: library([8, 2]), counts: [8, 2] });
    go("/l/unread");
    await screen.findByText("Alpha story 1");
    const alpha = screen.getByRole("heading", { name: "Alpha, 8 unread" });
    expect(within(alpha).getByTestId("unread-count")).toHaveTextContent("8");
    expect(screen.getByRole("heading", { name: "Beta, 2 unread" })).toBeInTheDocument();
  });

  it("follows the Unread badge setting: a dot says unread, Off says nothing", async () => {
    routes({ boot: library([8]), counts: [8] });
    go("/l/unread");
    await screen.findByText("Alpha story 1");
    act(() => updateDevicePrefs({ unreadBadge: "dot" }));
    expect(await screen.findByRole("heading", { name: "Alpha, unread" })).toBeInTheDocument();
    act(() => updateDevicePrefs({ unreadBadge: "off" }));
    expect(await screen.findByRole("heading", { name: "Alpha" })).toBeInTheDocument();
    expect(screen.queryByTestId("unread-count")).toBeNull();
  });

  it("follows what is read: the count drops as articles are marked", async () => {
    routes({ boot: library([3]), counts: [3] });
    const user = userEvent.setup();
    const client = makeQueryClient({ retry: false });
    window.history.replaceState({ idx: 0 }, "", "/l/unread");
    const { container } = render(<App client={client} />);
    await screen.findByText("Alpha story 1");
    expect(screen.getByRole("heading", { name: "Alpha, 3 unread" })).toBeInTheDocument();
    fireEvent.contextMenu(within(container.querySelector<HTMLElement>('[data-item-id="1000"]')!).getByRole("link"), { button: 2 });
    await user.click(await screen.findByRole("menuitem", { name: "Mark as read" }));
    act(() => applyCounts(client, { unread_total: 2, feeds: { "20": 2 } })); // the server's counts event, as it arrives online
    expect(await screen.findByRole("heading", { name: "Alpha, 2 unread" })).toBeInTheDocument();
  });

  it("Mark section read marks that section only, up to its own bound, with one Undo", async () => {
    const { calls } = routes({
      boot: library([5, 4]),
      counts: [5, 4],
      asOf: (n) => String(900 + n),
      extra: {
        "POST /api/items/mark-read": (_u, init) => {
          const body = JSON.parse(String(init?.body));
          return json({ changed: body.read === false ? body.ids : ["2000", "2001", "2002", "2003"], restored: [] });
        },
      },
    });
    const user = userEvent.setup();
    const { container } = go("/l/unread");
    await screen.findByText("Beta story 1");
    await user.click(screen.getByRole("button", { name: "Mark section read: Beta" }));
    const posts = () => calls.filter((c) => c.method === "POST" && c.url.pathname === "/api/items/mark-read").map((c) => JSON.parse(String(c.init?.body)));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toMatchObject({ read: true, max_id: "901", scope: { folder_id: "11" } });
    await waitFor(() => expect(container.querySelector('[data-item-id="2000"]')).toHaveAttribute("data-read"));
    expect(container.querySelector('[data-item-id="1000"]')).not.toHaveAttribute("data-read");
    const toast = await screen.findByText("Marked 4 as read");
    await user.click(within(toast.closest("[role=status]") as HTMLElement).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(posts().filter((b) => b.read === false)).toHaveLength(1));
    await waitFor(() => expect(container.querySelector('[data-item-id="2000"]')).not.toHaveAttribute("data-read"));
  });

  it("stays as it is when an article marked read in another list is unread again", async () => {
    const { calls } = routes({ boot: library([3, 3]), counts: [3, 3] });
    const client = makeQueryClient({ retry: false });
    go("/l/unread", client);
    await screen.findByText("Beta story 1");
    memoryFor("unread|feed:77").marked.set("7700", WAS_LOADED);
    act(() => handleServerEvent(client, { type: "items.state", data: { ids: ["7700"], read: false, source: "key" } }));
    await act(() => new Promise((r) => setTimeout(r, 100)));
    expect(itemCalls(calls)).toHaveLength(2);
  });

  it("Mark section read is disabled when nothing is left unread, and a click then sends nothing", async () => {
    const { calls } = routes({ boot: library([2]), counts: [2], extra: { "POST /api/items/mark-read": (_u, init) => json({ changed: JSON.parse(String(init?.body)).ids ?? ["1000", "1001"], restored: [] }) } });
    const client = makeQueryClient({ retry: false });
    window.history.replaceState({ idx: 0 }, "", "/l/unread");
    const { container } = render(<App client={client} />);
    const user = userEvent.setup();
    await screen.findByText("Alpha story 1");
    const posts = () => calls.filter((c) => c.method === "POST" && c.url.pathname === "/api/items/mark-read").length;
    await user.click(screen.getByRole("button", { name: "Mark section read: Alpha" }));
    await waitFor(() => expect(container.querySelector('[data-item-id="1000"]')).toHaveAttribute("data-read"));
    act(() => applyCounts(client, { unread_total: 0, feeds: { "20": 0 } }));
    const button = await screen.findByRole("button", { name: "Mark section read: Alpha" });
    await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "true"));
    const before = posts();
    await user.click(button);
    expect(posts()).toBe(before);
  });

  it("draws a Star in every row on a finger-only device, and none where there is a mouse", async () => {
    routes({ boot: library([3]), counts: [3] });
    const first = go("/l/unread");
    await screen.findByText("Alpha story 1");
    expect(screen.queryByRole("button", { name: /^Star:/ })).toBeNull();
    first.unmount();
    fingerOnly();
    const { container } = go("/l/unread");
    await screen.findByText("Alpha story 1");
    const star = screen.getByRole("button", { name: "Star: Alpha story 1" });
    expect(star).toHaveAttribute("aria-pressed", "false");
    expect(container.querySelectorAll("article[data-item-id]")).toHaveLength(3);
    expect(screen.getAllByRole("button", { name: /^Star:/ })).toHaveLength(3);
    expect(star).toHaveClass("hit-row"); // 44 px wherever there is a touch screen (index.css)
  });

  it("the Star stars the article", async () => {
    const { calls } = routes({ boot: library([3]), counts: [3], extra: { "PUT /api/items/1000/star": () => json({ starred: true, restored: false }) } });
    fingerOnly();
    const user = userEvent.setup();
    go("/l/unread");
    await screen.findByText("Alpha story 1");
    await user.click(screen.getByRole("button", { name: "Star: Alpha story 1" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT" && c.url.pathname === "/api/items/1000/star")).toBe(true));
    await waitFor(() => expect(screen.getByRole("button", { name: "Star: Alpha story 1" })).toHaveAttribute("aria-pressed", "true"));
  });

  describe("the Press and hold caption", () => {
    const CAPTION = "Press and hold a story for more actions.";
    beforeEach(() => updateDevicePrefs({ pageTipSeen: false }));

    it("shows once on a finger-only device, is remembered, and does not come back", async () => {
      routes({ boot: library([3]), counts: [3] });
      fingerOnly();
      const first = go("/l/unread");
      expect(await screen.findByText(CAPTION)).toBeInTheDocument();
      expect(devicePrefsStore.get().pageTipSeen).toBe(true);
      await userEvent.click(screen.getByRole("button", { name: "Dismiss tip" }));
      expect(screen.queryByText(CAPTION)).toBeNull();
      first.unmount();
      go("/l/unread");
      await screen.findByText("Alpha story 1");
      expect(screen.queryByText(CAPTION)).toBeNull();
    });

    it("never shows where there is a mouse", async () => {
      routes({ boot: library([3]), counts: [3] });
      go("/l/unread");
      await screen.findByText("Alpha story 1");
      expect(screen.queryByText(CAPTION)).toBeNull();
      expect(devicePrefsStore.get().pageTipSeen).toBe(false);
    });

    it("Show swipe tips again in Settings teaches it again", async () => {
      routes({ boot: library([3]), counts: [3] });
      updateDevicePrefs({ pageTipSeen: true, peekSeen: true });
      go("/settings/appearance");
      await userEvent.click(await screen.findByRole("button", { name: "Show swipe tips again" }));
      expect(devicePrefsStore.get().pageTipSeen).toBe(false);
      expect(devicePrefsStore.get().peekSeen).toBe(false);
    });
  });
});
