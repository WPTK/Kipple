import {
  hashKey,
  InfiniteQueryObserver,
  matchMutation,
  useInfiniteQuery,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type Query,
  type QueryClient,
} from "@tanstack/react-query";
import { api, ApiError, failed, signingOutStore } from "./client";
import type {
  Bootstrap,
  Card,
  FeedLatest,
  FeedTextMode,
  Fulltext,
  FulltextResponse,
  ItemDetail,
  ItemsPage,
  MarkReadResponse,
  OpenResponse,
  Scope,
} from "./types";
import {
  countsForAnswer,
  isOffline,
  overlayPending,
  queueRead,
  queueStar,
  QueueWriteError,
  retryRead,
  supersede,
} from "@/lib/offline";
import { noteServerBuild } from "@/lib/buildInfo";
import { offlineStore } from "@/lib/offlineState";
import { useStore } from "@/lib/store";
import { chainOf, folderTree, type FolderTree } from "@/lib/folderTree";
import { useEffect, useLayoutEffect, useMemo } from "react";
import { dismissToast, settleToasts, toast } from "@/shell/toasts";
import { PAGE_SIZE, changedSince, enterList, itemsParams, keys, lastChange, patchItems, scopeKey, undoKept, unreadSaved, whileMarking } from "./queryKeys";

export { SECTION_SUFFIX, keys, scopeKey, parseScopeKey, patchItems, dropFromLists, invalidateLists, isMutedList, isNotMutedList, isUnreadList, enterList, staleLists, undoKept, onBecameUnread, onUnreadSaved, unreadSaved, whileMarking, notMarkedSince, bringBack, answersSoFar, WAS_LOADED, type ItemPatch } from "./queryKeys";

/** The toast for a failed change: one made offline that could not be stored says so, not "the server". */
export function changeError(e: unknown, action: string): string {
  return e instanceof QueueWriteError ? "Couldn't save that change on this device." : failed(action, e);
}

/**
 * The bootstrap as the app holds it. `fromCache`: the service worker answered with its stored copy (offline, or the
 * network too slow), so it may be older than what this device already changed; the device settings are not taken
 * from it (App.tsx).
 */
export type BootstrapAnswer = Bootstrap & { fromCache?: true };

/** One read of the bootstrap, as the bootstrap query makes it. `fresh`: from the server itself, never the worker's stored copy. */
export async function readBootstrap(qc: QueryClient, signal?: AbortSignal, opts: { fresh?: boolean; quiet?: boolean } = {}): Promise<BootstrapAnswer> {
  return (await readBootstrapBoth(qc, signal, opts)).answer;
}

/** As readBootstrap, with the server's own answer beside it (`server`: absent when the worker's stored copy answered), before the queue's changes are laid over its counts. */
export async function readBootstrapBoth(qc: QueryClient, signal?: AbortSignal, opts: { fresh?: boolean; quiet?: boolean } = {}): Promise<{ answer: BootstrapAnswer; server?: Bootstrap }> {
  const meta: { cached?: boolean } = {};
  const headers = opts.fresh ? { "X-Kipple-Fresh": "1" } : undefined;
  const b = await api<Bootstrap>("/api/bootstrap", { signal, meta, headers, quiet: opts.quiet });
  // Only an answer from the network says anything about the server: the worker's stored copy is old by design.
  if (!meta.cached) noteServerBuild(b.web_build);
  // While changes wait to be sent, the answer may not have them yet: the badges keep counting them (lib/offline.ts).
  const shown = await countsForAnswer(b, !meta.cached, { shown: qc.getQueryData<Bootstrap>(keys.bootstrap), busy: qc.isMutating() > 0 });
  return meta.cached ? { answer: { ...shown, fromCache: true } } : { answer: shown, server: b };
}

/**
 * The bootstrap. It is never asked for while a sign-out you chose is under way, whoever holds it: the sign-out clears
 * the cache, and a holder that renders again before the sign-in screen would otherwise ask the server, which has
 * ended the session, and get a 401.
 */
