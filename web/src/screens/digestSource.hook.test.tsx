import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { makeQueryClient } from "@/App";
import { keys, patchItems } from "@/api/queries";
import type { Bootstrap, Feed } from "@/api/types";
import { authStore } from "@/api/client";
import { initialLive, liveStore } from "@/api/events";
import { resetDevicePrefs, updateDevicePrefs } from "@/lib/devicePrefs";
import { bootstrap, card, json, mockFetch, pageOf } from "@/test/mockApi";
import { clearDigestPlaces, useDigestSource } from "./digestSource";

class NoES {
  addEventListener() {}
  close() {}
}

const NAMES = ["Alpha", "Beta"];
/** Two folders, each with one feed holding `unread[i]` unread articles. */
function library(unread: number[]): Bootstrap {
  const folders = unread.map((n, i) => ({ id: String(10 + i), name: NAMES[i]!, position: i, is_default: i === 0, unread: n }));
  const feeds: Feed[] = unread.map((n, i) => ({ ...bootstrap.feeds![0]!, id: String(20 + i), folder_id: String(10 + i), title: `${NAMES[i]} Feed`, unread: n, pace: null }));
  return { ...bootstrap, folders, feeds, counts: { unread: unread.reduce((a, b) => a + b, 0), starred: 0 } };
}

beforeEach(() => {
  clearDigestPlaces();
  authStore.set("unknown");
  liveStore.set(initialLive);
  resetDevicePrefs();
  updateDevicePrefs({ peekSeen: true, layout: "digest" });
  vi.stubGlobal("EventSource", NoES);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("a new page keeps what was marked while it was being read", async () => {
  const starts: (() => void)[] = [];
  mockFetch({
    "GET /api/bootstrap": () => json(library([2])),
    "GET /api/items": (_u, init) => {
      const answer = () => json(pageOf([card(1, { feed_id: "20" }), card(2, { feed_id: "20" })], null, "900000"));
      return new Headers(init?.headers).has("X-Kipple-Fresh") ? new Promise<Response>((r) => starts.push(() => r(answer()))) : answer();
    },
    "GET /api/settings": () => json({ settings: [], values: {} }),
  });
  const qc = makeQueryClient({ retry: false });
  const { result } = renderHook(() => useDigestSource({ view: "unread" }, true), { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider> });
  await waitFor(() => expect(result.current.cards).toHaveLength(2));
  const reading = result.current.readStart!();
  await waitFor(() => expect(starts).toHaveLength(1));
  patchItems(qc, [card(1).id], { read: true });
  starts[0]!();
  await (await reading).apply();
  await waitFor(() => expect(result.current.cards.map((c) => c.read)).toEqual([true, false]));
});

describe("the server counts held for a new page", () => {
  const scope = { view: "unread" as const };
  /** The server says Beta has 3 unread until the visit that comes back; `hang` leaves the hook's own first bootstrap request unanswered. */
  function setup(hang = false) {
    let serverNow = library([2, 3]);
    let asked = 0;
    mockFetch({
      "GET /api/bootstrap": () => (hang && asked++ === 0 ? new Promise<Response>(() => {}) : json(serverNow)),
      "GET /api/items": (u) => {
        const n = Number(u.searchParams.get("folder")) - 10;
        if (!(n >= 0)) return json(pageOf([]));
        return json(pageOf([card(1, { id: String(1000 * (n + 1)), feed_id: String(20 + n), title: `${NAMES[n]} story` })], null, "900000"));
      },
      "GET /api/settings": () => json({ settings: [], values: {} }),
    });
    const qc = makeQueryClient({ retry: false });
    const wrap = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
    /** Back on the list later, when the server and the cache both say Beta has nothing unread. */
    const comeBack = async () => {
      serverNow = library([2, 0]);
      // The read the first visit's apply asked for again has been answered (with the old counts) or dropped by now.
      await qc.cancelQueries({ queryKey: keys.bootstrap });
      qc.setQueryData(keys.bootstrap, serverNow);
      const again = renderHook(() => useDigestSource(scope, true), { wrapper: wrap });
      await waitFor(() => expect(again.result.current.digest.sections.length).toBeGreaterThan(0));
      return again.result.current.digest.sections.map((s) => s.title);
    };
    return { qc, wrap, comeBack };
  }

  it("are not held by a read that lands on a list nothing is showing", async () => {
    const { wrap, comeBack } = setup();
    const off = renderHook(() => useDigestSource(scope, false), { wrapper: wrap });
    const start = await off.result.current.readStart!();
    await start.apply();
    off.unmount();
    expect(await comeBack()).toEqual(["Alpha"]);
  });

  it("are not held when the hook leaves before the bootstrap came back, with no page planned", async () => {
    const { wrap, comeBack } = setup(true);
    const first = renderHook(() => useDigestSource(scope, true), { wrapper: wrap });
    const start = await first.result.current.readStart!();
    first.unmount();
    await start.apply(); // its counts land with nothing to plan them
    expect(await comeBack()).toEqual(["Alpha"]);
  });
});
