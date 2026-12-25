import type { InfiniteData, Query, QueryCache, QueryClient } from "@tanstack/react-query";
import type { Bootstrap, Card, Headline, ItemDetail, ItemsPage, Scope } from "./types";
import { READING_LENGTH_QUERY, isReadingLength } from "@/lib/readingLength";

/**
 * Query keys, scope keys and list parameters. A leaf module (it imports only types) so that lib/offline.ts can use
 * them without importing api/queries.ts, which imports lib/offline.ts. queries.ts re-exports everything here.
 */

export const PAGE_SIZE = 50;
/** What follows a scope key in the key of a Digest section (parseScopeKey reads past it, so it names the same scope). */
export const SECTION_SUFFIX = "|digest:1";

export const keys = {
  bootstrap: ["bootstrap"] as const,
  /** GET /api/auth/me, live (not "auth": the sign-out sweep must drop it). */
  me: ["me"] as const,
  items: (scope: Scope) => ["items", scopeKey(scope)] as const,
  /**
   * One section of a Digest page: the list of a folder or a feed, kept apart from the list of the same scope (its pages
   * are cut differently). Under "items", so every patch, drop and invalidation of a list reaches it too.
   */
  section: (scope: Scope) => ["items", `${scopeKey(scope)}${SECTION_SUFFIX}`] as const,
  itemsAll: ["items"] as const,
  /** Each feed's newest articles, for Latest by feed. Not under "items": it is a list of feeds, not of articles. */
  feedsLatest: ["feeds-latest"] as const,
  item: (id: string) => ["item", id] as const,
  stats: (range: string) => ["stats", range] as const,
};

/** Stable string for a scope; also used in the article route's `from` param. */
export function scopeKey(s: Scope): string {
  const parts: string[] = [s.view];
  if (s.feed) parts.push(`feed:${s.feed}`);
  if (s.folder) parts.push(`folder:${s.folder}`);
  if (s.q) parts.push(`q:${encodeURIComponent(s.q)}`);
  if (s.order === "oldest" || s.order === "rank") parts.push(`order:${s.order}`);
  if (s.typing) parts.push("typing:1");
  if (s.length) parts.push(`len:${s.length}`);
  if (s.after) parts.push(`after:${s.after}`);
  return parts.join("|");
}

export function parseScopeKey(key: string | null | undefined): Scope {
  const scope: Scope = { view: "unread" };
  if (!key) return scope;
  for (const [i, part] of key.split("|").entries()) {
    if (i === 0) {
      if (part === "unread" || part === "all" || part === "starred" || part === "muted") scope.view = part;
      continue;
    }
    const idx = part.indexOf(":");
    const k = part.slice(0, idx);
    const v = part.slice(idx + 1);
    if (k === "feed") scope.feed = v;
    else if (k === "folder") scope.folder = v;
    else if (k === "q") {
      try {
        scope.q = decodeURIComponent(v);
      } catch {
        // A hand-edited or truncated `?from=` (a stray `%`): the default scope, not a crash during render.
        return { view: "unread" };
      }
    } else if (k === "order" && (v === "oldest" || v === "rank")) scope.order = v;
    else if (k === "typing" && v === "1") scope.typing = true;
    else if (k === "len" && isReadingLength(v)) scope.length = v;
    else if (k === "after" && /^(0|[1-9]\d*)$/.test(v)) scope.after = v;
  }
  return scope;
}

function lengthParams(len: NonNullable<Scope["length"]>) {
  const { unknown, ...range } = READING_LENGTH_QUERY[len];
  return { ...range, ...(unknown ? { unknown_length: 1 } : {}) };
}

export function itemsParams(scope: Scope, cursor?: string, limit = PAGE_SIZE) {
  return {
    view: scope.view,
    feed: scope.feed,
    folder: scope.folder,
    q: scope.q,
    // Newest first is the server default, so it is not sent. The UI is embedded in the server binary,
    // so `order=oldest` is always understood (docs/design.md 7.1: cursor `a<sort_at>.<id>`).
    order: scope.order,
    // Only while the user is typing (docs/design.md 7.1): a submitted or saved search never sends it.
    typing: scope.typing && scope.q ? 1 : undefined,
    ...(scope.length ? lengthParams(scope.length) : {}),
    after: scope.after,
    cursor,
    limit,
  };
}

type ListMatch = (scopeKey: string) => boolean;
export type ItemPatch = Partial<Pick<Card, "read" | "starred" | "muted_by" | "muted_by_name">>;

