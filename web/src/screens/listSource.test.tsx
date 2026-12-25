import { describe, expect, it } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { patchItems } from "@/api/queries";
import { card, json, mockFetch, pageOf } from "@/test/mockApi";
import { NO_RANGE_IN_PAGES, useItemsSource } from "./listSource";

function held(paged = false) {
  mockFetch({ "GET /api/items": () => json(pageOf([card(1), card(2), card(3)], null)) });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  return { qc, ...renderHook(() => useItemsSource({ view: "unread" }, paged), { wrapper }) };
}
const source = (paged: boolean) => held(paged);

describe("the server's list as a source", () => {
  it("mark above and below reach the whole loaded list on rows", async () => {
    const { result } = source(false);
    await waitFor(() => expect(result.current.cards).toHaveLength(3));
    const reach = result.current.rangeOf(result.current.cards[1]!);
    expect("cards" in reach && reach.cards.map((c) => c.id)).toEqual(result.current.cards.map((c) => c.id));
  });

  it("in a page layout they reach nothing, and the source says why", async () => {
    const { result } = source(true);
    await waitFor(() => expect(result.current.cards).toHaveLength(3));
    expect(result.current.rangeOf(result.current.cards[1]!)).toEqual({ why: NO_RANGE_IN_PAGES });
  });

  it("loads a later page without the articles that arrived after the first page", async () => {
    mockFetch({
      "GET /api/items": (url) =>
        url.searchParams.get("cursor")
          ? json(pageOf([card(0, { id: "40" }), card(0, { id: "120" }), card(0, { id: "30" })], null))
          : json(pageOf([card(0, { id: "100" }), card(0, { id: "50" })], "c1", "100")),
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
    const { result } = renderHook(() => useItemsSource({ view: "unread" }, false), { wrapper });
    await waitFor(() => expect(result.current.cards).toHaveLength(2));
    result.current.loadMore();
    await waitFor(() => expect(result.current.cards.map((c) => c.id)).toEqual(["100", "50", "40", "30"]));
    expect(result.current.more).toBe(false);
  });
  it("the start of the list, read again, keeps what was marked while it was being read", async () => {
    const { result, qc } = held();
    await waitFor(() => expect(result.current.cards).toHaveLength(3));
    let answer: (() => void) | undefined;
    mockFetch({ "GET /api/items": () => new Promise<Response>((r) => (answer = () => r(json(pageOf([card(1), card(2), card(3)], null))))) });
    const reading = result.current.readStart();
    patchItems(qc, [card(1).id], { starred: true });
    await waitFor(() => expect(answer).toBeDefined());
    answer!();
    const start = await reading;
    patchItems(qc, [card(2).id], { read: true }); // before what was read is shown
    await start.apply();
    await waitFor(() => expect(result.current.cards.map((c) => [c.starred, c.read])).toEqual([[true, false], [false, true], [false, false]]));
  });
  it("keeps every article of a later page in a search by relevance", async () => {
    mockFetch({
      "GET /api/items": (url) =>
        url.searchParams.get("cursor")
          ? json(pageOf([card(0, { id: "40" }), card(0, { id: "120" })], null))
          : json(pageOf([card(0, { id: "100" })], "c1", "100")),
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
    const { result } = renderHook(() => useItemsSource({ view: "all", q: "kipple", order: "rank" }, false), { wrapper });
    await waitFor(() => expect(result.current.cards).toHaveLength(1));
    result.current.loadMore();
    await waitFor(() => expect(result.current.cards.map((c) => c.id)).toEqual(["100", "40", "120"]));
  });
});
