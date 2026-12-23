import { describe, expect, it } from "vitest";
import type { Feed, Scope } from "@/api/types";
import { emptyCopy } from "./listCopy";

const all: Scope = { view: "all" };

describe("emptyCopy: a list with no articles yet names its own place", () => {
  it("says this feed on a feed's list, never these feeds", () => {
    expect(emptyCopy({ ...all, feed: "3" }).body).toBe("Kipple hasn't fetched anything from this feed yet.");
  });

  it("says the feeds in this folder on a folder's list", () => {
    expect(emptyCopy({ ...all, folder: "2" }, 0, undefined, 4).body).toBe("Kipple hasn't fetched anything from the feeds in this folder yet.");
  });

  it("says your feeds on the whole library", () => {
    expect(emptyCopy(all).body).toBe("Kipple hasn't fetched anything from your feeds yet.");
  });
});

describe("emptyCopy: a length is picked and nothing has it", () => {
  const long = { length: "long" } as const;
  it("says so in every view and for a feed or a folder, with the way back to any length", () => {
    const body = (scope: Scope, scopeFeeds?: number) => {
      const c = emptyCopy(scope, 0, undefined, scopeFeeds);
      expect(c.title).toBe("No articles of this length");
      expect(c.next).toBe("length");
      return c.body;
    };
    expect(body({ view: "all", ...long })).toBe("No article here is over 15 min.");
    expect(body({ view: "unread", ...long })).toBe("No unread article here is over 15 min.");
    expect(body({ view: "starred", length: "medium" })).toBe("No starred article here is 6 to 15 min.");
    expect(body({ view: "muted", length: "short" })).toBe("No muted article here is 5 min or less.");
    expect(body({ view: "all", feed: "3", ...long })).toBe("No article in this feed is over 15 min.");
    expect(body({ view: "unread", folder: "2", ...long }, 4)).toBe("No unread article in this folder is over 15 min.");
    expect(body({ view: "unread", after: "9", ...long })).toBe("No new article here is over 15 min.");
  });

  it("keeps what is true whatever the length: a folder with no feeds, a feed with no article, a failing feed's reason", () => {
    expect(emptyCopy({ view: "all", folder: "2", ...long }, 0, undefined, 0).title).toBe("This folder has no feeds");
    expect(emptyCopy({ view: "unread", feed: "3", ...long }, 0, undefined, undefined, { feedEmpty: true }).next).toBe("refresh");
    const failing = { status: "failing", last_error: "404", last_error_class: "http_404" } as unknown as Feed;
    const c = emptyCopy({ view: "all", feed: "3", ...long }, 0, failing);
    expect(c).toMatchObject({ title: "No articles of this length", health: true, next: "length" });
    expect(c.body).toMatch(/^No article in this feed is over 15 min\. Kipple can't fetch this feed: /);
  });

  it("still tells of new articles that wait", () => {
    expect(emptyCopy({ view: "unread", ...long }, 2, undefined, undefined, { filling: true }).title).toBe("Loading new articles");
    expect(emptyCopy({ view: "unread", ...long }, 2).body).toBe("No unread article here is over 15 min. 2 new articles arrived. Tap the title to load them.");
  });
});

describe("emptyCopy: a feed with no article at all (#999)", () => {
  const empty = { feedEmpty: true };
  it("says No articles yet with Refresh now on Unread and on All", () => {
    for (const view of ["unread", "all"] as const) {
      expect(emptyCopy({ view, feed: "3" }, 0, undefined, undefined, empty)).toEqual({
        title: "No articles yet",
        body: "Kipple hasn't fetched anything from this feed yet.",
        next: "refresh",
      });
    }
  });

  it("offers no Refresh now for a paused feed, which the server does not fetch, and says how to get its articles", () => {
    const paused = { status: "disabled", last_error: null, last_error_class: null } as unknown as Feed;
    for (const scope of [{ view: "unread", feed: "3" }, { view: "all", feed: "3" }, { view: "all", feed: "3", length: "long" }] as Scope[]) {
      expect(emptyCopy(scope, 0, paused, undefined, empty)).toEqual({
        title: "No articles yet",
        body: "This feed is paused. Resume it in Feed health to fetch its articles.",
      });
    }
    for (const status of ["ok", "silent", "throttled", "redirecting"]) expect(emptyCopy({ view: "all", feed: "3" }, 0, { ...paused, status } as Feed, undefined, empty).next, status).toBe("refresh");
  });

  it("leaves a feed that was read out, a folder and the library as they were", () => {
    expect(emptyCopy({ view: "unread", feed: "3" })).toEqual({ title: "All caught up", body: "No unread articles.", next: "all" });
    expect(emptyCopy({ view: "unread", folder: "2" }, 0, undefined, 4, empty).title).toBe("All caught up");
    expect(emptyCopy({ view: "all" }, 0, undefined, undefined, empty).next).toBeUndefined();
  });
});

describe("emptyCopy: a list that loads its arrivals by itself (#986)", () => {
  it("says Loading new articles, with no tap asked", () => {
    expect(emptyCopy({ view: "unread" }, 2, undefined, undefined, { filling: true })).toEqual({ title: "Loading new articles", body: "2 new articles arrived." });
  });
  it("keeps the tap wording when it will not fill by itself", () => {
    expect(emptyCopy({ view: "unread" }, 1).body).toBe("1 new article arrived. Tap the title to load it.");
    expect(emptyCopy({ view: "unread" }, 1, undefined, undefined, { filling: false }).title).toBe("All caught up");
  });
});
