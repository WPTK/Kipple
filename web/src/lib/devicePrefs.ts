import { cleanSidebarItems, type DestinationId } from "./destinations";
import { breaksIntoSections } from "./readingLength";
import { createStore, useStore } from "./store";

// Per-device layout, ordering and first-run flags. Everything device-scoped that is
// not appearance lives here, behind ONE storage seam (`storage` below): localStorage is the
// instant-paint cache of the server's device profile, which lib/deviceSync.ts keeps in step.

export const LAYOUT_IDS = ["compact", "headlines", "inbox", "magazine", "cards", "gazette", "digest"] as const;
export type LayoutId = (typeof LAYOUT_IDS)[number];
// The ids are what devices have stored, so they never change; only the labels do. "magazine" is shown as
// Editorial; "headlines" is Headlines (title-only rows).
export const LAYOUT_LABELS: Record<LayoutId, string> = {
  magazine: "Editorial",
  cards: "Cards",
  compact: "Compact",
  inbox: "Inbox",
  headlines: "Headlines",
  gazette: "Gazette",
  digest: "Digest",
};

/**
 * A short description of each layout, shown under its name in the layout menu and in Settings. Each fits one line at the
 * narrowest phone width (the menu is 288 px wide there); it wraps rather than cuts when text is larger.
 */
export const LAYOUT_HINTS: Record<LayoutId, string> = {
  compact: "Dense rows, no pictures",
  headlines: "For catching up fast",
  inbox: "Read and unread at a glance",
  magazine: "Big picture, short summary",
  cards: "Grid of pictures",
  gazette: "Pages, newest first",
  digest: "Sections by folder, feed or reading time",
};

export type DigestSections = "folder" | "feed" | "length";
export type DigestOrder = "sidebar" | "quiet";
export const DIGEST_ROWS = [3, 5, 10] as const;
export type DigestRows = (typeof DIGEST_ROWS)[number];

/** The longest name the Gazette can be given (`client.paper_name`). */
export const PAPER_NAME_MAX = 60;

/**
 * A name the profile key accepts, else blank: at most PAPER_NAME_MAX characters on one line, so no control character
 * (C0 with tab, DEL, C1 with U+0085) and no line or paragraph separator (U+2028, U+2029). The server applies the same
 * rule (`oneLine` in internal/api/devices.go).
 */
export const cleanPaperName = (v: unknown): string =>
  // eslint-disable-next-line no-control-regex
  typeof v === "string" && [...v].length <= PAPER_NAME_MAX && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(v) ? v : "";

export const ARTICLE_WIDTHS = ["narrow", "medium", "wide", "full"] as const;
export type ArticleWidth = (typeof ARTICLE_WIDTHS)[number];
export const ARTICLE_WIDTH_LABELS: Record<ArticleWidth, string> = { narrow: "Narrow", medium: "Medium", wide: "Wide", full: "Full" };
/** Max width of the article column (rem); Full uses the whole pane. */
export const ARTICLE_WIDTH_REM: Record<ArticleWidth, number | null> = { narrow: 34, medium: 46, wide: 62, full: null };

export type LinkTarget = "new" | "same";
export type UnreadBadge = "count" | "dot" | "off";
export const UNREAD_BADGES: readonly UnreadBadge[] = ["count", "dot", "off"];

/** A pinned sidebar entry (matches the server's `library.favorites`). */
export interface Favorite {
  t: "folder" | "feed";
  id: string;
}

/** Bounds of the resizable list column (px), on a wide screen. */
export const LIST_WIDTH_MIN = 260;
export const LIST_WIDTH_MAX = 720;

export type OrderPref = "newest" | "oldest";
export const ORDER_LABELS: Record<OrderPref, string> = { newest: "Newest first", oldest: "Oldest first" };

