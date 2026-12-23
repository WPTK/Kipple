import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AWAY_MS } from "./away";
import { LIST_PLACE_CAP, LIST_PLACE_KEY, listPlace, newPageLoad, rememberListTop, showingPlaceList } from "./listPlace";

describe("list place on the device (#481)", () => {
  beforeEach(() => localStorage.clear());

  it("keeps the article at the top of each list and how far it is from the top, and forgets a list back at its top", () => {
    rememberListTop("unread", { id: "42", y: -31.5 });
    rememberListTop("all|feed=1", { id: "7", y: 12 });
    expect(listPlace("unread")).toEqual({ id: "42", y: -31.5 });
    expect(listPlace("all|feed=1")).toEqual({ id: "7", y: 12 });
    rememberListTop("unread", null);
    expect(listPlace("unread")).toBeNull();
    expect(listPlace("all|feed=1")).toEqual({ id: "7", y: 12 });
  });

  it("reads a place an older version kept, which says only which article, as that article at the top", () => {
    localStorage.setItem(LIST_PLACE_KEY, JSON.stringify({ unread: { id: "42", at: Date.now() } }));
    expect(listPlace("unread")).toEqual({ id: "42", y: 0 });
  });

  it("follows the same article on without taking it for a new place", () => {
    localStorage.setItem(LIST_PLACE_KEY, JSON.stringify({ unread: { id: "42", at: 5, y: 0 } }));
    rememberListTop("unread", { id: "42", y: -20 });
    expect(JSON.parse(localStorage.getItem(LIST_PLACE_KEY)!).unread).toEqual({ id: "42", at: 5, y: -20 });
  });

  it("keeps only the most recently scrolled lists", () => {
    const base = Date.now() - 1000;
    vi.useFakeTimers();
    try {
      for (let i = 0; i <= LIST_PLACE_CAP; i++) {
        vi.setSystemTime(base + i);
        rememberListTop(`list${i}`, { id: String(i), y: 0 });
      }
    } finally {
      vi.useRealTimers();
    }
    expect(listPlace("list0")).toBeNull();
    expect(listPlace(`list${LIST_PLACE_CAP}`)?.id).toBe(String(LIST_PLACE_CAP));
    expect(Object.keys(JSON.parse(localStorage.getItem(LIST_PLACE_KEY)!))).toHaveLength(LIST_PLACE_CAP);
  });

  it("reads a damaged entry as no place", () => {
    localStorage.setItem(LIST_PLACE_KEY, "not json");
    expect(listPlace("unread")).toBeNull();
    localStorage.setItem(LIST_PLACE_KEY, JSON.stringify({ unread: { id: 5 } }));
    expect(listPlace("unread")).toBeNull();
  });
});

