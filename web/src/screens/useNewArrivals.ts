import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ApiError, failed } from "@/api/client";
import { arrivalsAmong, liveStore, noteArrivals, takesArrivals } from "@/api/events";
import { keys } from "@/api/queries";
import { PAGE_SIZE, SECTION_SUFFIX, scopeKey } from "@/api/queryKeys";
import type { Card, Scope } from "@/api/types";
import { AWAY_MS } from "@/lib/away";
import { offlineStore } from "@/lib/offlineState";
import { useStore, useStoreSelector } from "@/lib/store";
import { undoStore } from "@/lib/undo";
import { useLatestRef } from "@/lib/useLatestRef";
import { announce, settleToasts, toast } from "@/shell/toasts";
import { sortsAbove, type ListSource, type ListStart, type News } from "./listSource";

// What happens when articles arrive for the open list (#966), and the one way its start is read again (#965). A reader
// at the top with nothing in hand gets them at once. One who is anywhere else is not moved: the title bar says how many
// sort above where they are, and a tap on it loads them. A list is never replaced under a reader who moved it.

/** How long after articles arrive the list looks at them (feeds finish one after another). */
export const LOOK_DELAY_MS = 300;
/** The list looks by itself at most this often, however many feeds finish. A tap does not wait for it. */
export const LOOK_GAP_MS = 3000;
/** A read that failed is tried again by itself this much later, twice as long after each further failure. */
const RETRY_MS = 5000;
const RETRY_MAX_MS = 60_000;
/** How long after a scroll, a lifted finger or a change of focus the list asks again whether the reader is idle. */
const SETTLE_MS = 150;
/** A read of the list's start that takes longer has failed: a tap must come to an answer. */
const LOAD_DEADLINE_MS = 20_000;
/** Reads of one load while more articles keep arriving under it. */
const LOAD_TRIES = 3;
/** The most articles one request returns (docs/design.md 7.1): as far down as a look can see. */
const LOOK_MAX = 100;

/** A read of the list's start that only the worker's stored copy answered. */
const STORED_COPY = "stored_copy";

/** The pending counts and ids a read of the list covers. */
interface Taken {
  counts: Record<string, number>;
  ids: Record<string, string[]>;
}

export interface ArrivalsList {
  /** The list's `scopeKey`. */
  key: string;
  scope: Scope;
  src: ListSource;
  scroller: RefObject<HTMLElement | null>;
  loadedIds: ReadonlySet<string>;
  /** Articles waiting for this list (`pendingFor`). */
  pending: number;
  /** Fetches that brought articles to the feeds this list covers: a higher number is a reason to look. */
  arrived: number;
  /** No row is shown. */
  empty: boolean;
  /** An article is open beside the list. */
  open: boolean;
  /** Changes when something that held the list may have let go (the selection, rows on their way out). */
  hold: string;
  /** The reader is at the top, and no place is still coming back. */
  idle: () => boolean;
  /** A row the reader holds: selected, focused or left open by a swipe; or a menu or a dialog open. */
  inHand: () => boolean;
  /** Something the reader is holding now: a row left open by a swipe, a menu or a dialog. Not a selection or a focus. */
  held: () => boolean;
  atTop: () => boolean;
  /** Where the reader is: an arrival must sort above this article to be counted. Undefined in an empty list. */
  readerCard: () => Card | undefined;
  /** The rows are about to give way to a new start of the list: forget what belonged to the old ones. */
  startFresh: () => void;
  scrollToStart: (smooth: boolean) => void;
  /** A new start of the list is in: what it covered, in the lists `lists`, is no longer waiting. */
  covered: (taken: Taken, lists: readonly Pick<Scope, "feed" | "folder">[]) => void;
}

export interface Arrivals {
  /** What the title bar says: "12 new", "50+ new", "Loading…" or nothing. */
  status: string;
  /** A tap on the title bar: to the newest article, loading what arrived. */
  toTop: () => void;
  /** An empty list that was told of arrivals reads itself again. Resolves whether it did. */
  fill: () => Promise<boolean>;
  /** An empty list that will fill itself with what is waiting: it is about to load, nothing is asked of the reader. */
  filling: boolean;
  /** Something that held the list has let go, which no scroll, press or change of focus tells of: ask again whether the reader is idle. */
  freed: () => void;
}

