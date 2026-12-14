import { useCallback, useSyncExternalStore } from "react";

/** Whether a media query matches right now; `false` when matchMedia is unavailable. */
export function mediaMatches(query: string): boolean {
  try {
    return window.matchMedia(query).matches;
  } catch {
    return false;
  }
}

/** Subscribe to a media query. Falls back to `false` when matchMedia is unavailable. */
export function useMedia(query: string): boolean {
  // Stable functions per query: an inline subscribe would unsubscribe and resubscribe every render.
  const subscribe = useCallback(
    (cb: () => void) => {
      let m: MediaQueryList | null = null;
      try {
        m = window.matchMedia(query);
        m.addEventListener("change", cb);
      } catch {
        /* no matchMedia */
      }
      return () => m?.removeEventListener("change", cb);
    },
    [query],
  );
  const getSnapshot = useCallback(() => mediaMatches(query), [query]);
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}

/**
 * A device whose only pointer is a finger (no mouse, trackpad or pen anywhere): the one query the style sheet's
 * `row-touch-unseen` rule uses, so what the sheet hides there and what a component adds there agree. Hover does not exist
 * on it, so a control that waits for hover (More on a page layout's rows) is out of reach, and a visible Star takes its place.
 */
export const FINGER_ONLY_QUERY = "not (any-pointer: fine)";
export function useFingerOnly(): boolean {
  return useMedia(FINGER_ONLY_QUERY);
}

/**
 * A short screen: a phone held sideways (about 375 px or less of height). Its chrome has to take less of it. Landscape
 * is part of it, so an upright phone whose keyboard has taken most of the height keeps its layout while you type.
 * Any window that is landscape and 500 px or less tall counts, a short desktop window too: the limit is the height,
 * not the device (the sidebar layout, from 900 px wide, has no tab bar and ignores it). This is the one place the
 * query is written: the components read it with `useShort()`, and the app shell mirrors it as `data-short` on the
 * root element for the style sheet.
 */
export const SHORT_QUERY = "(orientation: landscape) and (max-height: 500px)";
export function useShort(): boolean {
  return useMedia(SHORT_QUERY);
}

/** Where the Show pills no longer fit the title row beside the controls and the feed switch (a short, narrow phone). */
export const NARROW_QUERY = "(max-width: 700px)";
/** The title row has room for the order button beside the other controls: a tablet held upright (820 px) and wider, not a phone held sideways (up to 812 px). */
export const ROOMY_QUERY = "(min-width: 820px)";

/**
 * Wide layout: sidebar plus list plus reader pane, from this width. A media query cannot follow the text size, so it is a
 * constant, not a sum: at the default text size the pane floors (sidebar 200, list 336, article 316, two 24 px gutters; see
 * `columnNeeds` in useWidth.ts) come to exactly this, and a larger text size makes the sidebar and then the list give way
 * before the panes are cut. useMedia.test.tsx asserts the panes fit at it.
 */
export const WIDE_MIN_PX = 900;
export const WIDE_QUERY = `(min-width: ${WIDE_MIN_PX}px)`;
export function useWide(): boolean {
  return useMedia(WIDE_QUERY);
}

/**
 * Below this width the sidebar is an icon rail unless the person has opened it (`sidebarExpanded`): the list and the
 * reader need the room, and at 1024 px a 240 px sidebar left the article about 340 px. From this width the sidebar is
 * the full one unless the person has collapsed it (`sidebarCollapsed`). Between `WIDE_MIN_PX` and this width the three panes still show.
 */
export const RAIL_BELOW_PX = 1100;
export const RAIL_QUERY = `(max-width: ${RAIL_BELOW_PX - 0.02}px)`;
export function useRailRange(): boolean {
  return useMedia(RAIL_QUERY);
}