describe("how long ago the reader left a place (#965)", () => {
  const T = new Date(2026, 9, 15, 12, 0, 0).getTime();
  const MINUTE = 60_000;

  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers({ toFake: ["Date"], now: T });
    newPageLoad();
  });
  afterEach(() => {
    showingPlaceList(null);
    window.history.replaceState(null, "", "/");
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    vi.useRealTimers();
  });

  const stored = (places: Record<string, { id: string; at: number; left?: number }>) => localStorage.setItem(LIST_PLACE_KEY, JSON.stringify(places));
  const setVisibility = (state: "visible" | "hidden") => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
    document.dispatchEvent(new Event("visibilitychange"));
  };

  it("ignores a place left 5 minutes ago or more, and restores a newer one", () => {
    expect(AWAY_MS).toBe(5 * MINUTE);
    stored({
      unread: { id: "7", at: T - AWAY_MS, left: T - AWAY_MS },
      all: { id: "9", at: T - AWAY_MS + 1000, left: T - AWAY_MS + 1000 },
    });
    expect(listPlace("unread")).toBeNull();
    expect(listPlace("all")?.id).toBe("9");
  });

  it("counts from when the reader left, not from the last scroll", () => {
    stored({ unread: { id: "7", at: T - 60 * MINUTE, left: T - MINUTE } });
    expect(listPlace("unread")?.id).toBe("7");
  });

  it("judges a place with no leaving time by its last scroll", () => {
    stored({ unread: { id: "7", at: T - AWAY_MS }, all: { id: "9", at: T - MINUTE } });
    expect(listPlace("unread")).toBeNull();
    expect(listPlace("all")?.id).toBe("9");
  });

  it("takes a place stamped later than now (a clock set back since) as too old", () => {
    stored({ unread: { id: "7", at: T + 24 * 60 * MINUTE, left: T + 24 * 60 * MINUTE } });
    expect(listPlace("unread")).toBeNull();
  });

  it("judges the age as of the page load: time spent in this page before the list is shown is not time away", () => {
    stored({ unread: { id: "7", at: T - MINUTE, left: T - MINUTE } });
    vi.setSystemTime(T + 60 * MINUTE);
    expect(listPlace("unread")?.id).toBe("7");
  });

  it.each([
    ["the page being hidden", () => setVisibility("hidden")],
    ["the page being left", () => void window.dispatchEvent(new Event("pagehide"))],
  ])("stamps the place of the list on screen on %s, and no other list's", (_, leave) => {
    rememberListTop("unread", { id: "7", y: 0 });
    rememberListTop("all", { id: "8", y: 0 });
    showingPlaceList("unread");
    vi.setSystemTime(T + 60 * MINUTE);
    leave();
    newPageLoad();
    expect(listPlace("unread")?.id).toBe("7");
    expect(listPlace("all")).toBeNull();
  });

  it("stamps nothing when the page is shown again", () => {
    rememberListTop("unread", { id: "7", y: 0 });
    showingPlaceList("unread");
    vi.setSystemTime(T + 60 * MINUTE);
    setVisibility("visible");
    newPageLoad();
    expect(listPlace("unread")).toBeNull();
  });

  it("stamps a list as it is left for another screen or a search, and not again when the page is left from there", () => {
    rememberListTop("unread", { id: "7", y: 0 });
    showingPlaceList("unread");
    vi.setSystemTime(T + 60 * MINUTE);
    showingPlaceList(null);
    vi.setSystemTime(T + 120 * MINUTE);
    window.dispatchEvent(new Event("pagehide"));
    newPageLoad();
    expect(JSON.parse(localStorage.getItem(LIST_PLACE_KEY)!).unread.left).toBe(T + 60 * MINUTE);
    expect(listPlace("unread")).toBeNull();
  });

  it("does not stamp a list left before a long absence when an article is opened over it from another screen", () => {
    rememberListTop("all", { id: "500", y: 0 });
    showingPlaceList("all");
    vi.setSystemTime(T + MINUTE);
    showingPlaceList(null);
    setVisibility("hidden");
    vi.setSystemTime(T + 15 * MINUTE);
    setVisibility("visible");
    window.history.replaceState(null, "", "/i/1009");
    showingPlaceList("all", "all");
    vi.setSystemTime(T + 16 * MINUTE);
    showingPlaceList(null);
    vi.setSystemTime(T + 19 * MINUTE);
    newPageLoad();
    expect(listPlace("all")).toBeNull();
  });

  describe("the list an article covers as the page loads", () => {
    const old = () => stored({ all: { id: "9", at: T - 2 * AWAY_MS, left: T - AWAY_MS } });

    it("keeps its place however long ago it was left", () => {
      old();
      showingPlaceList("all", "all");
      expect(listPlace("all")?.id).toBe("9");
    });

    it("is named only by the load, not by an article opened later from another screen", () => {
      old();
      window.history.replaceState(null, "", "/i/1009");
      showingPlaceList("all", "all");
      expect(listPlace("all")).toBeNull();
    });

    it("keeps its place through a long absence while the article still covers it", () => {
      old();
      showingPlaceList("all", "all");
      setVisibility("hidden");
      vi.setSystemTime(T + 60 * MINUTE);
      setVisibility("visible");
      expect(listPlace("all")?.id).toBe("9");
    });

    it("is no longer one once a long absence ends with another list showing, or once it is shown", () => {
      old();
      showingPlaceList("all", "all");
      showingPlaceList("unread");
      setVisibility("hidden");
      vi.setSystemTime(T + 60 * MINUTE);
      setVisibility("visible");
      expect(listPlace("all")).toBeNull();
      newPageLoad();
      old();
      showingPlaceList("all", "all");
      showingPlaceList("all");
      expect(listPlace("all")).toBeNull();
    });
  });
});