/** How a list is cut by headers (not on the Gazette, which prints its own pages, nor on a search). */
export type GroupBy = "day" | "week" | "none";
export const GROUP_BYS: readonly GroupBy[] = ["day", "week", "none"];
export const GROUP_LABELS: Record<GroupBy, string> = { day: "Day", week: "Week", none: "None" };

/** The views a feed or folder list can open in. Unread unless the feed or a folder above it says otherwise. */
export type ListView = "unread" | "all";
export const LIST_VIEWS: readonly ListView[] = ["unread", "all"];
export const LIST_VIEW_LABELS: Record<ListView, string> = { unread: "Unread", all: "All" };
export const DEFAULT_LIST_VIEW: ListView = "unread";

/**
 * What one feed or folder list sets for itself on this device (server key `client.list_overrides`). A field left out is
 * inherited: from the nearest folder above that sets it, else the device default.
 */
export interface ListOverride {
  layout?: LayoutId;
  order?: OrderPref;
  view?: ListView;
  group?: GroupBy;
}
export type ListField = keyof ListOverride;

/** The Search screen's ordering. The ids are the URL/saved-search ones; the profile key `client.search_order`
 * (docs/design.md 7.1c) calls them relevance, newest and oldest. */
export const SEARCH_ORDERS = ["rank", "date", "oldest"] as const;
export type SearchOrder = (typeof SEARCH_ORDERS)[number];
const isSearchOrder = (v: unknown): v is SearchOrder => (SEARCH_ORDERS as readonly unknown[]).includes(v);
export const SEARCH_ORDER_TO_SERVER: Record<SearchOrder, string> = { rank: "relevance", date: "newest", oldest: "oldest" };
export const searchOrderFromServer = (v: unknown): SearchOrder | undefined =>
  v === "relevance" ? "rank" : v === "newest" ? "date" : v === "oldest" ? "oldest" : undefined;
/** Where this ordering lived before it joined the device profile (one-time migration source). */
const LEGACY_SEARCH_ORDER_KEY = "kipple.searchOrder.v1";

export interface DevicePrefs {
  /** Device default layout. Magazine unless changed. */
  layout: LayoutId;
  /** Per-feed and per-folder overrides of layout, order, grouping and view, resolved field by field: the feed, then the folders
   * up the tree, then the device default (resolveList). */
  overrides: { feed: Record<string, ListOverride>; folder: Record<string, ListOverride> };
  /** Device default order. */
  order: OrderPref;
  /** Device default grouping of a list under headers (server key `client.group`). */
  group: GroupBy;
  /** Result ordering of the Search screen (server key `client.search_order`). */
  searchOrder: SearchOrder;
  /** Pictures: Inbox thumbnails and the Digest's images (`client.list_images`). The picture layouts always show theirs. */
  listImages: boolean;
  /** The first-run swipe peek has played (or been dismissed) on this device. */
  peekSeen: boolean;
  /** The one-time "Press and hold a story for more actions." caption has been shown on this device (a page layout on a touch screen). */
  pageTipSeen: boolean;
  /** Width of the article column in the reader pane and the full-screen article. */
  articleWidth: ArticleWidth;
  /** Width in px of the list column beside the reader pane; null follows the layout's own width. */
  listWidth: number | null;
  /** Width in px of the sidebar. */
  sidebarWidth: number;
  /** The sidebar is open (not an icon rail) in a window narrower than `RAIL_BELOW_PX`. */
  sidebarExpanded: boolean;
  /** The sidebar is an icon rail from `RAIL_BELOW_PX` up. Its own key: `sidebarExpanded` has false stored on every device that toggled below that width. */
  sidebarCollapsed: boolean;
  /** The entries of the sidebar's top block, shown in this order; null is the built-in list (`client.sidebar_items`). */
  sidebarItems: DestinationId[] | null;
  /** Folders collapsed in the sidebar (folder ids). */
  collapsedFolders: string[];
  /** Where external links open. null: the device default (same tab on iOS and iPadOS, a new tab elsewhere). */
  linkTarget: LinkTarget | null;
  /** The unread badge on the tab bar and sidebar. */
  unreadBadge: UnreadBadge;
  /** Draw the words of Highlight filters in lists and articles (the reading menu's "Highlight keywords"). */
  highlightKeywords: boolean;
  /** The Gazette's name on this device; blank prints the default name (layouts/gazette.tsx). */
  paperName: string;
  /** What a Digest section is: a folder, a single feed, or a reading time (`client.digest_sections`). */
  digestSections: DigestSections;
  /** The order of the Digest sections: as the sidebar lists them, or the quietest feeds first (`client.digest_order`). */
  digestOrder: DigestOrder;
  /** How many articles a Digest section shows before "more" (`client.digest_rows`). */
  digestRows: DigestRows;
}

