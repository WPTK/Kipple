import type { SettingMeta } from "@/api/admin";
import { ABOUT_ENTRIES } from "./about";
import { ACCOUNT_ENTRIES } from "./account";
import { ADVANCED_ENTRIES } from "./advanced";
import { APPEARANCE_ENTRIES } from "./appearance";
import { FILTERS_ENTRIES } from "./filters";
import { serverEntries } from "./server";
import { STATISTICS_ENTRIES } from "./statistics";
import { SYNC_ENTRIES } from "./sync";
import type { SearchContext, SettingEntry } from "./types";

/** Every entry written by hand, for the controls that are not server settings. One file per group; a batch that adds a control adds its entry to that group's file. */
export const STATIC_ENTRIES: readonly SettingEntry[] = [
  ...APPEARANCE_ENTRIES,
  ...SYNC_ENTRIES,
  ...STATISTICS_ENTRIES,
  ...FILTERS_ENTRIES,
  ...ACCOUNT_ENTRIES,
  ...ADVANCED_ENTRIES,
  ...ABOUT_ENTRIES,
];

/** Everything searchable: the written entries and one per server setting from its metadata. With `ctx`, the entries this account does not have are left out. */
export function allEntries(settings: readonly SettingMeta[] = [], ctx?: SearchContext): SettingEntry[] {
  const all = [...STATIC_ENTRIES, ...serverEntries(settings)];
  return ctx ? all.filter((e) => e.available?.(ctx) !== false) : all;
}
