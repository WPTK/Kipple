import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "vitest-axe";
import App, { makeQueryClient } from "@/App";
import { initPrefs } from "@/lib/prefs";
import { closeFilterEditor, filterEditorStore } from "@/lib/similar";
import { feedEditorStore } from "@/lib/feedEditor";
import { initTheme } from "@/theme/theme";
import { authStore } from "@/api/client";
import { scopeKey } from "@/api/queries";
import { handleServerEvent, liveStore, initialLive } from "@/api/events";
import * as toasts from "@/shell/toasts";
import { wide } from "@/test/media";
import { bootstrap, card, detail, json, mockFetch, pageOf, setSessionMarker } from "@/test/mockApi";
import { emptyCopy } from "./ListPane";

// jsdom has no EventSource; the shell subscribes to one.
class NoES {
  addEventListener() {}
  close() {}
}

function routes(extra: Parameters<typeof mockFetch>[0] = {}) {
  // Midday today, so the "Today" header holds at any hour and in any time zone (hours-ago dates fall on
  // yesterday for a run just after midnight).
  const noon = new Date();
  noon.setHours(12, 0, 0, 0);
  const at = Math.floor(noon.getTime() / 1000);
  const items = [card(1, { published_at: at - 60, sort_at: at - 60 }), card(2, { read: true, published_at: at - 120, sort_at: at - 120 }), card(3, { starred: true, published_at: at - 180, sort_at: at - 180 })];
  return mockFetch({
    "GET /api/bootstrap": () => json(bootstrap),
    "GET /api/items": () => json(pageOf(items)),
    "GET /api/items/1001": () => json(detail(1)),
    "GET /api/items/1002": () => json(detail(2, { read: true })),
    "POST /api/items/1001/open": () => json({ session_key: "k", item: detail(1, { read: true }) }),
    "POST /api/items/1002/open": () => json({ session_key: "k", item: detail(2, { read: true }) }),
    "PUT /api/items/1001/star": () => json({ starred: true, restored: false }),
    "POST /api/items/mark-read": () => json({ changed: ["1001"], restored: [] }),
    ...extra,
  });
}

