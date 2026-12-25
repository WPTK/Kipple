import { useDocumentTitle } from "@/lib/useDocumentTitle";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement, type ReactNode, type RefObject } from "react";
import { useQueryClient, type InfiniteData } from "@tanstack/react-query";
import { Link, Navigate, useMatch, useNavigate, useSearchParams } from "react-router";
import { ArrowDownWideNarrow, ArrowUpNarrowWide, ChevronLeft, ChevronRight, RefreshCw, Timer, Undo2, X } from "lucide-react";
import { MarkAllIcon, MoreIcon, markAllLabel, markAllReach } from "@/lib/itemActionTable";
import { useMarkAllConfirm } from "./MarkAllConfirm";
import { FeedMenuItems, useFeedMenu } from "./feeds/feedMenu";
import { errorMessage } from "@/api/client";
import { SECTION_SUFFIX, keys, scopeKey, useBootstrap, useFolderTree, useInList } from "@/api/queries";
import { PATH_SEP, feedOrder, folderTree, parentPath, subtreeFeeds } from "@/lib/folderTree";
import { useRefreshAll, useRefreshing } from "@/api/refresh";
import type { Bootstrap, ItemsPage, Scope, View } from "@/api/types";
import { useSearchHighlight } from "@/lib/useHighlights";
import { LIST_COLUMN, pageOf, useListContext, useResolvedLayout, useSetListOverride } from "@/layouts";
import {
  DEFAULT_DEVICE_PREFS,
  LIST_WIDTH_MAX,
  LIST_WIDTH_MIN,
  ORDER_LABELS,
  inheritedList,
  overrideTarget,
  resolveList,
  orderLockReason,
  resolveOrder,
  updateDevicePrefs,
  useDevicePrefs,
  type OrderPref,
} from "@/lib/devicePrefs";
import { READING_LENGTH_LABELS } from "@/lib/readingLength";
import { announce } from "@/shell/toasts";
import { ResizeHandle } from "@/ui/ResizeHandle";
import { NARROW_QUERY, ROOMY_QUERY, useMedia, useShort, useWide } from "@/lib/useMedia";
import { listLimit, useColumnNeeds, useRemPx, useViewportWidth, useWidth, wantedListWidth } from "@/lib/useWidth";
import { DESTINATIONS, LISTS } from "@/lib/destinations";
import { NEW_VIEW, listTo, newTo, scopeFromList, scopeFromSearch } from "@/lib/routes";
import { useCatchupVisit, visitStore, type VisitState } from "@/lib/catchup";
import { showingPlaceList } from "@/lib/listPlace";
import { useStore } from "@/lib/store";
import { NOTHING_TO_UNDO, undoLast, undoStore } from "@/lib/undo";
import { Button, buttonVariants } from "@/ui/button";
import { chipCls, inputCls } from "@/ui/kit";
import { cn } from "@/lib/cn";
import { visibleFeeds } from "@/lib/visibleFeeds";
import { ArticlePane } from "./ArticlePane";
import { LayoutMenu } from "./LayoutMenu";
import { LengthMenu } from "./LengthMenu";
import { ReadingMenu } from "./AppearanceControls";
import { EmptyState } from "@/ui/EmptyState";
import { TitleRow } from "@/ui/TitleRow";
import { NotFoundBlock } from "@/ui/NotFoundBlock";
import { FINISH_SEARCH, ListPane, type ListControls } from "./ListPane";
import { DropdownMenu } from "@/ui/menu";
import { Icon } from "@/ui/Icon";
import { focusFromScript } from "@/lib/lastInput";

// The Show pills are the whole-library lists of the destinations table; Muted is added only while it has something.
const VIEWS: { view: View; label: string }[] = LISTS.filter((d) => d.id !== "muted").map((d) => ({ view: d.id as View, label: d.pill }));

/** The list's title, and for a subfolder the path of the folders above it ("Tech › Apple" above "Mac"). */
function useScopeTitle(scope: Scope): { title: string; above: string } {
  const boot = useBootstrap();
  const tree = useFolderTree();
  if (scope.after) return { title: "New", above: "" };
  if (scope.q) return { title: `Results for ${scope.q.trim()}`, above: "" };
  if (scope.feed) return { title: boot.data?.feeds.find((f) => f.id === scope.feed)?.title ?? "Feed", above: "" };
  if (scope.folder) return { title: tree.byId.get(scope.folder)?.name ?? "Folder", above: tree.byId.has(scope.folder) ? parentPath(tree, scope.folder) : "" };
  return { title: DESTINATIONS[scope.view].label, above: "" };
}

