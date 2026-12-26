package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"maps"
	"net/url"
	"slices"
	"strconv"
	"strings"
)

// Image proxy defaults. The mode is "all" (every image loads through Kipple, like
// other RSS readers); a stored imgproxy.mode row always wins, so a deployment
// that chose "http_only" keeps it. The cache cap is in MiB; 0 turns the cache off.
const (
	DefaultImgMode    = "all"
	DefaultImgCacheMB = 1024
)

// IntSetting reads an integer setting through the reader pool.
func (d *DB) IntSetting(ctx context.Context, key string, def int) int {
	return settingInt(ctx, d.reader, key, def)
}

// The server settings of the Advanced page (what the environment variables used to carry).
// server.log_level and server.log_reader_forms apply at once; the two fetch limits are read
// when Kipple starts.
const (
	SettingLogLevel       = "server.log_level"        // "debug", "info", "warn" or "error"
	SettingLogReaderForms = "server.log_reader_forms" // bool: form values in the Reader API debug log
	SettingFetchWorkers   = "server.fetch_workers"    // int, MinFetchWorkers to MaxFetchWorkers
	SettingFetchPerHost   = "server.fetch_per_host"   // int, MinFetchPerHost to MaxFetchPerHost

	DefaultLogLevel     = "info"
	DefaultFetchWorkers = 8
	DefaultFetchPerHost = 2
	MinFetchWorkers     = 1
	MaxFetchWorkers     = 32
	MinFetchPerHost     = 1
	MaxFetchPerHost     = 8
)

// SlogLevel is the log level a server.log_level value names (debug, info, warn or error); anything else is info.
func SlogLevel(name string) slog.Level {
	switch name {
	case "debug":
		return slog.LevelDebug
	case "warn":
		return slog.LevelWarn
	case "error":
		return slog.LevelError
	}
	return slog.LevelInfo
}

// LogLevel is the server.log_level setting as a log level.
func (d *DB) LogLevel(ctx context.Context) slog.Level {
	return SlogLevel(d.StringSetting(ctx, SettingLogLevel, DefaultLogLevel))
}

// FetchLimits are the server.fetch_workers and server.fetch_per_host settings, each kept within its range
// (a row that a hand edit pushed out of it is never trusted).
func (d *DB) FetchLimits(ctx context.Context) (workers, perHost int) {
	workers = min(max(d.IntSetting(ctx, SettingFetchWorkers, DefaultFetchWorkers), MinFetchWorkers), MaxFetchWorkers)
	perHost = min(max(d.IntSetting(ctx, SettingFetchPerHost, DefaultFetchPerHost), MinFetchPerHost), MaxFetchPerHost)
	return workers, perHost
}

// DefaultSettings are the user-visible settings with their defaults (design
// §2.2: a row exists only for an overridden key). System keys (sys.*) are never
// listed.
var DefaultSettings = map[string]any{
	"refresh.interval_minutes":  30,
	"retention.default":         250,
	"retention.restore_days":    90,
	"fetch.user_agent":          "",
	"fetch.user_agent_mode":     UAModeOnFailure,
	"fetch.honor_publisher_ttl": true,
	SettingTZ:                   "", // not chosen yet: the zone in force is DefaultTZ (ZoneName)
	SettingPublicURL:            "",
	SettingAllowedHosts:         []any{},
	SettingTrustedProxies:       []any{},
	SettingCloudflareAccess:     map[string]any{},
	SettingLogLevel:             DefaultLogLevel,
	SettingLogReaderForms:       false,
	SettingFetchWorkers:         DefaultFetchWorkers,
	SettingFetchPerHost:         DefaultFetchPerHost,
	"stats.enabled":             true,
	"stats.week_start":          "sunday",
	"stats.wrapped_enabled":     true,
	"imgproxy.mode":             DefaultImgMode,
	"imgproxy.cache_mb":         DefaultImgCacheMB,
	"greader.icon_urls":         true,
	"fetch.fulltext_all":        false,
	"library.favorites":         []any{},
	"library.auto_read_days":    0,
	"library.saved_searches":    []any{},
	"links.strip_tracking":      true,

	// Named by design §2.2, read by the Reader API (ot user changes, synchronous first fetch on subscribe).
	"greader.ot_includes_user_changes": false,
	"greader.subscribe_fetch_now":      false,

	// ui.* (design §2.2 names the keys; values and ranges from CLAUDE.md decisions).
	"ui.theme":               "system",
	"ui.theme_day":           "paper",
	"ui.theme_night":         "midnight",
	"ui.theme_schedule":      false,
	"ui.theme_night_start":   "21:00",
	"ui.theme_day_start":     "07:00",
	"ui.font_body":           "default",
	"ui.reading_density":     "standard",
	"ui.list_density":        "standard",
	"ui.mark_read_on_scroll": false,
	// The newest version whose "What's new" the reader has seen ("" before any). Account-wide.
	"ui.whats_new_seen": "",
	// The New page's mark (SettingCatchupSeen): the item id the account has seen up to. "0" before the page was ever left.
	SettingCatchupSeen: "0",
	// The account defaults of the client-only appearance keys (device profiles,
	// internal/api/devices.go): an object of "client.*" overrides that make-default fills.
	"ui.device_defaults": map[string]any{},
}

