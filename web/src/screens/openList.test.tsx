import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { QueryClient } from "@tanstack/react-query";
import App, { makeQueryClient } from "@/App";
import { authStore } from "@/api/client";
import { handleServerEvent, initialLive, liveStore } from "@/api/events";
import { keys } from "@/api/queries";
import type { Bootstrap, Card, ServerEvent } from "@/api/types";
import { resetDevicePrefs, updateDevicePrefs } from "@/lib/devicePrefs";
import { DEFAULT_PREFS, prefsStore } from "@/lib/prefs";
import { resetUndo } from "@/lib/undo";
import { clearToasts } from "@/shell/toasts";
import { wide } from "@/test/media";
import { bootstrap, card, detail, json, mockFetch, pageOf } from "@/test/mockApi";
import { clearDigestPlaces, FIRST_SECTIONS } from "./digestSource";
import { clearListMemory } from "./ListPane";

// The list the reader is in stays as it is while something changes elsewhere, from article to article and through a
// dropped connection, and is read again when it is next opened.

class NoES {
  addEventListener() {}
  close() {}
}
beforeEach(() => {
  clearToasts();
  clearListMemory();
  clearDigestPlaces();
  authStore.set("unknown");
  liveStore.set(initialLive);
  resetDevicePrefs();
  resetUndo();
  prefsStore.set({ ...DEFAULT_PREFS });
  updateDevicePrefs({ peekSeen: true });
  vi.stubGlobal("EventSource", NoES);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let client: QueryClient;
const RESULTS = "/search?q=story&view=unread";
/** A server whose Unread is what is really unread. Folder `n` holds three articles: two of feed `n`, and one of a feed of its own, `n0`. */
function serve(folders: number, at = "/l/unread") {
  const ids = Array.from({ length: folders }, (_, n) => String(n + 1));
  const server = { gone: new Set<string>(), read: new Set<string>(), asked: [] as string[] };
  const articles: Card[] = ids.flatMap((id, n) => [1, 2, 3].map((k) => card(n * 3 + k, { feed_id: k === 3 ? `${id}0` : id })));
  const left = () => articles.filter((a) => !server.read.has(a.id) && !server.gone.has(a.feed_id));
  const boot = (): Bootstrap => ({
    ...bootstrap,
    folders: ids.map((id, n) => ({ id, name: `Folder ${id}`, position: n, is_default: n === 0, unread: 3 })),
    feeds: ids.flatMap((f) => [f, `${f}0`].filter((id) => !server.gone.has(id)).map((id) => ({ ...bootstrap.feeds[0]!, id, folder_id: f, title: `Feed ${id}` }))),
  });
  mockFetch({
    "GET /api/bootstrap": () => json(boot()),
    "GET /api/items": (u) => {
      const folder = u.searchParams.get("folder");
      const view = u.searchParams.get("q") ? "search" : u.searchParams.get("view");
      server.asked.push(folder ? `${view} ${folder}` : view!);
      return json(pageOf((view === "all" ? articles.filter((a) => !server.gone.has(a.feed_id)) : left()).filter((a) => !folder || a.feed_id.replace(/0$/, "") === folder), null, "2000"));
    },
    "GET /api/status": () => json({ runs: [], inflight: 0, unread_total: left().length }),
    "POST /api/items/mark-read": (_u, init) => json({ changed: (JSON.parse(String(init?.body)) as { ids: string[] }).ids, restored: [] }),
    "GET /api/settings": () => json({ settings: [], values: {} }),
    "GET /api/filters": () => json({ filters: [] }),
    "GET /api/devices": () => json({ devices: [] }),
    ...Object.fromEntries(
      articles.flatMap((a, i) => [
        [`GET /api/items/${a.id}`, () => json(detail(i + 1, { feed_id: a.feed_id, read: server.read.has(a.id) }))],
        [`POST /api/items/${a.id}/open`, () => (server.read.add(a.id), json({ session_key: "k", item: detail(i + 1, { feed_id: a.feed_id, read: true }) }))],
      ]),
    ),
  });
  window.history.replaceState({ idx: 0 }, "", at);
  client = makeQueryClient({ retry: false });
  render(<App client={client} />);
  return server;
}
const send = (type: ServerEvent["type"], data: unknown) => act(() => void handleServerEvent(client, { type, data } as ServerEvent));
/** The feed goes, in a sync app or another tab, and the page has heard of it. */
async function deleteElsewhere(server: ReturnType<typeof serve>, feed: string) {
  server.gone.add(feed);
  send("feed.changed", { feed_id: feed });
  await waitFor(() => expect(client.getQueryData<Bootstrap>(keys.bootstrap)!.feeds.map((f) => f.id)).not.toContain(feed));
}
const article = (n: number) => screen.findByRole("heading", { level: 1, name: `Article number ${n}` });
const press = (name: string) => userEvent.click(screen.getByRole("button", { name }));
const settled = () => act(() => new Promise<void>((r) => setTimeout(r, 50)));
/** Another list, by the app's own router: the address changes with no reload. */
const goTo = (path: string) =>
  act(() => {
    window.history.pushState({ idx: 1 }, "", path);
    window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }));
  });

