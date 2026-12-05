// Where the reader was in each list, kept on the device so a reload or a reopened app comes back to the same article
// (#481). The in-page list memory (ListPane) handles going back from an article; this is only for the first list a
// page load shows. Searches are not kept. The place is the article at the top of the list, not a pixel offset: after
// a reload the rows are measured again and new articles may have arrived above it, so only the article itself still
// points at the right spot. An article that has since left the list (read in Unread, trimmed) means the list starts
// at the top, and the place is forgotten. So does a place the reader left AWAY_MS or more before the page loaded
// (#965). The place of the list on screen is stamped when the reader leaves it: for another screen, or by hiding or
// leaving the page. A browser that throws a hidden tab away has hidden it first.

import { AWAY_MS } from "./away";

export const LIST_PLACE_KEY = "kipple.listPlace.v1";
/** Lists remembered: the most recently scrolled ones. */
export const LIST_PLACE_CAP = 30;

/** `at`: when the article became the top one. `left`: when the page was last hidden or left with this list on it. */
type Places = Record<string, { id: string; at: number; left?: number }>;

/** When this page loaded: how long ago the reader left is judged from here, not from when a list is first shown. */
let loadedAt = Date.now();
/** The list on screen, or the one an article covers on a phone; null for one with no place (a search). */
let showing: string | null = null;

/** Tests: a new page load. */
export function newPageLoad(): void {
  loadedAt = Date.now();
  showing = null;
}

/** Say whose place is stamped when the reader leaves the page. The list shown before is left now. */
export function showingPlaceList(key: string | null): void {
  if (key !== showing) stampLeft();
  showing = key;
}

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
  if (showing === null) return;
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
  if (document.visibilityState === "hidden") stampLeft();
});

/** The article at the top of list `key` when the reader left it, if that was less than AWAY_MS before this page loaded. */
export function listPlace(key: string): string | null {
  const p = read()[key];
  if (!p || typeof p.id !== "string") return null;
  return loadedAt - (p.left ?? p.at) < AWAY_MS ? p.id : null;
}

/** Record the article at the top of list `key`; null when the list is at its top (nothing to come back to). */
export function rememberListTop(key: string, id: string | null): void {
  const p = read();
  if (id === null) {
    if (!(key in p)) return;
    delete p[key];
    return write(p);
  }
  if (p[key]?.id === id) return;
  p[key] = { id, at: Date.now() };
  const keys = Object.keys(p);
  if (keys.length > LIST_PLACE_CAP) {
    for (const k of keys.sort((a, b) => (p[a]?.at ?? 0) - (p[b]?.at ?? 0)).slice(0, keys.length - LIST_PLACE_CAP)) delete p[k];
  }
  write(p);
}