export function useBootstrap(enabled = true) {
  const qc = useQueryClient();
  const signingOut = useStore(signingOutStore);
  return useQuery({
    queryKey: keys.bootstrap,
    queryFn: ({ signal }) => readBootstrap(qc, signal),
    enabled: enabled && !signingOut,
    retry: retryRead,
    staleTime: 60_000,
  });
}

/** The folder tree of the cached bootstrap (lib/folderTree). Its folders carry the unread counts of that bootstrap. */
export function useFolderTree(): FolderTree {
  const folders = useBootstrap().data?.folders;
  return useMemo(() => folderTree(folders ?? []), [folders]);
}

/** How long a list no screen shows stays in the query cache. A Digest page a reader left is kept for the same time (digestSource.ts). */
export const LIST_KEEP_MS = 30 * 60_000;

/**
 * One page of a list (`cursor` "" for its first), and whether the service worker answered with its stored copy: such a
 * page has the changes still waiting on this device shown over it. `fresh`: only the server's answer will do, however
 * long it takes (the caller sets the time limit), and the worker does not stand in for it. `quiet`: a read nobody asked
 * for, whose failure says nothing about the connection.
 */
export async function readItems(
  scope: Scope,
  cursor: string,
  limit: number,
  signal?: AbortSignal,
  opts: { fresh?: boolean; quiet?: boolean } = {},
): Promise<{ page: ItemsPage; cached: boolean }> {
  const meta: { cached?: boolean } = {};
  const headers = opts.fresh ? { "X-Kipple-Fresh": "1" } : undefined;
  const page = await api<ItemsPage>("/api/items", { params: itemsParams(scope, cursor || undefined, limit), signal, meta, headers, quiet: opts.quiet });
  return meta.cached ? { page: { ...page, items: await overlayPending(page.items) }, cached: true } : { page, cached: false };
}

/**
 * The options of a cursor-paged item list (design 7.1: keyset cursor, limit at most 100): the list `scope` names, kept
 * under `queryKey` and read `limit` articles at a time. The one place a list's request and caching are decided, for
 * the list itself (useItems) and for a Digest section (keys.section), which is a list of its own.
 */
export function itemsQuery(scope: Scope, queryKey: readonly unknown[], limit = PAGE_SIZE) {
  return {
    queryKey,
    queryFn: async ({ pageParam, signal }: { pageParam: string; signal: AbortSignal }) => (await readItems(scope, pageParam, limit, signal)).page,
    initialPageParam: "",
    getNextPageParam: (last: ItemsPage) => last.next_cursor ?? undefined,
    // A search the server refuses (422 too broad) or a cursor it no longer takes (400) will not get better by asking again.
    retry: retryRead,
    // A list is a snapshot: rows read in place stay visible (dimmed) until the
    // user refreshes or leaves. SSE does not refetch it behind the user's back (except when the server says it cannot
    // replay what was missed); a refresh the user asked for only makes the lists nothing shows stale, and the open list
    // loads or counts what arrived (screens/useNewArrivals.ts).
    staleTime: Infinity,
    gcTime: LIST_KEEP_MS,
  };
}

/** The list of a scope, a page at a time. */
export function useItems(scope: Scope, enabled = true) {
  const options = itemsQuery(scope, keys.items(scope));
  useHold(enabled ? [options] : [], enabled ? scopeKey(scope) : "");
  return useInfiniteQuery({ ...options, enabled });
}

/**
 * Hold these lists (`key` says which they are) from before the screen this one replaces lets go of them. On a phone the
 * list and the article page take over from one another in one commit, and the one that goes lets go before the one that
 * comes asks: a read still running would be dropped and asked for again. This asks for nothing itself. Asking has to come
 * after, since leaving a list marks what is to be read again (enterList), and a list asked for before that is not.
 */
