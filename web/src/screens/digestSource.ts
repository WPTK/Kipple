import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { InfiniteQueryObserver, useQueryClient, type InfiniteData, type QueryClient } from "@tanstack/react-query";
import { arrivalsAmong, eventSeq, liveStore } from "@/api/events";
import { itemsQuery, keys, LIST_KEEP_MS, readBootstrapBoth, readItems, scopeKey, SECTION_SUFFIX, useBootstrap, useHold, type BootstrapAnswer } from "@/api/queries";
import { changedSince, lastChange } from "@/api/queryKeys";
import type { Card, Feed, Folder, ItemsPage, Scope } from "@/api/types";
import { sectionsFor, useDevicePrefs, type DigestOrder, type DigestSections } from "@/lib/devicePrefs";
import { chainOf, folderTree } from "@/lib/folderTree";
import { byFeed, byFolder, byLength, type Section } from "@/lib/sections";
import { createStore, useStore, useStoreSelector } from "@/lib/store";
import { arrivedAfter } from "@/lib/itemActions";
import { listCards } from "@/lib/listSnapshot";
import { useLatestRef } from "@/lib/useLatestRef";
import { NEW_ROWS, visitStore } from "@/lib/catchup";
import { drawnRows, EXPAND_BATCH, fixedSections, groupFeeds, layoutDigest, orderSections, type LoadedSection } from "@/layouts/digestPlan";
import type { DigestSectionView, DigestView } from "@/layouts/types";
import { sortsAbove, type ListSource, type ListStart, type News } from "./listSource";

/**
 * The Digest page's data: every folder (or feed) is a list of its own, asked for lazily. By reading time the sections
 * are the list's four reading lengths instead, each the same scope with a length (the server filters it). The first FIRST_SECTIONS are
 * asked for at open and STEP_SECTIONS more each time the end of the page comes near; a section shows its first few
 * cards and EXPAND_BATCH more for each press of "N more". What the page shows is digestPlan's layout over what has loaded.
 *
 * The page is a snapshot, like every list: the sections it lists, and their order, are those of the moment it was
 * opened (or last started over), so a count that moves while the reader reads never adds, drops or moves a section
 * under them. What arrives loads it anew only while the reader is at its top with nothing in hand, or on their tap of
 * the title bar (useNewArrivals.ts).
 */

/** Sections asked for when the page opens. */
export const FIRST_SECTIONS = 6;
/** Sections asked for each time the end of the page comes near. */
export const STEP_SECTIONS = 4;
/** Cards a section's request returns: one "N more" batch, so a press needs at most one more request. */
const SECTION_PAGE = EXPAND_BATCH;

/** What a Digest page remembers about a list while the app runs: how far it has loaded, which sections were opened out. */
interface Place {
  /** Times the end of the page was reached (STEP_SECTIONS more sections each). */
  steps: number;
  /** Presses of "N more", by section key. */
  presses: ReadonlyMap<string, number>;
}
const FRESH: Place = { steps: 0, presses: new Map() };
const PLACES_MAX = 50;
const places = createStore<ReadonlyMap<string, Place>>(new Map());
/**
 * What each list showed when it was opened: its sections in order, the unread count of each as the bootstrap said then
 * (the page counts "N more" from it, so a count that moves under the reader does not), the Sections and Order settings
 * it came from (a change of either makes a new page; Rows and Images do not change which sections there are), the
 * `as_of` each section first came back with (what a mark over it is bounded by), and when the reader left it.
 */
const opened = new Map<string, { sig: string; keys: string[]; counts: Map<string, number | null>; bounds: Map<string, string>; shown: Set<string>; left: number | null }>();
/**
 * The server's own counts, read with a new page and held per list until that page is planned (or the reader starts
 * over): the page is planned from the larger of these and the counts shown, so a folder the queue's overlay zeroed
 * still gets its section. Planning only, never written to the cache.
 */
