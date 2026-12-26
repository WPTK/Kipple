import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, NavLink, Outlet, useLocation, useNavigate, useNavigationType } from "react-router";
import { PanelLeftClose, PanelLeftOpen, TriangleAlert, X, type LucideIcon } from "lucide-react";
import { useServerEvents } from "@/api/events";
import { useBootstrap } from "@/api/queries";
import { useCatchupLeave } from "@/lib/catchup";
import { focusIsLost, restoreFocusedRow, useRememberFocusedRow } from "@/lib/arrivalFocus";
import { useRecordTrail } from "@/lib/navTrail";
import { useStatsEnabled } from "@/lib/statsSender";
import { useSyncHighlights } from "@/lib/useHighlights";
import { SIDEBAR_WIDTH_MAX, SIDEBAR_WIDTH_MIN, DEFAULT_DEVICE_PREFS, updateDevicePrefs, useDevicePrefs } from "@/lib/devicePrefs";
import { useRailRange, useShort, useWide } from "@/lib/useMedia";
import { cn } from "@/lib/cn";
import { ARTICLES_TAB, currentDestination, DEFAULT_SIDEBAR_ITEMS, DESTINATIONS, isFeeds, isList, sidebarCurrent, type Destination } from "@/lib/destinations";
import { navItemClass } from "@/ui/navItem";
import { FeedTree } from "@/screens/FeedTree";
import { RoutedErrorBoundary } from "./ErrorBoundary";
import { WhatsNewHost } from "./WhatsNew";
import { ResizeHandle } from "@/ui/ResizeHandle";
import { maxFor, useColumnNeeds, useSafeInsetRight, useViewportWidth } from "@/lib/useWidth";
import { MutedCount, UnreadCount, badgeKind, unreadName } from "@/ui/UnreadCount";
import { ApplyProgress, FeedEditorHost, FilterEditorHost } from "./FilterHost";
import { OfflineNotice } from "./OfflineNotice";
import { DeviceSaveStatus } from "./SaveStatus";
import { LiveRegion, Toasts, UndoToast, announce } from "./toasts";
import { Icon } from "@/ui/Icon";
import { Button } from "@/ui/button";
import { focusFromScript } from "@/lib/lastInput";

// Five equal tabs that always fit: the label follows the text size up to 4% of the screen width, the most a fifth of
// the bar holds "Settings" in (12.8 px at 320 wide, 15 px at 375, 17 px at 430). A larger label could only be cut off,
// as phone tab bars cap theirs; the icons above keep growing with the text size.
//
// On a short screen (a phone held sideways) the icon sits beside its name instead of above it, which takes the bar from
// 56 px to 44 px: the list keeps the height (#420).
// The current tab is told apart by more than its colour: a tinted icon and a bar on its top edge. Its label keeps the weight
// of the others: a bolder label is wider, and at Largest text it no longer fits its fifth of the bar.
// The bar sits in the band the tab keeps free above its content (pt-2.5: the bar's 3 px, then room for the badge, which
// rises 4 px over the icon), so it cannot reach the icon or the badge at any text size.
const tabNow = "text-accent before:absolute before:inset-x-3 before:top-0 before:h-0.75 before:rounded-full before:bg-accent [&_svg]:fill-current/25";
const tab = "relative flex min-h-11 min-w-0 flex-1 items-center justify-center px-1 pt-2.5 text-[length:min(0.75rem,4vw)] font-medium";
// On a short screen the icon sits beside the name, in a tab about a fifth of 568 px wide: at Largest text the longest name
// ("Articles") needs the room, so the gap and the side padding are as small as they can be and still read as a row.
// The tabs share the bar by their content (flex-auto) there, not in equal fifths: the Articles tab also holds its badge after the
// name, and a fifth of 568 px cannot hold all three while the shorter names leave room unused.
// The bar's width is also measured in rem (it is a container), which grows with the text size: below 32rem, 568 px at text
// 1.11 times or larger, the icons give way to the names and the badge. The room is the bar's, not a guess at a font.
const shortIconHides = "@max-[32rem]:hidden";
const tabLayout = (short: boolean) => (short ? "flex-auto flex-row gap-1 px-0.5" : "flex-col gap-0.5");

