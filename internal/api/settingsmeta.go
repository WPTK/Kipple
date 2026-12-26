package api

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/WPTK/kipple/internal/access"
	"github.com/WPTK/kipple/internal/auth"
	"github.com/WPTK/kipple/internal/reach"
	"github.com/WPTK/kipple/internal/setup"
	"github.com/WPTK/kipple/internal/store"
)

// Setting groups and surfaces (the UI contract of GET /api/settings).
const (
	groupReading = "reading"
	groupSync    = "sync"
	groupLibrary = "library"
	groupImages  = "images"
	groupAccount = "account"
	// groupConnection is how people reach Kipple and who may (package reach). The
	// Settings screen draws it with its own section, not row by row.
	groupConnection = "connection"
	groupStats      = "stats"
	groupAdvanced   = "advanced"

	surfaceReader   = "reader_menu" // the Kindle-style reading appearance menu
	surfaceSettings = "settings"    // the Settings screen
	surfaceHidden   = "hidden"      // validated and PATCH-able, not shown by default

	// Where a setting lives (design 7.1, per-device appearance). global: one value for the
	// account. device: the row is the default for devices, and each device may override it
	// through /api/device. both: the same setting is meaningful account-wide and per device
	// (reserved; no key uses it yet).
	scopeGlobal = "global"
	scopeDevice = "device"
	scopeBoth   = "both"
)

// settingOption is one choice of an enum setting.
type settingOption struct {
	Value any    `json:"value"`
	Label string `json:"label"`
}

// settingDef describes one user-visible setting: validation plus everything a
// UI needs to render it (design §2.2 whitelist, §7.1).
type settingDef struct {
	Key         string          `json:"key"`
	Label       string          `json:"label"`
	Description string          `json:"description"`
	Group       string          `json:"group"`
	Kind        string          `json:"kind"` // bool | enum | int | text | json
	Options     []settingOption `json:"options,omitempty"`
	Min         *int            `json:"min,omitempty"`
	Max         *int            `json:"max,omitempty"`
	Step        *int            `json:"step,omitempty"`
	Unit        string          `json:"unit,omitempty"`
	Surface     string          `json:"surface"`
	Scope       string          `json:"scope"` // global | device | both

	// check takes a JSON-decoded value (a number is a float64) and returns one, which it accepts again.
	check func(v any) (any, string)
}

// settingView is a settingDef with its current value and default.
type settingView struct {
	settingDef
	Value   any `json:"value"`
	Default any `json:"default"`
}

// maxAllowedHosts bounds security.allowed_hosts.
const maxAllowedHosts = store.MaxAllowedHosts

// checkAllowedHosts validates security.allowed_hosts: a list of at most 64
// host names or *.suffix entries (setup.CheckHostEntry), returned normalized
// and without repeats.
func checkAllowedHosts(v any) (any, string) {
	const msg = "must be a list (at most 64) of host names such as rss.example.com or *.example.com"
	arr, ok := v.([]any)
	if !ok || len(arr) > maxAllowedHosts {
		return nil, msg
	}
	out := make([]any, 0, len(arr))
	seen := map[string]bool{}
	for _, x := range arr {
		s, ok := x.(string)
		if !ok {
			return nil, msg
		}
		e, err := setup.CheckHostEntry(s)
		if err != nil {
			return nil, err.Error()
		}
		if !seen[e] {
			seen[e] = true
			out = append(out, e)
		}
	}
	return out, ""
}

// checkPublicURL validates server.public_url: "" (none) or an absolute http(s)
// URL with a host and no user info, query or fragment (reach.NormalizePublicURL),
// returned trimmed and with an internationalized host in its xn-- form.
func checkPublicURL(v any) (any, string) {
	s, ok := v.(string)
	if !ok || len(s) > 2048 {
		return nil, "must be an address such as https://rss.example.com, or empty"
	}
	s, err := reach.NormalizePublicURL(strings.TrimSpace(s))
	if err != nil {
		return nil, err.Error()
	}
	return s, ""
}

// maxTrustedProxies bounds security.trusted_proxies.
const maxTrustedProxies = 64

