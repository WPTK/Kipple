// Settings, feed management, health, account and backup calls (docs/design.md 7.1).
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api, ApiError } from "./client";
import { keys } from "./queries";
import type { Bootstrap, Feed, Folder, Me } from "./types";

// ---- Settings -----------------------------------------------------------------

type SettingKind = "bool" | "enum" | "int" | "text" | "json";
export type SettingGroup = "reading" | "sync" | "library" | "images" | "stats" | "account" | "connection" | "advanced";
type SettingSurface = "reader_menu" | "settings" | "hidden";

interface SettingOption {
  value: string | number;
  label: string;
  css?: Record<string, unknown>;
}

export interface SettingMeta {
  key: string;
  value: unknown;
  default: unknown;
  label: string;
  description: string;
  group: SettingGroup;
  kind: SettingKind;
  options?: SettingOption[];
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  surface: SettingSurface;
  /** global: one value for the account. device: the row is only the default for devices; each device has its own control. */
  scope?: "global" | "device" | "both";
}

export interface SettingsResponse {
  settings: SettingMeta[];
  values: Record<string, unknown>;
}

/** The 400 body of PATCH /api/settings. */
export interface SettingsIssues {
  keys: string[];
  issues: { key: string; message: string }[];
}

export const settingsKey = ["settings"] as const;

export function useSettings() {
  return useQuery({
    queryKey: settingsKey,
    queryFn: ({ signal }) => api<SettingsResponse>("/api/settings", { signal }),
    staleTime: 60_000,
  });
}

/** Issues from a failed PATCH /api/settings (`keys`, `issues`), or null when the error is something else. */
export function settingsIssues(e: unknown): SettingsIssues | null {
  if (!(e instanceof ApiError) || e.status !== 400 || !e.body) return null;
  const b = e.body as Partial<SettingsIssues>;
  return { keys: Array.isArray(b.keys) ? b.keys : [], issues: Array.isArray(b.issues) ? b.issues : [] };
}

/**
 * PATCH one or more settings (null resets to the default). Optimistic; rolls back on an error. A `current` entry is not a
 * setting: it is the web password a write to the trusted proxies or Cloudflare Access carries, and never enters the cache.
 */
export function usePatchSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: Record<string, unknown>) => api<SettingsResponse>("/api/settings", { method: "PATCH", body: patch }),
    onMutate: async (sent) => {
      const { current: _current, ...patch } = sent;
      void _current;
      await qc.cancelQueries({ queryKey: settingsKey });
      const prev = qc.getQueryData<SettingsResponse>(settingsKey);
      if (prev) {
        const resolved = (k: string, v: unknown) => (v === null ? prev.settings.find((s) => s.key === k)?.default : v);
        qc.setQueryData<SettingsResponse>(settingsKey, {
          settings: prev.settings.map((s) => (s.key in patch ? { ...s, value: resolved(s.key, patch[s.key]) } : s)),
          values: { ...prev.values, ...Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, resolved(k, v)])) },
        });
      }
      return { prev };
    },
    onError: (_e, _p, ctx) => {
      if (ctx?.prev) qc.setQueryData(settingsKey, ctx.prev);
    },
    onSuccess: async (res) => {
      // A bootstrap answer asked for before this save must not land after it and bring back the old values.
      await qc.cancelQueries({ queryKey: keys.bootstrap });
      qc.setQueryData(settingsKey, res);
      // Timezone, week start and the stats switch all change the summary; do not leave it stale for its 60 s.
      void qc.invalidateQueries({ queryKey: ["stats"] });
      qc.setQueryData<Bootstrap>(keys.bootstrap, (old) => (old ? { ...old, settings: res.values } : old));
    },
  });
}

// ---- Feeds ----------------------------------------------------------------------