export function useHold(lists: readonly ReturnType<typeof itemsQuery>[], key: string): void {
  const qc = useQueryClient();
  useLayoutEffect(() => {
    const offs = lists.map((options) => new InfiniteQueryObserver(qc, { ...options, enabled: false }).subscribe(() => {}));
    return () => offs.forEach((off) => off());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qc, key]);
}

/** The reader is in the list with this scope key, or in none: a list stays as it is until they leave it (enterList). */
export function useInList(key: string | null): void {
  const qc = useQueryClient();
  useEffect(() => (key === null ? undefined : enterList(qc, key)), [qc, key]);
}

/** How many of each feed's newest articles Latest by feed shows. */
export const LATEST_PER_FEED = 3;

/**
 * Each feed's newest articles, read or not, in one request. Stale at once: Latest by feed asks again whenever it opens
 * (and the stream asks again after a mute, an un-mute, a restored article, a changed feed or a gap), and keeps what it
 * has on screen while it does.
 */
export function useFeedsLatest(n = LATEST_PER_FEED) {
  return useQuery({
    queryKey: [...keys.feedsLatest, n],
    queryFn: ({ signal }) => api<{ feeds: FeedLatest[] }>("/api/feeds/latest", { params: { n }, signal }).then((r) => new Map(r.feeds.map((f) => [f.feed_id, f.items]))),
    retry: retryRead,
  });
}

/**
 * How long one article read may take before it is dropped and asked again. The server answers in milliseconds; a longer
 * wait is the request sitting in the browser's own queue (six connections per host on plain http), where a fresh
 * request can get a free one.
 */
export const ITEM_DEADLINE_MS = 8_000;

export function useItem(id: string | undefined) {
  return useQuery({
    queryKey: keys.item(id ?? ""),
    queryFn: async ({ signal }) => {
      const meta: { cached?: boolean } = {};
      // The query's own signal still cancels the read (a route change); the deadline is a second reason to cancel.
      const own = new AbortController();
      const onAbort = () => own.abort();
      signal.addEventListener("abort", onAbort, { once: true });
      let late = false;
      const timer = setTimeout(() => {
        late = true;
        own.abort();
      }, ITEM_DEADLINE_MS);
      try {
        const d = await api<ItemDetail>(`/api/items/${id}`, { signal: own.signal, meta });
        return meta.cached ? (await overlayPending([d]))[0]! : d;
      } catch (e) {
        if (late && !signal.aborted) throw new ApiError(0, "timeout");
        throw e;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      }
    },
    enabled: !!id,
    // One fresh request after a failure or a missed deadline, then the article's error screen.
    retry: (attempt, e) => attempt < 1 && retryRead(attempt, e),
    // Asked even when the browser says it is offline (networkMode "always", the client default in App.tsx): the
    // service worker may hold this article, and when it does not the article shows its error screen (#95).
    staleTime: 5 * 60_000,
  });
}

export function flattenItems(data: InfiniteData<ItemsPage> | undefined): Card[] {
  return data?.pages.flatMap((p) => p.items) ?? [];
}

/** When the last optimistic count change was made (ms); `counts` events older than it are stale. */
let lastBumpAt = 0;
/** How many optimistic count changes were made; a `counts` event held across one of them predates it. */
let bumps = 0;
export const countsBumps = (): number => bumps;
/** Record an optimistic count change: a `counts` event held across it predates it, and the guard window restarts. */
function markBump(): void {
  lastBumpAt = Date.now();
  bumps++;
}
const COUNTS_GUARD_MS = 1500;
/** Ms left in the window after a local count change, 0 when none. */
export function countsGuardLeft(now = Date.now()): number {
  return Math.max(0, lastBumpAt + COUNTS_GUARD_MS - now);
}
export function resetCountsGuard(): void {
  lastBumpAt = 0;
}

/**
 * Adjust unread counts locally (total, feed, its folder and the folders above it) so badges move before the counts
 * event lands.
 */
