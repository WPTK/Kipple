import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App, { makeQueryClient } from "@/App";
import { authStore } from "@/api/client";
import { liveStore, initialLive } from "@/api/events";
import type { HealthFeed } from "@/api/admin";
import type { Feed } from "@/api/types";
import { failureReason, nextFetchAt, retryLabel } from "@/lib/feedStatus";
import { wide as stubWide } from "@/test/media";
import { bootstrap, json, mockFetch, pageOf } from "@/test/mockApi";
import { looksPrivate } from "./feeds/AddFeedDialog";

// Repairing a feed that can't be fetched: the reason in words, when it last worked and tries again, and the two ways out.

class NoES {
  addEventListener() {}
  close() {}
}

const failing: Feed = { ...bootstrap.feeds[0]!, unread: 0, status: "erroring", last_error: "lookup x.test: no such host", last_error_class: "dns" };
const nowS = Math.floor(Date.now() / 1000);
const health = (over: Partial<HealthFeed> = {}): HealthFeed => ({
  id: failing.id, title: failing.title, url: "https://x.test/feed", url_original: null, status: "erroring", redirect_pending: false, notices: [], enabled: true, disabled_reason: null,
  last_success_at: nowS - 3 * 3600, last_fetch_at: nowS - 60, last_error_at: nowS - 60, last_error_class: "dns", last_error: "lookup x.test: no such host", last_status: null, consecutive_failures: 2,
  current_delay_s: 3600, next_fetch_at: nowS + 3600, redirect_to: null, redirect_kind: null, redirect_count: 0, redirect_owner: null, last_new_items_at: null, trimmed_unread_count: 0,
  trimmed_unread_since: null, host_throttled_until: null, ...over,
});
const healthBody = (feeds: HealthFeed[]) => ({ feeds, reader_last_seen_at: null, snapshot: { last_at: null, last_error: null }, clock: { ahead_s: 0 }, db: { db_bytes: 1, wal_bytes: 0, backup_bytes: 0, imgcache_bytes: 0 }, unread_total: 0 });
const detail = { ...failing, url: "https://x.test/feed", url_original: null, custom_title: null, position: 0, enabled: true, disabled_reason: null, dedup_mode: "auto", rekey_pending: false, user_agent: null, has_http_auth: false, ignore_http_cache: false, disable_http2: false, allow_insecure_tls: false, allow_private_net: false, next_fetch_at: nowS + 3600 };

function go(path: string, feeds: HealthFeed[] = [health()], extra: Record<string, () => Response | Promise<Response>> = {}) {
  const m = mockFetch({
    "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [failing], counts: { unread: 0, starred: 0 } }),
    "GET /api/items": () => json(pageOf([])),
    "GET /api/health/feeds": () => json(healthBody(feeds)),
    "GET /api/feeds/1": () => json(detail),
    ...extra,
  });
  window.history.replaceState({ idx: 0 }, "", path);
  render(<App client={makeQueryClient({ retry: false })} />);
  return m;
}

