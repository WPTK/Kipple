package store

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"

	"github.com/WPTK/kipple/internal/feedurl"
	"github.com/WPTK/kipple/internal/fetch"
)

// Web UI item reads (design §7.1). All of them run on the reader pool.

const (
	// ExcerptChars is the card excerpt length cap.
	ExcerptChars = 280
	// CardMaxLimit is the largest page a card list returns.
	CardMaxLimit = 100
	// CardDefaultLimit is the page size when the client sends none.
	CardDefaultLimit = 50
	wordsPerMinute   = 230
	minReadingWords  = 100
)

// Card is one item in a list (design §7.1). Ids are strings in JSON.
type Card struct {
	ID             int64   `json:"id,string"`
	FeedID         int64   `json:"feed_id,string"`
	Title          string  `json:"title"`
	URL            string  `json:"url"`
	Author         string  `json:"author"`
	Excerpt        string  `json:"excerpt"`
	Image          *string `json:"image"`
	PublishedAt    int64   `json:"published_at"`
	SortAt         int64   `json:"sort_at"`
	Read           bool    `json:"read"`
	Starred        bool    `json:"starred"`
	WordCount      int64   `json:"word_count"`
	ReadingMinutes *int64  `json:"reading_minutes"`
	Snippet        string  `json:"snippet,omitempty"`
	// OriginTitle is the title of the feed an item was subscribed under when that
	// feed was deleted (starred items live on in the archive feed); Source is what
	// to show as the item's source: COALESCE(origin_title, its feed's title).
	OriginTitle *string `json:"origin_title"`
	Source      string  `json:"source"`
	// MutedBy is the id (a string) of the filter that muted the item, null when it is
	// not muted. MutedByName is that filter's name, null when the filter no longer exists
	// (the item is then "muted by a deleted filter").
	MutedBy     *string `json:"muted_by"`
	MutedByName *string `json:"muted_by_name"`
	// Rank is the card's bm25 value in a relevance-ordered search (lower is better), 0 elsewhere. It is
	// never sent: a caller that cuts a page short builds the continuation Cursor from it.
	Rank float64 `json:"-"`
}

// setMuted fills the muted fields from the raw columns.
func (c *Card) setMuted(by sql.NullInt64, name sql.NullString) {
	if !by.Valid {
		return
	}
	s := strconv.FormatInt(by.Int64, 10)
	c.MutedBy = &s
	if name.Valid {
		c.MutedByName = &name.String
	}
}

// setSource fills Source from the raw origin_title and feed title columns.
func (c *Card) setSource(origin sql.NullString, feedTitle sql.NullString) {
	if origin.Valid && origin.String != "" {
		c.OriginTitle = &origin.String
		c.Source = origin.String
		return
	}
	c.Source = feedTitle.String
}

// readingMinutes is ceil(words/230), nil under 100 words.
func readingMinutes(words int64) *int64 {
	if words < minReadingWords {
		return nil
	}
	m := (words + wordsPerMinute - 1) / wordsPerMinute
	return &m
}

// excerpt collapses whitespace and cuts to ExcerptChars runes, the last being "…" when the text was cut.
func excerpt(text string) string {
	s := strings.Join(strings.Fields(text), " ")
	if r := []rune(s); len(r) > ExcerptChars {
		s = strings.TrimRight(string(r[:ExcerptChars-1]), " ") + "…"
	}
	return s
}

// CardQuery selects a page of cards. View is "unread", "all" (muted items excluded),
// "starred" or "muted" (only muted items).
// IDs, when non-empty, overrides everything else (SSE catch-up).
type CardQuery struct {
	View     string
	FeedID   int64
	FolderID int64 // the folder and its subfolders
	Cursor   *Cursor
	Limit    int
	IDs      []int64
	// Query is raw user search text (turned into a safe FTS5 expression by
	// BuildFTSQuery); Rank orders results by relevance instead of date.
	Query string
	Rank  bool
	// Typing marks a search-as-you-type request: the unfinished last word (text not ending in a
	// space) is also a prefix. Everything else, saved-search counts included, leaves it false.
	Typing bool
	// Oldest lists ascending (sort_at ASC, id ASC) instead of newest first.
	Oldest bool
	// MinMinutes and MaxMinutes (0 = unset) keep items whose reading time
	// (ceil(words/230)) is at least/at most that many minutes. The words are those of the text shown: the
	// extraction's while full text is in effect for the item, else the feed's own text (also when the extraction
	// failed). An item whose shown word count is zero never matches either filter.
	MinMinutes int
	MaxMinutes int
	// UnknownLength keeps only items whose shown word count (counted as for MinMinutes) is zero, which no
	// minutes range matches. It never combines with MinMinutes or MaxMinutes.
	UnknownLength bool
	// AfterID (0 = unset) keeps items with an id above it: what arrived after that item (the New page).
	AfterID int64
}

