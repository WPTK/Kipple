import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { makeQueryClient } from "@/App";
import { invalidateLists, isUnreadList, keys, scopeKey, SECTION_SUFFIX, useInList, useItems } from "@/api/queries";
import type { Bootstrap, Feed, Scope } from "@/api/types";
import { authStore } from "@/api/client";
import { initialLive, liveStore } from "@/api/events";
import { resetDevicePrefs, updateDevicePrefs } from "@/lib/devicePrefs";
import { bootstrap, card, json, mockFetch, pageOf } from "@/test/mockApi";
import { useListOrder } from "@/layouts/listOrder";
import { clearDigestPlaces, useDigestSource } from "./digestSource";

// On a phone the list and the article page take over from one another in one commit, and both want the same list.

class NoES {
  addEventListener() {}
  close() {}
}

const UNREAD: Scope = { view: "unread" };
const ALL: Scope = { view: "all" };
const WORDS: Scope = { view: "all", q: "words" };

/** Folders with one feed each. */
function library(folders: number, unread: number): Bootstrap {
  const n = Array.from({ length: folders }, (_, i) => i);
  return {
    ...bootstrap,
    folders: n.map((i) => ({ id: String(10 + i), name: `Folder ${i}`, position: i, is_default: i === 0, unread })),
    feeds: n.map((i): Feed => ({ ...bootstrap.feeds![0]!, id: String(20 + i), folder_id: String(10 + i), title: `Feed ${i}`, unread, pace: null })),
    counts: { unread: folders * unread, starred: 0 },
  };
}

function start(lib: Bootstrap, items: (u: URL) => Response | Promise<Response>) {
  const seen = { asked: 0, dropped: 0 };
  mockFetch({
    "GET /api/bootstrap": () => json(lib),
    "GET /api/settings": () => json({ settings: [], values: {} }),
    "GET /api/items": (u, init) => {
      seen.asked++;
      init?.signal?.addEventListener("abort", () => seen.dropped++);
      return items(u);
    },
  });
  const qc = makeQueryClient({ retry: false });
  qc.setQueryData(keys.bootstrap, lib);
  const view = render(<></>);
  const show = async (what: ReactNode) => {
    view.rerender(<QueryClientProvider client={qc}>{what}</QueryClientProvider>);
    await act(async () => {});
  };
  return { qc, seen, show, text: () => view.container.textContent };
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
});

describe("a list still loading as the article page and the list take over from one another", () => {
  function PlainArticle() {
    useItems(UNREAD);
    return <p>article</p>;
  }
  function PlainList() {
    const q = useItems(UNREAD);
    return <p>{`list of ${q.data?.pages[0]?.items.length ?? 0}`}</p>;
  }
  function DigestArticle() {
    useDigestSource(UNREAD, true);
    return <p>article</p>;
  }
  function DigestList() {
    return <p>{`list of ${useDigestSource(UNREAD, true).cards.length}`}</p>;
  }

  it.each([
    ["a plain list", <PlainArticle />, <PlainList />, 1],
    ["a Digest's sections", <DigestArticle />, <DigestList />, 6],
  ])("is asked for once, and dropped when the reader leaves it: %s", async (_, article, list, reads) => {
    const answers: (() => void)[] = [];
    const { seen, show, text } = start(library(6, 2), (u) => {
      const n = Number(u.searchParams.get("folder") ?? 10) - 10;
      return new Promise<Response>((answer) => answers.push(() => answer(json(pageOf([card(1, { id: String(1000 * (n + 1)), feed_id: String(20 + n) })], null, "900000")))));
    });
    await show(article);
    expect(seen).toEqual({ asked: reads, dropped: 0 });
    await show(list); // Back
    await show(article); // the article again
    await show(list);
    expect(seen).toEqual({ asked: reads, dropped: 0 });
    await show(<p>Settings</p>);
    expect(seen).toEqual({ asked: reads, dropped: reads });
    await show(list);
    await act(async () => answers.forEach((answer) => answer()));
    await vi.waitFor(() => expect(text()).toBe(`list of ${reads}`));
    expect(seen).toEqual({ asked: 2 * reads, dropped: reads });
  });
});

