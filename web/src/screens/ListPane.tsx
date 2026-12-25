import { memo, useCallback, type ComponentType, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLatestRef } from "@/lib/useLatestRef";
import { focusFromScript, lastInputWas } from "@/lib/lastInput";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { elementScroll, useVirtualizer } from "@tanstack/react-virtual";
import { remeasureMounted } from "@/lib/remeasure";
import { Link, useNavigate, useNavigationType } from "react-router";
import { RefreshCw, X } from "lucide-react";
import { ApiError, SESSION_EXPIRED, errorMessage } from "@/api/client";
import { offlineStore } from "@/lib/offlineState";
import { feedsInFolder } from "@/lib/folderTree";
import { listTo } from "@/lib/routes";
import { WAS_LOADED, answersSoFar, applyRead, changeError, notMarkedSince, onBecameUnread, scopeKey, useBootstrap } from "@/api/queries";
import { clearPending, liveStore, pendingFor } from "@/api/events";
import { CANT_REFRESH_OFFLINE, useRefreshAll, useRefreshing } from "@/api/refresh";
import type { Card, Feed, Scope } from "@/api/types";
import { SwipeRow, rowRestsOpen } from "@/gestures/SwipeRow";
import { openRowMenu } from "@/gestures/rowMenu";
import { prefersReducedMotion } from "@/gestures/tracking";
import { COLLAPSE_MS } from "@/lib/collapse";
import { usePullToRefresh } from "@/gestures/usePullToRefresh";
import { listColumn, pageOf, useResolvedLayout } from "@/layouts";
import { OneFeed, isOneFeed } from "@/layouts/parts";
import { RowTabStop } from "@/layouts/rowTabStop";
import { focusRow } from "@/layouts/rowKeys";
import type { RowMenuActions } from "@/layouts";
import type { RowProps } from "@/layouts/types";
import { resolveList, updateDevicePrefs, useDevicePrefs } from "@/lib/devicePrefs";
import { prefsStore } from "@/lib/prefs";
import { useStore, useStoreSelector } from "@/lib/store";
import { withHeaders, type Row } from "@/lib/format";
import { useSearchHighlight } from "@/lib/useHighlights";
import { readIntent, useItemActions } from "@/lib/itemActions";
import { Button } from "@/ui/button";
import { EmptyState } from "@/ui/EmptyState";
import { Skeleton, focusOrigin, useSkeletonGate } from "@/ui/kit";
import { articleTo } from "@/lib/routes";
import { FirstRun } from "./FirstRun";
import { AddFeedDialog } from "./feeds/AddFeedDialog";
import { announce, toast } from "@/shell/toasts";
import { copyLink } from "@/lib/share";
import { openOriginalAndRecord, shareAndRecord } from "@/lib/statsSender";
import { openFilterEditor, similarSeed } from "@/lib/similar";
import { openFeedEditor } from "@/lib/feedEditor";
import { useWidth } from "@/lib/useWidth";
import { visibleFeeds } from "@/lib/visibleFeeds";
import { failureNoteFeeds } from "@/lib/feedStatus";
import { FeedFailureNote } from "./FeedFailureNote";
import { FeedRepair } from "./FeedRepair";
import { emptyCopy, endCopy, tooBroadMessage } from "./listCopy";
import { useFeedEmpty } from "./useFeedEmpty";
import { refreshNow } from "./feeds/feedMenu";
import { memory, memoryFor, openingMemory } from "./listMemory";
import { MutedStrip } from "./MutedStrip";
import { useListSelection, type VRow } from "./useListSelection";
import { useListKeyboard } from "./useListKeyboard";
import { useItemsSource, type ListSource } from "./listSource";
import { useDigestSource } from "./digestSource";
import { useNewArrivals } from "./useNewArrivals";
import { usePlace, type Mark } from "./usePlace";
import { firstLook, keepStill, keptStory, lookAgain, measurePage, pulledUp, readerScrolling, SCROLLING_MS, storyInView, type PageLook, type ReaderInput } from "./pageSeen";
import { Icon } from "@/ui/Icon";
import { TOUCH_QUERY } from "@/ui/menu";
import { mediaMatches, useFingerOnly } from "@/lib/useMedia";

/** After a failed mark-read-on-scroll, scrolling sends nothing for this long. */
export const SCROLL_RETRY_MS = 30_000;
/** A failure streak of mark-read-on-scroll: told once, and retried only after a pause. */
const scrollFailure = { streak: false, until: 0 };
/** Tests: forget an earlier failure. */
export function resetScrollReadForTests(): void {
  scrollFailure.streak = false;
  scrollFailure.until = 0;
}

/**
 * Mark-read-on-scroll: send the unread rows that scrolled past, each once. `sent` remembers them while the request
 * is out (so the next settle does not send them twice). A request that fails forgets them again, so a later scroll
 * retries instead of leaving them unread for good, but not at once: every scroll pause would send and fail again,
 * flipping the rows between read and unread. Scrolling sends nothing for SCROLL_RETRY_MS after a failure, and a
 * streak of failures is told once. An expired sign-in is not retried at all: only a reload helps, and the notice at
 * the top says so.
 */
export async function markScrolledPast(qc: QueryClient, passed: Card[], sent: Set<string>, now = Date.now()): Promise<void> {
  if (offlineStore.get().sessionExpired || now < scrollFailure.until) return;
  const ids = passed.filter((i) => !i.read && !sent.has(i.id)).map((i) => i.id);
  if (ids.length === 0) return;
  ids.forEach((id) => sent.add(id));
  let failure: unknown;
  const res = await applyRead(qc, ids, true, "scroll", { onError: (e) => (failure = e) });
  if (res) {
    scrollFailure.streak = false;
    scrollFailure.until = 0;
    return;
  }
  const expired = failure instanceof ApiError && (failure.code === SESSION_EXPIRED || failure.status === 401);
  if (!expired) ids.forEach((id) => sent.delete(id));
  scrollFailure.until = now + SCROLL_RETRY_MS;
  if (!scrollFailure.streak) toast(changeError(failure, "mark articles as read"), "error", undefined, "read");
  scrollFailure.streak = true;
}

/** Rows rendered past each end of the visible window. */
const OVERSCAN = 8;

/** How long the one-time "Press and hold" caption of a page layout stays up. */
const PAGE_TIP_MS = 6000;

/** How long a row marked read on purpose stays in the Unread list (the undo toast lasts far longer). */
const LEAVE_MS = 1500;

// Moved to their own files; re-exported so importers of the list keep one entry point.
export { emptyCopy, endCopy } from "./listCopy";
export { clearListMemory, rememberListPlace } from "./listMemory";
export { MutedStrip } from "./MutedStrip";
export { keepMounted } from "./useListSelection";

/** What the header can ask the list to do (mark all needs the list's own loaded ids). */
/** Why Mark all is off while a search is still being typed. */
export const FINISH_SEARCH = "Finish your search first (press Enter)";

export interface ListControls {
  /** Takes Mark all's bound now, when the reader is asked; the call it returns marks up to that bound. */
  prepareMarkAll: () => () => void;
  /** How many rows are loaded (0 while loading or empty). */
  count: number;
  /** How many of the loaded rows are unread (what Mark all will mark when nothing more is to load). */
  unread: number;
  /** The server has more rows than are loaded. */
  more: boolean;
  /** A search that had no exact match and shows partial matches (docs/design.md 2.4). */
  fallback: boolean;
  /** The list finished loading and has no articles at all. */
  empty: boolean;
  /** The first load failed (the list shows the error instead of rows): what it says. */
  error: string | null;
  /** Focus the list's Tab stop row; false when there is none. */
  focusStop: () => boolean;
  /** Back to the newest stories: scrolls to the top, and loads what arrived since the list loaded. */
  toTop: () => void;
  /** What the title bar says about articles waiting above the reader: "12 new", "Loading…" or nothing. */
  arrivals: string;
}

/** Arrivals (see `LiveState.arrivals`) in the feeds a list covers. */
function arrivedIn(
  arrived: Record<string, number>,
  scope: { feed?: string; folder?: string },
  feeds: readonly { id: string; folder_id: string }[],
  folders: readonly { id: string; name: string; parent_id?: string | null }[],
): number {
  const sum = (ids: Iterable<string>) => {
    let n = 0;
    for (const id of ids) n += arrived[id] ?? 0;
    return n;
  };
  if (scope.feed) return arrived[scope.feed] ?? 0;
  if (scope.folder) return sum(feedsInFolder(scope.folder, feeds, folders).map((f) => f.id));
  // As in pendingFor: a feed the bootstrap does not list counts once it does, so its arrival is looked at then.
  return sum(feeds.map((f) => f.id));
}

/** How long an empty list waits after articles arrive before it reloads (feeds finish one after another). */
const EMPTY_RELOAD_MS = 800;

interface Props {
  scope: Scope;
  /** Item open in the reader pane (or route), highlighted in the list. */
  activeId?: string;
  /** Called when what the header (outside the list, which is remounted per scope) can offer changes: the loaded count, the fallback flag, mark all; null once this list is gone. */
  onControls?: (c: ListControls | null) => void;
}

/** Group consecutive item rows into `cols`-wide rows (cards grid). */
function chunkRows(rows: Row<Card>[], cols: number): VRow[] {
  if (cols <= 1) return rows;
  const out: VRow[] = [];
  let cur: Card[] = [];
  const flush = () => {
    if (cur.length) out.push({ kind: "group", key: `g:${(cur[0] as Card).id}`, items: cur });
    cur = [];
  };
  for (const r of rows) {
    if (r.kind === "header") {
      flush();
      out.push(r);
    } else {
      cur.push(r.item);
      if (cur.length === cols) flush();
    }
  }
  flush();
  return out;
}

/** Where the reader of a page layout is: the newest story in view. `cards` are newest first. */
function newestInView(el: HTMLElement, cards: readonly Card[]): Card | undefined {
  // shortcut: a page's reading order is not date order, so one story stands for the whole view; judge each column if the title bar's count ever reads wrong there.
  const box = el.getBoundingClientRect();
  const shown = new Set(
    [...el.querySelectorAll<HTMLElement>("[data-item-id]")].flatMap((n) => {
      const r = n.getBoundingClientRect();
      return r.bottom > box.top && r.top < box.bottom ? [n.dataset.itemId] : [];
    }),
  );
  return cards.find((c) => shown.has(c.id)) ?? cards[0];
}

/** Card columns from the list's own width: 1 under 600 px, 2 under 900, else 3. */
function columnsFor(width: number): number {
  return width < 600 ? 1 : width < 900 ? 2 : 3;
}