// ReadingWhere is the SQL for the reading-time filters on column col
// (word_count), or "" when none is set. Minutes m means word_count in
// ((m-1)*230, m*230]; unknown keeps the items with no words at all, the ones
// no minutes range holds. The bounds are numbers worked out here, so they are
// written into the SQL.
func ReadingWhere(col string, minM, maxM int, unknown bool) string {
	if unknown {
		return col + " = 0"
	}
	if minM <= 0 && maxM <= 0 {
		return ""
	}
	// col is named once: it can be an expression that has to read the entry.
	low := int64(max(minM-1, 0)) * wordsPerMinute
	if maxM <= 0 {
		return fmt.Sprintf("%s > %d", col, low)
	}
	return fmt.Sprintf("%s BETWEEN %d AND %d", col, low+1, int64(maxM)*wordsPerMinute)
}

// shownReadingWhere is ReadingWhere on the words of the text shown (shownWordsSQL) for an item (prefix "i." or
// "items."). Saying which text an adapting article shows takes reading its entry, so that is asked only where the
// filter answers differently for the feed's count and the stored page's: where they agree, either text gives the
// same answer.
func shownReadingWhere(prefix string, minM, maxM int, unknown, all bool) string {
	own := ReadingWhere(prefix+"word_count", minM, maxM, unknown)
	if own == "" {
		return ""
	}
	agree := "(" + ReadingWhere("ft.word_count", minM, maxM, unknown) + ") = (" + own + ")"
	return ReadingWhere(shownWordsSQL(prefix, all, agree), minM, maxM, unknown)
}

// keysetOp is the row-value comparison that selects the rows after a cursor.
func keysetOp(oldest bool) string {
	if oldest {
		return ">"
	}
	return "<"
}

func dateOrder(prefix string, oldest bool) string {
	if oldest {
		return prefix + "sort_at ASC, " + prefix + "id ASC"
	}
	return prefix + "sort_at DESC, " + prefix + "id DESC"
}

// Cursor is the keyset position (sort_at, id) of the last card served.
// A relevance cursor (ByRank) keys on (Rank, ID) instead.
type Cursor struct {
	SortAt   int64
	ID       int64
	Rank     float64
	ByRank   bool
	Asc      bool // an oldest-first cursor: (sort_at, id) ascending
	Fallback bool // a search page series that runs in partial-match mode (SearchQuery.FallbackMatch)
}

// rankCursorTag versions the relevance cursor. Schema 5 changed the rank basis (porter stemming,
// title-weighted bm25), so cursors of the old "r<rank>|id" form no longer parse (a 400): their
// numbers would order against the wrong scale.
const rankCursorTag = "s2"

// Encode renders the opaque cursor: base64url of "[a][f]sort_at.id", or
// "s2[f]|<rank>|id" for a relevance cursor ("a" oldest first, "f" fallback mode).
func (c Cursor) Encode() string {
	f := ""
	if c.Fallback {
		f = "f"
	}
	if c.ByRank {
		return base64.RawURLEncoding.EncodeToString([]byte(rankCursorTag + f + "|" + formatRank(c.Rank) + "|" + strconv.FormatInt(c.ID, 10)))
	}
	tag := ""
	if c.Asc {
		tag = "a"
	}
	return base64.RawURLEncoding.EncodeToString([]byte(tag + f + strconv.FormatInt(c.SortAt, 10) + "." + strconv.FormatInt(c.ID, 10)))
}

// ParseCursor is the inverse of Encode.
func ParseCursor(s string) (Cursor, error) {
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return Cursor{}, errors.New("store: bad cursor")
	}
	if rest, isRank := strings.CutPrefix(string(raw), rankCursorTag); isRank {
		rest, fb := strings.CutPrefix(rest, "f")
		rest, ok0 := strings.CutPrefix(rest, "|")
		a, b, ok := strings.Cut(rest, "|")
		rank, err1 := strconv.ParseFloat(a, 64)
		id, err2 := strconv.ParseInt(b, 10, 64)
		if !ok0 || !ok || err1 != nil || err2 != nil || math.IsNaN(rank) || math.IsInf(rank, 0) {
			return Cursor{}, errors.New("store: bad cursor")
		}
		return Cursor{ID: id, Rank: rank, ByRank: true, Fallback: fb}, nil
	}
	body, asc := strings.CutPrefix(string(raw), "a")
	body, fb := strings.CutPrefix(body, "f")
	a, b, ok := strings.Cut(body, ".")
	if !ok {
		return Cursor{}, errors.New("store: bad cursor")
	}
	sortAt, err1 := strconv.ParseInt(a, 10, 64)
	id, err2 := strconv.ParseInt(b, 10, 64)
	if err1 != nil || err2 != nil {
		return Cursor{}, errors.New("store: bad cursor")
	}
	return Cursor{SortAt: sortAt, ID: id, Asc: asc, Fallback: fb}, nil
}