// checkTrustedProxies validates security.trusted_proxies: a list of at most 64
// IP addresses or CIDR ranges (auth.ParseProxies), none too wide
// (auth.ProxyTooWide), returned normalized (reach.FormatProxy) and without repeats.
func checkTrustedProxies(v any) (any, string) {
	const msg = "must be a list (at most 64) of IP addresses or ranges such as 192.0.2.10 or 198.51.100.0/24"
	arr, ok := v.([]any)
	if !ok || len(arr) > maxTrustedProxies {
		return nil, msg
	}
	out := make([]any, 0, len(arr))
	seen := map[string]bool{}
	for _, x := range arr {
		s, ok := x.(string)
		if !ok || strings.Contains(s, ",") || strings.TrimSpace(s) == "" {
			return nil, msg
		}
		ps, err := auth.ParseProxies(s)
		if err != nil || len(ps) != 1 {
			// The parser's own wording is for developers; say what is accepted.
			return nil, fmt.Sprintf("%q is not an IP address or a range such as 192.0.2.10 or 198.51.100.0/24", strings.TrimSpace(s))
		}
		if auth.ProxyTooWide(ps[0]) {
			return nil, fmt.Sprintf("%s is too wide to trust: any client in it could choose its own address. List only the address your proxy connects from.", ps[0])
		}
		e := reach.FormatProxy(ps[0])
		if !seen[e] {
			seen[e] = true
			out = append(out, e)
		}
	}
	return out, ""
}

// checkCloudflareAccess validates security.cloudflare_access: {} (off) or
// {"team_domain","aud"} with both set, by the access package's own rules,
// returned normalized. Empty strings for both are off too.
func checkCloudflareAccess(v any) (any, string) {
	const msg = `must be {} (off) or {"team_domain": "yourteam.cloudflareaccess.com", "aud": "<audience tag>"}`
	m, ok := v.(map[string]any)
	if !ok {
		return nil, msg
	}
	var team, aud string
	for k, x := range m {
		s, ok := x.(string)
		switch {
		case !ok:
			return nil, msg
		case k == "team_domain":
			team = strings.TrimSpace(s)
		case k == "aud":
			aud = strings.TrimSpace(s)
		default:
			return nil, msg
		}
	}
	switch {
	case team == "" && aud == "":
		return map[string]any{}, ""
	case team == "":
		return nil, "the team domain is missing: set both the team domain and the audience (AUD) tag, or neither"
	case aud == "":
		return nil, "the audience (AUD) tag is missing: set both the team domain and the audience (AUD) tag, or neither"
	}
	host, err := access.NormalizeTeamDomain(team)
	if err != nil {
		return nil, err.Error()
	}
	if aud, err = access.CheckAUD(aud); err != nil {
		return nil, err.Error()
	}
	return map[string]any{"team_domain": host, "aud": aud}, ""
}

func intIn(lo, hi int) func(any) (any, string) {
	return func(v any) (any, string) {
		f, ok := v.(float64)
		if !ok || f != math.Trunc(f) || f < float64(lo) || f > float64(hi) {
			return nil, fmt.Sprintf("must be an integer from %d to %d", lo, hi)
		}
		return f, ""
	}
}

const (
	imgCacheMinMB = 64
	imgCacheMaxMB = 20480
)

// checkImgCacheMB accepts 0 (cache off) or a size from 64 MB to 20 GB.
func checkImgCacheMB(v any) (any, string) {
	f, ok := v.(float64)
	if !ok || f != math.Trunc(f) || (f != 0 && (f < imgCacheMinMB || f > imgCacheMaxMB)) {
		return nil, fmt.Sprintf("must be 0 (off) or a whole number from %d to %d", imgCacheMinMB, imgCacheMaxMB)
	}
	return f, ""
}

func boolVal(v any) (any, string) {
	b, ok := v.(bool)
	if !ok {
		return nil, "must be true or false"
	}
	return b, ""
}