/**
 * The Articles tab's badge (the unread count): count (capped at 99+), a dot, or nothing, by the device's "Unread badge"
 * setting. It sits on the icon's corner and grows over the icon, so the tab is no wider than the others; on a short
 * screen the icon is beside the name and the badge follows the name (`inline`), where it has the room; it is then as wide as "99+" for any count, so the tabs, which share the bar by their content there, do not move when the count does.
 */
function UnreadBadge({ inline }: { inline: boolean }) {
  const boot = useBootstrap();
  return <UnreadCount n={boot.data?.counts.unread ?? 0} tone="accent" cap noun="" className={inline ? "ml-1 min-w-[calc(3.5ch+0.75rem)] text-center" : "absolute -top-1 -right-2"} />;
}

function TabBar() {
  const { pathname, search } = useLocation();
  const stats = useStatsEnabled();
  const here = currentDestination(pathname, search);
  const short = useShort();
  const t = cn(tab, tabLayout(short));
  // Plain links: NavLink would only mark the tab whose own address is the current one, and the Articles tab covers four.
  const link = (to: string, current: boolean, icon: LucideIcon, label: string, badge = false) => {
    return (
      <Link key={label} to={to} className={cn(t, current ? tabNow : "text-fg2")} aria-current={current ? "page" : undefined}>
        <span className={cn("relative flex", short && shortIconHides)}>
          <Icon of={icon} />
          {badge && !short ? <UnreadBadge inline={false} /> : null}
        </span>
        {label}
        {badge && short ? <UnreadBadge inline /> : null}
      </Link>
    );
  };
  const { feeds, search: find, stats: st, settings } = DESTINATIONS;
  return (
    <nav
      aria-label="Primary"
      className={cn("pb-safe pl-safe pr-safe flex shrink-0 border-t border-line bg-bg shadow-bar", short && "@container")}
      // The bar is its content plus the device inset: the inset below it (a home indicator) never takes from the 44 px tabs.
      style={{ minHeight: "calc(var(--tabbar-h) + env(safe-area-inset-bottom))" }}
    >
      {link(ARTICLES_TAB.to, isList(here), ARTICLES_TAB.icon, ARTICLES_TAB.label, true)}
      {[feeds, find, ...(stats ? [st] : []), settings].map((d) => link(d.to, d === feeds ? isFeeds(here) : here === d.id, d.icon, d.label))}
    </nav>
  );
}