/** Why the list's start is read: only to see what arrived, or to replace the list with it. */
type Why = "look" | "tap" | "away" | "empty";
interface Run {
  why: Why;
  /** Say "List updated" if the list is replaced: a refresh the reader asked for ended since the last read. */
  say: boolean;
  /** The reader's inputs on the list when it was asked to move: any later one is theirs, and wins. */
  inputs: number;
  done: Promise<boolean>;
}
/** What the last read that did not replace the list left behind. */
interface Found extends News {
  /**
   * A Digest's read left this: the page is read again once the reader is idle, whether or not any of it is above them.
   * What one kind of page found says nothing about the other.
   */
  sectioned: boolean;
  /** A refresh the reader asked for brought some of this: "List updated" is still owed when it loads. */
  say: boolean;
}
const NOTHING: Found = { cards: [], above: () => false, short: () => false, sectioned: false, say: false };
/** Whether `f` is what a read of the other kind of page left: the layout has changed since. */
const outdated = (f: Found, sectioned: boolean): boolean => f !== NOTHING && f.sectioned !== sectioned;

/** What arrived in a list that is one run of dates: above the reader is what sorts above the article they are on. */
function inDateOrder(start: ListStart, held: ReadonlySet<string>, asOf: string | undefined): News {
  const end = start.more ? start.cards[start.cards.length - 1] : undefined;
  return { cards: arrivalsAmong(start.cards, held, asOf), above: sortsAbove, short: (at) => !!end && sortsAbove(end, at) };
}

/** A read of this list, or of a section of this Digest, is under way. */
const beingRead = (qc: QueryClient, { scope, src }: ArrivalsList): boolean =>
  qc.isFetching({
    queryKey: keys.itemsAll,
    predicate: ({ queryKey: [, key] }) => (src.digest ? String(key).startsWith(`${scope.view}|`) && String(key).endsWith(SECTION_SUFFIX) : key === scopeKey(scope)),
  }) > 0;

const online = (): boolean => navigator.onLine !== false && !offlineStore.get().sessionExpired;

