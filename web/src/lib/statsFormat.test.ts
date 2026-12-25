import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { StatsSource } from "@/api/types";
import {
  activityBars,
  addDays,
  durationLabel,
  feedRows,
  folderRows,
  heatLevel,
  hourLabel,
  parseDay,
  pctLabel,
  plural,
  readRateNote,
  shortDate,
  sortRows,
  weekOrder,
} from "./statsFormat";

describe("readRateNote", () => {
  const r = (items_read: number, new_items: number) => ({ items_read, new_items, rate: new_items ? Math.min(1, items_read / new_items) : null });
  const span = `from ${shortDate("2026-09-05")} to ${shortDate("2026-09-23")}`;
  it("gives the counts and the window of complete days", () => {
    expect(readRateNote(r(31, 50), "2026-09-05", "2026-09-23")).toBe(`31 of 50 new ${span}`);
    expect(readRateNote(r(1, 2), "2026-09-23", "2026-09-23")).toBe(`1 of 2 new on ${shortDate("2026-09-23")}`);
  });
  it("says why there is no rate", () => {
    expect(readRateNote(r(0, 0), null, null)).toBe("Not enough history");
    expect(readRateNote(undefined, "2026-09-05", "2026-09-23")).toBe("Not enough history");
    expect(readRateNote(r(0, 0), "2026-09-05", "2026-09-23")).toBe(`No new articles ${span}`);
    expect(readRateNote(r(0, 0), "2026-09-23", "2026-09-23")).toBe(`No new articles on ${shortDate("2026-09-23")}`);
  });
  it("a folder has no rate, a feed carries its own", () => {
    const base = { feed_id: "1", feed_title: "A", folder_id: "9", folder_name: "F", items_read: 1, opens: 1, active_seconds: 0, avg_read_seconds: null, bounce_rate: null, open_original_rate: null, stars: 0, subscribed: true, timed_seconds: 0, timed_items: 0 };
    const src: StatsSource[] = [{ ...base, read_rate: r(1, 4) }, { ...base, feed_id: "2" }];
    expect(feedRows(src).map((x) => x.read_rate)).toEqual([0.25, null]);
    expect(folderRows(src)[0]!.read_rate).toBeNull();
  });
});

describe("plural", () => {
  it("writes the number as the reader's locale does", () => {
    expect(plural(1, "article")).toBe("1 article");
    expect(plural(1437, "article")).toBe("1,437 articles");
  });
});

describe("durationLabel", () => {
  it("rounds minutes and spells hours", () => {
    expect(durationLabel(0)).toBe("0 min");
    expect(durationLabel(20)).toBe("20 s");
    expect(durationLabel(0.2)).toBe("1 s");
    expect(durationLabel(60)).toBe("60 s");
    expect(durationLabel(89)).toBe("89 s");
    expect(durationLabel(119)).toBe("119 s");
    expect(durationLabel(120)).toBe("2 min");
    expect(durationLabel(150)).toBe("3 min");
    expect(durationLabel(3599)).toBe("1h");
    expect(durationLabel(4800)).toBe("1h 20m");
    expect(durationLabel(7200)).toBe("2h");
    expect(durationLabel(null)).toBe("Not enough data yet");
  });
});

describe("small helpers", () => {
  it("formats percentages, hours and days", () => {
    expect(pctLabel(0.456)).toBe("46%");
    expect(pctLabel(null)).toBe("Not enough data yet");
    expect(hourLabel(0)).toBe("12 am");
    expect(hourLabel(12)).toBe("12 pm");
    expect(hourLabel(20)).toBe("8 pm");
    expect(parseDay("2026-09-01").getDate()).toBe(1);
    expect(weekOrder("sunday")).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(weekOrder("monday")).toEqual([1, 2, 3, 4, 5, 6, 0]);
    expect(heatLevel(0, [1, 2])).toBe(0);
    expect(heatLevel(5, [])).toBe(0);
    // One huge value does not push the rest into the lightest shade: ranks spread over 1-4.
    const spread = [1, 2, 3, 4, 5, 6, 7, 8, 9000];
    expect([1, 3, 5, 7, 9000].map((v) => heatLevel(v, spread))).toEqual([1, 1, 2, 3, 4]);
    expect(heatLevel(7, [7])).toBe(1);
    expect(heatLevel(3, [3, 3, 3, 3])).toBe(1);
  });
});