const serverCounts = new Map<string, NonNullable<Awaited<ReturnType<typeof readBootstrapBoth>>["server"]>>();
/** How many mounted hooks (the list, and the reader's previous and next) use each list's page. The reader has left it only when none does. */
const consumers = new Map<string, number>();
/** A hook starts using the list's page: it is no longer away. Returns the call that stops. */
export function holdPage(listKey: string): () => void {
  consumers.set(listKey, (consumers.get(listKey) ?? 0) + 1);
  const o = opened.get(listKey);
  if (o) o.left = null;
  return () => {
    const n = (consumers.get(listKey) ?? 1) - 1;
    if (n > 0) return void consumers.set(listKey, n);
    consumers.delete(listKey);
    // Nobody is left to plan the page the held counts were read for: a later visit is planned from its own.
    serverCounts.delete(listKey);
    const kept = opened.get(listKey);
    if (kept) kept.left = Date.now();
  };
}
/** When the reader left the page of list `listKey` (null while it is in use; undefined for a list with no page). For tests. */
export const digestPageLeftAt = (listKey: string): number | null | undefined => opened.get(listKey)?.left;

const placeOf = (key: string): Place => places.get().get(key) ?? FRESH;
function setPlace(key: string, next: (p: Place) => Place): void {
  places.set((all) => {
    const m = new Map(all);
    const p = next(m.get(key) ?? FRESH);
    m.delete(key);
    m.set(key, p);
    while (m.size > PLACES_MAX) m.delete(m.keys().next().value!);
    return m;
  });
}
/** Forget every list's place (tests). */
export function clearDigestPlaces(): void {
  places.set(new Map());
  opened.clear();
  serverCounts.clear();
}

type FeedLike = Pick<Feed, "id" | "title" | "folder_id" | "unread" | "starred_count" | "is_archive"> & { pace?: number | null };
type FolderLike = Pick<Folder, "id" | "name" | "parent_id">;

export interface DigestInput {
  scope: Scope;
  feeds: readonly FeedLike[];
  folders: readonly FolderLike[];
  /** What a section is: a folder, a feed, or a reading length of the list. */
  sections: DigestSections;
  order: DigestOrder;
  rows: number;
  place: Place;
  /**
   * The New page: the articles that arrived since the mark, by section key. They replace the bootstrap's unread counts,
   * and `visit` (which visit they are from) makes a new visit a new page.
   */
  arrivals?: { visit: number; counts: ReadonlyMap<string, number> };
}

/** What a section's list came to: its cards (if it has any yet), and how its requests stand. */
export interface SectionResult {
  data?: { cards: Card[]; more: boolean; asOf: string | undefined };
  error: unknown;
  fetching: boolean;
  fetchingMore: boolean;
  moreFailed: boolean;
  /** Ask the next page of this section. */
  fetchMore?: () => void;
  refetch?: () => void;
}

/** The list a section is: its view, and the folder, feed or reading length it is (a length of the section replaces the list's). */
const sectionScope = (scope: Pick<Scope, "view" | "length" | "after">, s: { scope: Section["scope"] }): Scope => ({
  view: scope.view,
  length: scope.length,
  ...(scope.after ? { after: scope.after } : {}),
  ...s.scope,
});

function shape(data: InfiniteData<ItemsPage>, more: boolean): NonNullable<SectionResult["data"]> {
  const last = data.pages[data.pages.length - 1];
  return { cards: listCards(data), more: more || !!last?.next_cursor, asOf: data.pages[0]?.as_of };
}

/**
 * The counts a new page is planned from: the larger of what the page shows and what the server says, per feed and
 * folder. While changes wait in the queue the shown counts are the server's with those changes laid over them, which
 * can zero a folder that gained its first unread article since; the larger count keeps it. Planning only: it is never
 * written to the cache, where it would inflate the badges.
 */
export function liftToServer<F extends { id: string; unread: number }, G extends { id: string; unread: number }>(
  feeds: readonly F[],
  folders: readonly G[],
  server?: { feeds: readonly F[]; folders: readonly G[] },
): { feeds: F[]; folders: G[] } {
  const lift = <T extends { id: string; unread: number }>(shown: readonly T[], theirs: readonly T[] | undefined): T[] => {
    const by = new Map((theirs ?? []).map((x) => [x.id, x.unread]));
    return shown.map((x) => ((by.get(x.id) ?? 0) > x.unread ? { ...x, unread: by.get(x.id)! } : x));
  };
  return { feeds: lift(feeds, server?.feeds), folders: lift(folders, server?.folders) };
}

/** The section's list as the cache holds it now (no request is made). */
function fromCache(qc: QueryClient, sc: Scope): SectionResult | undefined {
  const data = qc.getQueryData<InfiniteData<ItemsPage>>(keys.section(sc));
  return data ? { data: shape(data, false), error: null, fetching: false, fetchingMore: false, moreFailed: false } : undefined;
}

