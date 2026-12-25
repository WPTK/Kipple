import { useCallback, useMemo } from "react";
import { useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { idAfter } from "@/api/events";
import { keys, readItems, useItems } from "@/api/queries";
import { PAGE_SIZE, changedSince, lastChange, scopeKey } from "@/api/queryKeys";
import { listCards } from "@/lib/listSnapshot";
import type { Card, ItemsPage, Scope } from "@/api/types";
import type { DigestView } from "@/layouts/types";

/** Why mark above and below do nothing in a page layout (the Gazette). */
export const NO_RANGE_IN_PAGES = "Mark above and below are off in the Gazette: its pages are not in date order";

/** Whether `a` comes before `b` in a list, newest first (nothing comes before everything). */
export const sortsAbove = (a: Card, b: Card | undefined): boolean => !b || a.sort_at > b.sort_at || (a.sort_at === b.sort_at && idAfter(a.id, b.id));

/** What a read of a list's start found that the list does not hold, and where in the list that would land. */
export interface News {
  /** The articles that arrived since the list loaded and that it does not hold. */
  cards: readonly Card[];
  /** Whether `card`, one of those, would land above `at`, the article the reader is on. */
  above: (card: Card, at: Card | undefined) => boolean;
  /** The read ended above `at`: there may be more above the reader than these. */
  short: (at: Card | undefined) => boolean;
}

/** A list's start as the server has it now, read beside what is loaded: nothing changes until `apply`. */
export interface ListStart {
  /** Its articles, in the server's order (the Digest: those of every section read). */
  cards: Card[];
  /** The server has more than was read. */
  more: boolean;
  /** The service worker answered with its stored copy: old by design, so not what is there now. */
  cached: boolean;
  /** For a list that is not one run of dates (the Digest): its own account of what arrived. */
  news?: () => News;
  /**
   * Make it the list. Later pages are dropped, and asked for again as the reader reaches them. Resolves to the lists
   * whose waiting arrivals the new start covers: the list itself, or the sections of the Digest's new page.
   */
  apply: () => Promise<readonly Pick<Scope, "feed" | "folder">[]>;
}

/**
 * Where a list's articles come from. The list screen drives everything it does with them (restoring the place,
 * loading more, mark as read while scrolling, the arrow keys, mark all, mark above and below) through this alone, so a
 * layout that brings its own data only needs a source of its own.
 *
 * A source is a fresh object on every render, like the query it wraps: effects that list it in their dependencies run
 * whenever the list's state changes. `startOver` is the one member that keeps its identity (while the scope does).
 */
export interface ListSource {
  /** Every loaded article, in the server's order. */
  cards: Card[];
  /** The server has more articles than are loaded. */
  more: boolean;
  /** Load the next page. */
  loadMore: () => Promise<unknown>;
  /** The next page is being loaded. */
  loadingMore: boolean;
  /** The last attempt at the next page failed (the loaded articles stay). */
  loadMoreFailed: boolean;
  /** Nothing is loaded yet and nothing has failed. */
  pending: boolean;
  /** Any request for the list is out (its first page, a refetch, the next page). */
  fetching: boolean;
  /** Why the last request failed, null when it did not. */
  error: unknown;
  /** Some articles are loaded (an error then leaves them in place). */
  hasData: boolean;
  /** The server's `as_of` for the list (the newest article it knew of when the first page was sent). */
  asOf: string | undefined;
  /** A search that had no exact match and shows partial matches (docs/design.md 2.4). */
  fallback: boolean;
  /** Ask again for a list whose first load failed. */
  retry: () => void;
  /** Drop what is loaded and load the list from its first page (a list whose pages can no longer be asked for). */
  startOver: () => Promise<boolean>;
  /**
   * Read the list's start (`limit` articles of it where it is one list) from the server itself, leaving what is loaded
   * on screen. `quiet`: nobody asked for it, so a failure says nothing about the connection.
   */
  readStart: (limit?: number, signal?: AbortSignal, quiet?: boolean) => Promise<ListStart>;
  /**
   * The articles mark above and below may reach from `item`, in the date order the server marks a side by; or, where
   * the list's reading order is not date order, why they reach nothing (what the list announces instead). A list made of
   * lists of its own (the Digest) says which one `item` is in: `scope` is the list the server marks within, and `asOf`
   * the bound of that list.
   */
  rangeOf: (item: Card) => { cards: readonly Card[]; scope?: Scope; asOf?: string } | { why: string };
  /**
   * Where "mark all" goes when the list is made of lists of its own (the Digest): one request for the whole list (no
   * `scope`) bounded by the oldest `as_of` among them, and one for each loaded list whose own bound is newer, so the
   * articles it shows are marked too. `cards` are the articles each request covers. A list that is one list has none:
   * mark all goes to its scope with its `asOf`.
   */
  markAllParts?: () => { scope: Scope | undefined; asOf: string | undefined; cards: readonly Card[] }[];
  /** A list cut into sections of its own (the Digest): the sections the page draws. */
  digest?: DigestView;
}

/**
 * The list as the server sends it, a page at a time (useItems). `paged`: a page layout (the Gazette) draws it, whose
 * reading order is not date order (the lead can be older than stories printed on later pages), and the server marks a
 * side by date, so "above" would reach stories the reader has not seen: mark above and below reach nothing.
 * `enabled` false asks for nothing (the list is drawn from another source).
 */
export function useItemsSource(scope: Scope, paged: boolean, enabled = true): ListSource {
  const qc = useQueryClient();
  const q = useItems(scope, enabled);
  const cards = useMemo(() => listCards(q.data, scope.order === "rank"), [q.data, scope.order]);
  const startOver = useCallback(async () => {
    await qc.resetQueries({ queryKey: keys.items(scope) });
    return !qc.getQueryCache().findAll({ queryKey: keys.items(scope) }).some((x) => x.state.status === "error");
  }, [qc, scope]);
  const readStart = useCallback(
    async (limit = PAGE_SIZE, signal?: AbortSignal, quiet = false): Promise<ListStart> => {
      const asked = lastChange();
      const { page, cached } = await readItems(scope, "", limit, signal, { fresh: true, quiet });
      return {
        cards: page.items,
        more: !!page.next_cursor,
        cached,
        apply: async () => {
          const queryKey = keys.items(scope);
          // A request for the old rows still on its way (the next page) must not land on the new ones.
          await qc.cancelQueries({ queryKey, exact: true });
          // Nor may what was read from before a mark take it back.
          const items = changedSince(page.items, asked, scopeKey(scope));
          qc.setQueryData<InfiniteData<ItemsPage, string>>(queryKey, { pages: [{ ...page, items }], pageParams: [""] });
          return [scope];
        },
      };
    },
    [qc, scope],
  );
  const first = q.data?.pages[0];
  return {
    cards,
    more: !!q.hasNextPage,
    loadMore: () => q.fetchNextPage(),
    loadingMore: q.isFetchingNextPage,
    loadMoreFailed: q.isFetchNextPageError,
    pending: q.isPending,
    fetching: q.isFetching,
    error: q.error,
    hasData: !!q.data,
    asOf: first?.as_of,
    fallback: first?.fallback === true,
    retry: () => void q.refetch(),
    startOver,
    readStart,
    rangeOf: () => (paged ? { why: NO_RANGE_IN_PAGES } : { cards }),
  };
}