/** What add and edit calls return: the bootstrap feed plus the editable fields. */
export interface FeedDetail extends Feed {
  url: string;
  url_original: string | null;
  custom_title: string | null;
  /** What the feed is called without a custom title: its own title, or its address. */
  own_title: string;
  position: number;
  enabled: boolean;
  disabled_reason: string | null;
  dedup_mode: "auto" | "link" | "link_title";
  rekey_pending: boolean;
  user_agent: string | null;
  has_http_auth: boolean;
  ignore_http_cache: boolean;
  disable_http2: boolean;
  allow_insecure_tls: boolean;
  allow_private_net: boolean;
  next_fetch_at: number;
}

export interface Candidate {
  url: string;
  title: string;
  type: string;
}

export interface FetchOutcome {
  outcome?: string;
  new_items?: number;
  /** Older articles the feed's limit left out or removed. */
  trimmed_items?: number;
  error_class?: string | null;
  error?: string | null;
  pending?: boolean;
  /** For the outcome `skipped`: when the site's wait is over (unix seconds). */
  host_throttled_until?: number | null;
}

export type AddFeedResult =
  | { status: "exists"; feed: FeedDetail }
  | { status: "choose"; candidates: Candidate[] }
  | { status: "ok"; feed: FeedDetail; fetch?: FetchOutcome };

export const addFeed = (body: { url: string; title?: string; folder_id?: string; allow_private_net?: boolean; discovered_from?: string }) =>
  api<AddFeedResult>("/api/feeds", { method: "POST", body });

export const patchFeed = (id: string, body: Record<string, unknown>) =>
  api<FeedDetail>(`/api/feeds/${id}`, { method: "PATCH", body });

/** The editor's full FeedDetail (custom_title, dedup_mode, user agent, the flags). */
export const loadFeedDetail = (f: Feed) => api<FeedDetail>(`/api/feeds/${f.id}`);

/**
 * A POST /api/reorder body: folders in order, each an id (it keeps its parent) or `{id, parent_id}` (it moves inside
 * `parent_id`, null: the top level), and/or the feeds of each listed folder in order.
 */
export interface ReorderBody {
  folders?: (string | { id: string; parent_id: string | null })[];
  feeds?: { folder_id: string; ids: string[] }[];
}

/** Move folders and reorder in one transaction: a refusal anywhere changes nothing. */
export const reorder = (body: ReorderBody) =>
  api<{ changed_feeds: string[]; changed_folders: string[] }>("/api/reorder", { method: "POST", body });

export const deleteFeed = (id: string, deleteStarred: boolean) =>
  api(`/api/feeds/${id}`, { method: "DELETE", params: deleteStarred ? { delete_starred: 1 } : undefined });

/**
 * Delete many feeds in one call. The server marks the whole set at once and finishes it even if this page is closed,
 * so the library is never left half deleted. Resolves with how many were deleted (ids already gone count for nothing).
 */
export const deleteFeeds = (ids: string[], deleteStarred: boolean) =>
  api<{ deleted: number }>("/api/feeds/delete", { method: "POST", body: { ids, delete_starred: deleteStarred } });

export const refreshFeed = (id: string, full = false) =>
  api<FetchOutcome>(`/api/feeds/${id}/refresh`, { method: "POST", params: full ? { full: 1 } : undefined });

/** A new folder inside `parent` (null: the top level). */
export const createFolder = (name: string, parent: string | null = null) =>
  api<Folder>("/api/folders", { method: "POST", body: { name, parent_id: parent } });
/** Rename, reposition or move a folder (`parent_id` null: to the top level). */
export const patchFolder = (id: string, body: { name?: string; position?: number; parent_id?: string | null }) =>
  api<Folder>(`/api/folders/${id}`, { method: "PATCH", body });
export const deleteFolder = (id: string) => api(`/api/folders/${id}`, { method: "DELETE" });

/** A folder with no feed anywhere under it: its names from the top level down, and how many of its own filters go with it. */
export interface EmptyFolder {
  id: string;
  path: string[];
  filters: number;
}
export const emptyFoldersKey = ["folders", "empty"] as const;
export const getEmptyFolders = () => api<{ folders: EmptyFolder[] }>("/api/folders/empty").then((r) => r.folders);
/**
 * Each folder goes with the number of filters the list showed for it. The server checks again inside the write: a
 * `skipped` folder changed since the list was made (a feed, a subfolder or a filter arrived, or it was already gone) and
 * was kept.
 */