/** Feeds (or folders, on a folder list) in sidebar order, and the neighbours of the current one. */
function useNeighbours(scope: Scope): { prev?: Scope; next?: Scope; prevName?: string; nextName?: string } {
  const boot = useBootstrap();
  return useMemo(() => {
    const d = boot.data;
    if (!d) return {};
    const kind = scope.feed ? "feed" : scope.folder ? "folder" : null;
    if (!kind) return {};
    // The sidebar's order: its feeds, and only the folders it shows (those with a feed somewhere inside).
    const feeds = visibleFeeds(d.feeds);
    const tree = folderTree(d.folders);
    const own = new Map<string, string[]>();
    for (const f of feeds) {
      const list = own.get(f.folder_id);
      if (list) list.push(f.id);
      else own.set(f.folder_id, [f.id]);
    }
    const feedsOf = (id: string) => own.get(id) ?? [];
    const inside = kind === "folder" ? subtreeFeeds(tree, feedsOf) : null;
    const order = inside ? tree.preorder.filter((id) => (inside.get(id)?.length ?? 0) > 0) : feedOrder(tree, feedsOf);
    const at = order.indexOf((kind === "feed" ? scope.feed : scope.folder) as string);
    // The neighbour keeps this list's view and reading-time filter.
    const to = (id: string | undefined): Scope | undefined => (id ? { view: scope.view, [kind]: id, ...(scope.length ? { length: scope.length } : {}) } : undefined);
    const nameOf = (id: string | undefined) => (id ? (kind === "feed" ? d.feeds.find((f) => f.id === id)?.title : d.folders.find((f) => f.id === id)?.name) : undefined);
    return at < 0 ? {} : { prev: to(order[at - 1]), next: to(order[at + 1]), prevName: nameOf(order[at - 1]), nextName: nameOf(order[at + 1]) };
  }, [boot.data, scope.feed, scope.folder, scope.view, scope.length]);
}

/**
 * Unread articles in a list, from the live counts: the whole library, a feed or a folder. Null where the counts do not
 * say (a search, a reading-time filter, Starred or Muted), so Mark all as read stays on there.
 */
export function scopeUnread(scope: Scope, boot: Bootstrap | undefined): number | null {
  if (!boot || scope.q || scope.length || scope.after || scope.view === "starred" || scope.view === "muted") return null;
  if (scope.feed) return boot.feeds.find((f) => f.id === scope.feed)?.unread ?? null;
  if (scope.folder) return boot.folders.find((f) => f.id === scope.folder)?.unread ?? null;
  return boot.counts.unread;
}

/** Why Mark all as read is off in a list with nothing unread. */
const NOTHING_UNREAD = "Nothing unread here";

/** What describes the list title's button: how many articles wait above the reader, and where a press goes. */
const ARRIVALS_ID = "list-arrivals";
const TOP_HINT_ID = "list-top-hint";