func oneOf(vals ...string) func(any) (any, string) {
	return func(v any) (any, string) {
		if s, ok := v.(string); ok {
			if slices.Contains(vals, s) {
				return s, ""
			}
		}
		q := make([]string, 0, len(vals))
		for _, w := range vals {
			q = append(q, fmt.Sprintf("%q", w))
		}
		return nil, "must be one of " + strings.Join(q, ", ")
	}
}

// retentionLimits are the "newest N per feed" tiers, smallest first. 0
// (unlimited) is also accepted everywhere a retention is set; this is the one
// list the settings metadata, the settings validator and the per-feed PATCH use.
var retentionLimits = []int{50, 100, 250, 500, 1000}

// isRetentionChoice reports whether n is a tier of retentionLimits or 0.
func isRetentionChoice(n int64) bool {
	if n == 0 {
		return true
	}
	for _, v := range retentionLimits {
		if int64(v) == n {
			return true
		}
	}
	return false
}

// retentionChoicesText lists the tiers for error messages, e.g. "50, 100, ... or 1000".
func retentionChoicesText() string {
	parts := make([]string, len(retentionLimits))
	for i, v := range retentionLimits {
		parts[i] = strconv.Itoa(v)
	}
	return strings.Join(parts[:len(parts)-1], ", ") + " or " + parts[len(parts)-1]
}

func opts(pairs ...string) []settingOption {
	out := make([]settingOption, 0, len(pairs)/2)
	for i := 0; i < len(pairs); i += 2 {
		out = append(out, settingOption{Value: pairs[i], Label: pairs[i+1]})
	}
	return out
}

func optValues(os []settingOption) []string {
	out := make([]string, len(os))
	for i, o := range os {
		out[i] = o.Value.(string)
	}
	return out
}

func fontOptions() []settingOption {
	out := make([]settingOption, 0, len(store.Fonts))
	for _, f := range store.Fonts {
		out = append(out, settingOption{Value: f.ID, Label: f.Name})
	}
	return out
}

// densitySteps are the round-2 spacing presets shared by the list and the reader.
var densitySteps = []string{"dense", "snug", "standard", "relaxed", "airy"}

func stepOptions() []settingOption {
	return opts("dense", "Dense", "snug", "Snug", "standard", "Standard", "relaxed", "Relaxed", "airy", "Airy")
}

func retentionOptions() []settingOption {
	out := []settingOption{}
	for _, n := range retentionLimits {
		out = append(out, settingOption{Value: n, Label: fmt.Sprintf("Newest %d", n)})
	}
	return append(out, settingOption{Value: 0, Label: "Keep everything"})
}

// Scheme is one colour scheme id and its display name. schemes_test.go compares the
// list with web/src/theme/schemes.json so the two cannot drift.
type Scheme struct{ ID, Name string }

// Schemes lists the round-2 colour schemes in display order.
var Schemes = []Scheme{
	{"paper", "Paper"}, {"linen", "Linen"}, {"newsprint", "Newsprint"}, {"parchment", "Parchment"},
	{"directory", "Directory"}, {"cocoa-kraft", "Cocoa Kraft"}, {"airmail", "Airmail"}, {"stationery", "Stationery"},
	{"tissue", "Tissue"}, {"legal-pad", "Legal pad"}, {"celadon", "Celadon"}, {"terracotta", "Terracotta"}, {"graphite", "Graphite"}, {"midnight", "Midnight"}, {"cocoa-mid", "Cocoa Mid"},
	{"fountain", "Fountain"}, {"evergreen", "Evergreen"}, {"plum", "Plum"}, {"oxblood", "Oxblood"}, {"deep-sea", "Deep sea"}, {"foolscap", "Foolscap"}, {"tracing", "Tracing"}, {"signal", "Signal"},
	{"carbon", "Carbon"}, {"lamplight", "Lamplight"}, {"inkwell", "Inkwell"}, {"teletype", "Teletype"},
}

func schemeOptions(system bool) []settingOption {
	out := make([]settingOption, 0, len(Schemes)+1)
	for _, sc := range Schemes {
		out = append(out, settingOption{Value: sc.ID, Label: sc.Name})
	}
	if system {
		out = append(out, settingOption{Value: "system", Label: "Match my device"})
	}
	return out
}

