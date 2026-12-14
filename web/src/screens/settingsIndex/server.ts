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

/** The reachability settings, the only ones of the connection group the Address and access section draws (ConnectionSection). */
export const CONNECTION_KEYS = {
  publicUrl: "server.public_url",
  allowedHosts: "security.allowed_hosts",
  trustedProxies: "security.trusted_proxies",
  access: "security.cloudflare_access",
} as const;

const CONNECTION_LIST: readonly string[] = Object.values(CONNECTION_KEYS);

/**
 * The server settings a Settings page draws: the same filter as the page's rows (shown on Settings, not only a device's
 * default), plus the address and access group, which draws its own list-valued fields, by the keys it names.
 */
const isListed = (s: SettingMeta): boolean =>
  s.surface === "settings" && s.scope !== "device" && (s.group === "connection" ? CONNECTION_LIST.includes(s.key) : s.kind !== "json");

/**
 * Words people use for a server setting that its label and description do not say, by setting key. The metadata has no
 * keywords of its own, so the commonly searched sync settings are covered here.
 */
const KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  "refresh.interval_minutes": ["refresh", "refresh interval", "interval", "update", "poll", "fetch"],
  "fetch.honor_publisher_ttl": ["ttl", "poll", "too often"],
  "retention.default": ["retention", "old articles", "cleanup", "clean up", "delete old", "limit"],
  "retention.restore_days": ["retention", "undelete", "recover"],
  "imgproxy.cache_mb": ["cache", "disk space"],
};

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
      keywords: KEYWORDS[s.key],
    };
  });
}
