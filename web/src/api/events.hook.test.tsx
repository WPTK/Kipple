import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { WATCHDOG_MS, handleServerEvent, initialLive, liveStore, pollStatus, reconnectDelay, resetCountsGuard, useServerEvents } from "./events";
import { bumpUnread, enterList, keys } from "./queries";
import { setPending } from "@/lib/offlineState";
import type { Bootstrap, ServerEvent } from "./types";
import { authStore } from "./client";
import { bootstrap, card, json, mockFetch, pageOf } from "@/test/mockApi";

class FakeES {
  static CLOSED = 2;
  static last: FakeES | null = null;
  static all: FakeES[] = [];
  readyState = 0;
  listeners = new Map<string, ((m: MessageEvent<string>) => void)[]>();
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(public url: string) {
    FakeES.last = this;
    FakeES.all.push(this);
  }
  addEventListener(t: string, f: (m: MessageEvent<string>) => void) {
    this.listeners.set(t, [...(this.listeners.get(t) ?? []), f]);
  }
  emit(t: string, data: unknown, lastEventId = "") {
    for (const f of this.listeners.get(t) ?? []) f({ data: JSON.stringify(data), lastEventId } as MessageEvent<string>);
  }
  close() {
    this.closed = true;
    this.readyState = 2;
  }
  /** The browser gave up after a non-200 answer: CLOSED, then onerror. */
  fail() {
    this.readyState = 2;
    this.onerror?.();
  }
  /** A dropped connection: the browser would retry natively (readyState CONNECTING) after `retry:`. */
  drop() {
    this.readyState = 0;
    this.onerror?.();
  }
}

function setup() {
  const qc = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  return renderHook(() => useServerEvents(true), { wrapper });
}

beforeEach(() => {
  FakeES.all = [];
  liveStore.set(initialLive);
  authStore.set("in");
  vi.stubGlobal("EventSource", FakeES);
});
afterEach(() => vi.unstubAllGlobals());

