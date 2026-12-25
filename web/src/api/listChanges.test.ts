import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InfiniteQueryObserver, type InfiniteData } from "@tanstack/react-query";
import { makeQueryClient } from "@/App";
import { card, detail, json, mockFetch, pageOf } from "@/test/mockApi";
import { answersSoFar, bringBack, dropFromLists, enterList, isUnreadList, itemsQuery, keys, patchItems, scopeKey } from "./queries";
import type { Card, ItemsPage, Scope } from "./types";

const UNREAD: Scope = { view: "unread" };

/** A list of the articles 1 and 2 with a second page of article 3. Each request waits until `answer` is called, the last one first. */
function open(queryKey: readonly unknown[]) {
  const waiting: (() => void)[] = [];
  let failing = false;
  // As the server has them when it is asked: nothing that is changed here has reached it.
  mockFetch({
    "GET /api/items": (u) =>
      new Promise<Response>((done) =>
        waiting.push(() => done(failing ? json({ error: { code: "bad_request", message: "bad cursor" } }, 400) : json(u.searchParams.has("cursor") ? pageOf([card(3)], null) : pageOf([card(1), card(2)], "next")))),
      ),
  });
  const qc = makeQueryClient({ retry: false });
  const list = new InfiniteQueryObserver(qc, itemsQuery(UNREAD, queryKey));
  const leave = list.subscribe(() => {});
  const items = () => (qc.getQueryData<InfiniteData<ItemsPage>>(queryKey)?.pages ?? []).flatMap((p) => p.items);
  const asked = (n = 1) => vi.waitFor(() => expect(waiting).toHaveLength(n));
  const answer = async (fails = false) => {
    failing = fails;
    waiting.pop()!();
    await vi.waitFor(() => expect(qc.isFetching()).toBe(0));
  };
  const of = (id: string): Card | undefined => items().find((i) => i.id === id);
  return { qc, list, leave, asked, answer, of, ids: () => items().map((i) => i.id) };
}
const [one, two, three] = [1, 2, 3].map((n) => card(n).id) as [string, string, string];

beforeEach(() => vi.stubGlobal("EventSource", class {}));
afterEach(() => vi.unstubAllGlobals());

describe.each([
  ["a list", keys.items(UNREAD)],
  ["a section of a Digest", keys.section(UNREAD)],
])("what is changed in %s while it is being read", (_, queryKey) => {
  it("stays when its next page comes", async () => {
    const l = open(queryKey);
    await l.asked();
    await l.answer();
    void l.list.fetchNextPage();
    await l.asked();
    patchItems(l.qc, [one], { read: true });
    patchItems(l.qc, [one], { starred: true });
    dropFromLists(l.qc, [two], isUnreadList);
    await l.answer();
    expect(l.ids()).toEqual([one, three]);
    expect(l.of(one)).toMatchObject({ read: true, starred: true });
  });

  it("stays when the answer is from before the change, the last change of an article winning", async () => {
    const l = open(queryKey);
    await l.asked();
    await l.answer();
    void l.list.refetch();
    await l.asked();
    patchItems(l.qc, [one, two], { read: true });
    patchItems(l.qc, [two], { read: false }); // its Undo
    await l.answer();
    expect(l.of(one)!.read).toBe(true);
    expect(l.of(two)!.read).toBe(false);
  });

  it.each(["dropped", "failed"])("stays when the request is %s, and is not made again by a later one", async (how) => {
    const l = open(queryKey);
    await l.asked();
    await l.answer();
    void l.list.fetchNextPage();
    await l.asked();
    patchItems(l.qc, [one], { read: true });
    if (how === "dropped") await l.qc.cancelQueries({ queryKey });
    await l.answer(how === "failed");
    expect(l.of(one)!.read).toBe(true);
    patchItems(l.qc, [one], { read: false }); // nothing is being read
    void l.list.refetch();
    await l.asked();
    await l.answer();
    expect(l.of(one)!.read).toBe(false);
  });

  it.each([
    ["its next page", true],
    ["its next page", false],
    ["the whole list", true],
    ["the whole list", false],
  ])("gives way to a newer answer, when the list is read again while %s is being read (another change during that: %s)", async (what, more) => {
    const l = open(queryKey);
    await l.asked();
    await l.answer();
    void (what === "its next page" ? l.list.fetchNextPage() : l.list.refetch());
    await l.asked();
    patchItems(l.qc, [one], { read: true }); // and unread again on another device
    void l.qc.invalidateQueries({ queryKey });
    await l.asked(2);
    if (more) patchItems(l.qc, [two], { read: true });
    await l.answer();
    expect(l.of(one)!.read).toBe(false);
    expect(l.of(two)!.read).toBe(more);
  });

  it("does not take off the mark that the list is to be read again", async () => {
    const l = open(queryKey);
    await l.asked();
    await l.answer();
    void l.qc.invalidateQueries({ queryKey, refetchType: "none" });
    patchItems(l.qc, [one], { read: true });
    expect(l.qc.getQueryState(queryKey)!.isInvalidated).toBe(true);
  });

  it("does not take off that mark when the list is left while it is being read again", async () => {
    const l = open(queryKey);
    await l.asked();
    await l.answer();
    void l.qc.invalidateQueries({ queryKey });
    await l.asked();
    patchItems(l.qc, [one], { read: true });
    l.leave();
    await vi.waitFor(() => expect(l.qc.isFetching()).toBe(0));
    expect(l.of(one)!.read).toBe(true);
    expect(l.qc.getQueryState(queryKey)!.isInvalidated).toBe(true);
  });

  it("is made in a list that counts as being read with no request behind it", () => {
    const qc = makeQueryClient({ retry: false });
    qc.setQueryData<InfiniteData<ItemsPage>>(queryKey, { pages: [pageOf([card(1)])], pageParams: [""] });
    qc.getQueryCache().find({ queryKey })!.setState({ fetchStatus: "fetching" });
    patchItems(qc, [one], { read: true });
    patchItems(qc, [one], { starred: true });
    expect(qc.getQueryData<InfiniteData<ItemsPage>>(queryKey)!.pages[0]!.items[0]).toMatchObject({ read: true, starred: true });
  });
});