// checkTheme accepts a scheme id (plus "system" when allowed) or an old alias, and returns the
// current id.
func checkTheme(system bool) func(any) (any, string) {
	ok := map[string]bool{}
	for _, sc := range Schemes {
		ok[sc.ID] = true
	}
	ok["system"] = system
	return func(v any) (any, string) {
		if s, isStr := v.(string); isStr {
			if c := store.CanonicalTheme(s); ok[c] {
				return c, ""
			}
		}
		if system {
			return nil, "must be a colour scheme id or \"system\""
		}
		return nil, "must be a colour scheme id"
	}
}

// checkDensity accepts a spacing step or a first-draft name and returns the step.
func checkDensity(v any) (any, string) {
	if s, ok := v.(string); ok {
		if c := store.CanonicalDensity(s); slices.Contains(densitySteps, c) {
			return c, ""
		}
	}
	return nil, "must be one of " + strings.Join(densitySteps, ", ")
}

// checkFont accepts a font id or a font's display name (what older stored values use) and returns the id.
func checkFont(v any) (any, string) {
	if s, ok := v.(string); ok {
		if c := store.CanonicalFont(s); store.IsFontID(c) {
			return c, ""
		}
	}
	return nil, "must be a font id such as \"default\" or \"literata\""
}

// checkClockTime accepts a 24-hour local time of day, "HH:MM" from "00:00" to "23:59" (the value of an HTML
// time input without seconds).
func checkClockTime(v any) (any, string) {
	if s, ok := v.(string); ok && clockTimeRE.MatchString(s) {
		return s, ""
	}
	return nil, "must be a time of day as HH:MM (00:00 to 23:59)"
}

var clockTimeRE = regexp.MustCompile(`^([01][0-9]|2[0-3]):[0-5][0-9]$`)

var (
	themeOptions    = schemeOptions(true)
	themeAnyOptions = schemeOptions(false)
	uaModeOptions   = opts(
		store.UAModeOnFailure, "Only when a feed refuses to load",
		store.UAModeDefault, "Always identify as Kipple",
		store.UAModeAlways, "Always look like a browser")
	imgModeOptions = opts("http_only", "Only insecure (http) images", "all", "All images (more private)")
)