export const SIDEBAR_WIDTH_MIN = 200;
export const SIDEBAR_WIDTH_MAX = 420;

export const DEFAULT_DEVICE_PREFS: DevicePrefs = {
  layout: "magazine",
  overrides: { feed: {}, folder: {} },
  order: "newest",
  group: "day",
  searchOrder: "rank",
  listImages: true,
  peekSeen: false,
  pageTipSeen: false,
  articleWidth: "medium",
  listWidth: null,
  sidebarWidth: 240,
  sidebarExpanded: false,
  sidebarCollapsed: false,
  sidebarItems: null,
  collapsedFolders: [],
  linkTarget: null,
  unreadBadge: "count",
  highlightKeywords: true,
  paperName: "",
  digestSections: "folder",
  digestOrder: "sidebar",
  digestRows: 3,
};

/**
 * The cache of this device's prefs. Versioned by the shape of `overrides`: v1 held `{id: layout}`, v2 holds
 * `{id: {layout?, order?, view?}}`. A tab of the other build writes the other key, so neither reads the other's
 * values back as its own (a v1 writer's cache read as v2 would drop every override and send that up).
 */
export const DEVICE_PREFS_KEY = "kipple.device.v2";
/** The v1 cache: read once, when there is no v2 cache yet, and never written. */
export const LEGACY_DEVICE_PREFS_KEY = "kipple.device.v1";

const isLayoutId = (v: unknown): v is LayoutId => LAYOUT_IDS.includes(v as LayoutId);

/** The id the Coffee break had as a layout. It is now the Digest cut by reading time, so a stored one reads as that (see parseDevicePrefs). */
const COFFEE_BREAK = "coffee";
const layoutOf = (v: unknown): LayoutId | undefined => (isLayoutId(v) ? v : v === COFFEE_BREAK ? "digest" : undefined);

const clampNum = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, Math.round(n)));

/** A well-formed favorites list: known kinds, digit ids, no repeats, at most `max` (500). */
export function cleanFavorites(v: unknown, max = 500): Favorite[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  const out: Favorite[] = [];
  for (const x of v as unknown[]) {
    const o = x as Partial<Favorite> | null;
    if (!o || (o.t !== "folder" && o.t !== "feed") || typeof o.id !== "string" || !/^[0-9]{1,19}$/.test(o.id)) continue;
    const k = o.t + ":" + o.id;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ t: o.t, id: o.id });
    if (out.length >= max) break;
  }
  return out;
}

/** One well-formed override: only known fields with known values; null when nothing is left. */
function cleanOverride(v: unknown): ListOverride | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const out: ListOverride = {};
  const layout = layoutOf(o.layout);
  if (layout) out.layout = layout;
  if (o.order === "newest" || o.order === "oldest") out.order = o.order;
  if (LIST_VIEWS.includes(o.view as ListView)) out.view = o.view as ListView;
  if (GROUP_BYS.includes(o.group as GroupBy)) out.group = o.group as GroupBy;
  return Object.keys(out).length ? out : null;
}