function Sidebar() {
  const boot = useBootstrap();
  const stats = useStatsEnabled();
  const dp = useDevicePrefs();
  const c = boot.data?.counts;
  const { pathname, search } = useLocation();
  // A feed's or a folder's list, or a saved search, marks its own row below, so the destination rows stay plain: one selection.
  // The top block shows the entries this device chose (or the built-in list); Stats and Settings are pinned below it.
  const shown = dp.sidebarItems ?? DEFAULT_SIDEBAR_ITEMS;
  const here = sidebarCurrent(pathname, search, shown);
  // The sidebar leaves the list and the article what their controls need (and the notch of a phone held sideways its
  // room), so at the breakpoint it cannot squeeze them.
  const need = useColumnNeeds();
  const limit = maxFor(useViewportWidth() - useSafeInsetRight(), need.list + need.article + 2 * need.gutter, SIDEBAR_WIDTH_MIN, SIDEBAR_WIDTH_MAX);
  const width = Math.min(limit, dp.sidebarWidth);
  const box = useRef<HTMLDivElement>(null);
  // Under 1100 px the sidebar is an icon rail until the person opens it; from 1100 px it is open until the person
  // collapses it. Each range keeps its own choice on this device. The toggle changes component, so focus follows it to its
  // counterpart: it never falls to the page.
  const compact = useRailRange();
  const rail = compact ? !dp.sidebarExpanded : dp.sidebarCollapsed;
  const refocus = useRef(false);
  useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    focusFromScript(document.querySelector<HTMLElement>("[data-sidebar-toggle]"), { preventScroll: true });
  }, [rail]);
  const toggle = (open: boolean) => {
    refocus.current = true;
    updateDevicePrefs(compact ? { sidebarExpanded: open } : { sidebarCollapsed: !open });
  };
  const row = (d: Destination, count?: ReactNode) => (
    // At a large text size the count goes to a line of its own when the label leaves it no room.
    <Link key={d.id} to={d.to} className={cn(navItemClass({ isActive: here === d.id }), count ? "flex-wrap gap-y-0" : null)} aria-current={here === d.id ? "page" : undefined}>
      <d.icon aria-hidden="true" className="size-5 shrink-0" />
      {d.label}
      {count ? <span className="ml-auto flex">{count}</span> : null}
    </Link>
  );
  const { unread, stats: st, settings } = DESTINATIONS;
  if (rail) {
    // The primary destinations, each named by its label (a tooltip for a pointer, the name for a screen reader). The feed
    // tree and Latest by feed need the room, so they are in the open sidebar.
    // Unread alone keeps an indicator: a dot while anything is unread, unless the Unread badge setting is Off (the count and the
    // Muted count need room, so they are in the open sidebar). Its name carries the same words the open sidebar's badge does.
    const railRow = (d: Destination) => {
      const dot = d.id === unread.id && badgeKind(c?.unread ?? 0, dp.unreadBadge) !== null;
      const name = d.id === unread.id ? unreadName(d.label, c?.unread ?? 0, dp.unreadBadge) : d.label;
      return (
        <Link key={d.id} to={d.to} title={d.label} aria-label={name} aria-current={here === d.id ? "page" : undefined} className={cn(navItemClass({ isActive: here === d.id }), "relative justify-center px-0")}>
          <d.icon aria-hidden="true" className="size-5" />
          {dot ? <span data-testid="rail-unread-dot" aria-hidden="true" className="kp-badge-dot absolute top-2.5 right-3 size-2 rounded-full bg-unread" /> : null}
        </Link>
      );
    };
    return (
      <div className="relative h-full w-16 shrink-0">
        <nav aria-label="Primary" className="pt-safe pl-safe flex h-full min-h-0 flex-col gap-1 overflow-y-auto border-r border-line bg-surface px-1">
          <Button variant="ghost" size="icon" data-sidebar-toggle="" aria-label="Show sidebar" aria-expanded={false} title="Show sidebar" className="my-1 w-full shrink-0" onClick={() => toggle(true)}>
            <Icon of={PanelLeftOpen} />
          </Button>
          {shown.filter((id) => id !== "feedIndex").map((id) => railRow(DESTINATIONS[id]))}
          <div className="pb-safe mt-auto flex shrink-0 flex-col gap-1 border-t border-line py-2">
            {stats ? railRow(st) : null}
            {railRow(settings)}
          </div>
        </nav>
      </div>
    );
  }
  return (
    <div ref={box} className="relative h-full shrink-0" style={{ width }}>
      <nav aria-label="Primary" className="pt-safe pl-safe relative flex h-full flex-col border-r border-line bg-surface px-2">
        <div className="flex shrink-0 flex-col gap-1">
          <div className="flex items-center justify-between">
            <p className="px-3 py-3 text-lg font-bold">Kipple</p>
            <Button variant="ghost" size="icon" data-sidebar-toggle="" aria-label="Hide sidebar" aria-expanded={true} title="Hide sidebar" onClick={() => toggle(false)}>
              <Icon of={PanelLeftClose} />
            </Button>
          </div>
          {shown.map((id) => row(DESTINATIONS[id], id === "unread" ? <UnreadCount n={c?.unread ?? 0} noun="" /> : id === "muted" ? <MutedCount n={c?.muted ?? 0} /> : undefined))}
        </div>
        <div data-reveal-root="" className="min-h-0 flex-1 overflow-y-auto pb-2">
          <FeedTree />
        </div>
        <div className="flex shrink-0 flex-col gap-1 border-t border-line py-2">
          {stats ? row(st) : null}
          {row(settings)}
        </div>
        <ResizeHandle
          label="Resize sidebar"
          value={width}
          min={SIDEBAR_WIDTH_MIN}
          max={limit}
          onPreview={(px) => {
            if (box.current) box.current.style.width = `${px ?? width}px`;
          }}
          onChange={(sidebarWidth) => updateDevicePrefs({ sidebarWidth })}
          onReset={() => updateDevicePrefs({ sidebarWidth: DEFAULT_DEVICE_PREFS.sidebarWidth })}
        />
      </nav>
    </div>
  );
}

const WARN_KEY = "kipple.warnings.dismissed";

