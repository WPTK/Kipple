import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Star } from "lucide-react";
import type { Card, Feed, Scope } from "@/api/types";
import { closeRowMenu, openRowMenu, rowMenuFromFocus, rowMenuStore } from "@/gestures/rowMenu";
import { cn } from "@/lib/cn";
import { actionIcon, actionLabel, MoreIcon, type ActionId, type ActionState } from "@/lib/itemActionTable";
import { Icon } from "@/ui/Icon";
import { takeImageSlot } from "@/lib/imageSlots";
import { relativeTime } from "@/lib/format";
import { useStoreSelector } from "@/lib/store";
import { DropdownMenu } from "@/ui/menu";
import { FeedIcon } from "@/ui/FeedIcon";
import { canNativeShare } from "@/lib/share";
import { useRowTabIndex } from "./rowTabStop";
import type { RowMenuActions } from "./types";

export function UnreadDot({ unread, className }: { unread: boolean; className?: string }) {
  return <span aria-hidden="true" data-unread={unread} className={cn("kp-unread-dot size-2 shrink-0 rounded-full", unread ? "bg-unread" : "bg-transparent", className)} />;
}

/**
 * The title's unread cue, one for every layout: bold at full strength while unread, regular in the secondary tone once
 * read. With UnreadDot it is what tells the two apart (the dot is the shape, the weight the second cue, so it is never
 * color alone).
 */
export const titleTone = (unread: boolean): string => (unread ? "font-bold text-fg" : "font-normal text-fg2");

/**
 * How a row that can be selected looks. Three states, three looks: hover is the surface tone, keyboard focus is the
 * focus ring on the row's link, and the selected row (the open article) is the selection tone with a bar on its left
 * edge, so a hovered row and a selected one are never mistaken for each other.
 */
export const rowState = (selected: boolean): string => (selected ? "bg-selection shadow-[inset_3px_0_0_var(--color-accent)]" : "hover:bg-surface");

/**
 * Whether the list is of one feed. Its rows then name no source and show no feed icon: the list's title already says
 * it. The list provides it once (OneFeed.Provider); every layout's source line reads it, so no layout is passed a flag.
 */
export const isOneFeed = (scope: Pick<Scope, "feed">): boolean => !!scope.feed;
const OneFeedContext = createContext(false);
export const OneFeed = OneFeedContext.Provider;
export const useOneFeed = (): boolean => useContext(OneFeedContext);

/**
 * Whether a list row's lead picture could not be shown, and the handlers that say so. `failed` is a picture that did not
 * load: it is gone from every layout. `tooSmall` is a picture too small for a wide frame (ListImage `shaped`): it is
 * read only by the callers that draw it in one, so the same picture still shows in a square thumbnail.
 */
export interface ImageFailure {
  failed: boolean;
  /** The picture is too small for the frame it was drawn in (a verdict about this frame, not about the address: see useImageFailure). */
  tooSmall: boolean;
  onError: () => void;
  /** `hostW`: the width of the space the dropped picture was drawn in, noted so a remount can tell whether it is still the same. */
  onTooSmall: (hostW?: number) => void;
  /** Whether the space the dropped picture was drawn in has another width than the one noted with the verdict (noted now when there is none yet). */
  hostMoved: (width: number) => boolean;
  /** Forget the verdict: the frame changed (the window turned, the pane was dragged), so the picture is measured again. */
  onFrameChange: () => void;
}

// Addresses that failed to load, kept across remounts: a list that comes back (from an article) lays a failed picture
// out without its box from the first render, so the scroll position it restores is not moved when the picture fails
// again. Capped; the oldest is forgotten first.
const FAILED_MAX = 500;
const failedImages = new Set<string>();
// Addresses whose picture is under PICTURE_MIN in a direction: that holds in every frame, so it is kept like a failed one.
const tinyImages = new Set<string>();

function remember(set: Set<string>, src: string): void {
  set.delete(src);
  set.add(src);
  if (set.size > FAILED_MAX) set.delete(set.values().next().value!);
}