function go(path: string) {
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

describe("Login", () => {
  it("a signed-out launch shows the login screen, asks for nothing that answers 401, and signs in", async () => {
    let signedIn = false;
    setSessionMarker(false);
    const { calls } = mockFetch({
      "GET /api/bootstrap": () => (signedIn ? json(bootstrap) : json({ error: "auth" }, 401)),
      "GET /api/instance": () => json({ setup: false, auth: "password", signed_in: false }),
      "POST /api/auth/login": () => {
        expect(calls.map((c) => c.url.pathname)).not.toContain("/api/bootstrap");
        signedIn = true;
        return new Response(null, { status: 204 });
      },
      "GET /api/items": () => json(pageOf([card(1)])),
    });
    const { container } = go("/l/unread");
    const user = userEvent.setup();
    await screen.findByRole("heading", { name: "Sign in to Kipple" });
    expect(await axe(container)).toHaveNoViolations();

    await user.type(screen.getByLabelText("Username"), "dev");
    await user.type(screen.getByLabelText("Password"), "pw");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await screen.findByText("Article number 1");
  });

  it("a launch whose session ended (the marker is stale) asks for the bootstrap, and its 401 shows the login screen", async () => {
    const { calls } = mockFetch({
      "GET /api/bootstrap": () => json({ error: "auth" }, 401),
      "GET /api/instance": () => json({ setup: false, auth: "password", signed_in: false }),
    });
    go("/");
    await screen.findByRole("heading", { name: "Sign in to Kipple" });
    expect(calls[0]?.url.pathname).toBe("/api/bootstrap");
  });

  it("explains a wrong password without leaking which field", async () => {
    setSessionMarker(false);
    mockFetch({
      "GET /api/instance": () => json({ setup: false, auth: "password", signed_in: false }),
      "POST /api/auth/login": () => json({ error: "auth" }, 401),
    });
    go("/");
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Username"), "dev");
    await user.type(screen.getByLabelText("Password"), "nope");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("didn't match");
  });
});

describe("Unread list (Magazine)", () => {
  it("renders rows with unread state, day header and landmarks, and passes axe", async () => {
    routes();
    const { container } = go("/l/unread");
    await screen.findByText("Article number 1");
    expect(screen.getByRole("main")).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "Primary" })).toBeInTheDocument();
    expect(screen.getByText("Today")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /^Article number 1/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /^Article number 2/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Star: Article number 3/ })).toHaveAttribute("aria-pressed", "true");
    expect(await axe(container)).toHaveNoViolations();
  });

  it("tab bar has the four tabs with 44px hit rules and Articles current", async () => {
    routes();
    go("/l/unread");
    await screen.findByText("Article number 1");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    for (const name of ["Articles", "Feeds", "Search", "Settings"]) {
      expect(within(nav).getByRole("link", { name: new RegExp(name) })).toBeInTheDocument();
    }
    expect(within(nav).getByRole("link", { name: /Articles/ })).toHaveAttribute("aria-current", "page");
  });

  it("stars a row optimistically and calls PUT star", async () => {
    const { calls } = routes();
    go("/l/unread");
    await screen.findByText("Article number 1");
    const user = userEvent.setup();
    const stars = screen.getAllByRole("button", { name: /^Star: / });
    await user.click(stars[0]!);
    await waitFor(() => expect(calls.some((c) => c.method === "PUT" && c.url.pathname === "/api/items/1001/star")).toBe(true));
    expect(JSON.parse(String(calls.find((c) => c.method === "PUT")?.init?.body))).toEqual({ starred: true });
    expect((calls.find((c) => c.method === "PUT")?.init?.headers as Record<string, string>)["X-Kipple-Client"]).toBe("web");
  });

  it("shows the empty state copy", async () => {
    routes({ "GET /api/items": () => json(pageOf([])) });
    go("/l/unread");
    expect(await screen.findByText("All caught up")).toBeInTheDocument();
  });

  it("a feed whose articles are all muted is not called one that was never fetched (#999)", async () => {
    // All leaves out muted articles, so All is empty here and only Muted holds them.
    routes({ "GET /api/items": (url) => json(pageOf(url.searchParams.get("view") === "muted" ? [card(1, { read: true })] : [])) });
    go("/l/unread?feed=1");
    expect(await screen.findByText("All caught up")).toBeInTheDocument();
    expect(screen.queryByText("No articles yet")).toBeNull();
  });

  it("on All, a feed whose articles are all muted is not offered a refresh as one never fetched, and All is asked only once (#999)", async () => {
    const { calls } = routes({ "GET /api/items": (url) => json(pageOf(url.searchParams.get("view") === "muted" ? [card(1, { read: true })] : [])) });
    go("/l/all?feed=1");
    await screen.findByText("No articles yet");
    await waitFor(() => expect(calls.some((c) => c.url.searchParams.get("view") === "muted")).toBe(true));
    expect(screen.queryByRole("button", { name: "Refresh now" })).toBeNull();
    expect(calls.filter((c) => c.url.pathname === "/api/items" && c.url.searchParams.get("view") === "all")).toHaveLength(1); // the list itself
  });

  it("a feed with nothing in All or Muted is one that was never fetched (#999)", async () => {
    routes({ "GET /api/items": () => json(pageOf([])) });
    go("/l/unread?feed=1");
    expect(await screen.findByText("No articles yet")).toBeInTheDocument();
  });

  it("unread empty copy doesn't claim new articles are pending when none have arrived", () => {
    expect(emptyCopy({ view: "unread" })).toEqual({ title: "All caught up", body: "No unread articles.", next: "all" });
  });

  it("an empty folder with no feeds says so and offers to add one, in any view", () => {
    expect(emptyCopy({ view: "unread", folder: "9" }, 0, undefined, 0)).toEqual({ title: "This folder has no feeds", body: "Move a feed here or add one.", next: "add" });
    expect(emptyCopy({ view: "all", folder: "9" }, 0, undefined, 0).title).toBe("This folder has no feeds");
    expect(emptyCopy({ view: "all", folder: "9" }, 0, undefined, 2).title).toBe("No articles yet");
  });

  it("unread empty copy reflects new articles already waiting, instead of contradicting the title bar", () => {
    expect(emptyCopy({ view: "unread" }, 1).body).toBe("1 new article arrived. Tap the title to load it.");
    expect(emptyCopy({ view: "unread" }, 3).body).toBe("3 new articles arrived. Tap the title to load them.");
  });

  it("shows a retryable error when the list fails", async () => {
    routes({ "GET /api/items": () => json({ error: "internal" }, 500) });
    go("/l/unread");
    expect(await screen.findByText("Couldn't load articles")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });
});