describe.each([["a wide screen", true], ["a phone", false]])("on %s, a feed deleted elsewhere", (_name, isWide) => {
  beforeEach(() => {
    if (isWide) wide();
  });

  it("leaves the list alone from article to article and over a reconnect; its articles are gone when the list is next opened", async () => {
    const server = serve(3);
    await screen.findByText("Article number 1");
    await settled();
    const before = server.asked.length;
    await deleteElsewhere(server, "30");
    act(() => void window.dispatchEvent(new Event("offline")));
    act(() => void window.dispatchEvent(new Event("online")));
    await settled();
    await userEvent.click(screen.getByRole("link", { name: /Article number 1/ }));
    await article(1);
    await press("Next article");
    await article(2);
    await settled(); // the read is on the server
    await deleteElsewhere(server, "20");
    await press("Next article");
    await article(3);
    await press("Previous article");
    await article(2);
    await press("Previous article");
    await article(1);
    expect(server.asked.slice(before)).toEqual([]);

    // Off to another list and back: that is the next time it is opened.
    goTo("/l/all");
    await waitFor(() => expect(server.asked.slice(before)).toEqual(["all"]));
    await userEvent.click((await screen.findAllByRole("link", { name: /Article number 3/ }))[0]!);
    await article(3); // reading writes to every cached list: that does not make the others good
    goTo("/l/unread");
    await waitFor(() => expect(server.asked.slice(before)).toEqual(["all", "unread"]));
    await waitFor(() => expect(screen.queryByText("Article number 9")).toBeNull());
  });

  it("leaves a search's results alone too, and on the way back to them from an article", async () => {
    const server = serve(3, RESULTS);
    const count = () => screen.findByTestId("result-count");
    await waitFor(async () => expect(await count()).toHaveTextContent("9 results"));
    await settled();
    const before = server.asked.length;
    await deleteElsewhere(server, "30");
    act(() => void window.dispatchEvent(new Event("offline")));
    act(() => void window.dispatchEvent(new Event("online")));
    await settled();
    await userEvent.click(screen.getByRole("link", { name: /Article number 1/ }));
    await article(1);
    await press("Next article");
    await article(2);
    await settled(); // the read is on the server
    await deleteElsewhere(server, "20");
    goTo(RESULTS);
    await screen.findByRole("heading", { level: 1, name: "Search" });
    await settled();
    expect(server.asked.slice(before)).toEqual([]);
    expect(await count()).toHaveTextContent("9 results");
    for (const n of [1, 2, 6]) expect(screen.getByRole("link", { name: new RegExp(`Article number ${n}`) })).toBeInTheDocument();

    goTo("/l/all");
    await waitFor(() => expect(server.asked.slice(before)).toEqual(["all"]));
    goTo(RESULTS);
    await waitFor(() => expect(server.asked.slice(before)).toEqual(["all", "search"]));
    await waitFor(async () => expect(await count()).toHaveTextContent("5 results"));
  });

  it("leaves the sections of a Digest alone when the next ones are asked for", async () => {
    // Nothing scrolls here: the next sections are asked for by Next, past the last article of the ones on the page.
    vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });
    updateDevicePrefs({ layout: "digest" });
    const server = serve(FIRST_SECTIONS + 1);
    await userEvent.click(await screen.findByRole("link", { name: new RegExp(`Article number ${FIRST_SECTIONS * 3}`) }));
    await article(FIRST_SECTIONS * 3);
    await settled(); // the read is on the server
    const before = server.asked.length;
    await deleteElsewhere(server, "20");
    await press("Next article");
    await article(FIRST_SECTIONS * 3 + 1);
    await settled();
    expect(server.asked.slice(before)).toEqual([`unread ${FIRST_SECTIONS + 1}`]);

    goTo("/l/all");
    await waitFor(() => expect(server.asked.slice(before)).toContain("all 1"));
    goTo("/l/unread");
    // Every section but the one that lost an article is as it was left.
    await waitFor(() => expect(server.asked.slice(before).filter((a) => a.startsWith("unread"))).toEqual([`unread ${FIRST_SECTIONS + 1}`, "unread 2"]));
    await waitFor(() => expect(screen.queryByText("Article number 6")).toBeNull());
    expect(screen.getByText("Article number 5")).toBeInTheDocument();
  });

  it("is not left in the plain list of the same page, once the reader switches to it from the Digest", async () => {
    const server = serve(2);
    await screen.findByText("Article number 1");
    act(() => updateDevicePrefs({ layout: "digest" }));
    await waitFor(() => expect(server.asked).toContain("unread 1"));
    await settled();
    await deleteElsewhere(server, "20");
    const before = server.asked.length;
    act(() => updateDevicePrefs({ layout: "inbox" }));
    await waitFor(() => expect(server.asked.slice(before)).toEqual(["unread"]));
    expect(await screen.findByText("Article number 5")).toBeInTheDocument();
    expect(screen.queryByText("Article number 6")).toBeNull();
  });
});