/** One change of the articles `ids` in the cached lists. */
interface ListChange {
  ids: ReadonlySet<string>;
  change: (items: Card[], ids: ReadonlySet<string>) => Card[];
}

/**
 * The changes made to a list while a request for it runs, oldest first. Its end writes what is older than they are: the
 * pages there were when the next one was asked for (the library keeps a copy of them), or articles as the server had
 * them before the change reached it. So they are made once more then, unless another request has taken the place of that
 * one: it was asked after them, and what it brings is newer.
 */
const duringRead = new WeakMap<Query, { request: Query["promise"]; changes: ListChange[] }>();
const watched = new WeakSet<QueryCache>();

function watchReads(qc: QueryClient): void {
  const cache = qc.getQueryCache();
  if (watched.has(cache)) return;
  watched.add(cache);
  cache.subscribe((e) => {
    if (e.type !== "updated" || e.query.state.fetchStatus !== "idle") return;
    const made = duringRead.get(e.query);
    if (!made) return;
    duringRead.delete(e.query);
    // A request that failed or was dropped wrote nothing: the changes are still there.
    if (e.action.type === "success" && made.request === e.query.promise) for (const c of made.changes) writeList(qc, e.query, c);
  });
}

/**
 * Make a change in one cached list, if it holds one of the articles. A write by itself says that a list is as the server
 * has it, and so takes off the mark "read again when next opened". It is put back: a changed article does not bring in
 * the ones the mark is there for.
 */
function writeList(qc: QueryClient, q: Query, { ids, change }: ListChange): void {
  const old = q.state.data as InfiniteData<ItemsPage> | undefined;
  if (!old?.pages.some((p) => p.items.some((i) => ids.has(i.id)))) return;
  const again = q.state.isInvalidated;
  qc.setQueryData<InfiniteData<ItemsPage>>(q.queryKey, { ...old, pages: old.pages.map((p) => (p.items.some((i) => ids.has(i.id)) ? { ...p, items: change(p.items, ids) } : p)) });
  if (again) q.invalidate();
}

/** Change the articles `ids` in the cached lists whose scope key passes `match`. */
function writeLists(qc: QueryClient, ids: string[], change: ListChange["change"], match: ListMatch = () => true): void {
  watchReads(qc);
  const c: ListChange = { ids: new Set(ids), change };
  for (const q of qc.getQueryCache().findAll({ queryKey: keys.itemsAll, predicate: (x) => match(String(x.queryKey[1])) })) {
    if (q.state.fetchStatus !== "idle") {
      const made = duringRead.get(q);
      duringRead.set(q, { request: q.promise, changes: made?.request === q.promise ? [...made!.changes, c] : [c] });
    }
    writeList(qc, q, c);
  }
}

/** Apply a state patch to every cached list and detail that holds these ids. */
export function patchItems(qc: QueryClient, ids: string[], patch: ItemPatch): void {
  const set = new Set(ids);
  writeLists(qc, ids, (items) => items.map((i) => (set.has(i.id) ? { ...i, ...patch } : i)));
  for (const id of ids) {
    qc.setQueryData<ItemDetail>(keys.item(id), (old) => (old ? { ...old, ...patch } : old));
  }
  // Latest by feed's headlines: read and starred show in place; a mute or restore changes which articles are the newest.
  qc.setQueriesData<Map<string, Headline[]>>({ queryKey: keys.feedsLatest }, (old) => {
    if (!old) return old;
    const next = new Map<string, Headline[]>();
    for (const [feed, cards] of old) next.set(feed, cards.some((c) => set.has(c.id)) ? cards.map((c) => (set.has(c.id) ? { ...c, ...patch } : c)) : cards);
    return next;
  });
  if ("muted_by" in patch) void qc.invalidateQueries({ queryKey: keys.feedsLatest });
}

/** Those of `ids` that are read in every cached list that has them: one list alone can be older than the last change. */
export function readInLists(qc: QueryClient, ids: readonly string[]): Set<string> {
  const read = new Set<string>();
  const unread = new Set<string>();
  for (const [, list] of qc.getQueriesData<InfiniteData<ItemsPage>>({ queryKey: keys.itemsAll }))
    for (const p of list?.pages ?? []) for (const i of p.items) (i.read ? read : unread).add(i.id);
  return new Set(ids.filter((id) => read.has(id) && !unread.has(id)));
}