export const deleteEmptyFolders = (folders: { id: string; filters: number }[]) =>
  api<{ deleted: string[]; skipped: string[] }>("/api/folders/delete-empty", { method: "POST", body: { folders } });

/** Fetch the feeds and folders anew; settles once the bootstrap is back, for a caller that acts on the redrawn list. */
export const refetchFeeds = async (qc: QueryClient) => {
  // Saved searches that lost a deleted feed or folder as their scope are refetched on the server's
  // feed.changed / folder.changed events (api/events.ts), not here.
  void qc.invalidateQueries({ queryKey: ["health"] });
  void qc.invalidateQueries({ queryKey: emptyFoldersKey });
  await qc.invalidateQueries({ queryKey: keys.bootstrap });
};
export const invalidateFeeds = (qc: QueryClient) => void refetchFeeds(qc);

/** A new feed that needs the private-network exception; `enabled` is false when the file turned it off. */
export interface PrivateFeed {
  url: string;
  feed_id: number;
  reason: "private_address" | "lan_name";
  enabled: boolean;
}

export interface OpmlResult {
  folders_created: number;
  feeds_added: number;
  /** Feed outlines whose address an earlier outline of the file already had. */
  feeds_repeated?: number;
  /** Feeds listed again only in the folder they are in; one listed in another folder is in `memberships_dropped` instead. */
  feeds_listed_twice?: number;
  feeds_existing: { url: string; feed_id: string }[];
  folders_merged_case: { kept: string; merged: string }[];
  /** Merged spellings beyond the ones `folders_merged_case` lists. */
  folders_merged_case_more?: number;
  memberships_dropped: { url: string; kept: string; dropped: string[]; more?: number }[];
  /** Feeds repeated across folders beyond the ones `memberships_dropped` lists. */
  memberships_dropped_more?: number;
  /** Feeds that already existed and were moved into the file's folders (with `moveExisting`). */
  feeds_moved?: { url: string; feed_id: string }[];
  /** Folders (by path) that moving existing feeds left with no feeds; they are kept. */
  folders_emptied?: string[];
  /** Folders of the file filed into an existing folder with the same full path but other levels, as chains of names. */
  folders_merged_path?: { kept: string[]; merged: string[] }[];
  /** Folders of the file that could not be made (for example nested too deep), by path, and why. */
  folders_refused?: { path: string; reason: string }[];
  /** Refused folders beyond the ones `folders_refused` lists. */
  folders_refused_more?: number;
  /** Outlines that could not be imported (a bad URL). */
  skipped?: { url: string; reason: string }[];
  /** "<feed url>: <what was wrong>" for kipple:* attributes with bad values. */
  invalid_attrs?: string[];
  /** "<feed url>: kipple:allow_insecure_tls | kipple:allow_private_net": valid but never applied by an import. The second is only a feed on a public name; a private address or LAN name is in `feeds_private`. */
  ignored_attrs?: string[];
  /** New feeds on a private address or a LAN-only name: imported with the private-network exception off. */
  feeds_private?: PrivateFeed[];
  run_id?: string;
  /** The last event the server had published when it started the import run (see `Bootstrap.event_id`). */
  event_id?: string;
}

/**
 * Multipart OPML upload: api() passes FormData through unchanged. `moveExisting` also moves feeds that already exist
 * into the folders the file puts them in.
 */
export function importOpml(file: File, opts: { markReadOlderThanDays?: number; moveExisting?: boolean } = {}): Promise<OpmlResult> {
  const fd = new FormData();
  fd.append("file", file);
  return api<OpmlResult>("/api/opml", {
    method: "POST",
    body: fd,
    params: { mark_read_older_than_days: opts.markReadOlderThanDays || undefined, move_existing: opts.moveExisting ? "true" : undefined },
  });
}