// ThemeAliases maps the theme ids of the first UI draft (and the retired Fern and
// Cocoa names) to the ids of the round-2 colour schemes. Stored rows are never
// rewritten: the alias is applied when a value is read.
var ThemeAliases = map[string]string{
	"white": "paper", "off-white": "linen", "sepia": "parchment", "soft-green": "directory",
	"brown": "cocoa-kraft", "dark": "graphite", "oled": "midnight",
	"fern": "directory", "cocoa": "cocoa-kraft",
}

// CanonicalTheme returns the current id for a theme id or alias; anything else is unchanged.
func CanonicalTheme(id string) string {
	if c, ok := ThemeAliases[id]; ok {
		return c
	}
	return id
}

// DensityAliases maps the first-draft reading densities to the spacing steps both density settings use.
var DensityAliases = map[string]string{"compact": "snug", "comfortable": "standard"}

// CanonicalDensity returns the step for a density name or alias; anything else is unchanged.
func CanonicalDensity(v string) string {
	if c, ok := DensityAliases[v]; ok {
		return c
	}
	return v
}

// Font is one reading font: its id (what the setting stores and the web prefs use) and its display name.
type Font struct{ ID, Name string }

// Fonts are the bundled and system reading faces of CLAUDE.md, in menu order. "default" is the platform default.
var Fonts = []Font{
	{"default", "Default"}, {"easy", "Atkinson Hyperlegible Next"}, {"literata", "Literata"}, {"vollkorn", "Vollkorn"},
	{"gentium", "Gentium Book Plus"}, {"source-serif", "Source Serif 4"}, {"arvo", "Arvo"},
	{"neuton", "Neuton"}, {"spectral", "Spectral"}, {"castoro", "Castoro"}, {"gelasio", "Gelasio"}, {"inter", "Inter"},
	{"manrope", "Manrope"}, {"source-sans", "Source Sans 3"}, {"host-grotesk", "Host Grotesk"}, {"inter-tight", "Inter Tight"},
	{"open-sans", "Open Sans"}, {"unbounded", "Unbounded"}, {"news-cycle", "News Cycle"}, {"jetbrains-mono", "JetBrains Mono"},
	{"source-code", "Source Code Pro"}, {"new-york", "New York"}, {"charter", "Charter"}, {"sf-pro", "SF Pro"},
	{"sf-mono", "SF Mono"}, {"georgia", "Georgia"}, {"menlo", "Menlo"},
}

// IsFontID reports whether id is one of Fonts.
func IsFontID(id string) bool {
	for _, f := range Fonts {
		if f.ID == id {
			return true
		}
	}
	return false
}

// CanonicalFont returns the font id for an id or a display name ("" means the default); anything else is unchanged.
// Display names were the setting's values before ids; rows stored with one are read as the id.
func CanonicalFont(v string) string {
	if v == "" {
		return "default"
	}
	for _, f := range Fonts {
		if v == f.Name {
			return f.ID
		}
	}
	return v
}

// canonicalSetting rewrites an old spelling of a stored value to the current one. Stored rows are never
// rewritten: the change is applied when a value is read.
func canonicalSetting(k string, v any) any {
	s, ok := v.(string)
	if !ok {
		return v
	}
	switch k {
	case "ui.theme", "ui.theme_day", "ui.theme_night":
		return CanonicalTheme(s)
	case "ui.reading_density", "ui.list_density":
		return CanonicalDensity(s)
	case "ui.font_body":
		return CanonicalFont(s)
	}
	return v
}

