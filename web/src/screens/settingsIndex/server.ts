import type { SettingGroup, SettingMeta } from "@/api/admin";
import type { SettingsGroupId } from "../settingsGroups";
import type { SettingEntry } from "./types";

/**
 * Where each server setting group is drawn in Settings: the page and the section heading. Exhaustive over
 * `SettingGroup`, so a new group fails typecheck until it is placed here. A new setting in an existing group needs
 * nothing: it is indexed from its metadata (label, description, option labels).
 */
export const SERVER_GROUP_PAGE: Record<SettingGroup, { group: SettingsGroupId; section: string }> = {
  reading: { group: "appearance", section: "Articles" },
  sync: { group: "sync", section: "Checking feeds" },
  library: { group: "sync", section: "Storage" },
  images: { group: "sync", section: "Image cache" },
  stats: { group: "statistics", section: "Stats settings" },
  account: { group: "statistics", section: "Stats settings" },
  connection: { group: "advanced", section: "Address and access" },
  advanced: { group: "advanced", section: "Advanced" },
};

/**
 * The server settings a Settings page draws: the same filter as the page's rows (shown on Settings, not only a device's
 * default), plus the address and access group, which draws its own list-valued fields.
 */
const isListed = (s: SettingMeta): boolean => s.surface === "settings" && s.scope !== "device" && (s.kind !== "json" || s.group === "connection");

/** One entry per listed server setting, with the id its row's `SettingAnchor` has. */
export function serverEntries(settings: readonly SettingMeta[]): SettingEntry[] {
  return settings.filter(isListed).map((s) => {
    const page = SERVER_GROUP_PAGE[s.group];
    return {
      id: `server.${s.key}`,
      group: page.group,
      section: page.section,
      label: s.label,
      kind: "setting",
      help: s.description,
      options: s.options?.map((o) => o.label),
    };
  });
}