/** Bootstrap warnings (clock ahead, stale snapshot, fetches that could not be saved, too many unread for sync apps): shown once per session. */
function WarningsBanner() {
  const boot = useBootstrap();
  const [gone, setGone] = useState(() => {
    try {
      return sessionStorage.getItem(WARN_KEY);
    } catch {
      return null;
    }
  });
  const ws = boot.data?.warnings ?? [];
  const sig = ws.map((w) => w.code).join(",");
  if (ws.length === 0 || gone === sig) return null;
  return (
    <div role="status" className="pt-safe flex shrink-0 items-start gap-2 border-b border-line bg-surface px-4 py-2 text-sm">
      <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-danger" />
      <div className="min-w-0 flex-1">
        {ws.map((w) => (
          <p key={w.code}>{w.message}</p>
        ))}
        <NavLink to="/health" className="text-link underline underline-offset-2">
          Open feed health
        </NavLink>
      </div>
      <button
        type="button"
        aria-label="Dismiss warnings"
        className="hit -my-2 inline-flex items-center justify-center rounded-lg hover:bg-selection"
        onClick={() => {
          setGone(sig);
          try {
            sessionStorage.setItem(WARN_KEY, sig);
          } catch {
            /* not remembered */
          }
        }}
      >
        <Icon of={X} />
      </button>
    </div>
  );
}

/**
 * The signed-in frame. Landmarks: nav (tab bar or sidebar), main. A polite live
 * region and the toast area live here, and focus moves to the new screen's
 * heading after each navigation between screens.
 */
