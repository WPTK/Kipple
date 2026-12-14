import type { SettingEntry } from "./types";

const DATA = "Your stats data";

/** Settings > Stats settings: the data actions. The switches on the page are server settings, indexed from their metadata. */
export const STATISTICS_ENTRIES: readonly SettingEntry[] = [
  {
    id: "statistics.export",
    group: "statistics",
    section: DATA,
    label: "Export stats",
    kind: "action",
    help: "Export what Kipple has recorded.",
    keywords: ["download", "csv", "reading history"],
  },
  {
    id: "statistics.delete-range",
    group: "statistics",
    section: DATA,
    label: "Delete a date range of stats",
    kind: "action",
    keywords: ["erase", "remove", "reading history"],
  },
  {
    id: "statistics.delete-all",
    group: "statistics",
    section: DATA,
    label: "Delete all stats",
    kind: "action",
    keywords: ["erase", "remove", "reading history", "clear"],
  },
];
