package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/WPTK/kipple/internal/filter"
)

// Retroactive filters (backend-additions-round2 1.5): the dry-run preview and the
// explicit "apply to existing articles" run. Both scan the same candidate set with
// the same evaluation, so the preview count is what an apply then changes.

// ErrFilterNotFound is returned by ApplyFilter for an unknown id.
var ErrFilterNotFound = errors.New("store: no such filter")

const (
	retroPage  = 1000    // ids picked at once, on the reader pool
	retroBytes = 4 << 20 // of the rows they name, loaded at once: up to the one that makes this
	retroBatch = 500     // ids per write transaction of an apply
	// PreviewSample is how many matching items a preview returns as samples.
	PreviewSample = 20
	// unsavedFilterID is the id an unsaved preview rule gets in its set: above every real id.
	unsavedFilterID = int64(1) << 40
)

// ErrFilterChanged is returned by ApplyFilter when the rule it is applying was deleted, disabled or
// edited after the run started: the batch that noticed it writes nothing and the run stops.
var ErrFilterChanged = errors.New("store: filter changed or removed during apply")

var errRetroBudget = errors.New("store: filter scan budget exhausted")

// retroItem is one candidate row.
type retroItem struct {
	id, feedID, folderID          int64
	folders                       []int64 // folderID, then the folders above it
	feedTitle, title, author, url string
	read, starred, muted          bool
	content                       string
	categories                    []string
}

func (it *retroItem) engine() filter.Item {
	return filter.Item{FeedID: it.feedID, FolderIDs: it.folders, FeedTitle: it.feedTitle, Title: it.title,
		Author: it.author, URL: it.url, Content: it.content, Categories: it.categories}
}

// retroCols is what a retroactive scan loads beyond the narrow item columns: the union of what the
// rules it evaluates read, so no rule sees an empty field it would see filled at ingest.
type retroCols struct {
	content    bool
	contentMax int // bytes of content_text: the largest scan limit among the rules reading it
	cats       bool
}

// colsFor is the columns rules read. The engine truncates each field to its own rule's limit, so
// loading the largest one is exact for every rule.
func colsFor(rules []filter.Rule) retroCols {
	var c retroCols
	for _, r := range rules {
		for _, f := range r.Fields {
			switch f {
			case filter.FieldContent:
				c.content = true
				n := filter.MaxTextContentScan
				if r.Kind == filter.KindRegex {
					n = filter.MaxRegexContentScan
				}
				c.contentMax = max(c.contentMax, n)
			case filter.FieldCategory:
				c.cats = true
			}
		}
	}
	return c
}

// retroSQL builds the candidate query for rule r (its scope decides the candidates); cols selects
// the joins it needs.
func retroSQL(r filter.Rule, includeRead bool, cols retroCols) (from, where string, args []any) {
	from = "items i JOIN feeds f ON f.id = i.feed_id"
	if cols.content || cols.cats {
		from += " LEFT JOIN item_content c ON c.item_id = i.id"
	}
	where = "f.disabled_reason IS NOT 'archive'" // archived items never reach ingest, so rules skip them
	switch r.Scope {
	case filter.ScopeFeed:
		where += " AND i.feed_id = ?"
		args = append(args, r.FeedID)
	case filter.ScopeFolder:
		where += " AND f.folder_id IN (" + folderTreeSQL("?") + ")" // a folder rule covers its subfolders
		args = append(args, r.FolderID)
	}
	if !includeRead {
		where += " AND i.read = 0 AND i.starred = 0" // literals, so the partial indexes are usable
	}
	return
}