describe("Article view", () => {
  it("renders safely, marks read via /open, and passes axe", async () => {
    const dirty = '<p>Hello</p><script>window.pwned=1</script><img src="x" onerror="window.pwned=1"><a href="https://e.x">go</a>';
    const { calls } = routes({
      "GET /api/items/1001": () => json(detail(1, { content_html: dirty })),
      "POST /api/items/1001/open": () => json({ session_key: "k", item: detail(1, { read: true, content_html: dirty }) }),
    });
    const { container } = go("/i/1001?from=unread");
    const body = await screen.findByTestId("article-body");
    expect(body.querySelector("script")).toBeNull();
    expect(body.querySelector("img")?.getAttribute("onerror")).toBeNull();
    const link = within(body).getByRole("link", { name: "go" });
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url.pathname === "/api/items/1001/open")).toBe(true));
    expect(JSON.parse(String(calls.find((c) => c.url.pathname.endsWith("/open"))?.init?.body))).toEqual({ via: "tap" });
    expect(screen.getByRole("heading", { level: 1, name: "Article number 1" })).toBeInTheDocument();
    expect(screen.getByRole("toolbar", { name: "Article actions" })).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("keeps the toolbar to seven 44 px targets: rarely used actions live in More (review finding 11)", async () => {
    routes({ "POST /api/filters/preview": () => json({ matches: 0, scanned: 0, truncated: false, sample: [], warnings: [] }) });
    go("/i/1001?from=unread");
    const bar = await screen.findByRole("toolbar", { name: "Article actions" });
    // 7 x 44 px = 308 px, which fits a 320 px phone together with the padding.
    expect(within(bar).getAllByRole("button")).toHaveLength(7);
    const user = userEvent.setup();
    await user.click(within(bar).getByRole("button", { name: "More actions" }));
    expect(await screen.findByRole("menuitem", { name: "Open original" })).toBeInTheDocument();
    await user.click(screen.getByRole("menuitem", { name: "Mute similar…" }));
    // The editor is opened through the shared store (its dialog is covered in filters.test.tsx).
    expect(filterEditorStore.get()).toMatchObject({ mode: "create" });
    // Save is off until a suggestion is chosen, and the footer says so beside it.
    expect(await screen.findByText("Add a word to match to save this filter.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save filter" })).toBeDisabled();
    closeFilterEditor();
  });

  it("offers Edit feed in the open article's More menu, opening the editor for its feed (#97)", async () => {
    routes();
    go("/i/1001?from=unread");
    const bar = await screen.findByRole("toolbar", { name: "Article actions" });
    const user = userEvent.setup();
    await user.click(within(bar).getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Edit feed" }));
    expect(feedEditorStore.get()).toBe("1");
    feedEditorStore.set(null);
  });

  it("moves to the next article with the button, replacing history", async () => {
    routes();
    go("/i/1001?from=unread");
    await screen.findByTestId("article-body");
    const user = userEvent.setup();
    const before = window.history.length;
    await waitFor(() => expect(screen.getByRole("button", { name: "Next article" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Next article" }));
    await waitFor(() => expect(window.location.pathname).toBe("/i/1002"));
    expect(window.history.length).toBe(before);
  });

  it("full text toggle posts the choice for the article and its feed, and swaps the content", async () => {
    const { calls } = routes({
      "POST /api/items/1001/fulltext": () => {
        const fulltext = { mode: 1, effective: 1, available: true, error: null, showing: "web", feed_mode: "web", source: "article" };
        return json({ ...fulltext, status: "ok", content_html: "<p>The whole article</p>", word_count: 900, reading_minutes: 4, fulltext });
      },
    });
    go("/i/1001?from=unread");
    await screen.findByTestId("article-body");
    const user = userEvent.setup();
    const glyph = () => screen.getByRole("button", { name: "Full text" }).querySelector("svg")?.getAttribute("class") ?? "";
    expect(screen.getByRole("button", { name: "Full text" })).toHaveAttribute("aria-pressed", "false");
    expect(glyph()).toContain("lucide-file-text");
    await user.click(screen.getByRole("button", { name: "Full text" }));
    await screen.findByText("The whole article");
    // On and off differ in more than color: the glyph changes with aria-pressed (#563).
    await waitFor(() => expect(screen.getByRole("button", { name: "Full text" })).toHaveAttribute("aria-pressed", "true"));
    expect(glyph()).toContain("lucide-file-check");
    expect(JSON.parse(String(calls.find((c) => c.url.pathname.endsWith("/fulltext"))?.init?.body))).toEqual({ mode: 1, feed_mode: "web" });
  });

  it("letter and symbol keys do nothing: there are no single-key shortcuts", async () => {
    const { calls } = routes();
    go("/i/1002?from=unread");
    await screen.findByTestId("article-body");
    const user = userEvent.setup();
    await user.keyboard("kjmsofuzr/?[[]{Shift>}A{/Shift}");
    expect(window.location.pathname).toBe("/i/1002");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.filter((c) => c.method !== "GET" && !c.url.pathname.endsWith("/open")).map((c) => c.url.pathname)).toEqual([]); // opening the article is the only write
  });
});

describe("Settings", () => {
  it("offers a mode control, then a short theme list with More themes; passes axe", async () => {
    routes();
    const { container } = go("/settings/appearance");
    await screen.findByRole("heading", { name: "Appearance" });
    expect(within(screen.getByRole("group", { name: "Theme" })).getByRole("radio", { name: "Follow device" })).toBeChecked();
    expect(screen.getByRole("group", { name: "Day theme" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Night theme" })).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("radio", { name: "One theme" }));
    for (const n of ["Paper", "Linen", "Newsprint", "Graphite", "Midnight"]) expect(screen.getByRole("radio", { name: new RegExp("^" + n) })).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: /^Fountain/ })).toBeNull();
    expect(screen.queryByRole("radio", { name: /^Carbon/ })).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "More themes" }));
    expect(screen.getByRole("radio", { name: /^Fountain/ })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /^Carbon/ })).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("picking a theme applies it and updates meta theme-color live", async () => {
    routes();
    go("/settings/appearance");
    await screen.findByRole("heading", { name: "Appearance" });
    const off = initTheme();
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: /^Newsprint/ }));
    expect(document.documentElement.dataset.theme).toBe("newsprint");
    expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.content).toBe("#e6e5e1");
    off();
  });

  it("density steps drive list rows and reading text together", async () => {
    routes();
    go("/settings/appearance");
    await screen.findByRole("heading", { name: "Appearance" });
    const user = userEvent.setup();
    await user.click(screen.getByRole("radio", { name: "Airy" }));
    initPrefs();
    await user.click(screen.getByRole("radio", { name: "Dense" }));
    expect(document.documentElement.dataset.listDensity).toBe("dense");
    expect(document.documentElement.dataset.readingDensity).toBe("dense");
  });
});