export function bumpUnread(qc: QueryClient, feedId: string, delta: number): void {
  markBump();
  qc.setQueryData<Bootstrap>(keys.bootstrap, (old) => {
    if (!old) return old;
    const feed = old.feeds.find((f) => f.id === feedId);
    const above = new Set(feed ? chainOf(folderTree(old.folders), feed.folder_id) : []);
    return {
      ...old,
      counts: { ...old.counts, unread: Math.max(0, old.counts.unread + delta) },
      feeds: old.feeds.map((f) => (f.id === feedId ? { ...f, unread: Math.max(0, f.unread + delta) } : f)),
      folders: old.folders.map((fo) => (above.has(fo.id) ? { ...fo, unread: Math.max(0, fo.unread + delta) } : fo)),
    };
  });
}

/** The cached card or detail for an id, wherever it is cached. */
export function findCached(qc: QueryClient, id: string): Pick<Card, "feed_id" | "read" | "title"> | undefined {
  const d = qc.getQueryData<ItemDetail>(keys.item(id));
  if (d) return d;
  for (const [, data] of qc.getQueriesData<InfiniteData<ItemsPage>>({ queryKey: keys.itemsAll })) {
    for (const p of data?.pages ?? []) {
      const c = p.items.find((i) => i.id === id);
      if (c) return c;
    }
  }
  return undefined;
}

/** How marking `ids` read or unread moves each feed's unread count, from what the cached articles show now. */
function unreadShift(qc: QueryClient, ids: string[], read: boolean): Map<string, number> {
  const out = new Map<string, number>();
  for (const id of new Set(ids)) {
    const c = findCached(qc, id);
    if (c && c.read !== read) out.set(c.feed_id, (out.get(c.feed_id) ?? 0) + (read ? -1 : 1));
  }
  return out;
}

/**
 * Opening marks the item read. The badge moves optimistically in onMutate, before the request, so a
 * server `counts` event that arrives ahead of the response (absolute numbers) simply overwrites it
 * and nothing is applied twice; onSuccess never bumps. A failure puts everything back.
 */
export function useOpenItem() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, via }: { id: string; via: "tap" | "nav" }) => {
      await supersede({ read: [id] });
      try {
        return await api<OpenResponse>(`/api/items/${id}/open`, { method: "POST", body: { via } });
      } catch (e) {
        // Offline with the article on the device: it reads, and the read is sent when the network is back.
        const held = qc.getQueryData<ItemDetail>(keys.item(id));
        if (!isOffline(e) || !held) throw e;
        await queueRead([id], true);
        return { session_key: "", item: { ...held, read: true } } satisfies OpenResponse;
      }
    },
    onMutate: ({ id }) => {
      const text = qc.getQueryData<ItemDetail>(keys.item(id))?.fulltext;
      const cached = findCached(qc, id);
      if (!cached || cached.read) return { bumped: null as string | null, text, asked: lastChange() };
      patchItems(qc, [id], { read: true });
      bumpUnread(qc, cached.feed_id, -1);
      return { bumped: cached.feed_id as string | null, text, asked: lastChange() };
    },
    onError: (e, { id }, ctx) => {
      // The article itself is still on screen (it is held on the device); only the read could not be kept.
      if (e instanceof QueueWriteError) toast(changeError(e, "mark this article read"), "error", undefined, "read");
      if (!ctx?.bumped) return;
      patchItems(qc, [id], { read: false });
      bumpUnread(qc, ctx.bumped, 1);
    },
    onSuccess: (res, { id }, ctx) => {
      // Starred, or marked unread again, while the read was being recorded: that is newer than the answer.
      const item = changedSince([{ ...res.item, read: true }], ctx.asked)[0]!;
      qc.setQueryData(keys.item(id), (old: ItemDetail | undefined) => {
        // The text changed while the read was being recorded (a switch, or the web page arriving): what is held is newer.
        if (old && ctx.text && old.fulltext !== ctx.text) return { ...old, read: item.read };
        return { ...(old ?? item), ...item };
      });
      patchItems(qc, [id], { read: item.read });
    },
  });
}

