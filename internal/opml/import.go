package opml

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/WPTK/kipple/internal/feedurl"
	"github.com/WPTK/kipple/internal/fetch"
	"github.com/WPTK/kipple/internal/store"
)

// MaxFileBytes is the largest OPML file an import accepts.
const MaxFileBytes = 8 << 20

// ImportOptions tunes Import.
type ImportOptions struct {
	// MarkReadOlderThanDays (1-365, 0 = off) sets initial_read_before = now - N*86400
	// on every new feed.
	MarkReadOlderThanDays int
	// MoveExisting moves each feed that already exists into the folder the file puts it in
	// (POST /api/opml ?move_existing=true). Off, an existing feed stays where it is.
	MoveExisting bool
}

// Existing is a feed that already existed (left in its folder unless MoveExisting).
type Existing struct {
	URL    string `json:"url"`
	FeedID int64  `json:"feed_id"`
}

// Private is a feed that needs the private-network exception. Reason is "private_address" (the address in the file is
// a literal private one) or "lan_name" (a name only a local network resolves).
type Private struct {
	URL    string `json:"url"`
	FeedID int64  `json:"feed_id"`
	Reason string `json:"reason"`
	// Enabled is false for a feed the file turned off (kipple:enabled=0): allowing it does not fetch it.
	Enabled bool `json:"enabled"`
}

// Dropped is a feed listed in several folders: the first is kept. Folders are paths.
type Dropped struct {
	URL     string   `json:"url"`
	Kept    string   `json:"kept"`
	Dropped []string `json:"dropped"`
	// More counts the repeats in further other folders that Dropped does not list (it holds at most maxDroppedPaths).
	More int `json:"more"`
}

// Skipped is an outline that could not be imported.
type Skipped struct {
	URL    string `json:"url"`
	Reason string `json:"reason"`
}

// Result is the import report (POST /api/opml shape, design §7).
type Result struct {
	FoldersCreated int `json:"folders_created"`
	FeedsAdded     int `json:"feeds_added"`
	// FeedsRepeated counts the feed outlines whose address an earlier outline of the file already had (in the same
	// folder or another; MembershipsDropped names the other folders). Every feed outline is counted once: added,
	// existing, skipped or repeated.
	FeedsRepeated int `json:"feeds_repeated"`
	// FeedsListedTwice counts the feeds, not the outlines, that were listed again only in the folder they are in, so
	// a report names each repeated feed once: here or in MembershipsDropped.
	FeedsListedTwice  int          `json:"feeds_listed_twice"`
	FeedsExisting     []Existing   `json:"feeds_existing"`
	FoldersMergedCase []MergedCase `json:"folders_merged_case"`
	// FoldersMergedCaseMore counts the merged spellings FoldersMergedCase does not list (it holds at most
	// maxReportedFolders).
	FoldersMergedCaseMore int `json:"folders_merged_case_more"`
	// FoldersRefused are folders not created (too deep, a name that is refused, no room for another); their
	// feeds went into the deepest ancestor that was kept, or Uncategorized. At most maxReportedFolders are listed.
	FoldersRefused []RefusedFolder `json:"folders_refused"`
	// FoldersRefusedMore counts the refused folders FoldersRefused does not list.
	FoldersRefusedMore int `json:"folders_refused_more"`
	// FoldersMergedPath are folders of the file filed into an existing folder with the same full
	// path but other levels (full paths are unique), each side as its chain of names.
	FoldersMergedPath []MergedPath `json:"folders_merged_path"`
	// FeedsMoved are the existing feeds MoveExisting moved to another folder.
	FeedsMoved []Existing `json:"feeds_moved"`
	// FoldersEmptied are folders (by path) that MoveExisting left with no feed and no subfolder.
	// They are not deleted: deleting one would also delete its filters.
	FoldersEmptied     []string  `json:"folders_emptied"`
	MembershipsDropped []Dropped `json:"memberships_dropped"`
	// MembershipsDroppedMore counts the feeds repeated across folders that MembershipsDropped does not list: it
	// names at most maxDroppedFeeds of them.
	MembershipsDroppedMore int       `json:"memberships_dropped_more"`
	Skipped                []Skipped `json:"skipped"`
	// InvalidAttrs are kipple:* attributes with a value (or a name) Kipple cannot use, cut like an address, at most
	// maxReportedAttrs of them. A last line counts the rest.
	InvalidAttrs []string `json:"invalid_attrs"`
	// IgnoredAttrs are valid but security-sensitive kipple:* attributes that an
	// import never applies (allow_insecure_tls; allow_private_net on a feed that is not in FeedsPrivate).
	IgnoredAttrs []string `json:"ignored_attrs"`
	// FeedsPrivate are the new feeds on a literal private address or a LAN-only name (fetch.LANOnlyName): they need the
	// private-network exception to be fetched, and only these may be allowed in bulk. An import never grants it (a
	// file is not the owner); they are imported with it off, and the owner can turn it on for them from the report
	// (PATCH /api/feeds/{id} with expected_url). A link-local address (169.254.0.0/16, fe80::/10) and a name under .internal (cloud metadata and service hosts) are never in it either: each is a per-feed decision. A feed on a public name whose file merely asked for
	// kipple:allow_private_net is not here: a public name can come to point anywhere, so it is in IgnoredAttrs and the
	// owner decides on its own row.
	FeedsPrivate []Private `json:"feeds_private"`
	// NewFeedIDs are the inserted feeds in document order (for sched.StartImport).
	NewFeedIDs []int64 `json:"-"`
}

