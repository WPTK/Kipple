import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import App, { makeQueryClient } from "@/App";
import { authStore } from "@/api/client";
import { initialLive, liveStore } from "@/api/events";
import type { ItemDetail } from "@/api/types";
import { resetDevicePrefs, updateDevicePrefs } from "@/lib/devicePrefs";
import { setBrowserOnline, setOnline } from "@/lib/offlineState";
import { initStatsQueue, resetStatsForTests } from "@/lib/statsSender";
import { clearToasts } from "@/shell/toasts";
import { clearListMemory } from "./ListPane";
import { bootstrap, card, detail, json, mockFetch, pageOf } from "@/test/mockApi";

class NoES {
  addEventListener() {}
  close() {}
}

const beacon = vi.fn();
let stopStats: (() => void) | undefined;

beforeEach(() => {
  vi.stubGlobal("EventSource", NoES);
  beacon.mockReset().mockReturnValue(true);
  vi.stubGlobal("navigator", { userAgent: "test", onLine: true, sendBeacon: beacon });
  clearToasts();
  clearListMemory();
  authStore.set("unknown");
  liveStore.set(initialLive);
  resetDevicePrefs();
  resetStatsForTests();
  setBrowserOnline(true);
  setOnline(true);
  updateDevicePrefs({ peekSeen: true, layout: "inbox", linkTarget: "new" });
});
afterEach(() => {
  vi.useRealTimers();
  stopStats?.();
  stopStats = undefined;
  resetStatsForTests();
  setBrowserOnline(true);
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

/** Opens article 1001 as `over` has it and waits for it to be drawn. */
async function openArticle(over: Partial<ItemDetail> = {}) {
  mockFetch({
    "GET /api/bootstrap": () => json(bootstrap),
    "GET /api/items": () => json(pageOf([card(1), card(2)])),
    "GET /api/status": () => json({ runs: [], inflight: 0, unread_total: 3 }),
    "GET /api/items/1001": () => json(detail(1, over)),
    "POST /api/items/1001/open": () => json({ session_key: "k", item: detail(1, { ...over, read: true }) }),
  });
  window.history.replaceState({ idx: 0 }, "", "/i/1001?from=unread");
  const client = makeQueryClient({ retry: false });
  stopStats = initStatsQueue(client); // as main.tsx does: the sender reads the setting from this client
  render(<App client={client} />);
  return screen.findByRole("heading", { level: 1, name: over.title ?? "Article number 1" });
}
const titleLink = () => screen.queryByRole("link", { name: "Article number 1, opens the original" });
const siteLink = () => screen.queryByRole("link", { name: /, opens the website$/ });
const endLink = () => screen.queryByRole("link", { name: "Open original" });
const feedWith = (site_url: string) => ({ id: "1", title: "Example Feed", site_url });
const originals = () =>
  beacon.mock.calls
    .flatMap(([, b]) => (JSON.parse(b as string) as { events: { kind: string; item_id: number }[] }).events)
    .filter((e) => e.kind === "open_original")
    .map((e) => e.item_id);
/** A real press on the link, with jsdom's attempt to leave the page stopped. */
function press(link: HTMLElement) {
  const stay = (e: Event) => e.preventDefault();
  window.addEventListener("click", stay);
  fireEvent.click(link);
  window.removeEventListener("click", stay);
}

describe("an article's links to the original and to its site", () => {
  it("makes the title a link to the original, in a heading still named by the title alone", async () => {
    const heading = await openArticle();
    const link = titleLink()!;
    expect(heading).toContainElement(link);
    expect(heading.textContent).toBe("Article number 1");
    expect(link).toHaveAttribute("href", "https://example.com/a/1");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    // Marked as a link: an arrow after the title, and an underline on hover; keyboard focus gets the ring (#971).
    expect(link.querySelector("svg[aria-hidden='true']")).not.toBeNull();
    expect(link).toHaveClass("hover:underline", "any-pointer-coarse:pb-3");
    // The feed name above it still goes to the feed's list inside the app.
    expect(screen.getByText("Example Feed", { selector: "header a" })).toHaveAttribute("href", "/l?feed=1");
  });

  it("shows the site's host name without www under the byline, linking to the site's home page", async () => {
    await openArticle({ feed: feedWith("https://www.news.example.org/home/") });
    const link = siteLink()!;
    expect(link).toHaveAccessibleName("news.example.org, opens the website");
    expect(link).toHaveTextContent("news.example.org");
    expect(link).toHaveAttribute("href", "https://www.news.example.org/home/");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(link).toHaveClass("min-h-11");
    // Directly under the byline, in the article's header.
    expect(link.closest("p")!.previousElementSibling!.textContent).toMatch(/^Ada · /);
    expect(link.closest("header")).not.toBeNull();
  });

  it.each([
    ["no site address", ""],
    ["a site address that is not http", "javascript:alert(1)"],
  ])("with %s, the source line goes to the origin of the article's address", async (_, site) => {
    await openArticle({ url: "https://www.blog.example.net:8443/posts/7?x=1", feed: feedWith(site) });
    expect(siteLink()).toHaveAttribute("href", "https://www.blog.example.net:8443/");
    expect(siteLink()).toHaveAccessibleName("blog.example.net, opens the website");
  });

  it("repeats Open original at the end of the text, under the name the menu uses", async () => {
    await openArticle();
    const link = endLink()!;
    expect(link).toHaveAttribute("href", "https://example.com/a/1");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(link).toHaveClass("min-h-11");
    expect(screen.getByTestId("article-body").compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("opens in this tab when the device says so", async () => {
    updateDevicePrefs({ linkTarget: "same" });
    await openArticle();
    for (const link of [titleLink()!, siteLink()!, endLink()!]) {
      expect(link).not.toHaveAttribute("target");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
    }
  });

  it.each(["same", "new"] as const)("records open_original for the title and the end link, opening in the %s tab", async (linkTarget) => {
    updateDevicePrefs({ linkTarget });
    await openArticle();
    press(titleLink()!);
    await waitFor(() => expect(originals()).toEqual([1001]));
    press(endLink()!);
    expect(originals()).toEqual([1001, 1001]);
    // Handed to sendBeacon at the press, so leaving the page in this tab cannot lose it.
    expect(beacon.mock.calls[0]![0]).toBe("/api/stats/events");
  });

  it("records a middle click, which opens a new tab, and not a right click", async () => {
    await openArticle();
    fireEvent(titleLink()!, new MouseEvent("auxclick", { bubbles: true, button: 2 }));
    expect(originals()).toEqual([]);
    fireEvent(titleLink()!, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    await waitFor(() => expect(originals()).toEqual([1001]));
  });

  it("does not count the site link as opening the original", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    await openArticle();
    press(siteLink()!);
    await vi.advanceTimersByTimeAsync(20);
    expect(originals()).toEqual([]);
  });

  it("an article with no address, and no site address, shows none of the links", async () => {
    const heading = await openArticle({ url: "", feed: feedWith("") });
    expect(within(heading).queryByRole("link")).toBeNull();
    expect(heading).not.toHaveAttribute("aria-label");
    expect(siteLink()).toBeNull();
    expect(endLink()).toBeNull();
  });

  it.each(["", "javascript:alert(1)"])("an article with no usable address (%o) keeps the source line for a feed that has a site", async (url) => {
    const heading = await openArticle({ url });
    expect(within(heading).queryByRole("link")).toBeNull();
    expect(endLink()).toBeNull();
    expect(siteLink()).toHaveAttribute("href", "https://example.com/");
  });

  it("offline, offers none of them, as the Open original button is not offered", async () => {
    const heading = await openArticle();
    act(() => setBrowserOnline(false));
    expect(within(heading).queryByRole("link")).toBeNull();
    expect(heading).toHaveTextContent("Article number 1");
    expect(siteLink()).toBeNull();
    expect(endLink()).toBeNull();
    act(() => setBrowserOnline(true));
    expect(titleLink()).not.toBeNull();
  });

  it("a removed article keeps the title and source links, with the one Open original button and no second link", async () => {
    await openArticle({ trimmed: true, content_html: "" });
    expect(titleLink()).not.toBeNull();
    expect(siteLink()).not.toBeNull();
    expect(endLink()).toBeNull();
    expect(screen.getByRole("button", { name: "Open original" })).toBeTruthy();
  });
});