function cleanMap(v: unknown): Record<string, ListOverride> {
  const out: Record<string, ListOverride> = {};
  if (v && typeof v === "object") {
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      const o = cleanOverride(val);
      if (o) out[k] = o;
    }
  }
  return out;
}

/**
 * Pictures hidden: by the setting, or (read once from a cache written before the two picture settings became one) by
 * "Thumbnails in Inbox: Off" or the Digest's images off. Either one hid pictures somewhere, so the new setting hides them.
 */
function hidPictures(v: { listImages?: unknown } | null): boolean {
  if (typeof v?.listImages === "boolean") return !v.listImages;
  const old = v as { inboxThumbs?: unknown; digestImages?: unknown } | null;
  return old?.inboxThumbs === "off" || old?.digestImages === false;
}

export function parseDevicePrefs(raw: string | null): DevicePrefs {
  const d = DEFAULT_DEVICE_PREFS;
  if (!raw) return { ...d, overrides: { feed: {}, folder: {} } };
  try {
    const v = JSON.parse(raw) as Partial<DevicePrefs> | null;
    const layout = layoutOf(v?.layout) ?? d.layout;
    // A device that had the Coffee break (as its layout, or for some lists only when its layout is not the Digest) keeps
    // that view: the Digest, cut by reading time.
    const overrides = { feed: cleanMap(v?.overrides?.feed), folder: cleanMap(v?.overrides?.folder) };
    const hadCoffee =
      (v?.layout as unknown) === COFFEE_BREAK ||
      (layout !== "digest" &&
        [v?.overrides?.feed, v?.overrides?.folder].some((m) => Object.values(m ?? {}).some((o) => (o as { layout?: unknown } | null)?.layout === COFFEE_BREAK)));
    return {
      layout,
      overrides,
      order: v?.order === "oldest" ? "oldest" : "newest",
      group: GROUP_BYS.includes(v?.group as GroupBy) ? (v?.group as GroupBy) : d.group,
      searchOrder: isSearchOrder(v?.searchOrder) ? v.searchOrder : d.searchOrder,
      listImages: hidPictures(v) ? false : d.listImages,
      peekSeen: v?.peekSeen === true,
      pageTipSeen: v?.pageTipSeen === true,
      articleWidth: ARTICLE_WIDTHS.includes(v?.articleWidth as ArticleWidth) ? (v?.articleWidth as ArticleWidth) : d.articleWidth,
      listWidth: typeof v?.listWidth === "number" && Number.isFinite(v.listWidth) ? clampNum(v.listWidth, LIST_WIDTH_MIN, LIST_WIDTH_MAX) : null,
      sidebarWidth:
        typeof v?.sidebarWidth === "number" && Number.isFinite(v.sidebarWidth) ? clampNum(v.sidebarWidth, SIDEBAR_WIDTH_MIN, SIDEBAR_WIDTH_MAX) : d.sidebarWidth,
      sidebarExpanded: v?.sidebarExpanded === true,
      sidebarCollapsed: v?.sidebarCollapsed === true,
      sidebarItems: cleanSidebarItems(v?.sidebarItems),
      collapsedFolders: Array.isArray(v?.collapsedFolders) ? v.collapsedFolders.filter((x): x is string => typeof x === "string") : [],
      linkTarget: v?.linkTarget === "new" || v?.linkTarget === "same" ? v.linkTarget : null,
      unreadBadge: UNREAD_BADGES.includes(v?.unreadBadge as UnreadBadge) ? (v?.unreadBadge as UnreadBadge) : d.unreadBadge,
      highlightKeywords: v?.highlightKeywords !== false,
      paperName: cleanPaperName(v?.paperName),
      digestSections: hadCoffee ? "length" : v?.digestSections === "feed" || v?.digestSections === "length" ? v.digestSections : d.digestSections,
      digestOrder: v?.digestOrder === "quiet" ? "quiet" : d.digestOrder,
      digestRows: DIGEST_ROWS.includes(v?.digestRows as DigestRows) ? (v?.digestRows as DigestRows) : d.digestRows,
    };
  } catch {
    return { ...d, overrides: { feed: {}, folder: {} } };
  }
}