const src = (o: Partial<StatsSource>): StatsSource => ({
  feed_id: "1",
  feed_title: "F",
  folder_id: "10",
  folder_name: "Tech",
  items_read: 0,
  opens: 0,
  active_seconds: 0,
  timed_seconds: 0,
  timed_items: 0,
  avg_read_seconds: null,
  bounce_rate: null,
  open_original_rate: null,
  stars: 0,
  subscribed: true,
  ...o,
});

describe("rollup", () => {
  const list = [
    src({ feed_id: "1", feed_title: "A", items_read: 30, opens: 40, active_seconds: 1800, timed_seconds: 1800, timed_items: 30, avg_read_seconds: 60, bounce_rate: 0.5, open_original_rate: 0.1, stars: 2, tracked_opens: 40, bounces: 20, items_opened: 30, items_original: 3 }),
    src({ feed_id: "2", feed_title: "B", items_read: 10, opens: 60, active_seconds: 3000, timed_seconds: 3000, timed_items: 10, avg_read_seconds: 300, bounce_rate: 0.1, open_original_rate: 0.3, stars: 1, tracked_opens: 60, bounces: 6, items_opened: 10, items_original: 3 }),
    src({ feed_id: "3", feed_title: "C", folder_id: null, folder_name: null, items_read: 4, opens: 4, stars: 0 }),
  ];
  it("adds counts and weights the averages", () => {
    const rows = folderRows(list);
    const tech = rows.find((r) => r.name === "Tech")!;
    expect(tech).toMatchObject({ items_read: 40, opens: 100, active_seconds: 4800, stars: 3, count: 2 });
    expect(tech.avg_read_seconds).toBeCloseTo(4800 / 40); // timed seconds over timed items
    expect(tech.bounce_rate).toBeCloseTo(26 / 100);
    expect(tech.open_original_rate).toBeCloseTo(6 / 40);
    expect(rows.find((r) => r.name === "Uncategorized")?.bounce_rate).toBeNull();
  });
  it("rolls the average up as timed seconds over timed items, like the server", () => {
    const legacyHeavy = [
      src({ feed_id: "1", items_read: 100, active_seconds: 600, timed_seconds: 600, timed_items: 10, avg_read_seconds: 60 }),
      src({ feed_id: "2", items_read: 5, active_seconds: 300, timed_seconds: 300, timed_items: 5, avg_read_seconds: 60 }),
    ];
    expect(folderRows(legacyHeavy)[0]?.avg_read_seconds).toBe(60); // not 900 / 105
    expect(folderRows([src({ items_read: 4 })])[0]?.avg_read_seconds).toBeNull();
  });
  it("sorts by the chosen measure", () => {
    expect(sortRows(feedRows(list), "items").map((r) => r.name)).toEqual(["A", "B", "C"]);
    expect(sortRows(feedRows(list), "minutes").map((r) => r.name)[0]).toBe("B");
    expect(sortRows(feedRows(list), "stars").filter((r) => r.stars > 0).map((r) => r.name)).toEqual(["A", "B"]);
  });
});