// retroScan walks the candidates newest first and hands them to onPage, as many at once as make retroBytes. Their ids are
// picked first, retroPage at a time: where SQLite has to sort the candidates, it does so for each pick, and with all that
// is selected. deadline (zero = none) ends the walk between pages and, through the page function's own errRetroBudget,
// inside one.
func (d *DB) retroScan(ctx context.Context, r filter.Rule, rc retroCols, includeRead bool, deadline time.Time, onPage func([]retroItem) error) (truncated bool, err error) {
	from, where, args := retroSQL(r, includeRead, retroCols{})
	pick := "SELECT i.id FROM " + from + " WHERE i.id < ? AND " + where + " ORDER BY i.id DESC LIMIT " + fmt.Sprint(retroPage)
	from, _, _ = retroSQL(r, includeRead, rc)
	// In the order of the ids: SQLite does not reorder a CROSS JOIN.
	load := "SELECT " + retroSelect(rc) + " FROM json_each(?) AS picked CROSS JOIN " + from + " WHERE i.id = picked.value AND " + where
	cursor := maxInt64
	chains := map[int64][]int64{} // folder id -> folderChain, read once per scan
	for {
		if !deadline.IsZero() && time.Now().After(deadline) {
			return true, nil
		}
		ids, err := queryIDs(ctx, d.reader, pick, append([]any{cursor}, args...)...)
		if err != nil {
			return false, err
		}
		last := len(ids) < retroPage
		for len(ids) > 0 {
			if !deadline.IsZero() && time.Now().After(deadline) {
				return true, nil
			}
			page, err := d.retroLoad(ctx, load, rc, ids, args)
			if err != nil {
				return false, err
			}
			cursor = ids[len(ids)-1]
			if len(page) == 0 {
				break // gone since, or no candidates any more
			}
			ids = ids[slices.Index(ids, page[len(page)-1].id)+1:]
			for i := range page {
				chain, ok := chains[page[i].folderID]
				if !ok {
					if chain, err = folderChain(ctx, d.reader, page[i].folderID); err != nil {
						return false, err
					}
					chains[page[i].folderID] = chain
				}
				page[i].folders = chain
			}
			if err := onPage(page); err != nil {
				if errors.Is(err, errRetroBudget) {
					return true, nil
				}
				return false, err
			}
		}
		if last {
			return false, nil
		}
	}
}

