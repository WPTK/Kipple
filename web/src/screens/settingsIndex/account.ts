import type { SettingEntry } from "./types";

const DEVICES = "Devices";
const SIGN_IN = "Sign-in";
const SYNC_APPS = "Sync apps (Google Reader compatible)";
const BACKUP = "Backup and data";

/** Settings > Account & Devices. The device rows themselves are the person's own data and are not indexed. */
export const ACCOUNT_ENTRIES: readonly SettingEntry[] = [
  {
    id: "account.device-name",
    group: "account",
    section: DEVICES,
    label: "This device's name",
    kind: "setting",
    help: "Leave empty to use a description of the browser.",
    keywords: ["rename device", "browser name"],
  },
  {
    id: "account.device-default",
    group: "account",
    section: DEVICES,
    label: "Use this device's settings as the default for new devices",
    kind: "action",
    keywords: ["copy settings", "new device"],
  },
  {
    id: "account.device-reset",
    group: "account",
    section: DEVICES,
    label: "Reset this device's settings",
    kind: "action",
    help: "Back to the defaults. Per-list settings can be cleared too.",
    keywords: ["clear per-list settings", "defaults", "forget device"],
  },
  {
    id: "account.sign-out",
    group: "account",
    section: SIGN_IN,
    label: "Sign out",
    kind: "action",
    // Without a password there is nothing to sign out of (AccountSection leaves the button out).
    available: (ctx) => ctx.authMode !== "open",
    keywords: ["log out", "logout"],
  },
  {
    id: "account.password",
    group: "account",
    section: SIGN_IN,
    label: "Web password",
    kind: "setting",
    help: "Set or change the password that signs you in. Remove it when Cloudflare Access signs you in.",
    keywords: ["change password", "set password", "remove password", "sign in", "login"],
  },
  {
    id: "account.sync-address",
    group: "account",
    section: SYNC_APPS,
    label: "Sync app address",
    kind: "setting",
    help: "The address a sync app connects to.",
    keywords: ["greader", "google reader", "url", "server address"],
  },
  {
    id: "account.sync-username",
    group: "account",
    section: SYNC_APPS,
    label: "Sync app username",
    kind: "setting",
    keywords: ["greader", "google reader", "account name"],
  },
  {
    id: "account.app-password",
    group: "account",
    section: SYNC_APPS,
    label: "Generate new app password",
    kind: "action",
    help: "A new app password signs your sync apps out until you enter it.",
    keywords: ["api password", "greader", "google reader"],
  },
  {
    id: "account.export-backup",
    group: "account",
    section: BACKUP,
    label: "Export backup",
    kind: "action",
    help: "Your feeds, articles, read and starred state, and settings, in one file.",
    keywords: ["download", "save", "copy of library"],
  },
  {
    id: "account.restore-backup",
    group: "account",
    section: BACKUP,
    label: "Restore from a backup",
    kind: "action",
    help: "Replaces everything here with a backup file.",
    keywords: ["import", "recover", "upload"],
  },
  {
    id: "account.run-setup",
    group: "account",
    section: BACKUP,
    label: "Run setup again",
    kind: "action",
    help: "Your account and feeds stay as they are.",
    keywords: ["first run", "welcome", "starter feeds"],
  },
  {
    id: "account.reset",
    group: "account",
    section: BACKUP,
    label: "Reset Kipple and start over",
    kind: "action",
    help: "Erases your feeds, folders, history, settings and account. A safety copy is kept.",
    keywords: ["danger zone", "erase", "wipe", "delete everything", "factory reset"],
  },
];
