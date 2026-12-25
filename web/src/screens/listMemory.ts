import type { VirtualItem } from "@tanstack/react-virtual";
import type { Scope } from "@/api/types";
import { bringBack, onBecameUnread, onUnreadSaved, scopeKey } from "@/api/queries";
import type { Anchor, Mark } from "./usePlace";
import { awayReturnAt, coveredList, listPlace, newPageLoad, rememberListTop, returnedToList } from "@/lib/listPlace";

// Scroll and selection memory per list, so "back" lands where you were
// (design 3.4: one restore path). Module scope: survives route changes.
interface ListMemory {
  /** The article the list goes back to; null when the reader left it at its top. */
  place: Anchor | null;
  /** The list's `as_of` when it was left: another one when it comes back means the list was refetched since (new
   * arrivals, a resync, mark-all), and it starts at its top. */
  asOf?: string;
  /** Row heights measured on the last visit, and what they were measured for (layout, columns, width bucket, text
   * size), so the rows come back in place in the first frame. `ctx`: what the heights of the others were guessed for. */
  sizes?: { sig: string; ctx: { width: number; rem: number }; items: VirtualItem[] };
  selectedId?: string;
  /** Rows swiped or marked away in Unread, so leaving the list and coming back keeps them gone. */
  hidden: ReadonlySet<string>;
  /** Articles marked read in this Unread list on purpose, in a page layout too: undone, it is to have them again
   * (bringBack, which says what the number is). */
  marked: Map<string, number>;
  /** Where the list was when rows left it, for when they come back, by article and in the order they left. */
  went: Map<string, Mark>;
  /** How often the reader has scrolled the list, and how often an article beside it was opened, changed or closed. */
  scrolls: number;
  opens: number;
  /** Ids already sent by mark-read-on-scroll. */
  sentByScroll: Set<string>;
  /** Rows actually rendered in the visible window at some point (not just overscan), so a mark-on-scroll
   * settle after a remount still knows what was genuinely seen before the list was last unmounted. */
  seenByScroll: Set<string>;
  /** When the list was last left (unmounted). */
  leftAt?: number;
}
const MEMORY_CAP = 100;

export const memory = new Map<string, ListMemory>();
/** The page load has shown its first list, which is the only one that goes back to a remembered place. */
export const placeState = { restored: false };
export const memoryFor = (key: string): ListMemory => {
  let m = memory.get(key);
  if (!m) {
    m = { place: null, hidden: new Set(), marked: new Map(), went: new Map(), scrolls: 0, opens: 0, sentByScroll: new Set(), seenByScroll: new Set() };
    memory.set(key, m);
    // Bounded: every scope (each partial search string too) adds an entry. Map order is insertion order, so the
    // oldest go first; a touched entry is re-inserted below to stay recent.
    while (memory.size > MEMORY_CAP) {
      const oldest = memory.keys().next().value;
      if (oldest === undefined) break;
      memory.delete(oldest);
    }
  } else {
    memory.delete(key);
    memory.set(key, m);
  }
  return m;
};

/** As list `key` opens: a list left before the reader came back from AWAY_MS or more away (lib/listPlace) opens at
 * its top, as after a new page load: only the rows read, sent and hidden are kept. Not one opened with an article
 * (`open`), nor one paging reached, nor the one the article being closed covered: that article is the reader's place.
 * Nor the one on screen at that return, which went to its newest article then. */
export function openingMemory(key: string, open: boolean): void {
  const m = memory.get(key);
  if (!m || open || m.place?.fit === "center" || m.leftAt === undefined || m.leftAt >= awayReturnAt() || key === coveredList() || key === returnedToList()) return;
  memory.set(key, { place: null, hidden: m.hidden, marked: m.marked, went: new Map(), scrolls: 0, opens: 0, sentByScroll: m.sentByScroll, seenByScroll: m.seenByScroll });
}

// An article that becomes unread again (undo, mark unread) while its list is not mounted must not stay hidden.
onBecameUnread((ids) => {
  const back = new Set(ids);
  for (const m of memory.values()) if (ids.some((id) => m.hidden.has(id))) m.hidden = new Set([...m.hidden].filter((x) => !back.has(x)));
});
onUnreadSaved((qc, ids) => {
  for (const [key, m] of memory) {
    const its = new Map(ids.flatMap((id) => (m.marked.has(id) ? [[id, m.marked.get(id)!]] : [])));
    for (const id of its.keys()) m.marked.delete(id);
    if (its.size && bringBack(qc, key, its)) m.asOf = undefined; // read again for the Undo, which keeps the place
  }
});

/**
 * The article reached by Next or Previous is where the list should be when the reader goes back to it. `after`: the next
 * one still to be read, when opening `id` takes it out of the list (Unread): a page loaded from here on finds that one,
 * so the device keeps it, at the same spot, if `id` was the one it kept. `order`: the list they are in.
 */
export function rememberListPlace(scope: Scope, id: string, order: readonly string[], after?: string): void {
  const key = scopeKey(scope);
  const m = memoryFor(key);
  m.selectedId = id;
  m.place = { id, fit: "center", among: order.map((i) => ({ id: i })) };
  m.opens++;
  const kept = after ? listPlace(key) : null;
  if (after && kept?.id === id) rememberListTop(key, { id: after, y: kept.y });
}

/** Forget remembered scroll and selection, as a new page load does (tests). */
export function clearListMemory(): void {
  memory.clear();
  placeState.restored = false;
  newPageLoad();
}