// ---- Health ---------------------------------------------------------------------

export interface HealthFeed {
  id: string;
  title: string;
  url: string;
  url_original: string | null;
  status: string;
  redirect_pending: boolean;
  notices: string[];
  enabled: boolean;
  disabled_reason: string | null;
  last_success_at: number | null;
  last_fetch_at: number | null;
  last_error_at: number | null;
  last_error_class: string | null;
  last_error: string | null;
  last_status: number | null;
  consecutive_failures: number;
  current_delay_s: number | null;
  next_fetch_at: number | null;
  redirect_to: string | null;
  redirect_kind: string | null;
  redirect_count: number;
  /** Title of another feed that already has the address this one redirects to. */
  redirect_owner: string | null;
  last_new_items_at: number | null;
  trimmed_unread_count: number;
  trimmed_unread_since: number | null;
  host_throttled_until: number | null;
}

export interface HealthResponse {
  feeds: HealthFeed[];
  /** When a sync app last called the Reader API (unix seconds), null if none has since the server started. */
  reader_last_seen_at: number | null;
  snapshot: { last_at: number | null; last_error: string | null };
  clock: { ahead_s: number };
  db: { db_bytes: number; wal_bytes: number; backup_bytes: number; imgcache_bytes: number };
  unread_total: number;
}

interface FetchLogRow {
  id: string;
  trigger: string;
  started_at: number;
  duration_ms: number;
  outcome: string;
  http_status: number | null;
  error_class: string | null;
  error: string | null;
  new_items: number;
  updated_items: number;
  trimmed_items: number;
  first_item_id: string | null;
  last_item_id: string | null;
  bytes: number | null;
  final_url: string | null;
  note: string | null;
  keep: boolean;
}

export const useHealth = () =>
  useQuery({ queryKey: ["health", "feeds"], queryFn: ({ signal }) => api<HealthResponse>("/api/health/feeds", { signal }), staleTime: 15_000 });

/** How many articles deleting these feeds would remove (undefined while it is being counted, or if it could not be): what the delete confirmations say. */
export const useDeleteArticleCount = (ids: readonly string[], enabled = true) =>
  useQuery({
    queryKey: ["delete-preview", ids.join(",")],
    queryFn: ({ signal }) => api<{ articles: number }>("/api/feeds/delete-preview", { method: "POST", body: { ids }, signal }).then((r) => r.articles),
    enabled: enabled && ids.length > 0,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  }).data;

type FetchLog = { log?: FetchLogRow[]; rows?: FetchLogRow[] } | FetchLogRow[];
const logRows = (d: FetchLog): FetchLogRow[] => (Array.isArray(d) ? d : (d.log ?? d.rows ?? []));
const feedLog = (id: string | null) => ({
  queryKey: ["health", "log", id],
  queryFn: ({ signal }: { signal: AbortSignal }) => api<FetchLog>(`/api/health/feeds/${id}/log`, { signal }),
  enabled: !!id,
});

export const useFeedLog = (id: string | null) => useQuery({ ...feedLog(id), select: logRows });

/**
 * What came of a new feed's first fetch, when the add answered before it ended: its log is asked every 2 s until it says,
 * or until the feed is gone. The log counts every article that came, the answer to an add those the feed kept: all that a
 * first fetch trims are its own. A page that only led to the feed is logged as a fetch too, and is not the feed's. The
 * log is not asked while the page is hidden, so later fetches can be in it as well: the first that worked counts, and a
 * failure only while none did.
 */
export function useLateFetch(id: string | null): { fetch: FetchOutcome | undefined; gone: boolean } {
  const ended = (d: FetchLog) =>
    logRows(d).findLast((r) => r.outcome === "ok" && !r.note?.startsWith("discovered: ")) ?? logRows(d).find((r) => r.outcome === "error");
  const isGone = (e: unknown) => e instanceof ApiError && e.status === 404;
  const log = useQuery({ ...feedLog(id), select: ended, refetchInterval: (q) => (isGone(q.state.error) || (q.state.data && ended(q.state.data)) ? false : 2_000) });
  return { fetch: log.data && { ...log.data, new_items: log.data.new_items - log.data.trimmed_items }, gone: isGone(log.error) };
}