function ScopeHeader({ scope, controls, beside }: { scope: Scope; controls?: ListControls; beside?: boolean }) {
  const { title, above } = useScopeTitle(scope);
  const refresh = useRefreshAll();
  const refreshing = useRefreshing();
  const dp = useDevicePrefs();
  const navigate = useNavigate();
  const { canUndo } = useStore(undoStore);
  const wide = useWide();
  const { prev, next, prevName, nextName } = useNeighbours(scope);
  const { layout, ctx } = useResolvedLayout(scope);
  const setListOverride = useSetListOverride();
  const oldest = scope.order === "oldest";
  // Where a press on the title goes: the start of the list, in its order.
  const topHint = scope.q ? "Go to the top of the list" : oldest ? "Go to the oldest articles" : "Go to the newest articles";
  const orderWhy = orderLockReason(layout.id);
  // The order is the list's resolved one (readerScope). On a feed or folder list the toggle sets that list's own order,
  // and dropping back to what it would inherit clears its override; elsewhere it sets the device default.
  const toggleOrder = () => {
    const order: OrderPref = oldest ? "newest" : "oldest";
    const target = overrideTarget(ctx);
    if (!target) updateDevicePrefs({ order });
    else setListOverride(target.kind, target.id, "order", order === inheritedList(dp, ctx, "order").value ? null : order);
    announce(`${ORDER_LABELS[order]}${target ? ` in this ${target.kind}` : ""}`);
  };
  const go = (s: Scope | undefined) => s && navigate(listTo(s));
  const noun = scope.feed ? "feed" : "folder";
  const boot = useBootstrap();
  const mutedCount = boot.data?.counts.muted ?? 0;
  // The Muted pill appears when there is something muted, or when you are in it.
  const views = scope.view === "muted" || mutedCount > 0 ? [...VIEWS, { view: "muted" as View, label: DESTINATIONS.muted.pill }] : VIEWS;
  // New is the whole library's page, so it is a pill only there (not on a feed or a folder), and the other pills leave it.
  const plain: Scope = { ...scope, after: undefined };
  const pillList = [
    ...(scope.feed || scope.folder || scope.q ? [] : [{ id: NEW_VIEW as string, label: "New", to: newTo(scope), active: !!scope.after }]),
    ...views.map((v) => ({ id: v.view as string, label: v.label, to: listTo({ ...plain, view: v.view }), active: !scope.after && v.view === scope.view })),
  ];
  // The New page has its own count: what the visit found after its mark.
  const visit = useStore(visitStore);
  const newCount = scope.after && visit?.mark === scope.after ? [...visit.counts.values()].reduce((a, b) => a + b, 0) : null;
  const unreadHere = scope.after ? newCount : scopeUnread(scope, boot.data);
  const nothingUnread = unreadHere === 0;
  const markAllText = markAllLabel(scope, unreadHere);
  const markAll = useMarkAllConfirm();
  // On one feed's list the actions menu holds the feed's own menu too. A deleted feed has no list: go to Unread.
  const feed = scope.feed ? visibleFeeds(boot.data?.feeds).find((f) => f.id === scope.feed) : undefined;
  const feedMenu = useFeedMenu({ onDeleted: () => navigate(listTo({ view: "unread" }), { replace: true }) });
  const refreshBusy = refreshing || refresh.isPending;
  // A short phone screen (landscape) has no height to spare for a second header row: the Show pills and the feed
  // switch sit on the title row, after the title (#420).
  const short = useShort();
  const compact = !wide && short;
  // Where even that is too wide for the title (a feed list on a 568 px screen has the title, four pills, the feed switch
  // and up to five controls), the pills are one select: the title truncates before anything is dropped.
  const narrow = useMedia(NARROW_QUERY);
  const asSelect = compact && narrow;
  // The order button sits in the header wherever the title has room beside it, by width alone: not on a phone, upright or sideways.
  // `wide` is inside `roomy` on a real screen; it is named so the two states stay one rule in a test that answers only one query.
  const roomy = useMedia(ROOMY_QUERY);
  // A library with no feeds has nothing to order, size, lay out or refresh: those controls wait until there is a feed.
  const noFeeds = boot.data?.feeds.length === 0;
  const showOrder = (wide || roomy) && !noFeeds;
  const counted = unreadHere !== null && (scope.view === "unread" || !!scope.after);
  // The strip of pills scrolls sideways where they do not all fit, and Muted is always the last one. The current pill is
  // brought into view when it changes, and kept there when the strip or the number of pills changes (turning the phone, a
  // larger text size), unless the reader scrolled it out of view by hand to look at the others. `compact` moves the strip
  // to another row, which makes a new one, scrolled to its start: what was scrolled by hand was the old one.
  const pillsRef = useRef<HTMLElement>(null);
  const leftPill = useRef<{ nav: HTMLElement; id?: string } | undefined>(undefined); // the pill the reader scrolled away from
  const activeId = pillList.find((p) => p.active)?.id;
  useLayoutEffect(() => {
    const nav = pillsRef.current;
    const cur = nav?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!nav || !cur) {
      leftPill.current = undefined;
      return;
    }
    const keep = () => {
      if (leftPill.current?.nav === nav && leftPill.current.id === activeId) return;
      leftPill.current = undefined;
      const n = nav.getBoundingClientRect();
      const c = cur.getBoundingClientRect();
      // 4 px of room for the focus ring, which is what the strip pads by. Whole pixels, rounded up: WebKit drops a fraction.
      if (c.right > n.right - 4) nav.scrollLeft += Math.ceil(c.right - n.right + 4);
      else if (c.left < n.left + 4) nav.scrollLeft -= Math.ceil(n.left + 4 - c.left);
    };
    const onScroll = () => {
      const n = nav.getBoundingClientRect();
      const c = cur.getBoundingClientRect();
      leftPill.current = c.right > n.right || c.left < n.left ? { nav, id: activeId } : undefined;
    };
    keep();
    nav.addEventListener("scroll", onScroll, { passive: true });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(keep);
    ro?.observe(nav);
    ro?.observe(cur);
    return () => {
      nav.removeEventListener("scroll", onScroll);
      ro?.disconnect();
    };
  }, [activeId, pillList.length, asSelect, compact]);
  const pills = asSelect ? (
    <select
      aria-label="Show"
      value={pillList.find((p) => p.active)?.id ?? scope.view}
      onChange={(e) => navigate(pillList.find((p) => p.id === e.target.value)?.to ?? listTo({ ...plain, view: e.target.value as View }), { replace: true })}
      className={cn(inputCls, "min-h-11 w-auto shrink-0 py-0 text-base font-medium")}
    >
      {pillList.map((p) => (
        <option key={p.id} value={p.id}>
          {p.label}
        </option>
      ))}
    </select>
  ) : (
    <nav ref={pillsRef} aria-label="Show" className={cn("flex gap-1", compact ? "shrink-0" : "-m-1 min-w-0 overflow-x-auto p-1")}>
      {pillList.map((p) => {
        const active = p.active;
        return (
          <Link
            key={p.id}
            to={p.to}
            replace
            aria-current={active ? "page" : undefined}
            className={cn(
              "inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full text-sm font-medium whitespace-nowrap",
              compact ? "px-3" : "px-4",
              active ? "bg-accent text-bg" : "text-fg hover:bg-selection",
            )}
          >
            {p.label}
          </Link>
        );
      })}
    </nav>
  );
  const switcher =
    prev || next ? (
      <div className={cn("flex", compact ? "shrink-0" : "ml-auto")} role="group" aria-label={`Switch ${noun}`}>
        <Button variant="ghost" size="icon" aria-label={prevName ? `Previous ${noun}: ${prevName}` : `Previous ${noun}`} title={prevName ? `Previous ${noun}: ${prevName}` : `Previous ${noun}`} disabled={!prev} onClick={() => go(prev)}>
          <ChevronLeft aria-hidden="true" />
        </Button>
        <Button variant="ghost" size="icon" aria-label={nextName ? `Next ${noun}: ${nextName}` : `Next ${noun}`} title={nextName ? `Next ${noun}: ${nextName}` : `Next ${noun}`} disabled={!next} onClick={() => go(next)}>
          <ChevronRight aria-hidden="true" />
        </Button>
      </div>
    ) : null;
  return (
    // A wide screen has the sidebar on its left (which takes the left inset) and the main area on the right (which takes the
    // right one), so this header pads by 1rem there. With a notch on both sides it would otherwise take the inset a second time.
    // The title is the way back to the start of the list (its button fills the title's share of the row), and a tap on the
    // header's gaps does the same, as the status bar does in a native app.
    // The same gutter as the list's scroller below (ListPane reserves it), so the header and the rows share one usable width: with
    // classic scrollbars both lose the scrollbar's width, with overlay scrollbars both lose nothing. Hidden, so no bar is ever drawn here.
    <header
      className={cn("pt-safe relative shrink-0 overflow-hidden border-b border-line bg-bg [scrollbar-gutter:stable]", wide ? "px-4" : "pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))]", compact ? "pb-1" : "pb-2")}
      onClick={(e) => {
        // React bubbles clicks from portals (a menu sheet's backdrop, the Mark all dialog) through here: only a click
        // whose target is in the header's own DOM counts.
        const t = e.target as Element;
        if (e.currentTarget.contains(t) && !t.closest("a, button, input, select, textarea, [role]")) controls?.toTop();
      }}
    >
      {/* The header is held to the list column (`LIST_COLUMN`) in every layout, so on a tablet the controls sit over the list, not
          at the far edge of the screen. The title wraps to two lines and keeps at least
          6.5rem; where two lines are still not enough, or a word of it does not fit on one (a narrow list pane, a large
          text size), the controls drop to a line of their own, and wrap again where even that line is too narrow (#639). */}
      <div className={LIST_COLUMN}>
        <TitleRow
          title={title}
          as={beside ? "h2" : "h1"}
          label={above ? `${above}${PATH_SEP}${title}` : undefined}
          className={compact ? "pt-2" : undefined}
          tight={asSelect}
          press={{ onPress: () => controls?.toTop(), describedBy: `${ARRIVALS_ID} ${TOP_HINT_ID}`, tip: topHint }}
          status={{ id: ARRIVALS_ID, text: controls?.arrivals ?? "", short: compact }}
          middle={
            compact ? (
              <>
                {pills}
                {switcher}
              </>
            ) : null
          }
          before={above ? <span className="block truncate text-xs font-normal text-fg2">{above}</span> : null}
          after={
            counted ? (
              <span aria-hidden="true" data-testid="list-count" className="ml-2 shrink-0 text-sm font-normal text-fg2 tabular-nums">
                {unreadHere}
              </span>
            ) : null
          }
        >
          {/* A layout that is always newest first has no order to toggle: the button stays, greyed with the same reason
              as the menu's Order choices, and focusable (aria-disabled) so the reason can be heard. On a phone the order
              lives only in the layout menu, which leaves the title room in a one-row header. */}
          {showOrder ? (
            <>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Oldest first"
                aria-pressed={orderWhy ? undefined : oldest}
                aria-disabled={orderWhy ? true : undefined}
                aria-describedby={orderWhy ? "header-order-why" : undefined}
                title={orderWhy ?? "Oldest first"}
                className={orderWhy ? "opacity-50" : undefined}
                onClick={orderWhy ? undefined : toggleOrder}
              >
                {oldest ? <ArrowUpNarrowWide aria-hidden="true" /> : <ArrowDownWideNarrow aria-hidden="true" />}
              </Button>
              {orderWhy ? (
                <span id="header-order-why" className="sr-only">
                  {orderWhy}
                </span>
              ) : null}
            </>
          ) : null}
          {noFeeds ? null : <LengthMenu scope={scope} />}
          {scope.after || noFeeds ? null : <LayoutMenu scope={scope} />}
          {/* Beside an open article its toolbar has the Aa control: one per screen. */}
          {beside ? null : <ReadingMenu />}
          {noFeeds ? null : <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <Button variant="ghost" size="icon" aria-label="List actions" title="List actions">
                {/* Refresh is an item in this menu; the button stays where it is, and a line under the header shows the run. */}
                <MoreIcon aria-hidden="true" />
              </Button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content align="end" sideOffset={4} popoverWidth="min-w-56">
                {/* aria-disabled, not disabled: while a refresh runs the item stays in the arrow-key order and is read out as
                    "Refreshing, dimmed"; choosing it does nothing. */}
                <DropdownMenu.Item
                  aria-disabled={refreshBusy || undefined}
                  data-disabled={refreshBusy ? "" : undefined}
                  onSelect={(e) => (refreshBusy ? e.preventDefault() : refresh.mutate())}
                >
                  <RefreshCw className={cn("size-5", refreshing && "animate-spin")} aria-hidden="true" />
                  {refreshing ? "Refreshing" : "Refresh all feeds"}
                </DropdownMenu.Item>
                <DropdownMenu.Item
                  disabled={!controls || scope.view === "muted" || !!scope.typing || nothingUnread}
                  onSelect={() => {
                    const mark = controls?.prepareMarkAll();
                    markAll.ask(markAllText, markAllReach(scope, scope.q ? "these results" : scope.feed || scope.folder ? title : undefined), () => mark?.());
                  }}
                >
                  <Icon of={MarkAllIcon} />
                  <span className="flex flex-col">
                    {markAllText}
                    {scope.typing ? <span className="text-xs text-fg2">{FINISH_SEARCH}</span> : nothingUnread ? <span className="text-xs text-fg2">{NOTHING_UNREAD}</span> : null}
                  </span>
                </DropdownMenu.Item>
                {/* Off says why: the undo history is this page's (a reload starts it empty, docs/design.md 7.11). */}
                <DropdownMenu.Item disabled={!canUndo} onSelect={() => void undoLast()}>
                  <Icon of={Undo2} />
                  <span className="flex flex-col">
                    Undo
                    {canUndo ? null : <span className="text-xs text-fg2">{NOTHING_TO_UNDO}</span>}
                  </span>
                </DropdownMenu.Item>
                {feed ? (
                  <>
                    <DropdownMenu.Separator className="my-1 h-px bg-line" />
                    <DropdownMenu.Label className="px-3 pt-2 pb-1 text-xs font-semibold tracking-wide text-fg2 uppercase">This feed</DropdownMenu.Label>
                    {/* The list's Mark all is above; the feed's own is repeated here only where the list is narrower than the feed (Starred, Muted, a length, a search, New). */}
                    <FeedMenuItems feed={feed} actions={feedMenu.actions} markAll={!((scope.view === "unread" || scope.view === "all") && !scope.length && !scope.q && !scope.after)} />
                  </>
                ) : null}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>}
        </TitleRow>
        <span id={TOP_HINT_ID} className="sr-only">
          {topHint}
        </span>
        {compact ? null : (
          <div className="mt-1 flex max-w-[25rem] items-center gap-1">
            {pills}
            {switcher}
          </div>
        )}
        {scope.length ? (
          <div className="mt-1 flex max-w-[25rem]">
            <Link
              to={listTo({ ...scope, length: undefined })}
              replace
              aria-label={`Article length ${READING_LENGTH_LABELS[scope.length]}. Show any length`}
              className={cn(chipCls, "border-accent px-3 text-fg hover:bg-selection")}
            >
              <Timer className="size-4 text-accent" aria-hidden="true" />
              {READING_LENGTH_LABELS[scope.length]}
              <X className="size-4 text-fg2" aria-hidden="true" />
            </Link>
          </div>
        ) : null}
        {scope.view === "muted" ? (
          <p className="mt-1 max-w-[25rem] text-xs text-fg2">Articles your filters muted. Restore brings one back as it was before it was muted.</p>
        ) : null}
      </div>
      {/* A refresh is running: a thin line under the header, so the menu button does not change under the thumb. */}
      {refreshing ? <div role="progressbar" aria-label="Refreshing" data-testid="refresh-line" className="kp-refresh-line absolute inset-x-0 bottom-0 h-0.5 overflow-hidden bg-line" /> : null}
      {markAll.dialog}
      {feedMenu.dialogs}
    </header>
  );
}