describe.each([
  ["a list", keys.items(UNREAD)],
  ["a section of a Digest", keys.section(UNREAD)],
])("an article marked read before %s had it, unread again", (_, queryKey) => {
  const far = card(99).id;
  /** The list with its first page, marked and the reader in it. */
  async function marked() {
    const l = open(queryKey);
    await l.asked();
    await l.answer();
    const leave = enterList(l.qc, String(queryKey[1]));
    const marks = new Map([[far, answersSoFar()]]);
    patchItems(l.qc, [one], { read: true }); // a change here is no answer
    return { ...l, leave, back: (key = scopeKey(UNREAD)) => bringBack(l.qc, key, marks) };
  }

  it("does not have the list read again when nothing came since: a later page brings it", async () => {
    const l = await marked();
    l.back();
    await new Promise((r) => setTimeout(r, 20));
    expect(l.qc.isFetching()).toBe(0);
    expect(l.qc.getQueryState(queryKey)!.isInvalidated).toBe(false);
    l.leave();
  });

  it.each(["came", "is on its way"])("has it read again when a page %s since", async (how) => {
    const l = await marked();
    void l.list.fetchNextPage();
    await l.asked();
    if (how === "came") await l.answer();
    l.back();
    await l.asked(how === "came" ? 1 : 2);
    l.leave();
  });

  it("has it read again though a section that is not on screen has the article", async () => {
    const l = await marked();
    l.qc.setQueryData(keys.section({ view: "unread", feed: "5" }), { pages: [pageOf([card(99)], null)], pageParams: [""] });
    void l.list.fetchNextPage();
    await l.asked();
    await l.answer();
    l.back();
    await l.asked();
    l.leave();
  });

  it("leaves the list on screen as it is when it was marked in another one", async () => {
    const l = await marked();
    void l.list.fetchNextPage();
    await l.asked();
    await l.answer();
    l.back("unread|feed:77");
    await new Promise((r) => setTimeout(r, 20));
    expect(l.qc.isFetching()).toBe(0);
    l.leave();
  });
});

describe("what is changed while other reads of articles run", () => {
  /** A read of the server for `queryKey` that ends when `answer` is called. */
  function read<T>(queryKey: readonly unknown[], data: T) {
    const qc = makeQueryClient({ retry: false });
    let answer = () => {};
    const done = qc.fetchQuery({ queryKey, queryFn: () => new Promise<T>((r) => (answer = () => r(data))) });
    return { qc, end: () => (answer(), done) };
  }

  it("stays in an article that is being read", async () => {
    const { qc, end } = read(keys.item(one), detail(1));
    patchItems(qc, [one], { read: true });
    patchItems(qc, [one], { starred: true });
    await end();
    expect(qc.getQueryData(keys.item(one))).toMatchObject({ read: true, starred: true });
  });

  it("stays in Latest by feed", async () => {
    const latest = new Map([["1", [card(1), card(2)]]]);
    const { qc, end } = read([...keys.feedsLatest, 3], latest);
    patchItems(qc, [two], { starred: true });
    await end();
    expect(qc.getQueryData<typeof latest>([...keys.feedsLatest, 3])!.get("1")!.map((c) => c.starred)).toEqual([false, true]);
  });
});
