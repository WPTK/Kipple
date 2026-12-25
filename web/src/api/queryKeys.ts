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

/** One change of the articles `ids`, in the lists whose scope key passes `match`: `patch` them, or without one take them out. */
interface Change {
  ids: ReadonlySet<string>;
  patch?: ItemPatch;
  match: ListMatch;
  /** The change made after this one. */
  next?: Change;
}

/**
 * The last change made. Each knows the one after it, so whoever asks the server for articles notes the last one as it
 * asks, and can make those that came after it once more in the answer (`changedSince`): the server may have sent that
 * before they reached it. Nothing is cleared up: the changes no one asks after are forgotten by themselves.
 */
let last: Change = { ids: new Set(), match: () => false };
export type ChangePoint = Readonly<Change>;
export const lastChange = (): ChangePoint => last;

/** `items` with the changes made after `from`. `key`: the scope key of the list they are for, or none for an article by itself. */
export function changedSince<T extends { id: string }>(items: T[], from: ChangePoint, key?: string): T[] {
  let out = items;
  for (let c = from.next; c; c = c.next) {
    const { ids, patch, match } = c;
    if (!(key === undefined ? patch : match(key)) || !out.some((i) => ids.has(i.id))) continue;
    out = patch ? out.map((i) => (ids.has(i.id) ? { ...i, ...patch } : i)) : out.filter((i) => !ids.has(i.id));
  }
  return out;
}

/** What a query holds, by the first word of its key, with the changes made after `from`: the same object when they change nothing in it. */
function dataSince({ queryKey: [what, key], state: { data } }: Query, from: ChangePoint): unknown {
  if (data === undefined) return data;
  if (what === "item") return changedSince([data as ItemDetail], from)[0];
  if (what === keys.feedsLatest[0]) {
    const old = data as Map<string, Headline[]>;
    const next = new Map([...old].map(([feed, cards]) => [feed, changedSince(cards, from)]));
    return [...next].every(([feed, cards]) => cards === old.get(feed)) ? old : next;
  }
  const old = data as InfiniteData<ItemsPage>;
  const pages = old.pages.map((p) => {
    const items = changedSince(p.items, from, String(key));
    return items === p.items ? p : { ...p, items };
  });
  return pages.every((p, i) => p === old.pages[i]) ? old : { ...old, pages };
}

/**
 * Queries that hold articles and were changed while a request for them ran: the request, the point from which its answer
 * lacks changes, and whether the query was marked to be read again. Its end writes what is older than the changes: the
 * pages there were when the next one was asked for (the library keeps a copy of them), or articles as the server had them.
 * So they are made once more then, unless another request has taken the place of that one: it was asked after them, and
 * what it brings is newer.
 */
const duringRead = new WeakMap<Query, { request: Query["promise"]; from: ChangePoint; again: boolean }>();
const watched = new WeakSet<QueryCache>();
/** Which answer each query holds, numbered as they came: a list with one newer than a mark was read after it. */
const answered = new WeakMap<Query, number>();
let answers = 0;
export const answersSoFar = (): number => answers;

function watchReads(qc: QueryClient): void {
  const cache = qc.getQueryCache();
  if (watched.has(cache)) return;
  watched.add(cache);
  cache.subscribe((e) => {
    if (e.type === "updated" && e.action.type === "success") answered.set(e.query, ++answers);
    if (e.type !== "updated" || e.query.state.fetchStatus !== "idle") return;
    const made = duringRead.get(e.query);
    if (!made) return;
    duringRead.delete(e.query);
    if (e.action.type !== "success") {
      // A request that failed or was dropped wrote nothing: the changes are still there. The mark "read again" is not:
      // the library goes back to the query as the last write left it.
      if (made.again) e.query.invalidate();
    } else if (made.request === e.query.promise) write(qc, e.query, made.from);
  });
}

/**
 * Make the changes after `from` in what a query holds. A write by itself says that a list is as the server has it, and
 * so takes off the mark "read again when next opened". It is put back: a changed article does not bring in the ones the
 * mark is there for. Nor is it a newer answer.
 */
function write(qc: QueryClient, q: Query, from: ChangePoint): void {
  const data = dataSince(q, from);
  if (data === q.state.data) return;
  const again = q.state.isInvalidated;
  const answer = answered.get(q) ?? 0;
  qc.setQueryData(q.queryKey, data);
  answered.set(q, answer);
  if (again) q.invalidate();
}

const HOLDS_ARTICLES: readonly unknown[] = [keys.itemsAll[0], "item", keys.feedsLatest[0]];

/** Make one change everywhere in the cache. */
function change(qc: QueryClient, ids: string[], match: ListMatch, patch?: ItemPatch): void {
  watchReads(qc);
  const from = last;
  last = last.next = { ids: new Set(ids), match, patch };
  for (const q of qc.getQueryCache().findAll({ predicate: (x) => HOLDS_ARTICLES.includes(x.queryKey[0]) })) {
    if (q.state.fetchStatus !== "idle") {
      const made = duringRead.get(q);
      const same = made && made.request === q.promise;
      duringRead.set(q, { request: q.promise, from: same ? made.from : from, again: q.state.isInvalidated || (!!same && made.again) });
    }
    write(qc, q, from);
  }
}

