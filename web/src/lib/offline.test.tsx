import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { onlineManager, QueryClientProvider, useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import userEvent from "@testing-library/user-event";
import { QueryClient } from "@tanstack/react-query";
import { useRefreshAll } from "@/api/refresh";
import { applyCounts } from "@/api/events";
import { ApiError, api, authStore, signingOutStore } from "@/api/client";
import { applyRead, applyStar, flattenItems, keys, readBootstrap, readBootstrapBoth, useBootstrap, useItem, useItems, useOpenItem, useToggleStar } from "@/api/queries";
import type { Bootstrap } from "@/api/types";
import { OfflineNotice } from "@/shell/OfflineNotice";
import App, { makeQueryClient } from "@/App";
import { bootstrap, card, detail, json, mockFetch, pageOf } from "@/test/mockApi";
import {
  FLUSH_REQUEST_MS,
  flushQueue,
  initOffline,
  isOffline,
  retryRead,
  countsForAnswer,
  memoryBackendForTests,
  mirrorCounts,
  SUPERSEDE_WAIT_MS,
  prefetchUnread,
  QueueWriteError,
  queuedChanges, queueRead,
  queueStar,
  resetOfflineForTests,
  resetPrefetchForTests,
  setOfflineBackendForTests,
  supersede,
  watchController,
  wipeOfflineData,
} from "./offline";
import { devicePrefsStore } from "./devicePrefs";
import { BUNDLE, noteServerBuild, serverBuildStore } from "./buildInfo";
import { RELOADED_FOR } from "./quietUpdate";
import * as toasts from "@/shell/toasts";
import { API_VERSION, sameBuildReinstallsStore, offlineStore, setBrowserOnline, setOnline, setPending } from "./offlineState";

/** The browser's own network state: what navigator.onLine says and what the app's store holds (it follows the events). */
function browser(on: boolean) {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(on);
  setBrowserOnline(on);
}

function fresh() {
  setBrowserOnline(true);
  resetOfflineForTests();
  resetPrefetchForTests();
  authStore.set("in");
  signingOutStore.set(false);
  offlineStore.set({ online: true, pending: 0, updateReady: false, sessionExpired: false });
}
afterEach(() => vi.useRealTimers());
beforeEach(fresh);

const netFail = () => vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));