describe("comparison and months", () => {
  it("names the period before a range", async () => {
    const { previousPeriod, changeLabel, monthlyBars } = await import("./statsFormat");
    // Today (the range end) is left out of both sides: 29 complete days against the 29 before them.
    expect(previousPeriod({ key: "month", from: "2026-08-28", to: "2026-09-26" })).toEqual({ current: { from: "2026-08-28", to: "2026-09-25" }, from: "2026-07-30", to: "2026-08-27", label: "the previous 29 days" });
    expect(previousPeriod({ key: "week", from: "2026-09-20", to: "2026-09-22" })).toEqual({ current: { from: "2026-09-20", to: "2026-09-21" }, from: "2026-09-13", to: "2026-09-14", label: "the same days last week" });
    expect(previousPeriod({ key: "week", from: "2026-09-20", to: "2026-09-20" })).toBeNull(); // only today: no complete day yet
    expect(previousPeriod({ key: "all", from: "2026-01-01", to: "2026-07-19" })).toBeNull();
    const n = (x: number) => String(x);
    expect(changeLabel(142, 120, n)).toBe("+18% from 120");
    expect(changeLabel(38, 40, n)).toBe("-5% from 40");
    expect(changeLabel(7, 7, n)).toBe("no change from 7");
    expect(changeLabel(3, 0, n)).toBe("up from 0");
    const bars = monthlyBars([
      { date: "2026-01-30", items_read: 2, active_seconds: 10 },
      { date: "2026-01-31", items_read: 1, active_seconds: 5 },
      { date: "2026-03-01", items_read: 4, active_seconds: 0 },
    ]);
    expect(bars.map((b) => [b.month, b.items_read])).toEqual([["2026-01", 3], ["2026-02", 0], ["2026-03", 4]]);
  });
});

describe("day arithmetic with a pinned time zone", () => {
  const prevTz = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = "America/New_York";
  });
  afterAll(() => {
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
  });

  it("steps whole calendar days across daylight saving changes and Feb 29", async () => {
    const { addDays, previousPeriod } = await import("./statsFormat");
    expect(addDays("2026-03-07", 1)).toBe("2026-03-08");
    expect(addDays("2026-03-08", 1)).toBe("2026-03-09"); // spring forward: a 23-hour day
    expect(addDays("2026-11-01", 1)).toBe("2026-11-02"); // fall back: a 25-hour day
    expect(addDays("2026-11-02", -1)).toBe("2026-11-01");
    expect(addDays("2028-02-28", 2)).toBe("2028-03-01");
    expect(addDays("2028-03-01", -1)).toBe("2028-02-29");
    expect(previousPeriod({ key: "month", from: "2026-03-20", to: "2026-04-18" })).toEqual({ current: { from: "2026-03-20", to: "2026-04-17" }, from: "2026-02-19", to: "2026-03-19", label: "the previous 29 days" });
    expect(previousPeriod({ key: "year", from: "2028-03-01", to: "2029-02-28" })?.to).toBe("2028-02-29");
  });
});

describe("activityBars", () => {
  const year = (readFrom: number) =>
    Array.from({ length: 365 }, (_, i) => ({ date: addDays("2025-10-26", i), items_read: i >= readFrom ? 1 : 0, active_seconds: 0 }));

  it("keeps a short range one bar per day, empty days included", () => {
    const r = activityBars(year(0).slice(0, 30));
    expect(r.unit).toBe("day");
    expect(r.rows).toHaveLength(30);
  });

  it("cuts the empty lead of a long range when the rest fits as days", () => {
    const r = activityBars(year(335));
    expect(r.unit).toBe("day");
    expect(r.rows).toHaveLength(30);
    expect(r.rows[0]!.date).toBe(addDays("2025-10-26", 335));
  });

  it("folds a full year into calendar weeks that keep the totals", () => {
    // 2025-10-26 is a Sunday: the first week is whole, the last (today's) is partial.
    const r = activityBars(year(0));
    expect(r.unit).toBe("week");
    expect(r.rows).toHaveLength(53);
    expect(r.rows[0]).toMatchObject({ date: "2025-10-26", end: "2025-11-01", items_read: 7 });
    expect(r.rows[52]).toMatchObject({ items_read: 1 });
    expect(r.rows.reduce((a, d) => a + d.items_read, 0)).toBe(365);
  });

  it("starts each week on the reader's week start", () => {
    const r = activityBars(year(0), "monday");
    expect(r.rows[0]).toMatchObject({ date: "2025-10-26", end: "2025-10-26", items_read: 1 });
    expect(r.rows[1]).toMatchObject({ date: "2025-10-27", end: "2025-11-02", items_read: 7 });
  });

  it("folds only past 120 days", () => {
    expect(activityBars(year(0).slice(0, 120)).unit).toBe("day");
    expect(activityBars(year(0).slice(0, 121)).unit).toBe("week");
  });
});