// settingDefs lists every user-writable setting in display order. Defaults come
// from store.DefaultSettings (one source of truth). Scope is filled by withScopes.
var settingDefs = withScopes([]settingDef{
	// Reading appearance menu.
	{Key: "ui.theme", Label: "Theme", Description: "The color scheme, or Match my device for the day and night themes (by the device's light or dark setting, or on a schedule). Midnight is true black, which saves battery on OLED screens.",
		Group: groupReading, Kind: "enum", Options: themeOptions, Surface: surfaceReader, check: checkTheme(true)},
	{Key: "ui.theme_day", Label: "Day theme", Description: "The color scheme used in daylight when the theme follows your device or a schedule.",
		Group: groupReading, Kind: "enum", Options: themeAnyOptions, Surface: surfaceSettings, check: checkTheme(false)},
	{Key: "ui.theme_night", Label: "Night theme", Description: "The color scheme used at night when the theme follows your device or a schedule.",
		Group: groupReading, Kind: "enum", Options: themeAnyOptions, Surface: surfaceSettings, check: checkTheme(false)},
	{Key: "ui.theme_schedule", Label: "Theme on a schedule", Description: "When the theme matches the device, switch between the day and night themes at set times of day instead of following the device's light or dark setting.",
		Group: groupReading, Kind: "bool", Surface: surfaceHidden, check: boolVal},
	{Key: "ui.theme_night_start", Label: "Night starts", Description: "On a schedule, the time of day (24-hour HH:MM, the device's own clock) the night theme starts.",
		Group: groupReading, Kind: "text", Surface: surfaceHidden, check: checkClockTime},
	{Key: "ui.theme_day_start", Label: "Day starts", Description: "On a schedule, the time of day (24-hour HH:MM, the device's own clock) the day theme comes back.",
		Group: groupReading, Kind: "text", Surface: surfaceHidden, check: checkClockTime},
	{Key: "ui.font_body", Label: "Reading font", Description: "The typeface used for article text.",
		Group: groupReading, Kind: "enum", Options: fontOptions(), Surface: surfaceReader, check: checkFont},
	{Key: "ui.reading_density", Label: "Spacing", Description: "How tightly lines are spaced in articles.",
		Group: groupReading, Kind: "enum", Options: stepOptions(), Surface: surfaceReader, check: checkDensity},
	{Key: "ui.list_density", Label: "Spacing", Description: "How much room the article lists take.",
		Group: groupReading, Kind: "enum", Options: stepOptions(), Surface: surfaceSettings, check: checkDensity},

	// Settings screen: reading extras.
	{Key: "ui.mark_read_on_scroll", Label: "Mark articles read as I scroll", Description: "Articles you scroll past in the list are marked read automatically.",
		Group: groupReading, Kind: "bool", Surface: surfaceSettings, check: boolVal},

	{Key: "links.strip_tracking", Label: "Remove tracking from links", Description: "Removes tracking parameters such as utm_source and fbclid from links in articles. The stored article and what sync apps see are not changed.",
		Group: groupReading, Kind: "bool", Surface: surfaceSettings, check: boolVal},

	// Sync.
	{Key: "refresh.interval_minutes", Label: "How often to check feeds", Description: "Kipple looks for new articles this often, unless a feed sets its own schedule.",
		Group: groupSync, Kind: "int", Min: new(5), Max: new(1440), Step: new(5), Unit: "minutes", Surface: surfaceSettings, check: intIn(5, 1440)},
	{Key: "fetch.user_agent_mode", Label: "Browser identity for feeds", Description: "When Kipple presents itself as an ordinary web browser, for sites that block feed readers.",
		Group: groupSync, Kind: "enum", Options: uaModeOptions, Surface: surfaceSettings, check: oneOf(optValues(uaModeOptions)...)},
	{Key: "fetch.user_agent", Label: "Custom browser identity", Description: "Replaces the built-in identity. Leave empty for the default.",
		Group: groupSync, Kind: "text", Surface: surfaceSettings, check: func(v any) (any, string) {
			s, ok := v.(string)
			if !ok || len(s) > 200 || hasControl(s) {
				return nil, "Use one line of at most 200 characters."
			}
			return strings.TrimSpace(s), ""
		}},

	// Library.
	{Key: "retention.default", Label: "Articles to keep per feed", Description: "Only the newest articles of each feed are kept, read or unread. Starred articles are always kept.",
		Group: groupLibrary, Kind: "enum", Options: retentionOptions(), Surface: surfaceSettings, check: func(v any) (any, string) {
			if f, ok := v.(float64); ok && f == math.Trunc(f) && f >= 0 && f <= math.MaxInt32 && isRetentionChoice(int64(f)) {
				return f, ""
			}
			return nil, "must be " + retentionChoicesText() + ", or 0 (unlimited)"
		}},
	{Key: "retention.restore_days", Label: "Days you can restore removed articles", Description: "How long a removed article can still be brought back by a sync app. Kipple keeps up to 64 MB of them for each feed. Zero turns this off.",
		Group: groupLibrary, Kind: "int", Min: new(0), Max: new(store.MaxRestoreDays), Step: new(1), Unit: "days", Surface: surfaceSettings, check: intIn(0, store.MaxRestoreDays)},

	{Key: "imgproxy.mode", Label: "Load images through Kipple", Description: "Kipple fetches each image and serves it itself, so the sites that host images never see you. \"Only insecure images\" lets your device load secure images straight from their sites.",
		Group: groupImages, Kind: "enum", Options: imgModeOptions, Surface: surfaceSettings, check: oneOf(optValues(imgModeOptions)...)},
	{Key: "imgproxy.cache_mb", Label: "Image cache size", Description: "The oldest images go when the cache is full. Zero turns it off.",
		Group: groupImages, Kind: "int", Min: new(0), Max: new(imgCacheMaxMB), Step: new(64), Unit: "MB", Surface: surfaceSettings, check: checkImgCacheMB},

	{Key: "fetch.fulltext_all", Label: "Fetch the full article for every feed", Description: "Download each new article's page and show it, in every feed whose full text is Automatic. A feed set to Web page or Feed text keeps its own choice. This uses more time and bandwidth on each check.",
		Group: groupLibrary, Kind: "bool", Surface: surfaceSettings, check: boolVal},
	{Key: "library.favorites", Label: "Sidebar favorites", Description: "The folders and feeds you pinned to the top of the sidebar.",
		Group: groupLibrary, Kind: "json", Surface: surfaceHidden, check: checkFavorites},
	{Key: "library.auto_read_days", Label: "Mark old articles as read after…", Description: "Unread articles are marked read once they are this many days old. Starred and muted articles are never touched. Zero turns this off. Changing it marks nothing until you clear the older ones below.",
		Group: groupLibrary, Kind: "int", Min: new(0), Max: new(365), Step: new(1), Unit: "days", Surface: surfaceSettings, check: intIn(0, 365)},
	{Key: "library.saved_searches", Label: "Saved searches", Description: "The searches you saved to the sidebar.",
		Group: groupLibrary, Kind: "json", Surface: surfaceHidden, check: checkSavedSearches},

	// Account.
	{Key: store.SettingTZ, Label: "Time zone", Description: "UTC until you choose one. The days in Stats and the nightly cleanup follow it.",
		Group: groupAccount, Kind: "text", Surface: surfaceSettings, check: func(v any) (any, string) {
			s, ok := v.(string)
			if ok && s == "" {
				return s, "" // not chosen: UTC applies (store.ZoneName)
			}
			if !ok || s == "Local" || len(s) > 64 {
				return nil, "Use an IANA time zone name such as America/New_York."
			}
			if _, err := store.LoadZone(s); err != nil {
				return nil, "Kipple does not know that time zone."
			}
			return s, ""
		}},

	// Address and access (package reach): applied at once, no restart.
	{Key: store.SettingPublicURL, Label: "Public address", Description: "The address you reach Kipple at from other devices, such as https://rss.example.com. Leave empty if Kipple has no such address.",
		Group: groupConnection, Kind: "text", Surface: surfaceSettings, check: checkPublicURL},
	{Key: store.SettingAllowedHosts, Label: "Other names for this server", Description: "Extra names you open Kipple by, such as nas.local or *.example.com. They matter during setup and when Kipple has no password.",
		Group: groupConnection, Kind: "json", Surface: surfaceSettings, check: checkAllowedHosts},
	{Key: store.SettingTrustedProxies, Label: "Proxy addresses", Description: "The addresses your reverse proxy or tunnel connects from, such as 192.0.2.10 or 198.51.100.0/24. Only these may tell Kipple a visitor's real address. Never list a range that devices can reach Kipple from directly. Leave empty without a proxy.",
		Group: groupConnection, Kind: "json", Surface: surfaceSettings, check: checkTrustedProxies},
	{Key: store.SettingCloudflareAccess, Label: "Cloudflare Access", Description: "Only if Cloudflare Access protects Kipple: your team domain (such as yourteam.cloudflareaccess.com) and the application's audience (AUD) tag. Kipple then shows who you are signed in as and lets you remove the web password. Empty turns it off.",
		Group: groupConnection, Kind: "json", Surface: surfaceSettings, check: checkCloudflareAccess},
	// Statistics.
	{Key: "stats.enabled", Label: "Record my reading", Description: "Record which articles you open and how long you read them. Turning it off keeps what is already recorded.",
		Group: groupStats, Kind: "bool", Surface: surfaceSettings, check: boolVal},
	{Key: "stats.week_start", Label: "First day of the week", Description: "Which day the week starts on in Stats.",
		Group: groupStats, Kind: "enum", Options: opts("sunday", "Sunday", "monday", "Monday"), Surface: surfaceSettings, check: oneOf("sunday", "monday")},
	{Key: "stats.wrapped_enabled", Label: "Your year", Description: "Turning it off hides your yearly summary and keeps your stats.",
		Group: groupStats, Kind: "bool", Surface: surfaceSettings, check: boolVal},

	// Advanced: shown in an Advanced section of the Settings screen.
	{Key: "fetch.honor_publisher_ttl", Label: "Follow publisher refresh hints", Description: "Wait longer between checks when a site asks readers not to check too often.",
		Group: groupAdvanced, Kind: "bool", Surface: surfaceSettings, check: boolVal},
	{Key: "greader.icon_urls", Label: "Send feed icons to sync apps", Description: "Lets sync apps show each feed's icon. On by default.",
		Group: groupAdvanced, Kind: "bool", Surface: surfaceSettings, check: boolVal},

	// What the environment variables KIPPLE_LOG_LEVEL, KIPPLE_LOG_GREADER_FORMS, KIPPLE_FETCH_WORKERS and
	// KIPPLE_FETCH_PER_HOST used to carry. The two log settings apply at once; the two fetch limits are read
	// when Kipple starts (there is no restart button, so the description says so).
	{Key: store.SettingLogLevel, Label: "Log detail", Description: "How much Kipple writes to its log. Info is the usual choice; Debug adds a line for every request from a sync app.",
		Group: groupAdvanced, Kind: "enum", Options: opts("debug", "Debug", "info", "Info", "warn", "Warnings", "error", "Errors only"), Surface: surfaceSettings, check: oneOf("debug", "info", "warn", "error")},
	{Key: store.SettingLogReaderForms, Label: "Log sync app form values", Description: "With Debug log detail, adds the values a sync app sends to each request line (the password and tokens are never shown). Leave off unless you are tracing a sync app problem.",
		Group: groupAdvanced, Kind: "bool", Surface: surfaceSettings, check: boolVal},
	{Key: store.SettingFetchWorkers, Label: "Feeds fetched at once", Description: "How many feeds Kipple checks at the same time. A higher number refreshes a large library faster and uses more memory. Applies the next time Kipple starts.",
		Group: groupAdvanced, Kind: "int", Min: new(store.MinFetchWorkers), Max: new(store.MaxFetchWorkers), Step: new(1), Surface: surfaceSettings, check: intIn(store.MinFetchWorkers, store.MaxFetchWorkers)},
	{Key: store.SettingFetchPerHost, Label: "Feeds fetched at once from one site", Description: "How many feeds from the same site Kipple checks at the same time. Lower it if a site turns Kipple away. Applies the next time Kipple starts.",
		Group: groupAdvanced, Kind: "int", Min: new(store.MinFetchPerHost), Max: new(store.MaxFetchPerHost), Step: new(1), Surface: surfaceSettings, check: intIn(store.MinFetchPerHost, store.MaxFetchPerHost)},

	// Hidden plumbing: validated and never shown by default. All are PATCH-able except catchup.seen, which only
	// POST /api/catchup/seen writes (its check here is the default's validation, not a write path).
	{Key: "greader.ot_includes_user_changes", Label: "Include your own changes in sync", Description: "Whether changes made in Kipple also appear as new activity to sync apps.",
		Group: groupAdvanced, Kind: "bool", Surface: surfaceHidden, check: boolVal},
	{Key: "greader.subscribe_fetch_now", Label: "Fetch new feeds at once from sync apps", Description: "Fetches a feed at once when a sync app subscribes to it. Off by default.",
		Group: groupAdvanced, Kind: "bool", Surface: surfaceHidden, check: boolVal},
	{Key: "ui.whats_new_seen", Label: "Last version whose changes were shown", Description: "The newest Kipple version whose \"What's new\" was shown after an upgrade. Kept for the whole account so one reader does not dismiss it on every device.",
		Group: groupAdvanced, Kind: "text", Surface: surfaceHidden, check: func(v any) (any, string) {
			s, ok := v.(string)
			if !ok || len(s) > 64 || hasControl(s) {
				return nil, "must be a version string of at most 64 characters"
			}
			return strings.TrimSpace(s), ""
		}},
	{Key: store.SettingCatchupSeen, Label: "New page mark", Description: "The newest article the New page has shown you. It moves when you leave the page (POST /api/catchup/seen), for the whole account.",
		Group: groupAdvanced, Kind: "text", Surface: surfaceHidden, check: func(v any) (any, string) {
			s, ok := v.(string)
			if n, err := strconv.ParseInt(s, 10, 64); !ok || err != nil || n < 0 {
				return nil, "must be an article id as a string, or \"0\""
			}
			return s, ""
		}},
	{Key: "ui.device_defaults", Label: "Defaults for new devices", Description: "The client-side appearance and behavior choices new devices start from.",
		Group: groupAdvanced, Kind: "json", Surface: surfaceHidden, check: checkDeviceDefaults},
})