/** What stands in the list's place, one at a time by key. Focus that was inside one goes to the message that takes its place. */
function InListPlace({ hadFocus, children }: { hadFocus: RefObject<boolean>; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (hadFocus.current) focusFromScript(el?.querySelector<HTMLElement>("[data-focus-quiet]"), { preventScroll: true });
    // React runs this before it takes the rows out of the page, and with them the focus.
    return () => void (hadFocus.current = !!el?.contains(document.activeElement));
  }, [hadFocus]);
  return (
    <div ref={box} className="min-h-0 flex-1">
      {children}
    </div>
  );
}

function ReaderLayout({ scope, articleId, hasFrom, pending, gone }: { scope: Scope; articleId?: string; hasFrom: boolean; pending?: Exclude<VisitState, { status: "ready" }>; /** Stands for the list beside an article when the list's feed or folder is gone. */ gone?: ReactElement | null }) {
  const wide = useWide();
  // With an article open the article names the page (it sets its own title).
  const scopeTitle = useScopeTitle(scope).title;
  useDocumentTitle(articleId ? undefined : scopeTitle);
  const { layout } = useResolvedLayout(scope);
  const dp = useDevicePrefs();
  // On a wide screen an open article always has its list beside it, whatever the layout: switching layouts with an
  // article open keeps both on screen (a grid layout such as Cards becomes a single column in the pane). A grid
  // list or a page layout (the Gazette) with nothing open is the one case that is not a pane: it fills the width.
  const fills = !!layout.grid || !!pageOf(layout, scope);
  const listOnly = wide && fills && !articleId;
  const listKey = scopeKey(scope);
  // The list an article covers on a phone is still the reader's place (lib/listPlace): it is named here, as the list
  // names itself, so leaving the page from the article stamps it.
  const covered = !wide && !!articleId;
  useEffect(() => showingPlaceList(scope.q ? null : listKey, covered ? listKey : null), [listKey, scope.q, covered]);
  const qc = useQueryClient();
  // The list the reader is in, on a phone from article to article too. An article opened by its address alone has none.
  // A Digest reads lists of its own, so switching between it and another layout leaves the one for the other.
  useInList(covered && !hasFrom ? null : layout.sectioned && pageOf(layout, scope) ? `${listKey}${SECTION_SUFFIX}` : listKey);
  // An article opened from a search draws the words of that search (on a phone no list is mounted to do it).
  // Reactive (the list's page may load after this renders) and remembered: once the list's cache entry is collected
  // (a phone shows no list) the last known answer stays, so the words drawn do not change under the reader.
  const cachedFallback = useSyncExternalStore(
    (cb) => qc.getQueryCache().subscribe(cb),
    () => (scope.q ? (qc.getQueryData<InfiniteData<ItemsPage>>(keys.items(scope))?.pages[0]?.fallback ?? null) : null),
  );
  const [kept, setKept] = useState<{ key: string; v: boolean } | null>(null);
  if (cachedFallback !== null && (kept?.key !== listKey || kept.v !== cachedFallback)) setKept({ key: listKey, v: cachedFallback });
  const fallback = scope.q ? (cachedFallback ?? (kept?.key === listKey ? kept.v : false)) : false;
  useSearchHighlight(scope.q, { fallback, typing: scope.typing });
  // The header belongs to the list column, not to one list: another order, view, length or feed remounts the list
  // (keyed by its scope) but not the header, so the control that was pressed keeps focus. The list reports what Mark
  // all acts on, and null when it goes.
  const [controls, setControls] = useState<ListControls | null>(null);
  const hadFocus = useRef(false);
  const list = (
    <div className="flex h-full min-h-0 flex-col">
      <ScopeHeader scope={scope} controls={controls ?? undefined} beside={wide && !!articleId} />
      <InListPlace key={gone?.key ?? "list"} hadFocus={hadFocus}>
        {/* The New page's visit is asked for first; the header stays mounted meanwhile, so focus on its pill is kept. */}
        {gone ? (
          gone
        ) : pending?.status === "loading" ? (
          <EmptyState title="Loading" why="Looking for what is new." action={null} />
        ) : pending?.status === "error" ? (
          <EmptyState role="alert" title="Couldn't load what is new" why={errorMessage(pending.error)} action={<Button onClick={pending.retry}>Try again</Button>} />
        ) : (
          <ListPane key={listKey} scope={scope} activeId={articleId} onControls={setControls} />
        )}
      </InListPlace>
    </div>
  );

  if (!wide) return articleId ? <ArticlePane key={articleId} id={articleId} scope={scope} hasFrom={hasFrom} pane={false} /> : list;

  // The list column's width is the device's choice (drag the handle or use the arrow keys); until then the
  // layout's own width. It never takes more than leaves the article what its toolbar needs, and the handle reports the
  // width that is really on screen.
  return (
    <WidePane
      listOnly={listOnly}
      layoutRem={layout.paneRem}
      listWidth={dp.listWidth}
      list={list}
      article={
        articleId ? (
          <ArticlePane id={articleId} scope={scope} hasFrom={hasFrom} pane />
        ) : (
          <div className="flex h-full items-center justify-center p-6 text-center text-fg2">
            {/* Not beside an empty list, a list that failed, or a library with no feeds: there is nothing to select. */}
            {controls && controls.count > 0 ? <p>Select an article to read it here.</p> : null}
          </div>
        )
      }
    />
  );
}