// MergedSettings returns DefaultSettings overlaid with the stored rows for
// those keys (a malformed stored value keeps the default).
func (d *DB) MergedSettings(ctx context.Context) (map[string]any, error) {
	out := make(map[string]any, len(DefaultSettings))
	maps.Copy(out, DefaultSettings)
	rows, err := d.reader.QueryContext(ctx, "SELECT key, value FROM settings WHERE key NOT LIKE 'sys.%'")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		if _, known := DefaultSettings[k]; !known {
			continue
		}
		var val any
		if json.Unmarshal([]byte(v), &val) == nil {
			if k == SettingFavorites {
				val = readFavorites(val) // legacy spellings ("007") and repeats never reach the UI
			}
			out[k] = canonicalSetting(k, val)
		}
	}
	return out, rows.Err()
}

// UIFolder is a folder with the unread count of its whole subtree (what its list shows).
type UIFolder struct {
	ID        int64  `json:"id,string"`
	ParentID  *int64 `json:"parent_id,string"` // null at the top level
	Name      string `json:"name"`
	Position  int64  `json:"position"`
	IsDefault bool   `json:"is_default"`
	Unread    int64  `json:"unread"`
}

// UIFolders lists folders in display order (the tree in pre-order, siblings by position) with the
// unread count of each folder's subtree.
func (d *DB) UIFolders(ctx context.Context) ([]UIFolder, error) {
	rows, err := d.reader.QueryContext(ctx, `SELECT fo.id, fo.parent_id, fo.name, fo.position, fo.is_default, COALESCE(u.n, 0)
		FROM folder_paths fp JOIN folders fo ON fo.id = fp.id
		LEFT JOIN (SELECT f.folder_id, count(*) AS n FROM items i JOIN feeds f ON f.id = i.feed_id
			WHERE i.read = 0 AND `+listedFeedSQL+` GROUP BY f.folder_id) u ON u.folder_id = fo.id
		ORDER BY fp.sort_key`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []UIFolder{}
	at := map[int64]int{}
	for rows.Next() {
		var f UIFolder
		var parent sql.NullInt64
		if err := rows.Scan(&f.ID, &parent, &f.Name, &f.Position, &f.IsDefault, &f.Unread); err != nil {
			return nil, err
		}
		if parent.Valid {
			f.ParentID = &parent.Int64
		}
		at[f.ID] = len(out)
		out = append(out, f)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// Pre-order lists every folder after its ancestors, so walking it backwards adds each subtree's
	// total to its parent before the parent's own total is passed up.
	for _, o := range slices.Backward(out) {
		if p := o.ParentID; p != nil {
			out[at[*p]].Unread += o.Unread
		}
	}
	return out, nil
}

// UIFeed is a feed as GET /api/bootstrap lists it. Status is the disabled
// reason, "failing" while consecutive_failures > 0, else "ok".
type UIFeed struct {
	ID       int64   `json:"id,string"`
	FolderID int64   `json:"folder_id,string"`
	Title    string  `json:"title"`
	SiteURL  string  `json:"site_url"`
	Icon     *string `json:"icon"`
	Unread   int64   `json:"unread"`
	Status   string  `json:"status"`
	Fulltext bool    `json:"fulltext"` // FulltextMode is TextWeb (what earlier pages read)
	// FulltextMode is the feed's full text choice: TextAdapt, TextWeb or TextFeed.
	FulltextMode    string `json:"fulltext_mode"`
	Retention       *int64 `json:"retention"`
	IntervalMinutes *int64 `json:"interval_minutes"`
	// AutoReadDays is the feed's own auto-read override (design 7.1d): null inherits library.auto_read_days, 0 is off for this feed.
	AutoReadDays *int64 `json:"auto_read_days"`
	IsArchive    bool   `json:"is_archive"`
	// StarredCount is what the delete confirm dialog shows: starred items move to
	// the archive feed unless the user chooses to delete them too.
	StarredCount int64 `json:"starred_count"`
	// LastError is why the feed is failing (the same text Feed health shows), set
	// only while the status is erroring, failing or dead; null otherwise.
	LastError *string `json:"last_error"`
	// LastErrorClass is the kind of failure behind LastError (the fetch error classes: dns, connect, tls, http, ...),
	// which the web app turns into words; set and cleared together with LastError.
	LastErrorClass *string `json:"last_error_class"`
	// AddressHint is the feed's address, short (no scheme, no query unless it is what tells them apart), when
	// another listed feed has the same title (trimmed, any case): a row shows it so the two can be told apart.
	// Null otherwise, so the bootstrap does not carry every feed's address.
	AddressHint *string `json:"address_hint"`
	// Pace is the feed's average new items per complete local day over the last 28 complete days
	// (FeedPaces); null when under 7 days were counted. Set by UIFeeds only, so a feed detail has null.
	Pace *float64 `json:"pace"`
}

// UIFeeds lists feeds in display order: the listed feeds (listedFeedSQL), so
// never the archive feed.
func (d *DB) UIFeeds(ctx context.Context, env StatusEnv) ([]UIFeed, error) {
	feeds, urls, err := d.uiFeedsURLs(ctx, env, listedFeedSQL)
	if err != nil {
		return nil, err
	}
	addressHints(feeds, urls)
	now := env.Now
	if now.IsZero() {
		now = d.clock.Now()
	}
	paces, err := d.FeedPaces(ctx, now)
	if err != nil {
		return nil, err
	}
	for i := range feeds {
		if p, ok := paces[feeds[i].ID]; ok {
			feeds[i].Pace = &p
		}
	}
	return feeds, nil
}

// addressHints sets AddressHint on the feeds whose title another feed also has (trimmed, any case): the host and
// path of its address, with the query only where the host and path do not tell the feeds of that title apart.
func addressHints(feeds []UIFeed, urls []string) {
	byTitle := map[string][]int{}
	for i, f := range feeds {
		k := strings.ToLower(strings.TrimSpace(f.Title))
		byTitle[k] = append(byTitle[k], i)
	}
	for _, group := range byTitle {
		if len(group) < 2 {
			continue
		}
		short := make([]string, len(group))
		seen := map[string]int{}
		for j, i := range group {
			short[j] = shortAddress(urls[i])
			seen[short[j]]++
		}
		// Host and path; a short tag of the whole address when two of them still match. The query is never shown: it
		// can hold a token. (http and https addresses of one host and path are one feed, so the scheme never differs.)
		for j, i := range group {
			h := short[j]
			if seen[h] > 1 {
				h += " #" + addressTag(urls[i])
			}
			feeds[i].AddressHint = &h
		}
	}
}

// shortAddress is a feed address without its scheme, query, fragment or trailing slash. Feed addresses never hold
// credentials (ValidateFeedURL refuses them), but a query may hold a token, so it is left out.
func shortAddress(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return raw
	}
	return u.Host + strings.TrimSuffix(u.EscapedPath(), "/")
}

// addressTag is six hex digits of the address's hash: it tells two feeds apart without printing what differs.
func addressTag(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:3])
}