// CheckSetting applies the rule of the setting key to value, a JSON-decoded value (a number is a float64), and returns
// it normalized, or the reason it is refused. It is the rule PATCH /api/settings applies; the one-time copy of the old
// environment variables uses it so a copied value passes the same test. An unknown key is refused.
func CheckSetting(key string, value any) (any, string) {
	spec, ok := settingDefByKey[key]
	if !ok {
		return nil, "unknown setting"
	}
	return spec.check(value)
}

// deviceScoped are the keys a device may override. The setting row is the default for
// devices that have no override; make-default writes them.
var deviceScoped = map[string]bool{
	"ui.theme": true, "ui.theme_day": true, "ui.theme_night": true, "ui.theme_schedule": true, "ui.theme_night_start": true, "ui.theme_day_start": true, "ui.font_body": true,
	"ui.reading_density": true, "ui.list_density": true, "ui.mark_read_on_scroll": true,
}

func withScopes(defs []settingDef) []settingDef {
	for i := range defs {
		defs[i].Scope = scopeGlobal
		if deviceScoped[defs[i].Key] {
			defs[i].Scope = scopeDevice
		}
	}
	return defs
}

var settingDefByKey = func() map[string]settingDef {
	m := make(map[string]settingDef, len(settingDefs))
	for _, d := range settingDefs {
		m[d.Key] = d
	}
	return m
}()