/**
 * The page: the sections of a list in the order it shows them, the first ones asked for, and the layout over what has
 * loaded. `read` says what a section's list is.
 */
export function planDigest(input: DigestInput, read: (sc: Scope) => SectionResult | undefined) {
  const { scope, feeds, folders, place } = input;
  const tree = folderTree(folders);
  const inScope = feeds.filter((f) => (scope.feed ? f.id === scope.feed : scope.folder ? chainOf(tree, f.folder_id).includes(scope.folder) : true));
  const live =
    input.sections === "length"
      ? fixedSections(byLength(scope))
      : orderSections(groupFeeds(inScope, folders, input.sections === "feed" ? byFeed(inScope) : byFolder(folders, inScope, scope), scope.view), input.order);
  // A section with nothing unread is not asked for. Which sections there are, and their order, are fixed when the page opens.
  const listKey = scopeKey(scope);
  const sig = `${input.sections}|${input.order}|${input.arrivals?.visit ?? ""}`;
  let fixed = opened.get(listKey);
  // The page a reader left is kept as long as its section lists stay cached (LIST_KEEP_MS, the one number for both); a
  // return after that starts a new page, so a folder that gained its first unread article shows. Time away counts only
  // while no hook uses the page: one that is mounted keeps it, however long the reader reads.
  const away = !consumers.has(listKey) && fixed?.left != null && Date.now() - fixed.left >= LIST_KEEP_MS;
  if (fixed && (fixed.sig !== sig || away)) fixed = undefined;
  if (!fixed) {
    // On the New page a section's count is what arrived since the mark; a section the visit did not list has none.
    const countOf = (d: (typeof live)[number]): number | null => (input.arrivals ? (input.arrivals.counts.get(d.key) ?? 0) : d.count);
    // An article that arrived and is not in the bootstrap's counts yet (they are asked for again a while after a
    // fetch) still makes its section one with something unread.
    const pending = liveStore.get().pendingByFeed;
    const waits = (d: (typeof live)[number]) => !input.arrivals && d.feedIds.some((id) => (pending[id] ?? 0) > 0);
    const kept = live.filter((d) => !(scope.view === "unread" && countOf(d) === 0 && !waits(d)));
    // A section kept only for what is waiting counts none until its articles come: it is drawn only once they do, so it
    // never shows a heading that then vanishes.
    fixed = { sig, keys: kept.map((d) => d.key), counts: new Map(kept.map((d) => [d.key, countOf(d)])), bounds: new Map(), shown: new Set(), left: null };
    opened.delete(listKey);
    opened.set(listKey, fixed);
    while (opened.size > PLACES_MAX) opened.delete(opened.keys().next().value!);
  }
  const byKey = new Map(live.map((d) => [d.key, d]));
  // A length filter makes the unread counts a count of something else: only a count of nothing still says there is nothing.
  const counted = (k: string): number | null => {
    const n = fixed.counts.get(k) ?? null;
    return scope.length && n !== 0 ? null : n;
  };
  const defs = fixed.keys.flatMap((k) => {
    const d = byKey.get(k);
    return d ? [{ ...d, count: counted(k), unread: input.arrivals || scope.length || scope.view !== "unread" ? null : d.count }] : [];
  });
  const askedFor = new Set(defs.slice(0, FIRST_SECTIONS + STEP_SECTIONS * place.steps).map((d) => d.key));
  const results = new Map<string, SectionResult>();
  const loaded = new Map<string, LoadedSection>();
  const failed = new Set<string>();
  for (const d of defs) {
    if (!askedFor.has(d.key)) continue;
    let r = read(sectionScope(scope, d));
    if (!r) continue;
    // A section's bound is the as_of of the first list the page had of it: a refetch moves the list's own as_of on, and
    // a mark bounded by that would take in articles the page never showed.
    if (r.data?.asOf) {
      const bound = fixed.bounds.get(d.key) ?? r.data.asOf;
      fixed.bounds.set(d.key, bound);
      r = { ...r, data: { ...r.data, asOf: bound } };
    }
    results.set(d.key, r);
    if (!r.data && r.error != null) failed.add(d.key);
    if (r.data) {
      loaded.set(d.key, { cards: r.data.cards, more: r.data.more });
      if (r.data.cards.length > 0) fixed.shown.add(d.key);
    }
  }
  const layout = layoutDigest(defs, { view: scope.view, rows: input.rows, expanded: place.presses, activated: askedFor, failed }, loaded);
  return { defs, askedFor, results, layout, shown: fixed.shown, waiting: defs.length > askedFor.size };
}
export type Plan = ReturnType<typeof planDigest>;