// readWordsSQL is the word count of the text the reader shows for an item (prefix "i." or "items."):
// shownWordsSQL, the same statement GetItem uses to pick content_html. all is fetch.fulltext_all.
func readWordsSQL(prefix string, all bool) string {
	return shownWordsSQL(prefix, all, "")
}

// wordsSQL and AddressSQL are a column as a list may show it. The fetch keeps no longer ones (fetch.MaxWords,
// feedurl.MaxLen), but releases before that stored titles and addresses of megabytes, and a page of those took more
// memory than a small container has. An address that long is not even read.
func wordsSQL(col string) string {
	cut := fmt.Sprintf("substr(%s, 1, %d)", col, fetch.MaxWords-len("…"))
	return fmt.Sprintf("CASE WHEN octet_length(%[1]s) > %[2]d THEN %[3]s || iif(%[3]s = %[1]s, '', '…') ELSE %[1]s END", col, fetch.MaxWords, cut)
}

// cutSQL is a text column, or its first characters, as many as most, when it has more bytes. One that is not cut comes
// whole: SQLite's substr would end it at a NUL character, which releases before 2.0.2 could store.
func cutSQL(col string, most int) string {
	return fmt.Sprintf("CASE WHEN octet_length(%[1]s) > %[2]d THEN substr(%[1]s, 1, %[2]d) ELSE %[1]s END", col, most)
}

func AddressSQL(col string) string {
	return "CASE WHEN " + longAddressSQL(col) + " THEN '' ELSE " + col + " END"
}

// longAddressSQL is true for an address that AddressSQL leaves out.
func longAddressSQL(col string) string {
	return fmt.Sprintf("octet_length(%s) > %d", col, feedurl.MaxLen)
}

func cardCols(all bool) string {
	return `i.id, i.feed_id, ` + wordsSQL("i.title") + `, ` + AddressSQL("i.url") + `, ` + wordsSQL("i.author") + `, substr(COALESCE(c.content_text, ''), 1, 1200), ` + listImageSQL() + `,
	i.published_at, i.sort_at, i.read, i.starred, ` + readWordsSQL("i.", all) + `,
	i.origin_title, (SELECT ` + feedTitleSQL("feeds") + ` FROM feeds WHERE id = i.feed_id),
	i.muted_by, (SELECT name FROM filters WHERE id = i.muted_by)`
}

// scanCard reads the columns of cardCols, and what a query has after them into more.
func scanCard(rows interface{ Scan(...any) error }, more ...any) (Card, error) {
	var c Card
	var text string
	var img, origin, feedTitle, mutedName sql.NullString
	var mutedBy sql.NullInt64
	var read, starred int
	if err := rows.Scan(append([]any{&c.ID, &c.FeedID, &c.Title, &c.URL, &c.Author, &text, &img, &c.PublishedAt, &c.SortAt, &read, &starred, &c.WordCount, &origin, &feedTitle, &mutedBy, &mutedName}, more...)...); err != nil {
		return c, err
	}
	c.setSource(origin, feedTitle)
	c.setMuted(mutedBy, mutedName)
	c.Excerpt = excerpt(text)
	if img.Valid && img.String != "" {
		c.Image = &img.String // raw here; internal/api rewrites it through the image proxy at serve time (design §7.4)
	}
	c.Read, c.Starred = read == 1, starred == 1
	c.ReadingMinutes = readingMinutes(c.WordCount)
	return c, nil
}

// ListCards returns newest-first cards (sort_at DESC, id DESC) and the cursor of
// the next page, or nil when there is none. An ids query returns those cards
// that still exist in items, with no cursor.
func (d *DB) ListCards(ctx context.Context, q CardQuery) ([]Card, *Cursor, error) {
	cards, cur, _, err := d.ListCardsFB(ctx, q)
	return cards, cur, err
}

// ListCardsFB is ListCards plus the search fallback flag: true when a text search found no exact
// match and the cards are partial (prefix/OR) matches instead (design §7.1).
func (d *DB) ListCardsFB(ctx context.Context, q CardQuery) ([]Card, *Cursor, bool, error) {
	if q.Query != "" && len(q.IDs) == 0 {
		limit := q.Limit
		if limit <= 0 {
			limit = CardDefaultLimit
		}
		return d.searchCards(ctx, q, min(limit, CardMaxLimit))
	}
	cards, cur, err := d.listCardsPlain(ctx, q)
	return cards, cur, false, err
}