/** A v1 cache, whose overrides were a layout id per feed or folder: each becomes `{layout}`. */
export function parseLegacyDevicePrefs(raw: string | null): DevicePrefs {
  try {
    const v = JSON.parse(raw ?? "null") as { overrides?: Record<string, unknown> } | null;
    if (v && typeof v === "object" && v.overrides && typeof v.overrides === "object") {
      const wrap = (m: unknown) =>
        m && typeof m === "object" ? Object.fromEntries(Object.entries(m as Record<string, unknown>).map(([k, l]) => [k, { layout: l }])) : {};
      v.overrides = { feed: wrap(v.overrides.feed), folder: wrap(v.overrides.folder) };
    }
    return parseDevicePrefs(JSON.stringify(v));
  } catch {
    return parseDevicePrefs(null);
  }
}

/** The only place that knows where device prefs live. */
const storage = {
  load(): DevicePrefs {
    try {
      let raw = localStorage.getItem(DEVICE_PREFS_KEY);
      let p: DevicePrefs;
      if (raw === null && (raw = localStorage.getItem(LEGACY_DEVICE_PREFS_KEY)) !== null) {
        // First load of this build: the first paint keeps the layouts the v1 cache held. The v1 key stays for a tab
        // of the older build still open.
        p = parseLegacyDevicePrefs(raw);
        localStorage.setItem(DEVICE_PREFS_KEY, JSON.stringify(p));
      } else p = parseDevicePrefs(raw);
      // One-time migration: the search ordering used to be its own localStorage key. Adopt it when the device
      // cache has no value yet, then drop the old key (deviceSync sends it up like any other held value).
      const old = localStorage.getItem(LEGACY_SEARCH_ORDER_KEY);
      if (old !== null) {
        let has = false;
        try {
          has = isSearchOrder((JSON.parse(raw ?? "null") as { searchOrder?: unknown } | null)?.searchOrder);
        } catch {
          /* no cache */
        }
        if (!has && isSearchOrder(old)) {
          p.searchOrder = old;
          localStorage.setItem(DEVICE_PREFS_KEY, JSON.stringify(p));
        }
        localStorage.removeItem(LEGACY_SEARCH_ORDER_KEY);
      }
      return p;
    } catch {
      return parseDevicePrefs(null);
    }
  },
  save(p: DevicePrefs): void {
    try {
      localStorage.setItem(DEVICE_PREFS_KEY, JSON.stringify(p));
    } catch {
      /* not persisted */
    }
  },
};

export const devicePrefsStore = createStore<DevicePrefs>(storage.load());

export function useDevicePrefs(): DevicePrefs {
  return useStore(devicePrefsStore);
}

export function updateDevicePrefs(patch: Partial<DevicePrefs>): void {
  devicePrefsStore.set((p) => {
    const next = { ...p, ...patch };
    storage.save(next);
    return next;
  });
}

/** Replace everything (the server profile was applied), keeping what is only ever local. */
export function replaceDevicePrefs(next: DevicePrefs): void {
  devicePrefsStore.set(next);
  storage.save(next);
}

/** Test helper: back to factory defaults. */
export function resetDevicePrefs(): void {
  devicePrefsStore.set(parseDevicePrefs(null));
}

const isId = (x: string): boolean => /^[0-9]{1,19}$/.test(x);
/** The highest numeric id in `ids`, or null for none. */
function maxId(ids: ReadonlySet<string>): bigint | null {
  let top: bigint | null = null;
  for (const x of ids) if (isId(x) && (top === null || BigInt(x) > top)) top = BigInt(x);
  return top;
}

/** The feeds and folders the library has (the bootstrap), for dropping overrides of deleted ones. */
export interface KnownLists {
  feeds: ReadonlySet<string>;
  folders: ReadonlySet<string>;
}