describe("on a wide screen, the open list", () => {
  beforeEach(wide);

  it.each([
    ["an article un-muted elsewhere", () => send("items.state", { ids: ["1009"], muted: false })],
    ["an article marked unread", async () => {
      await userEvent.click(within(screen.getByRole("toolbar", { name: "Article actions" })).getByRole("button", { name: "More actions" }));
      await userEvent.click(await screen.findByRole("menuitem", { name: "Mark as unread" }));
    }],
  ])("stays as it is after %s, and is read again when it is next opened", async (_what, change) => {
    const server = serve(3);
    await userEvent.click(await screen.findByRole("link", { name: /Article number 1/ }));
    await article(1);
    await settled(); // the read is on the server
    const before = server.asked.length;
    await change();
    await settled();
    act(() => void window.dispatchEvent(new Event("offline")));
    act(() => void window.dispatchEvent(new Event("online")));
    await settled();
    expect(server.asked.slice(before)).toEqual([]);

    goTo("/l/all");
    await waitFor(() => expect(server.asked.slice(before)).toEqual(["all"]));
    goTo("/l/unread");
    await waitFor(() => expect(server.asked.slice(before)).toEqual(["all", "unread"]));
  });

  it.each([
    ["the row in the list", () => document.querySelector<HTMLElement>("[data-item-id] a")!, () => screen.getByRole("heading", { name: "Feed not found" }).closest('[role="status"]')],
    ["the article", () => screen.getByRole("button", { name: "Next article" }), () => screen.getByRole("button", { name: "Next article" })],
  ])("whose feed is deleted: focus on %s is not lost", async (_where, on, then) => {
    const server = serve(1, "/l/unread?feed=1");
    await userEvent.click(await screen.findByRole("link", { name: /Article number 1/ }));
    await article(1);
    act(() => on().focus());
    await deleteElsewhere(server, "1");
    await screen.findByRole("heading", { name: "Feed not found" });
    expect(document.activeElement).toBe(then());
  });
});
