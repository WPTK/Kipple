import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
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
 * Whether a list row's lead picture can be shown, and how. `failed` is a picture that did not load: it is gone from every
 * layout. `tooSmall` is a picture too small for this row's frame (fitOf): it is read only by the callers that draw it in
 * a shaped frame (ListImage `shaped`), so the same picture still shows in a square thumbnail. The row works it out on
 * every render from facts about the picture (its natural size, kept per address) and its own frame as measured now: no
 * verdict is kept anywhere, so none can be read in another frame. A row that shapes its picture draws a FrameProbe,
 * which is how it measures its frame whether the picture is drawn or not.
 */
export interface ImageFailure {
  failed: boolean;
  tooSmall: boolean;
  onError: () => void;
  /** The picture loaded: its natural size is recorded for its address. */
  onLoad: (img: HTMLImageElement) => void;
  /** Given to the FrameProbe's frame element. */
  probe: (el: HTMLElement | null) => void;
  /** How ListImage draws a shaped picture: its fit, the frame and natural sizes it was worked out from. "pending": the
   * size is known but the frame is not measured yet (only before the first paint), so nothing is drawn. */
  look: { fit: Fit | "failed" | "pending"; frame: Frame | null; natural: Size | undefined };
}

interface Size {
  w: number;
  h: number;
}
interface Frame extends Size {
  dpr: number;
}

// Addresses that failed to load, kept across remounts: a list that comes back (from an article) lays a failed picture
// out without its box from the first render, so the scroll position it restores is not moved when the picture fails
// again. Capped; the oldest is forgotten first.
const FAILED_MAX = 500;
const failedImages = new Set<string>();
// The natural size of each picture that has loaded, kept across remounts like the failed ones: a fact about the picture
// alone, so any row showing the address can work its fit out before it draws anything. Capped apart from the failed
// ones, and much higher: an entry is two numbers, and one forgotten while its row is still mounted would draw that row's
// dropped picture again until it loaded.
export const NATURAL_MAX = 5000;
const naturals = new Map<string, Size>();

function remember<T>(map: Map<string, T>, src: string, value: T, max: number): void {
  map.delete(src);
  map.set(src, value);
  if (map.size > max) map.delete(map.keys().next().value!);
}
function rememberFailed(src: string): void {
  failedImages.delete(src);
  failedImages.add(src);
  if (failedImages.size > FAILED_MAX) failedImages.delete(failedImages.values().next().value!);
}

const ratio = (): number => window.devicePixelRatio || 1;
/** The frame as the probe is laid out now, at the pixel ratio of now; the one before when nothing changed. */
function frameOf(probe: HTMLElement, was: Frame | null): Frame {
  const now = { w: probe.clientWidth, h: probe.clientHeight, dpr: ratio() };
  return was && was.w === now.w && was.h === now.h && was.dpr === now.dpr ? was : now;
}

// One ResizeObserver and one pixel-ratio watcher for every row that draws a FrameProbe. They hold callbacks for the
// mounted rows and nothing else: a measurement or a verdict is each row's own. A change is applied before the browser
// paints (flushSync: these run before paint), so a frame that changes size never paints once with the old fit.
const frameWatchers = new Map<Element, () => void>();
let frameObserver: ResizeObserver | undefined;
// True while a row starts watching (inside its layout effect, where React cannot flush): an observer that answers at
// once then has its change applied by the effect's own render, which also lands before paint.
// The guard exists for synchronous test doubles of ResizeObserver, which answer inside observe().
let starting = false;
function watchFrame(el: Element, onChange: () => void): () => void {
  if (typeof ResizeObserver === "undefined") return () => undefined;
  frameObserver ??= new ResizeObserver((entries) => {
    const run = () => {
      for (const e of entries) frameWatchers.get(e.target)?.();
    };
    if (starting) run();
    else flushSync(run);
  });
  frameWatchers.set(el, onChange);
  starting = true;
  try {
    frameObserver.observe(el);
  } finally {
    starting = false;
  }
  return () => {
    frameWatchers.delete(el);
    frameObserver?.unobserve(el);
    if (!frameWatchers.size) {
      frameObserver?.disconnect();
      frameObserver = undefined;
    }
  };
}

// Zooming or moving the window to a screen with another pixel ratio does not always fire a resize, so the ratio is
// watched (a query for the ratio of now, asked again after each change).
const ratioWatchers = new Set<() => void>();
let ratioQuery: MediaQueryList | undefined;
function onRatioChange(): void {
  armRatio();
  flushSync(() => {
    for (const f of [...ratioWatchers]) f();
  });
}
function armRatio(): void {
  ratioQuery?.removeEventListener?.("change", onRatioChange);
  ratioQuery = typeof window.matchMedia === "function" ? window.matchMedia(`(resolution: ${ratio()}dppx)`) : undefined;
  ratioQuery?.addEventListener?.("change", onRatioChange);
}
function watchRatio(onChange: () => void): () => void {
  ratioWatchers.add(onChange);
  if (ratioWatchers.size === 1) armRatio();
  return () => {
    ratioWatchers.delete(onChange);
    if (!ratioWatchers.size) {
      ratioQuery?.removeEventListener?.("change", onRatioChange);
      ratioQuery = undefined;
    }
  };
}