/**
 * Set (or with null clear) one field of a feed's or folder's override; an override with no field left is removed.
 * With `known`, overrides of feeds and folders that no longer exist (absent from `known` and below its highest id of
 * that kind) are dropped in the same write: the profile key has
 * a byte budget, and a deleted list's override would otherwise hold its share forever. Pruning happens here, where
 * the key grows, rather than on the server's feed and folder deletes: the server stores this key without reading it,
 * and every device prunes its own profile the next time it writes one.
 */
export function setListOverride<F extends ListField>(kind: "feed" | "folder", id: string, field: F, value: ListOverride[F] | null, known?: KnownLists): void {
  devicePrefsStore.set((p) => {
    const keep = (k: "feed" | "folder", m: Record<string, ListOverride>) => {
      if (!known) return { ...m };
      const ids = k === "feed" ? known.feeds : known.folders;
      const top = maxId(ids);
      // Only an id below the highest one this bootstrap knows can be a deleted list: ids only grow, so a higher one
      // may be a feed or folder another tab created after this tab's bootstrap was loaded.
      return Object.fromEntries(Object.entries(m).filter(([x]) => (k === kind && x === id) || ids.has(x) || top === null || !isId(x) || BigInt(x) > top));
    };
    const overrides = { feed: keep("feed", p.overrides.feed), folder: keep("folder", p.overrides.folder) };
    const map = overrides[kind];
    const entry: ListOverride = { ...map[id] };
    if (value) entry[field] = value;
    else delete entry[field];
    if (Object.keys(entry).length) map[id] = entry;
    else delete map[id];
    const next = { ...p, overrides };
    storage.save(next);
    return next;
  });
}

/**
 * Clear every feed's and folder's override on this device, so each list follows the device defaults again. The way out
 * when the overrides outgrow the profile key's byte budget: no screen lists them all, so removing them one by one is
 * not something a person can do.
 */
export function clearListOverrides(): void {
  devicePrefsStore.set((p) => {
    const next = { ...p, overrides: { feed: {}, folder: {} } };
    storage.save(next);
    return next;
  });
}

export interface LayoutContext {
  feedId?: string;
  /** The list's folder (a feed list: the feed's folder) and the folders above it, nearest first. */
  folderIds?: readonly string[];
}

type FieldValue<F extends ListField> = NonNullable<ListOverride[F]>;

export interface Resolved<F extends ListField> {
  value: FieldValue<F>;
  /** Where it comes from: the feed itself, the nearest folder that sets the field, or null for the device default. */
  from: { kind: "feed" | "folder"; id: string } | null;
}

const deviceDefault = <F extends ListField>(p: DevicePrefs, field: F): FieldValue<F> =>
  (field === "layout" ? p.layout : field === "order" ? p.order : field === "group" ? p.group : DEFAULT_LIST_VIEW) as FieldValue<F>;

/**
 * The one resolution of a list's layout, order, grouping and view: the feed's own override, then the nearest folder up the tree
 * that sets the field, then the device default (Unread for the view, which has no device default). Each field resolves
 * on its own, so a feed can keep its folder's layout and set its own order.
 */
export function resolveList<F extends ListField>(p: DevicePrefs, ctx: LayoutContext, field: F): Resolved<F> {
  const own = ctx.feedId ? p.overrides.feed[ctx.feedId]?.[field] : undefined;
  if (own && ctx.feedId) return { value: own as FieldValue<F>, from: { kind: "feed", id: ctx.feedId } };
  for (const id of ctx.folderIds ?? []) {
    const v = p.overrides.folder[id]?.[field];
    if (v) return { value: v as FieldValue<F>, from: { kind: "folder", id } };
  }
  return { value: deviceDefault(p, field), from: null };
}

