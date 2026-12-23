// Where the reader was in each list, kept on the device so a reload or a reopened app comes back to the same article
// (#481). The in-page list memory (ListPane) handles going back from an article; this is only for the first list a
// page load shows. Searches are not kept. The place is the article at the top of the list and how far its top is from the
// list's, not a pixel offset: after a reload the rows are measured again and new articles may have arrived above it, so
// only the article itself still points at the right spot. An article that has since left the list (read in Unread, trimmed) means the list starts
// at the top, and the place is forgotten. So does a place the reader left AWAY_MS or more before the page loaded
// (#965), unless the page loaded on an article covering that list: going back from an article keeps the place,
// however long it was open. The place of the list on screen, or covered by an article, is stamped when the reader
// leaves it: for another screen, or by hiding or leaving the page. Only a list this page load has had on screen, or
// the one it loaded on an article over, is stamped. A browser that throws a hidden tab away has hidden
// it first. A return from AWAY_MS or more away counts as a new page load for every list but two: the one on screen,
// which goes to its newest article itself (drawn again later, it keeps where the reader then is), and the one an
// open article covers (a search too), which keeps its place
// until the reader is back on it. Lists left before the return open at their top (awayReturnAt).
// shortcut: one place per list per device, so two tabs on the same list overwrite each other's place and stamp;
// upgrade if use in several tabs at once is reported.

import { AWAY_MS } from "./away";

export const LIST_PLACE_KEY = "kipple.listPlace.v1";
/** Lists remembered: the most recently scrolled ones. */
export const LIST_PLACE_CAP = 30;

/** The article a list is on, and how far its top is below the top of the list (negative: it is partly scrolled out). */
export interface ListPlace {
  id: string;
  y: number;
}

/** `at`: when the article became the top one. `left`: when the page was last hidden or left with this list on it. `y` is
 * missing from a place an older version kept: the article is then brought to the top. */
type Places = Record<string, { id: string; y?: number; at: number; left?: number }>;

/** When this page loaded: how long ago the reader left is judged from here, not from when a list is first shown. */
let loadedAt = Date.now();
/** The list on screen, or the one an article covers on a phone; null for one with no place (a search). */
let showing: string | null = null;
/** The list an open article covers on a phone, a search included; null when none does. */
let covering: string | null = null;
/** The address this page loaded at: only a list named there is named by the load. */
let loadPath = location.pathname;
/** The list an article covered as this page loaded, until that list is shown or a long absence counts as a new load
 * (undefined: the load has named no list yet). */
let coveredAtLoad: string | null | undefined;
/** The lists this page load has had on screen, and the one it loaded on an article over: only their places are
 * stamped, so a list seen only under an article opened from another screen keeps the age of its place. */
const shown = new Set<string>();
/** When the page was hidden, while it is. */
let hiddenAt: number | null = null;
/** When the reader last came back from AWAY_MS or more away with no list on screen or covered (0: not in this page). */
let awayReturn = 0;
/** The list on screen at that return, which went to its newest article then: drawn again (a turn, a new width), it
 * keeps where the reader has been since. */
let shownAtReturn: string | null = null;

/** Tests: a new page load. */
export function newPageLoad(): void {
  loadedAt = Date.now();
  showing = null;
  covering = null;
  loadPath = location.pathname;
  coveredAtLoad = undefined;
  shown.clear();
  hiddenAt = null;
  awayReturn = 0;
  shownAtReturn = null;
}

/** Say whose place is stamped when the reader leaves the page. The list shown before is left now. `cover`: the list
 * an article is open over (its key, a search's too), when that article, not the list itself, is on screen. */
export function showingPlaceList(key: string | null, cover: string | null = null): void {
  if (coveredAtLoad === undefined) coveredAtLoad = cover !== null && location.pathname === loadPath ? key : null;
  else if (cover === null && key === coveredAtLoad) coveredAtLoad = null;
  if (key !== null && (cover === null || key === coveredAtLoad)) shown.add(key);
  if (key !== showing) stampLeft();
  showing = key;
  covering = cover;
}

/** When the reader last came back from AWAY_MS or more away: a list left before then opens at its top, as after a new
 * page load, unless an article still covers it (coveredList). */
export const awayReturnAt = (): number => awayReturn;

/** The list an open article covers now, which keeps its place however long the reader was away. */
export const coveredList = (): string | null => covering;

/** The list that was on screen at the last return from AWAY_MS or more away (shownAtReturn). */
export const returnedToList = (): string | null => shownAtReturn;

function read(): Places {
  try {
    const v = JSON.parse(localStorage.getItem(LIST_PLACE_KEY) ?? "null") as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Places) : {};
  } catch {
    return {};
  }
}

function write(p: Places): void {
  try {
    localStorage.setItem(LIST_PLACE_KEY, JSON.stringify(p));
  } catch {
    /* not kept: the list starts at the top next time */
  }
}

function stampLeft(): void {
  if (showing === null || !shown.has(showing)) return;
  const p = read();
  const place = p[showing];
  if (!place) return;
  place.left = Date.now();
  write(p);
}

// Registered as this module loads, ahead of any list's own listener: a list that saves a last position as the page is
// hidden writes it after this, with that moment as its `at`.
window.addEventListener("pagehide", stampLeft);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    hiddenAt ??= Date.now();
    return stampLeft();
  }
  const now = Date.now();
  // A clock set back meanwhile leaves the time away unknown: it counts as long.
  if (hiddenAt !== null && (now - hiddenAt >= AWAY_MS || now < hiddenAt)) {
    loadedAt = awayReturn = now;
    shownAtReturn = showing;
    if (coveredAtLoad !== covering) coveredAtLoad = null;
    // As after a new page load, only the list on screen or covered now counts as shown.
    const kept = showing !== null && shown.has(showing) ? showing : null;
    shown.clear();
    if (kept !== null) shown.add(kept);
  }
  hiddenAt = null;
});

/** The place of list `key` when the reader left it, if that was less than AWAY_MS before this page loaded,
 * or at any time when this page loaded on an article covering the list. A stamp later than now (a clock set back since)
 * is of unknown age, and too old. */
export function listPlace(key: string): ListPlace | null {
  const p = read()[key];
  if (!p || typeof p.id !== "string") return null;
  const left = p.left ?? p.at;
  if (key !== coveredAtLoad && !(left <= Date.now() && loadedAt - left < AWAY_MS)) return null;
  return { id: p.id, y: typeof p.y === "number" && Number.isFinite(p.y) ? p.y : 0 };
}

/** The article the device holds for list `key`, however old; null when it holds none. */
export const heldArticle = (key: string): string | null => read()[key]?.id ?? null;

/** Record the place of list `key`; null when the list is at its top (nothing to come back to). */
export function rememberListTop(key: string, place: ListPlace | null): void {
  const p = read();
  if (place === null) {
    if (!(key in p)) return;
    delete p[key];
    return write(p);
  }
  const { id, y } = place;
  const was = p[key];
  if (was?.id === id) {
    if (was.y === y) return;
    was.y = y;
    return write(p);
  }
  p[key] = { id, y, at: Date.now() };
  const keys = Object.keys(p);
  if (keys.length > LIST_PLACE_CAP) {
    for (const k of keys.sort((a, b) => (p[a]?.at ?? 0) - (p[b]?.at ?? 0)).slice(0, keys.length - LIST_PLACE_CAP)) delete p[k];
  }
  write(p);
}
