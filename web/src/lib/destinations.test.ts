import { describe, expect, it } from "vitest";
import { cleanSidebarItems, currentDestination, DEFAULT_SIDEBAR_ITEMS, DESTINATIONS, LISTS, SIDEBAR_ITEM_IDS, sidebarCurrent } from "./destinations";

describe("currentDestination", () => {
  it.each([
    ["/l/unread", "", "unread"],
    ["/l", "", "unread"],
    ["/l/all", "", "all"],
    ["/l/starred", "", "starred"],
    ["/l/muted", "", "muted"],
    ["/l/unread", "?feed=3", "feeds"],
    ["/l/all", "?folder=2", "feeds"],
    ["/feeds", "", "feeds"],
    ["/feeds/index", "", "feedIndex"],
    ["/health", "", "feeds"],
    ["/search", "?q=x", "search"],
    ["/stats", "", "stats"],
    ["/stats/wrapped", "", "stats"],
    ["/settings/backup", "", "settings"],
    ["/i/12", "", null],
    ["/setup", "", null],
  ])("%s%s is %s", (path, search, want) => {
    expect(currentDestination(path, search)).toBe(want);
  });

  it.each([
    ["/search", "?q=x", "search"],
    ["/search", "?q=x&ss=s1", null],
    ["/l/unread", "?feed=3", null],
    ["/l/all", "?folder=2", null],
    ["/feeds", "", "feeds"],
    ["/l/starred", "", "starred"],
    ["/i/12", "", null],
  ])("the sidebar marks %s%s as %s", (path, search, want) => {
    expect(sidebarCurrent(path, search)).toBe(want);
  });

  it("marks Feed health only while its row is shown, else Feeds stays current", () => {
    expect(sidebarCurrent("/health", "")).toBe("feeds");
    expect(sidebarCurrent("/health", "", DEFAULT_SIDEBAR_ITEMS)).toBe("feeds");
    expect(sidebarCurrent("/health", "", [...DEFAULT_SIDEBAR_ITEMS, "health"])).toBe("health");
    expect(sidebarCurrent("/feeds", "", [...DEFAULT_SIDEBAR_ITEMS, "health"])).toBe("feeds");
    expect(currentDestination("/health")).toBe("feeds");
  });

  it("the tab bar still counts a saved search as Search", () => {
    expect(currentDestination("/search", "?q=x&ss=s1")).toBe("search");
  });

  it("names the four lists once, in order, each with its own icon", () => {
    expect(LISTS.map((d) => d.label)).toEqual(["Unread", "All articles", "Starred", "Muted"]);
    expect(new Set(Object.values(DESTINATIONS).map((d) => d.icon)).size).toBe(Object.keys(DESTINATIONS).length);
  });
});

describe("the sidebar item list", () => {
  it("has eight choosable ids and a default of the first seven", () => {
    expect(SIDEBAR_ITEM_IDS).toHaveLength(8);
    expect(DEFAULT_SIDEBAR_ITEMS).toEqual(SIDEBAR_ITEM_IDS.slice(0, 7));
    expect(DEFAULT_SIDEBAR_ITEMS).not.toContain("health");
  });

  it("cleans a stored list: known ids once each, in order; null for a non-list", () => {
    expect(cleanSidebarItems(["health", "unread", "unread", "stats", "bogus", 3, "feeds"])).toEqual(["health", "unread", "feeds"]);
    expect(cleanSidebarItems([])).toEqual([]);
    expect(cleanSidebarItems(["x"])).toBeNull();
    expect(cleanSidebarItems(["stats", 3])).toBeNull();
    expect(cleanSidebarItems(null)).toBeNull();
    expect(cleanSidebarItems("unread")).toBeNull();
    expect(cleanSidebarItems(undefined)).toBeNull();
  });
});
