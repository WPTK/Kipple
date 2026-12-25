import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InfiniteQueryObserver, type InfiniteData } from "@tanstack/react-query";
import { makeQueryClient } from "@/App";
import { card, json, mockFetch, pageOf } from "@/test/mockApi";
import { dropFromLists, isUnreadList, itemsQuery, keys, patchItems } from "./queries";
import type { Card, ItemsPage, Scope } from "./types";

const UNREAD: Scope = { view: "unread" };

/** A list of the articles 1 and 2 with a second page of article 3. Each request waits until `answer` is called. */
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
  const asked = () => vi.waitFor(() => expect(waiting).toHaveLength(1));
  const answer = async (fails = false) => {
    failing = fails;
    waiting.shift()!();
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

  it("does not take off the mark that the list is to be read again", async () => {
    const l = open(queryKey);
    await l.asked();
    await l.answer();
    void l.qc.invalidateQueries({ queryKey, refetchType: "none" });
    patchItems(l.qc, [one], { read: true });
    expect(l.qc.getQueryState(queryKey)!.isInvalidated).toBe(true);
  });
});