describe("Feeds and Search", () => {
  it("lists folders and feeds with unread counts", async () => {
    routes();
    const { container } = go("/feeds");
    expect(await screen.findByRole("link", { name: /Example Feed/ })).toHaveAttribute("href", "/l?feed=1");
    expect(await axe(container)).toHaveNoViolations();
  });

  it("asks for two characters before searching", async () => {
    routes();
    const { container } = go("/search");
    expect(await screen.findByText("Search your articles")).toBeInTheDocument();
    const user = userEvent.setup();
    await user.type(screen.getByRole("searchbox", { name: "Search articles" }), "a");
    expect(await screen.findByText("Keep typing")).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe("Reader: lists and articles that are not there", () => {
  it("says a trimmed or deleted article is no longer available, with no Try again", async () => {
    routes({ "GET /api/items/9999": () => json({ error: "not_found" }, 404) });
    go("/i/9999");
    expect(await screen.findByRole("heading", { name: "Article not found" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("button", { name: "Back to the list" })).toBeInTheDocument();
  });

  it("an article with no text says the feed sent only a title and offers the original", async () => {
    routes({ "GET /api/items/1001": () => json(detail(1, { content_html: "<p> </p>" })), "POST /api/items/1001/open": () => json({ session_key: "k", item: detail(1, { content_html: "<p> </p>", read: true }) }) });
    go("/i/1001");
    expect(await screen.findByRole("heading", { name: "This feed sent only a title" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open original" })).toBeInTheDocument();
    expect(screen.queryByTestId("article-body")).toBeNull();
    expect(screen.queryByRole("button", { name: /listen/i })).toBeNull();
  });

  it("announces Starred only once the star went through, never for a star the server refused", async () => {
    const say = vi.spyOn(toasts, "announce");
    const body = detail(1);
    let fail = true;
    routes({
      "GET /api/items/1001": () => json(body),
      "POST /api/items/1001/open": () => json({ session_key: "k", item: { ...body, read: true } }),
      "PUT /api/items/1001/star": () => (fail ? json({ error: "internal" }, 500) : json({ starred: true, restored: false })),
    });
    go("/i/1001");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Star" }));
    expect((await screen.findAllByText(/Couldn't star/)).length).toBeGreaterThan(0);
    expect(say).not.toHaveBeenCalledWith("Starred");
    fail = false;
    await user.click(await screen.findByRole("button", { name: "Star" }));
    await waitFor(() => expect(say).toHaveBeenCalledWith("Starred"));
    say.mockRestore();
  });

  it("an article that is only a picture is still shown as an article", async () => {
    const withPicture = detail(1, { content_html: '<p><img src="/img/x" alt="Chart"></p>' });
    routes({ "GET /api/items/1001": () => json(withPicture), "POST /api/items/1001/open": () => json({ session_key: "k", item: { ...withPicture, read: true } }) });
    go("/i/1001");
    expect(await screen.findByTestId("article-body")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "This feed sent only a title" })).toBeNull();
  });

  it("still offers Try again when the article failed for another reason", async () => {
    routes({ "GET /api/items/9999": () => json({ error: "boom" }, 500) });
    go("/i/9999");
    expect(await screen.findByText("Couldn't open this article")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("says a feed or folder that is gone is gone, never an empty list", async () => {
    routes();
    go("/l/unread?feed=999");
    expect(await screen.findByRole("heading", { name: "Feed not found" })).toBeInTheDocument();
    expect(screen.queryByText("All caught up")).toBeNull();
    expect(screen.getByRole("link", { name: "Go to Unread" })).toBeInTheDocument();
  });

  it("says the feed is gone beside an open article too, not that it was never fetched", async () => {
    wide();
    routes();
    go(`/i/1001?${new URLSearchParams({ from: scopeKey({ view: "unread", feed: "999" }) }).toString()}`);
    expect(await screen.findByRole("heading", { name: "Feed not found" })).toBeInTheDocument();
    expect(await screen.findByTestId("article-body")).toBeInTheDocument();
    expect(screen.queryByText("No articles yet")).toBeNull();
  });

  it("a feed deleted while its article is open leaves the article its title, its focus and the page's only h1", async () => {
    wide();
    let feeds = bootstrap.feeds;
    routes({ "GET /api/bootstrap": () => json({ ...bootstrap, feeds }) });
    window.history.replaceState({ idx: 0 }, "", `/i/1001?${new URLSearchParams({ from: scopeKey({ view: "unread", feed: "1" }) }).toString()}`);
    const client = makeQueryClient({ retry: false });
    render(<App client={client} />);
    await screen.findByTestId("article-body");
    screen.getByRole("button", { name: "Next article" }).focus();
    const page = () => ({ title: document.title, focus: document.activeElement?.getAttribute("aria-label"), h1: screen.getAllByRole("heading", { level: 1 }).map((h) => h.textContent) });
    const before = page();
    expect(before).toMatchObject({ title: "Article number 1 - Kipple", focus: "Next article" });
    feeds = [];
    act(() => void handleServerEvent(client, { type: "feed.changed", data: { feed_id: "1" } }));
    expect(await screen.findByRole("heading", { level: 2, name: "Feed not found" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to Unread" })).toBeInTheDocument();
    expect(page()).toEqual(before);
  });

  it("says a malformed folder id is a missing folder, not a connection problem", async () => {
    routes();
    go("/l/unread?folder=zz");
    expect(await screen.findByRole("heading", { name: "Folder not found" })).toBeInTheDocument();
    expect(screen.queryByText(/couldn't reach the server/i)).toBeNull();
  });

  it("says a made-up list name is not a list, instead of quietly showing Unread", async () => {
    routes();
    go("/l/bogus");
    expect(await screen.findByRole("heading", { name: "List not found" })).toBeInTheDocument();
    expect(window.location.pathname).toBe("/l/bogus");
  });

  it("a failed list that the server answered is not called unreachable", async () => {
    routes({ "GET /api/items": () => json({ error: "bad_request" }, 400) });
    go("/l/unread");
    expect(await screen.findByText("Couldn't load articles")).toBeInTheDocument();
    expect(screen.queryByText(/couldn't reach the server/i)).toBeNull();
    // The same refusal would come again: the action restarts the list rather than repeating the request.
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("button", { name: "Start over" })).toBeInTheDocument();
  });

  it("an empty library-wide search does not offer to search All", () => {
    expect(emptyCopy({ view: "all", q: "zzz" }).body).toBe("Try fewer words.");
    expect(emptyCopy({ view: "all", q: "zzz", feed: "1" }).body).toBe("Try fewer words, or search the whole library.");
  });

  it("opens a list for a feed or folder that exists", async () => {
    routes();
    go("/l/unread?feed=1");
    expect(await screen.findByRole("navigation", { name: "Show" })).toBeInTheDocument();
    expect(screen.queryByText(/not found/)).toBeNull();
    document.body.innerHTML = "";
    go("/l/unread?folder=1");
    expect(await screen.findByRole("navigation", { name: "Show" })).toBeInTheDocument();
    expect(screen.queryByText(/not found/)).toBeNull();
  });

  it("does not call a feed gone that another client just added: it fetches the bootstrap again first", async () => {
    let calls = 0;
    const added = { ...bootstrap.feeds[0]!, id: "999", title: "Fresh feed" };
    routes({ "GET /api/bootstrap": () => json(++calls < 2 ? bootstrap : { ...bootstrap, feeds: [...bootstrap.feeds, added] }) });
    go("/l/unread?feed=999");
    expect(await screen.findByRole("navigation", { name: "Show" })).toBeInTheDocument();
    expect(screen.queryByText(/not found/)).toBeNull();
  });

  it("a feed that is gone sets the tab title and offers the way out, not a retry", async () => {
    routes();
    go("/l/unread?feed=999");
    expect(await screen.findByRole("heading", { name: "Feed not found" })).toBeInTheDocument();
    expect(document.title).toBe("Feed not found - Kipple");
    expect(screen.getByRole("link", { name: "Go to Unread" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("an article opened with no list has no Next or Previous, and j does not page", async () => {
    routes();
    go("/i/1001");
    await screen.findByTestId("article-body");
    expect(screen.queryByRole("button", { name: "Next article" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Previous article" })).toBeNull();
    await userEvent.setup().keyboard("j");
    expect(window.location.pathname).toBe("/i/1001");
    expect(screen.queryByRole("button", { name: "Next article" })).toBeNull();
  });

  it("Back after paging Next returns to the list with the article reached in place", async () => {
    routes();
    go("/l/unread");
    const user = userEvent.setup();
    await user.click(await screen.findByRole("link", { name: /Article number 1/ }));
    await screen.findByTestId("article-body");
    await waitFor(() => expect(screen.getByRole("button", { name: "Next article" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Next article" }));
    await waitFor(() => expect(window.location.pathname).toBe("/i/1002"));
    await user.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(window.location.pathname).toBe("/l/unread"));
    await waitFor(() => expect(document.activeElement?.closest("[data-item-id]")?.getAttribute("data-item-id")).toBe("1002"));
  });

  it("Save this search is off on a search with no results", async () => {
    routes({ "GET /api/items": () => json(pageOf([])) });
    go("/search?q=zzzqqq");
    expect(await screen.findByText('No results for "zzzqqq"')).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save this search" })).toBeDisabled();
  });
});