beforeEach(() => {
  authStore.set("unknown");
  liveStore.set(initialLive);
  vi.stubGlobal("EventSource", NoES);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("failure words", () => {
  it("maps each cause to reader words and never shows the server's text", () => {
    expect(failureReason({ last_error_class: "dns", last_error: "lookup x: no such host" })).toBe("This address does not exist");
    expect(failureReason({ last_error_class: "connect", last_error: "dial tcp: refused" })).toBe("Kipple can't connect to this address");
    expect(failureReason({ last_error_class: "parse", last_error: "not a feed: x" })).toBe("The reply isn't a feed");
    expect(failureReason({ last_error_class: "http", last_error: "HTTP 404" })).toBe("The site says this feed isn't there");
    expect(failureReason({ last_error_class: "http", last_error: "HTTP 503" })).toBe("The site had a problem answering");
    expect(failureReason({ last_error: "something" })).toBe("Kipple couldn't read this feed");
  });

  it("calls an address missing only when the lookup says so, not when the lookup itself failed", () => {
    for (const last_error of ["lookup x.test on 127.0.0.11:53: server misbehaving", "lookup x.test: i/o timeout"]) {
      expect(failureReason({ last_error_class: "dns", last_error })).toBe("Kipple couldn't look up this address");
    }
  });

  it("tells the three redirects Kipple does not follow apart", () => {
    const why = (last_error: string) => failureReason({ last_error_class: "redirect_loop", last_error });
    expect(why("stopped after 5 redirects")).toBe("The address keeps redirecting");
    expect(why("the feed redirects from https to plain http, which Kipple does not follow; if you trust that site, edit the feed to its http address")).toBe("The address redirects to one without a secure connection, which Kipple doesn't follow");
    expect(why("the address redirects to something other than a web address, which Kipple does not follow")).toBe("The address redirects to something that isn't a web address");
  });

  it("the next fetch is not before the site's wait is over", () => {
    expect(nextFetchAt({ next_fetch_at: 100, host_throttled_until: 900 })).toBe(900);
    expect(nextFetchAt({ next_fetch_at: 1000, host_throttled_until: 900 })).toBe(1000);
    expect(nextFetchAt({ next_fetch_at: 100, host_throttled_until: null })).toBe(100);
    expect(nextFetchAt({ next_fetch_at: null, host_throttled_until: null })).toBeNull();
  });

  it("names a login only for a site that asks for one", () => {
    expect(failureReason({ last_error_class: "http", last_error: "HTTP 401 Unauthorized" })).toBe("The site asks for a login");
    expect(failureReason({ last_error_class: "http", last_error: "HTTP 403 Forbidden" })).toBe("The site won't let Kipple read this feed");
  });

  it("says when Kipple tries again", () => {
    const now = 1_000_000_000_000;
    expect(retryLabel(now / 1000 + 3600, now)).toBe("Trying again in 1 hour");
    expect(retryLabel(now / 1000 - 10, now)).toBe("Trying again shortly");
    expect(retryLabel(null, now)).toBe("");
  });
});

describe("an address on the reader's own network", () => {
  it("is recognised as it is typed", () => {
    for (const a of ["127.0.0.1:8080/feed", "http://10.1.2.3/f", "192.168.1.5", "172.20.0.1", "nas.local/rss", "localhost:3000"]) expect(looksPrivate(a), a).toBe(true);
    for (const a of ["example.com/feed.xml", "https://172.32.0.1/f", "8.8.8.8", ""]) expect(looksPrivate(a), a).toBe(false);
  });
});

describe("the repair surface", () => {
  it("sits in the feed's empty list with the facts and both buttons, and opens the editor on the address", async () => {
    go("/l?feed=1");
    const user = userEvent.setup();
    const box = await screen.findByTestId("feed-repair");
    expect(await within(box).findByText(/Last worked 3 hours ago\. Trying again in 1 hour\./)).toBeInTheDocument();
    await user.click(within(box).getByRole("button", { name: /^Edit address of/ }));
    const dlg = await screen.findByRole("dialog", { name: "Edit feed" });
    expect(await within(dlg).findByTestId("feed-reason")).toHaveTextContent("This address does not exist.");
    const address = await within(dlg).findByLabelText("Feed address");
    await waitFor(() => expect(address).toHaveFocus());
    expect(within(dlg).getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("for a feed that asks for a login, the row and Edit feed say where to type it, and saving it fetches the feed", async () => {
    const locked = { ...failing, last_error_class: "http", last_error: "HTTP 401 Unauthorized" };
    const m = go("/health", [health({ last_error_class: "http", last_error: "HTTP 401 Unauthorized" })], {
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [locked] }),
      "GET /api/feeds/1": () => json({ ...detail, ...locked }),
      "PATCH /api/feeds/1": () => json({ ...detail, has_http_auth: true }),
    });
    const user = userEvent.setup();
    expect((await screen.findAllByText("The site asks for a login.")).length).toBeGreaterThan(0);
    expect(screen.getByText("Type the login in Edit feed, under Advanced.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Edit address of/ })).toBeNull(); // the address is not what is wrong
    await user.click(screen.getByRole("button", { name: `Edit feed ${failing.title}` }));
    const dlg = await screen.findByRole("dialog", { name: "Edit feed" });
    expect(await within(dlg).findByLabelText("Feed address")).not.toHaveFocus();
    expect(await within(dlg).findByTestId("feed-reason")).toHaveTextContent("The site asks for a login.Type it under Advanced, in Login for this feed.");
    await user.click(within(dlg).getByRole("button", { name: "Advanced" }));
    await user.type(within(dlg).getByLabelText("Login for this feed"), "bob:pw");
    await user.click(within(dlg).getByRole("button", { name: "Save" }));
    expect((await screen.findAllByText("Login saved. Kipple is fetching it now.")).length).toBeGreaterThan(0);
    expect(JSON.parse(String(m.calls.find((c) => c.method === "PATCH")!.init?.body))).toEqual({ http_auth: "bob:pw" });
  });

  it.each([
    ["ssrf", "192.168.1.5 is not a public address", "Allow addresses on my own network"],
    ["tls", "x509: certificate signed by unknown authority", "Allow an invalid security certificate"],
  ])("Edit feed says which box allows a server on the reader's own network (%s)", async (last_error_class, last_error, box) => {
    const own = { last_error_class, last_error };
    go("/health", [health(own)], { "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [{ ...failing, ...own }] }), "GET /api/feeds/1": () => json({ ...detail, ...own }) });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Edit address of/ }));
    const dlg = await screen.findByRole("dialog", { name: "Edit feed" });
    expect(await within(dlg).findByTestId("feed-reason")).toHaveTextContent(`tick ${box} under Unsafe options.`);
    await user.click(within(dlg).getByRole("button", { name: "Unsafe options" }));
    expect(within(dlg).getByLabelText(box)).not.toBeChecked();
  });

  it("the empty list of a feed that asks for a login says where to type it", async () => {
    const locked = { ...failing, last_error_class: "http", last_error: "HTTP 401 Unauthorized" };
    go("/l?feed=1", [health({ last_error_class: "http", last_error: "HTTP 401 Unauthorized" })], { "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [locked], counts: { unread: 0, starred: 0 } }) });
    const box = await screen.findByTestId("feed-repair");
    expect(within(box).getByText("Type the login in Edit feed, under Advanced.")).toBeInTheDocument();
    expect(within(box).getByRole("button", { name: `Edit feed ${failing.title}` })).toBeInTheDocument();
  });

  it("Try now fetches the feed at once and says how it went", async () => {
    const m = go("/l?feed=1", [health()], { "POST /api/feeds/1/refresh": () => json({ outcome: "error", error: "lookup x.test: no such host", error_class: "dns" }) });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Try now/ }));
    await waitFor(() => expect(m.calls.some((c) => c.method === "POST" && c.url.pathname === "/api/feeds/1/refresh")).toBe(true));
    expect((await screen.findAllByText(/still can't be fetched: this address does not exist\./)).length).toBeGreaterThan(0);
  });

  it("Try now keeps the keyboard's place while it fetches, and a second press does nothing", async () => {
    let answer = (_: Response) => undefined as void;
    const m = go("/l?feed=1", [health()], { "POST /api/feeds/1/refresh": () => new Promise<Response>((r) => (answer = r)) });
    const user = userEvent.setup();
    const btn = await screen.findByRole("button", { name: /^Try now/ });
    btn.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(btn).toHaveAttribute("aria-disabled", "true"));
    expect(btn).not.toHaveAttribute("disabled"); // a disabled button drops the focus in a browser
    await user.keyboard("{Enter}");
    answer(json({ outcome: "error", error: "lookup x.test: no such host", error_class: "dns" }));
    await waitFor(() => expect(btn).not.toHaveAttribute("aria-disabled"));
    expect(btn).toHaveFocus();
    expect(m.calls.filter((c) => c.method === "POST" && c.url.pathname === "/api/feeds/1/refresh")).toHaveLength(1);
  });

  it("a repair that takes the buttons off the page hands the keyboard's place to the list", async () => {
    let done = false;
    go("/l?feed=1", [health()], {
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [done ? { ...failing, status: "ok", last_error: null, last_error_class: null } : failing], counts: { unread: 0, starred: 0 } }),
      "POST /api/feeds/1/refresh": () => ((done = true), json({ outcome: "ok", new_items: 0, error: null, error_class: null })),
    });
    const box = await screen.findByTestId("feed-repair");
    const list = screen.getByTestId("list-scroll");
    within(box).getByRole("button", { name: /^Try now/ }).focus();
    await userEvent.setup().keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByTestId("feed-repair")).toBeNull());
    expect(list).toHaveFocus();
  });

  it("is on the Feed health row with the server's text behind Details", async () => {
    go("/health");
    const user = userEvent.setup();
    expect((await screen.findAllByText("This address does not exist.")).length).toBeGreaterThan(0);
    expect(screen.getByTestId("health-summary")).toHaveTextContent("1 feed needs attention");
    expect(screen.queryAllByText("lookup x.test: no such host")).toHaveLength(0);
    await user.click(screen.getAllByText("Details")[0]!);
    expect(screen.getAllByText("lookup x.test: no such host")[0]).toBeVisible();
    await user.click(screen.getAllByRole("button", { name: /^Edit address of/ })[0]!);
    const dlg = await screen.findByRole("dialog", { name: "Edit feed" });
    await waitFor(() => expect(within(dlg).getByLabelText("Feed address")).toHaveFocus());
  });

  it("Edit address brings the whole address field into view, not only the text cursor in it", async () => {
    const seen = vi.spyOn(Element.prototype, "scrollIntoView");
    go("/health");
    await userEvent.setup().click((await screen.findAllByRole("button", { name: /^Edit address of/ }))[0]!);
    const address = await within(await screen.findByRole("dialog", { name: "Edit feed" })).findByLabelText("Feed address");
    await waitFor(() => expect(address).toHaveFocus());
    expect(seen.mock.contexts).toContain(address);
    seen.mockRestore();
  });

  it("Enter in a field of Edit feed saves, and does nothing before anything changed", async () => {
    const m = go("/health", [health()], { "PATCH /api/feeds/1": () => json(detail) });
    const user = userEvent.setup();
    await user.click((await screen.findAllByRole("button", { name: /^Edit address of/ }))[0]!);
    const dlg = await screen.findByRole("dialog", { name: "Edit feed" });
    const title = await within(dlg).findByLabelText("Title");
    await user.type(title, "{Enter}");
    expect(dlg).toBeInTheDocument();
    await user.type(title, "Mine");
    // An address without its https:// is the server's to judge, not the browser's.
    const address = within(dlg).getByLabelText("Feed address");
    await user.clear(address);
    await user.type(address, "y.test/feed{Enter}");
    await waitFor(() => expect(dlg).not.toBeInTheDocument());
    expect(m.calls.filter((c) => c.method === "PATCH").map((c) => JSON.parse(String(c.init?.body)) as unknown)).toEqual([{ custom_title: "Mine", url: "y.test/feed" }]);
  });

  it("an emptied Title in Edit feed shows the feed's own title, not the name it was given", async () => {
    go("/health", [health()], { "GET /api/feeds/1": () => json({ ...detail, title: "Mine", custom_title: "Mine", own_title: "The feed's own" }) });
    const user = userEvent.setup();
    await user.click((await screen.findAllByRole("button", { name: /^Edit address of/ }))[0]!);
    const title = await within(await screen.findByRole("dialog", { name: "Edit feed" })).findByLabelText("Title");
    expect(title).toHaveValue("Mine");
    expect(title).toHaveAttribute("placeholder", "The feed's own");
  });

  it("the summary line is the filter", async () => {
    go("/health", [health(), health({ id: "9", title: "Fine", status: "ok", last_error: null, last_error_class: null, consecutive_failures: 0 })]);
    const user = userEvent.setup();
    const summary = await screen.findByTestId("health-summary");
    expect(summary).toHaveTextContent("1 feed needs attention. 1 working.");
    expect(screen.getByText("Fine")).toBeInTheDocument();
    await user.click(within(summary).getByRole("button", { name: "1 feed needs attention" }));
    expect(screen.queryByText("Fine")).toBeNull();
    // Show all goes away when it is pressed: the keyboard's place moves to the filter it ended.
    within(summary).getByRole("button", { name: "Show all" }).focus();
    await user.keyboard("{Enter}");
    expect(within(summary).queryByRole("button", { name: "Show all" })).toBeNull();
    expect(within(summary).getByRole("button", { name: "1 feed needs attention" })).toHaveFocus();
    expect(screen.getByText("Fine")).toBeInTheDocument();
  });
});

describe("a site that Kipple leaves alone for a while", () => {
  const until = nowS + 2 * 3600;
  const waiting = (over: Partial<HealthFeed> = {}): HealthFeed =>
    health({ id: "9", title: "Peer feed", status: "throttled", last_error: null, last_error_class: null, last_error_at: null, consecutive_failures: 0, next_fetch_at: nowS + 1800, host_throttled_until: until, ...over });
  const skipped = () => json({ outcome: "skipped", new_items: 0, error_class: null, error: null, host_throttled_until: until });
  const notFetched = (name: string) => new RegExp(`${name} was not fetched\\. The site was busy, so Kipple waits until .*\\d.* before it asks again\\.`);

  it.each([["wide", true], ["phone", false]])("Feed health says why a feed waits, and the time it is really fetched (%s)", async (_name, wide) => {
    if (wide) stubWide();
    go("/health", [waiting()]);
    expect(await screen.findByText(/^The site was busy, so Kipple waits until .*\d.* before it asks again\.$/)).toBeInTheDocument();
    expect(screen.getByText("in 2 hours")).toBeInTheDocument();
    expect(screen.queryByText("in 30 minutes")).toBeNull();
  });

  it("a failing feed's own page names the later time too", async () => {
    go("/l?feed=1", [health({ next_fetch_at: nowS + 1800, host_throttled_until: until })]);
    expect(await within(await screen.findByTestId("feed-repair")).findByText(/Trying again in 2 hours\./)).toBeInTheDocument();
  });

  it("Try now does not say the feed works again", async () => {
    go("/l?feed=1", [health()], { "POST /api/feeds/1/refresh": skipped });
    await userEvent.setup().click(await screen.findByRole("button", { name: /^Try now/ }));
    expect((await screen.findAllByText(notFetched(failing.title))).length).toBeGreaterThan(0);
    expect(screen.queryByText(/works again/)).toBeNull();
  });

  it("Refresh now on Feed health does not say there was nothing new, also before the feed list has the feed", async () => {
    go("/health", [waiting()], { "POST /api/feeds/9/refresh": skipped });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Actions for Peer feed/ }));
    await user.click(await screen.findByRole("menuitem", { name: "Refresh now" }));
    expect((await screen.findAllByText(notFetched("Peer feed"))).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Refreshed Peer feed|no new articles/)).toBeNull();
  });

  it("Retry now counts a feed it did not fetch apart", async () => {
    go("/health", [health(), waiting()], { "POST /api/feeds/9/refresh": skipped, "POST /api/feeds/1/refresh": () => json({ outcome: "ok", new_items: 0, error: null, error_class: null }) });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("checkbox", { name: "Select Peer feed" }));
    await user.click(screen.getByRole("button", { name: "Retry now" }));
    expect((await screen.findAllByText("1 feed was not fetched because its site was busy.")).length).toBeGreaterThan(0);
    await user.click(screen.getByRole("checkbox", { name: `Select ${failing.title}` }));
    await user.click(await screen.findByRole("button", { name: "Retry now" }));
    expect((await screen.findAllByText("Retried 1 feed. 1 feed was not fetched because its site was busy.")).length).toBeGreaterThan(0);
  });
});