describe("the offline queue", () => {
  it("replays in order with the time each change was made, then empties", async () => {
    await queueStar("1001", true, 1_700_000_000);
    await queueRead(["1002", "1003"], true);
    expect(offlineStore.get().pending).toBe(2);

    const { calls } = mockFetch({
      "PUT /api/items/1001/star": () => json({ starred: true, restored: false }),
      "POST /api/items/mark-read": () => json({ changed: ["1002", "1003"], restored: [] }),
      "GET /api/bootstrap": () => json({}),
    });
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, "invalidateQueries");
    await flushQueue(qc);

    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual(["PUT /api/items/1001/star", "POST /api/items/mark-read"]);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ starred: true, at: 1_700_000_000 });
    expect(JSON.parse(String(calls[1]?.init?.body))).toMatchObject({ ids: ["1002", "1003"], read: true });
    expect(offlineStore.get().pending).toBe(0);
    expect(spy).toHaveBeenCalledWith({ queryKey: keys.bootstrap });
  });

  it("an undo queued offline is replayed as an undo, so the server still leaves an article muted since alone", async () => {
    await queueStar("1001", true, 1_700_000_000, true);
    await queueRead(["1002"], false, true);
    // Both were muted since: the server leaves them as they are and says so, and the screen shows what it holds.
    const { calls } = mockFetch({
      "PUT /api/items/1001/star": () => json({ starred: true, restored: false, kept: true }),
      "POST /api/items/mark-read": () => json({ changed: [], restored: [], kept: ["1002"] }),
      "GET /api/bootstrap": () => json({}),
    });
    const qc = new QueryClient();
    qc.setQueryData(keys.item("1001"), { id: "1001", read: true, starred: true });
    qc.setQueryData(keys.item("1002"), { id: "1002", read: false, starred: false });
    await flushQueue(qc);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ starred: true, at: 1_700_000_000, undo: true });
    expect(JSON.parse(String(calls[1]?.init?.body))).toMatchObject({ ids: ["1002"], read: false, undo: true });
    // The open article is read again from the server rather than patched to a guess.
    expect(qc.getQueryState(keys.item("1001"))?.isInvalidated).toBe(true);
    expect(qc.getQueryState(keys.item("1002"))?.isInvalidated).toBe(true);
  });

  it("an undo's kept article is reloaded when only a later mark read follows it", async () => {
    await queueRead(["1002"], false, true);
    await queueRead(["1002"], true); // marking read does not clear a mute
    let n = 0;
    mockFetch({
      "POST /api/items/mark-read": () => json(++n === 1 ? { changed: [], restored: [], kept: ["1002"] } : { changed: ["1002"], restored: [] }),
      "GET /api/bootstrap": () => json({}),
    });
    const qc = new QueryClient();
    qc.setQueryData(keys.item("1002"), { id: "1002", read: true, starred: false });
    await flushQueue(qc);
    expect(qc.getQueryState(keys.item("1002"))?.isInvalidated).toBe(true);
  });

  it("an undo's kept article is not touched when a later queued change to it was confirmed", async () => {
    await queueRead(["1002"], true);
    await queueRead(["1002"], false, true); // the undo: the server finds it muted and leaves it
    await queueRead(["1002"], true);
    await queueRead(["1002"], false); // a plain mark unread afterwards, which also un-mutes
    let n = 0;
    const { calls } = mockFetch({
      "POST /api/items/mark-read": () => json(++n === 2 ? { changed: [], restored: [], kept: ["1002"] } : { changed: ["1002"], restored: [] }),
      "GET /api/bootstrap": () => json({}),
    });
    const qc = new QueryClient();
    qc.setQueryData(keys.item("1002"), { id: "1002", read: true, starred: false });
    await flushQueue(qc);
    expect(calls.length).toBe(4);
    expect(qc.getQueryState(keys.item("1002"))?.isInvalidated).toBe(false);
    expect(qc.getQueryData(keys.item("1002"))).toMatchObject({ read: false });
  });

  it("a later star of the same article replaces the earlier one", async () => {
    await queueStar("1001", true, 10);
    await queueStar("1001", false, 20);
    expect(offlineStore.get().pending).toBe(1);
    const { calls } = mockFetch({ "PUT /api/items/1001/star": () => json({ starred: false, restored: false }) });
    await flushQueue();
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ starred: false, at: 20 });
  });

  it("is sent only once the app is signed in: never while that is unknown or signed out, and at once on sign-in", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    await queueStar("1", true);
    const { calls } = mockFetch({ "PUT /api/items/1/star": () => json({ starred: true, restored: false }) });
    for (const state of ["unknown", "out"] as const) {
      authStore.set(state);
      await flushQueue();
      expect(calls, state).toHaveLength(0);
      expect(offlineStore.get().pending, state).toBe(1);
    }
    const stop = initOffline(new QueryClient());
    try {
      await vi.advanceTimersByTimeAsync(20); // the launch flush, still signed out
      expect(calls).toHaveLength(0);
      authStore.set("in");
      await waitFor(() => expect(offlineStore.get().pending).toBe(0));
      expect(calls.map((c) => c.url.pathname)).toEqual(["/api/items/1/star"]);
    } finally {
      stop();
    }
  });

  it("is not sent during a sign-out, when the server may have ended the session already", async () => {
    await queueStar("1", true);
    const { calls } = mockFetch({ "PUT /api/items/1/star": () => json({ starred: true, restored: false }) });
    signingOutStore.set(true);
    await flushQueue();
    expect(calls).toHaveLength(0);
    expect(offlineStore.get().pending).toBe(1);
  });

  it("a sign-out that begins mid-flush keeps what was not sent yet, drops nothing, and a failed sign-out sends it", async () => {
    for (const id of ["1", "2", "3"]) await queueStar(id, true);
    let answerFirst!: () => void;
    const firstHeld = new Promise<void>((r) => (answerFirst = r));
    const star = () => json({ starred: true, restored: false });
    const { calls } = mockFetch({
      "PUT /api/items/1/star": async () => {
        await firstHeld;
        return star();
      },
      "PUT /api/items/2/star": star,
      "PUT /api/items/3/star": star,
    });
    const toast = vi.spyOn(toasts, "toast");
    const stop = initOffline(new QueryClient());
    try {
      await waitFor(() => expect(calls).toHaveLength(1)); // the launch flush is sending the first change
      signingOutStore.set(true); // Sign out pressed
      answerFirst(); // the first change was already on its way and is saved
      await waitFor(() => expect(offlineStore.get().pending).toBe(2));
      expect(calls.map((c) => c.url.pathname)).toEqual(["/api/items/1/star"]);
      expect(toast).not.toHaveBeenCalled();
      // The sign-out fails: the hold lifts and the rest is sent.
      signingOutStore.set(false);
      await waitFor(() => expect(offlineStore.get().pending).toBe(0));
      expect(calls.map((c) => c.url.pathname)).toEqual(["/api/items/1/star", "/api/items/2/star", "/api/items/3/star"]);
      expect(toast).not.toHaveBeenCalled();
    } finally {
      stop();
      toast.mockRestore();
    }
  });

  it("stops at the first network failure and keeps everything left", async () => {
    await queueStar("1", true);
    await queueStar("2", true);
    netFail();
    await flushQueue();
    expect(offlineStore.get().pending).toBe(2);
    expect(offlineStore.get().online).toBe(false);
  });

  it("stops on 401, 429 and 5xx (retry later) but drops a change the server refuses for good, and says so", async () => {
    const toast = vi.spyOn(toasts, "toast");
    await queueStar("1", true);
    await queueStar("2", true);
    await queueStar("3", true);
    mockFetch({
      "PUT /api/items/1/star": () => json({ error: "not_found" }, 404),
      "PUT /api/items/2/star": () => json({ error: "bad_request" }, 400),
      "PUT /api/items/3/star": () => json({ error: "internal" }, 503),
    });
    await flushQueue();
    expect(offlineStore.get().pending).toBe(1); // 1 and 2 are gone for good, 3 waits
    expect(toast).toHaveBeenCalledWith("2 changes made offline couldn't be saved.", "error");
  });

  it("a 401 keeps the queue: an expired session is not a sign-out", async () => {
    await queueStar("1", true);
    await queueRead(["2"], true);
    mockFetch({ "PUT /api/items/1/star": () => json({ error: "auth" }, 401) });
    await flushQueue();
    expect(offlineStore.get().pending).toBe(2);
  });

  it("does nothing while signed out; an explicit sign-out wipes the queue", async () => {
    await queueStar("1", true);
    authStore.set("out");
    const { calls } = mockFetch({});
    await flushQueue();
    expect(calls).toHaveLength(0);
    expect(offlineStore.get().pending).toBe(1);
    await wipeOfflineData();
    expect(offlineStore.get().pending).toBe(0);
  });

  it("an online change to the same article settles the queued one instead of being overwritten later", async () => {
    await queueStar("1", true);
    await queueRead(["2", "3"], true);
    await supersede({ star: "1" });
    await supersede({ read: ["3"] });
    expect(offlineStore.get().pending).toBe(1);
    const { calls } = mockFetch({ "POST /api/items/mark-read": () => json({ changed: ["2"], restored: [] }) });
    await flushQueue();
    expect(JSON.parse(String(calls[0]?.init?.body)).ids).toEqual(["2"]);
  });

  it("an online change made while a flush runs is not overwritten by the flush's older copy of the queue", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    await queueRead(["9", "3"], true);
    await queueStar("1", true);
    await queueRead(["2", "3"], true);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const { calls } = mockFetch({
      "POST /api/items/mark-read": async (_u, init) => {
        const ids = JSON.parse(String(init?.body)).ids as string[];
        if (ids.includes("9")) await held;
        return json({ changed: ids, restored: [] });
      },
      "PUT /api/items/1/star": () => json({ starred: true, restored: false }),
    });
    const flush = flushQueue();
    await waitFor(() => expect(calls).toHaveLength(1)); // the first row (9 and 3) is on its way
    // Online writes to article 1 and article 3 happen now, while the flush waits on the first request.
    let starDone = false;
    let readDone = false;
    const star = supersede({ star: "1" }).then(() => (starDone = true));
    const read = supersede({ read: ["3"] }).then(() => (readDone = true));
    await vi.advanceTimersByTimeAsync(20);
    // Article 3 is in the request already in flight: the online write must land after it, so supersede waits.
    expect(readDone).toBe(false);
    // Article 1 is not: its online write has nothing to wait for.
    expect(starDone).toBe(true);
    release();
    await Promise.all([flush, star, read]);
    expect(calls.map((c) => `${c.method} ${c.url.pathname} ${JSON.parse(String(c.init?.body)).ids ?? ""}`)).toEqual([
      "POST /api/items/mark-read 9,3",
      "POST /api/items/mark-read 2",
    ]);
    expect(offlineStore.get().pending).toBe(0);
  });

  it("what a flush sent does not go back on the screen over a change made online before the flush was over", async () => {
    await queueStar("1001", true);
    await queueRead(["1002"], true);
    await queueRead(["1003"], true);
    const qc = new QueryClient();
    qc.setQueryData(keys.item("1001"), { id: "1001", read: false, starred: true });
    qc.setQueryData(keys.item("1002"), { id: "1002", read: true, starred: false });
    let last = () => {};
    const { calls } = mockFetch({
      "PUT /api/items/1001/star": () => json({ starred: true }),
      "POST /api/items/mark-read": async (_url, init) => {
        const b = JSON.parse(String(init?.body)) as { ids: string[] };
        if (b.ids[0] === "1003") await new Promise<void>((r) => (last = r));
        return json({ changed: b.ids, restored: [] });
      },
      "GET /api/bootstrap": () => json({}),
    });
    const flush = flushQueue(qc);
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    await applyStar(qc, "1001", false);
    await applyRead(qc, ["1002"], false, "key");
    last();
    await flush;
    expect(qc.getQueryData(keys.item("1001"))).toMatchObject({ starred: false });
    expect(qc.getQueryData(keys.item("1002"))).toMatchObject({ read: false });
  });

  it("a stalled flush request holds an online change to the same article only briefly, and is given up later", async () => {
    vi.useFakeTimers();
    try {
      await queueRead(["3"], true);
      const { calls } = mockFetch({
        // Never answers until its signal gives up, like a request lost in a network switch.
        "POST /api/items/mark-read": (_u, init) =>
          new Promise<Response>((_res, rej) => init?.signal?.addEventListener("abort", () => rej(init.signal?.reason))),
      });
      const flush = flushQueue();
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      let done = false;
      const online = supersede({ read: ["3"] }).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(SUPERSEDE_WAIT_MS - 100);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(done).toBe(true); // the online write goes ahead; before, it waited as long as the stalled request
      await online;
      await vi.advanceTimersByTimeAsync(FLUSH_REQUEST_MS);
      await flush; // the stalled run ends, so later flushes are not stuck behind it
      expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
    } finally {
      vi.useRealTimers();
    }
  });

  it("supersede never brings back a row the flush sent and removed meanwhile", async () => {
    // A store whose listing is taken just before a flush removes the row: supersede works from a stale copy.
    const inner = memoryBackendForTests();
    await inner.put({ kind: "read", ids: ["2", "3"], read: true, seq: 1 });
    let raced = false;
    const racing = {
      ...inner,
      all: async () => {
        const rows = await inner.all();
        if (!raced) {
          raced = true;
          await inner.del(1); // the flush sent it and removed it just after this listing
        }
        return rows;
      },
    };
    setOfflineBackendForTests(racing);
    setPending(1);
    await supersede({ read: ["3"] });
    expect(await inner.all()).toEqual([]); // before: the narrowed copy { ids: ["2"] } was written back and sent again
  });

  it("a change queued while a flush runs is sent in the same run", async () => {
    await queueRead(["1"], true);
    let queuedLate = false;
    const { calls } = mockFetch({
      "POST /api/items/mark-read": async (_u, init) => {
        if (!queuedLate) {
          queuedLate = true;
          await queueRead(["2"], false);
        }
        return json({ changed: JSON.parse(String(init?.body)).ids, restored: [] });
      },
    });
    await flushQueue();
    expect(calls.map((c) => JSON.parse(String(c.init?.body)).ids)).toEqual([["1"], ["2"]]);
    expect(offlineStore.get().pending).toBe(0);
  });

  it("concurrent flushes share one run", async () => {
    await queueStar("1", true);
    const { calls } = mockFetch({ "PUT /api/items/1/star": () => json({ starred: true, restored: false }) });
    await Promise.all([flushQueue(), flushQueue()]);
    expect(calls).toHaveLength(1);
  });
});