// retroLoad reads the first of the rows that ids name, up to the one that makes retroBytes.
func (d *DB) retroLoad(ctx context.Context, load string, rc retroCols, ids []int64, args []any) ([]retroItem, error) {
	js, err := idsJSON(ids)
	if err != nil {
		return nil, err
	}
	rows, err := d.reader.QueryContext(ctx, load, append([]any{js}, args...)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	page := make([]retroItem, 0, len(ids))
	for size := 0; size < retroBytes && rows.Next(); {
		it, err := scanRetroItem(rows, rc)
		if err != nil {
			return nil, err
		}
		page = append(page, it)
		size += len(it.title) + len(it.author) + len(it.url) + len(it.content)
	}
	return page, rows.Err()
}

// retroSelect is the column list scanRetroItem reads, over the joins retroSQL makes for rc. A text is no longer than what
// the engine reads of it: cutSQL counts characters, the engine bytes, and a character is at least a byte.
func retroSelect(rc retroCols) string {
	cols := `i.id, i.feed_id, f.folder_id, ` + feedTitleSQL("f") + `,
		` + cutSQL("i.title", filter.MaxFieldScan) + `, ` + cutSQL("i.author", filter.MaxFieldScan) + `, ` + cutSQL("i.url", filter.MaxFieldScan) + `,
		i.read, i.starred, i.muted_by IS NOT NULL`
	if rc.content {
		cols += ", COALESCE(" + cutSQL("c.content_text", rc.contentMax) + ", '')"
	}
	if rc.cats {
		cols += ", c.categories_json"
	}
	return cols
}

// scanRetroItem reads one row selected with retroSelect(rc); folders is left for the caller.
func scanRetroItem(sc interface{ Scan(...any) error }, rc retroCols) (retroItem, error) {
	var it retroItem
	var read, starred, muted int
	var cats sql.NullString
	dest := []any{&it.id, &it.feedID, &it.folderID, &it.feedTitle, &it.title, &it.author, &it.url, &read, &starred, &muted}
	if rc.content {
		dest = append(dest, &it.content)
	}
	if rc.cats {
		dest = append(dest, &cats)
	}
	if err := sc.Scan(dest...); err != nil {
		return it, err
	}
	it.read, it.starred, it.muted = read == 1, starred == 1, muted == 1
	if cats.Valid {
		it.categories = decodeStrings(cats.String)
	}
	return it, nil
}

// retroSet is the set a retroactive run evaluates, and the columns its scan must load. The saved
// enabled rules with r in place (or added, forced enabled) are validated as one set, so the set-wide
// limits hold. Evaluation then needs only r and the enabled star rules: retroEffect looks at r's own
// match and, for a mute, whether a star rule cancels it (star beats mute); no other rule changes
// either. Every field those rules read is loaded (a saved star rule on content must see the content
// even when r reads only titles).
func (d *DB) retroSet(ctx context.Context, r filter.Rule) (*filter.Set, filter.Rule, retroCols, error) {
	all, err := loadFilters(ctx, d.reader)
	if err != nil {
		return nil, r, retroCols{}, err
	}
	return retroSetOf(all, r)
}

// retroSetOf is retroSet over the saved filters all.
func retroSetOf(all []Filter, r filter.Rule) (*filter.Set, filter.Rule, retroCols, error) {
	if r.ID == 0 {
		r.ID = unsavedFilterID
	}
	r.Enabled = true
	rules := make([]filter.Rule, 0, len(all)+1)
	eval := []filter.Rule{r}
	for _, f := range all {
		if f.ID != r.ID && f.Enabled {
			fr := f.Rule()
			rules = append(rules, fr)
			// A saved star rule that no longer compiles is skipped at ingest, so it is skipped here too.
			if fr.Action == filter.ActionStar && filter.Validate(fr) == nil {
				eval = append(eval, fr)
			}
		}
	}
	rules = append(rules, r)
	if err := validateEdit(rules, len(rules)-1); err != nil {
		return nil, r, retroCols{}, err
	}
	set, err := filter.NewSet(eval)
	if err != nil {
		if se, ok := errors.AsType[*filter.SetError](err); ok {
			return nil, r, retroCols{}, se.Err
		}
		return nil, r, retroCols{}, err
	}
	return set, r, colsFor(eval), nil
}

// Effects of a retroactive rule on one item.
type retroKind int

const (
	effNone retroKind = iota
	effMute
	effRead
	effStar
	effHighlight
)

// retroEffect says what applying r would change on it. A match counts only when its action takes
// effect: a mute never touches a starred item (or one a star rule would star) and mark_read only
// helps an unread one.
func retroEffect(set *filter.Set, r *filter.Rule, it *retroItem) retroKind {
	res := set.Evaluate(it.engine())
	hit := slices.Contains(res.Matched, r.ID)
	if !hit {
		return effNone
	}
	switch r.Action {
	case filter.ActionMute:
		if res.Muted && !it.starred && !it.muted {
			return effMute
		}
	case filter.ActionMarkRead:
		if !it.read {
			return effRead
		}
	case filter.ActionStar:
		if !it.starred {
			return effStar
		}
	case filter.ActionHighlight:
		return effHighlight
	}
	return effNone
}

// PreviewResult is the outcome of a dry run.
type PreviewResult struct {
	Matches   int
	Scanned   int
	Truncated bool
	SampleIDs []int64 // newest first, at most PreviewSample
}

// PreviewFilter counts the existing items rule r would change (see retroEffect), without writing.
// Paging is by keyset on the reader pool, so no read transaction is held open. budget bounds the
// whole scan; a cut-off scan reports Truncated. f may be unsaved (ID 0). Validation failures are
// *filter.Error.
func (d *DB) PreviewFilter(ctx context.Context, f Filter, includeRead bool, budget time.Duration) (PreviewResult, error) {
	if err := checkScopeRefs(ctx, d.reader, f); err != nil {
		return PreviewResult{}, err
	}
	set, r, rc, err := d.retroSet(ctx, f.Rule())
	if err != nil {
		return PreviewResult{}, err
	}
	var out PreviewResult
	deadline := time.Now().Add(budget)
	truncated, err := d.retroScan(ctx, r, rc, includeRead, deadline, func(page []retroItem) error {
		for i := range page {
			it := &page[i]
			// Every item: one item can cost up to filter.MaxRegexCost's worst case, so a check every few
			// dozen items could overrun the budget by seconds.
			if time.Now().After(deadline) {
				return errRetroBudget
			}
			out.Scanned++
			if retroEffect(set, &r, it) != effNone {
				out.Matches++
				if len(out.SampleIDs) < PreviewSample {
					out.SampleIDs = append(out.SampleIDs, it.id)
				}
			}
		}
		return nil
	})
	out.Truncated = truncated
	return out, err
}

// ApplyProgress is reported after each scanned page of an apply.
type ApplyProgress struct {
	Done, Total, Changed int
}

// ApplyBatch is one committed write batch, for the caller to publish.
type ApplyBatch struct {
	Action filter.Action
	Res    StateResult
}

// ApplyResult is the outcome of an apply.
type ApplyResult struct {
	Scanned int
	Changed int
}

// countRetro is the number of items ApplyFilter will scan (an upper bound on the changes).
func (d *DB) countRetro(ctx context.Context, r filter.Rule, includeRead bool) (int, error) {
	from, where, args := retroSQL(r, includeRead, retroCols{})
	var n int
	err := d.reader.QueryRowContext(ctx, "SELECT count(*) FROM "+from+" WHERE "+where, args...).Scan(&n)
	return n, err
}

// RetroTotal validates that filter id can be applied and returns it with its candidate count,
// for the run's start event.
func (d *DB) RetroTotal(ctx context.Context, id int64, includeRead bool) (Filter, int, error) {
	f, ok, err := d.GetFilter(ctx, id)
	if err != nil {
		return f, 0, err
	}
	if !ok {
		return f, 0, ErrFilterNotFound
	}
	if !f.Enabled {
		return f, 0, &filter.Error{Field: "enabled", Message: "enable the filter before applying it"}
	}
	if f.Action == string(filter.ActionHighlight) {
		return f, 0, &filter.Error{Field: "action", Message: "a highlight filter has nothing to apply to stored articles (it is drawn by the client)"}
	}
	n, err := d.countRetro(ctx, f.Rule(), includeRead)
	return f, n, err
}

// ApplyFilter applies saved rule id to the existing items: mute (read + muted_by), mark_read or
// star, in write batches of retroBatch ids behind the commit gate. progress and batch (both
// optional) are called after each page and each committed batch. A rule can only add read, never
// clear it; starred items are never muted; a star clears an existing mute. muted_by is the applied
// rule's id (at ingest it is the lowest matching mute rule, but a retroactive apply is one rule).
func (d *DB) ApplyFilter(ctx context.Context, id int64, includeRead bool, total int, progress func(ApplyProgress), batch func(ApplyBatch)) (ApplyResult, error) {
	f, ok, err := d.GetFilter(ctx, id)
	if err != nil {
		return ApplyResult{}, err
	}
	if !ok {
		return ApplyResult{}, ErrFilterNotFound
	}
	applied := f
	r := f.Rule()
	set, r, rc, err := d.retroSet(ctx, r)
	if err != nil {
		return ApplyResult{}, err
	}
	var out ApplyResult
	_, err = d.retroScan(ctx, r, rc, includeRead, time.Time{}, func(page []retroItem) error {
		var ids []int64
		for i := range page {
			it := &page[i]
			// A cancel (edit, delete, shutdown) or the caller's deadline is noticed at the next item,
			// not after a whole page of evaluations.
			if err := ctx.Err(); err != nil {
				return err
			}
			if retroEffect(set, &r, it) != effNone {
				ids = append(ids, it.id)
			}
		}
		for len(ids) > 0 {
			n := min(len(ids), retroBatch)
			res, err := d.applyBatch(ctx, applied, r, ids[:n])
			if err != nil {
				return err
			}
			ids = ids[n:]
			out.Changed += len(res.Changed)
			if batch != nil && len(res.Changed) > 0 {
				batch(ApplyBatch{Action: r.Action, Res: res})
			}
		}
		out.Scanned += len(page)
		if progress != nil {
			progress(ApplyProgress{Done: out.Scanned, Total: max(total, out.Scanned), Changed: out.Changed})
		}
		return nil
	})
	return out, err
}

// SameRule reports whether two stored filters match and act alike (sameRule), reading an empty field
// list as title only, as the engine does. The API uses it to cancel an apply only on a real change.
func SameRule(a, b Filter) bool {
	normalizeFields(&a)
	normalizeFields(&b)
	return sameRule(a, b)
}

// sameRule reports whether two stored filters are the same rule for matching and acting
// (name, position, hits and timestamps do not matter).
func sameRule(a, b Filter) bool {
	return a.Enabled == b.Enabled && a.Scope == b.Scope && a.Kind == b.Kind && a.Action == b.Action &&
		a.CaseSensitive == b.CaseSensitive && a.WholeWord == b.WholeWord && a.FoldDiacritics == b.FoldDiacritics &&
		a.Invert == b.Invert && slices.Equal(a.Terms, b.Terms) && slices.Equal(a.Fields, b.Fields) &&
		slices.Equal(deref(a.FolderID), deref(b.FolderID)) && slices.Equal(deref(a.FeedID), deref(b.FeedID))
}

func deref(p *int64) []int64 {
	if p == nil {
		return nil
	}
	return []int64{*p}
}

// applyBatch writes one batch. Every UPDATE re-checks the state it expects, so a change made
// between the scan and the write is respected, and the batch first checks, inside its own write
// transaction, that the rule is still stored, enabled and unchanged (ErrFilterChanged otherwise):
// a delete, disable or edit takes the writer like any batch, so nothing is written on behalf of a
// rule after it went away.
func (d *DB) applyBatch(ctx context.Context, applied Filter, r filter.Rule, ids []int64) (StateResult, error) {
	var res StateResult
	now := d.clock.Now().Unix()
	_, err := d.batch(ctx, func(ctx context.Context, tx *sql.Tx) (int64, error) {
		cur, err := scanFilter(tx.QueryRowContext(ctx, "SELECT "+filterCols+" FROM filters WHERE id = ?", applied.ID))
		if errors.Is(err, sql.ErrNoRows) || (err == nil && (!cur.Enabled || !sameRule(applied, cur))) {
			return 0, ErrFilterChanged
		}
		if err != nil {
			return 0, err
		}
		js, err := idsJSON(ids)
		if err != nil {
			return 0, err
		}
		switch r.Action {
		case filter.ActionMute:
			if res.Changed, err = muteItems(ctx, tx, r.ID, now, js); err != nil {
				return 0, err
			}
		case filter.ActionMarkRead:
			if res, err = SetRead(ctx, tx, ids, true, now); err != nil {
				return 0, err
			}
		case filter.ActionStar:
			if res, err = SetStarred(ctx, tx, ids, true, now); err != nil {
				return 0, err
			}
		default:
			return 0, fmt.Errorf("store: cannot apply a %s filter", r.Action)
		}
		if err := countHits(ctx, tx, r.ID, len(res.Changed), now); err != nil {
			return 0, err
		}
		return int64(len(res.Changed)), nil
	})
	return res, err
}

// muteItems mutes the items in js (a JSON array of ids) for rule ruleID: read, with the read state
// before the mute kept in muted_was_read so deleting the rule can put it back. A starred or already
// muted item is left alone. It returns the ids it changed.
func muteItems(ctx context.Context, tx *sql.Tx, ruleID, now int64, js string) ([]int64, error) {
	rows, err := tx.QueryContext(ctx, `UPDATE items SET muted_by = ?1, muted_was_read = read, read_at = CASE WHEN read = 0 THEN ?2 ELSE read_at END,
		state_changed_at = CASE WHEN read = 0 THEN ?2 ELSE state_changed_at END, read = 1
		WHERE id IN (SELECT value FROM json_each(?3)) AND starred = 0 AND muted_by IS NULL RETURNING id, feed_id`, ruleID, now, js)
	if err != nil {
		return nil, err
	}
	return scanIDs(rows)
}

// countHits adds n hits to rule ruleID.
func countHits(ctx context.Context, tx *sql.Tx, ruleID int64, n int, now int64) error {
	if n == 0 {
		return nil
	}
	_, err := tx.ExecContext(ctx, "UPDATE filters SET hits = hits + ?, last_hit_at = ? WHERE id = ?", n, now, ruleID)
	return err
}

// SourceMute says what saving a rule started from an article ("Mute similar...") did to that article.
// Every value but SourceMuted leaves the article as it was; the rule is saved either way.
type SourceMute string

const (
	// SourceMuted: the rule matches the article, which is muted now, exactly as an apply mutes it.
	SourceMuted SourceMute = "muted"
	// SourceNotMute: the rule does not mute (mark read, star or highlight), so saving touches no article.
	SourceNotMute SourceMute = "not_mute"
	// SourceDisabled: the rule is saved turned off, so it mutes nothing yet.
	SourceDisabled SourceMute = "disabled"
	// SourceGone: the article no longer exists (trimmed, or its feed deleted, while the editor was open).
	SourceGone SourceMute = "gone"
	// SourceStarred: the article is starred, and a star beats a mute.
	SourceStarred SourceMute = "starred"
	// SourceArchived: the article's feed is archived, and rules skip archived feeds.
	SourceArchived SourceMute = "archived"
	// SourceNoMatch: the rule as saved does not match the article (the reader changed its words or scope).
	SourceNoMatch SourceMute = "no_match"
	// SourceAlreadyMuted: another rule muted the article already; it stays with that rule.
	SourceAlreadyMuted SourceMute = "already_muted"
	// SourceStarFilter: a star filter matches the article, and a star beats a mute.
	SourceStarFilter SourceMute = "star_filter"
)

// muteSource mutes item sourceID for the just-stored rule f if f is an enabled mute that matches it,
// in the caller's write transaction. all are the other saved filters (for the star rules that cancel
// a mute). The evaluation is retroEffect's and the write is an apply's, so the article is restored by
// the same paths as any muted one.
func muteSource(ctx context.Context, tx *sql.Tx, all []Filter, f Filter, sourceID, now int64) (SourceMute, []int64, error) {
	switch {
	case f.Action != string(filter.ActionMute):
		return SourceNotMute, nil, nil
	case !f.Enabled:
		return SourceDisabled, nil, nil
	}
	var starred, archived bool
	err := tx.QueryRowContext(ctx, `SELECT i.starred, f.disabled_reason IS 'archive' FROM items i JOIN feeds f ON f.id = i.feed_id
		WHERE i.id = ?`, sourceID).Scan(&starred, &archived)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		return SourceGone, nil, nil
	case err != nil:
		return "", nil, err
	case starred:
		return SourceStarred, nil, nil
	case archived:
		return SourceArchived, nil, nil
	}
	set, r, rc, err := retroSetOf(all, f.Rule())
	if err != nil {
		return "", nil, err
	}
	// Global scope: the candidate query applies only what every rule skips; r's own scope is the engine's.
	from, where, args := retroSQL(filter.Rule{Scope: filter.ScopeGlobal}, true, rc)
	it, err := scanRetroItem(tx.QueryRowContext(ctx, "SELECT "+retroSelect(rc)+" FROM "+from+" WHERE "+where+" AND i.id = ?", append(args, sourceID)...), rc)
	if err != nil {
		return "", nil, err // the row was read above in this transaction
	}
	if it.folders, err = folderChain(ctx, tx, it.folderID); err != nil {
		return "", nil, err
	}
	switch {
	case !slices.Contains(set.Evaluate(it.engine()).Matched, r.ID):
		return SourceNoMatch, nil, nil
	case it.muted:
		return SourceAlreadyMuted, nil, nil
	case retroEffect(set, &r, &it) != effMute:
		return SourceStarFilter, nil, nil
	}
	js, err := idsJSON([]int64{sourceID})
	if err != nil {
		return "", nil, err
	}
	changed, err := muteItems(ctx, tx, r.ID, now, js)
	if err != nil {
		return "", nil, err
	}
	return SourceMuted, changed, countHits(ctx, tx, r.ID, len(changed), now)
}

// decodeStrings parses a JSON string array; anything else is no categories.
func decodeStrings(s string) []string {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil
	}
	var out []string
	if err := json.Unmarshal([]byte(s), &out); err != nil {
		return nil
	}
	return out
}
