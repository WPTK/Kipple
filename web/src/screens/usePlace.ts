import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Virtualizer } from "@tanstack/react-virtual";
import { ApiError } from "@/api/client";
import { useItem } from "@/api/queries";
import type { Card } from "@/api/types";
import { nearestY } from "@/layouts/rowKeys";
import { heldArticle, listPlace, rememberListTop, showingPlaceList } from "@/lib/listPlace";
import { useLatestRef } from "@/lib/useLatestRef";
import type { DigestSource } from "./digestSource";
import { memory, memoryFor, placeState } from "./listMemory";
import type { ListSource } from "./listSource";
import { firstLook, keptStory, measurePage } from "./pageSeen";
import type { VRow } from "./useListSelection";

/**
 * Where a list is, and how it stays there. The place is an article and how far its top is from the top of the list, never
 * a pixel offset, which means something else as soon as the rows change shape. It changes only when the reader moves the
 * list (or opens an article: that one is where their eye is).
 *
 * When the list is drawn anew (it opens, the phone turns, the text size, the layout or the Digest's sections change, an
 * article opens or closes beside it, rows leave or come back) it is held at that place: every time anything moves, it is scrolled back, until it
 * has come to rest there, or the reader takes over, whose own input wins at once. Until then nothing is remembered and
 * nothing counts as seen.
 */
export interface Anchor {
  id: string;
  /** How far the article's top is below the top of the list; undefined: where it is when it is first looked at. */
  y?: number;
  /** Bring all of the article into view, or to the middle, rather than leave it cut off at `y`. */
  fit?: "view" | "center";
  /** Where it was in the list (its row, or its place among a page's articles): what is there now stands in for it once it is gone. */
  index?: number;
  /** The list it was in: the next article of that one stands in for it, before what is at its `index`. */
  among?: readonly { id: string }[];
  /** How high it was. */
  h?: number;
}

interface Hold extends Anchor {
  /** Load more of the list to find the article, or to have room to scroll to it. */
  seek: boolean;
  /** Held for the rows that leave or come back: a list that comes to rest at its top is at its top, not at the article. */
  forRows?: boolean;
  /** The list's `as_of` when it was left. */
  asOf?: string;
  /** How the list stood when a frame's own look last saw it: at rest is the same in two frames running. */
  stood?: string;
  /** How far the article's top was from the top of the list then. */
  at?: number;
}

/** How far down a list a place is looked for, in articles. */
const PLACE_SEARCH_MAX = 1000;

/** Keys that do not move a list: half a shortcut, the browser's own (reload, full screen), and the one that closes a menu. */
const NOT_MOVES = /^(Control|Meta|Alt|Shift|Escape|F\d+)$/;

/** Tenths of a pixel are plenty to keep: the rest is what many small corrections add up to, and could land a pixel short. */
const tidy = (y: number) => Math.round(y * 10) / 10;

const articlesOf = (row: VRow | undefined): Card[] => (row?.kind === "item" ? [row.item] : row?.kind === "group" ? row.items : []);
/** The row's own article, or, for a day header, the one under it: the first that `counts`, going down (`step` -1: up). */
function articleAt(rows: readonly VRow[], from: number, counts: (c: Card) => boolean = () => true, step = 1): { index: number; card: Card } | null {
  for (let index = Math.max(0, from); index >= 0 && index < rows.length; index += step) {
    const card = articlesOf(rows[index]).find(counts);
    if (card) return { index, card };
  }
  return null;
}

/** Where an article `h` px tall is to be in a list `room` px tall. At `y`, unless none of it would show there. */
function wantedY({ y, fit }: Anchor, now: number, h: number, room: number): number {
  if (fit === "center") return Math.max(0, (room - h) / 2);
  if (fit === "view") return nearestY(y ?? now, h, room);
  const at = y ?? now;
  return at + h <= 1 || at > room - 1 ? nearestY(at, h, room) : at;
}

