// Types for the UI JSON API (docs/design.md section 7). Ids are strings in
// every JSON body; times are unix seconds.

import type { SectionLength } from "@/lib/readingLength";

export type View = "unread" | "all" | "starred" | "muted";

export interface Card {
  id: string;
  feed_id: string;
  title: string;
  url: string;
  author: string;
  excerpt: string;
  image: string | null;
  published_at: number;
  sort_at: number;
  read: boolean;
  starred: boolean;
  word_count: number;
  reading_minutes: number | null;
  snippet?: string;
  origin_title: string | null;
  /** Source name to show: the feed title, or the origin title for archived items. */
  source: string;
  /** The muting filter's id, or null. Set on every muted item (they are always read). */
  muted_by: string | null;
  /** The muting filter's name; null when the filter was deleted (the item stays muted, orphaned). */
  muted_by_name: string | null;
}

/** A feed's full text choice: decide article by article, always the web page, or always the feed's own text. */
export type FeedTextMode = "adapt" | "web" | "feed";

export interface Fulltext {
  /** This article's own choice: 1, 0, or null (follow the feed). */
  mode: 0 | 1 | null;
  /** Whether this article asks for its web page. */
  effective: 0 | 1;
  available: boolean;
  error: string | null;
  /** The text `content_html` is. This and the next two are absent from a server older than 1.8.1. */
  showing?: "feed" | "web";
  feed_mode?: FeedTextMode;
  /** What decided `effective`. */
  source?: "article" | "feed" | "setting" | "adapt";
}

export interface ItemDetail extends Card {
  content_html: string;
  fulltext: Fulltext;
  enclosures: unknown;
  feed: { id: string; title: string; site_url: string };
  trimmed: boolean;
}

/** What Latest by feed draws of an article: no excerpt, picture or link (GET /api/feeds/latest). */
export type Headline = Pick<Card, "id" | "feed_id" | "title" | "published_at" | "read" | "starred">;

/** One feed's newest headlines, newest first, read or not (GET /api/feeds/latest). */
export interface FeedLatest {
  feed_id: string;
  items: Headline[];
}

export interface ItemsPage {
  items: Card[];
  next_cursor: string | null;
  /** The store's highest committed id when the page was read; sent back as mark-read `max_id`. */
  as_of?: string;
  /** A text search with no exact match that shows partial (prefix or OR) matches instead (docs/design.md 2.4). */
  fallback?: boolean;
}

export interface Folder {
  id: string;
  /** The folder it sits in; null (or absent, from a bootstrap cached by an older server) at the top level. */
  parent_id?: string | null;
  name: string;
  position: number;
  is_default: boolean;
  /** Unread articles in the folder and all its subfolders: what its list shows. */
  unread: number;
}

export interface Feed {
  id: string;
  folder_id: string;
  title: string;
  site_url: string;
  /** The feed's short address, sent only when another feed has the same title (null otherwise): rows show it. */
  address_hint?: string | null;
  /** Average new items per complete day over the last 28 complete days; null while fewer than 7 days were counted. */
  pace?: number | null;
  icon: string | null;
  unread: number;
  status: string;
  /** True when the feed is set to always show the web page. */
  fulltext: boolean;
  /** The feed's full text choice; `fulltext` is true for "web" alone. Absent from a server older than 1.8.1. */
  fulltext_mode?: FeedTextMode;
  retention: number | null;
  interval_minutes: number | null;
  /** This feed's own auto-read threshold: null follows the global setting, 0 is off, 1 to 365 is its own (docs/design.md 7.1d). */
  auto_read_days?: number | null;
  is_archive: boolean;
  starred_count: number;
  /** Why the feed is failing (what Feed health shows): the server sends it only while the status is erroring, failing or dead. */
  last_error?: string | null;
  /** The kind of failure behind `last_error` (dns, connect, tls, http, parse, ...): the app words it for the reader. */
  last_error_class?: string | null;
}

export interface RunStatus {
  /** A string on the wire (design 7); String() at the boundary tolerates a number from an older server. */
  id: string;
  kind: string;
  /** A filter apply run names its rule and reports how many articles it changed. */
  filter_id?: string;
  changed?: number;
  done: number;
  total: number;
  new_items: number;
  errors: number;
}

interface Warning {
  code: string;
  message: string;
}

/** A device profile (docs/design.md 7.1c): overrides only, plus the built-in defaults and the effective values. */
export interface DeviceView {
  id: string;
  name: string;
  created_at?: number;
  last_seen_at?: number;
  profile: Record<string, unknown>;
  defaults?: Record<string, unknown>;
  merged: Record<string, unknown>;
}

/** An enabled, non-inverted highlight rule, for drawing in titles and articles (docs/design.md 7.1b). */
export interface Highlight {
  id: string;
  scope: "global" | "folder" | "feed";
  folder_id: string | null;
  feed_id: string | null;
  terms: string[];
  fields: string[];
  case_sensitive: boolean;
  whole_word: boolean;
  fold_diacritics: boolean;
}