describe("changes made offline", () => {
  const qc = () => {
    const c = new QueryClient();
    c.setQueryData(keys.item("1001"), detail(1));
    return c;
  };

  it("a star keeps its optimistic state and is queued instead of reverted", async () => {
    netFail();
    const c = qc();
    const ok = await applyStar(c, "1001", true);
    expect(ok).toBe(true);
    expect(c.getQueryData<{ starred: boolean }>(keys.item("1001"))?.starred).toBe(true);
    expect(offlineStore.get().pending).toBe(1);
  });

  it("a read answers like the server would, and other failures still revert", async () => {
    netFail();
    const c = qc();
    await expect(applyRead(c, ["1001"], true, "key")).resolves.toEqual({ changed: ["1001"], restored: [] });
    expect(offlineStore.get().pending).toBe(1);

    mockFetch({ "POST /api/items/mark-read": () => json({ error: "bad_request" }, 400) });
    const c2 = qc();
    await expect(applyRead(c2, ["1001"], true, "key")).resolves.toBeUndefined();
    expect(c2.getQueryData<{ read: boolean }>(keys.item("1001"))?.read).toBe(false);
    expect(offlineStore.get().pending).toBe(0); // the online attempt settled the queued read for that article
  });

  it("opening a held article offline marks it read and queues the read", async () => {
    netFail();
    const c = qc();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={c}>{children}</QueryClientProvider>;
    const { result } = renderHook(() => useOpenItem(), { wrapper });
    result.current.mutate({ id: "1001", via: "tap" });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(offlineStore.get().pending).toBe(1);
    expect(c.getQueryData<{ read: boolean }>(keys.item("1001"))?.read).toBe(true);
  });

  it("a mark that finds no network late neither queues nor takes back what was marked the other way since", async () => {
    const c = new QueryClient();
    for (const id of ["1001", "1002"]) c.setQueryData(keys.item(id), { id, read: false, starred: false });
    let lose = (_: Error) => {};
    mockFetch({
      "POST /api/items/mark-read": (_url, init) =>
        (JSON.parse(String(init?.body)) as { read: boolean }).read ? new Promise<Response>((_r, no) => (lose = no)) : json({ changed: ["1001"], restored: [] }),
    });
    const first = applyRead(c, ["1001", "1002"], true, "bulk");
    await vi.waitFor(() => expect(c.getQueryData(keys.item("1001"))).toMatchObject({ read: true }));
    await vi.waitFor(() => expect(lose).toHaveLength(1));
    await applyRead(c, ["1001"], false, "key");
    lose(new TypeError("Failed to fetch"));
    await first;
    expect((await queuedChanges()).map((q) => (q.kind === "read" ? [q.ids, q.read] : q))).toEqual([[["1002"], true]]);
    expect(c.getQueryData(keys.item("1001"))).toMatchObject({ read: false });
  });

  it("a change that could not be stored on the device is reverted and said, not reported as queued", async () => {
    const toast = vi.spyOn(toasts, "toast");
    const broken = {
      all: async () => [],
      put: async () => {
        throw new DOMException("quota", "QuotaExceededError");
      },
      del: async () => {},
      update: async () => {},
      clear: async () => {},
    };
    setOfflineBackendForTests(broken);
    netFail();
    const c = qc();
    await expect(queueRead(["1"], true)).rejects.toBeInstanceOf(QueueWriteError);
    await expect(queueStar("1", true)).rejects.toBeInstanceOf(QueueWriteError);

    await expect(applyRead(c, ["1001"], true, "key")).resolves.toBeUndefined();
    expect(c.getQueryData<{ read: boolean }>(keys.item("1001"))?.read).toBe(false);
    await expect(applyStar(c, "1001", true)).resolves.toBe(false);
    expect(c.getQueryData<{ starred: boolean }>(keys.item("1001"))?.starred).toBe(false);
    expect(toast).toHaveBeenCalledWith("Couldn't save that change on this device.", "error", undefined, expect.any(String));

    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={c}>{children}</QueryClientProvider>;
    const star = renderHook(() => useToggleStar(), { wrapper });
    star.result.current.mutate({ id: "1001", starred: true });
    await waitFor(() => expect(star.result.current.isError).toBe(true));
    expect(c.getQueryData<{ starred: boolean }>(keys.item("1001"))?.starred).toBe(false);

    const open = renderHook(() => useOpenItem(), { wrapper });
    open.result.current.mutate({ id: "1001", via: "tap" });
    await waitFor(() => expect(open.result.current.isError).toBe(true));
    expect(c.getQueryData<{ read: boolean }>(keys.item("1001"))?.read).toBe(false);
    expect(toast).toHaveBeenCalledTimes(4);
    expect(offlineStore.get().pending).toBe(0);
  });

  it("isOffline is only the request that never arrived", () => {
    expect(isOffline(new ApiError(0, "network"))).toBe(true);
    expect(isOffline(new ApiError(503, "x"))).toBe(false);
    expect(isOffline(new Error("x"))).toBe(false);
  });
});

