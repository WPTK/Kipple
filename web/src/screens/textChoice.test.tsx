import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App, { makeQueryClient } from "@/App";
import { initialLive, liveStore } from "@/api/events";
import { keys } from "@/api/queryKeys";
import type { FeedTextMode, Fulltext, FulltextResponse, ItemDetail } from "@/api/types";
import { setOnline } from "@/lib/offlineState";
import { resetDevicePrefs, updateDevicePrefs } from "@/lib/devicePrefs";
import { resetUndo } from "@/lib/undo";
import { WIDE_QUERY } from "@/lib/useMedia";
import { clearToasts } from "@/shell/toasts";
import { clearListMemory } from "./ListPane";
import { bootstrap, card, detail, json, mockFetch, pageOf } from "@/test/mockApi";

/** The line under the byline, the switch behind it and the message about the feed (docs/design.md section 7.5). */

/** The banner under the header, and the message a failed request leaves. */
const failure = /Couldn't load (full text|the full article)/;

class NoES {
  addEventListener() {}
  close() {}
}

const text = (over: Partial<Fulltext> = {}): Fulltext => ({ mode: null, effective: 0, available: false, error: null, showing: "feed", feed_mode: "adapt", source: "adapt", ...over });
const onFeed = (n: number, over: Partial<Fulltext> = {}) => detail(n, { content_html: `<p>Feed text of ${n}</p>`, fulltext: text(over) });
const onPage = (n: number, over: Partial<Fulltext> = {}) => detail(n, { content_html: `<p>Web page of ${n}</p>`, fulltext: text({ effective: 1, available: true, showing: "web", ...over }) });
/**
 * POST /api/items/{id}/fulltext for an article that now reads as `d`. The server sends the article itself when that is
 * its web page, and whenever the request stored a choice (`chose`).
 */
function answer(d: ItemDetail, { status = "ok", chose = false, replaced }: { status?: "ok" | "error" | "skipped"; chose?: boolean; replaced?: FulltextResponse["replaced"] } = {}) {
  const sent = chose || d.fulltext.showing === "web";
  return json({ ...d.fulltext, status, content_html: sent ? d.content_html : null, word_count: sent ? 100 : 0, reading_minutes: null, ...(sent ? { fulltext: d.fulltext } : {}), ...(replaced ? { replaced } : {}) });
}

/** Articles as the server holds them: reading and opening one answers with what is in `held` at that moment. */
function server(held: Record<number, ItemDetail>, switched: Record<number, (u: URL, body: unknown) => Response | Promise<Response>> = {}, over: Parameters<typeof mockFetch>[0] = {}) {
  const extra: Parameters<typeof mockFetch>[0] = {};
  for (const n of [1, 2, 3]) {
    held[n] ??= onFeed(n);
    extra[`GET /api/items/${1000 + n}`] = () => json(held[n]);
    extra[`POST /api/items/${1000 + n}/open`] = () => json({ session_key: "k", item: { ...held[n], read: true } });
    const on = switched[n];
    if (on) extra[`POST /api/items/${1000 + n}/fulltext`] = (u, init) => on(u, JSON.parse(String(init?.body)));
  }
  return mockFetch({
    "GET /api/bootstrap": () => json(bootstrap),
    "GET /api/items": () => json(pageOf([1, 2, 3].map((n) => card(n)), null, "2000")),
    "GET /api/status": () => json({ runs: [], inflight: 0, unread_total: 3 }),
    "GET /api/saved-searches": () => json({ saved_searches: [] }),
    ...extra,
    ...over,
  });
}
type Calls = ReturnType<typeof server>["calls"];
const asked = (calls: Calls) => calls.filter((c) => c.url.pathname.endsWith("/fulltext"));
const bodies = (calls: Calls) => asked(calls).map((c) => JSON.parse(String(c.init?.body)) as unknown);
const reads = (calls: Calls, n: number) => calls.filter((c) => c.method === "GET" && c.url.pathname === `/api/items/${1000 + n}`).length;

function open(n: number, client = makeQueryClient({ retry: false })) {
  window.history.replaceState({ idx: 0 }, "", `/i/${1000 + n}?from=unread`);
  return render(<App client={client} />);
}
const line = () => screen.getByTestId("full-text-line");
const lineButton = () => within(line()).getByRole("button");
const toolbarButton = () => screen.getByRole("button", { name: "Full text" });
const body = () => screen.getByTestId("article-body");
/** The words under the byline, the toolbar button and the article all say the same text. */
async function shows(which: "feed" | "web", n: number) {
  await waitFor(() => expect(body()).toHaveTextContent(which === "web" ? `Web page of ${n}` : `Feed text of ${n}`));
  await waitFor(() => expect(line()).toHaveTextContent(which === "web" ? "Web page text·Show feed text" : "Feed text·Show web page"));
  expect(toolbarButton()).toHaveAttribute("aria-pressed", String(which === "web"));
}