export function useToggleStar() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, starred }: { id: string; starred: boolean }) => {
      await supersede({ star: id });
      try {
        return await api<{ starred: boolean; restored: boolean }>(`/api/items/${id}/star`, { method: "PUT", body: { starred } });
      } catch (e) {
        if (!isOffline(e)) throw e;
        await queueStar(id, starred);
        return { starred, restored: false };
      }
    },
    onMutate: ({ id, starred }) => {
      const prev = qc.getQueryData<ItemDetail>(keys.item(id))?.starred;
      patchItems(qc, [id], { starred });
      return { prev };
    },
    onError: (e, { id, starred }, ctx) => {
      if (ctx?.prev !== undefined) patchItems(qc, [id], { starred: ctx.prev });
      toast(changeError(e, starred ? "star this article" : "unstar this article"), "error", undefined, "star");
    },
    onSuccess: () => settleToasts("star"),
  });
}

/** Whether an article's `content_html` is its web page. A server older than 1.8.1 does not say; it sent the page when it had one. */
export const showsWebPage = (t: Fulltext): boolean => (t.showing ? t.showing === "web" : t.effective === 1 && t.available);

/** The key of every request about an article's text, so that each article knows its own. */
const TEXT_REQUEST = ["fulltext"] as const;

/** One request about an article's text. */
interface TextRequest {
  id: string;
  /** The article's own choice to store: absent stores nothing, null clears it. */
  mode?: 0 | 1 | null;
  /** The feed's choice to store with it. */
  feed_mode?: FeedTextMode;
  /** Fetch the page again, after a failure. */
  refresh?: boolean;
  /** The article's feed, on a switch made by hand: a change of the feed's choice is then said, with the ways back. */
  feedId?: string;
  /** A fetch nobody asked for: its failure says nothing. */
  quiet?: boolean;
}

const postText = ({ id, mode, feed_mode, refresh }: TextRequest) =>
  api<FulltextResponse>(`/api/items/${id}/fulltext`, { method: "POST", body: { mode, feed_mode }, params: refresh ? { refresh: 1 } : undefined });

/**
 * Puts an answer on screen. One that carries the article's text (the web page, or whatever a stored choice shows) is
 * shown from the answer itself: asked for again, a slow link could be answered with the copy the service worker kept
 * from before. Any other is read again, and the promise waits for that.
 */
async function showText(qc: QueryClient, id: string, res: FulltextResponse): Promise<void> {
  const key = keys.item(id);
  // A read that started before this answer must not land on top of it.
  await qc.cancelQueries({ queryKey: key });
  const { content_html, word_count, reading_minutes, fulltext } = res;
  if (content_html == null || !fulltext || !qc.getQueryData(key)) {
    // One left meanwhile is dropped, so coming back never shows the text it was switched from.
    qc.removeQueries({ queryKey: key, type: "inactive" });
    return qc.invalidateQueries({ queryKey: key });
  }
  qc.setQueryData<ItemDetail>(key, (old) => (old ? { ...old, content_html, word_count, reading_minutes, fulltext } : old));
  // The copy kept for a slow or missing network follows: this read is only for the service worker to store.
  void api(`/api/items/${id}`).catch(() => {});
}

/**
 * Every article held for a feed was read under the feed's earlier full text choice: those off screen are dropped, so
 * opening one reads it again, and those on screen are asked for again. `keep` is an article already brought up to date.
 */
export function forgetFeedText(qc: QueryClient, feedId: string, keep?: string): void {
  const held = { queryKey: ["item"], predicate: (q: Query) => q.queryKey[1] !== keep && (q.state.data as ItemDetail | undefined)?.feed_id === feedId };
  qc.removeQueries({ ...held, type: "inactive" });
  void qc.invalidateQueries({ ...held, type: "active" });
  void qc.invalidateQueries({ queryKey: keys.bootstrap });
}