// A too-small verdict is a fact about the picture's address, the frame it is drawn in and the pixel ratio, so the first
// two are its key (verdictKey: the layout's name for the frame, then the address) and the pixel ratio and window width
// it was seen at are stored with it. What was measured when a picture was dropped: those two, and the width of the space
// it was drawn in (`hostW`, noted once the row has left that space to watch). A remounted row (scrolled away and back
// in the virtual list, or back from an article) takes the verdict kept for its own frame into its own state at mount, and
// draws the picture dropped from its first render only while these still hold, so the scroll position that was restored
// is not moved by a frame that collapses afterwards; otherwise the verdict is forgotten and the picture is measured
// again. A row reads and removes only the verdict of its own key, so another frame showing the same address neither
// inherits it nor undoes it. Capped like the others: the oldest is forgotten first.
interface SmallVerdict {
  dpr: number;
  vw: number;
  hostW?: number;
}
const smallVerdicts = new Map<string, SmallVerdict>();
const verdictKey = (src: string | null | undefined, frame: string): string | null => (src ? `${frame}\u0000${src}` : null);

/** The remembered too-small verdict of a frame's picture when the window still has the size and pixel ratio it was seen at; a stale one is forgotten. */
function keptVerdict(key: string | null): SmallVerdict | undefined {
  const v = key ? smallVerdicts.get(key) : undefined;
  if (!key || !v) return undefined;
  if (v.dpr === (window.devicePixelRatio || 1) && v.vw === window.innerWidth) return v;
  smallVerdicts.delete(key);
  return undefined;
}

/**
 * `frame`: the layout's name for the frame the picture is drawn in (Gazette: the story's planned slot kind), so a verdict
 * taken in one frame is never read in another that shows the same address.
 */