// uiFeeds runs the feed list query with a WHERE condition.
func (d *DB) uiFeeds(ctx context.Context, env StatusEnv, where string, args ...any) ([]UIFeed, error) {
	feeds, _, err := d.uiFeedsURLs(ctx, env, where, args...)
	return feeds, err
}

// starredCountSQL counts each feed's starred items. It is pinned to idx_items_starred_feed, which holds exactly the
// starred rows in feed_id order; left to itself the planner walks idx_items_feed_sort over every item (about 670 ms at
// 200k items). The feed list query embeds it and its plan test explains it.
const starredCountSQL = "SELECT feed_id, count(*) AS n FROM items INDEXED BY idx_items_starred_feed WHERE starred = 1 GROUP BY feed_id"

// siteURLSQL is the feed's site address as the web app is given it: none when the channel's link is the feed file
// itself, so no link to the site opens the raw feed.
func siteURLSQL(a string) string {
	site := a + ".site_url"
	return "CASE WHEN " + longAddressSQL(site) + " OR " + site + " = " + a + ".url THEN '' ELSE " + site + " END"
}

// uiFeedsURLs is uiFeeds with each feed's address, in the same order.
func (d *DB) uiFeedsURLs(ctx context.Context, env StatusEnv, where string, args ...any) ([]UIFeed, []string, error) {
	rows, err := d.reader.QueryContext(ctx, `
		SELECT f.id, f.folder_id, `+feedTitleSQL("f")+`, `+siteURLSQL("f")+`, f.url, fi.hash,
		       COALESCE(u.n, 0), f.enabled, f.disabled_reason, f.consecutive_failures, `+FeedTextModeSQL("f")+`, f.retention, f.interval_minutes, f.auto_read_days,
		       f.host, f.redirect_kind, f.redirect_to, COALESCE(f.last_new_items_at, f.created_at),
		       COALESCE(s.n, 0), `+wordsSQL("f.last_error")+`, f.last_error_class
		FROM feeds f JOIN folders fo ON fo.id = f.folder_id
		LEFT JOIN feed_icons fi ON fi.feed_id = f.id
		LEFT JOIN (SELECT feed_id, count(*) AS n FROM items WHERE read = 0 GROUP BY feed_id) u ON u.feed_id = f.id
		LEFT JOIN (`+starredCountSQL+`) s ON s.feed_id = f.id
		WHERE `+where+`
		ORDER BY fo.position, fo.name, f.position, lower(`+feedTitleSQL("f")+`), f.id`, args...)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	out := []UIFeed{}
	urls := []string{}
	for rows.Next() {
		var f UIFeed
		var feedURL string
		var hash, reason, host, rKind, rTo, lastErr, lastClass sql.NullString
		var lastNew int64
		var enabled, failures int64
		var retention, interval, autoRead sql.NullInt64
		if err := rows.Scan(&f.ID, &f.FolderID, &f.Title, &f.SiteURL, &feedURL, &hash, &f.Unread, &enabled, &reason, &failures, &f.FulltextMode, &retention, &interval, &autoRead, &host, &rKind, &rTo, &lastNew, &f.StarredCount, &lastErr, &lastClass); err != nil {
			return nil, nil, err
		}
		if hash.Valid {
			icon := "/api/feeds/" + strconv.FormatInt(f.ID, 10) + "/icon?h=" + hash.String
			f.Icon = &icon
		}
		f.IsArchive = reason.Valid && reason.String == "archive"
		f.Status = FeedStatus(StatusRow{DisabledReason: strp(reason), Enabled: enabled == 1, ConsecutiveFailures: failures,
			RedirectKind: strp(rKind), RedirectTo: strp(rTo), LastNewItemsAt: lastNew}, env.HostUntil[host.String], env.Now)
		if f.Status == StatusErroring || f.Status == StatusFailing || f.Status == StatusDead {
			f.LastError, f.LastErrorClass = strp(lastErr), strp(lastClass)
		}
		f.Fulltext = f.FulltextMode == TextWeb
		f.Retention, f.IntervalMinutes = intp(retention), intp(interval)
		f.AutoReadDays = intp(autoRead)
		out = append(out, f)
		urls = append(urls, feedURL)
	}
	return out, urls, rows.Err()
}