/**
 * After a request that may have changed the feed's choice failed, reads the article to learn the feed's choice the
 * server holds, puts the article's text from that answer on screen and hands the choice to `act`. Only an answer from
 * the server counts: the service worker's stored copy is from before the request, and a failed read changes nothing.
 * Without one, the article is read again when the connection comes back or the article is read again by the page,
 * while it stays open; leaving it, or a newer request about it, drops the question.
 */
function whenServerHolds(qc: QueryClient, id: string, act: (feedMode: FeedTextMode | undefined) => void): void {
  const key = keys.item(id);
  const cache = qc.getQueryCache();
  const offs: (() => void)[] = [];
  let done = false;
  let reading = false;
  // A reason to read that came while a read was on its way: read once more after it.
  let again = false;
  const stop = () => {
    done = true;
    offs.forEach((off) => off());
  };
  const read = async () => {
    if (done) return;
    if (reading) {
      again = true;
      return;
    }
    reading = true;
    const meta: { cached?: boolean } = {};
    // Past the service worker's copy, which is from before the request; such a read is timed by the page.
    const d = await api<ItemDetail>(`/api/items/${id}`, {
      meta,
      quiet: true,
      headers: { "X-Kipple-Fresh": "1" },
      signal: AbortSignal.timeout(ITEM_DEADLINE_MS),
    }).catch(() => undefined);
    reading = false;
    if (done) return;
    if (!d || meta.cached) {
      if (again) {
        again = false;
        return read();
      }
      if (!cache.find({ queryKey: key, exact: true })?.isActive()) stop();
      return;
    }
    stop();
    const { content_html, word_count, reading_minutes, fulltext } = d;
    qc.setQueryData<ItemDetail>(key, (old) => (old ? { ...old, content_html, word_count, reading_minutes, fulltext } : old));
    act(fulltext.feed_mode);
  };
  let online = offlineStore.get().online;
  offs.push(
    offlineStore.subscribe(() => {
      const was = online;
      online = offlineStore.get().online;
      if (online && !was) void read();
    }),
    cache.subscribe((e) => {
      if (e.query.queryHash !== hashKey(key)) return;
      if (e.type === "observerRemoved" && !e.query.isActive()) stop();
      else if (e.type === "updated" && e.action.type === "success") void read();
    }),
    qc.getMutationCache().subscribe((e) => {
      if (
        e.type === "updated" &&
        e.action.type === "pending" &&
        matchMutation({ mutationKey: TEXT_REQUEST }, e.mutation) &&
        (e.mutation.state.variables as TextRequest | undefined)?.id === id
      )
        stop();
    }),
  );
  void read();
}

/**
 * Says something about an article only while it is open, and takes it away when the article is left: over another one it
 * would be read as about that one. `say` puts the message up and returns its id. False when the article is not open.
 */
function sayOfArticle(qc: QueryClient, id: string, say: () => number): boolean {
  const cache = qc.getQueryCache();
  const article = cache.find({ queryKey: keys.item(id), exact: true });
  if (!article?.isActive()) return false;
  const said = say();
  const off = cache.subscribe((e) => {
    if (e.query !== article || e.type !== "observerRemoved" || article.isActive()) return;
    off();
    dismissToast(said);
  });
  return true;
}

/**
 * Says that the feed keeps the choice the reader wanted changed. It names the feed, so it is right over any article.
 * Returns the message's id: it is taken away when the server turns out to have stored the change.
 */
function sayFeedKept(qc: QueryClient, feedId: string, e: unknown): number {
  const name = qc.getQueryData<Bootstrap>(keys.bootstrap)?.feeds.find((f) => f.id === feedId)?.title ?? "the feed";
  return toast(failed(`change how ${name} opens`, e), "error");
}