describe("the next page of a list, asked for by the article page while the list is loading it", () => {
  it.each([
    ["a plain list", "inbox"],
    ["a Digest", "digest"],
  ] as const)("is asked for once: %s", async (_, layout) => {
    updateDevicePrefs({ layout });
    const cards = Array.from({ length: 20 }, (_, i) => card(1, { id: String(9000 - i), feed_id: "20" }));
    let answer: (() => void) | undefined;
    const { seen, show } = start(library(1, 45), (u) =>
      u.searchParams.has("cursor") ? new Promise<Response>((done) => (answer = () => done(json(pageOf([card(1, { id: "8000", feed_id: "20" })], null, "900000"))))) : json(pageOf(cards, "next", "900000")),
    );
    let order!: ReturnType<typeof useListOrder>;
    let more!: () => void;
    function Beside() {
      const d = useDigestSource(UNREAD, layout === "digest");
      const q = useItems(UNREAD, layout !== "digest");
      more = () => (layout === "digest" ? d.digest.expand(d.digest.sections[0]!.key) : void q.fetchNextPage());
      order = useListOrder(UNREAD, "9000", true);
      return <p>both</p>;
    }
    await show(<Beside />);
    await vi.waitFor(() => expect(order.ids).toContain("9000"));
    const before = seen.asked;
    await act(async () => more());
    const next = order.fetchMore();
    await act(async () => answer!());
    expect((await next).ids.length).toBeGreaterThan(0);
    expect(seen).toEqual({ asked: before + 1, dropped: 0 });
  });
});

describe("a list that has something new, opened again", () => {
  let shown: string[] = [];
  let more: (() => void) | undefined;
  function DigestPane({ scope }: { scope: Scope }) {
    const d = useDigestSource(scope, true);
    shown = d.loadedCards.map((c) => c.id);
    more = () => d.digest.expand(d.digest.sections[0]!.key); // "N more"
    return <p>digest</p>;
  }
  function PlainPane({ scope }: { scope: Scope }) {
    const q = useItems(scope);
    shown = q.data?.pages.flatMap((p) => p.items.map((c) => c.id)) ?? [];
    more = () => void q.fetchNextPage();
    return <p>list</p>;
  }
  /** As ReaderRoute has it: the reader is in the list, and the pane under it is one list's own. */
  function Reader({ scope, digest }: { scope: Scope; digest: boolean }) {
    useInList(digest ? `${scopeKey(scope)}${SECTION_SUFFIX}` : scopeKey(scope));
    const Pane = digest ? DigestPane : PlainPane;
    return (
      <div>
        <Pane key={scopeKey(scope)} scope={scope} />
      </div>
    );
  }
  function Search() {
    useInList(scopeKey(WORDS));
    useItems(WORDS);
    return <p>search</p>;
  }

  const lists = [
    ["a plain list", false],
    ["a Digest", true],
  ] as const;
  const ways = [
    ["another list", (digest: boolean) => <Reader scope={ALL} digest={digest} />],
    ["a search", () => <Search />],
    ["another screen", () => <p>Settings</p>],
  ] as const;
  it.each(
    lists.flatMap(([list, digest]) =>
      ways.flatMap(([way, next]) => [
        [list, way, "", digest, next, "here"] as const,
        [list, way, ", left while more of it was loading", digest, next, "loading"] as const,
        [list, way, ", where the reader was when it came", digest, next, "there"] as const,
      ]),
    ),
  )("shows it: %s, from %s%s", async (_list, _way, _how, digest, next, came) => {
    const cards = Array.from({ length: 20 }, (_, i) => card(1, { id: String(9000 - i), feed_id: "20" }));
    let first = cards;
    let hang = true;
    const { qc, show } = start(library(1, 45), (u) =>
      !u.searchParams.has("cursor") ? json(pageOf(first, "next", "900000")) : hang ? new Promise<Response>(() => {}) : json(pageOf([card(1, { id: "8000", feed_id: "20" })], null, "900000")),
    );
    await show(<Reader scope={UNREAD} digest={digest} />);
    await vi.waitFor(() => expect(shown).toContain("9000"));
    if (came === "loading") {
      await act(async () => more!());
      expect(qc.isFetching({ queryKey: keys.itemsAll })).toBe(1);
    }
    const comes = () => {
      first = [card(1, { id: "9999", feed_id: "20" }), ...cards.slice(1)];
      invalidateLists(qc, isUnreadList); // waits until the reader leaves the list they are in
    };
    if (came !== "there") comes();
    await show(next(digest));
    if (came === "there") comes();
    hang = false;
    await show(<Reader scope={UNREAD} digest={digest} />);
    await vi.waitFor(() => expect(shown).toContain("9999"));
  });
});
