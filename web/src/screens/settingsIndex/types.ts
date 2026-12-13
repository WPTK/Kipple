import type { SettingsGroupId } from "../settingsGroups";

/**
 * One thing a person can find in Settings: a setting, an action (a button) or a link. Entries for client controls are
 * written by hand, one file per group; server settings are indexed from their metadata (server.ts). The id is the
 * `SettingAnchor` id of the control on its page.
 */
export interface SearchContext {
  /** How this account signs in; absent until the bootstrap has loaded or from an older server. */
  authMode?: "password" | "access" | "open";
}

export interface SettingEntry {
  /** Unique, "<group>.<name>", for example "appearance.density". Server settings are "server.<key>". */
  id: string;
  group: SettingsGroupId;
  /** The section heading the control sits under on its page, shown in a result. */
  section: string;
  label: string;
  kind: "setting" | "action" | "link";
  help?: string;
  /** Option labels, so a search for "Dot only" finds the unread badge. */
  options?: readonly string[];
  /** Words people use for it that its label does not say. */
  keywords?: readonly string[];
  /** False when the control is not drawn for this account (Sign out without a password). Absent means always. */
  available?: (ctx: SearchContext) => boolean;
}