// ---- Account and backup ---------------------------------------------------------

export const changePassword = (current: string, next: string) =>
  api("/api/account/password", { method: "POST", body: { current, new: next } });
/** The account as the server sees this request (live: the service worker never answers it from its cache). */
export const fetchMe = () => api<Me>("/api/auth/me");
/** Removes the web password; the server allows it only through a verified Cloudflare Access sign-in. */
export const removePassword = (current: string) => api("/api/account/password", { method: "POST", body: { current, remove: true } });
/** `current` is the web password; an account in open mode has none and sends nothing. */
export const generateApiPassword = (current?: string) =>
  api<{ api_password: string }>("/api/account/api-password", { method: "POST", body: current === undefined ? { generate: true } : { current, generate: true } });
/** Confirms a reset: Kipple stops and the next start begins empty, in setup mode. `password` is "" for an account without one. */
export const resetKipple = (body: { password: string; phrase: string }) =>
  api<{ restarting: true; estimate_seconds: number }>("/api/reset", { method: "POST", body });
/** What a trim would remove now: with `keep`, that number as the default for feeds without their own; without, the saved limits. */
export const fetchRetentionPreview = (keep?: number) =>
  api<{ articles: number; feeds: number }>(`/api/retention/preview${keep === undefined ? "" : `?keep=${keep}`}`);
export const applyRetention = () => api<{ run_id: string; total: number }>("/api/retention/apply", { method: "POST" });

export interface BackupInfo {
  status?: "ready";
  token: string;
  url: string;
  filename: string;
  bytes: number;
  expires_at: number;
  expires_in: number;
  warning: string;
  contents: { kipple_version: string; schema_version: number; created_at: string; feeds: number; items: number; starred: number; db_bytes: number };
}

type BackupAnswer = BackupInfo | { status: "building"; job_id?: string } | { status: "failed"; error: string; message?: string };

const FAILED_STATUS: Record<string, number> = { no_space: 507, too_large: 413, busy: 409 };

/**
 * Build a backup. POST /api/backup answers 200 with the ready payload when the export finishes within about
 * five seconds, else 202 {job_id}: then GET /api/backup/jobs/{id} is polled until it is ready or failed. The job
 * outlives the request, so a slow proxy or a closed tab does not cancel it. Failures throw an ApiError with the
 * same status the synchronous path uses (507 no_space, 413 too_large, 409 busy).
 * `current` is the web password, which the server asks for first (the file holds the account's credentials); an
 * account without one sends nothing, as for the API password.
 */
export async function exportBackup(opts: { current?: string; intervalMs?: number; maxMs?: number; signal?: AbortSignal } = {}): Promise<BackupInfo> {
  const { current, intervalMs = 2000, maxMs = 12 * 60_000, signal } = opts;
  let ans = await api<BackupAnswer>("/api/backup", { method: "POST", signal, ...(current === undefined ? {} : { body: { current } }) });
  const started = Date.now();
  const jobId = ans.status === "building" && "job_id" in ans ? ans.job_id : undefined;
  while (jobId && ans.status === "building") {
    if (Date.now() - started > maxMs) throw new ApiError(504, "timeout");
    await new Promise((r) => setTimeout(r, intervalMs));
    ans = await api<BackupAnswer>(`/api/backup/jobs/${jobId}`, { signal });
  }
  if (ans.status === "failed") {
    const body: Record<string, unknown> = { error: ans.error, message: ans.message };
    throw new ApiError(FAILED_STATUS[ans.error] ?? 500, ans.error, body);
  }
  if (ans.status === "building") throw new ApiError(500, "internal");
  return ans;
}