const unreadListeners = new Set<(ids: readonly string[]) => void>();
/**
 * Called with articles as they turn unread, whoever did it: an undo, a mark unread, another device. An Unread list keeps
 * the rows taken out of it by id, on screen or not; this is how it hears that they are back.
 */
export function onBecameUnread(fn: (ids: readonly string[]) => void): () => void {
  unreadListeners.add(fn);
  return () => unreadListeners.delete(fn);
}

/** Apply a state patch to every cached list and detail that holds these ids. */
export function patchItems(qc: QueryClient, ids: string[], patch: ItemPatch): void {
  change(qc, ids, () => true, patch);
  if (patch.read === false) for (const fn of unreadListeners) fn(ids);
  // Latest by feed's headlines: read and starred show in place; a mute or restore changes which articles are the newest.
  if ("muted_by" in patch) void qc.invalidateQueries({ queryKey: keys.feedsLatest });
}

/** The marks on their way to the server, by article: the newest there is of each. `waits`: on this device, for the network. */
const marking = new Map<string, { read: boolean; waits?: boolean }>();
/** Sends a mark. `saved`, or `failed`, hears of the articles no newer mark was made of meanwhile. */
export async function whileMarking<T>(ids: readonly string[], read: boolean, send: () => Promise<T>, saved?: (ids: string[]) => void, failed?: (ids: string[]) => void): Promise<T> {
  const mark = { read };
  for (const id of ids) marking.set(id, mark);
  const newest = () => ids.filter((id) => marking.get(id) === mark);
  try {
    const res = await send();
    saved?.(newest());
    return res;
  } catch (e) {
    failed?.(newest());
    throw e;
  } finally {
    for (const id of ids) if (marking.get(id) === mark) marking.delete(id);
  }
}
/** Marks the queue keeps until there is a network (lib/offline.ts). */
export function markWaits(ids: readonly string[], read: boolean): void {
  for (const id of ids) marking.set(id, { read, waits: true });
}
/** The queue has been sent, all but the marks of `left`. */
export function marksSent(left: ReadonlySet<string>): void {
  for (const [id, mark] of marking) if (mark.waits && !left.has(id)) marking.delete(id);
}
/** Those of `ids` that can be believed to be `read` when the server says so: of one the reader is marking the other way
 * just now, it only knows how it was before. */
export const notMarkedSince = (ids: readonly string[], read: boolean): string[] => ids.filter((id) => (marking.get(id)?.read ?? read) === read);

const savedListeners = new Set<(qc: QueryClient, ids: string[]) => void>();
/** Called with articles once the server has them unread again. */
export function onUnreadSaved(fn: (qc: QueryClient, ids: string[]) => void): void {
  savedListeners.add(fn);
}
export function unreadSaved(qc: QueryClient, ids: readonly string[]): void {
  const unread = notMarkedSince(ids, false);
  if (unread.length) for (const fn of savedListeners) fn(qc, unread);
}

/** The mark of an article the list had: it can be missing only because the list was read since. */
export const WAS_LOADED = -1;
/**
 * The Unread list `key` is to have the articles `marks`, which were marked read in it, again: each with the answers there
 * had been by then (`answersSoFar`), or WAS_LOADED. What has been read since, or is being read now, came without them, and
 * a change brings no article in: it is read once more, at once when it is on screen, else when it is next opened. A list
 * not read since brings them with its later pages. A Digest's lists are its sections, of which only those on screen are
 * looked at, and only when it is a Digest of that list: any other section is read again when it is next opened.
 * Returns whether the list the reader is in is read again for them.
 */
export function bringBack(qc: QueryClient, key: string, marks: ReadonlyMap<string, number>): boolean {
  let again = false;
  const all = qc.getQueryCache().findAll({ queryKey: keys.itemsAll, predicate: (q) => q.state.data !== undefined || q.state.fetchStatus !== "idle" });
  const inDigest = openList === `${key}${SECTION_SUFFIX}`;
  const sections = inDigest ? all.filter((q) => isUnreadSection(String(q.queryKey[1])) && q.getObserversCount() > 0) : [];
  invalidateLists(qc, isUnreadSection);
  for (const lists of [all.filter((q) => q.queryKey[1] === key), sections]) {
    const has = new Set(lists.flatMap((q) => ((q.state.data as InfiniteData<ItemsPage> | undefined)?.pages ?? []).flatMap((p) => p.items.map((i) => i.id))));
    let since = Infinity; // none is missing
    for (const [id, at] of marks) if (!has.has(id)) since = Math.min(since, at);
    const without = lists.filter((q) => (q.state.fetchStatus === "idle" ? (answered.get(q) ?? 0) > since : since < Infinity || !q.state.fetchMeta?.fetchMore));
    if (without.length === 0) continue;
    again = true;
    const which = { queryKey: keys.itemsAll, predicate: (q: Query) => without.includes(q) };
    void qc.cancelQueries(which).then(() => qc.invalidateQueries(which));
  }
  return again && (inDigest || openList === key);
}

/** Take these ids out of the cached lists whose scope key passes `match` (a Muted list after a restore, All after a mute). */
export function dropFromLists(qc: QueryClient, ids: string[], match: ListMatch): void {
  change(qc, ids, match);
}

export const isUnreadList: ListMatch = (k) => k.startsWith("unread");
const isUnreadSection: ListMatch = (k) => isUnreadList(k) && k.endsWith(SECTION_SUFFIX);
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