func (d *DB) listCardsPlain(ctx context.Context, q CardQuery) ([]Card, *Cursor, error) {
	sqlText, args, limit, err := listCardsSQL(q, d.FulltextAll(ctx))
	if err != nil {
		return nil, nil, err
	}
	rows, err := d.reader.QueryContext(ctx, sqlText, args...)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	cards := []Card{}
	for rows.Next() {
		c, err := scanCard(rows)
		if err != nil {
			return nil, nil, err
		}
		cards = append(cards, c)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	if len(cards) > limit {
		cards = cards[:limit]
		if len(q.IDs) == 0 {
			last := cards[len(cards)-1]
			return cards, &Cursor{SortAt: last.SortAt, ID: last.ID, Asc: q.Oldest}, nil
		}
	}
	return cards, nil, nil
}

// listHidesDeleting is the WHERE part that keeps a feed being deleted out of a
// card list or search (items aliased i), as it is out of the counts. The
// Starred view keeps its articles: they normally move to the archive feed when
// the deletion finishes. (A delete asked to remove starred articles too,
// delete_starred, still lists them until its purge reaches them; the mark
// does not record that choice.)
func listHidesDeleting(view string) []string {
	if view == "starred" {
		return nil
	}
	return []string{"i." + notDeletingItemSQL}
}

// listCardsSQL builds the non-search card query and returns the page limit.
func listCardsSQL(q CardQuery, all bool) (string, []any, int, error) {
	var where []string
	var args []any
	limit := q.Limit
	if len(q.IDs) > 0 {
		js, err := json.Marshal(q.IDs)
		if err != nil {
			return "", nil, 0, err
		}
		where = append(where, "i.id IN (SELECT value FROM json_each(?))")
		args = append(args, string(js))
		limit = len(q.IDs)
	} else {
		if limit <= 0 {
			limit = CardDefaultLimit
		}
		limit = min(limit, CardMaxLimit)
		switch q.View {
		case "unread":
			where = append(where, "i.read = 0") // literal, so the partial indexes are usable
		case "starred":
			where = append(where, "i.starred = 1")
		case "all":
			where = append(where, "i.muted_by IS NULL") // muted items live in the Muted view
		case "muted":
			where = append(where, "i.muted_by IS NOT NULL") // idx_items_muted
		}
		where = append(where, listHidesDeleting(q.View)...)
		if q.FeedID != 0 {
			where = append(where, "i.feed_id = ?")
			args = append(args, q.FeedID)
		}
		if q.FolderID != 0 {
			where = append(where, inFolderTreeSQL("i.feed_id", "?"))
			args = append(args, q.FolderID)
		}
		if w := shownReadingWhere("i.", q.MinMinutes, q.MaxMinutes, q.UnknownLength, all); w != "" {
			where = append(where, w)
		}
		if q.AfterID > 0 {
			where = append(where, "i.id > ?")
			args = append(args, q.AfterID)
		}
		if q.Cursor != nil {
			where = append(where, "(i.sort_at, i.id) "+keysetOp(q.Oldest)+" (?, ?)")
			args = append(args, q.Cursor.SortAt, q.Cursor.ID)
		}
	}
	cond := ""
	if len(where) > 0 {
		cond = " WHERE " + strings.Join(where, " AND ")
	}
	order := " ORDER BY " + dateOrder("i.", q.Oldest && len(q.IDs) == 0)
	args = append(args, limit+1)
	if len(q.IDs) > 0 {
		return "SELECT " + cardCols(all) + " FROM items i LEFT JOIN item_content c ON c.item_id = i.id" + cond + order + " LIMIT ?", args, limit, nil
	}
	// A page is a deferred join: the subquery walks the view's index over the narrow items rows
	// alone and picks the page's ids, then only those rows are joined to item_content and the
	// card columns. Joined in one query, a folder view walks each of its feeds and sorts the whole
	// view, building every row's card (item_content snippet, feed title) before the sort keeps a
	// page of them. The outer sort orders at most limit+1 rows.
	return "SELECT " + cardCols(all) + " FROM items i LEFT JOIN item_content c ON c.item_id = i.id WHERE i.id IN (" +
		pageIDsSQL(cond, order) + ")" + order, args, limit, nil
}

// pageIDsSQL is the id pick of a card page (listCardsSQL): the view's WHERE and keyset
// order over items alone, LIMIT ? (the page size plus one).
func pageIDsSQL(cond, order string) string {
	return "SELECT i.id FROM items i" + cond + order + " LIMIT ?"
}

// ItemFeed is the feed summary embedded in an item.
type ItemFeed struct {
	ID      int64  `json:"id,string"`
	Title   string `json:"title"`
	SiteURL string `json:"site_url"`
}

// Fulltext is an item's extraction state (design §7.5).
type Fulltext struct {
	Mode      *int    `json:"mode"`      // items.fulltext_mode: 1, 0 or null (follow the feed)
	Effective int     `json:"effective"` // 1 when the article is to be read as its web page (WantsWebSQL)
	Available bool    `json:"available"` // a successful extraction is stored
	Error     *string `json:"error"`
	Showing   string  `json:"showing"`   // the text in content_html: ShowingFeed or ShowingWeb
	FeedMode  string  `json:"feed_mode"` // the feed's choice: TextAdapt, TextWeb or TextFeed
	Source    string  `json:"source"`    // what decided effective: SourceArticle, SourceFeed, SourceSetting or SourceAdapt
}

// ItemDetail is GET /api/items/{id}. Trimmed is true for a restore stub.
type ItemDetail struct {
	Card
	ContentHTML string          `json:"content_html"`
	Fulltext    Fulltext        `json:"fulltext"`
	Enclosures  json.RawMessage `json:"enclosures"`
	Feed        ItemFeed        `json:"feed"`
	Trimmed     bool            `json:"trimmed"`
}

// GetItem loads an item, or the restore stub of a ledger id trimmed within
// retention.restore_days (older stubs cannot be restored, so they are absent).
// ok is false when neither exists.
func (d *DB) GetItem(ctx context.Context, id, now int64) (det ItemDetail, ok bool, err error) {
	var text string
	var img, enc, ftHTML, ftErr, origin, feedTitle, mutedName sql.NullString
	var mutedBy, ftAt sql.NullInt64
	var read, starred int
	var mode sql.NullInt64
	var ftClass sql.NullString
	var ftEff, ftShows int
	var ftRow sql.NullInt64
	all, clean := d.FulltextAll(ctx), d.htmlOut()
	err = d.reader.QueryRowContext(ctx, `SELECT `+cardCols(all)+`, COALESCE(c.content_html, ''), c.enclosures_json,
			f.id, `+feedTitleSQL("f")+`, `+siteURLSQL("f")+`,
			i.fulltext_mode, `+WantsWebSQL("i.", all)+`, `+showsWebSQL("i.", all)+`, `+FeedTextModeSQL("f")+`, ft.item_id, ft.content_html, ft.error,
			ft.error_class, ft.extracted_at
		FROM items i LEFT JOIN item_content c ON c.item_id = i.id JOIN feeds f ON f.id = i.feed_id
		LEFT JOIN item_fulltext ft ON ft.item_id = i.id WHERE i.id = ?`, id).
		Scan(&det.ID, &det.FeedID, &det.Title, &det.URL, &det.Author, &text, &img, &det.PublishedAt, &det.SortAt, &read, &starred, &det.WordCount, &origin, &feedTitle, &mutedBy, &mutedName,
			&det.ContentHTML, &enc, &det.Feed.ID, &det.Feed.Title, &det.Feed.SiteURL, &mode, &ftEff, &ftShows, &det.Fulltext.FeedMode, &ftRow, &ftHTML, &ftErr,
			&ftClass, &ftAt)
	switch {
	case err == nil:
		det.setSource(origin, feedTitle)
		det.setMuted(mutedBy, mutedName)
		det.Read, det.Starred = read == 1, starred == 1
		det.Fulltext.Effective = ftEff
		if mode.Valid {
			m := int(mode.Int64)
			det.Fulltext.Mode = &m
		}
		det.Fulltext.Available = ftRow.Valid && ftHTML.Valid
		// A transient failure the next request retries is not reported, so opening the article asks again.
		if ftErr.Valid && !RetriesTransient(ftClass.String == "transient", ftAt.Int64, now) {
			det.Fulltext.Error = &ftErr.String
		}
		det.Fulltext.Showing, det.Fulltext.Source = showing(ftShows), textSource(det.Fulltext.Mode, det.Fulltext.FeedMode, all)
		if ftShows == 1 {
			det.ContentHTML = ftHTML.String
		}
		det.ContentHTML = clean(det.ContentHTML)
	case errors.Is(err, sql.ErrNoRows):
		return d.getStub(ctx, id, now)
	default:
		return det, false, err
	}
	det.finish(text, img, enc)
	return det, true, nil
}

func (det *ItemDetail) finish(text string, img, enc sql.NullString) {
	det.Excerpt = excerpt(text)
	if img.Valid && img.String != "" {
		det.Image = &img.String // raw here; internal/api rewrites it (design §7.4)
	}
	det.ReadingMinutes = readingMinutes(det.WordCount)
	det.Enclosures = json.RawMessage("[]")
	if enc.Valid && json.Valid([]byte(enc.String)) {
		det.Enclosures = json.RawMessage(enc.String)
	}
}

func (d *DB) getStub(ctx context.Context, id, now int64) (det ItemDetail, ok bool, err error) {
	cutoff := now - int64(restoreDays(ctx, d.reader))*86400
	var text string
	var img, enc, origin sql.NullString
	var read int
	var mode sql.NullInt64
	all, clean := d.FulltextAll(ctx), d.htmlOut()
	cutShort := cutShortCall("c", "c", "f")
	err = d.reader.QueryRowContext(ctx, `SELECT t.id, t.feed_id, `+wordsSQL("c.title")+`, `+AddressSQL("c.url")+`, `+wordsSQL("c.author")+`, substr(c.content_text, 1, 1200), `+AddressSQL("c.image_url")+`,
			c.published_at, c.sort_at, t.read, c.word_count, c.origin_title, c.content_html, c.enclosures_json,
			f.id, `+feedTitleSQL("f")+`, `+siteURLSQL("f")+`, c.fulltext_mode, `+wantsWebSQL("c.fulltext_mode", "t.feed_id", cutShort, all)+`, `+FeedTextModeSQL("f")+`
		FROM trimmed_items t JOIN trimmed_content c ON c.id = t.id JOIN feeds f ON f.id = t.feed_id
		WHERE t.id = ? AND t.trimmed_at >= ?`, id, cutoff).
		Scan(&det.ID, &det.FeedID, &det.Title, &det.URL, &det.Author, &text, &img, &det.PublishedAt, &det.SortAt, &read, &det.WordCount, &origin,
			&det.ContentHTML, &enc, &det.Feed.ID, &det.Feed.Title, &det.Feed.SiteURL, &mode, &det.Fulltext.Effective, &det.Fulltext.FeedMode)
	if errors.Is(err, sql.ErrNoRows) {
		return det, false, nil
	}
	if err != nil {
		return det, false, err
	}
	det.setSource(origin, sql.NullString{String: det.Feed.Title, Valid: true})
	det.ContentHTML = clean(det.ContentHTML)
	det.Read, det.Trimmed = read == 1, true
	if mode.Valid {
		m := int(mode.Int64)
		det.Fulltext.Mode = &m
	}
	// A stub keeps no extraction: it shows the feed's text.
	det.Fulltext.Showing, det.Fulltext.Source = ShowingFeed, textSource(det.Fulltext.Mode, det.Fulltext.FeedMode, all)
	det.finish(text, img, enc)
	return det, true, nil
}

// ItemKnown reports whether id is an item or a restorable stub.
func (d *DB) ItemKnown(ctx context.Context, id, now int64) (bool, error) {
	var n int
	cutoff := now - int64(restoreDays(ctx, d.reader))*86400
	err := d.reader.QueryRowContext(ctx, `SELECT EXISTS (SELECT 1 FROM items WHERE id = ?1)
		OR EXISTS (SELECT 1 FROM trimmed_items t JOIN trimmed_content c ON c.id = t.id WHERE t.id = ?1 AND t.trimmed_at >= ?2)`, id, cutoff).Scan(&n)
	return n == 1, err
}

// Bound restricts a mark to one side of an anchor in the list's own
// (sort_at, id) order (design §7.1). The anchor is excluded unless Inclusive.
type Bound struct {
	Oldest    bool // the list is oldest-first
	Above     bool // rows shown before the anchor; false = after it
	SortAt    int64
	ID        int64
	Inclusive bool
}

// op is the comparison that selects the bounded rows. In a newest-first list
// "above" means a larger key; oldest-first flips it.
func (b Bound) op() string {
	greater := b.Above != b.Oldest
	switch {
	case greater && b.Inclusive:
		return ">="
	case greater:
		return ">"
	case b.Inclusive:
		return "<="
	}
	return "<"
}

// MarkFilter narrows a scope to what the list behind it showed: search text,
// reading-time limits and an anchor bound. The zero value adds nothing.
type MarkFilter struct {
	Query string
	// Unread is true when the list behind the scope showed the unread view: the search fallback
	// probe then only counts unread rows, exactly as that list did.
	Unread bool
	// Fallback is the list's own answer (its response's fallback flag, echoed by the client as
	// scope.fallback): true marks by the partial-match expression, false by the exact one, with
	// no probe. nil (a client that does not echo it) decides again with a probe inside the
	// mark-read transaction, which can disagree with the list if an exact match arrived in between.
	Fallback   *bool
	MinMinutes int
	MaxMinutes int
	// UnknownLength keeps only items whose shown word count is zero (see CardQuery).
	UnknownLength bool
	Bound         *Bound
	// AfterID (0 = unset) leaves out items with an id at or below it: the New page marks only what arrived after its mark.
	AfterID int64
}

func (f MarkFilter) any() bool {
	return f.Query != "" || f.MinMinutes > 0 || f.MaxMinutes > 0 || f.UnknownLength || f.Bound != nil || f.AfterID > 0
}

// MarkScopeRead marks the unread items inside scope with id <= maxID read and
// returns which ids changed. Without a filter the scope's ledger rows are
// marked read too (design §7.1); a filtered scope never touches the ledger,
// which has no sort_at, text or word count to test. Like the other read-state
// functions it has no stats side effect.
func MarkScopeRead(ctx context.Context, tx *sql.Tx, scope MarkScope, f MarkFilter, maxID, now int64) (StateResult, error) {
	if scope.FolderID != 0 {
		return StateResult{}, errors.New("store: MarkScopeRead takes the web app's FolderTreeID, not a label's FolderID")
	}
	all, err := txFulltextAll(ctx, tx)
	if err != nil {
		return StateResult{}, err
	}
	match, ok, err := markMatch(ctx, tx, scope, f, all)
	if err != nil {
		return StateResult{}, err
	}
	if !ok {
		return StateResult{}, nil // a search with no usable terms matches nothing
	}
	sel, args, feedWhere, base := markSelectSQL(scope, f, maxID, match, false, all)
	rows, err := tx.QueryContext(ctx, sel, args...)
	if err != nil {
		return StateResult{}, err
	}
	ids, err := scanIDs(rows)
	if err != nil {
		return StateResult{}, err
	}
	res, err := SetRead(ctx, tx, ids, true, now)
	if err != nil {
		return res, err
	}
	if !scope.Starred && !scope.Muted && !f.any() {
		lrows, err := tx.QueryContext(ctx, "UPDATE trimmed_items SET read = 1 WHERE read = 0 AND id <= :max"+feedWhere+" AND "+notDeletingItemSQL+" RETURNING id, feed_id", base...)
		if err != nil {
			return res, fmt.Errorf("store: mark scope ledger: %w", err)
		}
		if res.LedgerRead, err = scanIDs(lrows); err != nil {
			return res, fmt.Errorf("store: mark scope ledger: %w", err)
		}
	}
	return res, nil
}

// MarkLongScope does what MarkScopeRead does when that is more than an undo can list: more than maxItems articles or more
// than maxLedger rows of the ledger. One statement over that many would hold the writer until its end, with the old copy of
// every page it changes in memory. So these go in batches, each its own transaction (as MarkAllReadBatched). long is false,
// and nothing is marked, when MarkScopeRead can do it. An error in a later batch leaves the earlier ones marked: n counts
// their articles.
func (d *DB) MarkLongScope(ctx context.Context, scope MarkScope, f MarkFilter, maxID, now int64, maxItems, maxLedger int) (n int, long bool, err error) {
	if scope.FolderID != 0 {
		return 0, false, errors.New("store: MarkLongScope takes the web app's FolderTreeID, not a label's FolderID")
	}
	tx, err := d.reader.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return 0, false, err
	}
	defer func() { _ = tx.Rollback() }()
	all, err := txFulltextAll(ctx, tx)
	if err != nil {
		return 0, false, err
	}
	match, ok, err := markMatch(ctx, tx, scope, f, all)
	if err != nil || !ok {
		return 0, false, err
	}
	items, itemArgs, feedWhere, ledgerArgs := markSelectSQL(scope, f, maxID, match, false, all)
	rows, err := tx.QueryContext(ctx, items, itemArgs...)
	if err != nil {
		return 0, false, err
	}
	ids, err := scanIDs(rows) // all at once: each batch would have to pass every unread article outside the scope again
	if err != nil {
		return 0, false, err
	}
	long = len(ids) > maxItems
	ledger := ""
	if !scope.Starred && !scope.Muted && !f.any() {
		ledger = "SELECT id FROM trimmed_items WHERE read = 0 AND id <= :max" + feedWhere + " AND " + notDeletingItemSQL
		more, err := longer(ctx, tx, ledger, ledgerArgs, maxLedger)
		if err != nil {
			return 0, false, err
		}
		long = long || more
	}
	if !long {
		return 0, false, nil
	}
	_ = tx.Rollback() // no reader stays open while the batches write
	for part := range slices.Chunk(ids, MarkAllBatch) {
		marked, err := d.batch(ctx, func(ctx context.Context, tx *sql.Tx) (int64, error) {
			res, err := SetRead(ctx, tx, part, true, now)
			return int64(len(res.Changed)), err
		})
		if err != nil {
			return n, true, err
		}
		n += int(marked)
	}
	limit := " LIMIT " + strconv.Itoa(MarkAllBatch)
	for more := ledger != ""; more; {
		marked, err := d.batch(ctx, func(ctx context.Context, tx *sql.Tx) (int64, error) {
			res, err := tx.ExecContext(ctx, "UPDATE trimmed_items SET read = 1 WHERE id IN ("+ledger+limit+")", ledgerArgs...)
			if err != nil {
				return 0, err
			}
			return res.RowsAffected()
		})
		if err != nil {
			return n, true, err
		}
		more = marked == MarkAllBatch
	}
	return n, true, nil
}