export function useNewArrivals(list: ArrivalsList): Arrivals {
  const qc = useQueryClient();
  const ref = useLatestRef(list);
  const refreshes = useStoreSelector(liveStore, (s) => s.refreshes);
  // The count is drawn again when an article it may hold is read.
  useStoreSelector(liveStore, (s) => s.readArrivals);
  const [status, setStatus] = useState("");
  const [filling, setFilling] = useState(false);
  /** Bumped to ask for another look: a run ended with something still to see. */
  const [again, setAgain] = useState(0);
  const found = useRef<Found>(NOTHING);
  /**
   * What the last read saw: a list that opens on rows kept from before, with articles already waiting, has seen none of
   * them, and neither may one that takes over a read already under way (useHold), which can be older than they are. One
   * that opens on a load of its own has read the newest there is.
   */
  const seen = useRef({
    arrived: list.pending > 0 && (!list.src.pending || beingRead(qc, list)) ? -1 : list.arrived,
    refreshes,
  });
  const running = useRef<Run | null>(null);
  const inputs = useRef(0);
  const down = useRef(false);
  const alive = useRef(true);
  const lastRead = useRef(-Infinity);
  /** Reads that failed one after another, and when the next may be made without a tap. */
  const failures = useRef(0);
  const retryAt = useRef(-Infinity);
  /** A read that replaces the list whatever it holds, which failed: it is made again, in any list, once its wait is up. */
  const owed = useRef<"empty" | "away" | null>(null);
  /** The waiting counts (`pendingByFeed`) an empty list last filled itself for. */
  const filledFor = useRef<Record<string, number> | null>(null);
  /** `look`: the moment after an arrival. `wait`: the rest of the gap between looks, or until a failed read is retried. */
  const timers = useRef<{ look?: ReturnType<typeof setTimeout>; wait?: ReturnType<typeof setTimeout>; settle?: ReturnType<typeof setTimeout> }>({});
  /** `consider`, for the end of a wait it set itself. */
  const afterWait = useRef<() => void>(() => undefined);
  const endWait = useCallback(() => {
    clearTimeout(timers.current.wait);
    timers.current.wait = undefined;
  }, []);

  /** Something the reader holds, a press in progress among it: the list is not replaced under it. */
  const inHand = useCallback(() => down.current || ref.current.inHand(), [ref]);
  /** At the top, nothing in hand, and no Undo on offer for a row the new list would not have. */
  const settled = useCallback(() => !inHand() && !undoStore.get().toast && ref.current.idle(), [ref, inHand]);

  const recount = useCallback(() => {
    const l = ref.current;
    let text = "";
    if (running.current?.why === "tap") text = "Loading…";
    else if (l.pending > 0 && takesArrivals(l.scope) && found.current.cards.length > 0 && !outdated(found.current, !!l.src.digest)) {
      const { cards, above, short } = found.current;
      const at = l.readerCard();
      // A list of unread articles does not count one read since, on this device or another.
      const gone = l.scope.view === "unread" ? liveStore.get().readArrivals : {};
      const count = cards.filter((c) => !l.loadedIds.has(c.id) && !gone[c.id] && above(c, at)).length;
      if (count > 0) text = `${count}${short(at) ? "+" : ""} new`;
    }
    setStatus(text);
    // An empty list fills by itself unless the reader holds something, the connection is gone or a read failed (a tap
    // on the title is then the way). It reads once for what is waiting: one that is read and still empty is not filling.
    const live = liveStore.get();
    const coming = !!running.current || l.arrived > (live.arrivalsHandled[l.key] ?? 0) || live.pendingByFeed !== filledFor.current;
    setFilling(l.empty && l.pending > 0 && takesArrivals(l.scope) && !l.src.pending && failures.current === 0 && online() && settled() && coming);
  }, [ref, settled]);

  /** Whether the list may be replaced by the start just read, in which `news` had arrived. */
  const mayReplace = useCallback(
    (run: Run, news: readonly Card[]): boolean => {
      if (run.why === "empty") return true;
      if (run.why === "look") return (news.length > 0 || !!ref.current.src.digest) && settled();
      // A tap, or a return after a long absence. An article opened since the return keeps its list as it is, and the
      // list stays under what the reader is holding: what was read loads once they let go. A row only selected or
      // focused from before the absence holds nothing: the list moves, and a focus that gives way is told why.
      if (run.why === "away" && (ref.current.open || down.current || ref.current.held())) return false;
      // A reader who has touched the list since is moved only if they are back at its top with nothing in hand.
      return inputs.current === run.inputs || settled();
    },
    [ref, settled],
  );

  const read = useCallback(
    async (run: Run): Promise<boolean> => {
      let start: ListStart;
      let taken: Taken;
      let arrived: number;
      let sectioned: boolean;
      if (found.current.say) run.say = true;
      for (let attempt = 1; ; attempt++) {
        const l = ref.current;
        const live = liveStore.get();
        arrived = l.arrived;
        sectioned = !!l.src.digest;
        if (live.refreshes !== seen.current.refreshes) run.say = true;
        taken = { counts: live.pendingByFeed, ids: live.pendingIds };
        seen.current = { arrived, refreshes: live.refreshes };
        lastRead.current = performance.now();
        // A look while the reader is down the list reads as far as one request goes, to see what sorts above them: one
        // size wherever they are, so the worker keeps one copy of it, not one for each place.
        const limit = run.why === "look" && !settled() ? LOOK_MAX : PAGE_SIZE;
        start = await l.src.readStart(limit, AbortSignal.timeout(LOAD_DEADLINE_MS), run.why === "look");
        // The worker's stored copy is old by design (a worker from before reads that must be live).
        if (start.cached) throw new ApiError(0, STORED_COPY);
        // What arrived (or a refresh that ended) while this was on its way belongs in this result, not after it.
        const refreshed = liveStore.get().refreshes !== live.refreshes;
        if (refreshed) run.say = true;
        // A look is not read again: what overtook it has a look of its own coming, after the gap between looks.
        if ((ref.current.arrived === arrived && !refreshed) || attempt >= LOAD_TRIES || run.why === "look") break;
      }
      if (!alive.current) return false;
      // A read that came back ends any wait set before it: the next look is timed afresh. A failure it said is over.
      settleToasts("arrivals");
      failures.current = 0;
      retryAt.current = -Infinity;
      owed.current = null;
      endWait();
      const l = ref.current;
      if (!!l.src.digest !== sectioned) {
        // The layout changed under the read: what was read is for the old one.
        seen.current = { ...seen.current, arrived: -1 };
        return false;
      }
      const news = takesArrivals(l.scope) ? (start.news?.() ?? inDateOrder(start, l.loadedIds, l.src.asOf)) : NOTHING;
      if (!mayReplace(run, news.cards)) {
        noteArrivals(news.cards);
        found.current = { cards: news.cards, above: news.above, short: news.short, sectioned, say: run.say && news.cards.length > 0 };
        return false;
      }
      // Other cached lists of what arrived are stale now too; they ask again when next opened.
      void qc.invalidateQueries({ queryKey: keys.itemsAll, refetchType: "none" });
      // Focus on a row gives way with it: a reader who had it there is told why.
      const el = l.scroller.current;
      const tookRow = !!el && document.activeElement !== el && el.contains(document.activeElement);
      l.startFresh();
      const lists = await start.apply();
      found.current = NOTHING;
      ref.current.covered(taken, lists);
      liveStore.set((s) => ({ ...s, arrivalsHandled: { ...s.arrivalsHandled, [l.key]: Math.max(s.arrivalsHandled[l.key] ?? 0, arrived) } }));
      ref.current.scrollToStart(false);
      if (run.why === "tap" || run.say || tookRow) announce("List updated");
      return true;
    },
    [qc, ref, settled, mayReplace, endWait],
  );

  const bring = useCallback(
    (why: Why): Promise<boolean> => {
      const going = running.current;
      if (going) {
        // A tap (or a return, or an empty list) joins the read already on its way: the list moves to what it brings.
        if (why === "tap" || (why !== "look" && going.why === "look")) {
          going.why = why;
          going.inputs = inputs.current;
          recount();
        }
        return going.done;
      }
      const run: Run = { why, say: false, inputs: inputs.current, done: Promise.resolve(false) };
      running.current = run;
      run.done = read(run)
        .catch((e: unknown) => {
          // Only a tap is owed an answer: a read the reader did not ask for fails without a word, and what was counted stays.
          if (run.why === "tap") toast(failed("load new articles", e, e instanceof ApiError && e.code === STORED_COPY ? "Kipple is slow to answer." : undefined), "error", undefined, "arrivals");
          // What it was to see is still to be seen: tried again, later each time.
          retryAt.current = performance.now() + Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** failures.current++);
          owed.current = run.why === "empty" || run.why === "away" ? run.why : null;
          seen.current = { arrived: -1, refreshes: run.say ? -1 : seen.current.refreshes };
          return false;
        })
        .finally(() => {
          running.current = null;
          if (!alive.current) return;
          recount();
          if (ref.current.arrived !== seen.current.arrived || liveStore.get().refreshes !== seen.current.refreshes) setAgain((n) => n + 1);
        });
      recount();
      return run.done;
    },
    [ref, read, recount],
  );

  /** Look at what arrived, or load what an earlier look found now that the reader is idle. */
  const consider = useCallback(() => {
    const l = ref.current;
    if (!alive.current || running.current || l.src.pending || document.visibilityState === "hidden" || !online()) return;
    const waitFor = (until: number): boolean => {
      const wait = until - performance.now();
      if (wait <= 0) return false;
      timers.current.wait ??= setTimeout(() => {
        timers.current.wait = undefined;
        afterWait.current();
      }, wait);
      return true;
    };
    // A fill or a return that failed is made again in every list, also one that takes no arrivals. A fill owed to a list
    // that has rows again is read as a return: what the reader holds when it comes back keeps the list.
    if (owed.current && settled()) {
      if (!waitFor(retryAt.current)) void bring(owed.current === "empty" && !l.empty ? "away" : owed.current);
      return;
    }
    if (!takesArrivals(l.scope)) return;
    if (outdated(found.current, !!l.src.digest)) {
      found.current = NOTHING;
      seen.current = { ...seen.current, arrived: -1 };
    }
    const live = liveStore.get();
    const due = l.arrived !== seen.current.arrived || live.refreshes !== seen.current.refreshes;
    // What an earlier look left behind, to load once the reader is idle.
    const left = found.current.sectioned || found.current.cards.some((c) => !l.loadedIds.has(c.id));
    if (l.empty) {
      // An empty list fills itself for what arrives (`fill`). Here: what a look found before its rows were gone, a fill
      // that failed, once its wait is up, and articles still waiting (a look that had not read yet, or found them read
      // since). It fills once for what is waiting: a read that cannot clear it is not made again until it changes. An
      // arrival the list has not handled is `fill`'s, which waits for a burst of feeds to finish.
      const unhandled = l.arrived > (live.arrivalsHandled[l.key] ?? 0);
      const waiting = l.pending > 0 && !unhandled && live.pendingByFeed !== filledFor.current;
      if ((left || failures.current > 0 || waiting) && settled() && !waitFor(retryAt.current)) {
        filledFor.current = live.pendingByFeed;
        void bring("empty");
      }
      return;
    }
    if (!due) {
      // Nothing new to look at: only load what an earlier look left behind, now that the reader is idle.
      if (!left || !settled()) return;
    } else if (l.src.digest && l.pending === 0 && failures.current === 0) {
      // A Digest reads all its sections: only for what is waiting (or for what a failed read was to bring).
      seen.current = { arrived: l.arrived, refreshes: live.refreshes };
      return void recount();
    }
    if (due && waitFor(Math.max(lastRead.current + LOOK_GAP_MS, retryAt.current))) return;
    void bring("look");
  }, [ref, settled, recount, bring]);

  const lookSoon = useCallback(() => {
    timers.current.look ??= setTimeout(() => {
      timers.current.look = undefined;
      consider();
    }, LOOK_DELAY_MS);
  }, [consider]);
  const settleSoon = useCallback(() => {
    clearTimeout(timers.current.settle);
    timers.current.settle = setTimeout(consider, SETTLE_MS);
  }, [consider]);

  useEffect(() => {
    alive.current = true;
    const t = timers.current;
    return () => {
      alive.current = false;
      clearTimeout(t.look);
      clearTimeout(t.wait);
      clearTimeout(t.settle);
      t.look = t.wait = t.settle = undefined;
    };
  }, []);
  const signedOut = useStoreSelector(offlineStore, (s) => s.sessionExpired);
  useEffect(lookSoon, [list.arrived, refreshes, list.src.pending, !!list.src.digest, signedOut, again, lookSoon]);
  // The connection is back: what waited for it is read now, not when its wait is up.
  useEffect(() => {
    const back = () => {
      lastRead.current = retryAt.current = -Infinity;
      endWait();
      settleSoon();
    };
    window.addEventListener("online", back);
    return () => window.removeEventListener("online", back);
  }, [endWait, settleSoon]);
  useLayoutEffect(() => {
    afterWait.current = consider;
  }, [consider]);
  const undo = useStore(undoStore).toast?.id;
  useEffect(settleSoon, [list.open, list.hold, undo, settleSoon]);
  // The count follows the list: what is waiting, what it holds, where the reader is.
  useEffect(() => recount());

  useEffect(() => {
    const el = ref.current.scroller.current;
    if (!el) return;
    let frame = 0;
    const onScroll = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        recount();
      });
      settleSoon();
    };
    const input = () => void inputs.current++;
    const press = () => {
      down.current = true;
      input();
    };
    const release = () => {
      down.current = false;
      settleSoon();
    };
    const RELEASES = ["pointerup", "pointercancel", "touchend", "touchcancel", "contextmenu"] as const;
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", input, { passive: true });
    el.addEventListener("touchstart", press, { passive: true });
    el.addEventListener("pointerdown", press, { passive: true });
    for (const type of RELEASES) window.addEventListener(type, release, { passive: true });
    document.addEventListener("keydown", input, { passive: true });
    // A row left, a menu or dialog closed: focus moves.
    document.addEventListener("focusin", settleSoon);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", input);
      el.removeEventListener("touchstart", press);
      el.removeEventListener("pointerdown", press);
      for (const type of RELEASES) window.removeEventListener(type, release);
      document.removeEventListener("keydown", input);
      document.removeEventListener("focusin", settleSoon);
    };
  }, [ref, recount, settleSoon]);

  // Hidden for AWAY_MS or more, the tab comes back at the newest articles. An article open stays open, and the list
  // beside it as it was. A shorter absence changes nothing but what arrived meanwhile.
  useEffect(() => {
    let hiddenAt: number | null = null;
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
        return;
      }
      const away = hiddenAt !== null && Date.now() - hiddenAt >= AWAY_MS;
      hiddenAt = null;
      down.current = false;
      if (!away || ref.current.open) return settleSoon();
      ref.current.scrollToStart(false);
      if (online()) void bring("away");
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [ref, bring, settleSoon]);

  const toTop = useCallback(() => {
    const l = ref.current;
    l.scrollToStart(true);
    if (running.current || l.pending > 0) void bring("tap");
  }, [ref, bring]);
  const fill = useCallback(() => bring("empty"), [bring]);

  return { status, toTop, fill, filling, freed: settleSoon };
}