describe("useServerEvents", () => {
  it("connects to /api/events and marks the transport open on a message", () => {
    const { unmount } = setup();
    expect(FakeES.last?.url).toBe("/api/events");
    act(() => FakeES.last?.emit("run.start", { run_id: "1", kind: "refresh", total: 2 }));
    expect(liveStore.get().transport).toBe("open");
    expect(liveStore.get().runs["1"]?.total).toBe(2);
    unmount();
    expect(FakeES.last?.closed).toBe(true);
  });

  it("falls back to polling /api/status after two errors with no message, and stops when a message arrives", async () => {
    const { calls } = mockFetch({ "GET /api/status": () => json({ runs: [], inflight: 0, unread_total: 4 }) });
    const { unmount } = setup();
    act(() => FakeES.last?.onerror?.());
    expect(liveStore.get().transport).toBe("connecting");
    expect(calls).toHaveLength(0);
    act(() => FakeES.last?.onerror?.());
    expect(liveStore.get().transport).toBe("fallback");
    await waitFor(() => expect(calls.some((c) => c.url.pathname === "/api/status")).toBe(true));

    act(() => FakeES.last?.emit("counts", { unread_total: 1, feeds: {} }));
    expect(liveStore.get().transport).toBe("open");
    unmount();
  });

  it("still falls back when the stream opens and dies each time (a proxy that accepts then resets)", async () => {
    mockFetch({ "GET /api/status": () => json({ runs: [], inflight: 0, unread_total: 4 }) });
    const { unmount } = setup();
    const es = FakeES.last;
    act(() => es?.onopen?.());
    act(() => es?.onerror?.());
    act(() => es?.onopen?.());
    act(() => es?.onerror?.());
    expect(liveStore.get().transport).toBe("fallback");
    unmount();
  });

  it("does not fall back when the failure is a sign-out", () => {
    authStore.set("out");
    const { unmount } = setup();
    act(() => FakeES.last?.onerror?.());
    act(() => FakeES.last?.onerror?.());
    expect(liveStore.get().transport).toBe("connecting");
    unmount();
  });

  it("recreates a CLOSED stream with capped backoff, polls meanwhile, resyncs on reconnect", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { calls } = mockFetch({
        "GET /api/status": () => json({ runs: [], inflight: 0, unread_total: 4 }),
        "GET /api/bootstrap": () => json({}),
      });
      const { unmount } = setup();
      expect(FakeES.all).toHaveLength(1);
      const first = FakeES.all[0]!;
      act(() => first.fail());
      expect(first.closed).toBe(true);
      expect(FakeES.all).toHaveLength(1);
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      expect(FakeES.all).toHaveLength(2);
      // Still failing: the delay grows, and the second error starts the fallback poll.
      act(() => FakeES.all[1]!.fail());
      expect(liveStore.get().transport).toBe("fallback");
      await vi.advanceTimersByTimeAsync(0);
      expect(calls.some((c) => c.url.pathname === "/api/status")).toBe(true);
      await act(() => vi.advanceTimersByTimeAsync(1_000));
      expect(FakeES.all).toHaveLength(2);
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      expect(FakeES.all).toHaveLength(3);
      const statusBefore = calls.filter((c) => c.url.pathname === "/api/status").length;
      act(() => FakeES.all[2]!.onopen?.());
      expect(liveStore.get().transport).toBe("open");
      await vi.advanceTimersByTimeAsync(0);
      // Reconnect reconciles from /api/status (no invalidation of the lists).
      expect(calls.filter((c) => c.url.pathname === "/api/status").length).toBeGreaterThan(statusBefore);
      // Stream is back and stays up: a later drop restarts the delay at about 1 s.
      vi.setSystemTime(Date.now() + 60_000);
      act(() => FakeES.all[2]!.fail());
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      expect(FakeES.all).toHaveLength(4);
      unmount();
      act(() => undefined);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(FakeES.all).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  // The server answers 503 (with Retry-After) while its event-stream slots are full. A browser treats any non-200 answer
  // as a failed connection: the source is CLOSED and the stream never opened. Recovery must come from our own backoff.
  it("recovers once a refused stream (503, never opened) gets a free slot", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      mockFetch({
        "GET /api/status": () => json({ runs: [], inflight: 0, unread_total: 4 }),
        "GET /api/bootstrap": () => json({}),
      });
      const { unmount } = setup();
      for (let i = 0; i < 3; i += 1) {
        act(() => FakeES.all[i]!.fail());
        await act(() => vi.advanceTimersByTimeAsync(1_500 * 2 ** i));
      }
      expect(FakeES.all).toHaveLength(4);
      expect(liveStore.get().transport).toBe("fallback");
      act(() => FakeES.all[3]!.emit("heartbeat", {}));
      expect(liveStore.get().transport).toBe("open");
      act(() => FakeES.all[3]!.emit("counts", { unread_total: 9, feeds: {} }));
      expect(FakeES.all).toHaveLength(4);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  // Issue #29: a poll still awaiting /api/status when the stream recovers and fails again (starting a
  // second loop) must not reschedule itself when it finally answers, or two loops poll at once.
  it("never runs two fallback poll loops at once when a slow poll answers after a new loop started", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let release: (() => void) | undefined;
      let n = 0;
      const { calls } = mockFetch({
        "GET /api/status": () => {
          const body = json({ runs: [], inflight: 0, unread_total: 0 });
          if (++n > 1) return body;
          // The first poll hangs until the test releases it.
          return new Promise<Response>((resolve) => {
            release = () => resolve(body);
          });
        },
        "GET /api/bootstrap": () => json({}),
      });
      const status = () => calls.filter((c) => c.url.pathname === "/api/status").length;
      const { unmount } = setup();
      const es = FakeES.last!;

      // Loop 1 starts and its first poll hangs.
      act(() => es.onerror?.());
      act(() => es.onerror?.());
      expect(liveStore.get().transport).toBe("fallback");
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(status()).toBe(1);
      expect(release).toBeDefined();

      // The stream delivers (polling stops, the reconnect reconciles), then fails twice again: loop 2 starts.
      act(() => es.emit("counts", { unread_total: 0, feeds: {} }));
      expect(liveStore.get().transport).toBe("open");
      act(() => es.onerror?.());
      act(() => es.onerror?.());
      expect(liveStore.get().transport).toBe("fallback");
      await act(() => vi.advanceTimersByTimeAsync(0));
      const started = status(); // loop 1's hung poll, the reconcile, loop 2's first poll
      expect(started).toBe(3);

      // Loop 1's poll finally answers while the transport is fallback again: it must not reschedule.
      await act(async () => {
        release!();
        await vi.advanceTimersByTimeAsync(0);
      });

      // Idle polling is every 60 s: one loop polls three times in three minutes, two loops would poll six.
      await act(() => vi.advanceTimersByTimeAsync(3 * 60_000 + 500));
      expect(status() - started).toBe(3);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("reconnect reconciliation", () => {
  it("clears a manual run whose run.done was missed and reloads the lists", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      mockFetch({
        "GET /api/status": () => json({ runs: [], event_id: "50", inflight: 0, unread_total: 2 }),
        "GET /api/bootstrap": () => json(bootstrap),
      });
      const qc = new QueryClient();
      qc.setQueryData(keys.items({ view: "unread" }), { pages: [pageOf([card(1)])], pageParams: [""] });
      qc.setQueryData(keys.bootstrap, bootstrap);
      const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
      const { unmount } = renderHook(() => useServerEvents(true), { wrapper });
      act(() => FakeES.all[0]!.emit("run.start", { run_id: "7", kind: "manual", total: 3 }));
      expect(Object.keys(liveStore.get().runs)).toEqual(["7"]);
      act(() => FakeES.all[0]!.drop());
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      act(() => FakeES.all[1]!.onopen?.());
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(liveStore.get().runs).toEqual({});
      expect(qc.getQueryState(keys.items({ view: "unread" }))?.isInvalidated).toBe(true);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears an import run whose run.done was missed, without refetching any list", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      mockFetch({
        "GET /api/status": () => json({ runs: [], event_id: "50", inflight: 0, unread_total: 2 }),
        "GET /api/bootstrap": () => json(bootstrap),
      });
      const qc = new QueryClient();
      qc.setQueryData(keys.items({ view: "unread" }), { pages: [pageOf([card(1)])], pageParams: [""] });
      qc.setQueryData(keys.bootstrap, bootstrap);
      const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
      const { unmount } = renderHook(() => useServerEvents(true), { wrapper });
      act(() => FakeES.all[0]!.emit("run.start", { run_id: "7", kind: "import", total: 3 }));
      expect(Object.keys(liveStore.get().runs)).toEqual(["7"]);
      act(() => FakeES.all[0]!.drop());
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      act(() => FakeES.all[1]!.onopen?.());
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(liveStore.get().runs).toEqual({});
      expect(qc.getQueryState(keys.items({ view: "unread" }))?.isInvalidated).toBe(false);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  const twoFeeds = { ...bootstrap, feeds: [...bootstrap.feeds, { ...bootstrap.feeds[0]!, id: "2", title: "Second" }] };
  it("after a dropped connection Feed health and the lists of a feed deleted meanwhile are fetched again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      mockFetch({
        "GET /api/status": () => json({ runs: [], event_id: "50", inflight: 0, unread_total: 2 }),
        "GET /api/bootstrap": () => json(bootstrap),
      });
      const qc = new QueryClient();
      const [gone, kept] = [keys.items({ view: "unread" }), keys.items({ view: "all", feed: "1" })];
      qc.setQueryData(gone, { pages: [pageOf([card(1, { feed_id: "1" }), card(2, { feed_id: "2" })])], pageParams: [""] });
      qc.setQueryData(kept, { pages: [pageOf([card(1, { feed_id: "1" })])], pageParams: [""] });
      qc.setQueryData(keys.bootstrap, twoFeeds);
      let asked = 0;
      const health = new QueryObserver(qc, { queryKey: ["health"], staleTime: Infinity, queryFn: () => ++asked });
      const stop = health.subscribe(() => undefined);
      const stopBoot = new QueryObserver(qc, { queryKey: keys.bootstrap, staleTime: Infinity, queryFn: () => fetch("/api/bootstrap").then((r) => r.json()) }).subscribe(() => undefined);
      const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
      const { unmount } = renderHook(() => useServerEvents(true), { wrapper });
      act(() => FakeES.all[0]!.onopen?.());
      await act(() => vi.advanceTimersByTimeAsync(10));
      const before = asked;
      act(() => FakeES.all[0]!.drop());
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      act(() => FakeES.all[1]!.onopen?.());
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(asked).toBe(before + 1);
      expect(qc.getQueryState(gone)?.isInvalidated).toBe(true);
      expect(qc.getQueryState(kept)?.isInvalidated).toBe(false);
      stop();
      stopBoot();
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  // A kept starred article of an unsubscribed feed belongs to the archive feed, which the bootstrap never lists.
  it("a list with a kept article of an unsubscribed feed stays as it is when feeds change and after a gap", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      mockFetch({
        "GET /api/status": () => json({ runs: [], event_id: "50", inflight: 0, unread_total: 2 }),
        "GET /api/bootstrap": () => json(bootstrap),
      });
      const qc = new QueryClient();
      const list = keys.items({ view: "starred" });
      qc.setQueryData(list, { pages: [pageOf([card(1), card(2, { feed_id: "77", starred: true, origin_title: "Old feed", source: "Old feed" })])], pageParams: [""] });
      qc.setQueryData(keys.bootstrap, bootstrap);
      let boots = 0;
      const stopBoot = new QueryObserver(qc, { queryKey: keys.bootstrap, staleTime: Infinity, queryFn: () => (boots++, fetch("/api/bootstrap").then((r) => r.json())) }).subscribe(() => undefined);
      const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
      const { unmount } = renderHook(() => useServerEvents(true), { wrapper });
      act(() => FakeES.all[0]!.onopen?.());
      await act(() => vi.advanceTimersByTimeAsync(10));

      let before = boots;
      act(() => handleServerEvent(qc, { type: "feed.changed", data: { feed_id: "1" } } as unknown as ServerEvent));
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(boots).toBe(before + 1);
      expect(qc.getQueryState(list)?.isInvalidated).toBe(false);

      before = boots;
      act(() => FakeES.all[0]!.drop());
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      act(() => FakeES.all[1]!.onopen?.());
      await act(() => vi.advanceTimersByTimeAsync(10));
      expect(boots).toBeGreaterThan(before);
      expect(qc.getQueryState(list)?.isInvalidated).toBe(false);
      stopBoot();
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a feed deleted elsewhere makes every list with its articles reload when it is next opened, not while the reader is in one", async () => {
    let server = twoFeeds;
    mockFetch({ "GET /api/bootstrap": () => json(server) });
    const qc = new QueryClient();
    qc.setQueryData(keys.bootstrap, twoFeeds);
    const stopBoot = new QueryObserver(qc, { queryKey: keys.bootstrap, staleTime: Infinity, queryFn: () => fetch("/api/bootstrap").then((r) => r.json()) }).subscribe(() => undefined);
    const page = (feed: string) => ({ pages: [pageOf([card(1, { feed_id: feed })])], pageParams: [""] });
    let reads = 0;
    const shown = keys.items({ view: "unread" });
    qc.setQueryData(shown, page("2"));
    const stopList = new QueryObserver(qc, { queryKey: shown, staleTime: Infinity, queryFn: () => (reads++, page("1")) }).subscribe(() => undefined);
    qc.setQueryData(keys.items({ view: "all" }), page("2"));
    qc.setQueryData(keys.items({ view: "all", feed: "1" }), page("1"));
    const leave = enterList(qc, "unread");
    const stale = () => [shown, keys.items({ view: "all" }), keys.items({ view: "all", feed: "1" })].map((k) => qc.getQueryState(k)?.isInvalidated);
    const changed = () => handleServerEvent(qc, { type: "feed.changed", data: {} } as unknown as ServerEvent);

    changed(); // an edit or a move: nothing is gone
    await vi.waitFor(() => expect(qc.isFetching({ queryKey: keys.bootstrap })).toBe(0));
    expect(stale()).toEqual([false, false, false]);

    server = bootstrap;
    changed();
    await vi.waitFor(() => expect(qc.getQueryData<Bootstrap>(keys.bootstrap)!.feeds).toHaveLength(1));
    expect(stale()).toEqual([false, false, false]);
    leave();
    expect(stale()).toEqual([false, true, false]); // the list that was left, once it is not entered again at once
    await vi.waitFor(() => expect(stale()).toEqual([true, true, false]));
    // In no list: at once.
    qc.setQueryData(shown, page("2"));
    changed();
    await vi.waitFor(() => expect(stale()).toEqual([true, true, false]));
    expect(reads).toBe(0);
    stopList();
    stopBoot();
  });

  it("passes the last seen event id on the recreated stream", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      mockFetch({ "GET /api/status": () => json({ runs: [], inflight: 0, unread_total: 0 }), "GET /api/bootstrap": () => json(bootstrap) });
      const { unmount } = setup();
      act(() => FakeES.all[0]!.emit("counts", { unread_total: 1, feeds: {} }, "41"));
      act(() => FakeES.all[0]!.drop());
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      expect(FakeES.all[1]!.url).toBe("/api/events?last_event_id=41");
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens the first stream at the bootstrap's event id so a run.done in the gap is replayed", () => {
    mockFetch({});
    const qc = new QueryClient();
    qc.setQueryData(keys.bootstrap, { ...bootstrap, event_id: "1700000000000123" });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
    const { unmount } = renderHook(() => useServerEvents(true), { wrapper });
    expect(FakeES.all[0]!.url).toBe("/api/events?last_event_id=1700000000000123");
    unmount();
  });

  /** A hook on its own client whose bootstrap is `boot`, with the timers faked so a reconnect can be waited out. */
  function withBootstrap(boot: Record<string, unknown> | undefined) {
    const { calls } = mockFetch({ "GET /api/status": () => json({ runs: [], unread_total: 0 }), "GET /api/bootstrap": () => json(bootstrap) });
    const qc = new QueryClient();
    if (boot) qc.setQueryData(keys.bootstrap, { ...bootstrap, ...boot });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
    return { qc, calls, ...renderHook(() => useServerEvents(true), { wrapper }) };
  }

  it("ignores a bootstrap without an ordering id, and after the first event the cursor is the last event's id alone", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { qc, unmount } = withBootstrap({ event_id: "0" });
      expect(FakeES.all[0]!.url).toBe("/api/events");
      act(() => FakeES.all[0]!.emit("counts", { unread_total: 1, feeds: {} }, "60"));
      qc.setQueryData(keys.bootstrap, { ...bootstrap, event_id: "50" });
      act(() => FakeES.all[0]!.drop());
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      expect(FakeES.all[1]!.url).toBe("/api/events?last_event_id=60");
      // A bootstrap refetched during the outage (pollStatus invalidates it) is newer than the events never
      // delivered: the cursor stays at what the stream delivered, so those events are replayed.
      act(() => FakeES.all[1]!.drop());
      qc.setQueryData(keys.bootstrap, { ...bootstrap, event_id: "75" });
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(FakeES.all[2]!.url).toBe("/api/events?last_event_id=60");
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the bootstrap's id for every retry until an event arrives, even when the bootstrap is refetched meanwhile", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { qc, unmount } = withBootstrap({ event_id: "50" });
      expect(FakeES.all[0]!.url).toBe("/api/events?last_event_id=50");
      act(() => FakeES.all[0]!.drop());
      qc.setQueryData(keys.bootstrap, { ...bootstrap, event_id: "75" });
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      expect(FakeES.all[1]!.url).toBe("/api/events?last_event_id=50");
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("compares event ids as numbers: 9 and 10", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { unmount } = withBootstrap({ event_id: "9" });
      expect(FakeES.all[0]!.url).toBe("/api/events?last_event_id=9");
      expect(liveStore.get().lastId).toBe(9);
      act(() => FakeES.all[0]!.emit("counts", { unread_total: 1, feeds: {} }, "10"));
      expect(liveStore.get().lastId).toBe(10);
      act(() => FakeES.all[0]!.drop());
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      expect(FakeES.all[1]!.url).toBe("/api/events?last_event_id=10");
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores the id of a bootstrap that is the service worker's stored copy", () => {
    const { unmount } = withBootstrap({ event_id: "1700000000000123", fromCache: true });
    expect(FakeES.all[0]!.url).toBe("/api/events");
    expect(liveStore.get().lastId).toBe(0);
    unmount();
  });

  it("starts a new sign-in from the new bootstrap, not from the previous session's events", () => {
    const { qc, unmount } = withBootstrap({ event_id: "40" });
    act(() => FakeES.all[0]!.emit("counts", { unread_total: 1, feeds: {} }, "60"));
    // Signing out replaces the shell with the sign-in screen (App.tsx), so the hook unmounts; signing in mounts it again.
    unmount();
    authStore.set("out");
    authStore.set("in");
    liveStore.set(initialLive);
    qc.setQueryData(keys.bootstrap, { ...bootstrap, event_id: "90" });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
    const again = renderHook(() => useServerEvents(true), { wrapper });
    expect(FakeES.all[1]!.url).toBe("/api/events?last_event_id=90");
    again.unmount();
  });

  it("treats a resync below the bootstrap's id on the first connection as a restart and drops the ordering ids", () => {
    // The server restarted with its clock stepped back: its ids are below the bootstrap's, so it answers the cursor with a resync.
    const { unmount } = withBootstrap({ event_id: "5000" });
    liveStore.set((s) => ({ ...s, seq: { "1": 5000 }, ended: { "2": true } }));
    expect(FakeES.all[0]!.url).toBe("/api/events?last_event_id=5000");
    act(() => FakeES.all[0]!.emit("resync", {}, "100"));
    expect(liveStore.get().seq).toEqual({});
    expect(liveStore.get().ended).toEqual({});
    expect(liveStore.get().lastId).toBe(100);
    unmount();
  });

  it("makes one status request and one tree refresh per resync after an outage, with or without a heartbeat first", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { qc, calls, unmount } = withBootstrap({ event_id: "50" });
      const statusCalls = () => calls.filter((c) => c.url.pathname === "/api/status").length;
      const invalidate = vi.spyOn(qc, "invalidateQueries");
      const treeRefreshes = () => invalidate.mock.calls.filter((c) => JSON.stringify((c[0] as { queryKey?: unknown })?.queryKey) === JSON.stringify(keys.bootstrap)).length;
      // A slow subscriber keeps overflowing: each cycle is a drop, a reconnect and a resync.
      for (let cycle = 0; cycle < 3; cycle++) {
        const s0 = statusCalls();
        const t0 = treeRefreshes();
        act(() => FakeES.last!.drop());
        await act(() => vi.advanceTimersByTimeAsync(30_000));
        if (cycle % 2 === 0) act(() => FakeES.last!.emit("heartbeat", {}));
        act(() => FakeES.last!.emit("resync", {}, String(900 + cycle)));
        await act(() => vi.advanceTimersByTimeAsync(10));
        expect(statusCalls() - s0).toBe(1);
        expect(treeRefreshes() - t0).toBe(1);
      }
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("works out the first cursor on a later attempt when the bootstrap was not cached on the first", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { qc, unmount } = withBootstrap(undefined);
      expect(FakeES.all[0]!.url).toBe("/api/events");
      act(() => FakeES.all[0]!.drop());
      qc.setQueryData(keys.bootstrap, { ...bootstrap, event_id: "50" });
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      expect(FakeES.all[1]!.url).toBe("/api/events?last_event_id=50");
      // Once set it is kept, and a bootstrap refetched during the outage does not move it.
      act(() => FakeES.all[1]!.drop());
      qc.setQueryData(keys.bootstrap, { ...bootstrap, event_id: "75" });
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      expect(FakeES.all[2]!.url).toBe("/api/events?last_event_id=50");
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never starts older than the live state's newest id, so a remount does not go back to an older bootstrap id", () => {
    liveStore.set((s) => ({ ...s, lastId: 80 }));
    const { unmount } = withBootstrap({ event_id: "50" });
    expect(FakeES.all[0]!.url).toBe("/api/events?last_event_id=80");
    unmount();
  });

  it("asks for the active runs after a resync, so a run that ended in the gap ends", async () => {
    mockFetch({ "GET /api/status": () => json({ runs: [], event_id: "900", inflight: 0, unread_total: 0 }), "GET /api/bootstrap": () => json(bootstrap) });
    const { unmount } = setup();
    act(() => FakeES.all[0]!.emit("run.start", { run_id: "7", kind: "refresh", total: 2 }, "6"));
    expect(liveStore.get().runs["7"]).toBeDefined();
    act(() => FakeES.all[0]!.emit("resync", {}, "900"));
    await waitFor(() => expect(liveStore.get().runs["7"]).toBeUndefined());
    unmount();
  });

  it("re-checks status when the tab becomes visible with a run showing", async () => {
    const { calls } = mockFetch({ "GET /api/status": () => json({ runs: [], event_id: "50", inflight: 0, unread_total: 0 }), "GET /api/bootstrap": () => json(bootstrap) });
    const { unmount } = setup();
    act(() => FakeES.all[0]!.emit("run.start", { run_id: "7", kind: "manual", total: 3 }));
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(liveStore.get().runs).toEqual({}));
    expect(calls.some((c) => c.url.pathname === "/api/status")).toBe(true);
    unmount();
  });

  it("seeds runs from the bootstrap when a run is already going at load", async () => {
    mockFetch({});
    const qc = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
    const { unmount } = renderHook(() => useServerEvents(true), { wrapper });
    act(() => qc.setQueryData(keys.bootstrap, { ...bootstrap, runs: [{ id: "3", kind: "manual", done: 1, total: 5, new_items: 0, errors: 0 }] }));
    await waitFor(() => expect(Object.keys(liveStore.get().runs)).toEqual(["3"]));
    unmount();
  });
});

