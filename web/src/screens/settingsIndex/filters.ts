import type { SettingEntry } from "./types";

/**
 * Settings > Filters & Saved Searches. Each section is one anchor: the rows of filters and saved searches are the
 * person's own data, not settings, so they are not indexed one by one.
 */
export const FILTERS_ENTRIES: readonly SettingEntry[] = [
  {
    id: "filters.filters",
    group: "filters",
    section: "Filters",
    label: "Filters",
    kind: "setting",
    help: "Rules that run on every new article. Muted articles go to Muted, where you can restore them.",
    keywords: ["new filter", "mute", "block", "hide articles", "keywords", "highlight", "regex", "rules"],
  },
  {
    id: "filters.saved-searches",
    group: "filters",
    section: "Saved searches",
    label: "Saved searches",
    kind: "setting",
    help: "Listed with their unread count in the sidebar. Rename, reorder or delete them.",
    keywords: ["search", "smart folder", "reorder"],
  },
];