/** GET /api/auth/me: the account, live (never from the offline cache), with the Access sign-in of this request. */
export interface Me {
  username: string;
  api_enabled: boolean;
  /** False when the account has no web password (sign-in only through Cloudflare Access). */
  password_set: boolean;
  /** Cloudflare Access token validation is configured on the server. */
  access_enabled: boolean;
  /** The email of this request's verified Cloudflare Access token, or null. */
  access_email: string | null;
  /** How this account signs in. Absent from a server older than the setup wizard. */
  auth_mode?: "password" | "access" | "open";
  /** True until the first-run steps (time zone, theme, import, recommended feeds) were finished or skipped. */
  setup_pending?: boolean;
}

export interface Bootstrap {
  /** The account without the Access email (kept out of the offline-cached bootstrap); the flags are absent from older servers. */
  user: Pick<Me, "username" | "api_enabled"> & Partial<Pick<Me, "password_set" | "access_enabled" | "auth_mode" | "setup_pending">>;
  settings: Record<string, unknown>;
  /** Absent only from a server older than device profiles: the per-device settings then stay local. */
  device?: DeviceView;
  highlights?: Highlight[];
  folders: Folder[];
  feeds: Feed[];
  counts: { unread: number; starred: number; muted?: number };
  /** The saved searches, without counts (docs/design.md 7.1d). Absent on an older server. */
  saved_searches?: SavedSearch[];
  runs: RunStatus[];
  /** The id of the last event the server had published when it read `runs` (an SSE `id:`); how new `runs` is. Absent on an older server. */
  event_id?: string;
  warnings: Warning[];
  server_time: number;
  version: string;
  /** The id of the web build embedded in the server (absent on an older server). Compared with this bundle's own. */
  web_build?: string;
}

export interface StatusResponse {
  runs: RunStatus[];
  /** As `Bootstrap.event_id`: the last event published before the server read `runs`. */
  event_id?: string;
  inflight: number;
  unread_total: number;
  /** How many articles are muted right now (absent on an older server). */
  muted?: number;
}

export interface OpenResponse {
  session_key: string;
  item: ItemDetail;
}

export interface FulltextResponse extends Pick<Fulltext, "mode" | "effective" | "error" | "showing" | "feed_mode" | "source"> {
  status: "ok" | "error" | "skipped";
  /**
   * The article's text as it now reads, with the fields up to `fulltext`: sent when that is the web page, and whenever
   * the request stored a choice.
   */
  content_html: string | null;
  word_count: number;
  reading_minutes: number | null;
  fulltext?: Fulltext;
  /** Set when the request changed the feed's choice: what the article and the feed had before. */
  replaced?: { mode: 0 | 1 | null; feed_mode: FeedTextMode };
}

export interface MarkReadResponse {
  changed: string[];
  restored: string[];
  /** On an undo (`undo: true`): ids it left read, because a filter muted them or retention trimmed them since. */
  kept?: string[];
}

/** What a list screen asks for. `q` is search text. */
export interface Scope {
  view: View;
  feed?: string;
  folder?: string;
  q?: string;
  /** Oldest first (device preference), or relevance (search only). Absent means newest first. */
  order?: "oldest" | "rank";
  /** Article length filter (lib/readingLength): only articles of this length. Absent means any length. */
  length?: SectionLength;
  /** Only articles that arrived after this item id: the New page's lists (lib/catchup.ts). Unread only; never a search. */
  after?: string;
  /**
   * Search-as-you-type: the unfinished last word also matches as a prefix. Only while the user is typing; a
   * submitted search, a saved-search run and every count leave it out.
   */
  typing?: boolean;
  /**
   * The list's own `fallback` flag, echoed into mark-read `scope.fallback` so the server marks what the list showed.
   * Not part of the scope key and never sent to GET /api/items.
   */
  fallback?: boolean;
}

/** A saved search (docs/design.md 7.1d). `scope` is exactly one of a feed, a folder or a view; omitted means the whole library. */
export interface SavedSearch {
  id: string;
  name: string;
  q: string;
  scope?: { feed_id?: string; folder_id?: string; view?: "all" | "unread" | "starred" };
  order?: "date" | "oldest" | "rank";
  /** Absent until the counts load (the client drops the base list's null); null when the server ran out of time counting it (a dash). */
  unread?: number | null;
  unread_capped?: boolean;
}

// ---- SSE ----

/** Run ids are strings (design 7); a number is tolerated defensively and normalised with String(). */
type RunId = string | number;

interface ItemsStateEvent {
  ids: string[];
  read?: boolean;
  starred?: boolean;
  /** true: a mute was applied (leave All); false: a filter was deleted with un-muting (visible again). */
  muted?: boolean;
  restored?: string[];
  source: string;
}

export interface CountsEvent {
  unread_total: number;
  muted?: number;
  feeds: Record<string, number>;
}

interface FetchDoneEvent {
  feed_id: string;
  run_ids?: RunId[];
  trigger?: string;
  outcome: string;
  new_items: number;
  new_item_ids?: string[];
  /** How many of `new_items` a mute rule muted: read already, in no list but Muted. */
  muted_items?: number;
  updated_items?: number;
  trimmed_items?: number;
  error_class?: string;
  error?: string;
}