/** Says that a switch also changed the feed, with both ways back: undo it all, or keep it for this article only. */
function sayFeedSwitched(qc: QueryClient, id: string, feedId: string, now: FeedTextMode, before: NonNullable<FulltextResponse["replaced"]>): void {
  const back = (r: TextRequest) => () => {
    // Through the mutation cache, so the article counts it among its requests while it runs.
    void qc
      .getMutationCache()
      .build(qc, {
        mutationKey: TEXT_REQUEST,
        mutationFn: postText,
        onSuccess: (res: FulltextResponse) => {
          forgetFeedText(qc, feedId, id);
          return showText(qc, id, res);
        },
        onError: (e: Error) => {
          const kept = sayFeedKept(qc, feedId, e);
          // The server may have stored it before its answer was lost: both ways back are offered again only while
          // the switch still stands.
          whenServerHolds(qc, id, (held) => {
            if (held === now) sayFeedSwitched(qc, id, feedId, now, before);
            else if (held === before.feed_mode) {
              forgetFeedText(qc, feedId, id);
              dismissToast(kept);
              toast("Changed back.", "info");
            }
          });
        },
      })
      .execute(r)
      .catch(() => {}); // said above
  };
  sayOfArticle(qc, id, () =>
    toast(
      now === "web" ? "This feed now opens on the web page." : "This feed now opens on its feed text.",
      "info",
      { label: "Undo", run: back({ id, mode: before.mode, feed_mode: before.feed_mode }) },
      undefined,
      { label: "Just this article", run: back({ id, feed_mode: before.feed_mode }) },
    ),
  );
}

export function useFulltext() {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: TEXT_REQUEST,
    mutationFn: postText,
    // The choices as they were, for the ways back when the answer is lost.
    onMutate: ({ id }) => ({ was: qc.getQueryData<ItemDetail>(keys.item(id))?.fulltext }),
    onSuccess: (res, { id, mode, feedId, quiet }, ctx) => {
      // What the feed's choice was before: as the server replaced it, or, when this request replaced nothing (an earlier
      // one whose answer was lost was stored), as the page held it.
      const was = ctx?.was;
      const before =
        res.replaced ?? (was?.feed_mode && res.feed_mode && res.feed_mode !== was.feed_mode ? { mode: was.mode, feed_mode: was.feed_mode } : undefined);
      if (feedId && res.feed_mode && before) {
        forgetFeedText(qc, feedId, id);
        sayFeedSwitched(qc, id, feedId, res.feed_mode, before);
      }
      // A stored choice whose page was not fetched, with no failure stored (the site, or Kipple with large feeds, was busy):
      // no banner says so, so it is said here. One with a failure stored is said by the banner under the header.
      if (res.status === "error" && !quiet && res.fulltext && !res.fulltext.error) {
        sayOfArticle(qc, id, () => toast(failed(mode === 0 ? "switch to the feed text" : "load the full article", null, "Kipple is busy with other feeds and pages. Try again in a few seconds."), "error"));
      }
      // Pending until the text it asked for is on screen.
      return showText(qc, id, res);
    },
    // Ends the request at once: what the server holds is found out apart from it, so the article is free meanwhile.
    onError: (e, { id, mode, feed_mode, feedId, quiet }, ctx) => {
      const before = ctx?.was;
      const was = before?.feed_mode;
      const said = !quiet && sayOfArticle(qc, id, () => toast(failed(mode === 0 ? "switch to the feed text" : "load the full article", e), "error"));
      const kept = !said && feedId && feed_mode && was && feed_mode !== was ? sayFeedKept(qc, feedId, e) : undefined;
      if (!feedId || !feed_mode || !before || !was) return;
      // The server may have stored the switch before its answer was lost. When the feed's choice did change, what is
      // held for the feed is read again; when it changed to what this request asked, that is said with the ways back.
      whenServerHolds(qc, id, (now) => {
        if (!now || now === was) return;
        forgetFeedText(qc, feedId, id);
        if (now !== feed_mode) return;
        if (kept !== undefined) dismissToast(kept);
        sayFeedSwitched(qc, id, feedId, now, { mode: before.mode, feed_mode: was });
      });
    },
  });
}