describe("the keyboard's place on Retry now", () => {
  it("stays on the button while it is Stop and Stopping, and when it is Retry now again", async () => {
    let answer = (_: Response) => undefined as void;
    go("/health", [health()], { "POST /api/feeds/1/refresh": () => new Promise<Response>((r) => (answer = r)) });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("checkbox", { name: `Select ${failing.title}` }));
    screen.getByRole("button", { name: "Retry now" }).focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("button", { name: "Stop" })).toHaveFocus();
    await user.keyboard("{Enter}");
    const stopping = screen.getByRole("button", { name: "Stopping" });
    expect(stopping).toHaveFocus();
    expect(stopping).toBeEnabled(); // aria-disabled: a disabled button drops the focus in a browser
    act(() => answer(json({ outcome: "ok", new_items: 0, error: null, error_class: null })));
    expect(await screen.findByRole("button", { name: "Retry now" })).toHaveFocus();
  });

  it("a held Enter starts the run and does not stop it", async () => {
    let answer = (_: Response) => undefined as void;
    go("/health", [health()], { "POST /api/feeds/1/refresh": () => new Promise<Response>((r) => (answer = r)) });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("checkbox", { name: `Select ${failing.title}` }));
    screen.getByRole("button", { name: "Retry now" }).focus();
    await user.keyboard("{Enter>5/}");
    expect(await screen.findByRole("button", { name: "Stop" })).toHaveFocus();
    act(() => answer(json({ outcome: "ok", new_items: 0, error: null, error_class: null })));
    expect((await screen.findAllByText(/^Retried 1 feed\./)).length).toBeGreaterThan(0);
  });
});

