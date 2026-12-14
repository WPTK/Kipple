import type { SettingEntry } from "./types";

/** Settings > Sync & Feeds. Its server settings are indexed from their metadata (server.ts); only the link is written here. */
export const SYNC_ENTRIES: readonly SettingEntry[] = [
  {
    id: "sync.feed-health",
    group: "sync",
    section: "Sync & Feeds",
    label: "Feed health",
    kind: "link",
    help: "Feeds that fail to load, redirect or have gone quiet.",
    keywords: ["broken feeds", "errors", "failing", "stale"],
  },
];
