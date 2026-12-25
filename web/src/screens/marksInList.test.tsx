import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { QueryClient } from "@tanstack/react-query";
import App, { makeQueryClient } from "@/App";
import { authStore } from "@/api/client";
import { handleServerEvent, initialLive, liveStore } from "@/api/events";
import { keys } from "@/api/queries";
import type { ServerEvent } from "@/api/types";
import { clearToasts } from "@/shell/toasts";
import { bootstrap, card, json, mockFetch, pageOf } from "@/test/mockApi";
import { clearListMemory } from "./ListPane";

class NoES {
  addEventListener() {}
  close() {}
}

const cards = Array.from({ length: 6 }, (_, i) => card(i + 1));
const ids = cards.map((c) => c.id);
const gate = () => {
  let open = () => {};
  const opened = new Promise<void>((r) => (open = r));
  return { open, opened };
};

/** A server that keeps what is read and answers for the unread articles, as it stands when it is asked. `hold` keeps back
 * the answer to a read of the list, `holdMarks` a mark from reaching it. */
function server(perPage = 6) {
  const read = new Set<string>();
  const s = { read, reads: 0, hold: (_from: number): Promise<void> | undefined => undefined, holdMarks: undefined as Promise<void> | undefined };
  mockFetch({
    "GET /api/bootstrap": () => json(bootstrap),
    "GET /api/feeds": () => json([]),
    "GET /api/items": async (url) => {
      const from = Number(url.searchParams.get("cursor") ?? 0);
      const items = cards.slice(from, from + perPage).filter((c) => !read.has(c.id));
      const page = pageOf(items, from + perPage < cards.length ? String(from + perPage) : null, "2000");
      if (!url.searchParams.has("include")) {
        s.reads++; // not the copy the device keeps for offline
        await s.hold(from);
      }
      return json(page);
    },
    "POST /api/items/mark-read": async (_url, init) => {
      await s.holdMarks;
      const b = JSON.parse(String(init?.body)) as { ids?: string[]; read: boolean; bound?: { side: string; anchor: { id: string } } };
      const at = ids.indexOf(b.bound?.anchor.id ?? "");
      const its = b.ids ?? (b.bound ? (b.bound.side === "above" ? ids.slice(0, at) : ids.slice(at + 1)) : ids);
      const changed = its.filter((id) => read.has(id) !== b.read);
      for (const id of changed) if (b.read) read.add(id);
      else read.delete(id);
      return json({ changed, count: changed.length, ledger_ids: [], restored: [], kept: [], undoable: true });
    },
  });
  return s;
}

async function open() {
  const qc = makeQueryClient({ retry: false });
  window.history.replaceState({ idx: 0 }, "", "/l/unread");
  render(<App client={qc} />);
  await screen.findByText("Article number 1");
  return qc;
}
const shown = () => cards.filter((_, i) => screen.queryByText(`Article number ${i + 1}`)).length;
const menu = async (n: number, item: string | RegExp) => {
  const row = document.querySelector<HTMLElement>(`[data-item-id="${ids[n - 1]!}"]`)!;
  await userEvent.click(within(row).getByRole("button", { name: /^More actions/ }));
  await userEvent.click(await screen.findByRole("menuitem", { name: item }));
};
const tab = (name: RegExp) => userEvent.click(within(screen.getByRole("navigation", { name: "Primary" })).getByRole("link", { name }));
/** To the Feeds screen, and back to a list that is read again. */
async function lookAway(qc: QueryClient) {
  await tab(/Feeds/);
  await waitFor(() => expect(screen.queryByText("Article number 4")).toBeNull());
  await act(() => qc.invalidateQueries({ queryKey: keys.items({ view: "unread" }), refetchType: "none" }));
  await tab(/Articles/);
}
const undo = async () => userEvent.click(await screen.findByRole("button", { name: "Undo" }));