// Import writes doc in one transaction. New feeds get next_fetch_at = now, so a
// running scheduler picks them up as ordinary due feeds (design §4.9); callers
// that own a scheduler may additionally start an import run over NewFeedIDs.
func Import(ctx context.Context, db *store.DB, doc *Doc, opts ImportOptions) (Result, error) {
	res := Result{
		FeedsExisting:     []Existing{},
		FoldersMergedCase: append([]MergedCase{}, doc.FoldersMergedCase...),
		FoldersRefused:    append([]RefusedFolder{}, doc.FoldersRefused...),

		FoldersMergedCaseMore: doc.FoldersMergedCaseMore,
		FoldersRefusedMore:    doc.FoldersRefusedMore,
		FoldersMergedPath:     []MergedPath{},
		FeedsMoved:            []Existing{},
		FoldersEmptied:        []string{},
		MembershipsDropped:    []Dropped{},
		Skipped:               []Skipped{},
		InvalidAttrs:          []string{},
		IgnoredAttrs:          []string{},
		FeedsPrivate:          []Private{},
		NewFeedIDs:            []int64{},
	}
	now := db.Clock().Now().Unix()
	var readBefore any
	if opts.MarkReadOlderThanDays > 0 {
		readBefore = now - int64(opts.MarkReadOlderThanDays)*86400
	}

	err := db.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		var nextFeedPos int64
		if err := tx.QueryRowContext(ctx, "SELECT COALESCE(MAX(position)+1,0) FROM feeds").Scan(&nextFeedPos); err != nil {
			return err
		}
		room, err := store.FeedRoom(ctx, tx)
		if err != nil {
			return err
		}

		// Folders: each chain is matched level by level (ignoring ASCII case) or created by the folder
		// writer, which walks down from the nearest level already resolved (never from the top again)
		// on indexed lookups. A chain the writer refuses (Uncategorized as a parent; Parse has already refused a bad name, a hand-built Doc may still carry one)
		// resolves to its deepest kept ancestor and is reported once, at its top. A chain that lands on
		// a folder with the same full path but other levels (Music > AC > DC onto a literal "AC/DC") is
		// reported in folders_merged_path. A chain a hand-built Doc forgot to list is resolved on demand.
		// What is known of each chain is kept in a tree with one name per level, so it holds each name
		// once however many folders sit below it. A map keyed by the whole chain cost the chain's
		// length for every folder, with no database call (so no writer deadline) under a refused one.
		type known struct {
			id      int64             // the folder; for a refused chain, its deepest kept ancestor
			done    bool              // id and refused are set
			refused bool              // the chain fell back to an ancestor
			hasKids bool              // the file lists a subfolder of it
			kids    map[string]*known // name as written -> the chain one level down
		}
		top := &known{done: true} // the empty chain: the top level (0)
		at := func(chain []string) *known {
			n := top
			for _, name := range chain {
				c := n.kids[name]
				if c == nil {
					if n.kids == nil {
						n.kids = map[string]*known{}
					}
					c = &known{}
					n.kids[name] = c
				}
				n = c
			}
			return n
		}
		var resolve func(chain []string) (int64, error)
		resolve = func(chain []string) (int64, error) {
			n := at(chain)
			if n.done {
				return n.id, nil
			}
			base, from := int64(0), 0
			for i := len(chain) - 1; i > 0; i-- {
				if a := at(chain[:i]); a.done {
					if a.refused {
						n.id, n.refused, n.done = a.id, true, true
						return a.id, nil
					}
					base, from = a.id, i
					break
				}
			}
			id, created, werr := store.EnsureFolderChainFrom(ctx, tx, base, chain[from:])
			res.FoldersCreated += created
			if store.FolderRefused(werr) {
				parent, err := resolve(chain[:len(chain)-1])
				if err != nil {
					return 0, err
				}
				if !at(chain[:len(chain)-1]).refused {
					if len(res.FoldersRefused) < maxReportedFolders {
						res.FoldersRefused = append(res.FoldersRefused, RefusedFolder{shortPath(chain), refusal(werr), chain})
					} else {
						res.FoldersRefusedMore++
					}
				}
				n.id, n.refused, n.done = parent, true, true
				return parent, nil
			}
			if werr != nil {
				return 0, fmt.Errorf("opml: create folder %q: %w", Path(chain), werr)
			}
			n.id, n.done = id, true
			names, err := store.FolderNames(ctx, tx, id)
			if err != nil {
				return 0, err
			}
			if foldCase(chainKey(names)) != foldCase(chainKey(chain)) {
				res.FoldersMergedPath = append(res.FoldersMergedPath, MergedPath{names, chain})
			}
			return id, nil
		}
		// A folder with subfolders in the file is resolved through them, top-down, so the writer can
		// match a whole run of levels to an existing folder (and leave no empty "AC" beside a literal
		// "AC/DC"); it is still created, in document order, by the first of them.
		for _, chain := range doc.Folders {
			if len(chain) > 1 {
				at(chain[:len(chain)-1]).hasKids = true
			}
		}
		for _, chain := range doc.Folders {
			if at(chain).hasKids {
				continue
			}
			if _, err := resolve(chain); err != nil {
				return err
			}
		}

		type firstSeen struct {
			url     string
			folder  []string
			again   bool       // listed more than once, in any folder
			dropped [][]string // distinct other folders (chains shared with the Doc), at most maxDroppedPaths
			more    int        // repeats in a further other folder, not listed
		}
		var emptiedFrom []int64 // folders MoveExisting took a feed out of, first time first
		seen := map[string]*firstSeen{}
		var order []*firstSeen
		moreInvalid := 0 // attributes InvalidAttrs has no room for
		for _, f := range doc.Feeds {
			// The URL syntax check every other way a feed enters the database makes
			// (userinfo refused). A literal private address is still imported: the
			// feed gets allow_private_net off like every imported feed, so the
			// dial-time guard blocks it until the user turns the exception on
			// (a self-export or migration must not silently drop LAN feeds).
			norm, key, host, err := store.ValidateFeedURL(f.URL, true)
			if err != nil {
				res.Skipped = append(res.Skipped, Skipped{shortURL(f.URL), skipReason(err)})
				continue
			}
			privateAddr, linkLocal := false, false
			if ip, perr := netip.ParseAddr(host); perr == nil && fetch.Blocked(ip.Unmap()) {
				privateAddr = true
				// 169.254.0.0/16 and fe80::/10 are where cloud metadata services and a host's own interfaces live: never
				// offered for a bulk allow.
				linkLocal = ip.Unmap().IsLinkLocalUnicast()
			}
			if p, ok := seen[key]; ok {
				res.FeedsRepeated++
				p.again = true
				if !slices.Equal(f.Folder, p.folder) && !slices.ContainsFunc(p.dropped, func(c []string) bool { return slices.Equal(c, f.Folder) }) {
					if len(p.dropped) < maxDroppedPaths {
						p.dropped = append(p.dropped, f.Folder)
					} else {
						p.more++
					}
				}
				continue
			}
			p := &firstSeen{url: f.URL, folder: f.Folder}
			seen[key] = p
			order = append(order, p)

			target, err := resolve(f.Folder)
			if err != nil {
				return err
			}
			if target == 0 {
				target = 1 // the default folder
			}
			if id, found, err := store.FindFeedByURL(ctx, tx, f.URL); err != nil {
				return err
			} else if found {
				res.FeedsExisting = append(res.FeedsExisting, Existing{norm, id})
				// A feed whose folder in the file was not kept stays where it is: moving it to an
				// ancestor (or Uncategorized) is not what the file says.
				if opts.MoveExisting && !f.cut && !at(f.Folder).refused {
					var from int64
					err := tx.QueryRowContext(ctx, "SELECT f.folder_id FROM feeds f WHERE f.id = ? AND "+store.ListedFeedSQL("f"), id).Scan(&from)
					if errors.Is(err, sql.ErrNoRows) || err == nil && from == target {
						continue
					}
					if err != nil {
						return err
					}
					if _, err := tx.ExecContext(ctx, "UPDATE feeds SET folder_id = ?, updated_at = unixepoch() WHERE id = ?", target, id); err != nil {
						return fmt.Errorf("opml: move %s: %w", norm, err)
					}
					res.FeedsMoved = append(res.FeedsMoved, Existing{norm, id})
					if from != 1 && !slices.Contains(emptiedFrom, from) {
						emptiedFrom = append(emptiedFrom, from)
					}
				}
				continue
			}
			site := httpURLOrEmpty(f.SiteURL)
			places := store.FeedPlaces(norm, site)
			if places > room {
				res.Skipped = append(res.Skipped, Skipped{shortURL(f.URL), store.MsgTooManyFeeds})
				continue
			}
			room -= places
			a := f.Attrs
			for _, s := range f.BadAttrs {
				if len(res.InvalidAttrs) == maxReportedAttrs {
					moreInvalid++
					continue
				}
				res.InvalidAttrs = append(res.InvalidAttrs, shortURL(norm)+": "+shortURL(s))
			}
			// An imported file must not weaken the SSRF/TLS guards of a feed.
			privateReason := ""
			switch {
			case privateAddr && !linkLocal:
				privateReason = "private_address"
			case fetch.LANOnlyName(host):
				privateReason = "lan_name"
			case a.AllowPrivateNet != nil && *a.AllowPrivateNet:
				res.IgnoredAttrs = append(res.IgnoredAttrs, norm+": kipple:allow_private_net")
			case linkLocal:
				res.IgnoredAttrs = append(res.IgnoredAttrs, norm+": private_address")
			}
			a.AllowPrivateNet = nil
			if a.AllowInsecureTLS != nil {
				if *a.AllowInsecureTLS {
					res.IgnoredAttrs = append(res.IgnoredAttrs, norm+": kipple:allow_insecure_tls")
				}
				a.AllowInsecureTLS = nil
			}
			enabled, reason := 1, any(nil)
			if a.Enabled != nil && !*a.Enabled {
				enabled, reason = 0, "user"
			}
			dedup := fetch.DedupAuto
			if a.Dedup != nil {
				dedup = *a.Dedup
			}
			r, err := tx.ExecContext(ctx, `INSERT INTO feeds
				(folder_id, url, url_key, host, custom_title, site_url, position, enabled, disabled_reason,
				 interval_minutes, retention, dedup_mode, user_agent, ignore_http_cache,
				 disable_http2, allow_insecure_tls, allow_private_net, initial_read_before, next_fetch_at)
				VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
				target, norm, key, host, nullStr(fetch.FeedTitle(f.Title)), site, nextFeedPos, enabled, reason,
				nullInt(a.Interval), nullInt(a.Retention), dedup, nullStrP(a.UserAgent),
				b2i(a.IgnoreHTTPCache), b2i(a.DisableHTTP2), b2i(a.AllowInsecureTLS), b2i(a.AllowPrivateNet),
				readBefore, now)
			if err != nil {
				return fmt.Errorf("opml: insert %s: %w", norm, err)
			}
			nextFeedPos++
			id, err := r.LastInsertId()
			if err != nil {
				return err
			}
			if a.TextMode != "" {
				if _, err := store.SetFeedTextMode(ctx, tx, id, a.TextMode); err != nil {
					return fmt.Errorf("opml: insert %s: %w", norm, err)
				}
			}
			res.FeedsAdded++
			if privateReason != "" {
				res.FeedsPrivate = append(res.FeedsPrivate, Private{norm, id, privateReason, enabled == 1})
			}
			res.NewFeedIDs = append(res.NewFeedIDs, id)
		}
		for _, id := range emptiedFrom {
			var empty bool
			if err := tx.QueryRowContext(ctx, `SELECT NOT EXISTS (SELECT 1 FROM feeds f WHERE f.folder_id = ?1 AND `+store.ListedFeedSQL("f")+`)
				AND NOT EXISTS (SELECT 1 FROM folders c WHERE c.parent_id = ?1)`, id).Scan(&empty); err != nil {
				return err
			}
			if !empty {
				continue
			}
			names, err := store.FolderNames(ctx, tx, id)
			if err != nil {
				return err
			}
			res.FoldersEmptied = append(res.FoldersEmptied, Path(names))
		}
		if moreInvalid > 0 {
			res.InvalidAttrs = append(res.InvalidAttrs, fmt.Sprintf("and %d more", moreInvalid))
		}
		for _, p := range order {
			switch {
			case len(p.dropped) == 0:
				if p.again {
					res.FeedsListedTwice++
				}
			case len(res.MembershipsDropped) < maxDroppedFeeds:
				res.MembershipsDropped = append(res.MembershipsDropped, Dropped{shortURL(p.url), shortPath(p.folder), shortPaths(p.dropped), p.more})
			default:
				res.MembershipsDroppedMore++
			}
		}
		return nil
	})
	if err != nil {
		return Result{}, err
	}
	return res, nil
}

// The report of feeds listed in several folders is bounded, so a hostile file (one feed repeated under
// thousands of folders with long names) cannot make it huge: each path is cut, each feed lists its first
// distinct other folders, and the report names a limited number of feeds (MembershipsDroppedMore counts the rest).
// Variables so a test can shrink them.
var (
	maxDroppedPaths = 20
	maxDroppedFeeds = 1000
	// maxReportedFolders bounds each of folders_refused and folders_merged_case; the *_more counts hold the rest.
	maxReportedFolders = 1000
	// maxReportedAttrs bounds invalid_attrs: each line repeats the address of its feed.
	maxReportedAttrs = 1000
)

// shortPath is a folder path as a report lists it, cut like an address.
func shortPath(chain []string) string { return shortURL(Path(chain)) }

func shortPaths(chains [][]string) []string {
	out := make([]string, len(chains))
	for i, c := range chains {
		out[i] = shortPath(c)
	}
	return out
}

// chainKey is an unambiguous map key for a folder chain (a name may hold any character).
func chainKey(chain []string) string {
	var b strings.Builder
	for _, s := range chain {
		b.WriteString(strconv.Itoa(len(s)))
		b.WriteByte(':')
		b.WriteString(s)
	}
	return b.String()
}

// skipReason says why an outline's address was not imported, in words for an import (the store's reasons ask a
// person adding one feed to type another address).
func skipReason(err error) string {
	if bad, ok := errors.AsType[*store.InvalidURLError](err); ok {
		switch bad.Kind {
		case store.URLUserinfo:
			return "the address holds a user name or password; take them out of the address in the file, import it again, then open Edit feed and type them under Advanced"
		case store.URLTooLong:
			return feedurl.TooLongMessage
		case store.URLHostTooLong:
			return feedurl.HostTooLongMessage
		}
	}
	return "not a web address (it must start with http:// or https://)"
}

// shortURL is an address as a report lists it: an overlong one is cut, so a hostile file cannot make the report huge.
func shortURL(s string) string {
	const keep = 200
	if len(s) <= keep {
		return s
	}
	cut := keep
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut] + "…"
}

// httpURLOrEmpty keeps only absolute http(s) URLs (htmlUrl is rendered as a link) up to feedurl.MaxLen.
func httpURLOrEmpty(s string) string {
	u, err := url.Parse(strings.TrimSpace(s))
	if err != nil || !feedurl.IsHTTP(u) {
		return ""
	}
	out := u.String() // the stored form, the one the length limit counts (as for a feed address)
	if len(out) > feedurl.MaxLen {
		return ""
	}
	return out
}

func nullStr(s string) any {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	return s
}

func nullStrP(s *string) any {
	if s == nil {
		return nil
	}
	return *s
}

func nullInt(p *int) any {
	if p == nil {
		return nil
	}
	return *p
}

func b2i(p *bool) int {
	if p != nil && *p {
		return 1
	}
	return 0
}