/**
 * The sections the page draws: the ones asked for that have something to show or to say. A section that once showed
 * cards on this page stays, even when a refetch or a resync brings it back empty (everything in it was read), so a
 * section never disappears under the reader.
 */
export function sectionViews(plan: Plan): DigestSectionView[] {
  const out: DigestSectionView[] = [];
  for (const s of plan.layout.sections) {
    if (s.state === "waiting") continue;
    if (s.state === "ready" && s.cards.length === 0 && !plan.shown.has(s.key)) continue;
    const r = plan.results.get(s.key);
    out.push({
      ...s,
      error: s.state === "loading" ? (r?.error ?? null) : null,
      loadingMore: !!r?.fetchingMore,
      busy: !!r?.fetching,
      moreFailed: !!r?.moreFailed,
    });
  }
  return out;
}

/** The `as_of` of the oldest first page among the sections: a mark all bounded by it leaves alone what any section did not yet know of. */
export function oldestAsOf(asOfs: readonly (string | undefined)[]): string | undefined {
  let out: string | undefined;
  for (const a of asOfs) {
    if (!a) continue;
    try {
      if (out === undefined || BigInt(a) < BigInt(out)) out = a;
    } catch {
      /* an as_of that is not a number takes no part */
    }
  }
  return out;
}

type Observer = InfiniteQueryObserver<ItemsPage, Error, InfiniteData<ItemsPage, string>, readonly unknown[], string>;
type Options = Parameters<Observer["getOptimisticResult"]>[0];
interface Entry {
  observer: Observer;
  options: Options;
  off: (() => void) | null;
}

/** The observers of a page's sections, one per section, subscribed while the page wants it: that is what loads a section and follows the cache. */
class SectionObservers {
  private entries = new Map<string, Entry>();
  private listeners = new Set<() => void>();
  private version = 0;
  constructor(private qc: QueryClient) {}

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };
  getVersion = () => this.version;
  private emit = () => {
    this.version++;
    this.listeners.forEach((f) => f());
  };

  private entry(sc: Scope): Entry {
    const id = String(keys.section(sc)[1]);
    const had = this.entries.get(id);
    if (had) return had;
    const options = this.qc.defaultQueryOptions(itemsQuery(sc, keys.section(sc), SECTION_PAGE)) as unknown as Options;
    const made: Entry = { observer: new InfiniteQueryObserver(this.qc, options), options, off: null };
    this.entries.set(id, made);
    return made;
  }

  /** What the section's list is now, from the cache (a request not yet made shows as pending). */
  result(sc: Scope): SectionResult {
    const { observer, options } = this.entry(sc);
    const r = observer.getOptimisticResult(options);
    return {
      data: r.data ? shape(r.data, !!r.hasNextPage) : undefined,
      error: r.error,
      fetching: r.isFetching,
      fetchingMore: r.isFetchingNextPage,
      moreFailed: r.isFetchNextPageError,
      // Asked for again on the next render when the section itself is being read again, which this must not cut short.
      fetchMore: () => void observer.fetchNextPage({ cancelRefetch: false }),
      refetch: () => void observer.refetch(),
    };
  }

  /** Subscribe to the wanted sections and let go of the others. */
  want(scopes: readonly Scope[]): void {
    const wanted = new Set(scopes.map((sc) => String(keys.section(sc)[1])));
    for (const sc of scopes) {
      const e = this.entry(sc);
      e.off ??= e.observer.subscribe(this.emit);
    }
    for (const [id, e] of this.entries) {
      if (wanted.has(id)) continue;
      e.off?.();
      this.entries.delete(id);
    }
    this.emit();
  }
  release(): void {
    for (const e of this.entries.values()) {
      e.off?.();
      e.off = null;
    }
  }
}