/** The request about this article's text that is on its way, if one is, whoever made it. */
export function useTextRequest(id: string): TextRequest | undefined {
  const pending = useMutationState({ filters: { mutationKey: TEXT_REQUEST, status: "pending" }, select: (m) => m.state.variables as TextRequest });
  return pending.find((r) => r.id === id);
}

/**
 * Mark ids read or unread with an optimistic patch; reverts and toasts on failure. `onError` replaces the toast
 * for a caller that decides itself what to say (mark-read-on-scroll tells a streak of failures once). `undo` (with
 * read false) is the undo of a mark read: the server leaves articles muted since as they are.
 */
export async function applyRead(
  qc: QueryClient,
  ids: string[],
  read: boolean,
  reason: "swipe" | "key" | "scroll" | "bulk",
  opts: { onError?: (e: unknown) => void; undo?: boolean } = {},
): Promise<MarkReadResponse | undefined> {
  const shift = unreadShift(qc, ids, read);
  const undo = opts.undo === true;
  patchItems(qc, ids, { read });
  let left = ids; // what a mark that failed is still the newest of
  try {
    try {
      const send = async () => {
        await supersede({ read: ids });
        return api<MarkReadResponse>("/api/items/mark-read", { method: "POST", body: { ids, read, reason, ...(undo ? { undo } : {}) } });
      };
      // A list read again before the server had the mark came without it: it is made there once more.
      const res = await whileMarking(
        ids,
        read,
        send,
        (newest) => read && patchItems(qc, newest, { read }),
        (newest) => (left = newest),
      );
      undoKept(qc, res?.kept);
      if (!read) unreadSaved(qc, ids.filter((id) => !res?.kept?.includes(id)));
      settleToasts("read");
      return res;
    } catch (e) {
      // No network: keep the change on screen and send it when the connection returns (lib/offline.ts). A
      // change that could not be stored for later is a failure like any other.
      if (!isOffline(e)) throw e;
      const res = left.length ? await queueRead(left, read, undo) : { changed: [], restored: [] };
      // Online the server's `counts` event moves the badges; offline none comes, so they move here.
      for (const [feed, d] of shift) bumpUnread(qc, feed, d);
      return res;
    }
  } catch (e) {
    patchItems(qc, left, { read: !read });
    if (opts.onError) opts.onError(e);
    else toast(changeError(e, undo ? "undo that" : read ? "mark as read" : "mark as unread"), "error", undefined, "read");
    return undefined;
  }
}

/**
 * Set starred with an optimistic patch; reverts and toasts on failure. `undo` (with starred true) is the undo of an
 * unstar: the server leaves an article muted since as it is. Resolves `false` when the change failed, `"kept"` when
 * an undo left the article as it was (muted or trimmed since).
 */
export async function applyStar(qc: QueryClient, id: string, starred: boolean, undo = false): Promise<boolean | "kept"> {
  patchItems(qc, [id], { starred: starred });
  await supersede({ star: id });
  try {
    try {
      const res = await api<{ kept?: boolean }>(`/api/items/${id}/star`, { method: "PUT", body: { starred, ...(undo ? { undo } : {}) } });
      if (res?.kept) {
        undoKept(qc, [id]);
        return "kept";
      }
    } catch (e) {
      if (!isOffline(e)) throw e;
      await queueStar(id, starred, undefined, undo);
    }
    settleToasts("star");
    return true;
  } catch (e) {
    patchItems(qc, [id], { starred: !starred });
    toast(changeError(e, starred ? "star this article" : "unstar this article"), "error", undefined, "star");
    return false;
  }
}