describe("the keyboard's place on Feed health when a repair takes the pressed button away", () => {
  const fixed = { status: "ok", last_error: null, last_error_class: null, last_error_at: null, consecutive_failures: 0 };
  const actionsOf = (name: string) => screen.getByRole("button", { name: `Actions for ${name}` });

  /** Feed health with one failing feed (id 1) among working ones; the server has it repaired once it was fetched. */
  function repairable(over: Partial<HealthFeed> = {}, others = [health({ ...fixed, id: "9", title: "Zebra" })]) {
    let done = false;
    const m = go("/health", [], {
      "GET /api/health/feeds": () => json(healthBody([health(done ? fixed : over), ...others])),
      "POST /api/feeds/1/refresh": () => ((done = true), json({ outcome: "ok", new_items: 0, error: null, error_class: null })),
      "PATCH /api/feeds/1": () => ((done = true), json(detail)),
    });
    return m;
  }

  it.each([["wide", true], ["phone", false]])("Try now hands it to the feed's own menu button (%s)", async (_name, wide) => {
    if (wide) stubWide();
    repairable();
    (await screen.findByRole("button", { name: /^Try now/ })).focus();
    await userEvent.setup().keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Try now/ })).toBeNull());
    expect(actionsOf(failing.title)).toHaveFocus();
  });

  it("Update to new URL does too", async () => {
    repairable({ ...fixed, status: "redirecting", redirect_pending: true, redirect_to: "https://y.test/feed", redirect_kind: "permanent" });
    (await screen.findByRole("button", { name: "Update to new URL" })).focus();
    await userEvent.setup().keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Update to new URL" })).toBeNull());
    expect(actionsOf(failing.title)).toHaveFocus();
  });

  it("a feed that leaves the filter hands it to the feed now in its place", async () => {
    repairable({}, [health({ id: "9", title: "Zebra" })]);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "2 feeds need attention" }));
    screen.getByRole("button", { name: `Try now, ${failing.title}` }).focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("button", { name: `Actions for ${failing.title}` })).toBeNull());
    expect(actionsOf("Zebra")).toHaveFocus();
  });

  it("the last feed of the filter hands it to Show all", async () => {
    repairable();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "1 feed needs attention" }));
    screen.getByRole("button", { name: /^Try now/ }).focus();
    await user.keyboard("{Enter}");
    await screen.findByText("No feeds match.");
    expect(screen.getByRole("button", { name: "Show all" })).toHaveFocus();
  });

  it("leaves the focus alone once the person took it off the button", async () => {
    let answer = (_: Response) => undefined as void;
    let done = false;
    go("/health", [], {
      "GET /api/health/feeds": () => json(healthBody([health(done ? fixed : {})])),
      "POST /api/feeds/1/refresh": () => new Promise<Response>((r) => (answer = r)),
    });
    const user = userEvent.setup();
    const btn = await screen.findByRole("button", { name: /^Try now/ });
    await user.click(btn);
    btn.blur();
    done = true;
    answer(json({ outcome: "ok", new_items: 0, error: null, error_class: null }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Try now/ })).toBeNull());
    expect(document.body).toHaveFocus();
  });
});