export interface DigestSource extends ListSource {
  digest: DigestView;
  /** What its sections are (folders, feeds, reading times) and in which order; empty before the bootstrap says. */
  arrangement: string;
  /** Every article the sections hold, shown or not, in the page's order. */
  loadedCards: Card[];
  /** Ask for the next sections; resolves once they are in, with the articles shown then and whether sections are still left. Rejects when a section could not be loaded and the page grew by nothing. */
  loadMore: () => Promise<{ cards: Card[]; more: boolean }>;
  /** The section that lists this feed is on the page and has not been asked for yet. */
  sectionAhead: (feedId: string) => boolean;
}

const EMPTY_CARDS: Card[] = [];

/**
 * What a read of the page's sections found that the page does not hold. Each section is a list of its own, with its own
 * bound; an article lands above the reader when its section is above theirs, or it sorts above them within their own.
 * A section not asked for yet is below everything on the page. Where the reader is is asked of the page as it is: it
 * moves on after the read.
 */
function digestNews(page: () => Plan | null, reads: readonly { key: string; page: ItemsPage }[]): News {
  const then = page();
  const found = reads.flatMap((r) => {
    const had = then?.results.get(r.key)?.data;
    if (!had) return [];
    const fresh = arrivalsAmong(r.page.items, new Set(had.cards.map((c) => c.id)), had.asOf);
    return [{ key: r.key, items: r.page.items, more: !!r.page.next_cursor, fresh }];
  });
  /** Where each new article was read: its section, and how far down it. */
  const readAt = new Map(found.flatMap((f) => f.fresh.map((c) => [c.id, { key: f.key, row: f.items.indexOf(c) }] as const)));
  /** Each section's place on the page, by its key and by each of its stories; worked out once for each state of the page. */
  let mapped: { plan: Plan; ofSection: Map<string, number>; ofStory: Map<string, number> } | undefined;
  const places = (plan: Plan) => {
    if (mapped?.plan !== plan) {
      mapped = { plan, ofSection: new Map(), ofStory: new Map() };
      for (const [i, d] of plan.defs.entries()) {
        mapped.ofSection.set(d.key, i);
        for (const c of plan.results.get(d.key)?.data?.cards ?? []) mapped.ofStory.set(c.id, i);
      }
    }
    return mapped;
  };
  /** Whether `card` sorts above `reader` on the page, drawn or not. */
  const sortsOver = (card: Card, reader: Card | undefined): boolean => {
    const plan = page();
    const key = readAt.get(card.id)?.key;
    if (!plan || key === undefined) return false;
    const { ofSection, ofStory } = places(plan);
    const there = ofSection.get(key);
    if (there === undefined) return false;
    const here = reader && ofStory.get(reader.id);
    return here === undefined || there < here || (there === here && sortsAbove(card, reader));
  };
  return {
    cards: found.flatMap((f) => f.fresh),
    // A press on the title brings every new article the read found into the page, the ones behind a section's
    // "N more" too: each one counts, as it does in a run of rows.
    above: (card, reader) => readAt.has(card.id) && sortsOver(card, reader),
    // A section whose read ended on a new one above the reader, with more of the list after it.
    short: (reader) =>
      found.some((f) => {
        const last = f.items[f.items.length - 1];
        return !!last && readAt.has(last.id) && f.more && sortsOver(last, reader);
      }),
  };
}

/**
 * The Digest page of a list: the list screen's source when the layout is the Digest. `on` false makes it inert (the
 * hook is called either way). `live` false only reads what is cached, for the reader's previous and next with no list
 * mounted.
 */