export function useImageFailure(src: string | null | undefined, frame = ""): ImageFailure {
  const [, bump] = useState(0);
  const key = verdictKey(src, frame);
  // "Too small" depends on the frame and the pixel ratio at the moment it was drawn (fitOf), so it is kept only per
  // frame and with the sizes it was measured at (smallVerdicts), and forgotten when they change. This row owns its
  // verdict from its mount (taken from the kept one), so another row's measuring cannot take it away.
  const [small, setSmall] = useState<string | null>(() => (keptVerdict(key) ? key : null));
  const isSmall = !!key && small === key;
  const onFrameChange = useCallback(() => {
    if (key) smallVerdicts.delete(key);
    setSmall(null);
    bump((n) => n + 1);
  }, [key]);
  const hostMoved = useCallback(
    (width: number) => {
      const v = key ? smallVerdicts.get(key) : undefined;
      if (!v) return false;
      if (v.hostW === undefined) {
        v.hostW = width;
        return false;
      }
      return Math.abs(v.hostW - width) >= 1;
    },
    [key],
  );
  useEffect(() => {
    if (!isSmall) return;
    window.addEventListener("resize", onFrameChange);
    // Moving the window to a screen with another pixel ratio does not always fire a resize.
    const ratio = typeof window.matchMedia === "function" ? window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`) : undefined;
    ratio?.addEventListener?.("change", onFrameChange);
    return () => {
      window.removeEventListener("resize", onFrameChange);
      ratio?.removeEventListener?.("change", onFrameChange);
    };
  }, [isSmall, onFrameChange]);
  return {
    failed: !!src && failedImages.has(src),
    tooSmall: isSmall || (!!src && tinyImages.has(src)),
    onError: () => {
      if (!src) return;
      remember(failedImages, src);
      bump((n) => n + 1);
    },
    onTooSmall: (hostW) => {
      if (!key) return;
      if (!keptVerdict(key)) {
        smallVerdicts.delete(key);
        smallVerdicts.set(key, { dpr: window.devicePixelRatio || 1, vw: window.innerWidth, hostW });
        if (smallVerdicts.size > FAILED_MAX) smallVerdicts.delete(smallVerdicts.keys().next().value!);
      } // called again by every render while the verdict holds: the one already kept (with its noted width) stays
      setSmall(key);
    },
    hostMoved,
    onFrameChange,
  };
}
// The natural size of each lead picture that has loaded, kept across remounts like the failed ones. The fit is worked
// out from it and the frame's size at each draw, so it is never one frame's answer reused in another. Capped; the oldest
// is forgotten first.
const naturals = new Map<string, { w: number; h: number }>();
// The pictures that have loaded in this page, kept like the failed ones: shown again at once when a list comes back.
const loaded = new Set<string>();

type Fit = "cover" | "contain" | "small";

// A picture shown more than twice its natural size (in device pixels) is a blur, so it stays at its natural size instead.
const ENLARGE_MAX = 2;
// A picture under this many pixels in either direction, or one that would need more than this many times its size to
// fill its frame, is not a picture worth showing: it goes the way of a failed one.
const PICTURE_MIN = 160;
const ENLARGE_FAIL = 4;

/**
 * Whether a picture fills its frame (cropped) or sits whole in it (letterboxed). It fills when the crop keeps at least
 * three quarters of it in both directions: a picture close to the frame's shape. A portrait, a square or a panorama in a
 * landscape frame would lose most of itself, so it is shown whole on the frame's background instead. The frame never
 * changes size, so the row does not move when the picture's shape is learned. A picture the chosen fit would enlarge
 * more than twice (device pixels over natural pixels) is shown at its natural size, centred ("small"); one that is
 * very small, or would need more than four times, is "failed": the caller treats it like a picture that did not load.
 * Every size must be measured (above 0): a frame that is not laid out yet has no fit.
 */
function fitOf(w: number, h: number, bw: number, bh: number, dpr: number): Fit | "failed" {
  const r = w / h / (bw / bh);
  const fit = Math.min(r, 1 / r) >= 0.75 ? "cover" : "contain";
  const sx = (bw * dpr) / w;
  const sy = (bh * dpr) / h;
  const need = fit === "cover" ? Math.max(sx, sy) : Math.min(sx, sy);
  if (Math.min(w, h) < PICTURE_MIN || need > ENLARGE_FAIL) return "failed";
  return need > ENLARGE_MAX ? "small" : fit;
}

/** The nearest ancestor that scrolls on its own (the list pane), or null for the page: an observer's margin only widens its root. */
function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if (o === "auto" || o === "scroll") return p;
  }
  return null;
}

/**
 * A list row's lead picture. When it cannot be shown (the image proxy refuses the format, the file is gone) the
 * picture and its `frame` (the box that holds its place) are removed together, so no layout keeps an empty box.
 * The one place that rule lives; every layout draws its picture through here and reads the same `failure` (from
 * useImageFailure) to lay the rest of the row out as a row without a picture. (The article itself says "Image not
 * shown" in place of an image; a list row just drops it.) `shaped`: the picture is a lead in a wide frame, cut to
 * the frame only when its shape is close to it (fitOf); a thumbnail is always cut to its square. A shaped picture fitOf
 * calls "failed" (very small, or needing more than four times its size) is treated as one that did not load.
 */
export function ListImage({ src, failure, className, frame, shaped }: { src: string; failure: ImageFailure; className?: string; frame?: { className?: string }; shaped?: boolean }) {
  const [, bump] = useState(0);
  // The frame's size as laid out now (0 while it is not laid out: a collapsed pane, a hidden tab), measured again when it changes.
  const [box, setBox] = useState({ w: 0, h: 0 });
  const el = useRef<HTMLImageElement>(null);
  const release = useRef<() => void>(() => undefined);
  // The address is given to the picture only when it is near the screen and a place to load is free (takeImageSlot),
  // so a list never holds all the browser's connections. One already loaded once comes from the cache, with no wait.
  // Keyed on the address: a row reused for another picture starts again, waiting for the screen and a place.
  const [readyFor, setReadyFor] = useState<string | null>(() => (loaded.has(src) ? src : null));
  const ready = readyFor === src || loaded.has(src);
  useEffect(() => {
    if (ready || failure.failed) return;
    let granted = false;
    let cancel: () => void = () => undefined;
    const ask = () => {
      cancel = takeImageSlot(() => {
        granted = true;
        setReadyFor(src);
      });
      release.current = cancel;
    };
    if (!el.current || typeof IntersectionObserver === "undefined") {
      ask();
      return () => {
        if (!granted) cancel();
      };
    }
    const watch = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        watch.disconnect();
        ask();
      },
      { root: scrollParent(el.current), rootMargin: "600px 0px" },
    );
    watch.observe(el.current);
    return () => {
      watch.disconnect();
      if (!granted) cancel();
    };
  }, [src, ready, failure.failed]);
  // The place a loading picture holds is given back when its row leaves the page.
  useEffect(() => () => release.current(), [src]);
  const natural = shaped ? naturals.get(src) : undefined;
  // No fit while the frame or the picture has no size: it is filled until both are known, then worked out each time either changes.
  const verdict = natural && box.w && box.h ? fitOf(natural.w, natural.h, box.w, box.h, window.devicePixelRatio || 1) : "cover";
  const mark = useRef<HTMLSpanElement>(null); // the marker drawn in place of a picture dropped for its size
  const gone = failure.failed || (!!shaped && (failure.tooSmall || verdict === "failed"));
  useEffect(() => {
    if (shaped && !failure.failed && verdict === "failed") failure.onTooSmall(mark.current?.parentElement?.clientWidth);
  });
  // The frame measured for a verdict is not kept once the verdict is forgotten: set in the render that sees it, so the
  // old size is never judged again, and the picture is measured afresh.
  const [wasSmall, setWasSmall] = useState(failure.tooSmall);
  if (wasSmall !== failure.tooSmall) {
    setWasSmall(failure.tooSmall);
    if (wasSmall) setBox({ w: 0, h: 0 });
  }
  // A picture dropped for its size leaves nothing to measure, so the space it was drawn in is watched instead: when that
  // gets another width (the pane dragged), the verdict is forgotten and the picture tried again. A row that remounts
  // with a verdict kept from before (useImageFailure) compares that width with the one noted when it was dropped, before
  // anything is painted. The window turning (resize, pixel ratio) is watched by useImageFailure.
  // shortcut: Gazette drops a downgraded story's picture and this marker with it, so dragging the pane does not bring the
  // picture back there (a window resize or a pixel-ratio change does); observe the story host instead if that matters.
  const droppedForSize = !failure.failed && !!shaped && gone;
  const { onFrameChange, hostMoved } = failure;
  useLayoutEffect(() => {
    const host = mark.current?.parentElement;
    if (!droppedForSize || !host) return;
    const width = host.clientWidth;
    if (hostMoved(width)) {
      onFrameChange();
      return;
    }
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(() => {
      if (Math.abs(host.clientWidth - width) >= 1) onFrameChange();
    });
    watch.observe(host);
    return () => watch.disconnect();
  }, [droppedForSize, onFrameChange, hostMoved]);
  // The frame's size, now and whenever it changes.
  useLayoutEffect(() => {
    const img = el.current;
    if (!shaped || !img) return;
    const measure = () => setBox((b) => (b.w === img.clientWidth && b.h === img.clientHeight ? b : { w: img.clientWidth, h: img.clientHeight }));
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const watch = new ResizeObserver(measure);
    watch.observe(img);
    return () => watch.disconnect();
  }, [shaped, gone]);
  if (gone) return droppedForSize ? <span ref={mark} hidden /> : null;
  const fit: Fit = verdict === "failed" ? "cover" : verdict;
  // A small picture is drawn at its natural size in device pixels (natural over the pixel ratio in CSS pixels), centred:
  // the padding leaves it a content box of that size, which object-scale-down never enlarges past.
  const dpr = window.devicePixelRatio || 1;
  const small = fit === "small" && natural ? { paddingInline: Math.max(0, (box.w - natural.w / dpr) / 2), paddingBlock: Math.max(0, (box.h - natural.h / dpr) / 2) } : undefined;
  const img = (
    <img
      ref={el}
      src={ready ? src : undefined}
      alt=""
      decoding="async"
      style={small}
      className={cn(fit === "cover" ? "object-cover" : fit === "small" ? "object-scale-down" : "object-contain", className)}
      onLoad={(e) => {
        release.current();
        loaded.delete(src);
        loaded.add(src);
        if (loaded.size > FAILED_MAX) loaded.delete(loaded.values().next().value!);
        if (!shaped) return;
        const img = e.currentTarget;
        setBox((b) => (b.w === img.clientWidth && b.h === img.clientHeight ? b : { w: img.clientWidth, h: img.clientHeight }));
        const had = naturals.get(src);
        if (!img.naturalWidth || !img.naturalHeight || (had && had.w === img.naturalWidth && had.h === img.naturalHeight)) return;
        if (Math.min(img.naturalWidth, img.naturalHeight) < PICTURE_MIN) remember(tinyImages, src);
        naturals.delete(src);
        naturals.set(src, { w: img.naturalWidth, h: img.naturalHeight });
        if (naturals.size > FAILED_MAX) naturals.delete(naturals.keys().next().value!);
        bump((n) => n + 1);
      }}
      onError={() => {
        release.current();
        failure.onError();
      }}
    />
  );
  return frame ? <div className={frame.className}>{img}</div> : img;
}
export function StarButton({ item, onToggleStar, className }: { item: Card; onToggleStar: (i: Card) => void; className?: string }) {
  const tabIndex = useRowTabIndex();
  return (
    <button
      type="button"
      tabIndex={tabIndex}
      onClick={() => onToggleStar(item)}
      aria-pressed={item.starred}
      aria-label={rowControlName("Star", item)}
      className={cn(
        "hit-row pointer-events-auto relative z-10 inline-flex items-center justify-center rounded-lg",
        item.starred ? "text-star" : "text-fg2 hover:text-fg",
        className,
      )}
    >
      <Icon of={Star} fill={item.starred ? "currentColor" : "none"} />
    </button>
  );
}

/** The "More" button and its menu: also the target of long-press and the swipe's More action. */
export function RowMenu({
  item,
  actions,
  revealOnHover = false,
  ranges = true,
  className,
}: {
  item: Card;
  actions: RowMenuActions;
  /** Laid over a picture or text: shown on hover or focus where there is a mouse (index.css, Row controls). */
  revealOnHover?: boolean;
  /** Offer Mark above and Mark below. A page that is not in date order (the Gazette) has no above or below. */
  ranges?: boolean;
  className?: string;
}) {
  // Only the menu that opens and the one that closes draw again: the others see the same answer.
  const open = useStoreSelector(rowMenuStore, (openId) => openId === item.id);
  // Whether the menu opened from its button or a key with something focused, as opposed to a long press, a swipe or a
  // mouse's context menu, which open it from the row wherever focus is (rowMenuFromFocus). Only the first gets focus
  // back on close.
  const [hadFocus, setHadFocus] = useState(false);
  // Read in the render that opens the menu, however it opened (its button, a long press, the context-menu key), before
  // the menu takes focus.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setHadFocus(rowMenuFromFocus() && !!document.activeElement && document.activeElement !== document.body);
  }
  const canShare = canNativeShare();
  const muted = item.muted_by !== null && item.muted_by !== undefined;
  const tabIndex = useRowTabIndex();
  return (
    <DropdownMenu.Root open={open} onOpenChange={(o) => {
        // Only its button (a click, Enter, Space, an arrow key) opens it through here.
        if (o) openRowMenu(item.id, true);
        else closeRowMenu();
      }} modal={false}>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          aria-label={rowControlName("More actions", item)}
          tabIndex={tabIndex}
          className={cn(
            "hit-row pointer-events-auto relative z-10 inline-flex items-center justify-center rounded-lg text-fg2 hover:text-fg",
            revealOnHover && "row-reveal",
            className,
          )}
        >
          <Icon of={MoreIcon} />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" sideOffset={4} popoverWidth="min-w-56"
          // Read by focusOrigin (ui/kit): a dialog opened from this menu gives focus back only where this menu would.
          data-no-focus-return={hadFocus ? undefined : ""}
          onCloseAutoFocus={(e) => {
            // Long-press and swipe open the menu without focus in the row; let focus stay where the user is. By the
            // time this runs the menu is gone, so the page's focus is already on the body: ask what it was at the start.
            if (!hadFocus) e.preventDefault();
            setHadFocus(false);
          }}
        >
          <ActionItem id="star" state={{ on: item.starred }} fill={item.starred} onSelect={() => actions.toggleStar(item)} />
          {muted ? (
            <>
              <ActionItem id="restore" onSelect={() => actions.restore(item)} />
              {item.muted_by_name !== null ? <ActionItem id="editRule" onSelect={() => actions.editRule(item)} /> : null}
            </>
          ) : (
            <>
              <ActionItem id="read" state={{ on: item.read }} onSelect={() => actions.toggleRead(item)} />
              {ranges ? (
                <>
                  <ActionItem id="markAbove" disabled={actions.noRange} onSelect={() => actions.markAbove(item)} />
                  <ActionItem id="markBelow" disabled={actions.noRange} onSelect={() => actions.markBelow(item)} />
                </>
              ) : null}
              <ActionItem id="mute" onSelect={() => actions.muteSimilar(item)} />
            </>
          )}
          <DropdownMenu.Separator className="my-1 h-px bg-line" />
          <ActionItem id="editFeed" onSelect={() => actions.manageFeed(item)} />
          <ActionItem id="openOriginal" onSelect={() => actions.openOriginal(item)} />
          <ActionItem id="copyLink" onSelect={() => actions.copyLink(item)} />
          {canShare ? <ActionItem id="share" onSelect={() => actions.share(item)} /> : null}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** One row-menu item, its words and glyph read from the action table (lib/itemActionTable.ts). `fill` draws a filled glyph (a starred article). */
function ActionItem({ id, state, fill, disabled, onSelect }: { id: ActionId; state?: ActionState; fill?: boolean; disabled?: boolean; onSelect: () => void }) {
  return (
    <DropdownMenu.Item disabled={disabled} onSelect={onSelect}>
      <Icon of={actionIcon(id, state)} fill={fill ? "currentColor" : "none"} />
      {actionLabel(id, state)}
    </DropdownMenu.Item>
  );
}

/**
 * The word an unread row adds to its link's accessible name. It is the value of data-row-unread, and index.css draws it
 * as generated text after the title (`content: ", " attr(data-row-unread)`), so the word lives only here: a link named
 * by its content has no aria-label to compare with the visible text (issue #513, web/uat/row-name.mjs).
 */
const UNREAD_WORD = "unread";

/** What every layout's row link takes: the row-link class (the whole row is its hit area), any layout classes, and the unread flag. */
export function rowLinkProps(item: Pick<Card, "read">, className = ""): { className: string; "data-row-unread": string | undefined } {
  return { className: className ? `row-link ${className}` : "row-link", "data-row-unread": item.read ? undefined : UNREAD_WORD };
}

/** A row control's name: the action, then the article it acts on, so a list of buttons or a voice command can tell rows apart. */
const rowControlName = (action: string, item: Card): string => `${action}: ${item.title || "Untitled"}`;

/** The publish time as a machine-readable <time> (ISO date) with the relative text. One place for every layout. */
export function PublishedTime({ item, className }: { item: Pick<Card, "published_at">; className?: string }) {
  return (
    <time dateTime={new Date(item.published_at * 1000).toISOString()} className={className}>
      {relativeTime(item.published_at)}
    </time>
  );
}

/**
 * The "[dot] [icon] source · time" meta row shared by the cards, compact, inbox and editorial layouts. In a list of one
 * feed (useOneFeed) the source and its icon are left out.
 */
export function SourceTimeMeta({ item, feed, dot, end }: { item: Card; feed: Feed | undefined; dot?: React.ReactNode; end?: React.ReactNode }) {
  const oneFeed = useOneFeed();
  return (
    <div className="flex items-center gap-1.5 text-xs text-fg2">
      {dot}
      {oneFeed ? null : (
        <>
          <FeedIcon src={feed?.icon} title={item.source} />
          <span className="truncate">{item.source}</span>
          <span aria-hidden="true">·</span>
        </>
      )}
      <PublishedTime item={item} className="shrink-0" />
      {end ? <div className="ml-auto flex shrink-0 items-center">{end}</div> : null}
    </div>
  );
}

/**
 * The star and More of a picture layout's row (Editorial, Cards), drawn at the end of the row's source line so they take
 * no line of their own. Where the row swipes (`swipe`) and the only pointer is a finger, they stay in the accessibility
 * tree and the tab order but leave the layout (index.css, `row-swipe-aside`): the swipe and the long press already do
 * what they do, and a keyboard or a screen reader that reaches one sees it.
 */
export function RowActions({ item, onToggleStar, actions, swipe }: { item: Card; onToggleStar: (i: Card) => void; actions: RowMenuActions; swipe?: boolean }) {
  const aside = swipe ? "row-touch-unseen" : undefined;
  return (
    <div className={cn("relative z-10 -my-2 -mr-2 flex items-center", swipe && "row-swipe-aside")}>
      <StarButton item={item} onToggleStar={onToggleStar} className={aside} />
      <RowMenu item={item} actions={actions} className={aside} />
    </div>
  );
}