function WidePane({
  listOnly,
  layoutRem,
  listWidth,
  list,
  article,
}: {
  listOnly: boolean | undefined;
  layoutRem: number;
  listWidth: number | null;
  list: React.ReactNode;
  article: React.ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const col = useRef<HTMLDivElement>(null);
  const total = useWidth(box);
  const remPx = useRemPx();
  const need = useColumnNeeds();
  const limit = listLimit(total, need, remPx, Math.max(LIST_WIDTH_MIN, need.list), LIST_WIDTH_MIN, LIST_WIDTH_MAX);
  const viewport = useViewportWidth();
  const wanted = wantedListWidth(listWidth, Math.round(layoutRem * remPx), total, viewport, need);
  const shown = Math.min(limit, Math.max(LIST_WIDTH_MIN, wanted));
  // The notice pill over the list stays inside the list's width (shell/OfflineNotice.tsx reads this).
  useLayoutEffect(() => {
    if (listOnly) return;
    document.documentElement.style.setProperty("--list-w", `${shown}px`);
    return () => {
      document.documentElement.style.removeProperty("--list-w");
    };
  }, [listOnly, shown]);
  return (
    <div ref={box} className="flex h-full min-h-0">
      {/* The list is always the first child here, so it is never remounted when an article opens or closes. */}
      <div ref={col} className={listOnly ? "relative min-w-0 flex-1" : "relative shrink-0 border-r border-line"} style={listOnly ? undefined : { width: shown }}>
        {list}
        {listOnly ? null : (
          <ResizeHandle
            label="Resize article list"
            value={shown}
            min={LIST_WIDTH_MIN}
            max={limit}
            // The column follows the pointer directly; the device preference is written once, on release.
            onPreview={(px) => {
              if (col.current) col.current.style.width = `${px ?? shown}px`;
            }}
            onChange={(listWidth) => updateDevicePrefs({ listWidth })}
            onReset={() => updateDevicePrefs({ listWidth: DEFAULT_DEVICE_PREFS.listWidth })}
          />
        )}
      </div>
      {listOnly ? null : <div className="min-w-0 flex-1 pl-6">{article}</div>}
    </div>
  );
}

/** The list of the reader screen before its order: `/l/:view?feed=&folder=&len=`, or an article's list from `?from=`. */
function baseScope(view: string | undefined, sp: URLSearchParams, isArticle: boolean): Scope {
  return isArticle ? scopeFromSearch(sp) : scopeFromList(view, sp);
}

/**
 * The scope of the reader screen, one builder for the list route and the article route. The sort order is always the
 * list's resolved order (its own, a folder's above it, else the device's; a `from` written under the other order does
 * not stick). A search keeps the ordering it was run with (relevance, newest, oldest) and its typing flag: its list in
 * the cache is keyed by them.
 */
function readerScope(base: Scope, order: OrderPref): Scope {
  if (base.q || base.after) return base; // a search keeps its own order; the New page is newest first
  const { order: _drop, ...rest } = base;
  void _drop;
  return order === "oldest" ? { ...rest, order: "oldest" } : rest;
}

/**
 * One persistent layout for `/l/:view` and `/i/:id`: opening or closing an article never remounts the
 * list, so hidden rows, ticks, scroll and focus survive on a wide screen.
 */
export function ReaderRoute() {
  // Leaving the list and its articles for another screen is leaving the list (lib/listPlace).
  useEffect(() => () => showingPlaceList(null), []);
  const item = useMatch("/i/:id");
  const list = useMatch("/l/:view");
  const [sp] = useSearchParams();
  const dp = useDevicePrefs();
  const isArticle = !!item;
  const view = list?.params.view;
  const spKey = sp.toString();
  // The New page starts a visit (the server says where the mark is); its list is the unread articles after that mark.
  const isNew = view === NEW_VIEW;
  // An article of that page opened by address (a reload, a new tab) needs the visit too: its list is the page's.
  const articleAfter = isArticle ? scopeFromSearch(new URLSearchParams(spKey)).after : undefined;
  const visit = useCatchupVisit(isNew || !!articleAfter, articleAfter);
  const mark = visit.status === "ready" ? visit.visit.mark : undefined;
  const base = useMemo(() => {
    if (!isNew) return baseScope(view, new URLSearchParams(spKey), isArticle);
    const len = scopeFromList("unread", new URLSearchParams(spKey)).length;
    // "0" stands in until the visit is known (no list is drawn then).
    return { view: "unread" as const, ...(len ? { length: len } : {}), after: mark ?? "0" };
  }, [view, spKey, isArticle, isNew, mark]);
  const order = resolveOrder(dp, useListContext(base));
  const scope = useMemo(() => readerScope(base, order), [base, order]);
  const boot = useBootstrap();
  const tree = useFolderTree();
  // A feed or folder that is not in the bootstrap on hand may only be new (added from another client or tab), so it is
  // declared gone only after the bootstrap was fetched again for it. `checked` is the target that fetch settled for.
  const missing = boot.data ? (scope.feed && !visibleFeeds(boot.data.feeds).some((f) => f.id === scope.feed) ? { kind: "feed", id: scope.feed } : scope.folder && !tree.byId.has(scope.folder) ? { kind: "folder", id: scope.folder } : null) : null;
  const missingKey = missing ? `${missing.kind}:${missing.id}` : null;
  const [checked, setChecked] = useState<{ key: string; round: number } | null>(null);
  const [round, setRound] = useState(0);
  const refetchBoot = boot.refetch;
  useEffect(() => {
    if (!missingKey) return;
    let live = true;
    void refetchBoot().finally(() => live && setChecked({ key: missingKey, round }));
    return () => {
      live = false;
    };
  }, [missingKey, round, refetchBoot]);
  // A list whose view is not one of ours is not a list: go to Unread (and fix the address) rather than show Unread
  // under a made-up one.
  if (view !== undefined && !VIEWS.some((v) => v.view === view) && view !== "muted" && view !== NEW_VIEW) return <NotFoundBlock noun="list" why="Kipple has no list at this address." />;
  // What stands where a list of something that is not there would.
  const gone = () => {
    if (!missing || !missingKey) return null;
    if (checked?.key !== missingKey || checked.round !== round) return <EmptyState key="checking" title="Checking" why={`Looking for this ${missing.kind}.`} action={null} />;
    // A bootstrap that could not be fetched again proves nothing about the feed.
    const unsure = boot.isRefetchError;
    const toUnread = (
      <Link to={listTo({ view: "unread" })} replace className={buttonVariants({ variant: "solid" })}>
        Go to Unread
      </Link>
    );
    if (!unsure) return <NotFoundBlock key="gone" noun={missing.kind} action={toUnread} beside={isArticle} />;
    return (
      <EmptyState
        key="unsure"
        title={`Couldn't check this ${missing.kind}`}
        why={`${errorMessage(boot.error)} Kipple could not look for it.`}
        action={
          <div className="flex flex-wrap items-center justify-center gap-2">
            {toUnread}
            <Button variant="ghost" onClick={() => setRound((n) => n + 1)}>
              Try again
            </Button>
          </div>
        }
      />
    );
  };
  if (missing && !isArticle) return gone();
  const pending = (isNew || !!articleAfter) && visit.status !== "ready" ? visit : undefined;
  return <ReaderLayout scope={scope} articleId={item?.params.id} hasFrom={sp.has("from")} pending={pending} gone={gone()} />;
}

/**
 * `/l?feed=` or `/l?folder=` (lib/routes openListTo): the list opens in its own view (the feed's, the nearest folder's
 * above it, else Unread). The address is replaced by the list's own, so back, reload and the view pills see a plain list.
 */
export function OpenList() {
  const [sp] = useSearchParams();
  const dp = useDevicePrefs();
  const target = { feed: sp.get("feed") ?? undefined, folder: sp.get("feed") ? undefined : (sp.get("folder") ?? undefined) };
  const ctx = useListContext(target);
  // The folder chain comes from the bootstrap; the app shell shows no route until it has bootstrap data, so it is here.
  return <Navigate to={listTo({ view: resolveList(dp, ctx, "view").value, ...target })} replace />;
}