export function useDigestSource(scope: Scope, on: boolean, live = true): DigestSource {
  const qc = useQueryClient();
  const boot = useBootstrap();
  const dp = useDevicePrefs();
  const listKey = scopeKey(scope);
  const place = useStoreSelector(places, (all) => all.get(listKey) ?? FRESH);
  const observers = useMemo(() => new SectionObservers(qc), [qc]);
  const version = useSyncExternalStore(observers.subscribe, observers.getVersion);
  const feeds = boot.data?.feeds;
  const folders = boot.data?.folders;
  const { view, feed, folder, length, after } = scope;
  // The New page is a Digest of its own: a fixed few articles in each top-level folder, in the sidebar's order.
  const visit = useStore(visitStore);
  const arrivals = useMemo(() => (after && visit?.mark === after ? { visit: visit.id, counts: visit.counts } : undefined), [after, visit]);
  const visitAsOf = after && visit?.mark === after ? visit.asOf : undefined;
  const rows = after ? NEW_ROWS : dp.digestRows;

  // `place` is a dependency because a new page's held server counts arrive with a change of it.
  const input = useMemo<DigestInput | null>(
    () => (on && feeds && folders ? { scope: { view, feed, folder, length, after }, ...liftToServer(feeds, folders, serverCounts.get(listKey)), sections: after ? "folder" : sectionsFor(dp.digestSections, { view, length }), order: after ? "sidebar" : dp.digestOrder, rows, place, arrivals } : null),
    [on, feeds, folders, listKey, view, feed, folder, length, after, dp.digestSections, dp.digestOrder, rows, place, arrivals],
  );
  // `version` is not read here: it says that the observers' results moved.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const plan = useMemo(() => (input ? planDigest(input, (sc) => observers.result(sc)) : null), [input, observers, version]);

  // The sections asked for are subscribed to: that is what loads them.
  const wanted = useMemo(() => (plan && live ? plan.defs.filter((d) => plan.askedFor.has(d.key)).map((d) => sectionScope({ view, length, after }, d)) : []), [plan, live, view, length, after]);
  const wantedKey = wanted.map((sc) => scopeKey(sc)).join("\n");
  useHold(wanted.map((sc) => itemsQuery(sc, keys.section(sc), SECTION_PAGE)), wantedKey);
  useEffect(() => {
    observers.want(wanted);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [observers, wantedKey]);
  useEffect(() => () => observers.release(), [observers]);
  // The held server counts are used once: the page they were read for is planned.
  useEffect(() => {
    if (plan) serverCounts.delete(listKey);
  }, [plan, listKey]);
  useEffect(() => (on ? holdPage(listKey) : undefined), [on, listKey]);

  // A press of "N more" shows more cards than the section has loaded: load the page that has them.
  useEffect(() => {
    if (!plan || !live) return;
    for (const s of plan.layout.sections) {
      const r = plan.results.get(s.key);
      const want = drawnRows(rows, place.presses, s.key);
      if (r?.data?.more && r.data.cards.length < want && !r.fetching && !r.moreFailed) r.fetchMore?.();
    }
  });

  const latest = useLatestRef({ input, plan });

  const expand = useCallback((key: string) => setPlace(listKey, (p) => ({ ...p, presses: new Map(p.presses).set(key, (p.presses.get(key) ?? 0) + 1) })), [listKey]);
  const retry = useCallback((key: string) => {
    const r = latest.current.plan?.results.get(key);
    if (r?.error != null && !r.data) r.refetch?.();
    else r?.fetchMore?.();
  }, [latest]);

  const snapshot = useCallback((): { cards: Card[]; more: boolean } => {
    const inp = latest.current.input;
    if (!inp) return { cards: [], more: false };
    const p = planDigest({ ...inp, place: placeOf(listKey) }, (sc) => fromCache(qc, sc));
    return { cards: p.layout.cards, more: p.waiting };
  }, [qc, listKey, latest]);

  const loadMore = useCallback(async () => {
    const inp = latest.current.input;
    if (!inp) return { cards: [], more: false };
    const shownBefore = snapshot().cards.length;
    setPlace(listKey, (p) => ({ ...p, steps: p.steps + 1 }));
    const next = planDigest({ ...inp, place: placeOf(listKey) }, (sc) => fromCache(qc, sc));
    const settled = await Promise.allSettled(
      next.defs
        .filter((d) => next.askedFor.has(d.key))
        .map((d) => {
          const sc = sectionScope(inp.scope, d);
          return qc.fetchInfiniteQuery(itemsQuery(sc, keys.section(sc), SECTION_PAGE));
        }),
    );
    const now = snapshot();
    // Sections that failed leave the page as it was: that is not the end of the list, and the caller says so.
    const failed = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
    if (failed && now.cards.length <= shownBefore) throw failed.reason;
    return now;
  }, [qc, listKey, snapshot, latest]);

  /** The section lists of this page's view (and of the New page when this is it), in the cache. */
  const isSection = useCallback(
    (q: { queryKey: readonly unknown[] }) => String(q.queryKey[1]).startsWith(`${view}|`) && String(q.queryKey[1]).endsWith(SECTION_SUFFIX) && String(q.queryKey[1]).includes("|after:") === !!after,
    [view, after],
  );
  const startOver = useCallback(async () => {
    setPlace(listKey, () => FRESH);
    opened.delete(listKey);
    serverCounts.delete(listKey);
    await qc.resetQueries({ queryKey: keys.itemsAll, predicate: isSection });
    // Whether every section that was asked for came back.
    return !qc.getQueryCache().findAll({ queryKey: keys.itemsAll, predicate: isSection }).some((x) => x.state.status === "error");
  }, [qc, listKey, isSection]);

  // The sections the page has asked for, each read again from its start. What the reader opened out stays opened out.
  const readStart = useCallback(
    async (_limit?: number, signal?: AbortSignal, quiet = false): Promise<ListStart> => {
      const { input: inp, plan: p } = latest.current;
      const asked = inp && p ? p.defs.filter((d) => p.askedFor.has(d.key)).map((d) => ({ key: d.key, sc: sectionScope(inp.scope, d) })) : [];
      // A new page is planned from the counts the server has now, read beside the sections: the cached bootstrap may
      // be from before a long absence, and a folder that gained its first unread article since would be left off. A
      // quiet look only counts what arrived, so it reads no bootstrap.
      const began = Date.now();
      const since = lastChange();
      const [reads, both] = await Promise.all([
        Promise.all(asked.map(async (a) => ({ ...a, ...(await readItems(a.sc, "", SECTION_PAGE, signal, { fresh: true, quiet })) }))),
        quiet ? undefined : readBootstrapBoth(qc, signal, { fresh: true, quiet }),
      ]);
      const boot = both?.answer;
      return {
        cards: reads.flatMap((r) => r.page.items),
        more: reads.some((r) => !!r.page.next_cursor),
        cached: reads.some((r) => r.cached) || !!boot?.fromCache,
        news: () => digestNews(() => latest.current.plan, reads),
        apply: async () => {
          const read = new Set(reads.map((r) => String(keys.section(r.sc)[1])));
          await qc.cancelQueries({ queryKey: keys.itemsAll, predicate: isSection });
          // A new page: which sections there are, their order, counts and bounds are today's. A section not read here
          // is asked for again when the page gets to it.
          opened.delete(listKey);
          // Reset, not removed: a section asked for while this read was out keeps its observer, which asks again.
          void qc.resetQueries({ queryKey: keys.itemsAll, predicate: (q) => isSection(q) && !read.has(String(q.queryKey[1])) });
          // What was read from before a mark does not take it back.
          for (const r of reads) {
            const queryKey = keys.section(r.sc);
            qc.setQueryData<InfiniteData<ItemsPage, string>>(queryKey, { pages: [{ ...r.page, items: changedSince(r.page.items, since, queryKey[1]) }], pageParams: [""] });
          }
          // The cache takes the bootstrap read here unless it holds a newer server answer: a patch of the counts keeps
          // its answer's event id, so it does not count as newer. Such a patch made while the read was out is lost under
          // the read's answer, so the bootstrap is asked for once more; a refetch starts no read of the page.
          const cur = qc.getQueryData<BootstrapAnswer>(keys.bootstrap);
          const touched = qc.getQueryState(keys.bootstrap)?.dataUpdatedAt ?? 0;
          if (boot && (!cur || cur.fromCache || eventSeq(cur.event_id) <= eventSeq(boot.event_id))) qc.setQueryData(keys.bootstrap, boot);
          if (boot && touched >= began) void qc.invalidateQueries({ queryKey: keys.bootstrap });
          // Every section of the new page is covered: read here, or read fresh when the page gets to it.
          const now = latest.current.input;
          if (both?.server && consumers.has(listKey)) serverCounts.set(listKey, both.server);
          const lists = now ? planDigest({ ...now, ...(boot ? liftToServer(boot.feeds, boot.folders, both?.server) : {}), place: placeOf(listKey) }, (sc) => fromCache(qc, sc)).defs.map((d) => sectionScope(now.scope, d)) : [];
          // The page drawn is planned again from the new one, even when no section's list moved (a page that was empty).
          setPlace(listKey, (p) => ({ ...p }));
          // The New page's sections are the visit's: what arrives in a folder it did not list is never shown on it, so
          // the read covers the page's whole scope and owes nothing to such a folder.
          return now?.scope.after ? [{ ...(now.scope.feed ? { feed: now.scope.feed } : {}), ...(now.scope.folder ? { folder: now.scope.folder } : {}) }] : lists;
        },
      };
    },
    [qc, listKey, isSection, latest],
  );

  const results = useMemo(() => (plan ? [...plan.results.values()] : []), [plan]);
  const hasData = results.some((r) => r.data);
  // A section is out while it has neither its cards nor an error to show for them.
  const loading = results.some((r) => !r.data && r.error == null);
  const errored = results.find((r) => r.error != null && !r.data);
  const asOf = useMemo(() => oldestAsOf(results.map((r) => r.data?.asOf)), [results]);
  const shownViews = useMemo(() => (plan ? sectionViews(plan) : []), [plan]);
  const allCards = useMemo(() => (plan ? plan.defs.flatMap((d) => plan.results.get(d.key)?.data?.cards ?? []) : EMPTY_CARDS), [plan]);
  const digest = useMemo<DigestView>(() => ({ sections: shownViews, rows, images: dp.listImages, counts: !!after, named: input?.sections !== "length", expand, retry }), [shownViews, rows, dp.listImages, after, input?.sections, expand, retry]);

  // The sections asked for came back with nothing to show (a length filter can empty them all) and there are more to
  // ask for: ask, so the page is never empty while a section that has articles has not been looked at. With nothing
  // drawn there is no end of the page to reach.
  const nothingYet = !!plan && live && !loading && plan.waiting && shownViews.length === 0;
  useEffect(() => {
    if (nothingYet) setPlace(listKey, (p) => ({ ...p, steps: p.steps + 1 }));
  }, [nothingYet, listKey, plan?.askedFor.size]);

  return {
    cards: plan?.layout.cards ?? EMPTY_CARDS,
    more: !!plan?.waiting,
    loadMore,
    loadingMore: hasData && results.some((r) => r.fetching && !r.data),
    loadMoreFailed: false,
    // Nothing to show until the bootstrap says which sections there are and one has come back; and while sections are
    // still out, a failed one does not stand for the page.
    pending: on && (!plan || (plan.askedFor.size > 0 && !hasData && loading) || nothingYet),
    fetching: results.some((r) => r.fetching),
    error: hasData || loading ? null : (errored?.error ?? null),
    hasData,
    asOf,
    fallback: false,
    retry: () => results.forEach((r) => (r.error != null && !r.data ? r.refetch?.() : undefined)),
    startOver,
    readStart,
    rangeOf: (item) => {
      for (const d of plan?.defs ?? []) {
        const r = plan?.results.get(d.key)?.data;
        if (r?.cards.some((c) => c.id === item.id)) return { cards: r.cards, scope: sectionScope(scope, d), asOf: r.asOf };
      }
      return { why: "Mark above and below need the article's section loaded" };
    },
    markAllParts: () => {
      // The whole list, up to the oldest bound among the sections (the page's opening): it covers every section, the
      // ones not loaded too. A loaded section whose own bound is newer is marked up to that, so what it shows stays marked.
      const loadedSections = (plan?.defs ?? []).flatMap((d) => {
        const r = plan?.results.get(d.key)?.data;
        return r ? [{ d, r }] : [];
      });
      const oldest = oldestAsOf(loadedSections.map((s) => s.r.asOf));
      // With no section loaded there is no bound, and a request without one marks what arrived after the page opened,
      // which the reader never saw: no request is better than that one.
      if (!oldest) return [];
      // On the New page the whole list stops at what the visit knew of when it opened: a section that loaded later
      // (a folder with nothing new then) is bounded after that, and what arrived between was never shown.
      const bound = visitAsOf && arrivedAfter(oldest, visitAsOf) ? visitAsOf : oldest;
      const whole = { scope: undefined, asOf: bound, cards: loadedSections.flatMap((s) => s.r.cards).filter((c) => !arrivedAfter(c.id, bound)) };
      const newer = loadedSections
        .filter((s) => s.r.asOf && arrivedAfter(s.r.asOf, bound))
        .map((s) => ({ scope: sectionScope(scope, s.d), asOf: s.r.asOf, cards: s.r.cards.filter((c) => arrivedAfter(c.id, bound)) }));
      return [whole, ...newer];
    },
    digest,
    arrangement: input ? `${input.sections}|${input.order}` : "",
    loadedCards: allCards,
    // `askedFor` is always a prefix of `defs`; a feed in no section gives -1, so false.
    sectionAhead: (feedId) => !!plan && plan.defs.findIndex((d) => d.feedIds.includes(feedId)) >= plan.askedFor.size,
  };
}