/** Take these ids out of the cached lists whose scope key passes `match` (a Muted list after a restore, All after a mute). */
export function dropFromLists(qc: QueryClient, ids: string[], match: ListMatch): void {
  writeLists(qc, ids, (items, gone) => items.filter((i) => !gone.has(i.id)), match);
}

export const isUnreadList: ListMatch = (k) => k.startsWith("unread");
export const isMutedList: ListMatch = (k) => k.startsWith("muted");
export const isNotMutedList: ListMatch = (k) => !k.startsWith("muted");

/**
 * A list is a snapshot from the moment it is opened until the reader leaves it for another list or screen; going from
 * article to article does not leave it. What makes lists stale therefore waits until then: a stale list that is on
 * screen is read again by the next thing that looks at it (an article opened from it, the network coming back, a
 * Digest's next sections). No other list can be opened before that, so all of them can wait.
 */
/** The scope key of the list the reader is in; a Digest's ends in SECTION_SUFFIX, as its lists' keys do. */
let openList: string | null = null;
/** What waits: lists by name, one entry for each rule however often it is asked for. */
const waiting = new Set<ListMatch>();

/**
 * The reader is in the list with this scope key (useInList). Returns the call that leaves it. The other lists are marked
 * there and then, before one of them is on screen. The list that was left is marked a moment later, and only if the reader
 * is not in it again: a search's results and an article opened from them are two screens in the same list, and the first
 * leaves it as the second enters it.
 */
export function enterList(qc: QueryClient, key: string): () => void {
  openList = key;
  return () => {
    openList = null;
    const rules = [...waiting];
    waiting.clear();
    const mark = (which: ListMatch) => {
      for (const match of rules) staleLists(qc, (k) => which(k) && match(k));
      staleGoneFeeds(qc, which);
    };
    mark((k) => k !== key);
    queueMicrotask(() => {
      // Not only the list that was left: a Digest's sections are lists of their own, and one still loading was dropped
      // after the marks above, which put it back to what it was before it was asked for.
      if (openList !== key) mark((k) => k !== openList);
      else for (const match of rules) waiting.add(match);
    });
  };
}

/** The cached lists whose scope key passes `match` reload when they are next opened. Pass a constant function: a waiting rule is kept once. */
export function invalidateLists(qc: QueryClient, match: ListMatch): void {
  if (openList !== null) waiting.add(match);
  else staleLists(qc, match);
}

/** As `invalidateLists`, the list the reader is in too: it takes in what they did as soon as it is looked at again. */
export function staleLists(qc: QueryClient, match: ListMatch): void {
  void qc.invalidateQueries({ queryKey: keys.itemsAll, predicate: (q) => match(String(q.queryKey[1])), refetchType: "none" });
}

/**
 * The cached lists that hold an article of a feed the bootstrap does not list reload when they are next opened: a deleted
 * feed's articles are gone with it. Asked of the lists themselves each time one is left, so nothing is kept about which
 * feeds went. A starred article kept from the feed (`origin_title`) is not gone: it is in the archive feed, which the
 * bootstrap never lists.
 */
export function invalidateGoneFeeds(qc: QueryClient): void {
  if (openList === null) staleGoneFeeds(qc, () => true);
}
function staleGoneFeeds(qc: QueryClient, which: ListMatch): void {
  const feeds = qc.getQueryData<Bootstrap>(keys.bootstrap)?.feeds;
  if (!feeds) return;
  const have = new Set(feeds.map((f) => f.id));
  void qc.invalidateQueries({
    queryKey: keys.itemsAll,
    refetchType: "none",
    predicate: (q) => which(String(q.queryKey[1])) && !!(q.state.data as InfiniteData<ItemsPage> | undefined)?.pages?.some((p) => p.items.some((i) => i.origin_title === null && !have.has(i.feed_id))),
  });
}

/**
 * Articles an undo left as they were (the reply's `kept`, design §7.11): muted since, which makes an article read and
 * unstarred, or trimmed since, which the undo does not restore. The undo's optimistic patch is taken back by
 * reloading the open article, and it leaves every list but Muted, which loads it the next time it is shown.
 */
export function undoKept(qc: QueryClient, ids: string[] | undefined): void {
  if (!ids?.length) return;
  // The state the server holds (muted, read, unstarred; or gone) is not known here: the open article is read again.
  for (const id of ids) void qc.invalidateQueries({ queryKey: keys.item(id) });
  dropFromLists(qc, ids, isNotMutedList);
  invalidateLists(qc, isMutedList);
}
