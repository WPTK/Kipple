import { describe, expect, it } from "vitest";
import { statusInfo } from "./feedStatus";
import { heldFeeds, refreshMessage } from "./refreshResult";

// 3 pm on a local day, so "today" and "tomorrow" are the same wherever the tests run.
const now = new Date(2026, 8, 24, 15, 0).getTime();
const at = (h: number, day = 24) => new Date(2026, 8, day, h, 47).getTime() / 1000;
const time = (unix: number) => new Date(unix * 1000).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

describe("what is said about a fetch that was asked for", () => {
  it("a feed Kipple did not ask for, because its site is to be left alone, is not called working or empty", () => {
    const held = { outcome: "skipped", new_items: 0, error: null, error_class: null, host_throttled_until: at(17) };
    const text = `Slow site was not fetched. The site was busy, so Kipple waits until ${time(at(17))} before it asks again.`;
    expect(refreshMessage("Slow site", held, {}, now)).toEqual({ text });
    expect(refreshMessage("Slow site", held, { repair: true }, now)).toEqual({ text });
    expect(refreshMessage("Slow site", { outcome: "skipped" }, {}, now).text).toBe("Slow site was not fetched. The site was busy, so Kipple waits before it asks again.");
  });

  // The wait can be Kipple's own choice (no Retry-After, or one it cut short), and the same answer comes for both.
  it("never says the site asked for the wait", () => {
    for (const s of [refreshMessage("X", { outcome: "skipped", host_throttled_until: at(17) }, {}, now).text, refreshMessage("X", { outcome: "skipped" }).text, heldFeeds(1), heldFeeds(2), statusInfo("throttled").hint]) expect(s).not.toMatch(/asked/);
  });

  it("names the day when the wait does not end today", () => {
    const { text } = refreshMessage("Slow site", { outcome: "skipped", host_throttled_until: at(2, 25) }, {}, now);
    expect(text).toContain(time(at(2, 25)));
    expect(text).toMatch(/25/);
  });

  it("says a failure's reason, with Kipple's capital in the middle of a sentence too", () => {
    const refused = { outcome: "error", error: "HTTP 403", error_class: "http" };
    expect(refreshMessage("X", refused)).toEqual({ text: "Couldn't fetch X. The site won't let Kipple read this feed.", error: true });
    expect(refreshMessage("X", refused, { repair: true })).toEqual({ text: "X still can't be fetched: the site won't let Kipple read this feed.", error: true });
    const blocked = { outcome: "error", error: "private address", error_class: "ssrf" };
    expect(refreshMessage("X", blocked, { repair: true }).text).toBe("X still can't be fetched: Kipple is not allowed to fetch this address.");
  });

  it("says what a fetch brought in, or that it is still going", () => {
    expect(refreshMessage("X", { outcome: "ok", new_items: 1 }).text).toBe("X: 1 new article");
    expect(refreshMessage("X", { outcome: "not_modified", new_items: 0 }).text).toBe("X: no new articles");
    expect(refreshMessage("X", { outcome: "ok", new_items: 2 }, { repair: true }).text).toBe("X works again: 2 new articles.");
    expect(refreshMessage("X", { outcome: "ok", new_items: 0 }, { repair: true }).text).toBe("X works again.");
    expect(refreshMessage("X", { pending: true }).text).toBe("Still fetching X. Check Feed health in a moment.");
  });

  it("counts the feeds left alone, for a refresh of several", () => {
    expect(heldFeeds(0)).toBe("");
    expect(heldFeeds(1)).toBe("1 feed was not fetched because its site was busy.");
    expect(heldFeeds(3)).toBe("3 feeds were not fetched because their sites were busy.");
  });
});