beforeEach(() => {
  authStore.set("unknown");
  liveStore.set(initialLive);
  vi.stubGlobal("EventSource", NoES);
  clearToasts();
  clearListMemory();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("Undo in an Unread list that was read again without the articles", () => {
  it("brings them back when the list was read before the Undo", async () => {
    const s = server();
    const qc = await open();
    await menu(4, "Mark above as read");
    await waitFor(() => expect(shown()).toBe(3));
    await lookAway(qc);
    await waitFor(() => expect(s.reads).toBe(2));
    await waitFor(() => expect(qc.isFetching()).toBe(0));
    await undo();
    await waitFor(() => expect(shown()).toBe(6));
    expect(s.read.size).toBe(0);
  });

  it("brings them back when the list is still being read at the Undo", async () => {
    const s = server();
    const qc = await open();
    await menu(4, "Mark above as read");
    await waitFor(() => expect(shown()).toBe(3));
    const held = gate();
    s.hold = () => (s.reads === 2 ? held.opened : undefined);
    await lookAway(qc);
    await waitFor(() => expect(s.reads).toBe(2));
    await undo();
    await waitFor(() => expect(s.read.size).toBe(0));
    held.open();
    await act(() => new Promise((r) => setTimeout(r, 300)));
    await waitFor(() => expect(shown()).toBe(6));
  });

  it("does not read a list again that still has them", async () => {
    const s = server();
    await open();
    await menu(4, "Mark above as read");
    await waitFor(() => expect(shown()).toBe(3));
    await undo();
    await waitFor(() => expect(shown()).toBe(6));
    await act(() => new Promise((r) => setTimeout(r, 100)));
    expect(s.reads).toBe(1);
  });
});

describe("a page that comes after its articles were marked read", () => {
  it.each([
    ["Mark everything", 0],
    ["Mark below as read", 2],
  ])("is not drawn in Unread, and is there after Undo (%s)", async (how, stays) => {
    const s = server(3);
    const held = gate();
    s.hold = (from) => (from ? held.opened : undefined);
    await open();
    await waitFor(() => expect(s.reads).toBe(2));
    if (how === "Mark everything") {
      await userEvent.click(screen.getAllByRole("button", { name: "List actions" })[0]!);
      await userEvent.click((await screen.findAllByRole("menuitem", { name: /^Mark .*as read/ }))[0]!);
      await userEvent.click(within(await screen.findByRole("dialog", { name: /^Mark/ })).getByRole("button", { name: /^Mark/ }));
    } else await menu(2, how);
    await waitFor(() => expect(shown()).toBe(stays));
    await waitFor(() => expect(s.read.size).toBe(6 - stays));
    held.open();
    await act(() => new Promise((r) => setTimeout(r, 400)));
    expect(shown()).toBe(stays);
    await undo();
    await waitFor(() => expect(shown()).toBe(6));
  });

  it("is read again at the Undo when it was asked for after the mark, and so came without them", async () => {
    const s = server(2);
    const held = gate();
    s.hold = (from) => (from === 2 ? held.opened : undefined);
    await open();
    await waitFor(() => expect(s.reads).toBe(2));
    await menu(1, "Mark below as read");
    await waitFor(() => expect(s.read.size).toBe(5));
    held.open();
    await waitFor(() => expect(s.reads).toBe(3)); // the last page
    await act(() => new Promise((r) => setTimeout(r, 100)));
    expect(shown()).toBe(1);
    await undo();
    await waitFor(() => expect(shown()).toBe(6));
  });
});

describe("the read state from another device", () => {
  const unreadElsewhere: ServerEvent = { type: "items.state", data: { ids: [ids[1]!], read: false, source: "key" } };
  it("brings back a row that was marked read here", async () => {
    server();
    const qc = await open();
    await menu(2, /^Mark (as )?read$/);
    await waitFor(() => expect(shown()).toBe(5), { timeout: 4000 });
    act(() => handleServerEvent(qc, unreadElsewhere));
    await waitFor(() => expect(shown()).toBe(6));
  });

  it.each(["an event", "a new read of the list"])("does not bring back rows whose mark is still on its way: that was before it (%s)", async (how) => {
    const s = server();
    const held = gate();
    s.holdMarks = held.opened;
    const qc = await open();
    await menu(4, "Mark above as read");
    await waitFor(() => expect(shown()).toBe(3));
    if (how === "an event") act(() => handleServerEvent(qc, unreadElsewhere));
    else {
      await lookAway(qc);
      await waitFor(() => expect(s.reads).toBe(2));
      await screen.findByText("Article number 4");
    }
    await act(() => new Promise((r) => setTimeout(r, 300)));
    expect(shown()).toBe(3);
    expect(s.read.size).toBe(0); // the mark was on its way all along
    held.open();
    await waitFor(() => expect(s.read.size).toBe(3));
    await act(() => new Promise((r) => setTimeout(r, 300)));
    expect(shown()).toBe(3);
  });
});