// Counts returns the unread and starred item totals. Unread leaves out a feed
// marked for deletion (notDeletingSQL), as the feed and folder counts do;
// starred does not, because a deleted feed's starred items are kept (they move
// to the archive feed when the deletion finishes).
func (d *DB) Counts(ctx context.Context) (unread, starred int64, err error) {
	err = d.reader.QueryRowContext(ctx, `SELECT (SELECT count(*) FROM items WHERE read = 0 AND `+notDeletingItemSQL+`),
		(SELECT count(*) FROM items WHERE starred = 1)`).Scan(&unread, &starred)
	return
}

// SnapshotStatus is the nightly snapshot's last outcome (sys.last_snapshot_*).
type SnapshotStatus struct {
	LastAt    int64  // 0 = never
	LastError string // "" = none
}

// SnapshotStatus reads the snapshot bookkeeping keys.
func (d *DB) SnapshotStatus(ctx context.Context) SnapshotStatus {
	return SnapshotStatus{
		LastAt:    int64(settingInt(ctx, d.reader, "sys.last_snapshot_at", 0)),
		LastError: settingString(ctx, d.reader, "sys.last_snapshot_error", ""),
	}
}

// FeedUnreadCounts returns the unread count of every feed that has unread
// items. A feed with none is absent: the reader of a `counts` event takes a
// missing feed as 0, which is how a feed that just emptied is zeroed. Only
// listed feeds (listedFeedSQL), as UIFeeds lists them.
func (d *DB) FeedUnreadCounts(ctx context.Context) (map[int64]int64, error) {
	rows, err := d.reader.QueryContext(ctx, `SELECT f.id, u.n FROM feeds f
		JOIN (SELECT feed_id, count(*) AS n FROM items WHERE read = 0 GROUP BY feed_id) u ON u.feed_id = f.id
		WHERE `+listedFeedSQL)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[int64]int64{}
	for rows.Next() {
		var id, n int64
		if err := rows.Scan(&id, &n); err != nil {
			return nil, err
		}
		out[id] = n
	}
	return out, rows.Err()
}
