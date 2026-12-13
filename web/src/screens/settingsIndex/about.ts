import type { SettingEntry } from "./types";

const ABOUT = "About";

export const ABOUT_ENTRIES: readonly SettingEntry[] = [
  {
    id: "about.version",
    group: "about",
    section: ABOUT,
    label: "Version and build",
    kind: "setting",
    help: "The version of the server and of this page, and Reload when the two web builds differ.",
    keywords: ["update", "service worker", "offline", "reload"],
  },
  {
    id: "about.copy-debug",
    group: "about",
    section: ABOUT,
    label: "Copy debug info",
    kind: "action",
    help: "A plain-text block for a bug report. It holds no username, address or path.",
    keywords: ["bug report", "diagnostics", "support", "issue"],
  },
  {
    id: "about.whats-new",
    group: "about",
    section: ABOUT,
    label: "What's new",
    kind: "action",
    keywords: ["changelog", "release notes", "new features"],
  },
  {
    id: "about.keyboard",
    group: "about",
    section: ABOUT,
    label: "Keyboard",
    kind: "setting",
    help: "The keys that move, open or close things.",
    keywords: ["shortcuts", "keys", "hotkeys", "tab", "escape"],
  },
];