// longer reports whether a query finds more than n rows.
func longer(ctx context.Context, tx *sql.Tx, query string, args []any, n int) (bool, error) {
	var found int
	err := tx.QueryRowContext(ctx, "SELECT count(*) FROM (SELECT 1 FROM ("+query+") LIMIT "+strconv.Itoa(n+1)+")", args...).Scan(&found)
	return found > n, err
}

// markSelectSQL builds the query that picks the unread ids to mark. base holds
// the arguments the ledger statement shares (max and the feed/folder target).
//
// probe builds the fallback probe instead: the same scope, muted and reading filters and, for an
// unread list, the read = 0 test, but no id bound and no anchor, so it sees what the list saw.
func markSelectSQL(scope MarkScope, f MarkFilter, maxID int64, match string, probe, all bool) (sel string, args []any, feedWhere string, base []any) {
	where := ""
	args = []any{sql.Named("max", maxID)}
	if scope.Starred {
		where = " AND starred = 1"
	} else {
		where = " AND " + notDeletingItemSQL // as the list and search (listHidesDeleting)
	}
	if scope.Muted {
		where += " AND muted_by IS NOT NULL" // muted items are read already: this marks nothing, by invariant
	}
	switch {
	case scope.FeedID != 0:
		feedWhere = " AND feed_id = :feed"
		args = append(args, sql.Named("feed", scope.FeedID))
	case scope.FolderTreeID != 0:
		feedWhere = " AND " + inFolderTreeSQL("feed_id", ":folder")
		args = append(args, sql.Named("folder", scope.FolderTreeID))
	}
	base = append([]any(nil), args...)
	extra := ""
	if match != "" {
		extra += " AND id IN (SELECT rowid FROM items_fts WHERE items_fts MATCH :match)"
		args = append(args, sql.Named("match", match))
	}
	if w := shownReadingWhere("items.", f.MinMinutes, f.MaxMinutes, f.UnknownLength, all); w != "" {
		extra += " AND " + w
	}
	if probe {
		cond := "1 = 1"
		if f.Unread {
			cond = "read = 0"
		}
		if !scope.Muted {
			where += " AND muted_by IS NULL" // the list skips muted items unless it is the muted view
		}
		return "SELECT 1 FROM items WHERE " + cond + where + feedWhere + extra + " LIMIT 1", args, feedWhere, base
	}
	if f.AfterID > 0 {
		extra += " AND id > :after"
		args = append(args, sql.Named("after", f.AfterID))
	}
	if b := f.Bound; b != nil {
		extra += " AND (sort_at, id) " + b.op() + " (:bsort, :bid)"
		args = append(args, sql.Named("bsort", b.SortAt), sql.Named("bid", b.ID))
	}
	return "SELECT id, feed_id FROM items WHERE read = 0 AND id <= :max" + where + feedWhere + extra, args, feedWhere, base
}

// markMatch is the MATCH expression a search scope marks by, chosen exactly as the list behind it
// chose: the exact expression, or the partial-match one when nothing in scope matches exactly.
// match is "" (with ok true) when there is no search text.
func markMatch(ctx context.Context, tx *sql.Tx, scope MarkScope, f MarkFilter, all bool) (match string, ok bool, err error) {
	if f.Query == "" {
		return "", true, nil
	}
	sq := ParseSearch(f.Query, false) // a mark-read scope is never a typing request
	match, ok = sq.Match()
	if !ok {
		return "", false, nil
	}
	fb := sq.FallbackMatch()
	if fb == "" || fb == match {
		return match, true, nil
	}
	if f.Fallback != nil {
		if *f.Fallback {
			return fb, true, nil
		}
		return match, true, nil
	}
	sel, args, _, _ := markSelectSQL(scope, f, 0, match, true, all)
	var one int
	switch err := tx.QueryRowContext(ctx, sel, args...).Scan(&one); {
	case errors.Is(err, sql.ErrNoRows):
		return fb, true, nil
	case err != nil:
		return "", false, fmt.Errorf("store: mark scope probe: %w", err)
	}
	return match, true, nil
}