/** Ask for the next page of the list. One that fails says so itself (the list's "Couldn't load more", a Digest section's own retry), so the rejection is not reported twice. */
const askForMore = (src: ListSource): void => void src.loadMore().catch(() => undefined);

/** What it holds shows only when the wait it stands for has run long. */
const OnceSlow = ({ children }: { children: ReactNode }) => (useSkeletonGate(true) === "skeleton" ? children : null);

export function ListPane({ scope, activeId, onControls }: Props) {
  const key = scopeKey(scope);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const boot = useBootstrap();
  const prefs = useStore(prefsStore);
  const dp = useDevicePrefs();
  const { layout, ctx } = useResolvedLayout(scope);
  // A search keeps its own headers (days, or the one for relevance): the grouping is a setting of the feed and folder lists.
  const group = scope.q ? "day" : resolveList(dp, ctx, "group").value;
  // A page layout (the Gazette) draws the whole loaded list itself: no virtualized rows, and no row ever leaves it.
  const Page = pageOf(layout, scope);
  // Where the articles come from (listSource.ts): the server's list, a page at a time; or, for the Digest, a list for each
  // of its sections (digestSource.ts).
  const digestOn = !!layout.sectioned && !!Page;
  const listSrc = useItemsSource(scope, !!Page, !digestOn);
  const digestSrc = useDigestSource(scope, digestOn, true);
  const src: ListSource = digestOn ? digestSrc : listSrc;
  // The Digest has nothing to show only when no section is drawn (even one still loading or failed is) and none is left to ask.
  const nothingShown = src.digest ? src.digest.sections.length === 0 && !src.more : src.cards.length === 0;
  const { startOver } = src;
  const pagedRef = useLatestRef(!!Page);
  // Only the pending-new slices: run progress and fetch ticks must not re-render every row.
  const pendingByFeed = useStoreSelector(liveStore, (s) => s.pendingByFeed);
  const pendingIds = useStoreSelector(liveStore, (s) => s.pendingIds);
  const readArrivals = useStoreSelector(liveStore, (s) => s.readArrivals);
  const act = useItemActions();
  const refreshAll = useRefreshAll();
  const refreshing = useRefreshing();

  const parentRef = useRef<HTMLDivElement>(null);
  const width = useWidth(parentRef);
  const cols = layout.grid ? columnsFor(width) : 1;

  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => memory.get(key)?.hidden ?? new Set());
  const hiddenRef = useLatestRef(hidden);
  // Rows that are collapsing (COLLAPSE_MS) before they leave the list.
  const [firstAdd, setFirstAdd] = useState(false);
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(() => new Set());
  const leavingRef = useLatestRef(leaving);
  const loadedIdSet = useMemo(() => new Set(src.cards.map((i) => i.id)), [src.cards]);
  const items = useMemo(() => (hidden.size ? src.cards.filter((i) => !hidden.has(i.id)) : src.cards), [src.cards, hidden]);
  // Relevance order is not chronological: day headers would repeat and mean nothing. One header says what the order is
  // (and keeps the heading levels in sequence for screen readers, as the day headers do elsewhere).
  const rank = scope.order === "rank";
  const rows = useMemo(
    () =>
      chunkRows(
        rank && items.length > 0
          ? [{ kind: "header", key: "h:rank", label: "Best matches first" } as Row<Card>, ...items.map((item): Row<Card> => ({ kind: "item", key: item.id, item }))]
          : withHeaders(items, group),
        cols,
      ),
    [items, cols, rank, group],
  );
  // A search that had no exact match shows partial matches, and the list's own flag goes back to the server when
  // the whole result is marked read, so it marks what was shown.
  const fallback = !!scope.q && src.fallback;
  const markScope = useMemo<Scope>(() => (scope.q ? { ...scope, fallback } : scope), [scope, fallback]);
  useSearchHighlight(scope.q, { fallback, typing: scope.typing });
  // An archived article's feed (the archive feed) is not one of these, so "Edit feed" says it is gone.
  const feedById = useMemo(() => new Map(visibleFeeds(boot.data?.feeds).map((f) => [f.id, f])), [boot.data?.feeds]);
  // The row menu reads the feeds when an action runs, not when it is built, so a feed change does not remake the menu actions.
  const feedByIdRef = useLatestRef(feedById);
  const unreadView = scope.view === "unread" && !scope.q;

  // "Only items present when the list loaded": the highest id the list knew about.
  // The server's own `as_of` for the first page (ids follow arrival, not sort order, so the page maximum is wrong).
  const currentAsOf = src.asOf;
  const asOf = useLatestRef<string | undefined>(currentAsOf);

  // Once, as the list opens: what it comes back with is settled then, not while it is on screen.
  useState(() => openingMemory(key, !!activeId));
  const saved = memory.get(key);
  /** The row the list was left on. Read now: from here on the memory holds the row of this visit. */
  const [leftOn] = useState(saved?.selectedId);
  const { selectedId, setSelectedId, selected, setFocusId, shown, focusId, tabStopId, rangeExtractor } = useListSelection(activeId, leftOn, items, rows);

  const noteBoxRef = useRef<HTMLDivElement>(null);
  const [noteH, setNoteH] = useState(0);
  const savedSizes = saved?.sizes;
  // A different layout has different row heights: drop the sizes measured for the old one.
  // The same goes for a width that moves a row across a breakpoint or changes its image height: re-measure per
  // 48 px of width rather than per pixel, so dragging the list wider does not thrash the cache.
  const widthBucket = Math.round(width / 48);
  // The root font size changes with the text-size preference, so it is re-read (and rows re-measured) then too.
  const textSize = prefs.textSize;
  const sizeSig = `${layout.id}|${cols}|${widthBucket}|${textSize}`;
  // What the heights the virtualizer holds were measured for: the ones restored from the last visit, at first.
  const measuredSig = useRef(savedSizes?.sig);
  const unmeasured = width === 0;
  // The width and root font size the heights are guessed for, for layouts whose rows change shape with them. They change
  // only with what the heights are measured for: the virtualizer works its guesses out again whenever the rows change
  // (an article marked read), and a guess that came out differently then would move everything under it.
  const sizeCtx = useRef(savedSizes?.ctx ?? { width: 0, rem: 16 });
  if (!unmeasured && measuredSig.current !== sizeSig) sizeCtx.current.width = width;
  // The same function until the rows change: a new one makes the virtualizer rebuild every row's measurement.
  const getItemKey = useCallback((i: number) => rows[i]?.key ?? i, [rows]);
  /** The virtualizer has scrolled the list; `still`: and nothing on screen has moved (usePlace's notePut, noteOwnScroll). */
  const scrolledItself = useRef<(el: HTMLElement, still: boolean) => void>(() => {});
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: Page ? 0 : rows.length,
    getScrollElement: () => parentRef.current,
    // The failing-feed note above the rows is part of the scrolling content.
    scrollMargin: noteH,
    estimateSize: (i) => {
      const r = rows[i];
      if (!r || r.kind === "header") return 40;
      // Only row layouts reach here: a page layout has no virtual rows.
      const estimate = layout.estimateRow;
      if (!estimate) return 0;
      if (r.kind === "group") return estimate(r.items[0] as Card, sizeCtx.current) + 16;
      return estimate(r.item, sizeCtx.current);
    },
    getItemKey,
    overscan: OVERSCAN,
    rangeExtractor,
    // Where the place was over the heights of the last visit, so the first frame is right already; usePlace puts it right
    // when the rows are drawn for the list as it is now.
    initialOffset: () => {
      const p = saved?.place;
      const row = p?.index === undefined ? undefined : savedSizes?.items.find((i) => i.index === p.index);
      return row && !Page ? Math.max(0, row.start - (p?.y ?? 0)) : 0;
    },
    initialMeasurementsCache: savedSizes?.items,
    // Making up for a row above the screen that changed height is not a scroll of the reader's.
    scrollToFn: (offset, options, v) => {
      elementScroll(offset, options, v);
      if (v.scrollElement) scrolledItself.current(v.scrollElement, !!options.adjustments);
    },
  });

  const rowsRef = useLatestRef(rows);
  // Before the list is put on its place, which goes by these heights.
  useLayoutEffect(() => {
    try {
      sizeCtx.current.rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    } catch {
      /* keep the last */
    }
    // Nothing is laid out for real before the list has a width, and heights restored for this same layout, width
    // and text size are still right: dropping them would put the rows above the place back at their estimates.
    if (unmeasured || measuredSig.current === sizeSig) return;
    measuredSig.current = sizeSig;
    // measure() drops every cached size. Rows already on screen (the list came back from an article with its
    // data cached, so it renders at once) will not report again until they resize, so measure them now or they
    // keep the estimate and overlap the rows below.
    remeasureMounted(virtualizer, parentRef.current);
  }, [sizeSig, unmeasured, virtualizer]);
  // Keep the measured heights for the way back, with what they were measured for.
  useEffect(
    () => () => {
      const sig = measuredSig.current;
      memoryFor(key).sizes = sig ? { sig, ctx: { ...sizeCtx.current }, items: virtualizer.takeSnapshot() } : undefined;
    },
    [key, virtualizer],
  );

  const rowIndexOf = useCallback(
    (id: string) => rows.findIndex((r) => (r.kind === "item" ? r.item.id === id : r.kind === "group" && r.items.some((i) => i.id === id))),
    [rows],
  );

  // A first load shows nothing for a moment, then the layout's own row shape (a quick answer never flashes it).
  const skeletonPhase = useSkeletonGate(src.pending);
  // The failing-feed note above the rows is part of what the rows' places depend on: its height comes and goes with it.
  const freed = useRef<() => void>(() => undefined);
  const place = usePlace({
    key,
    placeable: !scope.q,
    activeId,
    scrollerRef: parentRef,
    paged: !!Page,
    virtualizer,
    rows,
    rowIndexOf,
    src,
    digest: digestOn ? digestSrc : undefined,
    lists: (a) => (unreadView ? !a.read : scope.view === "starred" && !scope.q ? a.starred : true),
    shape: Page ? `${layout.id}|${width}|${textSize}` : `${sizeSig}|${group}|${noteH}`,
    arrangement: digestOn ? digestSrc.arrangement : "",
    width,
    leaving: leaving.size > 0,
    drawn: () => skeletonPhase === "done" && !(src.error != null && !src.hasData) && (!!Page || (noteBoxRef.current?.offsetHeight ?? 0) === noteH),
    onHeld: (el, atRest) => {
      if (Page) lookFrom(firstLook(measurePage(el)));
      else if (atRest) noteSeen();
    },
    onFree: () => freed.current(),
  });

  // A row above the screen that changes height moves nothing on it, whichever way the reader is going: the virtualizer
  // alone leaves that to the browser's scroll anchoring on the way up, which is off here. A row cut off by the top keeps
  // its top where it is, except the first time it is measured: its guessed height was above the screen then. And except
  // when it gets so short that it would be gone (its picture did not load): then what is under it stays where it is.
  useLayoutEffect(() => {
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (row, delta, v) => {
      const top = v.scrollOffset ?? 0;
      return row.end <= top || (row.start < top && (row.end + delta <= top || !v.takeSnapshot().some((r) => r.key === row.key)));
    };
    scrolledItself.current = (el, still) => {
      place.notePut(el);
      if (still) place.noteOwnScroll(el);
    };
  }, [virtualizer, place]);

  // Remember the selection for the way back.
  useEffect(() => {
    memoryFor(key).selectedId = selectedId;
  }, [key, selectedId]);
  // Hidden rows outlive the mount (opening an article on a phone unmounts the list).
  useEffect(() => {
    const m = memoryFor(key);
    m.hidden = hidden;
  }, [key, hidden]);

  // A page is looked at after every scroll and every change in its size (pageSeen.ts): to keep the story at the top
  // still when the page changes under the reader, and, with mark as read while scrolling on, to find the stories a
  // scroll carried from in view to above the top. Those start empty on every mount.
  const pagePassed = useRef(new Set<string>());
  const markOnScrollPage = prefs.markReadOnScroll && scope.view !== "starred" && !!Page; // never a search: no Page there
  // Written in render on purpose (see markOnScrollRef below): an effect cleanup reads the new value of the setting.
  const markOnScrollPageRef = useRef(markOnScrollPage);
  markOnScrollPageRef.current = markOnScrollPage;
  /** The last look at the stories; null before the first. */
  const pageLook = useRef<PageLook | null>(null);
  /** How far the story at the top was moved while the reader was scrolling, to scroll once they stop (keepStill). */
  const pageOwed = useRef(0);
  /** The story that owed amount is for: it is dropped once that story has left the screen. */
  const pageOwedFor = useRef<string | undefined>(undefined);
  /** The reader is scrolling the page: a scroll they made in the last SCROLLING_MS, or a finger or button down on it. */
  const pageScrolling = useRef<ReaderInput>({ at: -Infinity, touch: false, pointer: false });
  /** Lets go of a finger or button held on a story that has left the page (given those that did). */
  const pageRelease = useRef<((gone: Element[]) => void) | null>(null);
  /** The next look is judged against this one. */
  const lookFrom = useCallback((look: PageLook | null) => {
    pageOwed.current = 0;
    pageOwedFor.current = undefined;
    pageLook.current = look;
  }, []);
  /** The scrolled content (the failing-feed note and the pages), which the pull-to-refresh offset moves. */
  const contentRef = useRef<HTMLDivElement | null>(null);
  /**
   * Look at the stories (after a scroll, or when the pages change size) and judge each against the last look. Both the
   * scroll's look and the ResizeObserver's look this way, so the order in which the browser reports them does not
   * matter: a story the page moved is never taken for one the reader scrolled past. The story at the top is kept still
   * (keepStill), the way the browser's scroll anchoring would, except that this look knows the scroll it made and counts
   * only the rest as the reader's. Not while a pull to refresh holds the content down, and not while the reader is
   * scrolling: what is owed then is scrolled by the first look after they stop.
   */
  const lookAtStories = useCallback((el: HTMLElement) => {
    const was = pageLook.current;
    const still = place.looked();
    if (!was) return void (pageLook.current = firstLook(measurePage(el)));
    // The stories the look before had in view, and the one an amount is owed for, are measured wherever they are now.
    const keep = new Set(was.inView.keys());
    if (pageOwedFor.current !== undefined) keep.add(pageOwedFor.current);
    let m = measurePage(el, keep);
    const passed = markOnScrollPageRef.current ? pagePassed.current : new Set<string>();
    // What is owed holds only if scrolling by it would show the story it was owed for: a fling that carried the reader far from it is not undone.
    if (pageOwed.current && pageOwedFor.current !== undefined && !storyInView(m, pageOwedFor.current, pageOwed.current)) {
      pageOwed.current = 0;
      pageOwedFor.current = undefined;
    }
    // A list at its end that got shorter has been moved up by the browser: that scroll is not the reader's.
    if (pulledUp(was, m)) place.noteOwnScroll(el);
    const by = contentRef.current?.style.transform ? 0 : keepStill(was, m, pageOwed.current, still);
    if (Math.abs(by) < 1 || readerScrolling(pageScrolling.current)) {
      pageOwed.current = by;
      // The first story an amount was owed for is the one that counts, whichever story the later looks keep still.
      if (!by) pageOwedFor.current = undefined;
      else pageOwedFor.current ??= keptStory(was, still);
      pageLook.current = lookAgain(was, m, passed);
      return;
    }
    const before = m.scrollTop;
    el.scrollTop = before + by;
    place.noteOwnScroll(el);
    // The article the list is at is back where it was, unless the reader has moved it since the page did.
    if (still === undefined || pageOwed.current) place.capture();
    pageOwed.current = 0;
    pageOwedFor.current = undefined;
    m = measurePage(el, keep);
    pageLook.current = lookAgain({ ...was, scrollTop: was.scrollTop + m.scrollTop - before }, m, passed);
  }, [place]);
  // Turning the setting on or off (here, or from another device) starts again too: nothing found while it was off,
  // or before it was turned off with a settle still pending, is marked later.
  useLayoutEffect(() => {
    pagePassed.current.clear();
    const el = parentRef.current;
    lookFrom(el && !place.holding() ? firstLook(measurePage(el)) : null);
  }, [markOnScrollPage, lookFrom, place]);
  useEffect(() => {
    const el = parentRef.current;
    if (!Page || !el) return;
    let frame = 0;
    let stopped: ReturnType<typeof setTimeout> | undefined;
    const input = pageScrolling.current;
    // Once the reader stops scrolling, a look scrolls what the looks while they scrolled owed.
    const whenStopped = () => {
      if (stopped) clearTimeout(stopped);
      stopped = setTimeout(() => {
        stopped = undefined;
        // A finger or button still down: its release comes back here.
        if (input.touch || input.pointer) return;
        if (readerScrolling(input)) return void whenStopped();
        if (pageOwed.current && !place.holding() && el.isConnected) lookAtStories(el);
      }, SCROLLING_MS);
    };
    const onScroll = () => {
      if (place.holding()) return;
      if (!place.isOwnScroll(el)) {
        input.at = performance.now();
        whenStopped();
      }
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        lookAtStories(el);
      });
    };
    // What the reader has down on the list: kept so a story node replaced under it (a re-plan moving it to another
    // column) can release it, since the release is then sent to a node that is no longer on the page.
    let pressed: EventTarget | null = null;
    const hold = (kind: "touch" | "pointer", down: boolean) => (e: Event) => {
      input[kind] = down;
      if (down) pressed = e.target;
      if (!down) whenStopped();
    };
    const release = () => {
      input.touch = input.pointer = false;
      pressed = null;
      whenStopped();
    };
    pageRelease.current = (gone) => {
      if (pressed instanceof Node && gone.some((a) => a.contains(pressed as Node))) release();
    };
    const listeners: [EventTarget, string, (e: Event) => void][] = [
      // A context menu swallows the release of the press that opened it.
      [el, "contextmenu", release],
      [el, "touchstart", hold("touch", true)],
      [el, "pointerdown", hold("pointer", true)],
      [window, "touchend", hold("touch", false)],
      [window, "touchcancel", hold("touch", false)],
      [window, "pointerup", hold("pointer", false)],
      [window, "pointercancel", hold("pointer", false)],
    ];
    el.addEventListener("scroll", onScroll, { passive: true });
    for (const [target, type, fn] of listeners) target.addEventListener(type, fn, { passive: true });
    return () => {
      if (frame) cancelAnimationFrame(frame);
      if (stopped) clearTimeout(stopped);
      el.removeEventListener("scroll", onScroll);
      for (const [target, type, fn] of listeners) target.removeEventListener(type, fn);
      pageRelease.current = null;
      input.touch = input.pointer = false;
    };
  }, [Page, lookAtStories, place]);
  // A change in the size of the scrolled content with no scroll after it (a new plan, more pages, another width, a text
  // size change, a picture that failed, the failing-feed note coming or going, the page taking the place of rows) is
  // looked at here too (lookAtStories), before it is painted. Each story is watched as well as the content: a story
  // that changes height in a column shorter than the tallest moves the stories under it and leaves the content's size
  // as it was. While the list is held at its place, that is where it goes back to.
  useLayoutEffect(() => {
    const box = contentRef.current;
    if (!Page || !box) return;
    const resize = new ResizeObserver(() => {
      const el = parentRef.current;
      if (place.holding()) place.settle();
      else if (el) lookAtStories(el);
    });
    resize.observe(box);
    // The stories on the page change with every plan and every page that loads, and a re-plan recreates nodes without
    // ListPane rendering: so the watched set follows the page's own changes, not this component's renders.
    const watched = new Set<Element>();
    const sync = () => {
      const now = new Set(box.querySelectorAll("article[data-item-id]"));
      const gone: Element[] = [];
      for (const a of watched) {
        if (now.has(a)) continue;
        resize.unobserve(a);
        watched.delete(a);
        gone.push(a);
      }
      for (const a of now) {
        if (watched.has(a)) continue;
        resize.observe(a);
        watched.add(a);
      }
      if (gone.length) pageRelease.current?.(gone);
    };
    sync();
    const mutations = new MutationObserver(sync);
    mutations.observe(box, { childList: true, subtree: true });
    return () => {
      resize.disconnect();
      mutations.disconnect();
    };
  }, [Page, lookAtStories, place]);

  // Restore focus to the anchor row when returning to the list. Not when a control outside the list has it: the reader
  // walks the feeds in the sidebar from the item that opened this one, and goes on pressing the header button that did.
  // The heading has it only because the shell gives it to one on arrival. The Gazette draws no story before the list has
  // a width, so the row is not there to take it until then.
  const restoredFocus = useRef(false);
  /**
   * The row focus the list itself put back or moved on: on a phone with only a finger nobody is holding it. After a key
   * the reader moves through the list with keys, so focus given then is held like any other.
   */
  const givenFocus = useRef<Element | null>(null);
  const giveFocus = useCallback((id: string) => {
    focusRow(parentRef.current, id);
    givenFocus.current = lastInputWas() === "key" ? null : document.activeElement;
  }, []);
  useEffect(() => {
    if (restoredFocus.current || !leftOn || items.length === 0 || (Page && unmeasured)) return;
    restoredFocus.current = true;
    requestAnimationFrame(() => {
      const at = document.activeElement;
      if (!at || at.matches("body, main, [data-route-heading]") || parentRef.current?.contains(at)) giveFocus(leftOn);
    });
  }, [items.length, leftOn, Page, unmeasured, giveFocus]);
  // And to the row of an article opened, unless the focus went elsewhere: Safari gives none to a link that is clicked.
  const giveFreeFocus = useCallback(
    (id: string) =>
      void requestAnimationFrame(() => {
        if (document.activeElement === document.body || document.activeElement === parentRef.current) giveFocus(id);
      }),
    [giveFocus],
  );
  // And to the row of the article closed beside the list (Escape, its button, Back), which this very render draws: it is
  // the selected row. The list itself takes it when it no longer has that article. Not when a link led here (the sidebar):
  // the focus is where that link puts it.
  const linked = useNavigationType() === "PUSH";
  const wasOpen = useRef(activeId);
  useLayoutEffect(() => {
    const closed = wasOpen.current;
    wasOpen.current = activeId;
    if (!closed || activeId || linked) return;
    giveFocus(closed);
    const el = parentRef.current;
    if (!el?.contains(document.activeElement)) focusFromScript(el, { preventScroll: true });
  }, [activeId, linked, giveFocus]);

  // The open article is the Tab stop, not a row focused before it changed.
  useEffect(() => {
    if (activeId) setFocusId(undefined);
  }, [activeId, setFocusId]);

  // Infinite scroll: fetch the next page when the tail comes into view.
  // After a failed page the auto-fetch stops (offline would retry every render); the inline Retry row resumes it.
  // Not while the list itself is being refetched (an on-mount refetch of an invalidated list): fetchNextPage would
  // cancel it and append a page to the stale rows, leaving both the stale rows and a restored offset in place.
  const mayAsk = src.more && !src.fetching && !src.loadMoreFailed;
  const srcRef = useLatestRef(src);
  // A page layout has no virtual rows: a marker after its last page says when the end is within reach. It is watched
  // only while more can be asked for, and anew each time the list has changed, so an answer is always about the page as
  // it is: one kept from when the page was shorter would load it all. Nor before the list's width is known: the Gazette
  // draws no story until then, and the end of an empty page is always within reach.
  const [pageEnd, setPageEnd] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!pageEnd || !mayAsk || unmeasured) return;
    // One delivery can hold several looks, oldest first, when the page was busy: the newest one counts.
    const watch = new IntersectionObserver((looks) => looks.at(-1)?.isIntersecting && askForMore(srcRef.current), {
      root: parentRef.current,
      rootMargin: "0px 0px 1500px 0px",
    });
    watch.observe(pageEnd);
    return () => watch.disconnect();
  }, [pageEnd, mayAsk, unmeasured, src.cards, srcRef]);
  const virtualItems = virtualizer.getVirtualItems();
  // The last row the window and its overscan reach (not the tab-stop row rangeExtractor adds, which can be far below).
  const lastIndex = windowReach(virtualizer.range, rows.length);
  useEffect(() => {
    if (!Page && mayAsk && rows.length > 0 && lastIndex >= rows.length - 10) askForMore(src);
  }, [lastIndex, rows.length, src, Page, mayAsk]);

  // The selection is committed to memory before the route changes: on a phone the list unmounts in the
  // same render, before any effect would have saved it, and "back" must land on this row.
  const { openedFrom } = place;
  const openItem = useCallback(
    (item: Card) => {
      memoryFor(key).selectedId = item.id;
      openedFrom(item.id);
      setSelectedId(item.id);
      giveFreeFocus(item.id);
    },
    [key, setSelectedId, openedFrom, giveFreeFocus],
  );

  // "Mark as read while scrolling" (Accessibility, off by default): rows that have scrolled past the top of
  // the list are marked read once scrolling settles. Goes through mark-read with reason "scroll": no stats,
  // no undo toast, and never on Starred or search.
  const markOnScroll = prefs.markReadOnScroll && scope.view !== "starred" && !scope.q;
  // Written in render on purpose, unlike the other latest-value refs here: the effect below reads it in its cleanup, which
  // runs before any layout effect of the render that switched the setting, and needs the NEW value (see "turning the
  // setting off"). The only reader is that effect and its timer, so a discarded render cannot leave it wrong for long.
  const markOnScrollRef = useRef(markOnScroll);
  markOnScrollRef.current = markOnScroll;
  const sentByScroll = useRef(memoryFor(key).sentByScroll);
  // Rows actually rendered in the visible window at some point (not the overscan rows outside it), so a
  // restored/jumped-to offset that puts rows "above the start index" without them ever having been on screen
  // does not count as scrolled past. Persisted in ListMemory (like sentByScroll) so a quick unmount/remount
  // (opening an article on a phone) does not forget rows that really were seen just before.
  const seenIds = useRef(memoryFor(key).seenByScroll);
  /** The scrolls to an end of the list, asked for by a key, that have yet to come to rest (useListKeyboard). */
  const keyScrolls = useRef(0);
  const noteSeen = useCallback(() => {
    // The rows on screen while the list is still on its way to its place, or to the end a key went to, were not read
    // there, and at a width the rows were not laid out for the range is over rows that moved, not rows on screen.
    // Worked out anew: the range of the last render is over the heights guessed for rows it had yet to measure.
    const r = virtualizer.calculateRange();
    if (!r || keyScrolls.current || place.holding() || !place.laidOut()) return;
    for (const row of rowsRef.current.slice(r.startIndex, r.endIndex + 1)) {
      if (row.kind === "item") seenIds.current.add(row.item.id);
      else if (row.kind === "group") for (const it of row.items) seenIds.current.add(it.id);
    }
  }, [virtualizer, rowsRef, place]);
  useEffect(noteSeen, [virtualItems, width, noteSeen]);
  // A page layout has no virtual range: its stories are judged by their own boxes (pageSeen.ts and pagePassed above),
  // so a story beside one still on screen, in another column, is judged alone.
  const pageItemsRef = useLatestRef(src.cards);
  const pagedScroll = !!Page;
  // A layout effect, so its cleanup on unmount (a phone opening a story) still finds the stories' boxes and marks
  // what was scrolled past in the last moments, as rows do.
  useLayoutEffect(() => {
    const el = parentRef.current;
    if (!markOnScroll || !el) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // `settled`: scrolling stopped and the page is the one on screen, so the stories are judged where they are now. On
    // a cleanup (the list closing, or `c` putting rows in the page's place) only what the scroll frames already found
    // passed is marked: the boxes may be gone or belong to another layout.
    const flush = (settled: boolean) => {
      if (pagedScroll) {
        if (settled && !place.holding() && el.isConnected) lookAtStories(el);
        const byId = new Map(pageItemsRef.current.map((i) => [i.id, i]));
        const passed = [...pagePassed.current].flatMap((id) => byId.get(id) ?? []);
        pagePassed.current.clear();
        void markScrolledPast(qc, passed, sentByScroll.current);
        return;
      }
      const start = virtualizer.range?.startIndex ?? 0;
      const passed = rowsRef.current
        .slice(0, start)
        .flatMap((r) => (r.kind === "item" ? [r.item] : r.kind === "group" ? r.items : []))
        .filter((i) => seenIds.current.has(i.id));
      void markScrolledPast(qc, passed, sentByScroll.current);
    };
    const onScroll = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined; // settled: nothing is left for the cleanup to flush
        flush(true);
      }, 700);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      // A pending settle is flushed rather than dropped: unmounting (opening an article on a phone) must not
      // lose rows that were genuinely scrolled past just before.
      if (timer) {
        clearTimeout(timer);
        // Not when the setting was just switched off: this cleanup also runs then, and rows must not be
        // marked read after the reader turned the feature off.
        if (markOnScrollRef.current) flush(false);
      }
      el.removeEventListener("scroll", onScroll);
    };
  }, [markOnScroll, qc, virtualizer, pagedScroll, lookAtStories, place]);

  const { onRowKey, onListFocus } = useListKeyboard({ paged: !!Page, parentRef, items, cols, setFocusId, virtualizer, rowIndexOf, keyScrolls, onRest: noteSeen });

  // ---- actions -----------------------------------------------------------

  const colsRef = useLatestRef(cols);
  /** Hidden rows are coming back: which, and where the list is now. */
  const pendingReturn = useRef<{ ids: Set<string>; now: Mark } | null>(null);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const t = timers.current;
    return () => t.forEach(clearTimeout);
  }, []);

  // Read at commit time by hide(), which runs from timers.
  const allItemsRef = useLatestRef(src.cards);
  const idsRef = useLatestRef<ReadonlySet<string>>(loadedIdSet);
  const selectionRef = useLatestRef({ selectedId, activeId });

  /** Rows that came back, perhaps before they were gone. */
  const back = useRef(new Set<string>());
  /** Bring hidden rows back: undone, or the server did not mark them. One the list does not have comes back as it loads. */
  const unhide = useCallback((ids: readonly string[]) => {
    const m = memoryFor(key);
    const here = new Set(ids.filter((id) => idsRef.current.has(id)));
    const without = (s: ReadonlySet<string>) => new Set([...s].filter((id) => !here.has(id)));
    m.hidden = without(m.hidden);
    // Back above the screen is not scrolled past: that takes being on screen again.
    for (const id of here) {
      m.seenByScroll.delete(id);
      back.current.add(id);
    }
    pendingReturn.current = { ids: new Set([...(pendingReturn.current?.ids ?? []), ...here]), now: pendingReturn.current?.now ?? place.mark() };
    setLeaving(without);
    setHidden(without);
  }, [key, place, idsRef]);

  /** Take rows out of the list: collapse them, then remove; the still-visible rows stay put on screen. */
  const hide = useCallback((ids: string[]): (() => void) => {
    const m = memoryFor(key);
    if (unreadView) for (const id of ids) m.marked.set(id, WAS_LOADED);
    // A page layout keeps every story where it was planned: one marked read fades in place instead.
    if (pagedRef.current) return () => {};
    const left = place.mark();
    place.rowsLeave(ids);
    for (const id of ids) {
      back.current.delete(id);
      m.went.delete(id); // the last to leave goes last
      m.went.set(id, left);
    }
    const out = new Set(ids);
    const commit = () => {
      place.rowsLeave(ids); // again: the reader may have scrolled since
      // The selected row is leaving (marked read in Unread): the selection moves to the row that takes its place, or
      // the one before it at the end, so focus lands on that row when you return to the list.
      const all = allItemsRef.current;
      const gone = memoryFor(key).hidden;
      const stays = (i: Card) => !gone.has(i.id) && !out.has(i.id);
      /** The row that takes the place of a leaving one, or the one before it at the end. */
      const after = (id: string) => {
        const at = all.findIndex((i) => i.id === id);
        return at < 0 ? undefined : (all.slice(at + 1).find(stays) ?? all.slice(0, at).reverse().find(stays));
      };
      const { selectedId: sel, activeId: open } = selectionRef.current;
      if (sel && !open && out.has(sel)) {
        const next = after(sel);
        if (next) {
          memoryFor(key).selectedId = next.id;
          setSelectedId(next.id);
        }
      }
      const left = ids.filter((id) => !back.current.has(id));
      setHidden((h) => new Set([...h, ...left]));
      setLeaving((l) => new Set([...l].filter((id) => !out.has(id))));
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Recorded now, not after the collapse: leaving the list mid-animation must not bring the rows back.
    m.hidden = new Set([...m.hidden, ...ids]);
    if (prefersReducedMotion() || colsRef.current > 1) commit();
    else {
      setLeaving((l) => new Set([...l, ...ids]));
      timer = setTimeout(commit, COLLAPSE_MS);
      timers.current.add(timer);
    }
    return () => {
      if (timer) clearTimeout(timer);
      unhide(ids);
    };
  }, [key, unreadView, setSelectedId, place, unhide]);
  /** A bulk mark can reach articles on a page still on its way, or not asked for yet: they are out too, when it comes.
   * Called as the mark is made; what it returns is told which articles the server changed. */
  const hideMarked = useCallback(() => {
    const since = answersSoFar();
    return (ids: string[]) => {
      const m = memoryFor(key);
      for (const id of ids) if (!m.marked.has(id)) m.marked.set(id, since);
      const more = ids.filter((id) => !m.hidden.has(id));
      if (more.length === 0 || pagedRef.current) return;
      const here = more.filter((id) => idsRef.current.has(id));
      if (here.length) hide(here);
      const ahead = more.filter((id) => !idsRef.current.has(id));
      m.hidden = new Set([...m.hidden, ...ahead]);
      setHidden((h) => new Set([...h, ...ahead]));
    };
  }, [key, hide, idsRef, pagedRef]);

  // Marked unread again, here or on another device: the row comes back.
  useEffect(
    () =>
      onBecameUnread((ids) => {
        if (ids.some((id) => hiddenRef.current.has(id) || leavingRef.current.has(id))) unhide(ids);
      }),
    [hiddenRef, leavingRef, unhide],
  );

  // A row that has focus and leaves the list (marked read in Unread, muted, whatever took it out) hands focus to the row
  // that takes its place, or the one before it at the end, instead of dropping it to the page, where the next Tab would
  // start over. Only focus that is in that row moves: its link or a control, its Muted strip, or a menu opened from it with
  // the keyboard. A dialog opened from the row (Mute similar…) gives focus back to the row before it takes the row out
  // (FilterEditor's onClosed), so it lands here too. Focus anywhere else (the open article, the page) stays where it is.
  // Where focus is gets read while rendering, before this render's commit takes the row out of the page.
  const shownIds = useMemo(() => (Page ? src.cards : items).map((i) => i.id), [Page, src.cards, items]);
  const holder = focusOrigin(document.activeElement)?.closest<HTMLElement>("[data-item-id],[data-muted-for]");
  const held = holder && parentRef.current?.contains(holder) ? (holder.dataset.itemId ?? holder.dataset.mutedFor) : undefined;
  const shownBefore = useRef(shownIds);
  useLayoutEffect(() => {
    const before = shownBefore.current;
    shownBefore.current = shownIds;
    if (!held || shownIds.includes(held) || !before.includes(held)) return;
    const now = new Set(shownIds);
    const at = before.indexOf(held);
    const next = before.slice(at + 1).find((id) => now.has(id)) ?? before.slice(0, at).reverse().find((id) => now.has(id));
    if (next) {
      setFocusId(next);
      requestAnimationFrame(() => requestAnimationFrame(() => giveFocus(next)));
    } else requestAnimationFrame(() => focusFromScript(parentRef.current, { preventScroll: true }));
  }, [shownIds, held, setFocusId, giveFocus]);
  // A row still in the list can be drawn anew in another place (cards in another number of columns): it keeps the focus.
  // Anything else in the list that had it and is gone (a button of its empty state) leaves it to the list, not to the page.
  const within = !!parentRef.current?.contains(document.activeElement);
  useLayoutEffect(() => {
    if (!within || document.activeElement !== document.body) return;
    if (held) giveFocus(held);
    else focusFromScript(parentRef.current, { preventScroll: true });
  });

  useLayoutEffect(() => {
    const back = pendingReturn.current;
    pendingReturn.current = null;
    if (!back) return;
    // Several can come back at once: the list goes to where it was when the first of them left.
    const { went } = memoryFor(key);
    const left = [...went].find(([id]) => back.ids.has(id))?.[1];
    for (const id of back.ids) went.delete(id);
    place.rowsBack(left, back.now);
  }, [hidden, place, key]);
  // And one that was not here then: the list was not on screen, or did not have the article until it was read again.
  // After the effect above, which is for rows already back.
  useLayoutEffect(() => {
    const unread = src.cards.filter((i) => hidden.has(i.id) && !i.read && !readIntent.get().has(i.id)).map((i) => i.id);
    const back = notMarkedSince(unread, false);
    if (back.length) unhide(back);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src.cards]);

  /** Swipe right, `m` in the menu: toggle read. Unread view: a row that became read leaves at once. */
  const mutedView = scope.view === "muted";
  /** Muted list: bring an article back (un-mutes it and puts back the read state it had before) and take its row out. */
  const restoreRow = useCallback(
    (item: Card) => {
      void act.restoreMuted([item], hide([item.id]));
    },
    [act, hide],
  );
  const swipeRead = useCallback(
    (item: Card) => {
      if (mutedView) return restoreRow(item);
      const leaves = unreadView && !item.read;
      void act.toggleRead(item, "swipe", leaves ? hide([item.id]) : undefined);
    },
    [act, hide, unreadView, mutedView, restoreRow],
  );

  // Marked read on purpose (button, key or menu) in the Unread list: the row leaves after LEAVE_MS, with the undo
  // toast still up. The article open beside the list leaves when you move off it instead. Undo, or marking it
  // unread again, cancels this and brings the row back.
  const intent = useStore(readIntent);
  const pendingLeave = useRef(new Map<string, { timer?: ReturnType<typeof setTimeout>; waiting: boolean; undoHide?: () => void }>());
  const activeRef = useLatestRef(activeId);
  useEffect(() => {
    const pend = pendingLeave.current;
    if (!unreadView) return;
    for (const id of intent) {
      if (pend.has(id) || !idsRef.current.has(id)) continue;
      const entry: { timer?: ReturnType<typeof setTimeout>; waiting: boolean; undoHide?: () => void } = { waiting: id === activeRef.current };
      pend.set(id, entry);
      if (!entry.waiting) {
        entry.timer = setTimeout(() => {
          entry.timer = undefined;
          entry.undoHide = hide([id]);
        }, LEAVE_MS);
      }
    }
    for (const [id, e] of pend) {
      if (intent.has(id)) continue;
      // Undone or marked unread again: the row stays (or comes back).
      if (e.timer) clearTimeout(e.timer);
      e.undoHide?.();
      pend.delete(id);
    }
  }, [intent, unreadView, hide, loadedIdSet]);
  // Moving off the open article lets it go.
  useEffect(() => {
    for (const [id, e] of pendingLeave.current) {
      if (e.waiting && id !== activeId) {
        e.waiting = false;
        e.undoHide = hide([id]);
      }
    }
  }, [activeId, hide]);
  // Leaving the list (a phone opens an article in a new screen) must not bring back rows that were about to go.
  useEffect(() => {
    const pend = pendingLeave.current;
    return () => {
      const m = memoryFor(key);
      for (const [id, e] of pend) {
        if (e.timer) clearTimeout(e.timer);
        if (e.undoHide || e.waiting) continue;
        m.hidden = new Set([...m.hidden, id]);
        m.marked.set(id, WAS_LOADED);
      }
      pend.clear();
    };
  }, [key]);

  // Read through refs so a cache patch (a mark-read) does not change `range`, and with it every row's menu actions.
  const range = useCallback(
    (item: Card, side: "above" | "below") => {
      if (scope.view === "muted") return; // nothing to mark in the muted list: those articles are already read
      if (rank || scope.typing) return; // relevance order has no above or below, and a search being typed is not a set the server can mark
      // The source says how far a side reaches, or why it reaches nothing (a page whose reading order is not date order).
      const reach = srcRef.current.rangeOf(item);
      if ("why" in reach) return announce(reach.why);
      // The server marks a side within one list: the section's, for the Digest.
      const within = reach.scope ?? markScope;
      const gone = hiddenRef.current;
      const list = gone.size ? reach.cards.filter((i) => !gone.has(i.id)) : reach.cards;
      const at = list.findIndex((i) => i.id === item.id);
      if (at < 0) return;
      const part = side === "above" ? list.slice(0, at) : list.slice(at + 1);
      const local = part.filter((i) => !i.read).map((i) => i.id);
      const restore = unreadView && local.length ? hide(local) : undefined;
      void act.markSide({ scope: within, order: within.order === "oldest" ? "oldest" : "date", side, anchor: item, maxId: reach.asOf ?? asOf.current }, local, restore, unhide, unreadView ? hideMarked() : undefined);
    },
    [srcRef, hiddenRef, act, hide, unhide, hideMarked, scope, markScope, unreadView, rank],
  );

  // The bound is taken when the reader is asked: the call it returns marks what the question was about, even if the
  // list is replaced with newer articles before they answer.
  const prepareMarkAll = useCallback((): (() => void) => {
    if (scope.view === "muted") return () => undefined;
    // The key and the button must not do nothing in silence.
    if (scope.typing) return () => announce(FINISH_SEARCH);
    // A list of lists (the Digest) is marked by one request for the whole scope and one for each loaded section that
    // is newer than it, all as one undo group; any other list is one request.
    const parts = srcRef.current.markAllParts?.();
    if (!parts) {
      const local = items.filter((i) => !i.read).map((i) => i.id);
      const maxId = asOf.current;
      return () => {
        const restore = unreadView && local.length ? hide(local) : undefined;
        void act.markAll(markScope, maxId, local, restore, unhide, unreadView ? hideMarked() : undefined);
      };
    }
    // No section has come back, so there is no bound: marking would take in articles the reader has not seen.
    if (parts.length === 0) return () => announce("Nothing to mark yet, no section has loaded");
    const requests = parts.map((part) => ({ scope: part.scope ?? markScope, maxId: part.asOf, local: part.cards.filter((i) => !i.read).map((i) => i.id) }));
    const all = [...new Set(requests.flatMap((r) => r.local))];
    return () => {
      const restore = unreadView && all.length ? hide(all) : undefined;
      void act.markAllIn(requests, restore, unhide, unreadView ? hideMarked() : undefined);
    };
  }, [act, hide, unhide, hideMarked, items, scope, markScope, unreadView, srcRef]);

  /**
   * A Digest heading's Mark section read: every unread article of that one section, up to the section's own bound (the
   * same request Mark all sends for it), as one undo group like Mark above and below.
   */
  const markSection = useCallback(
    (key: string) => {
      if (scope.view === "muted") return;
      const first = srcRef.current.digest?.sections.find((s) => s.key === key)?.cards[0];
      // A section that is not loaded has no bound: marking would take in articles the reader has not seen.
      if (!first) return announce("Nothing to mark yet, this section has not loaded");
      const reach = srcRef.current.rangeOf(first);
      if ("why" in reach) return announce(reach.why);
      const gone = hiddenRef.current;
      const local = reach.cards.filter((i) => !i.read && !gone.has(i.id)).map((i) => i.id);
      const restore = unreadView && local.length ? hide(local) : undefined;
      void act.markAllIn([{ scope: reach.scope ?? markScope, maxId: reach.asOf ?? asOf.current, local }], restore, unhide, unreadView ? hideMarked() : undefined);
    },
    [srcRef, hiddenRef, act, hide, unhide, hideMarked, scope.view, markScope, unreadView],
  );
  const digestView = useMemo(() => (src.digest ? { ...src.digest, markSection: mutedView ? undefined : markSection } : undefined), [src.digest, markSection, mutedView]);

  const menuActions: RowMenuActions = useMemo(
    () => ({
      toggleRead: (item) => void act.toggleRead(item, "key"),
      toggleStar: (item) => void act.toggleStar(item, true),
      markAbove: (item) => range(item, "above"),
      markBelow: (item) => range(item, "below"),
      openOriginal: (item) => void openOriginalAndRecord(item),
      copyLink: (item) => void copyLink(item.url),
      share: (item) => void shareAndRecord(item),
      muteSimilar: (item) => openFilterEditor({ mode: "create", seed: similarSeed(item, feedByIdRef.current.get(item.feed_id)?.title) }),
      restore: restoreRow,
      editRule: (item) => item.muted_by && openFilterEditor({ mode: "edit", id: item.muted_by }),
      manageFeed: (item) => (feedByIdRef.current.has(item.feed_id) ? openFeedEditor(item.feed_id) : toast("This feed no longer exists.", "error")),
      noRange: rank || !!scope.typing,
    }),
    [act, range, restoreRow, feedByIdRef, rank, scope.typing],
  );

  // ---- pull to refresh ---------------------------------------------------

  const [holding, setHolding] = useState(false);
  const startRefresh = useCallback(() => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      announce(CANT_REFRESH_OFFLINE);
      return;
    }
    setHolding(true);
    refreshAll.mutate();
  }, [refreshAll]);
  // A cursor from before a server upgrade (or one for another ordering) is refused with 400 bad_cursor on a later
  // page: start the list over instead of leaving "Couldn't load more" that can never succeed. At most twice.
  const restarts = useRef(0);
  useEffect(() => {
    if (!src.loadMoreFailed) return;
    const e = src.error;
    if (!(e instanceof ApiError) || e.status !== 400 || e.code !== "bad_cursor" || restarts.current >= 2) return;
    restarts.current++;
    announce(scope.q ? "Search restarted" : "List restarted");
    void startOver();
  }, [src.loadMoreFailed, src.error, scope, startOver]);

  const pull = usePullToRefresh(parentRef, { enabled: !scope.q, onRefresh: startRefresh });
  // Hold the spinner until the run has finished (or a second after the request settles with nothing running).
  useEffect(() => {
    if (!holding || refreshing) return;
    const h = setTimeout(() => setHolding(false), 1000);
    return () => clearTimeout(h);
  }, [holding, refreshing]);

  // ---- first-run peek ----------------------------------------------------

  const firstItemId = items[0]?.id;
  const [peekOn, setPeekOn] = useState(false);
  const [caption, setCaption] = useState(false);
  useEffect(() => {
    // The swipe tip shows on rows; a page layout has none.
    if (dp.peekSeen || peekOn || !firstItemId || cols > 1 || Page || !mediaMatches(TOUCH_QUERY)) return;
    setPeekOn(true);
    setCaption(true);
  }, [dp.peekSeen, peekOn, firstItemId, cols, Page]);
  useEffect(() => {
    if (!caption || peekOn) return;
    const h = setTimeout(() => setCaption(false), 4000);
    return () => clearTimeout(h);
  }, [caption, peekOn]);
  useEffect(() => {
    // The layout changed under a running tip (several columns, or a page layout): its rows never swipe now, so
    // nothing would end the tip. Clear it without marking it seen, so it can still show later.
    if (!(cols > 1 || Page)) return;
    setPeekOn(false);
    setCaption(false);
  }, [cols, Page]);
  const endPeek = useCallback(() => {
    setPeekOn(false);
    updateDevicePrefs({ peekSeen: true });
  }, []);

  // A page layout has no swipe, so on a finger-only device its stories show a Star and the long press is taught once, by a
  // caption over the foot of the list (it takes no room, so nothing moves). Shown the first time such a page has stories,
  // then remembered at once, so it never comes back on its own (Settings, Appearance, Show swipe tips again, re-arms it).
  const fingerOnly = useFingerOnly();
  const [pageTip, setPageTip] = useState(false);
  const hasStories = !!firstItemId;
  useEffect(() => {
    if (dp.pageTipSeen || pageTip || !Page || !hasStories || !fingerOnly) return;
    setPageTip(true);
    updateDevicePrefs({ pageTipSeen: true });
  }, [dp.pageTipSeen, pageTip, Page, hasStories, fingerOnly]);
  useEffect(() => {
    if (!pageTip) return;
    const h = setTimeout(() => setPageTip(false), PAGE_TIP_MS);
    return () => clearTimeout(h);
  }, [pageTip]);

  // ---- render ------------------------------------------------------------

  // Items the list already holds are not "new" to it, whatever fetched them (a later load, another route).
  const pendingNew = pendingFor(pendingByFeed, scope, boot.data?.feeds ?? [], boot.data?.folders ?? [], {
    ids: loadedIdSet,
    pendingIds,
    // An Unread list does not count an arrival read since (Mark all, another device).
    read: scope.view === "unread" ? readArrivals : undefined,
  });
  /**
   * The arrivals a reload of this list covers are no longer pending: what `taken` (the pending counts and ids when the
   * reload began) held for the lists `lists` (the list itself, or a Digest's sections). Arrivals that came in during
   * the reload keep counting.
   */
  const clearPendingFor = (lists: readonly Pick<Scope, "feed" | "folder">[], taken: { counts: Record<string, number>; ids: Record<string, string[]> }) =>
    liveStore.set((s) => {
      const feeds = boot.data?.feeds ?? [];
      const folders = boot.data?.folders ?? [];
      const covered = lists.map((l) => ({ view: scope.view, ...(l.feed ? { feed: l.feed } : {}), ...(l.folder ? { folder: l.folder } : {}) }));
      const left = covered.reduce((acc, sc) => clearPending(acc, sc, feeds, folders), taken.counts);
      const feedsCleared = Object.keys(taken.counts).filter((k) => !(k in left));
      if (feedsCleared.length === 0) return s;
      const pendingByFeed = { ...s.pendingByFeed };
      const pendingIds = { ...s.pendingIds };
      for (const k of feedsCleared) {
        const rest = (pendingByFeed[k] ?? 0) - (taken.counts[k] ?? 0);
        if (rest > 0) pendingByFeed[k] = rest;
        else delete pendingByFeed[k];
        const took = new Set(taken.ids[k] ?? []);
        const ids = (pendingIds[k] ?? []).filter((id) => !took.has(id));
        if (ids.length > 0 && rest > 0) pendingIds[k] = ids;
        else delete pendingIds[k];
      }
      return { ...s, pendingByFeed, pendingIds };
    });
  // What arrives while the list is open (useNewArrivals.ts). Where the reader is, and what they hold, is the list's to say.
  const arrivedByFeed = useStoreSelector(liveStore, (s) => s.arrivals);
  const arrivedHere = arrivedIn(arrivedByFeed, scope, boot.data?.feeds ?? [], boot.data?.folders ?? []);
  const atTop = () => (parentRef.current?.scrollTop ?? 0) < 8 && !place.holding();
  const heldNow = () => rowRestsOpen() || !!document.querySelector('[role="dialog"],[role="menu"]');
  const arrivals = useNewArrivals({
    key,
    scope,
    src,
    scroller: parentRef,
    loadedIds: loadedIdSet,
    pending: pendingNew,
    arrived: arrivedHere,
    empty: items.length === 0,
    open: !!activeId,
    hold: `${selected ?? ""}|${leaving.size}`,
    idle: () => !!parentRef.current && atTop() && !activeId && leaving.size === 0,
    // A row left open by a swipe, a menu or a dialog, a row with the focus or the selection. A phone with only a finger
    // keeps the selection of the row it last opened, and the focus the list gave back: nobody is holding those. Focus on
    // the list itself holds no row.
    inHand: () => {
      if (heldNow()) return true;
      const el = parentRef.current;
      const f = document.activeElement;
      const onRow = !!el && f !== el && el.contains(f);
      return fingerOnly ? onRow && f !== givenFocus.current : (!!selected && loadedIdSet.has(selected)) || onRow;
    },
    held: heldNow,
    atTop,
    readerCard: () => {
      const el = parentRef.current;
      if (!el) return undefined;
      if (Page) {
        // The stories the last look at the page found in view; measured here only before there is one.
        const seen = pageLook.current?.inView;
        return seen ? (src.cards.find((c) => seen.has(c.id)) ?? src.cards[0]) : newestInView(el, src.cards);
      }
      const from = el.scrollTop < 8 ? 0 : (virtualizer.getVirtualItemForOffset(el.scrollTop + 1)?.index ?? 0);
      for (let i = from; i < rows.length; i++) {
        const r = rows[i]!;
        if (r.kind === "item") return r.item;
        if (r.kind === "group") return r.items[0];
      }
      return undefined;
    },
    startFresh: () => {
      const el = parentRef.current;
      // Focus on a row that is about to give way stays with the list.
      if (el && el !== document.activeElement && el.contains(document.activeElement)) focusFromScript(el, { preventScroll: true });
      const { marked } = memoryFor(key);
      memory.delete(key);
      memoryFor(key).marked = marked;
      sentByScroll.current = memoryFor(key).sentByScroll;
      seenIds.current = memoryFor(key).seenByScroll;
      asOf.current = undefined;
      place.forget();
      // A page's stories are judged afresh: nothing of the old ones is kept still under the reader, or counted as passed.
      lookFrom(null);
      pagePassed.current.clear();
      // The new start can be from before the last marks: what is read in an Unread list by now is left out of it.
      setHidden(new Set(unreadView ? src.cards.filter((i) => i.read).map((i) => i.id) : []));
      setLeaving(new Set());
    },
    scrollToStart: (smooth) => {
      place.forget();
      // Rows: through the virtualizer, which corrects the offset as unmeasured rows above come into view (a smooth
      // scroll around it can be cut short by those corrections). A page layout has no virtual rows.
      if (Page) parentRef.current?.scrollTo({ top: 0, behavior: smooth && !prefersReducedMotion() ? "smooth" : "auto" });
      else virtualizer.scrollToOffset(0);
    },
    covered: (taken, lists) => clearPendingFor(lists, taken),
  });
  useLayoutEffect(() => {
    freed.current = arrivals.freed;
  }, [arrivals.freed]);
  // An empty list has nothing to hold in place, wherever its reader is: it reads itself again when feeds it covers bring
  // in articles. A burst of feeds finishing is one read. What was seen is kept in the live state, so a pane that was away
  // and comes back still reads.
  const settledEmpty = items.length === 0 && !src.pending && !src.error;
  // An empty feed list on Unread may be a feed that was never fetched: a look at All and at Muted tells (#999). On All the
  // list leaves out muted articles, so it is looked at the same way. The look is never narrowed by the length picked, so
  // it answers for the feed; after a search or on New an empty list is about something else.
  const probeOn = !scope.q && !scope.after && (scope.view === "all" || (scope.view === "unread" && pendingNew === 0));
  const feedEmpty = useFeedEmpty(scope.feed, currentAsOf, settledEmpty && probeOn, scope.view === "all" && !scope.length);
  const [fetching, setFetching] = useState(false);
  const emptyNow = useRef(false);
  emptyNow.current = settledEmpty;
  const { fill } = arrivals;
  const feedsKnown = !!boot.data;
  useEffect(() => {
    // The sum falls when a feed it counted leaves (deleted, or moved out of the folder): the mark follows it down, so
    // the next arrival is still above it.
    if (feedsKnown) liveStore.set((s) => ((s.arrivalsHandled[key] ?? 0) > arrivedHere ? { ...s, arrivalsHandled: { ...s.arrivalsHandled, [key]: arrivedHere } } : s));
    if (!settledEmpty) {
      // Loaded with articles (or still loading): what has arrived so far is not owed a read.
      if (!src.pending && !src.error) liveStore.set((s) => ((s.arrivalsHandled[key] ?? 0) >= arrivedHere ? s : { ...s, arrivalsHandled: { ...s.arrivalsHandled, [key]: arrivedHere } }));
      return;
    }
    if (arrivedHere <= (liveStore.get().arrivalsHandled[key] ?? 0)) return;
    const h = setTimeout(() => {
      if (emptyNow.current) void fill();
    }, EMPTY_RELOAD_MS);
    return () => clearTimeout(h);
  }, [arrivedHere, key, settledEmpty, src.pending, src.error, fill, feedsKnown]);

  // Row callbacks take the item as an argument, so they stay the same function between renders and the
  // memoized rows below skip renders that did not change them.
  const onLeading = swipeRead;
  // Starring a muted article un-mutes it (the server clears the mute), so its row leaves the Muted list.
  const starRow = useCallback(
    (item: Card, undoable: boolean) => {
      const leaves = mutedView && !item.starred;
      void act.toggleStar(item, undoable).then((ok) => {
        if (ok && leaves) hide([item.id]);
      });
    },
    [act, hide, mutedView],
  );
  const onTrailing = useCallback((item: Card) => starRow(item, true), [starRow]);
  const onStar = useCallback((item: Card) => starRow(item, false), [starRow]);
  const onMore = useCallback((item: Card) => openRowMenu(item.id), []);
  // Rows are drawn only where the layout has them; a page layout draws the list itself.
  const Row = layout.Row;
  const renderRow = (item: Card, swipe: boolean, peek: boolean) =>
    Row ? (
    <ListRow
      key={item.id}
      item={item}
      feed={feedById.get(item.feed_id)}
      Row={Row}
      scope={scope}
      swipe={swipe}
      peek={peek}
      selected={item.id === selected}
      tabStop={item.id === tabStopId}
      showThumb={dp.listImages}
      showMuted={mutedView}
      actions={menuActions}
      onOpen={openItem}
      onLeading={onLeading}
      onTrailing={onTrailing}
      onStar={onStar}
      onMore={onMore}
      onPeekEnd={endPeek}
    />
    ) : null;

  const moreFailed = src.loadMoreFailed ? (
    <div role="alert" className="flex items-center justify-center gap-2 px-4 py-3 text-sm text-fg2">
      <span>Couldn&apos;t load more.</span>
      <Button variant="ghost" onClick={() => askForMore(src)}>
        Try again
      </Button>
    </div>
  ) : null;
  // Whether the length picked is why the list is empty is not known before the feed has been looked at.
  const lookingAtFeed = !!scope.length && feedEmpty === undefined;
  const skeleton = (
    <Skeleton
      label="Loading"
      rows={layout.grid ? 6 : 7}
      row={layout.Skeleton}
      className={layout.grid ? "grid grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-3 p-3" : undefined}
    />
  );
  const body = (() => {
    if (skeletonPhase === "blank") return null;
    if (skeletonPhase === "skeleton") return skeleton;
    // Only a failed first load replaces the list; a failed later page keeps it (and the scroll position).
    if (src.error != null && !src.hasData) {
      const error = src.error;
      // A search the server calls too broad says so in its own words; asking again would not help.
      const broad = tooBroadMessage(error);
      if (broad) return <EmptyState title="That search is too broad" why={broad} action={null} />;
      // Only a failed connection is "couldn't reach the server"; any other answer (a 400, a 5xx) is the server's.
      const unreachable = !(error instanceof ApiError) || error.status === 0;
      const refused = error instanceof ApiError && error.status === 400;
      return (
        <EmptyState
          role="alert"
          title="Couldn't load articles"
          why={refused ? "Kipple no longer recognises this place in the list." : `${errorMessage(error)}${unreachable ? " Your place in the list is saved." : ""}`}
          // A refused request (400) repeats the same refusal: start the list from its first page instead.
          action={refused ? <Button onClick={() => void startOver()}>Start over</Button> : <Button onClick={src.retry}>Try again</Button>}
        />
      );
    }
    if (Page ? nothingShown : rows.length === 0) {
      if (boot.data && visibleFeeds(boot.data.feeds).length === 0 && !scope.q) {
        return (
          <FirstRun onAdd={() => setFirstAdd(true)} onImport={() => navigate("/feeds", { state: { open: "import" } })} />
        );
      }
      if (lookingAtFeed) return <OnceSlow>{skeleton}</OnceSlow>;
      const failing = scope.feed ? feedById.get(scope.feed) : undefined;
      const c = emptyCopy(
        scope,
        pendingNew,
        failing,
        scope.folder ? feedsInFolder(scope.folder, boot.data?.feeds ?? [], boot.data?.folders ?? []).length : undefined,
        { feedEmpty, filling: arrivals.filling },
      );
      return (
        <EmptyState
          title={c.title}
          why={c.body}
          action={
            <>
              {c.next === "all" ? (
                <Link to={listTo({ ...scope, view: "all" })} replace className="text-sm text-link underline underline-offset-2">
                  Show all articles
                </Link>
              ) : null}
              {c.next === "length" ? (
                <Link to={listTo({ ...scope, length: undefined })} replace className="text-sm text-link underline underline-offset-2">
                  Show any length
                </Link>
              ) : null}
              {c.next === "add" ? (
                <Button onClick={() => navigate("/feeds", { state: { open: "add" } })}>Add a feed</Button>
              ) : null}
              {c.next === "refresh" && failing ? (
                <Button
                  aria-disabled={fetching || undefined}
                  onClick={() => {
                    setFetching(true);
                    void refreshNow(qc, failing).finally(() => setFetching(false));
                  }}
                >
                  Refresh now
                </Button>
              ) : null}
              {c.health && failing ? <FeedRepair feed={failing} /> : null}
              {scope.view === "muted" && !scope.q && !scope.length ? (
                <Link to="/settings/filters" className="text-sm text-link underline underline-offset-2">
                  Add a filter in Settings
                </Link>
              ) : null}
            </>
          }
        />
      );
    }
    if (Page) {
      return (
        <>
          <div data-page-box="" className={listColumn(layout)}>
            <Page items={src.cards} scope={scope} more={src.more} width={width} selectedId={selected} tabStopId={shown(focusId, src.cards)} onOpen={openItem} actions={menuActions} digest={digestView} />
          </div>
          <div ref={setPageEnd} aria-hidden="true" className="h-px" />
          {src.loadingMore ? (
            <p className="py-3 text-center text-sm text-fg2" role="status">
              Loading more
            </p>
          ) : null}
          {moreFailed}
        </>
      );
    }
    return (
      <>
      <div className={listColumn(layout)} style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}>
        {virtualItems.map((v) => {
          const r = rows[v.index];
          if (!r) return null;
          return (
            <div
              key={v.key}
              data-index={v.index}
              ref={virtualizer.measureElement}
              style={{ position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${v.start - noteH}px)` }}
            >
              <div className="kp-row" data-leaving={r.kind === "item" && leaving.has(r.item.id) ? "true" : undefined}>
              {r.kind === "header" ? (
                <h2 className="sticky top-0 z-[1] border-b border-line bg-bg px-4 py-2 text-xs font-semibold tracking-wide text-fg2 uppercase">
                  {r.label}
                </h2>
              ) : r.kind === "group" ? (
                <div className="grid gap-[var(--block-gap)] px-4 py-[calc(var(--block-gap)/2)]" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
                  {r.items.map((item) => renderRow(item, false, false))}
                </div>
              ) : layout.grid ? (
                <div className="px-4 py-[calc(var(--block-gap)/2)]">{renderRow(r.item, true, peekOn && r.item.id === firstItemId)}</div>
              ) : (
                renderRow(r.item, true, peekOn && r.item.id === firstItemId)
              )}
              </div>
            </div>
          );
        })}
        {src.loadingMore ? (
          <p className="absolute bottom-0 w-full py-3 text-center text-sm text-fg2" role="status">
            Loading more
          </p>
        ) : null}
      </div>
      {moreFailed}
      {!src.more && !src.loadingMore && !src.loadMoreFailed && !src.pending && src.cards.length > 0 ? (
        <p data-testid="list-end" className="px-4 py-6 text-center text-sm text-fg2">
          {endCopy(scope)}
        </p>
      ) : null}
      </>
    );
  })();

  const reduced = prefersReducedMotion();
  const pullOffset = holding ? 56 : pull.distance;
  const pullLabel = holding || refreshing ? "Refreshing" : pull.armed ? "Release to refresh" : "Pull to refresh";
  const showPull = holding || pull.distance >= 16;
  // The pull-to-refresh offset moves every story without anything scrolling: once it lets go, the next look starts from
  // where the stories are now (what was passed stays passed), not from where the offset held them.
  const pulled = pullOffset > 0 && !reduced;
  useLayoutEffect(() => {
    const el = parentRef.current;
    if (pulled || !Page || !el || !pageLook.current || place.holding()) return;
    lookFrom(firstLook(measurePage(el)));
  }, [pulled, Page, place, lookFrom]);
  // Known to have nothing (not merely still loading): a search with no results has nothing to save or mark.
  const empty = !src.pending && nothingShown && !(src.error != null && !src.hasData);
  const failedText = !src.pending && src.error != null && !src.hasData ? (tooBroadMessage(src.error) ?? errorMessage(src.error)) : null;
  // Each feed is judged by the new articles waiting from it, the way the list counts them (one rule with the feed's empty list).
  const feeds = boot.data?.feeds;
  const folders = boot.data?.folders;
  const loaded = !src.pending && !(src.error != null && !src.hasData);
  const { view, feed: scopeFeed, folder: scopeFolder, q: scopeQ, order: scopeOrder, length: scopeLength } = scope;
  const noteFeeds = useMemo(() => {
    const noteScope: Scope = { view, feed: scopeFeed, folder: scopeFolder, q: scopeQ, order: scopeOrder, length: scopeLength };
    const pendingOf = (id: string) => pendingFor(pendingByFeed, { ...noteScope, feed: id, folder: undefined }, feeds ?? [], folders ?? [], { ids: loadedIdSet, pendingIds });
return failureNoteFeeds({ scope: noteScope, pendingOf, feeds, folders, loaded, empty });
  }, [view, scopeFeed, scopeFolder, scopeQ, scopeOrder, scopeLength, pendingByFeed, pendingIds, loadedIdSet, feeds, folders, loaded, empty]);
  // The note's height, for the virtualizer: it measures again if the note resizes (a wider or narrower window).
  const noted = noteFeeds.length > 0;
  useLayoutEffect(() => {
    const el = noteBoxRef.current;
    if (!noted || !el) return setNoteH(0);
    const measure = () => setNoteH(el.offsetHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [noted]);
  const controlsRef = useLatestRef(onControls);
  const stopRef = useLatestRef(tabStopId);
  const focusStop = useCallback(() => {
    const id = stopRef.current;
    if (id) focusRow(parentRef.current, id);
    return !!id && !!parentRef.current?.contains(document.activeElement);
  }, [stopRef]);
  useEffect(() => {
    controlsRef.current?.({ prepareMarkAll, count: items.length, unread: items.filter((i) => !i.read).length, more: src.more, fallback, empty, error: failedText, focusStop, toTop: arrivals.toTop, arrivals: arrivals.status });
  }, [prepareMarkAll, items, src.more, fallback, empty, failedText, focusStop, arrivals.toTop, arrivals.status]);
  // A header outside the list must not keep acting on a list that is gone (a list remounted under the same scope).
  useEffect(() => () => controlsRef.current?.(null), [controlsRef]);

  return (
    <section aria-label="Articles" className="flex h-full min-h-0 flex-col">
      {fallback ? (
        <p role="status" data-testid="fallback-banner" className="border-b border-line bg-surface px-4 py-2 text-sm text-fg2">
          No exact matches: showing partial matches
        </p>
      ) : null}
      {caption ? (
        <div role="status" className="mx-3 mb-1 flex items-center gap-2 rounded-xl border border-line bg-surface px-3 py-2 text-sm text-fg">
          <span className="flex-1">Swipe a row right to mark it read or unread, left to star it or see more.</span>
          <button
            type="button"
            aria-label="Dismiss tip"
            className="hit inline-flex items-center justify-center rounded-md"
            onClick={() => {
              setCaption(false);
              if (peekOn) endPeek();
            }}
          >
            <Icon of={X} />
          </button>
        </div>
      ) : null}
      <div className="relative min-h-0 flex-1">
        {pageTip ? (
          <div role="status" data-testid="page-tip" className="absolute inset-x-3 bottom-3 z-20 flex items-center gap-2 rounded-xl border border-line bg-surface px-3 py-2 text-sm text-fg shadow-sm">
            <span className="flex-1">Press and hold a story for more actions.</span>
            <button type="button" aria-label="Dismiss tip" className="hit inline-flex items-center justify-center rounded-md" onClick={() => setPageTip(false)}>
              <Icon of={X} />
            </button>
          </div>
        ) : null}
        <div
          // For the eye: a refresh is told of once, by the shared live region (useRefreshAll).
          aria-hidden="true"
          data-testid="pull-indicator"
          // Opaque: it sits over the top of the list, and rows that have not moved down under it (Reduce Motion) must not show through.
          className="pointer-events-none absolute inset-x-0 top-0 z-10 flex justify-center bg-bg text-fg2"
          style={{ height: reduced ? undefined : pullOffset, overflow: "hidden", display: showPull ? undefined : "none" }}
        >
          <div className="flex items-center gap-2 self-end pb-2 text-xs font-medium">
            <RefreshCw className={holding || refreshing ? "size-4 animate-spin" : "size-4"} aria-hidden="true" style={pull.armed ? { transform: "rotate(180deg)" } : undefined} />
            {pullLabel}
          </div>
        </div>
        <div
          ref={parentRef}
          data-testid="list-scroll"
          data-layout={layout.id}
          aria-busy={src.pending || src.loadingMore || lookingAtFeed}
          // The scroll position moves only when something here scrolls it. The virtualizer makes up for a row above the
          // screen that changes height, and a page layout for a story that does (pageSeen.ts): the browser's scroll
          // anchoring would make up for it a second time, and pass for a scroll of the reader's.
          data-list-scroller
          // The gutter is always reserved (classic scrollbars): the scroller is the layouts' @container, so its content
          // width must not depend on its height. A picture dropped or restored changes the height, which would show or
          // hide a scrollbar, move the width across a breakpoint and flip the picture again.
          // Positioned, so what a layout places absolutely (its hidden headings) scrolls in it, not in the app's frame.
          className="relative @container h-full overflow-y-auto overscroll-y-contain [overflow-anchor:none] [scrollbar-gutter:stable]"
          tabIndex={-1}
          onKeyDownCapture={onRowKey}
          onFocus={onListFocus}
        >
          {/* Room at the end the size of a toast, always there (a room that came and went with the toast would move the
              list under the reader), so the last row can be scrolled out from under the undo toast; more while the offline notice shows (data-pill). */}
          <div
            ref={contentRef}
            className="pb-20 [[data-pill]_&]:pb-40"
            style={
              pulled
                ? { transform: `translateY(${pullOffset}px)`, transition: pull.dragging ? "none" : "transform 200ms cubic-bezier(0.2, 0, 0, 1)" }
                : undefined
            }
          >
            {/* The first thing in the scrolling content, so it scrolls away; the virtualizer is told its height (`scrollMargin`). */}
            {noteFeeds.length > 0 ? (
              <div ref={noteBoxRef} className="pb-2">
                <FeedFailureNote failing={noteFeeds} inFolder={!scope.feed} />
              </div>
            ) : null}
            <OneFeed value={isOneFeed(scope)}>{body}</OneFeed>
          </div>
        </div>
      </div>
      {/* Owned here, not by FirstRun: the first feed ends FirstRun, and its "Feed added" step must outlive that. */}
      {firstAdd ? <AddFeedDialog onClose={() => setFirstAdd(false)} /> : null}
    </section>
  );
}

interface ListRowProps {
  item: Card;
  feed: Feed | undefined;
  Row: ComponentType<RowProps>;
  scope: Scope;
  swipe: boolean;
  peek: boolean;
  selected: boolean;
  /** This row's controls are the list's one Tab stop (rowTabStop.ts). */
  tabStop: boolean;
  showThumb: boolean;
  /** The Muted list: each row says which filter muted it, with Restore and Edit rule. */
  showMuted: boolean;
  actions: RowMenuActions;
  onOpen: (item: Card) => void;
  onLeading: (item: Card) => void;
  onTrailing: (item: Card) => void;
  onStar: (item: Card) => void;
  onMore: (item: Card) => void;
  onPeekEnd: () => void;
}

/** One list row. Memoized: run progress, fetch ticks and unrelated selection changes leave it alone. */
const ListRow = memo(function ListRow(p: ListRowProps) {
  const { item } = p;
  const row = (
    <SwipeRow
      item={item}
      enabled={p.swipe}
      onLeading={() => p.onLeading(item)}
      onTrailing={() => p.onTrailing(item)}
      onStarButton={() => p.onStar(item)}
      onMore={() => p.onMore(item)}
      onLongPress={() => p.onMore(item)}
      peek={p.peek}
      onPeekEnd={p.onPeekEnd}
    >
      <p.Row
        item={item}
        feed={p.feed}
        selected={p.selected}
        to={articleTo(item.id, p.scope)}
        onOpen={p.onOpen}
        onToggleStar={p.onStar}
        actions={p.actions}
        showThumb={p.showThumb}
        swipe={p.swipe}
      />
    </SwipeRow>
  );
  return (
    <RowTabStop.Provider value={p.tabStop}>
      {row}
      {p.showMuted ? <MutedStrip item={item} onRestore={() => p.actions.restore(item)} onEditRule={() => p.actions.editRule(item)} /> : null}
    </RowTabStop.Provider>
  );
});

/** The last row the visible window and its overscan reach, which decides when the next page loads: not the Tab stop
 * row keepMounted adds, which can be far below. */
export function windowReach(range: { endIndex: number } | null | undefined, count: number): number {
  return range ? Math.min(count - 1, range.endIndex + OVERSCAN) : 0;
}