/** The place a list opens at. */
function openingPlace({ key, placeable, activeId, lists }: Args): Hold | null {
  const m = memory.get(key);
  if (m) return m.place && { ...m.place, asOf: m.asOf, seek: true };
  // The first list a page load shows (a reload, the app reopened, Back from an article opened by a reload) goes back to
  // the place the device holds (lib/listPlace); a list opened later in the visit starts at its top. Not a search: its
  // results are not a place to come back to. With an article open beside the list, that article is brought to the top;
  // where being open takes it out of the list (Unread), only when the device holds no place, and it is not searched for.
  if (!placeable || placeState.restored) return null;
  const drops = !!activeId && !lists({ read: true, starred: true });
  const kept = !activeId || drops ? listPlace(key) : null;
  if (kept) return { ...kept, seek: true };
  return activeId ? { id: activeId, y: 0, seek: !drops } : null;
}

interface Args {
  key: string;
  /** The device keeps this list's place (not a search's). */
  placeable: boolean;
  activeId: string | undefined;
  scrollerRef: RefObject<HTMLDivElement | null>;
  /** A page layout draws the list: its stories are found by their boxes, rows by the virtualizer. */
  paged: boolean;
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  rows: readonly VRow[];
  rowIndexOf: (id: string) => number;
  src: ListSource;
  /** The source again, when it is the Digest's. */
  digest: DigestSource | undefined;
  /** Whether the list still has an article when it is loaded again: Unread not one that is read, Starred only a starred one. */
  lists: (a: { read: boolean; starred: boolean }) => boolean;
  /** What the articles' places on the screen depend on: another shape draws the list anew. */
  shape: string;
  /** Which articles are where in the list depends on this too (the Digest's sections). */
  arrangement: string;
  /** The list's width, 0 before it is known. */
  width: number;
  /** Rows are on their way out: they still change height. */
  leaving: boolean;
  /** The articles are drawn, not a stand-in while they load, and what is above them is as high as the virtualizer has it. */
  drawn: () => boolean;
  /** The list has looked at its place, and scrolled there if it was not: what is on screen was not reached by the reader. `atRest`: for the last time. */
  onHeld: (el: HTMLDivElement, atRest: boolean) => void;
  /** The list has let go of its place by itself: it is there, or gave up. No scroll or press of the reader's tells of it. */
  onFree: () => void;
}

/** What the hold works with between events; nothing here is drawn. */
interface Box {
  hold: Hold | null;
  /** What the list opened at. */
  opening: Hold | null;
  /** The list's scroll position as it last scrolled itself, and its height then: any other scroll is not its own. */
  own: { top: number; height: number } | null;
  /** Where the virtualizer has put the list since: for a row that changed height, or as it was asked to. */
  put: number | undefined;
  /** The reader last moved the list with a finger: it can still be running on after a flick. */
  touch: boolean;
  /** The width the articles on screen were laid out for. */
  laidOut: number;
  /** The look asked for the next frame. */
  frame: number;
  /** Waiting to see whether the article at the place is gone from the top for good. */
  gone: ReturnType<typeof setTimeout> | undefined;
  /** The reader has moved a page layout since the last look at its stories. */
  moved: boolean;
  /** The place has yet to be written to the device. */
  unsaved: boolean;
  /** The shape and arrangement the list is drawn in. */
  shape: string;
  arrangement: string;
  /** The article open beside the list. */
  active: string | undefined;
}

/** A place in the list, null at its top, and how often the reader had moved by then. */
export interface Mark {
  at: Anchor | null;
  scrolls: number;
  opens: number;
}

function openBox(args: Args): Box {
  const opening = openingPlace(args);
  // A list that opens with an article and a place is on its way there already.
  const active = opening ? args.activeId : undefined;
  return { hold: opening, opening, own: null, put: undefined, touch: false, laidOut: -1, frame: 0, gone: undefined, moved: false, unsaved: false, shape: "", arrangement: "", active };
}