export function AppShell() {
  const wide = useWide();
  // The style sheet reads the short-screen query from here, so the query is written once (useMedia.ts).
  const short = useShort();
  useLayoutEffect(() => {
    document.documentElement.toggleAttribute("data-short", short && !wide);
    return () => document.documentElement.removeAttribute("data-short");
  }, [short, wide]);
  const { pathname, search, hash, state, key } = useLocation();
  useRecordTrail(pathname);
  useCatchupLeave();
  useRememberFocusedRow();
  const navType = useNavigationType();
  // The key of the last step through history. It stays while later pushes and replaces (typing in search, picking a feed)
  // go on from that entry, so only a new step, or a change of screen, runs the arrival focus again.
  const [stepKey, setStepKey] = useState("");
  if (navType === "POP" && stepKey !== key) setStepKey(key);
  const navigate = useNavigate();
  useServerEvents(true);
  useSyncHighlights();

  // Move focus to the screen heading when the screen (not just the article) changes.
  const mainRef = useRef<HTMLElement>(null);
  const first = useRef(true);
  const section = pathname.split("/")[1] ?? "";
  // This is the one writer of arrival focus. A screen names its target instead of calling focus() itself, which
  // this effect would overwrite since child effects run first: data-load-focus for a page load or reload,
  // data-route-focus for an in-app arrival (else the heading, which also announces the new screen), and none while
  // focus is in a data-keep-focus widget outside the screen. A lazy screen
  // still loading here has neither target nor heading yet.
  // A screen that hands over to the app (the end of setup) navigates with state { arrival: true }: the shell's first
  // screen is then an arrival, not the page load.
  const handedOver = (state as { arrival?: boolean } | null)?.arrival === true;
  useEffect(() => {
    if (first.current) {
      first.current = false;
      // Read once: left in the history entry, a reload of it would count as an arrival too.
      if (handedOver) navigate({ pathname, search, hash }, { replace: true, state: null });
      if (!handedOver) {
        // The page load: focus stays where the browser put it unless the screen named a target.
        mainRef.current?.querySelector<HTMLElement>("[data-load-focus]")?.focus({ preventScroll: true });
        return;
      }
    }
    // A step through history (Back, Forward) gives focus back to the row the reader left that entry on, else to the
    // heading: never the body. The article on a phone focuses its own title, which is left alone.
    const stepped = navType === "POP";
    if (section === "i") {
      // Beside the list the article does not take focus, and a step that dropped it needs it back.
      if (!stepped) return;
      const frame = requestAnimationFrame(() => {
        if (!focusIsLost(mainRef.current)) return;
        if (!restoreFocusedRow(mainRef.current)) mainRef.current?.querySelector<HTMLElement>("[data-route-heading]")?.focus({ preventScroll: true });
      });
      return () => cancelAnimationFrame(frame);
    }
    // An article closed beside its list: the list has given the focus to the article's row, or taken it, already.
    if (navType !== "PUSH" && document.activeElement?.closest("[data-list-scroller]")) return;
    if (stepped && restoreFocusedRow(mainRef.current)) return;
    const find = () => mainRef.current?.querySelector<HTMLElement>("[data-route-focus]") ?? mainRef.current?.querySelector<HTMLElement>("[data-route-heading]");
    // Focus on an item of a widget outside the screen that is walked to open one screen after another
    // (data-keep-focus: a sidebar tree item, focused from the keyboard) stays there: the new screen is announced
    // instead of focused, and the next item is one key away.
    const from = document.activeElement;
    const keep = from instanceof HTMLElement && from.isConnected && from.hasAttribute("data-keep-focus") && !mainRef.current?.contains(from);
    const arrive = (target: HTMLElement) => {
      if (!keep) return target.focus({ preventScroll: true });
      const heading = mainRef.current?.querySelector<HTMLElement>("[data-route-heading]") ?? target;
      announce(heading.getAttribute("aria-label") || heading.textContent?.trim() || document.title);
    };
    const target = find();
    if (target) {
      arrive(target);
      return;
    }
    // A lazy screen still loading has no heading yet: main takes focus now, and the heading takes it when it mounts, if
    // focus is still on main (or lost to the body). Once that has happened, or focus has gone anywhere else, or a
    // moment has passed, the watch ends, so a later re-render of the screen never pulls focus back.
    const main = mainRef.current;
    if (!keep) main?.focus({ preventScroll: true });
    if (!main) return;
    const stop = () => {
      watch.disconnect();
      clearTimeout(timer);
    };
    const watch = new MutationObserver(() => {
      const heading = find();
      if (!heading) return;
      const at = document.activeElement;
      if (keep || at === main || at === document.body || at === null) arrive(heading);
      stop();
    });
    const timer = setTimeout(stop, 10_000);
    watch.observe(main, { childList: true, subtree: true });
    return stop;
    // A step through history (stepKey) runs it again for the same screen with another query (feed 1 to feed 2, then Back).
    // eslint-disable-next-line react-hooks/exhaustive-deps -- read once, at the shell's first screen
  }, [section, pathname, stepKey]);

  // Another address of the same screen (the list of another length, a search of the whole library) leaves the focus where
  // it is. What had it can go with the old address, though (the length's chip, a link in the empty list): then the heading
  // takes it. Whether the screen has the focus is read while rendering, before the commit takes anything away.
  const shown = `${pathname} ${stepKey}`;
  const shownBefore = useRef(shown);
  const within = !!document.activeElement?.closest("main");
  useLayoutEffect(() => {
    const same = shownBefore.current === shown;
    shownBefore.current = shown;
    if (same && within && document.activeElement === document.body) focusFromScript(mainRef.current?.querySelector<HTMLElement>("[data-route-heading]"), { preventScroll: true });
  });

  const inArticle = pathname.startsWith("/i/");
  const showTabs = !wide && !inArticle;

  return (
    <div className="flex h-full">
      <a
        href="#main"
        className="sr-only-live focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-50 focus:rounded-lg focus:bg-accent focus:px-4 focus:py-3 focus:text-bg"
        onClick={(e) => {
          e.preventDefault();
          mainRef.current?.focus();
        }}
      >
        Skip to content
      </a>
      {wide ? <Sidebar /> : null}
      <div className="kp-stack relative flex min-w-0 flex-1 flex-col">
        <WarningsBanner />
        <ApplyProgress />
        <main id="main" ref={mainRef} tabIndex={-1} className={cn("pr-safe min-h-0 flex-1 outline-none", wide ? "pl-6" : "pl-safe")}>
          <RoutedErrorBoundary inShell>
            <Outlet />
          </RoutedErrorBoundary>
        </main>
        {showTabs ? <TabBar /> : null}
        <Toasts inset={wide ? "none" : inArticle ? "toolbar" : "tabbar"} anchor={wide ? "column" : "window"}>
          <OfflineNotice />
          <UndoToast />
        </Toasts>
      </div>
      <LiveRegion />
      <DeviceSaveStatus />
      <WhatsNewHost />
      <FilterEditorHost />
      <FeedEditorHost />
    </div>
  );
}