describe("an error from before", () => {
  const earlier = { last_error: "HTTP 404", last_error_class: "http", last_error_at: nowS - 7200, consecutive_failures: 0 };

  it.each(["ok", "redirecting", "throttled", "disabled"])("is greyed, without repair buttons, on a feed that does not fail now (%s)", async (status) => {
    go("/health", [health({ ...earlier, status, enabled: status !== "disabled" })]);
    expect(await screen.findByText(/^Earlier error 2 hours ago: The site says this feed isn't there\.$/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^(Try now|Edit address)/ })).toBeNull();
  });

  it("stays in red on a paused feed that was failing, and on a gone one", async () => {
    go("/health", [health({ ...earlier, status: "disabled", enabled: false, consecutive_failures: 3 }), health({ ...earlier, id: "9", title: "Gone feed", status: "dead", enabled: false, last_error_class: "gone" })]);
    expect(await screen.findAllByRole("button", { name: /^Edit address of/ })).toHaveLength(2);
    expect(screen.queryByText(/^Earlier error/)).toBeNull();
  });
});

describe("a feed the site says is gone", () => {
  const dead: Feed = { ...failing, status: "dead", last_error: "HTTP 410", last_error_class: "gone" };
  const deadHealth = (): HealthFeed => health({ status: "dead", enabled: false, disabled_reason: "gone", last_error: "HTTP 410", last_error_class: "gone", next_fetch_at: nowS + 3600 });

  it("offers Edit address but no Try now, which the server would refuse", async () => {
    go("/l?feed=1", [deadHealth()], { "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [dead], counts: { unread: 0, starred: 0 } }) });
    const box = await screen.findByTestId("feed-repair");
    expect(within(box).getByRole("button", { name: /^Edit address of/ })).toBeInTheDocument();
    expect(within(box).queryByRole("button", { name: /^Try now/ })).toBeNull();
  });

  it("is counted once on Feed health, as needing attention and not as paused", async () => {
    go("/health", [deadHealth(), health({ id: "9", title: "Fine", status: "ok", last_error: null, last_error_class: null, consecutive_failures: 0 })], { "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [dead], counts: { unread: 0, starred: 0 } }) });
    const summary = await screen.findByTestId("health-summary");
    expect(summary).toHaveTextContent("1 feed needs attention. 1 working.");
    expect(within(summary).queryByRole("button", { name: /paused/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Try now/ })).toBeNull();
    // Refresh now is for feeds that are switched on; the server answers 409 for this one.
    const user = userEvent.setup();
    await user.click(screen.getAllByRole("button", { name: /^Actions for/ })[0]!);
    expect(await screen.findByRole("menuitem", { name: "Fetch log" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Refresh now" })).toBeNull();
  });

  it("opens Edit feed with Pause this feed unticked", async () => {
    go("/l?feed=1", [deadHealth()], {
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: [dead], counts: { unread: 0, starred: 0 } }),
      "GET /api/feeds/1": () => json({ ...detail, status: "dead", enabled: false, disabled_reason: "gone" }),
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Edit address of/ }));
    const dlg = await screen.findByRole("dialog", { name: "Edit feed" });
    expect(await within(dlg).findByRole("checkbox", { name: /^Pause this feed/ })).not.toBeChecked();
    expect(within(dlg).queryByRole("button", { name: "Refresh now" })).toBeNull();
  });
});

describe("Delete feed", () => {
  it("counts the articles it removes before it asks, and says so on the button", async () => {
    const m = go("/l?feed=1", [health()], { "POST /api/feeds/delete-preview": () => json({ articles: 12 }) });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /^Edit address of/ }));
    const dlg = await screen.findByRole("dialog", { name: "Edit feed" });
    await user.click(await within(dlg).findByRole("button", { name: "Delete feed" }));
    const ask = await screen.findByRole("dialog", { name: /^Delete / });
    expect(await within(ask).findByRole("button", { name: "Delete feed and 12 articles" })).toBeInTheDocument();
    expect(ask).toHaveTextContent("Removes 12 articles. This can't be undone.");
    expect(m.calls.some((c) => c.method === "POST" && c.url.pathname === "/api/feeds/delete-preview")).toBe(true);
  });
});

describe("the empty library's first add", () => {
  it("keeps the dialog through the add, so Feed added and the can't-fetch note are seen", async () => {
    let added = false;
    mockFetch({
      "GET /api/bootstrap": () => json({ ...bootstrap, feeds: added ? [failing] : [], counts: { unread: 0, starred: 0 } }),
      "GET /api/items": () => json(pageOf([])),
      "POST /api/feeds": () => {
        added = true;
        return json({ status: "ok", feed: { id: "1", title: "Brand new" }, fetch: { error: "HTTP 500", error_class: "http" } });
      },
    });
    window.history.replaceState({ idx: 0 }, "", "/l");
    render(<App client={makeQueryClient({ retry: false })} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add your first feed" }));
    const dlg = await screen.findByRole("dialog", { name: "Add feed" });
    await user.type(within(dlg).getByLabelText("Feed or website address"), "https://x.test/feed");
    await user.click(within(dlg).getByRole("button", { name: "Add feed" }));
    const done = await screen.findByRole("dialog", { name: "Feed added" });
    expect(within(done).getByText(/Kipple can't fetch this feed yet/)).toBeInTheDocument();
    // The list now has a feed, so the welcome is gone; the dialog is still there until it is closed.
    await waitFor(() => expect(screen.queryByText("No feeds yet")).toBeNull());
    expect(screen.getByRole("dialog", { name: "Feed added" })).toBeInTheDocument();
    await user.click(within(done).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a first fetch still running after its log could not be read is asked about again", async () => {
    let log: () => Response = () => json({ error: "server_error", message: "boom" }, 500);
    const m = go("/feeds", [], {
      "POST /api/feeds": () => json({ status: "ok", feed: { id: "1", title: "Brand new" }, fetch: { pending: true } }),
      "GET /api/health/feeds/1/log": () => log(),
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add feed" }));
    await user.type(await screen.findByLabelText("Feed or website address"), "https://x.test/feed{Enter}");
    const done = await screen.findByRole("dialog", { name: "Feed added" });
    await waitFor(() => expect(m.calls.some((c) => c.url.pathname.endsWith("/log"))).toBe(true));
    log = () => json([{ id: "8", started_at: nowS, duration_ms: 9000, outcome: "ok", new_items: 3, trimmed_items: 0 }]);
    expect(await within(done).findByText("First fetch finished: 3 articles.", undefined, { timeout: 8000 })).toBeInTheDocument();
  }, 20_000);

  it("a new feed that was removed while its first fetch ran is not said to be fetching", async () => {
    go("/feeds", [], {
      "POST /api/feeds": () => json({ status: "ok", feed: { id: "1", title: "Brand new" }, fetch: { pending: true } }),
      "GET /api/health/feeds/1/log": () => json({ error: "not_found" }, 404),
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add feed" }));
    await user.type(await screen.findByLabelText("Feed or website address"), "https://x.test/feed{Enter}");
    const done = await screen.findByRole("dialog", { name: "Feed added" });
    expect(await within(done).findByText(/^This feed was removed while it was being added, most likely because you already have it\./)).toBeInTheDocument();
    expect(done).not.toHaveTextContent("still fetching");
    expect(within(done).queryByRole("button", { name: "Open feed" })).toBeNull();
  });

  it.each([
    ["how many articles came", { outcome: "ok", new_items: 12, trimmed_items: 2 }, "First fetch finished: 10 articles. Older ones were left out. Edit feed sets how many to keep."],
    ["why it failed", { outcome: "error", new_items: 0, trimmed_items: 0, error: "HTTP 500", error_class: "http" }, /Kipple can't fetch this feed yet: the site had a problem answering\./],
  ])("a first fetch that ends after the answer says %s", async (_what, row, text) => {
    let log: object[] = [{ id: "7", started_at: nowS, duration_ms: 0, outcome: "skipped", new_items: 0, trimmed_items: 0 }];
    const m = go("/feeds", [], {
      "POST /api/feeds": () => json({ status: "ok", feed: { id: "1", title: "Brand new" }, fetch: { pending: true } }),
      "GET /api/health/feeds/1/log": () => json(log),
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add feed" }));
    await user.type(await screen.findByLabelText("Feed or website address"), "https://x.test/feed{Enter}");
    const done = await screen.findByRole("dialog", { name: "Feed added" });
    expect(done).toHaveTextContent("Kipple is still fetching this feed. Articles appear in a moment.");
    log = [{ id: "8", started_at: nowS, duration_ms: 9000, ...row }, ...log];
    expect(await within(done).findByText(text, undefined, { timeout: 8000 })).toBeInTheDocument();
    expect(done).not.toHaveTextContent("still fetching");
    // Told, it stops asking.
    const asked = () => m.calls.filter((c) => c.url.pathname.endsWith("/log")).length;
    const before = asked();
    await act(() => new Promise((r) => setTimeout(r, 2500)));
    expect(asked()).toBe(before);
  }, 20_000);

  it("a page that only led to the feed is not the first fetch: the dialog asks on until the feed itself was fetched", async () => {
    let log: object[] = [{ id: "7", started_at: nowS, duration_ms: 9000, outcome: "ok", new_items: 0, trimmed_items: 0, note: "discovered: https://x.test/ -> https://x.test/feed" }];
    const m = go("/feeds", [], {
      "POST /api/feeds": () => json({ status: "ok", feed: { id: "1", title: "Brand new" }, fetch: { pending: true } }),
      "GET /api/health/feeds/1/log": () => json(log),
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add feed" }));
    await user.type(await screen.findByLabelText("Feed or website address"), "https://x.test/{Enter}");
    const done = await screen.findByRole("dialog", { name: "Feed added" });
    await waitFor(() => expect(m.calls.filter((c) => c.url.pathname.endsWith("/log")).length).toBeGreaterThan(1), { timeout: 8000 });
    expect(done).toHaveTextContent("Kipple is still fetching this feed. Articles appear in a moment.");
    log = [{ id: "8", started_at: nowS, duration_ms: 300, outcome: "ok", new_items: 3, trimmed_items: 0, note: null }, ...log];
    expect(await within(done).findByText("First fetch finished: 3 articles.", undefined, { timeout: 8000 })).toBeInTheDocument();
  }, 20_000);

  // The log is not asked for while the page is hidden, so a reader can come back to more than the first fetch.
  it.each([
    ["found nothing new", { outcome: "ok", new_items: 0, trimmed_items: 0 }, { outcome: "ok", new_items: 50, trimmed_items: 0 }],
    ["trimmed more than came", { outcome: "ok", new_items: 1, trimmed_items: 3 }, { outcome: "ok", new_items: 50, trimmed_items: 0 }],
    ["failed", { outcome: "error", new_items: 0, trimmed_items: 0, error: "HTTP 500", error_class: "http" }, { outcome: "ok", new_items: 50, trimmed_items: 0 }],
    ["brought them, the first having failed", { outcome: "ok", new_items: 50, trimmed_items: 0 }, { outcome: "error", new_items: 0, trimmed_items: 0, error: "HTTP 500", error_class: "http" }],
  ])("the articles that came are said, though a later fetch %s", async (_what, later, first) => {
    go("/feeds", [], {
      "POST /api/feeds": () => json({ status: "ok", feed: { id: "1", title: "Brand new" }, fetch: { pending: true } }),
      "GET /api/health/feeds/1/log": () => json([{ id: "9", started_at: nowS, duration_ms: 300, ...later }, { id: "8", started_at: nowS, duration_ms: 9000, ...first }]),
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Add feed" }));
    await user.type(await screen.findByLabelText("Feed or website address"), "https://x.test/feed{Enter}");
    const done = await screen.findByRole("dialog", { name: "Feed added" });
    expect(await within(done).findByText("First fetch finished: 50 articles.")).toBeInTheDocument();
  });
});
