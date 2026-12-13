import { describe, expect, it } from "vitest";
import type { Scope } from "@/api/types";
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