export function usePlace(args: Args) {
  const { key, placeable, activeId, scrollerRef, paged, virtualizer, src, digest, shape, arrangement, width } = args;
  const boxRef = useRef<Box>(null as unknown as Box);
  if (boxRef.current === null) boxRef.current = openBox(args);
  const latestRef = useLatestRef(args);

  useEffect(() => {
    placeState.restored = true;
  }, []);
  // The list whose place the page stamps when the reader leaves it. A place the list does not come back to is forgotten
  // at once: left there, leaving again would stamp it as a fresh one.
  useEffect(() => {
    showingPlaceList(placeable ? key : null);
    if (!placeable || memory.get(key)?.place) return;
    const p = boxRef.current.opening;
    rememberListTop(key, p && { id: p.id, y: p.y ?? 0 });
  }, [key, placeable]);

  const holding = useCallback(() => boxRef.current.hold !== null, []);

  /** Where article `id` is now, or null when the list does not draw it. */
  const find = useCallback(
    (id: string): { y: number; h: number; index: number } | null => {
      const el = scrollerRef.current;
      const a = latestRef.current;
      if (!el) return null;
      if (!a.paged) {
        const index = a.rowIndexOf(id);
        a.virtualizer.getTotalSize(); // brings the measurements up to date with the heights measured since the last render
        const row = index < 0 ? undefined : a.virtualizer.measurementsCache[index];
        return row ? { y: row.start - el.scrollTop, h: row.size, index } : null;
      }
      const story = el.querySelector(`[data-item-id="${CSS.escape(id)}"]`);
      if (!story) return null;
      const r = story.getBoundingClientRect();
      return { y: r.top - el.getBoundingClientRect().top, h: r.height, index: a.src.cards.findIndex((c) => c.id === id) };
    },
    [scrollerRef, latestRef],
  );

  /** The article at the top of the list now, or the first from there down that `counts` (above it, when none does); null
   * when the list is at its top. */
  const topNow = useCallback((counts?: (c: Card) => boolean): (Anchor & { y: number }) | null => {
    const el = scrollerRef.current;
    const a = latestRef.current;
    if (!el || el.scrollTop < 8) return null;
    if (!a.paged) {
      // Where the virtualizer has the list: while a finger scrolls, it can hold back a correction the element has yet to
      // get. A row scrolled to within a pixel of the top is gone, as the reader sees it: a row's start can be
      // fractional where the browser rounds the scroll position.
      const offset = a.virtualizer.scrollOffset ?? el.scrollTop;
      const from = a.virtualizer.getVirtualItemForOffset(offset + 1)?.index ?? a.rows.length;
      const top = articleAt(a.rows, from, counts) ?? articleAt(a.rows, from, counts, -1);
      const row = top && a.virtualizer.measurementsCache[top.index];
      return row ? { id: top.card.id, y: tidy(row.start - offset), index: top.index, among: a.src.cards, h: row.size } : null;
    }
    // The story a page keeps still when it changes under the reader, so the two never pull at the list in turn.
    const look = firstLook(measurePage(el));
    const { cards } = a.src;
    const inView = counts ? new Map([...look.inView].filter(([id]) => cards.some((c) => c.id === id && counts(c)))) : look.inView;
    const id = keptStory({ ...look, inView });
    const story = id === undefined ? undefined : inView.get(id);
    if (id !== undefined && story) return { id, y: tidy(story.top), index: cards.findIndex((c) => c.id === id), among: cards, h: story.bottom - story.top };
    if (!counts) return null;
    // None on screen: the next one on the page, or the last one before.
    const last = cards.findLastIndex((c) => look.inView.has(c.id));
    for (const c of [...cards.slice(last + 1), ...cards.slice(0, last + 1).reverse()]) {
      const at = counts(c) && find(c.id);
      if (at) return { id: c.id, y: tidy(at.y), index: at.index, among: cards, h: at.h };
    }
    return null;
  }, [scrollerRef, latestRef, find]);

  /** The list is laid out for the width it has: if not, its rows have already moved. */
  const laidOut = useCallback(() => scrollerRef.current?.clientWidth === boxRef.current.laidOut, [scrollerRef]);

  /**
   * Write the place to the device, if it has changed or the article there has left the list. What the device keeps is
   * for the next page load, whose list is a new one: an article Unread no longer has then (read, or opened and about to
   * be) is no place to come back to. The first one from the top that it still has is kept instead, where it is now.
   */
  const save = useCallback(() => {
    if (!placeable) return;
    const { src: list, lists, activeId: open } = latestRef.current;
    const m = memory.get(key);
    const stays = (c: Card) => lists({ read: c.read || c.id === open || c.id === m?.selectedId, starred: c.starred });
    const goes = (id: string | null | undefined) => list.cards.some((c) => c.id === id && !stays(c));
    const lost = goes(heldArticle(key));
    if (!boxRef.current.unsaved && !lost) return;
    let place = m?.place ?? null;
    if (goes(place?.id)) {
      if (!boxRef.current.hold && scrollerRef.current?.isConnected && laidOut()) place = topNow(stays);
      // Nothing is where it will be yet: what the device holds will do, or the next article in the list.
      else if (!lost) return;
      else {
        const next = list.cards.slice(list.cards.findIndex((c) => c.id === place?.id)).find(stays);
        place = next ? { id: next.id, y: 0 } : null;
      }
    }
    boxRef.current.unsaved = false;
    rememberListTop(key, place && { id: place.id, y: tidy(place.y ?? 0) });
  }, [key, placeable, latestRef, scrollerRef, laidOut, topNow]);

  /** The reader is where the list is now. Not at a width the rows were not laid out for: they have already moved. */
  const capture = useCallback(() => {
    const el = scrollerRef.current;
    boxRef.current.moved = false;
    if (!el?.isConnected || boxRef.current.hold || !laidOut()) return;
    memoryFor(key).place = topNow();
    boxRef.current.unsaved = true;
  }, [scrollerRef, key, topNow, laidOut]);

  /**
   * The rows are where the list is. They follow a scroll a frame late: until they have, what is on screen is not what was
   * scrolled to. Nor while the virtualizer counts the list as moving (a moment after each scroll): on the way up it does
   * not make up for rows above that change height. It draws the list again when that is over.
   */
  const inStep = useCallback(
    (el: HTMLElement): boolean => {
      const v = latestRef.current.virtualizer;
      return !v.isScrolling && Math.abs((v.scrollOffset ?? 0) - el.scrollTop) <= 1;
    },
    [latestRef],
  );

  /**
   * The article the reader was at, cut off by the top, has got so short since (its picture did not load) that none of it
   * would show there: the place is what is at the top now. Only once it has stayed that way (see settle): a page that is
   * about to go can be laid out for another device in its last moments.
   */
  const isGone = useCallback((): boolean => {
    const el = scrollerRef.current;
    const p = memory.get(key)?.place;
    if (!el || !p || p.y === undefined || boxRef.current.hold || latestRef.current.paged || latestRef.current.leaving) return false;
    const now = find(p.id);
    return !!now && p.y + now.h <= 1 && inStep(el);
  }, [scrollerRef, latestRef, key, find, inStep]);

  const isOwnScroll = useCallback((el: HTMLElement) => el.scrollTop === boxRef.current.own?.top, []);
  const noteOwnScroll = useCallback((el: HTMLElement) => {
    boxRef.current.own = { top: el.scrollTop, height: el.scrollHeight };
    boxRef.current.put = undefined;
  }, []);

  /** The virtualizer has scrolled the list. */
  const notePut = useCallback((el: HTMLElement) => void (boxRef.current.put = el.scrollTop), []);

  /**
   * Someone else has scrolled the list since the hold last looked: a finger or a scroll bar that was held already, a flick
   * running on, find in page, assistive technology. Not the virtualizer, nor the browser because the list got too short to
   * stay where it was, or has another width. A list drawn anew can have got short and long again between two looks, so any
   * change of its height will do there; one that articles leave or come back to changes its height all the while, and that
   * takes it up only from its end.
   */
  const taken = useCallback(
    (h: Hold, el: HTMLElement): boolean => {
      const { own, put, laidOut } = boxRef.current;
      if (!own || el.scrollTop === own.top || el.scrollTop === put || el.clientWidth !== laidOut) return false;
      const end = el.scrollHeight - el.clientHeight;
      const wasAtEnd = own.top >= own.height - el.clientHeight - 1;
      const other = el.scrollHeight !== own.height;
      if (h.forRows ? (own.top > end && el.scrollTop >= end - 1) || (other && wasAtEnd && el.scrollTop < own.top) : other) return false;
      const now = find(h.id);
      return !now || h.at === undefined || Math.abs(now.y - h.at) >= 1;
    },
    [find],
  );

  /** The place is lost (`forget`) or the list is taken to its top: it no longer comes back anywhere. */
  const forget = useCallback(() => {
    boxRef.current.hold = null;
    boxRef.current.moved = false;
    boxRef.current.unsaved = false;
    const m = memoryFor(key);
    m.place = null;
    m.went.clear(); // nor for articles that come back
    if (placeable) rememberListTop(key, null);
  }, [key, placeable]);

  // The Digest does not page towards an article: when its loaded sections do not hold it, the server is asked for that one
  // article, and sections load only as far as the one listing its feed; an article read since (Unread) or gone loads none.
  const out = src.pending || src.fetching || !!src.digest?.sections.some((s) => s.state === "loading" && s.error == null);
  const [seeking, setSeeking] = useState<string>();
  const sought = useItem(seeking);

  /**
   * What stands in for an article that has left the list since the reader was on it (read, muted, its feed gone), and
   * where: the next article of the list it was in, where it was, or where it ended if the top cut it off. Several can
   * have left with it, above it too, so what is at its place in the list now is only for a list that is not known.
   */
  const standIn = useCallback(
    (a: Anchor): Anchor | undefined => {
      const { src: now, rows: drawn, paged: page } = latestRef.current;
      const was = a.among?.findIndex((c) => c.id === a.id) ?? -1;
      if (a.among && was >= 0) {
        const gone = memoryFor(key).hidden;
        const here = now.cards.filter((c) => !gone.has(c.id));
        const has = new Set(here.map((c) => c.id));
        const before = a.among.slice(0, was).findLast((c) => has.has(c.id));
        // With none of those after it here: they are still to load, or gone too, once the list is as long as it was there.
        const after = now.more && here.length <= was ? undefined : here[here.findIndex((c) => c.id === before?.id) + 1];
        const next = a.among.slice(was + 1).find((c) => has.has(c.id)) ?? after ?? (now.more ? undefined : before);
        return next && { id: next.id, y: a.y !== undefined && a.y < 0 && a.h !== undefined ? Math.min(0, a.y + a.h) : a.y, fit: a.fit };
      }
      if (a.index === undefined || a.index < 0) return undefined;
      const after = page ? now.cards[a.index] : articleAt(drawn, a.index)?.card;
      const id = (after ?? (now.more ? undefined : now.cards.at(-1)))?.id;
      return id === undefined ? undefined : { id, y: a.y, fit: a.fit };
    },
    [key, latestRef],
  );

  /** The held article is not drawn: load as far as it, take what stands in for it, or give up. */
  const seek = (h: Hold, el: HTMLDivElement): void => {
    if (h.seek && out) return;
    const loaded = (digest?.loadedCards ?? src.cards).some((c) => c.id === h.id);
    if (h.seek && digest && !loaded && src.more) {
      if (seeking !== h.id) return setSeeking(h.id);
      if (sought.isPending) return;
      // A read that fails for another reason (offline, a server error) ends the search for this visit; the device keeps
      // the place, so the next page load looks again.
      if (sought.isError && !(sought.error instanceof ApiError && sought.error.status === 404)) return void (boxRef.current.hold = null);
      const a = sought.data;
      if (a && args.lists(a) && digest.sectionAhead(a.feed_id)) return void src.loadMore().catch(() => undefined);
    }
    const next = standIn(h);
    if (next && next.id !== h.id && find(next.id)) {
      h.id = next.id;
      h.y = next.y;
      return settle();
    }
    if (!h.seek) {
      boxRef.current.hold = null;
      if (h.forRows && el.scrollTop < 8) {
        memoryFor(key).place = null; // all of them have left
        boxRef.current.unsaved = true;
      }
      return;
    }
    // Loaded is not enough: the Gazette prints a page only once all of it is loaded.
    if (!digest && src.more && !src.loadMoreFailed && src.cards.length < PLACE_SEARCH_MAX) return void src.loadMore().catch(() => undefined);
    forget();
    if (el.scrollTop > 0) scrollBy(el, -el.scrollTop);
  };

  const settleRef = useRef<(aFrameOn?: boolean) => void>(() => {});
  const resettle = useCallback(() => settleRef.current(), []);

  const scrollBy = (el: HTMLDivElement, by: number) => {
    if (paged) el.scrollTop += by;
    else virtualizer.scrollToOffset(el.scrollTop + by);
    noteOwnScroll(el);
  };

  /**
   * Look at where the held article is, and scroll the list to put it where it belongs. `aFrameOn`: a look asked for the
   * frame before, the only one that can find the list at rest. Several looks can come before a frame is laid out, and a
   * frame's own look comes before the browser reports the heights that changed in it: the next frame's look knows them.
   */
  const settle = (aFrameOn = false): void => {
    const h = boxRef.current.hold;
    const el = scrollerRef.current;
    if (!el || !width || !args.drawn() || el.clientWidth !== boxRef.current.laidOut) return;
    if (!h) {
      clearTimeout(boxRef.current.gone);
      // Set once the list is still, 150 ms after the scroll that made up for the lost height: 0.25 s in all. A page about to
      // go can be laid out for another device some 10 ms before it goes, which must not count; a reload a moment later must.
      boxRef.current.gone = isGone() ? setTimeout(() => isGone() && capture(), 100) : undefined;
      return;
    }
    if (h.asOf !== undefined && src.asOf !== undefined) {
      if (h.asOf !== src.asOf) {
        forget();
        return scrollBy(el, -el.scrollTop);
      }
      // Later in the visit the list may be fetched again: that never throws the reader back to the top.
      if (!src.fetching) h.asOf = undefined;
    }
    if (taken(h, el)) return; // onScroll is about to hear of it
    const at = find(h.id);
    noteOwnScroll(el);
    if (!at) return seek(h, el);
    if (seeking) setSeeking(undefined);
    // Worked out anew each time: an article is as high as the layout guesses until it has been measured.
    const y = wantedY(h, at.y, at.h, el.clientHeight);
    h.index = at.index;
    h.among = src.cards;
    h.h = at.h;
    if (Math.abs(at.y - y) >= 1) scrollBy(el, at.y - y);
    const now = find(h.id);
    h.at = now?.y;
    args.onHeld(el, false);
    if (out || args.leaving) return;
    // The list ends too soon to scroll that far, and there is more of it: its end is in reach, which loads the next part.
    if (now && now.y - y >= 1 && src.more && !src.loadMoreFailed) return;
    if (!paged && !inStep(el)) return;
    const stands = `${el.scrollTop}|${el.scrollHeight}|${now?.y}`;
    if (h.stood !== stands || !aFrameOn) {
      h.stood = aFrameOn || h.stood === stands ? stands : undefined;
      cancelAnimationFrame(boxRef.current.frame);
      boxRef.current.frame = requestAnimationFrame(() => settleRef.current(true));
      return;
    }
    boxRef.current.hold = null;
    memoryFor(key).place = h.forRows && el.scrollTop < 8 ? null : { id: h.id, y: h.fit ? y : h.y, index: at.index, among: src.cards, h: at.h };
    boxRef.current.unsaved = true;
    args.onHeld(el, true);
    save();
  };

  const hold = useCallback(
    (a: Anchor, seek: boolean, forRows?: boolean) => {
      memoryFor(key).place = a;
      boxRef.current.hold = { ...a, seek, forRows };
    },
    [key],
  );

  /**
   * Articles `ids` leave: the first other one in view stays where it is on the screen, until the list is at rest without
   * them. When there is no other, the one at the top is held until it is gone: the list gets shorter under the reader,
   * and a scroll that comes of that is not theirs. Not for one row while a finger moves the list or has flicked it: to
   * scroll it then can stop it dead (iOS), and one row less in a list on the move does not show.
   */
  const rowsLeave = useCallback(
    (ids: readonly string[]) => {
      if (ids.length === 1 && boxRef.current.touch && latestRef.current.virtualizer.isScrolling) return;
      const at = boxRef.current.hold ? null : (topNow((c) => !ids.includes(c.id)) ?? topNow());
      if (at) hold({ ...at, index: undefined }, false, true);
    },
    [latestRef, topNow, hold],
  );
  /** Where the list is, for rows that are about to leave or come back: by the article open beside it while that is in view,
   * for that is the one the reader is at. */
  const mark = useCallback((): Mark => {
    const { activeId: open } = latestRef.current;
    const at = open ? find(open) : null;
    const inView = at && at.y + at.h > 1 && at.y < (scrollerRef.current?.clientHeight ?? 0) - 1;
    return { at: open && inView ? { id: open, y: at.y, index: at.index, among: latestRef.current.src.cards, h: at.h } : topNow(), scrolls: memoryFor(key).scrolls, opens: memoryFor(key).opens };
  }, [key, latestRef, scrollerRef, find, topNow]);
  /**
   * Rows have come back into the list. `left`: where it was when they went, and that is where it goes again if the reader
   * has not scrolled since, though another screen may have covered it: without the rows it could be too short to stay
   * there. Else it stays at `now`. A list that is at its top only because they went has no such place: an article opened
   * and closed beside it since does not count then. It may still be held for their leaving: that is over. A list that was
   * read again for them can be without that article, or end above it: another stands in for it, or it loads as far.
   */
  const rowsBack = useCallback(
    (left: Mark | undefined, now: Mark) => {
      const h = boxRef.current.hold;
      const unscrolled = left?.scrolls === now.scrolls ? left.at : null;
      const was = left?.opens === now.opens ? unscrolled : null;
      if (h && !(h.forRows && was)) return;
      // A list that is held has yet to go where it is to be.
      const to = [was, h ?? now.at, unscrolled].filter((a) => a !== null);
      const here = to.map((a) => (find(a.id) ? a : standIn(a))).find((a) => a && find(a.id));
      const at = here ?? (latestRef.current.src.more ? to[0] : undefined);
      if (!at) return;
      hold({ ...at, index: here ? undefined : at.index }, !here, true);
      settleRef.current();
    },
    [latestRef, find, standIn, hold],
  );

  // The list was read again under the reader (an Undo, a mark made on another device) and other articles are above the
  // place now: those read in the list since it was opened are no longer in it, say. It stays at its place.
  const cardsWas = useRef(src.cards);
  useLayoutEffect(() => {
    const was = cardsWas.current;
    cardsWas.current = src.cards;
    const m = memory.get(key);
    const at = m?.place;
    if (was === src.cards || !at || boxRef.current.hold) return;
    const above = (cards: readonly Card[]) => {
      const shown = cards.filter((c) => !m.hidden.has(c.id));
      return shown.slice(0, shown.findIndex((c) => c.id === at.id) + 1);
    };
    const now = above(src.cards);
    const before = above(was);
    if (before.length > 0 && (now.length !== before.length || now.some((c, i) => c.id !== before[i]!.id))) hold(at, false, true);
  }, [src.cards, key, hold]);

  // The list is drawn in another shape: back to the place, unless it is on its way to one.
  const shapeNow = `${shape}|${paged}`;
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el || !width) return;
    const was = { shape: boxRef.current.shape, arrangement: boxRef.current.arrangement };
    boxRef.current.shape = shapeNow;
    boxRef.current.arrangement = arrangement;
    boxRef.current.laidOut = el.clientWidth;
    if (was.shape === "" || (was.shape === shapeNow && was.arrangement === arrangement)) return;
    boxRef.current.own = null; // it is where the browser put it as the articles were changed for others
    const p = memory.get(key)?.place;
    if (!p || boxRef.current.hold) return;
    // In a list arranged another way, another article at the same place in it says nothing.
    hold(was.arrangement === arrangement ? p : { ...p, index: undefined }, true);
  }, [shapeNow, arrangement, width, scrollerRef, key, hold]);

  // The article open beside the list is in view, and so is the one just closed, which has the focus then. One opened from
  // the list stays where it was pressed, in the narrower list and in the wide one again. One the list does not have
  // (read, in Unread after a reload) changes nothing: the list stays at its place.
  useLayoutEffect(() => {
    const was = boxRef.current.active;
    const id = activeId ?? was;
    if (was === activeId || !id) return;
    boxRef.current.active = activeId;
    memoryFor(key).opens++;
    const p = memory.get(key)?.place;
    if (p?.id === id) return hold({ ...p, fit: "view" }, false);
    const { cards } = latestRef.current.src;
    if (!cards.length || cards.some((c) => c.id === id)) hold({ id, fit: "view" }, false);
  }, [activeId, hold, key, latestRef]);

  useLayoutEffect(() => {
    const look = (aFrameOn?: boolean) => {
      const held = holding();
      settle(aFrameOn);
      if (held && !holding()) args.onFree();
    };
    settleRef.current = look;
    look();
  });

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A position still waiting to be saved is saved as the reader leaves. Nothing after that: what moves in a hidden
    // page is not the reader, and must not make an old place look new.
    const flush = () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      if (boxRef.current.moved) capture();
      save();
    };
    const leave = (e: Event) => {
      if (e.type !== "visibilitychange" || document.visibilityState === "hidden") flush();
    };
    const theirs = (scrolled: boolean) => {
      if (document.visibilityState === "hidden") return;
      if (scrolled) memoryFor(key).scrolls++;
      // A page's stories are measured once a frame, with the look at them (looked).
      if (latestRef.current.paged) boxRef.current.moved = true;
      else capture();
      timer ??= setTimeout(flush, 400);
    };
    const onScroll = () => {
      if (isOwnScroll(el)) return;
      const h = boxRef.current.hold;
      if (h) {
        if (!taken(h, el)) return resettle();
        boxRef.current.hold = null;
      }
      boxRef.current.own = null;
      theirs(true);
    };
    // The reader's own input: whatever the list was on its way to, it is theirs from here.
    const byReader = (e: Event) => {
      if (!boxRef.current.hold || (e instanceof KeyboardEvent && (e.ctrlKey || e.metaKey || e.altKey || NOT_MOVES.test(e.key)))) return;
      boxRef.current.hold = null;
      theirs(false); // a scroll that comes of it is heard of by itself
    };
    const INPUT = ["wheel", "touchstart", "pointerdown"] as const;
    const onInput = (e: Event) => {
      boxRef.current.touch = e.type === "touchstart"; // comes after the pointerdown of the same finger
      byReader(e);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    for (const t of INPUT) el.addEventListener(t, onInput, { passive: true });
    // On the way down, before the list's own keys, which stop the event.
    document.addEventListener("keydown", byReader, { passive: true, capture: true });
    window.addEventListener("pagehide", leave);
    document.addEventListener("visibilitychange", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      document.removeEventListener("visibilitychange", leave);
      el.removeEventListener("scroll", onScroll);
      for (const t of INPUT) el.removeEventListener(t, onInput);
      document.removeEventListener("keydown", byReader, { capture: true });
      if (timer) clearTimeout(timer);
    };
  }, [key, scrollerRef, latestRef, taken, capture, save, isOwnScroll, resettle]);
  // The list is still on the page here, so a story that left the top in the last frame counts.
  useLayoutEffect(
    () => () => {
      if (boxRef.current.moved || (boxRef.current.gone && isGone())) capture();
      clearTimeout(boxRef.current.gone);
      save();
      const m = memoryFor(key);
      m.asOf = latestRef.current.src.asOf;
      m.leftAt = Date.now();
    },
    [key, capture, isGone, save, latestRef],
  );

  /**
   * A page layout has looked at its stories: where the reader moved it to is known. Returns the article to keep still if
   * the page has moved since: the one the list is at. None in particular when the reader has moved it too.
   */
  const looked = useCallback((): string | undefined => {
    if (!boxRef.current.moved) return memory.get(key)?.place?.id;
    capture();
    return undefined;
  }, [key, capture]);
  /** The reader opens article `id` from the list: that is where they are. */
  const openedFrom = useCallback(
    (id: string) => {
      looked();
      const at = find(id);
      if (!at) return;
      memoryFor(key).place = { id, y: at.y, index: at.index, among: latestRef.current.src.cards, h: at.h };
      boxRef.current.unsaved = true;
    },
    [looked, find, key, latestRef],
  );
  return useMemo(
    () => ({ holding, settle: resettle, capture, isOwnScroll, noteOwnScroll, notePut, forget, laidOut, looked, openedFrom, mark, rowsLeave, rowsBack }),
    [holding, resettle, capture, isOwnScroll, noteOwnScroll, notePut, forget, laidOut, looked, openedFrom, mark, rowsLeave, rowsBack],
  );
}