export function useImageFailure(src: string | null | undefined): ImageFailure {
  const [, bump] = useState(0);
  // The row's frame as last measured, with the pixel ratio of that moment (null until its FrameProbe is measured).
  const [frame, setFrame] = useState<Frame | null>(null);
  const [probeEl, setProbeEl] = useState<HTMLElement | null>(null);
  // One function for the row's life, so React does not detach and attach the probe on every render. A probe that goes
  // takes its measure with it: a probe drawn again is measured again before anything is decided from it.
  const [probe] = useState(() => (el: HTMLElement | null) => {
    setProbeEl(el);
    if (!el) setFrame(null);
  });
  // Measured before the first paint, then whenever the frame or the pixel ratio changes, for as long as the row is drawn.
  useLayoutEffect(() => {
    if (!probeEl) return;
    const measure = () => setFrame((f) => frameOf(probeEl, f));
    measure();
    const stopFrame = watchFrame(probeEl, measure);
    const stopRatio = watchRatio(measure);
    return () => {
      stopFrame();
      stopRatio();
    };
  }, [probeEl]);
  const natural = src ? naturals.get(src) : undefined;
  let fit: ImageFailure["look"]["fit"];
  if (!natural) fit = "cover"; // first sight: drawn, and worked out once it loads
  else if (Math.min(natural.w, natural.h) < PICTURE_MIN) fit = "failed"; // too small in any frame
  else if (!frame) fit = "pending";
  else if (!frame.w || !frame.h) fit = "pending"; // a frame not laid out (a hidden pane) has no fit: nothing is drawn only to be dropped
  else fit = fitOf(natural.w, natural.h, frame.w, frame.h, frame.dpr);
  return {
    failed: !!src && failedImages.has(src),
    tooSmall: fit === "failed",
    onError: () => {
      if (!src) return;
      rememberFailed(src);
      bump((n) => n + 1);
    },
    onLoad: (img) => {
      if (!src || !img.naturalWidth || !img.naturalHeight) return;
      const had = naturals.get(src);
      if (!had || had.w !== img.naturalWidth || had.h !== img.naturalHeight) remember(naturals, src, { w: img.naturalWidth, h: img.naturalHeight }, NATURAL_MAX);
      if (probeEl) setFrame((f) => frameOf(probeEl, f));
      bump((n) => n + 1);
    },
    probe,
    look: { fit, frame, natural },
  };
}

/**
 * An invisible copy of a shaped picture's frame, laid out where the frame is laid out but taking no room: how a row
 * measures its frame whether the picture is drawn or not (dropped as too small, or not decided yet). It is drawn in the
 * row's positioned host (the story or card), which stays mounted for as long as the row is. `layers`: the class names of
 * the boxes from that host's padding box down to the frame, outermost first, the same ones the frame is drawn with, so
 * the copy has the frame's size in every column count, container width and setting. Out of the flow, so it moves nothing.
 */
export function FrameProbe({ failure, layers }: { failure: ImageFailure; layers: string[] }) {
  let probe: React.ReactNode = null;
  for (let i = layers.length - 1; i >= 0; i--) {
    probe = (
      <div ref={i === layers.length - 1 ? failure.probe : undefined} className={layers[i]}>
        {probe}
      </div>
    );
  }
  return (
    <div aria-hidden="true" data-frame-probe="" className="pointer-events-none invisible absolute inset-x-0 top-0 h-0 overflow-hidden">
      {probe}
    </div>
  );
}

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
 * calls "failed" (very small, or needing more than four times its size) is treated as one that did not load. A shaped
 * picture's row draws a FrameProbe: the fit is worked out from it (useImageFailure), never from the picture's own box.
 */
export function ListImage({ src, failure, className, frame, shaped }: { src: string; failure: ImageFailure; className?: string; frame?: { className?: string }; shaped?: boolean }) {
  const el = useRef<HTMLImageElement>(null);
  const release = useRef<() => void>(() => undefined);
  // The address is given to the picture only when it is near the screen and a place to load is free (takeImageSlot),
  // so a list never holds all the browser's connections. One already loaded once comes from the cache, with no wait.
  // Keyed on the address: a row reused for another picture starts again, waiting for the screen and a place.
  const [readyFor, setReadyFor] = useState<string | null>(() => (loaded.has(src) ? src : null));
  const ready = readyFor === src || loaded.has(src);
  const look = shaped ? failure.look : undefined;
  const gone = failure.failed || look?.fit === "failed" || look?.fit === "pending";
  useEffect(() => {
    if (ready || gone) return;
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
  }, [src, ready, gone]);
  // The place a loading picture holds is given back when its row leaves the page.
  useEffect(() => () => release.current(), [src]);
  // ...and at once when the picture stops being drawn while it waits or loads (no load or error will come to give it back).
  useEffect(() => {
    if (gone) release.current();
  }, [gone]);
  if (gone) return null;
  const fit: Fit = look && look.fit !== "failed" && look.fit !== "pending" ? look.fit : "cover";
  // A small picture is drawn at its natural size in device pixels (natural over the pixel ratio in CSS pixels), centred:
  // the padding leaves it a content box of that size, which object-scale-down never enlarges past.
  const box = look?.frame;
  const natural = look?.natural;
  const small = fit === "small" && natural && box ? { paddingInline: Math.max(0, (box.w - natural.w / box.dpr) / 2), paddingBlock: Math.max(0, (box.h - natural.h / box.dpr) / 2) } : undefined;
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
        failure.onLoad(e.currentTarget);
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

/**
 * The publish time as a machine-readable <time> (ISO date) with the relative text. One place for every layout. A number
 * too large for a date has no ISO form: the text stands alone then.
 */
export function PublishedTime({ item, className }: { item: Pick<Card, "published_at">; className?: string }) {
  const at = new Date(item.published_at * 1000);
  return (
    <time dateTime={Number.isNaN(at.getTime()) ? undefined : at.toISOString()} className={className}>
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
          <span dir="auto" className="truncate">{item.source}</span>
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