describe("an expired access-proxy session", () => {
  /** What fetch gives for `redirect: "manual"` when the proxy sends the request to its login page. */
  const opaqueRedirect = () => ({ type: "opaqueredirect", status: 0, ok: false, headers: new Headers() }) as unknown as Response;

  it("asks for no redirects to be followed, and a redirect is a session problem, not offline", async () => {
    const { calls } = mockFetch({ "GET /api/a": opaqueRedirect });
    const err = await api("/api/a").catch((e: unknown) => e);
    expect(calls[0]?.init?.redirect).toBe("manual");
    expect(err).toBeInstanceOf(ApiError);
    expect(isOffline(err)).toBe(false);
    expect(offlineStore.get()).toMatchObject({ online: true, sessionExpired: true });
    expect(authStore.get()).toBe("in"); // Kipple's own sign-in screen cannot help; a reload can
  });

  it("a change made meanwhile is reverted and explained, not queued; the queue waits", async () => {
    const toast = vi.spyOn(toasts, "toast");
    await queueStar("7", true);
    mockFetch({ "POST /api/items/mark-read": opaqueRedirect, "PUT /api/items/7/star": opaqueRedirect });
    const c = new QueryClient();
    c.setQueryData(keys.item("1001"), detail(1));
    await expect(applyRead(c, ["1001"], true, "key")).resolves.toBeUndefined();
    expect(c.getQueryData<{ read: boolean }>(keys.item("1001"))?.read).toBe(false);
    expect(toast).toHaveBeenCalledWith("Couldn't mark as read. Your sign-in has expired. Reload Kipple to sign in again.", "error", undefined, "read");
    await flushQueue();
    expect(offlineStore.get().pending).toBe(1);
  });

  it("a real network failure is still offline, and a live answer clears the expired state", async () => {
    offlineStore.set((s) => ({ ...s, sessionExpired: true }));
    netFail();
    const err = await api("/api/a").catch((e: unknown) => e);
    expect(isOffline(err)).toBe(true);
    expect(offlineStore.get().sessionExpired).toBe(true);
    mockFetch({ "GET /api/a": () => json({}, 200, { "X-Kipple-Cache": "1" }), "GET /api/b": () => json({}) });
    await api("/api/a");
    expect(offlineStore.get().sessionExpired).toBe(true); // the worker's copy proves nothing
    await api("/api/b");
    expect(offlineStore.get().sessionExpired).toBe(false);
  });

  it("at launch, says the sign-in expired instead of offline or a server error", async () => {
    mockFetch({ "GET /api/bootstrap": opaqueRedirect });
    render(<App client={makeQueryClient({ retry: false })} />);
    expect(await screen.findByRole("heading", { name: "Your sign-in has expired" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
    expect(screen.queryByText(/offline/i)).toBeNull();
  });

  it("the notice offers a reload", () => {
    offlineStore.set((s) => ({ ...s, sessionExpired: true }));
    render(<OfflineNotice />);
    expect(screen.getByText(/Your sign-in has expired/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
  });
});

describe("the handshake and the connection state", () => {
  it("a server on a newer API asks for a reload; the same or an older one does not", async () => {
    mockFetch({
      "GET /api/a": () => json({}, 200, { "X-Kipple-API": String(API_VERSION) }),
      "GET /api/older": () => json({}, 200, { "X-Kipple-API": String(API_VERSION - 1) }),
      "GET /api/b": () => json({}, 200, { "X-Kipple-API": String(API_VERSION + 1) }),
    });
    await api("/api/older");
    expect(offlineStore.get().updateReady).toBe(false);
    await api("/api/a");
    expect(offlineStore.get().updateReady).toBe(false);
    await api("/api/b");
    expect(offlineStore.get().updateReady).toBe(true);
  });

  it("a slow answer the worker replaced with its copy does not make a background request call the app offline", async () => {
    mockFetch({ "GET /api/a": () => json({}, 200, { "X-Kipple-Cache": "1" }) });
    await api("/api/a", { quiet: true });
    expect(offlineStore.get().online).toBe(true);
  });

  it("an answer the service worker served from its copy means offline; a live one means online again", async () => {
    mockFetch({ "GET /api/a": () => json({}, 200, { "X-Kipple-Cache": "1" }), "GET /api/b": () => json({}) });
    await api("/api/a");
    expect(offlineStore.get().online).toBe(false);
    await api("/api/b");
    expect(offlineStore.get().online).toBe(true);
  });
});

describe("prefetch for offline reading", () => {
  it("follows the device's sort order, so the worker files the page where the list asks for it", async () => {
    const prev = devicePrefsStore.get();
    devicePrefsStore.set({ ...prev, order: "oldest" });
    try {
      const { calls } = mockFetch({ "GET /api/items": () => json({ items: [], next_cursor: null }) });
      await prefetchUnread(9_000_000);
      expect(calls[0]?.url.search).toBe("?view=unread&order=oldest&limit=50&include=content");
    } finally {
      devicePrefsStore.set(prev);
    }
  });

  it("asks for newest first when the list shows as the Gazette, whatever order the device sets", async () => {
    const prev = devicePrefsStore.get();
    try {
      const { calls } = mockFetch({ "GET /api/items": () => json({ items: [], next_cursor: null }) });
      devicePrefsStore.set({ ...prev, order: "oldest", layout: "gazette" });
      resetPrefetchForTests();
      await prefetchUnread(9_000_000);
      expect(calls.map((c) => c.url.search)).toEqual(["?view=unread&limit=50&include=content"]);
    } finally {
      devicePrefsStore.set(prev);
    }
  });

  it("asks for the first Unread page with content, at most every 15 minutes", async () => {
    const { calls } = mockFetch({ "GET /api/items": () => json({ items: [card(1)], next_cursor: null }) });
    await prefetchUnread(1_000_000);
    await prefetchUnread(1_000_000 + 60_000);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.search).toBe("?view=unread&limit=50&include=content");
    await prefetchUnread(1_000_000 + 16 * 60_000);
    expect(calls).toHaveLength(2);
  });

  it("does not run offline, and retries after a failure", async () => {
    setOnline(false);
    browser(false);
    const { calls } = mockFetch({});
    await prefetchUnread(5_000_000);
    expect(calls).toHaveLength(0);
    browser(true);
    netFail();
    await prefetchUnread(5_000_000);
    const again = mockFetch({ "GET /api/items": () => json({ items: [], next_cursor: null }) });
    await prefetchUnread(5_000_001);
    expect(again.calls).toHaveLength(1);
  });
});

describe("<OfflineNotice />", () => {
  it("says nothing while online with nothing waiting, but its live region is already there", () => {
    render(<OfflineNotice />);
    const region = screen.getByRole("status");
    expect(region).toHaveAttribute("aria-live", "polite");
    expect(region).toBeEmptyDOMElement();
    expect(screen.getByTestId("offline-notice")).toHaveClass("sr-only-live");
    expect(screen.getByTestId("offline-notice")).toHaveClass("sr-only-live");
  });

  it("puts the text into the region that was mounted before it, and keeps the button out of it", () => {
    const { rerender } = render(<OfflineNotice />);
    const region = screen.getByRole("status");
    act(() => setOnline(false));
    rerender(<OfflineNotice />);
    expect(screen.getByRole("status")).toBe(region); // the same node: an announcement, not a new region
    expect(region).toHaveTextContent("Kipple can't be reached.");
    expect(screen.getByTestId("offline-notice")).not.toHaveClass("sr-only-live");
    act(() => offlineStore.set((s) => ({ ...s, updateReady: true })));
    expect(screen.getByRole("status")).toBe(region);
    expect(region).toHaveTextContent("This page is too old for the server. Reload Kipple to update it.");
    expect(within(region).queryByRole("button")).toBeNull();
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
  });

  it("says Kipple can't be reached when the browser has a network but Kipple does not answer", () => {
    setOnline(false);
    render(<OfflineNotice />);
    expect(screen.getByRole("status")).toHaveTextContent("Kipple can't be reached. Reading what's on this device.");
  });

  it("follows the browser's offline and online events, not only what it saw at render", () => {
    setOnline(false);
    render(<OfflineNotice />);
    expect(screen.getByRole("status")).toHaveTextContent("Kipple can't be reached. Reading");
    act(() => void window.dispatchEvent(new Event("offline")));
    expect(screen.getByRole("status")).toHaveTextContent("You're offline. Reading");
    act(() => void window.dispatchEvent(new Event("online")));
    expect(screen.getByRole("status")).toHaveTextContent("Kipple can't be reached. Reading");
  });

  it("names the changes waiting to be sent when asked", async () => {
    browser(false);
    const c = makeQueryClient();
    c.setQueryData(keys.item("7"), { id: "7", feed_id: "1", read: false, title: "Ember" });
    await queueStar("7", true);
    await queueRead(Array.from({ length: 1437 }, (_, i) => String(100 + i)), true);
    setOnline(false);
    setPending(2);
    render(
      <QueryClientProvider client={c}>
        <OfflineNotice />
      </QueryClientProvider>,
    );
    await userEvent.setup().click(screen.getByRole("button", { name: /Show changes/ }));
    expect(await screen.findByText("Starred Ember")).toBeInTheDocument();
    expect(screen.getByText("Marked 1,437 articles read")).toBeInTheDocument();
    // However many there are, they scroll in a box of their own, with the keyboard too, and Hide stays in reach.
    const list = screen.getByRole("list", { name: "Changes waiting to be sent" });
    expect(list).toHaveClass("overflow-y-auto", "max-h-[40vh]");
    expect(list).toHaveAttribute("tabindex", "0");
    vi.restoreAllMocks();
  });

  it("explains offline, with and without waiting changes, and while sending", () => {
    browser(false);
    setOnline(false);
    const { rerender } = render(<OfflineNotice />);
    expect(screen.getByRole("status")).toHaveTextContent("You're offline. Reading what's on this device.");
    setPending(2);
    rerender(<OfflineNotice />);
    expect(screen.getByRole("status")).toHaveTextContent("2 changes will be sent when you're back");
    setOnline(true);
    rerender(<OfflineNotice />);
    expect(screen.getByRole("status")).toHaveTextContent("Sending 2 changes");
  });

  it("offers a reload, and says to reload, when the page is too old for the server", () => {
    offlineStore.set((s) => ({ ...s, updateReady: true }));
    render(<OfflineNotice />);
    expect(screen.getByRole("status")).toHaveTextContent("This page is too old for the server. Reload Kipple to update it.");
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
  });
});

describe("the controlling worker", () => {
  function fakeContainer(controller: object | null) {
    const listeners = new Set<() => void>();
    const sw = {
      controller,
      addEventListener: (_t: string, f: () => void) => listeners.add(f),
      removeEventListener: (_t: string, f: () => void) => listeners.delete(f),
      change(next: object | null) {
        sw.controller = next;
        listeners.forEach((f) => f());
      },
    };
    return sw;
  }

  /** A worker that answers the page's `build` message the way web/sw/sw.js does. */
  const worker = (build: string) => ({ postMessage: (m: { type: string }, ports: MessagePort[]) => m.type === "build" && ports[0]!.postMessage(build) });

  it("counts a change only when the new worker reports the same build as the one it replaced, and raises nothing", async () => {
    sameBuildReinstallsStore.set(0);
    const sw = fakeContainer(worker("aaaaaaaaaa"));
    const stop = watchController(sw as unknown as ServiceWorkerContainer);
    const before = offlineStore.get();
    sw.change(worker("aaaaaaaaaa")); // the same build installed again
    await waitFor(() => expect(sameBuildReinstallsStore.get()).toBe(1));
    sw.change(worker("bbbbbbbbbb")); // an update
    sw.change(worker("bbbbbbbbbb"));
    await waitFor(() => expect(sameBuildReinstallsStore.get()).toBe(2));
    sw.change({}); // a worker that does not report its build
    sw.change(worker("bbbbbbbbbb"));
    sw.change(worker("bbbbbbbbbb"));
    await waitFor(() => expect(sameBuildReinstallsStore.get()).toBe(3));
    expect(offlineStore.get()).toBe(before);
    render(<OfflineNotice />);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    stop();
  });

  it("does not count the first worker to take control of a tab opened before any", async () => {
    sameBuildReinstallsStore.set(0);
    const sw = fakeContainer(null);
    const stop = watchController(sw as unknown as ServiceWorkerContainer);
    sw.change(worker("aaaaaaaaaa"));
    sw.change(worker("aaaaaaaaaa")); // only this one is a reinstall
    await waitFor(() => expect(sameBuildReinstallsStore.get()).toBe(1));
    stop();
  });

  it("is registered, and its changes counted, from the app's start in a production build", async () => {
    vi.stubEnv("PROD", true);
    const register = vi.fn().mockResolvedValue({});
    const sw = Object.assign(fakeContainer(worker("aaaaaaaaaa")), { register });
    Object.defineProperty(navigator, "serviceWorker", { value: sw, configurable: true });
    sameBuildReinstallsStore.set(0);
    const stop = initOffline(new QueryClient());
    try {
      expect(register).toHaveBeenCalledWith("/sw.js", { scope: "/" });
      sw.change(worker("aaaaaaaaaa"));
      await waitFor(() => expect(sameBuildReinstallsStore.get()).toBe(1));
    } finally {
      stop();
      Reflect.deleteProperty(navigator, "serviceWorker");
      vi.unstubAllEnvs();
    }
  });

  it("is not asked to check for a new script when the tab comes back", async () => {
    const update = vi.fn();
    const getRegistration = vi.fn().mockResolvedValue({ update });
    Object.defineProperty(navigator, "serviceWorker", { value: { getRegistration }, configurable: true });
    const stop = initOffline(new QueryClient());
    try {
      document.dispatchEvent(new Event("visibilitychange"));
      await new Promise((r) => setTimeout(r, 0));
      expect(update).not.toHaveBeenCalled();
    } finally {
      stop();
      Reflect.deleteProperty(navigator, "serviceWorker");
    }
  });
});

describe("a newer web build, from the app's start", () => {
  const realBuild = BUNDLE.build;
  const reload = vi.fn();
  const unanswered: Array<(e: Error) => void> = [];
  let stop = () => {};
  beforeEach(() => {
    BUNDLE.build = "page000000";
    serverBuildStore.set(null);
    sessionStorage.removeItem(RELOADED_FOR);
    reload.mockClear();
    vi.stubGlobal("location", { ...window.location, pathname: "/l/unread", reload });
    // No answer while the test runs: a queued change stays queued, and the app is not told it is offline.
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((_resolve, reject) => unanswered.push(reject))));
  });
  afterEach(async () => {
    stop();
    // Let the send that is still waiting end, or the next flush would queue up behind it.
    unanswered.splice(0).forEach((reject) => reject(new TypeError("offline")));
    await flushQueue();
    BUNDLE.build = realBuild;
    vi.unstubAllGlobals();
  });

  it("is reloaded into", async () => {
    stop = initOffline(new QueryClient());
    noteServerBuild("server0001");
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  });

  it("waits while a change left by an earlier session has still to be sent", async () => {
    // Every read of the queue is kept, so the test can wait until the queue has been read and acted on.
    const mem = memoryBackendForTests();
    const reads: ReturnType<typeof mem.all>[] = [];
    setOfflineBackendForTests({ ...mem, all: () => reads[reads.push(mem.all()) - 1]! });
    const readsSettle = async () => {
      for (let n = -1; n !== reads.length; ) {
        n = reads.length;
        await Promise.all(reads);
        await new Promise((r) => setTimeout(r, 0));
      }
    };
    await queueStar("1001", true);
    stop = initOffline(new QueryClient());
    await readsSettle();
    setPending(0); // as at a launch, before the queue has been counted
    const before = reads.length;
    noteServerBuild("server0001");
    await readsSettle();
    expect(reads.length).toBeGreaterThan(before);
    expect(reload).not.toHaveBeenCalled();
  });
});

// #108: under TanStack Query's default network mode ("online"), every query and mutation started after the browser's
// `offline` event sat paused before sending anything, so the service worker never got to answer from its copies and
// the offline queue never ran.
describe("the query client offline", () => {
  const offline = () => {
    browser(false);
    onlineManager.setOnline(false);
  };
  afterEach(() => {
    onlineManager.setOnline(true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const wrapperFor = (c: QueryClient) =>
    function Wrapper({ children }: { children: ReactNode }) {
      return <QueryClientProvider client={c}>{children}</QueryClientProvider>;
    };
  /** One plain read through the app's client: the article detail, which the worker keeps. */
  const useArticle = () => useQuery({ queryKey: ["probe-108"], queryFn: ({ signal }) => api<{ title: string }>("/api/items/1001", { signal }) });

  it("reads and writes always try the network, and a failed screen loads again on reconnect", () => {
    const d = makeQueryClient().getDefaultOptions();
    expect(d.queries?.networkMode).toBe("always");
    expect(d.queries?.refetchOnReconnect).toBe(true);
    expect(d.queries?.refetchOnWindowFocus).toBe(false);
    expect(d.mutations?.networkMode).toBe("always");
  });

  it("a network failure is retried online, not while the browser says it is offline", () => {
    const retry = makeQueryClient().getDefaultOptions().queries?.retry as (n: number, e: unknown) => boolean;
    const net = new ApiError(0, "network");
    expect(retry(0, net)).toBe(true);
    expect(retry(1, new ApiError(503, "x"))).toBe(true);
    expect(retry(2, net)).toBe(false);
    expect(retry(0, new ApiError(401, "auth"))).toBe(false);
    expect(retry(0, new ApiError(404, "not_found"))).toBe(false);
    offline();
    expect(retry(0, net)).toBe(false);
    expect(retry(0, new ApiError(503, "x"))).toBe(true); // an answer from a struggling server is still worth another try
    const never = makeQueryClient({ retry: false }).getDefaultOptions().queries?.retry as typeof retry;
    expect(never(0, new ApiError(503, "x"))).toBe(false);
  });

  it("a read offline asks the service worker: its copy is shown, not a paused query", async () => {
    offline();
    const res = new Response(JSON.stringify(detail(1)), { headers: { "Content-Type": "application/json", "X-Kipple-Cache": "1" } });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res));
    const { result } = renderHook(useArticle, { wrapper: wrapperFor(makeQueryClient()) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.title).toBe(detail(1).title);
  });

  it("a read nothing on the device can answer fails at once, without retries, and loads when the network is back", async () => {
    offline();
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(useArticle, { wrapper: wrapperFor(makeQueryClient()) });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.fetchStatus).toBe("idle");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValue(json(detail(1)));
    browser(true);
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("opening and starring offline are queued, not paused until the network returns", async () => {
    offline();
    netFail();
    const c = makeQueryClient();
    c.setQueryData(keys.item("1001"), detail(1));
    const star = renderHook(() => useToggleStar(), { wrapper: wrapperFor(c) });
    star.result.current.mutate({ id: "1001", starred: true });
    await waitFor(() => expect(star.result.current.isSuccess).toBe(true));
    const open = renderHook(() => useOpenItem(), { wrapper: wrapperFor(c) });
    open.result.current.mutate({ id: "1001", via: "tap" });
    await waitFor(() => expect(open.result.current.isSuccess).toBe(true));
    expect(offlineStore.get().pending).toBe(2);
  });

  it("a write that is not queued fails offline, worded like the pull gesture's refusal", async () => {
    offline();
    netFail();
    const toast = vi.spyOn(toasts, "toast");
    const refresh = renderHook(() => useRefreshAll(), { wrapper: wrapperFor(makeQueryClient()) });
    refresh.result.current.mutate();
    await waitFor(() => expect(refresh.result.current.isError).toBe(true));
    expect(toast).toHaveBeenCalledWith("Couldn't refresh. You're offline.", "error");
  });

  it("the online state starts from the browser's, so a launch offline still sees the network come back", () => {
    browser(false);
    const stop = initOffline(new QueryClient());
    try {
      expect(onlineManager.isOnline()).toBe(false);
    } finally {
      stop();
    }
  });
});

// Read an article offline, close the app, reopen it offline: the service worker's stored copy still says unread, and
// the queue (what the user did since) was never laid over it.
describe("the queue laid over the worker's stored copy", () => {
  afterEach(() => {
    onlineManager.setOnline(true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const wrap = (c: QueryClient) =>
    function Wrapper({ children }: { children: ReactNode }) {
      return <QueryClientProvider client={c}>{children}</QueryClientProvider>;
    };
  const cached = { "X-Kipple-Cache": "1" };
  const unread = { view: "unread" } as const;
  const goOffline = () => {
    browser(false);
    onlineManager.setOnline(false);
  };

  it("a list served from the stored copy shows what was queued since", async () => {
    await queueRead(["1001"], true);
    await queueStar("1002", true);
    goOffline();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(pageOf([card(1), card(2), card(3)]), 200, cached)));
    const { result } = renderHook(() => useItems(unread), { wrapper: wrap(makeQueryClient()) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(flattenItems(result.current.data).map((r) => [r.id, r.read, r.starred])).toEqual([
      ["1001", true, false],
      ["1002", false, true],
      ["1003", false, false],
    ]);
  });

  it("an article served from the stored copy shows what was queued since", async () => {
    await queueRead(["1001"], true);
    goOffline();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(detail(1), 200, cached)));
    const { result } = renderHook(() => useItem("1001"), { wrapper: wrap(makeQueryClient()) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.read).toBe(true);
  });

  it("a live answer is left alone", async () => {
    await queueRead(["1001"], true);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(pageOf([card(1)]))));
    const { result } = renderHook(() => useItems(unread), { wrapper: wrap(makeQueryClient()) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(flattenItems(result.current.data)[0]?.read).toBe(false);
  });

  it("a sent queue patches the lists it changed", async () => {
    await queueRead(["1001"], true);
    mockFetch({ "POST /api/items/mark-read": () => json({ changed: ["1001"], restored: [] }), "GET /api/bootstrap": () => json({}) });
    const qc = new QueryClient();
    qc.setQueryData(keys.items(unread), { pages: [pageOf([card(1)])], pageParams: [""] });
    await flushQueue(qc);
    expect(flattenItems(qc.getQueryData(keys.items(unread)))[0]?.read).toBe(true);
  });
});

describe("the badges while offline", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const unread = { view: "unread" } as const;
  /** A client holding the bootstrap and an Unread list of articles 1001 to 1003. */
  function client(items = [card(1), card(2), card(3)]) {
    const c = new QueryClient();
    c.setQueryData(keys.bootstrap, bootstrap);
    c.setQueryData(keys.items(unread), { pages: [pageOf(items)], pageParams: [""] });
    return c;
  }
  const counts = (b: Bootstrap | undefined) => [b?.counts.unread, b?.feeds[0]?.unread, b?.folders[0]?.unread];

  it("a mark queued offline (swipe, key, scroll, bulk) moves them at once, and only for articles it changed", async () => {
    const c = client([card(1), card(2), card(3, { read: true })]);
    netFail();
    await applyRead(c, ["1001", "1002", "1003"], true, "swipe");
    expect(counts(c.getQueryData(keys.bootstrap))).toEqual([1, 1, 1]);
    await applyRead(c, ["1001"], false, "scroll");
    expect(counts(c.getQueryData(keys.bootstrap))).toEqual([2, 2, 2]);
    expect(offlineStore.get().pending).toBe(2);
  });

  it("opening an article offline moves them too", async () => {
    const c = client();
    c.setQueryData(keys.item("1001"), detail(1));
    netFail();
    const { result } = renderHook(() => useOpenItem(), { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={c}>{children}</QueryClientProvider> });
    result.current.mutate({ id: "1001", via: "tap" });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(counts(c.getQueryData(keys.bootstrap))).toEqual([2, 2, 2]);
  });

  it("a mark sent online leaves them to the server's counts event", async () => {
    const c = client();
    mockFetch({ "POST /api/items/mark-read": () => json({ changed: ["1001"], restored: [] }) });
    await applyRead(c, ["1001"], true, "key");
    expect(counts(c.getQueryData(keys.bootstrap))).toEqual([3, 3, 3]);
  });

  describe("after the app is closed and opened again before the queue is sent", () => {
    const stops: Array<() => void> = [];
    afterEach(() => {
      onlineManager.setOnline(true);
      stops.splice(0).forEach((f) => f());
    });
    // Two folders, Tech inside News, a feed in each; 5 unread, 1 starred.
    const stored: Bootstrap = {
      ...bootstrap,
      server_time: 1_700_000_000,
      folders: [
        { id: "1", name: "News", position: 0, is_default: true, unread: 5 },
        { id: "2", parent_id: "1", name: "Tech", position: 1, is_default: false, unread: 2 },
      ],
      feeds: [
        { ...bootstrap.feeds[0]!, id: "1", folder_id: "1", unread: 3 },
        { ...bootstrap.feeds[0]!, id: "2", folder_id: "2", unread: 2 },
      ],
      counts: { unread: 5, starred: 1 },
    };
    /** total, feed 1, feed 2, News, Tech, starred */
    const all = (b: Bootstrap | undefined) => [b?.counts.unread, ...(b?.feeds.map((f) => f.unread) ?? []), ...(b?.folders.map((f) => f.unread) ?? []), b?.counts.starred];
    /** A tab holding the bootstrap and an Unread list; its queue outlives the page (IndexedDB) unless `durable` is false. */
    function session(over: Partial<Bootstrap> = {}, { durable = true, mirror = true } = {}) {
      setOfflineBackendForTests({ ...memoryBackendForTests(), durable });
      const c = new QueryClient();
      c.setQueryData(keys.bootstrap, { ...stored, ...over });
      c.setQueryData(keys.items(unread), { pages: [pageOf([card(1), card(2), card(3), card(4, { feed_id: "2" }), card(5, { feed_id: "2" })])], pageParams: [""] });
      if (mirror) stops.push(mirrorCounts(c));
      return c;
    }
    const wrapper = (c: QueryClient) =>
      function Wrapper({ children }: { children: ReactNode }) {
        return <QueryClientProvider client={c}>{children}</QueryClientProvider>;
      };
    /** A new launch: the bootstrap the service worker answers with (its stored copy unless `live`). */
    async function relaunch(answer: Bootstrap, live = false) {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      onlineManager.setOnline(live);
      if (!live) {
        browser(false);
      }
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(answer, 200, live ? {} : { "X-Kipple-Cache": "1" })));
      const c = makeQueryClient();
      const { result } = renderHook(() => useBootstrap(), { wrapper: wrapper(c) });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      return result.current.data;
    }

    it("the badges count the queued marks across feeds, folders and the total", async () => {
      const c = session();
      netFail();
      await applyRead(c, ["1001", "1002"], true, "swipe");
      await applyRead(c, ["1004"], true, "key");
      await applyStar(c, "1003", true);
      expect(all(await relaunch(stored))).toEqual([2, 1, 1, 2, 1, 1]);
    });

    it("a mark undone offline leaves them where the stored copy had them", async () => {
      const c = session();
      netFail();
      await applyRead(c, ["1001", "1004"], true, "swipe");
      await applyRead(c, ["1001", "1004"], false, "key");
      expect(all(await relaunch(stored))).toEqual([5, 3, 2, 5, 2, 1]);
    });

    it("a read made online before going offline is not counted twice", async () => {
      // The server's counts event after reading 1001 online; the stored copy still counts it.
      const c = session({
        counts: { unread: 4, starred: 1 },
        feeds: [{ ...stored.feeds[0]!, unread: 2 }, stored.feeds[1]!],
        folders: [{ ...stored.folders[0]!, unread: 4 }, stored.folders[1]!],
      });
      c.setQueryData(keys.items(unread), { pages: [pageOf([card(1, { read: true }), card(2), card(4, { feed_id: "2" })])], pageParams: [""] });
      netFail();
      await applyRead(c, ["1001", "1002"], true, "bulk");
      expect(all(await relaunch(stored))).toEqual([3, 1, 2, 3, 2, 1]);
    });

    it("once the queue is sent the server's counts take over, and nothing counts twice", async () => {
      const c = session();
      netFail();
      await applyRead(c, ["1001"], true, "swipe");
      // Sent, but the bootstrap could not be fetched again before the app closed: the stored copy predates the
      // send, and the held counts (which already include it) still apply, once.
      mockFetch({ "POST /api/items/mark-read": () => json({ changed: ["1001"], restored: [] }) });
      await flushQueue();
      expect(offlineStore.get().pending).toBe(0);
      expect(all(await relaunch(stored))).toEqual([4, 2, 2, 4, 2, 1]);
      // The server's own answer (which counts the read) replaces them, and the copy it leaves is not changed again.
      const after: Bootstrap = { ...stored, server_time: stored.server_time + 60, counts: { unread: 4, starred: 1 }, feeds: [{ ...stored.feeds[0]!, unread: 2 }, stored.feeds[1]!], folders: [{ ...stored.folders[0]!, unread: 4 }, stored.folders[1]!] };
      expect(all(await relaunch(after, true))).toEqual([4, 2, 2, 4, 2, 1]);
      expect(all(await relaunch(after))).toEqual([4, 2, 2, 4, 2, 1]);
      expect(all(await relaunch(stored))).toEqual([5, 3, 2, 5, 2, 1]);
    });

    it("count a read still waiting even over a newer stored copy the page never saw (its new articles wait for a live answer)", async () => {
      const c = session({ fromCache: true } as Partial<Bootstrap>);
      netFail();
      await applyRead(c, ["1001"], true, "swipe");
      // The live answer (one new article in feed 2, the queued read not sent yet) landed after 5 s and was stored.
      const late: Bootstrap = {
        ...stored,
        server_time: stored.server_time + 30,
        counts: { unread: 6, starred: 1 },
        feeds: [stored.feeds[0]!, { ...stored.feeds[1]!, unread: 3 }],
        folders: [{ ...stored.folders[0]!, unread: 6 }, { ...stored.folders[1]!, unread: 3 }],
      };
      expect(all(await relaunch(late))).toEqual([4, 2, 2, 4, 2, 1]);
    });

    it("follow an online change that undoes a queued mark, even when no send follows", async () => {
      const c = session();
      netFail();
      await applyRead(c, ["1001"], true, "swipe");
      // Back online without the browser saying so: the unmark replaces the queued read, and the server's counts follow.
      mockFetch({ "POST /api/items/mark-read": () => json({ changed: ["1001"], restored: [] }) });
      await applyRead(c, ["1001"], false, "key");
      expect(offlineStore.get().pending).toBe(0);
      applyCounts(c, { unread_total: 5, feeds: { "1": 3, "2": 2 } });
      await flushQueue();
      expect(all(await relaunch(stored))).toEqual([5, 3, 2, 5, 2, 1]);
    });

    it("keep the read of an article opened offline, even when the stored copy is fetched again meanwhile", async () => {
      const c = session();
      c.setQueryData(keys.item("1001"), detail(1));
      let fail: (e: Error) => void = () => {};
      const net = mockFetch({
        "POST /api/items/1001/open": () => new Promise<Response>((_, reject) => (fail = reject)),
        "GET /api/bootstrap": () => json(stored, 200, { "X-Kipple-Cache": "1" }),
      });
      const { result } = renderHook(() => ({ open: useOpenItem(), boot: useBootstrap() }), { wrapper: wrapper(c) });
      act(() => result.current.open.mutate({ id: "1001", via: "tap" }));
      await waitFor(() => expect(all(c.getQueryData(keys.bootstrap))).toEqual([4, 2, 2, 4, 2, 1]));
      // A refetch answered from the stored copy while the open waits for the network keeps the page's counts.
      await act(() => c.refetchQueries({ queryKey: keys.bootstrap }));
      expect(net.calls.filter((r) => r.url.pathname === "/api/bootstrap")).toHaveLength(1);
      expect(all(c.getQueryData(keys.bootstrap))).toEqual([4, 2, 2, 4, 2, 1]);
      fail(new TypeError("offline"));
      await waitFor(() => expect(result.current.open.isSuccess).toBe(true));
      expect(all(await relaunch(stored))).toEqual([4, 2, 2, 4, 2, 1]);
    });

    it("a live bootstrap that does not have the queued changes yet does not replace them", async () => {
      const c = session();
      netFail();
      await applyRead(c, ["1001"], true, "swipe");
      // A patchy network: the bootstrap gets through, the queued read has not been sent.
      expect(all(await relaunch(stored, true))).toEqual([4, 2, 2, 4, 2, 1]);
      expect(all(await relaunch(stored))).toEqual([4, 2, 2, 4, 2, 1]);
    });

    it("readBootstrapBoth hands back the server's own counts beside the ones the queue shows", async () => {
      const c = session();
      netFail();
      await applyRead(c, ["1001", "1002"], true, "swipe");
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      onlineManager.setOnline(true);
      vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => json(stored, 200, {})));
      const both = await readBootstrapBoth(c, undefined, { fresh: true });
      expect(all(both.answer)).toEqual([3, 1, 2, 3, 2, 1]);
      expect(all(both.server)).toEqual([5, 3, 2, 5, 2, 1]);
      expect(all(await readBootstrap(c, undefined, { fresh: true }))).toEqual([3, 1, 2, 3, 2, 1]);
    });

    it("another tab that queued nothing itself does not overwrite them", async () => {
      const a = session();
      netFail();
      await applyRead(a, ["1001"], true, "swipe");
      // A second tab: its own module state, its own page, which sees the queue grow and refetches its bootstrap.
      resetOfflineForTests();
      const b = session();
      setPending(1);
      b.setQueryData(keys.bootstrap, { ...stored });
      expect(all(await relaunch(stored))).toEqual([4, 2, 2, 4, 2, 1]);
    });

    it("with nothing queued or kept, an answer keeps its own counts; a refused change drops the kept ones", async () => {
      const shown: Bootstrap = { ...stored, counts: { unread: 1, starred: 1 } };
      expect((await countsForAnswer(stored, false, { shown })).counts.unread).toBe(5);
      const c = session();
      netFail();
      await applyRead(c, ["1001"], true, "swipe");
      vi.spyOn(toasts, "toast").mockImplementation(() => 0);
      mockFetch({ "POST /api/items/mark-read": () => json({ error: "gone" }, 404) });
      await flushQueue();
      expect(localStorage.getItem("kipple-offline-counts")).toBeNull();
      expect((await countsForAnswer(stored, false, { shown: c.getQueryData(keys.bootstrap) })).counts.unread).toBe(5);
    });

    it("a refused change with others still waiting keeps them, so the waiting ones still count", async () => {
      const c = session();
      netFail();
      await applyRead(c, ["1001"], true, "swipe");
      await applyRead(c, ["1004"], true, "key");
      vi.spyOn(toasts, "toast").mockImplementation(() => 0);
      // The first change is refused for good, the second gets a 503 and waits.
      mockFetch({
        "POST /api/items/mark-read": (_u, init) =>
          (JSON.parse(String(init?.body)) as { ids: string[] }).ids.includes("1001") ? json({ error: "gone" }, 404) : json({ error: "down" }, 503),
      });
      await flushQueue();
      expect(offlineStore.get().pending).toBe(1);
      expect(all(await relaunch(stored))).toEqual([3, 2, 1, 3, 1, 1]);
    });

    it("are not written back after another tab emptied the queue", async () => {
      const c = session();
      netFail();
      await applyRead(c, ["1001"], true, "swipe");
      await new Promise((r) => setTimeout(r, 0)); // this tab's own writes for that change have landed
      expect(localStorage.getItem("kipple-offline-counts")).not.toBeNull();
      // Another tab sent the queue and got a live bootstrap (or signed out): the shared queue is empty, the counts gone.
      setOfflineBackendForTests({ ...memoryBackendForTests(), durable: true });
      localStorage.removeItem("kipple-offline-counts");
      // This tab still thinks it queued a change; its counts move and its pending count catches up.
      c.setQueryData(keys.bootstrap, { ...c.getQueryData<Bootstrap>(keys.bootstrap)!, counts: { unread: 3, starred: 1 } });
      setPending(0);
      await new Promise((r) => setTimeout(r, 0));
      expect(localStorage.getItem("kipple-offline-counts")).toBeNull();
    });

    it("a queue that cannot be read counts as holding changes, so a live answer keeps them", async () => {
      const c = session();
      netFail();
      await applyRead(c, ["1001"], true, "swipe");
      setOfflineBackendForTests({ ...memoryBackendForTests(), durable: true, all: () => Promise.reject(new Error("blocked")) });
      expect(all(await relaunch(stored, true))).toEqual([4, 2, 2, 4, 2, 1]);
      expect(localStorage.getItem("kipple-offline-counts")).not.toBeNull();
    });

    it("are not kept when the queue itself would not outlive the page", async () => {
      const c = session({}, { durable: false });
      netFail();
      await applyRead(c, ["1001"], true, "swipe");
      expect(all(c.getQueryData(keys.bootstrap))).toEqual([4, 2, 2, 4, 2, 1]);
      expect(localStorage.getItem("kipple-offline-counts")).toBeNull();
    });

    it("the app keeps them from its start (initOffline)", async () => {
      netFail();
      const c = session({}, { mirror: false });
      stops.push(initOffline(c));
      await applyRead(c, ["1001"], true, "swipe");
      expect(all(await relaunch(stored))).toEqual([4, 2, 2, 4, 2, 1]);
    });

    it("go with a sign-out, and a value in another shape is ignored", async () => {
      const c = session();
      netFail();
      await applyRead(c, ["1001"], true, "swipe");
      await wipeOfflineData();
      expect(all(await relaunch(stored))).toEqual([5, 3, 2, 5, 2, 1]);
      // A value in the right shape is used (nothing queued, but counts kept), so the ones below are refused for their shape.
      localStorage.setItem("kipple-offline-counts", '{"counts":{"unread":4},"feeds":{},"folders":{}}');
      expect((await relaunch(stored))?.counts.unread).toBe(4);
      for (const v of ["{", "[1]", '{"counts":{"unread":"4"},"feeds":{},"folders":{}}', '{"counts":{"unread":4},"feeds":null,"folders":{}}', '{"base":1,"counts":{"unread":4}}']) {
        localStorage.setItem("kipple-offline-counts", v);
        expect(all(await relaunch(stored))).toEqual([5, 3, 2, 5, 2, 1]);
      }
    });
  });

  it("a mark that could not be queued leaves them alone", async () => {
    const c = client();
    netFail();
    setOfflineBackendForTests({ ...memoryBackendForTests(), put: async () => Promise.reject(new Error("quota")) });
    vi.spyOn(toasts, "toast").mockImplementation(() => 0);
    await applyRead(c, ["1001"], true, "swipe");
    expect(counts(c.getQueryData(keys.bootstrap))).toEqual([3, 3, 3]);
  });
});

describe("the retry policy for reads", () => {
  const err = (status: number) => new ApiError(status, "x");

  it("asks again only when a second answer could differ (#572)", () => {
    for (const status of [0, 408, 429, 500, 502, 503]) expect(retryRead(0, err(status)), String(status)).toBe(true);
    for (const status of [400, 401, 403, 404, 409, 422]) expect(retryRead(0, err(status)), String(status)).toBe(false);
    expect(retryRead(0, new Error("boom"))).toBe(true);
    expect(retryRead(2, err(503))).toBe(false);
  });
});