// maxFavorites bounds library.favorites.
const maxFavorites = 500

// checkFavorites validates library.favorites: an array of at most 500
// {"t":"folder"|"feed","id":"<digits>"} objects with no other keys and no
// repeated (t, id). It returns the normalized value.
func checkFavorites(v any) (any, string) {
	const msg = `must be a list (at most 500) of {"t":"folder"|"feed","id":"<digits>"} without repeats`
	arr, ok := v.([]any)
	if !ok || len(arr) > maxFavorites {
		return nil, msg
	}
	out := make([]any, 0, len(arr))
	seen := make(map[[2]string]bool, len(arr))
	for _, x := range arr {
		m, ok := x.(map[string]any)
		if !ok || len(m) != 2 {
			return nil, msg
		}
		t, ok1 := m["t"].(string)
		rawID, ok2 := m["id"].(string)
		id, idOK := store.NormalizeFavoriteID(rawID)
		if !ok1 || !ok2 || (t != store.FavFolder && t != store.FavFeed) || !idOK {
			return nil, msg
		}
		k := [2]string{t, id}
		if seen[k] {
			return nil, msg
		}
		seen[k] = true
		out = append(out, map[string]any{"t": t, "id": id})
	}
	return out, ""
}

// checkSavedSearches validates library.saved_searches: a list of at most 100 {id, name, q, scope?,
// order?} objects with unique ids and no other keys (store.NormalizeSavedSearches). It returns the
// normalized list.
func checkSavedSearches(v any) (any, string) {
	const msg = `must be a list (at most 100) of {"id","name","q","scope"?,"order"?} with unique ids`
	arr, ok := v.([]any)
	if !ok || len(arr) > store.MaxSavedSearches {
		return nil, msg
	}
	b, err := json.Marshal(arr)
	if err != nil {
		return nil, msg
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	var list []store.SavedSearch
	if err := dec.Decode(&list); err != nil {
		return nil, msg
	}
	out, err := store.NormalizeSavedSearches(list)
	if err != nil {
		return nil, err.Error()
	}
	nb, err := json.Marshal(out)
	var norm []any
	if err != nil || json.Unmarshal(nb, &norm) != nil {
		return nil, msg
	}
	if norm == nil {
		norm = []any{}
	}
	return norm, ""
}