/** What a feed or folder list gets without its own value for `field`: the same resolution, one level up. */
export function inheritedList<F extends ListField>(p: DevicePrefs, ctx: LayoutContext, field: F): Resolved<F> {
  const target = overrideTarget(ctx);
  if (!target) return resolveList(p, ctx, field);
  return resolveList(p, { folderIds: target.kind === "feed" ? ctx.folderIds : ctx.folderIds?.slice(1) }, field);
}

/** The layout for a list: the feed's override, a folder's, else the device default. */
export function resolveLayout(p: DevicePrefs, ctx: LayoutContext): LayoutId {
  return resolveList(p, ctx, "layout").value;
}

/**
 * The order a list is fetched and shown in. The Gazette is always newest first: it plans its pages from the newest
 * articles, and a page it has shown stays the same only while what is loaded is the start of a newest-first list
 * (layouts/gazettePlan.ts). So in that layout the list's and the device's order settings do not apply. The Digest plans
 * its sections the same way.
 */
export function resolveOrder(p: DevicePrefs, ctx: LayoutContext): OrderPref {
  return followsOrder(resolveLayout(p, ctx)) ? resolveList(p, ctx, "order").value : "newest";
}

/** Whether a layout shows its list in the order the reader set (every layout but the Gazette and the Digest). */
export const followsOrder = (layout: LayoutId): boolean => layout !== "gazette" && layout !== "digest";

/** Why Order is greyed in a layout that sets its own order, else null. One line, shown by the layout menu and the header's Oldest first button. */
export const orderLockReason = (layout: LayoutId): string | null => (followsOrder(layout) ? null : `The ${LAYOUT_LABELS[layout]} is always newest first.`);

/** Why Group by is greyed: the Gazette prints its own pages, the Digest groups by section, a search has its own headers. Else null. */
export function groupLockReason(layout: LayoutId, searching: boolean): string | null {
  if (searching) return "A search keeps its own headers.";
  return layout === "gazette" ? "The Gazette prints its own pages." : layout === "digest" ? "The Digest groups by section." : null;
}

/** The layouts the Pictures setting changes: the Inbox's thumbnails and the Digest's images. */
export const hasPictureSetting = (layout: LayoutId): boolean => layout === "inbox" || layout === "digest";

/** Why Pictures is greyed: the layout has no pictures to hide, or always shows its own, or a search lists rows without them. Else null. */
export function picturesLockReason(layout: LayoutId, searching: boolean): string | null {
  if (searching) return "A search lists articles without pictures.";
  if (hasPictureSetting(layout)) return null;
  if (layout === "compact" || layout === "headlines") return `${LAYOUT_LABELS[layout]} has no pictures.`;
  return `${layout === "gazette" ? "The Gazette" : LAYOUT_LABELS[layout]} always shows its pictures.`;
}

/** The parts of a list that decide whether the Digest can cut it by reading time. */
export interface ListShape {
  view: string;
  length?: unknown;
  q?: unknown;
}

/** Why the Digest cannot cut this list by reading time, or null when it can: it groups Unread, and a length filter has already cut the list. */
export const noReadingTimeSections = (scope: ListShape): string | null =>
  breaksIntoSections(scope)
    ? null
    : scope.view !== "unread"
      ? "Reading time groups Unread only."
      : scope.q
        ? "A search has no sections."
        : "Article length is already filtered.";

/** The sections the Digest draws a list in: the chosen ones, except that reading time needs a list it can cut (Folders otherwise). */
export const sectionsFor = (chosen: DigestSections, scope: ListShape): DigestSections => (chosen === "length" && noReadingTimeSections(scope) ? "folder" : chosen);

/** Which override a list can carry, if any (a feed list or a folder list). */
export function overrideTarget(ctx: LayoutContext): { kind: "feed" | "folder"; id: string } | null {
  if (ctx.feedId) return { kind: "feed", id: ctx.feedId };
  const folder = ctx.folderIds?.[0];
  if (folder) return { kind: "folder", id: folder };
  return null;
}