export type ServerEvent =
  | { type: "run.start"; data: { run_id: RunId; kind: string; total: number; filter_id?: string } }
  | { type: "run.progress"; data: { run_id: RunId; done: number; total: number; new_items: number; errors: number; changed?: number } }
  | { type: "run.done"; data: { run_id: RunId; new_items: number; errors: number; skipped?: number; kind?: string; filter_id?: string; changed?: number; scanned?: number; error?: string } }
  | { type: "fetch.done"; data: FetchDoneEvent }
  | { type: "items.state"; data: ItemsStateEvent }
  | { type: "fulltext.ready"; data: { ids: string[]; source: string } }
  | { type: "counts"; data: CountsEvent }
  | { type: "feed.changed"; data: { feed_id?: string } }
  | { type: "filters.changed"; data: Record<string, never> }
  | { type: "saved_searches.changed"; data: Record<string, never> }
  | { type: "folder.changed"; data: { folder_id?: string } }
  | { type: "resync"; data: Record<string, never> };

/** Every SSE event type; the compile-time check below fails if this list and `ServerEvent` drift apart. */
export const SERVER_EVENT_TYPES = [
  "run.start",
  "run.progress",
  "run.done",
  "fetch.done",
  "items.state",
  "fulltext.ready",
  "counts",
  "feed.changed",
  "filters.changed",
  "saved_searches.changed",
  "folder.changed",
  "resync",
] as const satisfies readonly ServerEvent["type"][];
// Fails to compile when a ServerEvent type is missing from the list above.
type MissingEventTypes = Exclude<ServerEvent["type"], (typeof SERVER_EVENT_TYPES)[number]>;
const eventTypesComplete: [MissingEventTypes] extends [never] ? true : never = true;
void eventTypesComplete;

/** Response of a scoped or bounded mark-read. `changed` is empty and `undoable` false above the server cap. */
export interface BulkMarkResponse extends MarkReadResponse {
  count?: number;
  undoable?: boolean;
  /** Trimmed-ledger rows a scope mark also flipped; undo sends them back with `changed`. */
  ledger_ids?: string[];
}

// ---- Statistics (GET /api/stats/summary) ----

export type StatsRange = "week" | "month" | "year" | "all";
export type WeekStart = "sunday" | "monday";

export interface StatsSource {
  feed_id: string;
  feed_title: string;
  folder_id: string | null;
  folder_name: string | null;
  items_read: number;
  opens: number;
  active_seconds: number;
  avg_read_seconds: number | null;
  bounce_rate: number | null;
  open_original_rate: number | null;
  stars: number;
  subscribed: boolean;
  /** Items with recorded read time and their seconds; avg read = timed_seconds / timed_items. */
  timed_seconds: number;
  timed_items: number;
  /** Raw counts behind the rates, for exact folder rollups. */
  tracked_opens?: number;
  bounces?: number;
  items_opened?: number;
  items_original?: number;
  read_rate?: ReadRate;
}

/**
 * Of the items that arrived new in the summary's `read_rate_from`..`read_rate_to`, how many were read. `rate` is null
 * (shown as a dash, never 0%) when nothing new arrived or there is no window. The reads are of those items only.
 */
export interface ReadRate {
  items_read: number;
  new_items: number;
  rate: number | null;
}

export interface StatsSummary {
  enabled: boolean;
  tz: string;
  week_start: WeekStart;
  range?: { key: StatsRange; from: string; to: string; days: number };
  first_event_date?: string | null;
  /** The first date from which every day was recorded (after the first row and any stretch with statistics off or deleted); null with no history. */
  covered_from?: string | null;
  /** The same for active time, which also waits for the first timed event; null when nothing was ever timed. */
  timed_from?: string | null;
  /** The read rates' window of complete days (reads complete and arrivals counted); null when there is none. */
  read_rate_from?: string | null;
  read_rate_to?: string | null;
  /** All feeds, or the one feed of a `feed=` summary. */
  read_rate?: ReadRate;
  /** `legacy_opens`: opens from before reading time was recorded, counted as reads with nothing measured. */
  totals?: { items_read: number; opens: number; active_seconds: number; days_active: number; legacy_opens?: number };
  daily?: { date: string; items_read: number; active_seconds: number }[];
  streaks?: { current: number; longest: number; longest_end: string | null };
  heatmap?: { weekday: number; hour: number; active_seconds: number; opens: number }[];
  behavior?: {
    busiest_weekday: { weekday: number; active_seconds: number; opens: number } | null;
    busiest_hour: { hour: number; active_seconds: number; opens: number } | null;
    avg_read_seconds: number | null;
    longest_read: { item_id: string; title: string; feed_title: string; seconds: number; date: string } | null;
  };
  sources?: StatsSource[];
  /** True when the server capped the sources list (folder totals then cover only the listed feeds). */
  sources_truncated?: boolean;
  never_opened?: { feed_id: string; title: string; folder_name: string | null; subscribed_on: string }[];
}