beforeEach(() => {
  vi.stubGlobal("EventSource", NoES);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes(WIDE_QUERY),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  }));
  clearToasts();
  clearListMemory();
  liveStore.set(initialLive);
  resetDevicePrefs();
  resetUndo();
  updateDevicePrefs({ peekSeen: true, layout: "inbox" });
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("a cut-short entry", () => {
  it("opens on its web page with nothing chosen, saying so while the page comes", async () => {
    const held = { 1: onFeed(1, { effective: 1 }) };
    let release!: () => void;
    const wait = new Promise<void>((r) => (release = r));
    const { calls } = server(held, {
      1: async () => {
        await wait;
        held[1] = onPage(1);
        return answer(held[1]);
      },
    });
    open(1);
    await waitFor(() => expect(line()).toHaveTextContent("Getting the web page…"));
    expect(body()).toHaveTextContent("Feed text of 1");
    expect(toolbarButton()).toHaveAttribute("aria-pressed", "false");
    release();
    await shows("web", 1);
    expect(bodies(calls)).toEqual([{}]);
    expect(screen.queryByText(/This feed now/)).toBeNull();
  });

  it("keeps the feed's text without a banner when the page cannot be fetched, and a tap tries again", async () => {
    const held = { 1: onFeed(1, { effective: 1 }) };
    const { calls } = server(held, {
      1: (u) => {
        if (u.searchParams.get("refresh") !== "1") {
          held[1] = onFeed(1, { effective: 1, error: "timeout" });
          return answer(held[1], { status: "error" });
        }
        held[1] = onPage(1, { mode: 1, feed_mode: "web", source: "article" });
        return answer(held[1], { chose: true, replaced: { mode: null, feed_mode: "adapt" } });
      },
    });
    open(1);
    await waitFor(() => expect(reads(calls, 1)).toBeGreaterThan(1));
    await shows("feed", 1);
    expect(screen.queryByText(failure)).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Show web page" }));
    await shows("web", 1);
    expect(bodies(calls)).toEqual([{}, { mode: 1, feed_mode: "web" }]);
    expect(asked(calls).map((c) => c.url.searchParams.get("refresh"))).toEqual([null, "1"]);
  });

  it("says nothing when the request nobody asked for fails altogether", async () => {
    const { calls } = server({ 1: onFeed(1, { effective: 1 }) }, { 1: () => json({ error: "server_error", message: "boom" }, 500) });
    open(1);
    await waitFor(() => expect(asked(calls)).toHaveLength(1));
    await shows("feed", 1);
    expect(screen.queryByText(failure)).toBeNull();
  });

  it("says a page the server is too busy to fetch could not be loaded when asked for, and nothing when nobody asked", async () => {
    const busy = () => json({ error: "fulltext_busy", message: "the site is busy with other pages; try again" }, 503, { "Retry-After": "5" });
    const { calls } = server({ 1: onFeed(1, { effective: 1 }) }, { 1: busy });
    open(1);
    await waitFor(() => expect(asked(calls)).toHaveLength(1));
    await shows("feed", 1);
    expect(screen.queryByText(failure)).toBeNull();
    await userEvent.setup().click(screen.getByRole("button", { name: "Show web page" }));
    expect((await screen.findAllByText(/Couldn't load the full article/)).length).toBeGreaterThan(0);
    await shows("feed", 1);
  });
});

describe("a complete entry", () => {
  it("opens on the feed's text and asks for nothing, though a shorter page is stored", async () => {
    const { calls } = server({ 1: onFeed(1, { available: true }) });
    open(1);
    await shows("feed", 1);
    expect(asked(calls)).toEqual([]);
  });

  it("keeps the feed's text when the page that arrives is shorter", async () => {
    const held = { 1: onFeed(1, { effective: 1, source: "setting" }) };
    const { calls } = server(held, {
      1: () => {
        held[1] = onFeed(1, { effective: 1, available: true, source: "setting" });
        return answer(held[1]);
      },
    });
    open(1);
    await waitFor(() => expect(reads(calls, 1)).toBeGreaterThan(1));
    await shows("feed", 1);
    expect(screen.queryByText(failure)).toBeNull();
  });

  it("says a chosen page could not be loaded, and shows the feed's text under that name", async () => {
    server({ 1: onFeed(1, { effective: 1, error: "timeout", feed_mode: "web", source: "feed" }) });
    open(1);
    expect(await screen.findByText("Couldn't load full text. Showing the version from the feed instead.")).toBeInTheDocument();
    await shows("feed", 1);
  });
});

describe("switching by hand", () => {
  /** Article 1 reads as its page; a switch to the feed's text stores both choices, and article 2 follows the feed. */
  function switching() {
    const held: Record<number, ItemDetail> = { 1: onPage(1), 2: onPage(2) };
    const calls = server(held, {
      1: (_u, sent) => {
        const s = sent as { mode?: 0 | 1 | null; feed_mode: "adapt" | "web" | "feed" };
        const was = held[1]!.fulltext;
        const mode = s.mode === undefined ? was.mode : s.mode;
        const page = mode === 0 ? false : true;
        held[1] = page ? onPage(1, { mode, feed_mode: s.feed_mode }) : onFeed(1, { mode, feed_mode: s.feed_mode, source: "article" });
        held[2] = s.feed_mode === "feed" ? onFeed(2, { feed_mode: "feed", source: "feed" }) : onPage(2, { feed_mode: s.feed_mode });
        return answer(held[1], { chose: true, replaced: was.feed_mode === s.feed_mode ? undefined : { mode: was.mode, feed_mode: was.feed_mode! } });
      },
    }).calls;
    return { held, calls };
  }

  it("stores the choice on the article and the feed, which the next article of that feed reads under", async () => {
    const { calls } = switching();
    open(1);
    const user = userEvent.setup();
    await shows("web", 1);
    // Article 2 has been read once, so it is held in the app under the feed's old choice.
    await waitFor(() => expect(screen.getByRole("button", { name: "Next article" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Next article" }));
    await shows("web", 2);
    await user.click(screen.getByRole("button", { name: "Previous article" }));
    await shows("web", 1);
    const before = reads(calls, 2);

    await user.click(screen.getByRole("button", { name: "Show feed text" }));
    await shows("feed", 1);
    // The same button, still focused: switching never moves focus.
    expect(lineButton()).toHaveFocus();
    expect(bodies(calls)).toEqual([{ mode: 0, feed_mode: "feed" }]);
    expect(await screen.findByText("This feed now opens on its feed text.")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Next article" }));
    await shows("feed", 2);
    expect(reads(calls, 2)).toBeGreaterThan(before);
  });

  it("offers Undo, which puts the article and the feed back", async () => {
    const { calls } = switching();
    open(1);
    const user = userEvent.setup();
    await shows("web", 1);
    await user.click(toolbarButton());
    await shows("feed", 1);
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await shows("web", 1);
    expect(bodies(calls)).toEqual([{ mode: 0, feed_mode: "feed" }, { mode: null, feed_mode: "adapt" }]);
    expect(screen.queryByText("This feed now opens on its feed text.")).toBeNull();
  });

  it("offers Just this article, which puts only the feed back", async () => {
    const { calls } = switching();
    open(1);
    const user = userEvent.setup();
    await shows("web", 1);
    await user.click(screen.getByRole("button", { name: "Show feed text" }));
    await shows("feed", 1);
    await user.click(await screen.findByRole("button", { name: "Just this article" }));
    await waitFor(() => expect(bodies(calls)).toEqual([{ mode: 0, feed_mode: "feed" }, { feed_mode: "adapt" }]));
    await shows("feed", 1);
  });

  it("carries a switch to the web page to the next article, which asks for its page", async () => {
    const held: Record<number, ItemDetail> = { 1: onFeed(1), 2: onFeed(2) };
    const { calls } = server(held, {
      1: () => {
        held[1] = onPage(1, { mode: 1, feed_mode: "web", source: "article" });
        held[2] = onFeed(2, { effective: 1, feed_mode: "web", source: "feed" });
        return answer(held[1], { chose: true, replaced: { mode: null, feed_mode: "adapt" } });
      },
      2: () => {
        held[2] = onPage(2, { feed_mode: "web", source: "feed" });
        return answer(held[2]);
      },
    });
    open(1);
    const user = userEvent.setup();
    await shows("feed", 1);
    // Article 2 has been read once, under the feed's old choice.
    await waitFor(() => expect(screen.getByRole("button", { name: "Next article" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Next article" }));
    await shows("feed", 2);
    await user.click(screen.getByRole("button", { name: "Previous article" }));
    await shows("feed", 1);
    await user.click(lineButton());
    await shows("web", 1);
    await user.click(screen.getByRole("button", { name: "Next article" }));
    await shows("web", 2);
    expect(bodies(calls)).toEqual([{ mode: 1, feed_mode: "web" }, {}]);
  });

  it("says a tapped page could not be loaded, keeps the feed's text under its name, and asks again on the next tap", async () => {
    const held = { 1: onFeed(1) };
    const failed = () => onFeed(1, { mode: 1, effective: 1, error: "timeout", feed_mode: "web", source: "article" });
    const { calls } = server(held, {
      1: (u) => {
        if (u.searchParams.get("refresh") !== "1") {
          held[1] = failed();
          return answer(held[1], { status: "error", chose: true, replaced: { mode: null, feed_mode: "adapt" } });
        }
        held[1] = onPage(1, { mode: 1, feed_mode: "web", source: "article" });
        return answer(held[1], { chose: true });
      },
    });
    open(1);
    const user = userEvent.setup();
    await shows("feed", 1);
    await user.click(lineButton());
    expect(await screen.findByText("Couldn't load full text. Showing the version from the feed instead.")).toBeInTheDocument();
    await shows("feed", 1);
    await user.click(lineButton());
    await shows("web", 1);
    expect(asked(calls).map((c) => c.url.searchParams.get("refresh"))).toEqual([null, "1"]);
  });

  it("says a tapped page the site was too busy to fetch could not be loaded, though the choice was stored, and asks again on the next tap", async () => {
    const held = { 1: onFeed(1) };
    const { calls } = server(held, {
      1: () => {
        if (held[1]!.fulltext.mode === 1) {
          held[1] = onPage(1, { mode: 1, feed_mode: "web", source: "article" });
          return answer(held[1], { chose: true });
        }
        // The choice is stored; the site's slots stayed busy, so no page was fetched and no failure was stored.
        held[1] = onFeed(1, { mode: 1, effective: 1, feed_mode: "web", source: "article" });
        const sent = answer(held[1], { status: "error", chose: true, replaced: { mode: null, feed_mode: "adapt" } });
        return sent.json().then((b: object) => json({ ...b, error: "the site is busy with other pages; try again" }));
      },
    });
    open(1);
    const user = userEvent.setup();
    await shows("feed", 1);
    await user.click(screen.getByRole("button", { name: "Show web page" }));
    expect((await screen.findAllByText(/Couldn't load the full article\. Kipple is busy with other feeds and pages\. Try again in a few seconds\./)).length).toBeGreaterThan(0);
    await waitFor(() => expect(lineButton()).not.toHaveAttribute("aria-disabled"));
    await user.click(lineButton());
    await shows("web", 1);
    expect(asked(calls)).toHaveLength(2);
  });

  it.each([
    ["feed", "web", "Show web page", /Couldn't load the full article/],
    ["web", "feed", "Show feed text", /Couldn't switch to the feed text/],
  ] as const)("says a switch that fails on the %s text went wrong, and changes nothing", async (on, _other, name, message) => {
    server({ 1: on === "web" ? onPage(1) : onFeed(1) }, { 1: () => json({ error: "server_error", message: "boom" }, 500) });
    open(1);
    await shows(on, 1);
    await userEvent.setup().click(screen.getByRole("button", { name }));
    expect((await screen.findAllByText(message)).length).toBeGreaterThan(0);
    await shows(on, 1);
    expect(screen.queryByText(/This feed now/)).toBeNull();
  });

  it("shows what the server stored when a switch's answer is lost, and still offers the ways back", async () => {
    const held = { 1: onFeed(1) };
    const { calls } = server(held, {
      1: (_u, sent) => {
        if ((sent as { mode?: 1 | null }).mode === 1) {
          // Stored, then the answer never arrives.
          held[1] = onFeed(1, { mode: 1, effective: 1, error: "timeout", feed_mode: "web", source: "article" });
          return json({ error: "server_error", message: "boom" }, 500);
        }
        held[1] = onFeed(1);
        return answer(held[1], { chose: true });
      },
    });
    open(1);
    const user = userEvent.setup();
    await shows("feed", 1);
    await user.click(screen.getByRole("button", { name: "Show web page" }));
    expect((await screen.findAllByText(/Couldn't load the full article/)).length).toBeGreaterThan(0);
    expect(await screen.findByText("This feed now opens on the web page.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(bodies(calls)).toEqual([{ mode: 1, feed_mode: "web" }, { mode: null, feed_mode: "adapt" }]));
  });

  it("offers the ways back again when Undo fails", async () => {
    const held = { 1: onPage(1) };
    const { calls } = server(held, {
      1: (_u, sent) => {
        if ((sent as { mode?: 0 | null }).mode === 0) {
          held[1] = onFeed(1, { mode: 0, feed_mode: "feed", source: "article" });
          return answer(held[1], { chose: true, replaced: { mode: null, feed_mode: "adapt" } });
        }
        return json({ error: "server_error", message: "boom" }, 500);
      },
    });
    open(1);
    const user = userEvent.setup();
    await shows("web", 1);
    await user.click(screen.getByRole("button", { name: "Show feed text" }));
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    expect((await screen.findAllByText(/Couldn't change how Example Feed opens/)).length).toBeGreaterThan(0);
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(asked(calls)).toHaveLength(3));
  });

  it("says nothing about the feed over another article, and the message leaves with its article", async () => {
    let release!: () => void;
    const answering = new Promise<void>((r) => (release = r));
    let slow = false;
    const held: Record<number, ItemDetail> = { 1: onPage(1), 2: onPage(2) };
    const { calls } = server(held, {
      1: async () => {
        held[1] = onFeed(1, { mode: 0, feed_mode: "feed", source: "article" });
        held[2] = onFeed(2, { feed_mode: "feed", source: "feed" });
        if (slow) await answering;
        return answer(held[1], { chose: true, replaced: { mode: null, feed_mode: "adapt" } });
      },
    });
    open(1);
    const user = userEvent.setup();
    await shows("web", 1);
    // Shown over its own article, it goes once the reader moves on.
    await user.click(screen.getByRole("button", { name: "Show feed text" }));
    expect(await screen.findByText("This feed now opens on its feed text.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next article" }));
    await shows("feed", 2);
    expect(screen.queryByText(/This feed now/)).toBeNull();

    // Answered after the reader moved on, it says nothing.
    held[1] = onPage(1);
    await user.click(screen.getByRole("button", { name: "Previous article" }));
    await shows("web", 1);
    slow = true;
    await user.click(screen.getByRole("button", { name: "Show feed text" }));
    await user.click(screen.getByRole("button", { name: "Next article" }));
    await waitFor(() => expect(body()).toHaveTextContent("of 2"));
    const before = reads(calls, 2);
    release();
    // The answer has landed once the article on screen, of the same feed, is read again.
    await waitFor(() => expect(reads(calls, 2)).toBeGreaterThan(before));
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(screen.queryByText(/This feed now/)).toBeNull();
  });

  it.each([
    ["failed", () => json({ error: "busy", message: "Kipple is busy with other feeds and pages. Try again in about 5 seconds." }, 503)],
    ["was too busy to fetch it", () => answer(onFeed(1, { mode: 1, effective: 1, feed_mode: "web", source: "article" }), { status: "error", chose: true })],
  ])("says a page could not be loaded only over its own article: a request that %s", async (_how, busy) => {
    let release!: () => void;
    let answering = Promise.resolve();
    server({ 1: onFeed(1), 2: onFeed(2) }, { 1: async () => (await answering, busy()) });
    open(1);
    const user = userEvent.setup();
    const said = () => within(screen.getByTestId("toast-region"));
    await shows("feed", 1);
    // Said over its own article, it goes once the reader moves on.
    await user.click(screen.getByRole("button", { name: "Show web page" }));
    expect(await said().findByText(/^Couldn't load the full article/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next article" }));
    await waitFor(() => expect(body()).toHaveTextContent("of 2"));
    expect(said().queryByText(/Couldn't load the full article/)).toBeNull();

    // Answered after the reader moved on, it is not said.
    await user.click(screen.getByRole("button", { name: "Previous article" }));
    await waitFor(() => expect(body()).toHaveTextContent("of 1"));
    answering = new Promise<void>((r) => (release = r));
    await user.click(toolbarButton());
    await user.click(screen.getByRole("button", { name: "Next article" }));
    await waitFor(() => expect(body()).toHaveTextContent("of 2"));
    release();
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(said().queryByText(/Couldn't load the full article/)).toBeNull();
  });

  it.each([
    ["Undo", true],
    ["Just this article", true],
    ["a switch", false],
  ])("says by the feed's name that %s failed after the reader moved on", async (press, back) => {
    let release!: () => void;
    const answering = new Promise<void>((r) => (release = r));
    const held = { 1: onPage(1), 2: onFeed(2) };
    server(held, {
      1: async (_u, sent) => {
        if (back && (sent as { mode?: 0 | null }).mode === 0) {
          held[1] = onFeed(1, { mode: 0, feed_mode: "feed", source: "article" });
          return answer(held[1], { chose: true, replaced: { mode: null, feed_mode: "adapt" } });
        }
        await answering;
        return json({ error: "server_error", message: "boom" }, 500);
      },
    });
    open(1);
    const user = userEvent.setup();
    await shows("web", 1);
    await user.click(screen.getByRole("button", { name: "Show feed text" }));
    if (back) await user.click(await screen.findByRole("button", { name: press }));
    await user.click(screen.getByRole("button", { name: "Next article" }));
    await waitFor(() => expect(body()).toHaveTextContent("of 2"));
    release();
    const said = within(screen.getByTestId("toast-region"));
    expect(await said.findByText(/^Couldn't change how Example Feed opens\./)).toBeInTheDocument();
    expect(said.queryByText(/Couldn't switch to the feed text/)).toBeNull();
  });

  it("says nothing about the feed when the feed already had that choice", async () => {
    const held = { 1: onFeed(1, { mode: 0, feed_mode: "web", source: "article" }) };
    const { calls } = server(held, {
      1: () => {
        held[1] = onPage(1, { mode: 1, feed_mode: "web", source: "article" });
        return answer(held[1], { chose: true });
      },
    });
    open(1);
    await shows("feed", 1);
    await userEvent.setup().click(screen.getByRole("button", { name: "Show web page" }));
    await shows("web", 1);
    expect(bodies(calls)).toEqual([{ mode: 1, feed_mode: "web" }]);
    expect(screen.queryByText(/This feed now/)).toBeNull();
  });

  it("sends no feed choice to a server that names none, and reads the article again for its text", async () => {
    const old = (n: number): ItemDetail => detail(n, { content_html: `<p>Feed text of ${n}</p>`, fulltext: { mode: null, effective: 0, available: false, error: null } });
    const held = { 1: old(1) };
    const { calls } = server(held, {
      1: () => {
        held[1] = detail(1, { content_html: "<p>Web page of 1</p>", fulltext: { mode: 1, effective: 1, available: true, error: null } });
        return json({ mode: 1, effective: 1, status: "ok", content_html: "<p>Web page of 1</p>", word_count: 9, error: null });
      },
    });
    open(1);
    await shows("feed", 1);
    await userEvent.setup().click(screen.getByRole("button", { name: "Show web page" }));
    await shows("web", 1);
    expect(bodies(calls)).toEqual([{ mode: 1 }]);
    expect(screen.queryByText(/This feed now/)).toBeNull();
  });
});

/** What the answers and the cache must hold up to: slow links, other devices and requests that overlap. */
describe("a switch against what else is going on", () => {
  /** Lets an answer that has been sent land: the cache's notice and the render it sets off. */
  const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));
  const later = () => {
    let release!: () => void;
    const wait = new Promise<void>((r) => (release = r));
    return { wait, release: () => release() };
  };

  it("shows the feed's text from the switch's own answer, though a read afterwards brings the copy from before", async () => {
    const held = { 1: onPage(1) };
    // Reads after the switch answer once the switch is on screen.
    const reading = later();
    let holding = false;
    let answered = 0;
    server(
      held,
      { 1: () => answer(onFeed(1, { mode: 0, feed_mode: "feed", source: "article" }), { chose: true, replaced: { mode: null, feed_mode: "adapt" } }) },
      {
        "GET /api/items/1001": async () => {
          if (holding) await reading.wait;
          answered++;
          return json(held[1]);
        },
      },
    );
    open(1);
    await shows("web", 1);
    const before = answered;
    holding = true;
    await userEvent.setup().click(screen.getByRole("button", { name: "Show feed text" }));
    await shows("feed", 1);
    // The read behind the switch is for the service worker's copy: what it answers (still the page) is not shown.
    reading.release();
    await waitFor(() => expect(answered).toBeGreaterThan(before));
    await settle();
    expect(body()).toHaveTextContent("Feed text of 1");
  });

  it("shows an article read before under the choice its feed was given on another device, once it is opened again", async () => {
    const held: Record<number, ItemDetail> = { 1: onPage(1), 2: onPage(2) };
    server(held);
    open(1);
    const user = userEvent.setup();
    await shows("web", 1);
    await waitFor(() => expect(screen.getByRole("button", { name: "Next article" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Next article" }));
    await shows("web", 2);
    await user.click(screen.getByRole("button", { name: "Previous article" }));
    await shows("web", 1);

    held[1] = onFeed(1, { feed_mode: "feed", source: "feed" });
    held[2] = onFeed(2, { feed_mode: "feed", source: "feed" });
    await user.click(screen.getByRole("button", { name: "Next article" }));
    await shows("feed", 2);
    await user.click(screen.getByRole("button", { name: "Previous article" }));
    await shows("feed", 1);
  });

  it("undoes to what the server found, though the page held an older choice of the feed", async () => {
    const held = { 1: onPage(1) };
    const { calls } = server(held, {
      1: () => {
        held[1] = onFeed(1, { mode: 0, feed_mode: "feed", source: "article" });
        return answer(held[1], { chose: true, replaced: { mode: null, feed_mode: "web" } });
      },
    });
    open(1);
    const user = userEvent.setup();
    await shows("web", 1);
    await user.click(screen.getByRole("button", { name: "Show feed text" }));
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(bodies(calls)).toEqual([{ mode: 0, feed_mode: "feed" }, { mode: null, feed_mode: "web" }]));
  });

  it("keeps an article busy while its own request runs, after another article asked for its page", async () => {
    const first = later();
    const second = later();
    const held: Record<number, ItemDetail> = { 1: onFeed(1), 2: onFeed(2, { effective: 1 }) };
    const { calls } = server(held, {
      1: async () => {
        await first.wait;
        held[1] = onPage(1, { mode: 1, feed_mode: "web", source: "article" });
        return answer(held[1], { chose: true });
      },
      2: async () => {
        await second.wait;
        return answer(onPage(2));
      },
    });
    open(1);
    const user = userEvent.setup();
    await shows("feed", 1);
    await user.click(lineButton());
    await waitFor(() => expect(line()).toHaveTextContent("Getting the web page…"));
    await user.click(screen.getByRole("button", { name: "Next article" }));
    await waitFor(() => expect(asked(calls)).toHaveLength(2));
    await user.click(screen.getByRole("button", { name: "Previous article" }));
    await waitFor(() => expect(body()).toHaveTextContent("Feed text of 1"));
    expect(line()).toHaveTextContent("Getting the web page…");
    expect(toolbarButton()).toHaveAttribute("aria-disabled", "true");
    await user.click(toolbarButton());
    await user.click(lineButton());
    expect(asked(calls)).toHaveLength(2);
    first.release();
    second.release();
    await shows("web", 1);
  });

  it("is busy while Undo is on its way", async () => {
    const undo = later();
    const held = { 1: onPage(1) };
    const { calls } = server(held, {
      1: async (_u, sent) => {
        if ((sent as { mode?: 0 | null }).mode === 0) {
          held[1] = onFeed(1, { mode: 0, feed_mode: "feed", source: "article" });
          return answer(held[1], { chose: true, replaced: { mode: null, feed_mode: "adapt" } });
        }
        await undo.wait;
        held[1] = onPage(1);
        return answer(held[1], { chose: true, replaced: { mode: 0, feed_mode: "feed" } });
      },
    });
    open(1);
    const user = userEvent.setup();
    await shows("web", 1);
    await user.click(screen.getByRole("button", { name: "Show feed text" }));
    await shows("feed", 1);
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(toolbarButton()).toHaveAttribute("aria-disabled", "true"));
    // This Undo stores no mode, so nothing says a page is coming: the line keeps naming what is on screen, switched off.
    expect(line()).toHaveTextContent("Feed text·Show web page");
    expect(lineButton()).toHaveAttribute("aria-disabled", "true");
    await user.click(lineButton());
    expect(asked(calls)).toHaveLength(2);
    undo.release();
    await shows("web", 1);
    expect(toolbarButton()).not.toHaveAttribute("aria-disabled");
    expect(lineButton()).not.toHaveAttribute("aria-disabled");
  });

  it("keeps the web page when the record of opening the article answers after it", async () => {
    const opening = later();
    let recorded = false;
    const before = onFeed(1, { effective: 1 });
    const held = { 1: before };
    server(
      held,
      {
        1: () => {
          held[1] = onPage(1);
          return answer(held[1]);
        },
      },
      {
        // Recorded before the page arrived, answered after it.
        "POST /api/items/1001/open": async () => {
          await opening.wait;
          recorded = true;
          return json({ session_key: "k", item: { ...before, read: true } });
        },
      },
    );
    open(1);
    await shows("web", 1);
    opening.release();
    await waitFor(() => expect(recorded).toBe(true));
    await settle();
    expect(body()).toHaveTextContent("Web page of 1");
  });
});

it.each([
  ["with no web address", { url: "" }],
  ["that retention trimmed", { trimmed: true }],
])("draws no line for an article %s", async (_what, over) => {
  server({ 1: { ...onFeed(1), ...over } });
  open(1);
  await screen.findByRole("heading", { level: 1, name: "Article number 1" });
  expect(screen.queryByTestId("full-text-line")).toBeNull();
});

/** A switch whose answer is lost: the server may have stored it, and only a read that reaches the server can tell. */
describe("a switch whose answer is lost", () => {
  const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));
  const boom = () => json({ error: "server_error", message: "boom" }, 500);
  /**
   * Article 1 on its feed's text, article 2 of the same feed. A switch is stored as `stores` (the feed's choice), then
   * answered by `fails`; while `later` is set, the next switch is answered by it instead. Reads of article 1 answer as
   * `read.now`: live, from the service worker's copy of before the switch, with an error, or once a promise settles.
   */
  function lost({ fails = boom as () => Response | Promise<Response>, stores = "web" as FeedTextMode } = {}) {
    const held: Record<number, ItemDetail> = { 1: onFeed(1), 2: onFeed(2) };
    const before = onFeed(1);
    // `once`: the next read to finish after waiting on `now` answers from the service worker's copy, or with an error.
    const read: { now: "live" | "cached" | "failing" | Promise<void>; once?: "cached" | "failing" } = { now: "live" };
    const next: { later?: () => Response } = {};
    const { calls } = server(
      held,
      {
        1: () => {
          if (next.later) return next.later();
          held[1] = onFeed(1, { mode: 1, effective: 1, error: "timeout", feed_mode: stores, source: "article" });
          return fails();
        },
      },
      {
        "GET /api/items/1001": async () => {
          const r = read.now;
          if (r === "cached") return json(before, 200, { "X-Kipple-Cache": "1" });
          if (r === "failing") return boom();
          if (r !== "live") await r;
          const once = read.once;
          read.once = undefined;
          if (once === "cached") return json(before, 200, { "X-Kipple-Cache": "1" });
          if (once === "failing") return boom();
          return json(held[1]);
        },
        "PUT /api/items/1001/star": () => json({ starred: true, restored: false }),
      },
    );
    return { held, read, next, calls };
  }
  const offline = () => {
    throw new TypeError("Failed to fetch");
  };

  it("frees the line as soon as the request fails, while the article is read again", async () => {
    const { read } = lost();
    open(1);
    const user = userEvent.setup();
    await shows("feed", 1);
    let release!: () => void;
    read.now = new Promise<void>((r) => (release = r));
    await user.click(lineButton());
    expect((await screen.findAllByText(/Couldn't load the full article/)).length).toBeGreaterThan(0);
    await waitFor(() => expect(line()).toHaveTextContent("Feed text·Show web page"));
    expect(lineButton()).not.toHaveAttribute("aria-disabled");
    expect(toolbarButton()).not.toHaveAttribute("aria-disabled");
    release();
    expect(await screen.findByText("This feed now opens on the web page.")).toBeInTheDocument();
  });

  it("keeps the article and the feed's other articles when the read after it fails too", async () => {
    const { read } = lost();
    const client = makeQueryClient({ retry: false });
    open(1, client);
    await shows("feed", 1);
    client.setQueryData(keys.item("1002"), onFeed(2));
    read.now = "failing";
    await userEvent.setup().click(lineButton());
    expect((await screen.findAllByText(/Couldn't load the full article/)).length).toBeGreaterThan(0);
    await settle();
    await settle();
    await shows("feed", 1);
    expect(screen.queryByText("Couldn't open this article")).toBeNull();
    expect(client.getQueryData(keys.item("1002"))).toBeDefined();
    expect(screen.queryByText(/This feed now/)).toBeNull();
  });

  it("takes no answer from the service worker's copy, and offers the ways back once a read reaches the server", async () => {
    const { read, calls } = lost({ fails: offline });
    open(1);
    await shows("feed", 1);
    read.now = "cached";
    const before = reads(calls, 1);
    await userEvent.setup().click(lineButton());
    expect((await screen.findAllByText(/Couldn't load the full article/)).length).toBeGreaterThan(0);
    await waitFor(() => expect(reads(calls, 1)).toBeGreaterThan(before));
    await settle();
    expect(screen.queryByText(/This feed now/)).toBeNull();
    // The connection comes back while the article is still open.
    read.now = "live";
    act(() => setOnline(true));
    expect(await screen.findByText("This feed now opens on the web page.")).toBeInTheDocument();
  });

  it("asks again when the connection comes back while the read after it is still on its way", async () => {
    const { read, calls } = lost({ fails: offline });
    open(1);
    await shows("feed", 1);
    let release!: () => void;
    read.now = new Promise<void>((r) => (release = r));
    read.once = "cached";
    const before = reads(calls, 1);
    await userEvent.setup().click(lineButton());
    expect((await screen.findAllByText(/Couldn't load the full article/)).length).toBeGreaterThan(0);
    await waitFor(() => expect(reads(calls, 1)).toBeGreaterThan(before));
    // Read past the service worker's copy.
    const fresh = calls.filter((c) => c.method === "GET" && c.url.pathname === "/api/items/1001" && new Headers(c.init?.headers).get("X-Kipple-Fresh") === "1");
    expect(fresh).toHaveLength(1);
    act(() => setOnline(true));
    release();
    expect(await screen.findByText("This feed now opens on the web page.")).toBeInTheDocument();
  });

  it("drops the comparison when the article is left", async () => {
    const { read, calls } = lost({ fails: offline });
    open(1);
    const user = userEvent.setup();
    await shows("feed", 1);
    read.now = "cached";
    await user.click(lineButton());
    expect((await screen.findAllByText(/Couldn't load the full article/)).length).toBeGreaterThan(0);
    await settle();
    await user.click(screen.getByRole("button", { name: "Next article" }));
    await waitFor(() => expect(body()).toHaveTextContent("of 2"));
    const before = reads(calls, 1);
    read.now = "live";
    act(() => setOnline(true));
    await settle();
    await settle();
    expect(reads(calls, 1)).toBe(before);
  });

  it.each([
    ["takes back that the feed kept its choice once the server is found to hold the switch", "live", 0],
    ["goes on saying that the feed kept its choice when the read after it fails too", "failing", 1],
  ] as const)("%s, the article being left", async (_what, then, left) => {
    let fail!: () => void;
    const { read, calls } = lost({ fails: () => new Promise<Response>((r) => (fail = () => r(boom()))) });
    open(1);
    const user = userEvent.setup();
    await shows("feed", 1);
    await user.click(lineButton());
    await user.click(screen.getByRole("button", { name: "Next article" }));
    await waitFor(() => expect(body()).toHaveTextContent("of 2"));
    let answer!: () => void;
    read.now = new Promise<void>((r) => (answer = r));
    const before = reads(calls, 1);
    fail();
    const said = within(screen.getByTestId("toast-region"));
    expect(await said.findByText(/^Couldn't change how Example Feed opens\./)).toBeInTheDocument();
    await waitFor(() => expect(reads(calls, 1)).toBe(before + 1));
    if (then === "failing") read.once = then;
    answer();
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(said.queryAllByText(/^Couldn't change how Example Feed opens\./)).toHaveLength(left);
    expect(said.queryByText(/This feed now/)).toBeNull();
  });

  it("drops the comparison when a newer request about the article starts", async () => {
    const { read, next, held } = lost({ fails: offline });
    open(1);
    const user = userEvent.setup();
    await shows("feed", 1);
    read.now = "cached";
    await user.click(lineButton());
    expect((await screen.findAllByText(/Couldn't load the full article/)).length).toBeGreaterThan(0);
    await settle();
    // Asked again: the server already holds the feed's choice, so this answer replaces nothing.
    next.later = () => {
      held[1] = onPage(1, { mode: 1, feed_mode: "web", source: "article" });
      return answer(held[1], { chose: true });
    };
    await user.click(lineButton());
    await shows("web", 1);
    // The retry's answer replaces nothing, but the feed's choice differs from the one the page held: that is said.
    expect(await screen.findByText("This feed now opens on the web page.")).toBeInTheDocument();
    read.now = "live";
    act(() => setOnline(true));
    await settle();
    await settle();
    expect(screen.getAllByRole("button", { name: "Undo" })).toHaveLength(1);
  });

  it("keeps the comparison when the article is starred meanwhile", async () => {
    const { read } = lost({ fails: offline });
    open(1);
    const user = userEvent.setup();
    await shows("feed", 1);
    read.now = "cached";
    await user.click(lineButton());
    expect((await screen.findAllByText(/Couldn't load the full article/)).length).toBeGreaterThan(0);
    await settle();
    // The star's answer brings the connection back, and the read it starts reaches the server.
    read.now = "live";
    await user.click(screen.getByRole("button", { name: "Star" }));
    expect(await screen.findByText("This feed now opens on the web page.")).toBeInTheDocument();
  });

  it("offers no ways back when the server holds a choice of the feed this request did not ask for", async () => {
    const { read } = lost({ stores: "feed" });
    const client = makeQueryClient({ retry: false });
    open(1, client);
    await shows("feed", 1);
    client.setQueryData(keys.item("1002"), onFeed(2));
    read.now = "live";
    await userEvent.setup().click(lineButton());
    expect((await screen.findAllByText(/Couldn't load the full article/)).length).toBeGreaterThan(0);
    // The feed's choice did change, so what is held for it is read again.
    await waitFor(() => expect(client.getQueryData(keys.item("1002"))).toBeUndefined());
    await settle();
    expect(screen.queryByText(/This feed now/)).toBeNull();
  });

  it("offers the ways back no more when a failed Undo was stored", async () => {
    const held = { 1: onPage(1) };
    const { calls } = server(held, {
      1: (_u, sent) => {
        if ((sent as { mode?: 0 | null }).mode === 0) {
          held[1] = onFeed(1, { mode: 0, feed_mode: "feed", source: "article" });
          return answer(held[1], { chose: true, replaced: { mode: null, feed_mode: "adapt" } });
        }
        // Undo is stored, then its answer is lost.
        held[1] = onPage(1);
        return boom();
      },
    });
    open(1);
    const user = userEvent.setup();
    await shows("web", 1);
    await user.click(screen.getByRole("button", { name: "Show feed text" }));
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    expect((await screen.findAllByText(/Couldn't change how Example Feed opens/)).length).toBeGreaterThan(0);
    await shows("web", 1);
    expect((await screen.findAllByText("Changed back.")).length).toBeGreaterThan(0);
    // The feed did change, so the message that it could not be is gone.
    expect(within(screen.getByTestId("toast-region")).queryByText(/Couldn't change how/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    expect(asked(calls)).toHaveLength(2);
  });
});