describe("reconnect discipline (killed backend)", () => {
  it("closes a dropped source at once so the browser's native 3 s retry never stacks on ours", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      mockFetch({ "GET /api/status": () => json({ runs: [], inflight: 0, unread_total: 0 }) });
      const { unmount } = setup();
      act(() => FakeES.all[0]!.drop());
      expect(FakeES.all[0]!.closed).toBe(true);
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      // Backend stays dead: every attempt is refused instantly. In 60 s the backoff allows about
      // 1 + 2 + 4 + 8 + 16 + 30 s gaps, so at most 7 attempts, never one per 3 s (20) or a burst.
      for (let i = 0; i < 12; i += 1) {
        const last = FakeES.all[FakeES.all.length - 1]!;
        if (!last.closed) act(() => last.fail());
        await act(() => vi.advanceTimersByTimeAsync(60_000));
      }
      let attempts = FakeES.all.length;
      expect(attempts).toBeLessThanOrEqual(20);
      // Never two sources open at once.
      expect(FakeES.all.filter((e) => !e.closed).length).toBeLessThanOrEqual(1);
      // Measure the window: after the delay has grown to the cap, 60 s yields at most 3 attempts.
      const before = FakeES.all.length;
      const last = FakeES.all[FakeES.all.length - 1]!;
      if (!last.closed) act(() => last.fail());
      for (let t = 0; t < 60; t += 1) {
        await act(() => vi.advanceTimersByTimeAsync(1_000));
        const cur = FakeES.all[FakeES.all.length - 1]!;
        if (!cur.closed) act(() => cur.fail());
      }
      attempts = FakeES.all.length - before;
      expect(attempts).toBeLessThanOrEqual(3);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not reset the backoff for a stream that opens and dies at once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      mockFetch({ "GET /api/status": () => json({ runs: [], inflight: 0, unread_total: 0 }) });
      const { unmount } = setup();
      for (let i = 0; i < 3; i += 1) {
        const cur = FakeES.all[FakeES.all.length - 1]!;
        act(() => cur.onopen?.());
        act(() => cur.drop());
        await act(() => vi.advanceTimersByTimeAsync(1_500 * 2 ** i));
      }
      // Delays 1 s, 2 s, 4 s: a fourth attempt is not due after 1.5 s more.
      const n = FakeES.all.length;
      const cur = FakeES.all[n - 1]!;
      act(() => cur.onopen?.());
      act(() => cur.drop());
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      expect(FakeES.all).toHaveLength(n);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("reconnectDelay", () => {
  it("doubles from 1 s, caps at 30 s and jitters by 25 percent", () => {
    const mid = () => 0.5;
    expect([0, 1, 2, 3, 4, 5, 6, 9].map((n) => reconnectDelay(n, mid))).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    expect(reconnectDelay(0, () => 0)).toBe(750);
    expect(reconnectDelay(0, () => 1)).toBe(1250);
  });
});

describe("hung-stream watchdog", () => {
  const fake = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

  it("reconnects when nothing arrives for 45 s after a heartbeat was seen", async () => {
    fake();
    try {
      mockFetch({ "GET /api/status": () => json({ runs: [], inflight: 0, unread_total: 0 }), "GET /api/bootstrap": () => json({}) });
      const { unmount } = setup();
      const first = FakeES.all[0]!;
      act(() => first.onopen?.());
      act(() => first.emit("heartbeat", {}));
      await act(() => vi.advanceTimersByTimeAsync(WATCHDOG_MS - 1_000));
      act(() => first.emit("heartbeat", {})); // any event restarts the clock
      await act(() => vi.advanceTimersByTimeAsync(WATCHDOG_MS - 1_000));
      expect(first.closed).toBe(false);
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      expect(first.closed).toBe(true);
      await act(() => vi.advanceTimersByTimeAsync(1_500));
      expect(FakeES.all).toHaveLength(2);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays out of the way of older servers that never send a heartbeat", async () => {
    fake();
    try {
      const { unmount } = setup();
      const first = FakeES.all[0]!;
      act(() => first.onopen?.());
      await act(() => vi.advanceTimersByTimeAsync(WATCHDOG_MS * 3));
      expect(first.closed).toBe(false);
      expect(FakeES.all).toHaveLength(1);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("counts events versus optimistic bumps", () => {
  const boot = () => ({
    counts: { unread: 5, starred: 0 },
    feeds: [{ id: "1", folder_id: "1", unread: 5 }],
    folders: [{ id: "1", unread: 5 }],
  });
  const countsOf = (qc: QueryClient) => qc.getQueryData<ReturnType<typeof boot>>(keys.bootstrap)!;
  const counts = (unread: number) => ({ type: "counts", data: { unread_total: unread, feeds: { "1": unread } } }) as unknown as ServerEvent;

  it("a stale counts event right after a local bump is held, then the newest one is applied once the window is over", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      resetCountsGuard();
      const qc = new QueryClient();
      qc.setQueryData(keys.bootstrap, boot());
      const inval = vi.spyOn(qc, "invalidateQueries");
      bumpUnread(qc, "1", -1); // 5 -> 4
      handleServerEvent(qc, counts(5)); // in flight before the open: carries the old number
      expect(countsOf(qc).counts.unread).toBe(4);
      handleServerEvent(qc, counts(3)); // the newest held event wins
      expect(countsOf(qc).counts.unread).toBe(4);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(countsOf(qc).counts.unread).toBe(3);
      expect(countsOf(qc).feeds[0]!.unread).toBe(3);
      expect(inval).not.toHaveBeenCalledWith({ queryKey: keys.bootstrap });
      // Outside the window an event applies as before.
      handleServerEvent(qc, counts(1));
      expect(countsOf(qc).counts.unread).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts held in the window do not overwrite a bootstrap fetched from the server in the meantime", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      resetCountsGuard();
      const qc = new QueryClient();
      qc.setQueryData(keys.bootstrap, boot());
      const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
      const { unmount } = renderHook(() => useServerEvents(true), { wrapper });
      bumpUnread(qc, "1", -1);
      handleServerEvent(qc, counts(3));
      const fresh = { ...boot(), counts: { unread: 2, starred: 0 }, feeds: [{ id: "1", folder_id: "1", unread: 2 }] };
      await act(() => qc.fetchQuery({ queryKey: keys.bootstrap, queryFn: () => Promise.resolve(fresh), staleTime: 0 }));
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      expect(countsOf(qc).counts.unread).toBe(2);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("held counts are dropped when they would be wrong", () => {
  const boot = () => ({
    counts: { unread: 5, starred: 0 },
    feeds: [{ id: "1", folder_id: "1", unread: 5 }],
    folders: [{ id: "1", unread: 5 }],
  });
  const unread = (qc: QueryClient) => qc.getQueryData<ReturnType<typeof boot>>(keys.bootstrap)!.counts.unread;
  const counts = (n: number) => ({ type: "counts", data: { unread_total: n, feeds: { "1": n } } }) as unknown as ServerEvent;
  const clock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const wrap = (qc: QueryClient) => ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;

  afterEach(() => {
    vi.useRealTimers();
    setPending(0);
  });

  it("when the stream is closed, nothing held is applied afterwards", async () => {
    clock();
    resetCountsGuard();
    const qc = new QueryClient();
    qc.setQueryData(keys.bootstrap, boot());
    const { unmount } = renderHook(() => useServerEvents(true), { wrapper: wrap(qc) });
    bumpUnread(qc, "1", -1);
    handleServerEvent(qc, counts(4));
    unmount();
    qc.setQueryData(keys.bootstrap, { ...boot(), counts: { unread: 9, starred: 0 } });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(unread(qc)).toBe(9);
  });

  it("an event held before a later local change is not applied over it", async () => {
    clock();
    resetCountsGuard();
    const qc = new QueryClient();
    qc.setQueryData(keys.bootstrap, boot());
    bumpUnread(qc, "1", -1); // 5 -> 4
    handleServerEvent(qc, counts(4));
    bumpUnread(qc, "1", -1); // 4 -> 3, its own counts event has not arrived yet
    await vi.advanceTimersByTimeAsync(3_000);
    expect(unread(qc)).toBe(3);
    handleServerEvent(qc, counts(3));
    expect(unread(qc)).toBe(3);
  });

  it("an event held while a change waits to be sent is not applied over it", async () => {
    clock();
    resetCountsGuard();
    const qc = new QueryClient();
    qc.setQueryData(keys.bootstrap, boot());
    bumpUnread(qc, "1", -1);
    setPending(1);
    handleServerEvent(qc, counts(5));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(unread(qc)).toBe(4);
  });

  it("a bootstrap asked for before the held event does not discard it", async () => {
    clock();
    resetCountsGuard();
    const qc = new QueryClient();
    qc.setQueryData(keys.bootstrap, boot());
    const { unmount } = renderHook(() => useServerEvents(true), { wrapper: wrap(qc) });
    bumpUnread(qc, "1", -1);
    handleServerEvent(qc, counts(4), 50);
    const older = { ...boot(), event_id: "40" };
    await act(() => qc.fetchQuery({ queryKey: keys.bootstrap, queryFn: () => Promise.resolve(older), staleTime: 0 }));
    expect(unread(qc)).toBe(5);
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(unread(qc)).toBe(4);
    unmount();
  });

  it("a status answer that follows the held event replaces it, and an older one does not", async () => {
    clock();
    resetCountsGuard();
    const qc = new QueryClient();
    qc.setQueryData(keys.bootstrap, boot());
    bumpUnread(qc, "1", -1);
    handleServerEvent(qc, counts(4), 50);
    mockFetch({ "GET /api/status": () => json({ runs: [], unread_total: 4, event_id: "40" }) });
    await act(() => pollStatus(qc));
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(unread(qc)).toBe(4);
    bumpUnread(qc, "1", -1); // 4 -> 3
    handleServerEvent(qc, counts(3), 55);
    mockFetch({ "GET /api/status": () => json({ runs: [], unread_total: 2, event_id: "60" }) });
    await act(() => pollStatus(qc));
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(unread(qc)).toBe(2);
  });

  it("a status answer that replaces the held event brings the feed and folder counts in step with the total", async () => {
    clock();
    resetCountsGuard();
    const qc = new QueryClient();
    qc.setQueryData(keys.bootstrap, boot());
    const server = { ...boot(), counts: { unread: 3, starred: 0 }, feeds: [{ id: "1", folder_id: "1", unread: 3 }], folders: [{ id: "1", unread: 3 }] };
    const watcher = new QueryObserver(qc, { queryKey: keys.bootstrap, queryFn: () => Promise.resolve(server), staleTime: Infinity });
    const stop = watcher.subscribe(() => undefined);
    bumpUnread(qc, "1", -1); // 5 -> 4
    handleServerEvent(qc, counts(3), 50);
    mockFetch({ "GET /api/status": () => json({ runs: [], unread_total: 3, event_id: "60" }) });
    await act(() => pollStatus(qc));
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    const b = qc.getQueryData<ReturnType<typeof boot>>(keys.bootstrap)!;
    expect(b.counts.unread).toBe(3);
    expect(b.feeds[0]!.unread).toBe(3);
    expect(b.folders[0]!.unread).toBe(3);
    stop();
  });

  it("a resync that restarts the event ids forgets the held event", async () => {
    clock();
    resetCountsGuard();
    liveStore.set(initialLive);
    const qc = new QueryClient();
    qc.setQueryData(keys.bootstrap, boot());
    bumpUnread(qc, "1", -1); // 5 -> 4
    handleServerEvent(qc, counts(3), 5000);
    handleServerEvent(qc, { type: "resync", data: {} }, 10, true);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(unread(qc)).toBe(4);
  });

  it("a bootstrap that follows the held event replaces it", async () => {
    clock();
    resetCountsGuard();
    const qc = new QueryClient();
    qc.setQueryData(keys.bootstrap, boot());
    const { unmount } = renderHook(() => useServerEvents(true), { wrapper: wrap(qc) });
    bumpUnread(qc, "1", -1);
    handleServerEvent(qc, counts(4), 50);
    const newer = { ...boot(), counts: { unread: 2, starred: 0 }, event_id: "60" };
    await act(() => qc.fetchQuery({ queryKey: keys.bootstrap, queryFn: () => Promise.resolve(newer), staleTime: 0 }));
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(unread(qc)).toBe(2);
    unmount();
  });
});

describe("Latest by feed refresh on events", () => {
  const refreshes = (ev: unknown) => {
    const qc = new QueryClient();
    const inval = vi.spyOn(qc, "invalidateQueries");
    handleServerEvent(qc, ev as ServerEvent);
    return inval.mock.calls.some(([f]) => JSON.stringify(f?.queryKey) === JSON.stringify(keys.feedsLatest));
  };
  it("leaves the index alone for a read, starred or counts event", () => {
    expect(refreshes({ type: "items.state", data: { ids: ["1"], read: true, source: "web" } })).toBe(false);
    expect(refreshes({ type: "items.state", data: { ids: ["1"], starred: true, source: "web" } })).toBe(false);
    expect(refreshes({ type: "counts", data: { unread_total: 1, feeds: {} } })).toBe(false);
  });
  it("refreshes it when a fetch brought in new articles, not when it found none", () => {
    expect(refreshes({ type: "fetch.done", data: { feed_id: "1", outcome: "ok", new_items: 2 } })).toBe(true);
    expect(refreshes({ type: "fetch.done", data: { feed_id: "1", outcome: "ok", new_items: 0 } })).toBe(false);
  });
  it("refreshes it when the retention trim removed articles and none arrived", () => {
    expect(refreshes({ type: "fetch.done", data: { feed_id: "1", outcome: "ok", new_items: 0, trimmed_items: 3 } })).toBe(true);
    expect(refreshes({ type: "fetch.done", data: { feed_id: "1", outcome: "ok", new_items: 0, trimmed_items: 0 } })).toBe(false);
  });
  it("asks again for an index request already on its way when an article is read or starred", async () => {
    const qc = new QueryClient();
    const inval = vi.spyOn(qc, "invalidateQueries");
    let finish: (v: Map<string, never[]>) => void = () => undefined;
    void qc.fetchQuery({ queryKey: [...keys.feedsLatest, 3], queryFn: () => new Promise<Map<string, never[]>>((r) => (finish = r)) });
    handleServerEvent(qc, { type: "items.state", data: { ids: ["1"], read: true, source: "web" } } as unknown as ServerEvent);
    expect(inval).toHaveBeenCalledWith({ queryKey: keys.feedsLatest });
    finish(new Map());
  });
  it("asks again for a first index request that has nothing cached yet", async () => {
    const qc = new QueryClient();
    const key = [...keys.feedsLatest, 3];
    let calls = 0;
    const finish: Array<(v: Map<string, never[]>) => void> = [];
    const obs = new QueryObserver(qc, { queryKey: key, queryFn: () => new Promise<Map<string, never[]>>((r) => { calls++; finish.push(r); }) });
    const stop = obs.subscribe(() => undefined);
    expect(calls).toBe(1);
    handleServerEvent(qc, { type: "items.state", data: { ids: ["1"], read: true, source: "web" } } as unknown as ServerEvent);
    expect(calls).toBe(2);
    finish[1]!(new Map([["seen", []]]));
    await vi.waitFor(() => expect(obs.getCurrentResult().data?.has("seen")).toBe(true));
    stop();
  });
  it("refreshes it when which articles a feed shows changes", () => {
    expect(refreshes({ type: "items.state", data: { ids: ["1"], muted: true, source: "web" } })).toBe(true);
    expect(refreshes({ type: "items.state", data: { ids: ["1"], muted: false, source: "web" } })).toBe(true);
    expect(refreshes({ type: "items.state", data: { ids: ["1"], read: false, restored: ["1"], source: "web" } })).toBe(true);
    expect(refreshes({ type: "feed.changed", data: {} })).toBe(true);
    expect(refreshes({ type: "resync", data: {} })).toBe(true);
  });
});
