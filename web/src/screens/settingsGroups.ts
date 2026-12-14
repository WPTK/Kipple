import { BarChart3, Filter, Info, Palette, Rss, SlidersHorizontal, UserRound, type LucideIcon } from "lucide-react";

/** The seven Settings groups, in rail order. `id` is the URL segment (/settings/<group>). */
export const SETTINGS_GROUPS = [
  { id: "appearance", label: "Appearance", icon: Palette },
  { id: "sync", label: "Sync & Feeds", icon: Rss },
  { id: "statistics", label: "Stats settings", icon: BarChart3 },
  { id: "filters", label: "Filters & Saved Searches", icon: Filter },
  { id: "account", label: "Account & Devices", icon: UserRound },
  { id: "advanced", label: "Advanced", icon: SlidersHorizontal },
  { id: "about", label: "About", icon: Info },
] as const satisfies readonly { id: string; label: string; icon: LucideIcon }[];

export type SettingsGroupId = (typeof SETTINGS_GROUPS)[number]["id"];
export type SettingsGroup = (typeof SETTINGS_GROUPS)[number];

export const groupById = (id?: string): SettingsGroup | undefined => SETTINGS_GROUPS.find((g) => g.id === id);
