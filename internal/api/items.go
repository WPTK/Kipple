package api

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/WPTK/kipple/internal/events"
	"github.com/WPTK/kipple/internal/sanitize"
	"github.com/WPTK/kipple/internal/stats"
	"github.com/WPTK/kipple/internal/store"
)

const (
	maxBodyBytes   = 1 << 20
	maxMarkIDs     = 10000
	maxLedgerIDs   = 20000
	maxIDsQuery    = store.CardMaxLimit
	maxSearchQuery = 1000
	maxStatsBatch  = 200
	statsBodyMax   = 64 << 10
)

// decodeBody reads a JSON body into v. An empty body leaves v untouched and
// counts as success when allowEmpty is set. It writes 400 on failure.
func decodeBody(w http.ResponseWriter, r *http.Request, v any, allowEmpty bool) bool {
	return decodeJSON(w, r, v, maxBodyBytes, allowEmpty)
}

// decodeJSON is decodeBody with its own size limit (the unauthenticated setup
// routes take far less).
func decodeJSON(w http.ResponseWriter, r *http.Request, v any, limit int64, allowEmpty bool) bool {
	err := json.NewDecoder(http.MaxBytesReader(w, r.Body, limit)).Decode(v)
	if err == nil || (allowEmpty && errors.Is(err, io.EOF)) {
		return true
	}
	writeError(w, http.StatusBadRequest, "bad_request")
	return false
}

// parseID parses a decimal id given as a JSON string or number.
func parseID(raw json.RawMessage) (int64, bool) {
	s := strings.Trim(strings.TrimSpace(string(raw)), `"`)
	id, err := strconv.ParseInt(s, 10, 64)
	return id, err == nil && id > 0
}

func pathItemID(r *http.Request) (int64, bool) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	return id, err == nil && id > 0
}

func idStrings(ids []int64) []string {
	out := make([]string, len(ids))
	for i, id := range ids {
		out[i] = strconv.FormatInt(id, 10)
	}
	return out
}

// client is the stats attribution: pwa when the app says so, else web.
func client(r *http.Request) string {
	if r.Header.Get("X-Kipple-Client") == "pwa" {
		return "pwa"
	}
	return "web"
}

// ---- GET /api/items ----

func (s *Server) listItems(w http.ResponseWriter, r *http.Request) {
	qv := r.URL.Query()
	search := qv.Get("q")
	var q store.CardQuery
	switch qv.Get("order") {
	case "", "date":
	case "oldest":
		q.Oldest = true
	case "rank":
		q.Rank = true
	default:
		writeError(w, http.StatusBadRequest, "bad_request")
		return
	}
	if len(search) > maxSearchQuery || (q.Rank && strings.TrimSpace(search) == "") {
		writeError(w, http.StatusBadRequest, "bad_request")
		return
	}
	q.Query = searchText(search)
	q.Typing = qv.Get("typing") == "1"
	// include=content returns each item as GET /api/items/{id} does (content_html, fulltext, feed), so a
	// client can store a page for offline reading in one request. It is capped at maxContentItems a page.
	withContent := false
	switch qv.Get("include") {
	case "":
	case "content":
		withContent = true
		q.Limit = maxContentItems // a larger limit below is refused, a smaller one kept (0 means this default)
	default:
		writeError(w, http.StatusBadRequest, "bad_request")
		return
	}
	if v := qv.Get("ids"); v != "" {
		for p := range strings.SplitSeq(v, ",") {
			id, err := strconv.ParseInt(strings.TrimSpace(p), 10, 64)
			if err != nil || id <= 0 || len(q.IDs) >= maxIDsQuery || (withContent && len(q.IDs) >= maxContentItems) {
				writeError(w, http.StatusBadRequest, "bad_request")
				return
			}
			q.IDs = append(q.IDs, id)
		}
	} else {
		q.View = qv.Get("view")
		switch q.View {
		case "":
			q.View = "unread"
			if q.Query != "" {
				q.View = "all" // a search spans read items unless the client narrows it
			}
		case "unread", "all", "starred", "muted":
		default:
			writeError(w, http.StatusBadRequest, "bad_request")
			return
		}
		var errMin, errMax error
		if v := qv.Get("min_minutes"); v != "" {
			q.MinMinutes, errMin = strconv.Atoi(v)
		}
		if v := qv.Get("max_minutes"); v != "" {
			q.MaxMinutes, errMax = strconv.Atoi(v)
		}
		if v := qv.Get("unknown_length"); v != "" {
			if v != "1" {
				writeError(w, http.StatusBadRequest, "bad_request")
				return
			}
			q.UnknownLength = true
		}
		if errMin != nil || errMax != nil || !validMinutes(q.MinMinutes, q.MaxMinutes, q.UnknownLength) {
			writeError(w, http.StatusBadRequest, "bad_request")
			return
		}
		// after keeps what arrived after that item: the New page's lists. Only the unread list takes it.
		if v := qv.Get("after"); v != "" {
			id, err := strconv.ParseInt(v, 10, 64)
			if err != nil || id < 0 || q.View != "unread" || q.Query != "" {
				writeError(w, http.StatusBadRequest, "bad_request")
				return
			}
			q.AfterID = id
		}
		var err1, err2, err3 error
		if v := qv.Get("feed"); v != "" {
			q.FeedID, err1 = strconv.ParseInt(v, 10, 64)
		}
		if v := qv.Get("folder"); v != "" {
			q.FolderID, err2 = strconv.ParseInt(v, 10, 64)
		}
		if v := qv.Get("limit"); v != "" {
			q.Limit, err3 = strconv.Atoi(v)
		}
		if withContent && err3 == nil && q.Limit > maxContentItems {
			writeError(w, http.StatusBadRequest, "bad_request")
			return
		}
		if withContent && err3 == nil && q.Limit == 0 {
			q.Limit = maxContentItems
		}
		if err1 != nil || err2 != nil || err3 != nil || (q.FeedID != 0 && q.FolderID != 0) || q.Limit < 0 {
			writeError(w, http.StatusBadRequest, "bad_request")
			return
		}
		if v := qv.Get("cursor"); v != "" {
			c, err := store.ParseCursor(v)
			if err != nil {
				writeErrorMsg(w, http.StatusBadRequest, "bad_cursor", "That page marker is not valid any more. Start the list again.")
				return
			}
			if c.ByRank != q.Rank || c.Asc != q.Oldest {
				// cursor from another ordering (or the old relevance form): the client restarts the list
				writeErrorMsg(w, http.StatusBadRequest, "bad_cursor", "That page marker belongs to another ordering. Start the list again.")
				return
			}
			q.Cursor = &c
		}
	}
	// as_of is read before the list so every item the page shows has an id at or
	// below it; the client sends it back as mark-read max_id (design §7.1).
	asOf, err := s.db.MaxCommittedID(r.Context())
	if err != nil {
		s.serverError(w, "list items", err)
		return
	}
	cards, next, fallback, err := s.db.ListCardsFB(r.Context(), q)
	if errors.Is(err, store.ErrSearchTooBroad) {
		writeErrorMsg(w, http.StatusUnprocessableEntity, "search_too_broad", "That search matches too much. Add a longer or more specific word.")
		return
	}
	if err != nil {
		s.serverError(w, "list items", err)
		return
	}
	if !withContent { // content mode returns details, which proxyDetail rewrites itself
		s.proxyCards(r.Context(), cards)
	}
	var cur any
	if next != nil {
		cur = next.Encode()
	}
	var out any = cards
	if withContent {
		full := make([]store.ItemDetail, 0, len(cards))
		now := s.now().Unix()
		opts := map[int64]sanitize.ServeOptions{} // one set of serve options per feed, not per item
		size, used := 0, 0                        // content bytes in full; cards consumed (kept or gone)
		for _, c := range cards {
			det, found, err := s.db.GetItem(r.Context(), c.ID, now)
			if err != nil {
				s.serverError(w, "list items", err)
				return
			}
			if !found { // gone between the two reads (a trimmed item inside the restore window still answers, as a stub)
				used++
				continue
			}
			opt, ok := opts[det.FeedID]
			if !ok {
				opt = s.serveOptions(r.Context(), det.FeedID)
				opts[det.FeedID] = opt
			}
			applyServeOptions(&det, opt)
			if len(full) > 0 && size+len(det.ContentHTML) > maxContentBytes {
				break // the page is full: this item starts the next one
			}
			size += len(det.ContentHTML)
			full = append(full, det)
			used++
		}
		out = full
		if used < len(cards) && len(q.IDs) == 0 {
			// Cut at the byte bound: the continuation starts after the last card consumed, even one that
			// is gone (it still marks the position). A relevance list's cursor also carries the card's
			// rank, which the list returned with the card, so no second query runs.
			last := cards[used-1]
			cur = store.Cursor{SortAt: last.SortAt, ID: last.ID, Rank: last.Rank, ByRank: q.Rank, Asc: q.Oldest, Fallback: fallback}.Encode()
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": out, "next_cursor": cur, "as_of": strconv.FormatInt(asOf, 10), "fallback": fallback})
}

// searchText is the search text as sent, or "" when it is blank. Trailing spaces are kept: with
// typing=1 a text that does not end in a space makes its last word a prefix (design §2.4).
func searchText(s string) string {
	if strings.TrimSpace(s) == "" {
		return ""
	}
	return strings.TrimLeftFunc(s, unicode.IsSpace)
}

// ---- GET /api/items/{id} ----

// getItem is prefetch-safe: it never records a stat.
func (s *Server) getItem(w http.ResponseWriter, r *http.Request) {
	id, ok := pathItemID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	det, found, err := s.db.GetItem(r.Context(), id, s.now().Unix())
	if err != nil {
		s.serverError(w, "get item", err)
		return
	}
	if !found {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	s.proxyDetail(r.Context(), &det)
	writeJSON(w, http.StatusOK, det)
}

// ---- POST /api/items/{id}/open ----

func (s *Server) openItem(w http.ResponseWriter, r *http.Request) {
	id, ok := pathItemID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	var body struct {
		Via string `json:"via"`
	}
	if !decodeBody(w, r, &body, true) {
		return
	}
	switch body.Via {
	case "", "tap", "key", "nav":
	default:
		writeError(w, http.StatusBadRequest, "bad_request")
		return
	}
	now := s.now().Unix()
	if known, err := s.db.ItemKnown(r.Context(), id, now); err != nil {
		s.serverError(w, "open item", err)
		return
	} else if !known {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	key := stats.NewSessionKey()
	var res store.StateResult
	err := s.db.WithWrite(r.Context(), func(ctx context.Context, tx *sql.Tx) error {
		var err error
		if res, err = store.SetRead(ctx, tx, []int64{id}, true, now); err != nil {
			return err
		}
		err = s.rec.Record(tx, stats.Event{Kind: stats.KindOpen, Client: client(r), ItemID: id, SessionKey: key})
		if errors.Is(err, stats.ErrDropped) {
			return nil
		}
		return err
	})
	if err != nil {
		s.serverError(w, "open item", err)
		return
	}
	s.publishState(res, map[string]any{"read": true})
	det, found, err := s.db.GetItem(r.Context(), id, now)
	if err != nil {
		s.serverError(w, "open item", err)
		return
	}
	if !found {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	s.proxyDetail(r.Context(), &det)
	writeJSON(w, http.StatusOK, map[string]any{"session_key": key, "item": det})
}

// ---- PUT /api/items/{id}/star ----

// maxStarAge is how far back a queued star's `at` may reach (seconds). maxContentItems is the page
// cap of GET /api/items?include=content.
const (
	maxStarAge      = 30 * 86400
	maxContentItems = 50
	// maxContentBytes bounds the article bytes of one include=content page. A page of ordinary
	// articles is far below it; a page of very large ones is cut short and its next_cursor continues
	// the list. The first item is always sent, however large.
	maxContentBytes = 8 << 20
)

func (s *Server) starItem(w http.ResponseWriter, r *http.Request) {
	id, ok := pathItemID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	var body struct {
		Starred *bool `json:"starred"`
		// At is when the star happened (unix seconds), sent by a client replaying a change it queued
		// offline. Absent means now; a time ahead of the clock is taken as now, one older than
		// maxStarAge is taken as maxStarAge ago (the star still counts); not positive is a bad request.
		At *int64 `json:"at"`
		// Undo marks the web app's undo of an unstar: an article muted since is left alone (store.UndoUnstar).
		Undo bool `json:"undo"`
	}
	if !decodeBody(w, r, &body, false) {
		return
	}
	if body.Starred == nil || (body.Undo && !*body.Starred) { // `undo` reverses an unstar only
		writeError(w, http.StatusBadRequest, "bad_request")
		return
	}
	now := s.now().Unix()
	at := now
	if body.At != nil {
		if *body.At <= 0 {
			writeError(w, http.StatusBadRequest, "bad_request")
			return
		}
		at = max(min(*body.At, now), now-maxStarAge) // a queue that waited longer still lands, stamped 30 days back
	}
	if known, err := s.db.ItemKnown(r.Context(), id, now); err != nil {
		s.serverError(w, "star item", err)
		return
	} else if !known {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	kind := stats.KindUnstar
	if *body.Starred {
		kind = stats.KindStar
	}
	var res store.StateResult
	err := s.db.WithWrite(r.Context(), func(ctx context.Context, tx *sql.Tx) error {
		var err error
		if body.Undo {
			res, err = store.UndoUnstar(ctx, tx, []int64{id}, at, now)
		} else {
			res, err = store.SetStarredAt(ctx, tx, []int64{id}, *body.Starred, at, now)
		}
		if err != nil {
			return err
		}
		for _, cid := range res.Changed { // only when RETURNING shows a change
			err := s.rec.Record(tx, stats.Event{Kind: kind, Client: client(r), ItemID: cid})
			if err != nil && !errors.Is(err, stats.ErrDropped) {
				return err
			}
		}
		return nil
	})
	if err != nil {
		s.serverError(w, "star item", err)
		return
	}
	s.publishState(res, map[string]any{"starred": *body.Starred})
	out := map[string]any{"starred": *body.Starred, "restored": len(res.Restored) > 0}
	if body.Undo {
		out["kept"] = len(res.Kept) > 0 // the undo left it unstarred: muted or trimmed since
	}
	writeJSON(w, http.StatusOK, out)
}

// ---- POST /api/items/mark-read ----

type markReadRequest struct {
	IDs   []json.RawMessage `json:"ids"`
	Scope *struct {
		FeedID   json.RawMessage `json:"feed_id"`
		FolderID json.RawMessage `json:"folder_id"`
		All      bool            `json:"all"`
		View     string          `json:"view"`
		Q        string          `json:"q"`
		Fallback *bool           `json:"fallback"`
		MinMin   int             `json:"min_minutes"`
		MaxMin   int             `json:"max_minutes"`
		// UnknownLength limits the mark to articles with no extracted text; never with min_minutes or max_minutes.
		UnknownLength bool `json:"unknown_length"`
		// AfterID limits the mark to articles that arrived after this item (the New page).
		AfterID json.RawMessage `json:"after_id"`
	} `json:"scope"`
	Bound *struct {
		Order  string `json:"order"`
		Side   string `json:"side"`
		Anchor *struct {
			SortAt *int64          `json:"sort_at"`
			ID     json.RawMessage `json:"id"`
		} `json:"anchor"`
		Inclusive bool `json:"inclusive"`
	} `json:"bound"`
	MaxID     json.RawMessage   `json:"max_id"`
	LedgerIDs []json.RawMessage `json:"ledger_ids"`
	Read      *bool             `json:"read"`
	Reason    string            `json:"reason"`
	// Undo marks the web app's undo of a mark read (by id, read:false): an article muted since is left alone.
	Undo bool `json:"undo"`
}

// markRead never receives the Recorder: read-state changes are not stats
// (design §7.2, §8).
func (s *Server) markRead(w http.ResponseWriter, r *http.Request) {
	var req markReadRequest
	if !decodeBody(w, r, &req, false) {
		return
	}
	bad := func() { writeError(w, http.StatusBadRequest, "bad_request") }
	switch req.Reason {
	case "", "swipe", "key", "scroll", "bulk":
	default:
		bad()
		return
	}
	if req.Read == nil || (req.IDs != nil) == (req.Scope != nil) || (req.Bound != nil && req.Scope == nil) || (req.Undo && (*req.Read || req.Scope != nil)) {
		bad()
		return
	}
	read := *req.Read
	now := s.now().Unix()

	var scope store.MarkScope
	var filter store.MarkFilter
	var ids, ledger []int64
	var maxID int64
	if req.Scope != nil {
		sc := req.Scope
		targets := 0
		if len(sc.FeedID) > 0 && string(sc.FeedID) != "null" {
			targets++
			var ok bool
			if scope.FeedID, ok = parseID(sc.FeedID); !ok {
				bad()
				return
			}
		}
		if len(sc.FolderID) > 0 && string(sc.FolderID) != "null" {
			targets++
			var ok bool
			if scope.FolderTreeID, ok = parseID(sc.FolderID); !ok {
				bad()
				return
			}
		}
		if sc.All {
			targets++
		}
		switch sc.View {
		case "", "unread", "all":
		case "starred":
			scope.Starred = true
		case "muted":
			scope.Muted = true
		default:
			bad()
			return
		}
		filter.Query = searchText(sc.Q)
		filter.Unread = sc.View == "unread"
		filter.Fallback = sc.Fallback
		filter.MinMinutes, filter.MaxMinutes, filter.UnknownLength = sc.MinMin, sc.MaxMin, sc.UnknownLength
		if len(sc.Q) > maxSearchQuery || !validMinutes(sc.MinMin, sc.MaxMin, sc.UnknownLength) {
			bad()
			return
		}
		if len(sc.AfterID) > 0 && string(sc.AfterID) != "null" {
			var err error // 0 is the mark before the page was ever left: everything is after it
			if filter.AfterID, err = strconv.ParseInt(strings.Trim(strings.TrimSpace(string(sc.AfterID)), `"`), 10, 64); err != nil || filter.AfterID < 0 || sc.View != "unread" || filter.Query != "" {
				bad()
				return
			}
		}
		if req.Bound != nil {
			if req.Bound.Anchor == nil {
				bad()
				return
			}
			b, ok := parseBound(req.Bound.Order, req.Bound.Side, req.Bound.Anchor.SortAt, req.Bound.Anchor.ID, req.Bound.Inclusive)
			if !ok {
				bad()
				return
			}
			filter.Bound = &b
		}
		if targets != 1 || !read { // scope marks read only; mark-unread is by id
			bad()
			return
		}
		if len(req.MaxID) > 0 && string(req.MaxID) != "null" {
			var ok bool
			if maxID, ok = parseID(req.MaxID); !ok {
				bad()
				return
			}
		} else {
			var err error
			if maxID, err = s.db.MaxCommittedID(r.Context()); err != nil {
				s.serverError(w, "mark-read", err)
				return
			}
		}
	} else {
		if len(req.IDs) > maxMarkIDs {
			bad()
			return
		}
		for _, raw := range req.IDs {
			id, ok := parseID(raw)
			if !ok {
				bad()
				return
			}
			ids = append(ids, id)
		}
		if len(req.LedgerIDs) > maxLedgerIDs || (len(req.LedgerIDs) > 0 && read) {
			bad()
			return
		}
		for _, raw := range req.LedgerIDs {
			id, ok := parseID(raw)
			if !ok {
				bad()
				return
			}
			ledger = append(ledger, id)
		}
	}

	if req.Scope != nil {
		n, long, err := s.db.MarkLongScope(r.Context(), scope, filter, maxID, now, maxMarkIDs, maxLedgerIDs)
		if long {
			s.log.Debug("api: mark-read", "reason", req.Reason, "read", read, "changed", n)
			if s.opt.Hub != nil {
				s.opt.Hub.Publish("resync", map[string]any{}) // also when a later batch failed: the earlier ones stay marked
			}
			s.noteCounts()
		}
		if err != nil {
			s.serverError(w, "mark-read", err)
			return
		}
		if long {
			writeJSON(w, http.StatusOK, map[string]any{"changed": []string{}, "restored": []string{}, "ledger_ids": []string{}, "count": n, "undoable": false})
			return
		}
	}
	var res store.StateResult
	err := s.db.WithWrite(r.Context(), func(ctx context.Context, tx *sql.Tx) error {
		var err error
		if req.Scope != nil {
			res, err = store.MarkScopeRead(ctx, tx, scope, filter, maxID, now)
		} else {
			if req.Undo {
				res, err = store.UndoMarkRead(ctx, tx, ids, now)
			} else {
				res, err = store.SetRead(ctx, tx, ids, read, now)
			}
			if err == nil {
				res.LedgerRead, err = store.UnreadLedger(ctx, tx, ledger)
			}
		}
		return err
	})
	if err != nil {
		s.serverError(w, "mark-read", err)
		return
	}
	s.log.Debug("api: mark-read", "reason", req.Reason, "read", read, "changed", len(res.Changed))
	s.publishState(res, map[string]any{"read": read})
	// Above the cap the ids are withheld: the client resyncs and offers no undo.
	changed, ledgerIDs, undoable := res.Changed, res.LedgerRead, len(res.Changed) <= maxMarkIDs && len(res.LedgerRead) <= maxLedgerIDs
	if !undoable {
		changed, ledgerIDs = nil, nil
	}
	out := map[string]any{"changed": idStrings(nonNil(changed)), "restored": idStrings(nonNil(res.Restored)), "ledger_ids": idStrings(nonNil(ledgerIDs)), "count": len(res.Changed), "undoable": undoable}
	if req.Undo {
		out["kept"] = idStrings(nonNil(res.Kept)) // left read (muted or trimmed since): the client shows them so
	}
	writeJSON(w, http.StatusOK, out)
}

// ---- POST /api/items/unmute ----

// unmuteItems is the Muted list's Restore: it un-mutes the ids and puts back the read state each had
// before the mute (an article read before it was muted stays read). Body {ids}; answers {changed,
// made_unread}, the un-muted ids and those of them that are unread again.
func (s *Server) unmuteItems(w http.ResponseWriter, r *http.Request) {
	var req struct {
		IDs []json.RawMessage `json:"ids"`
	}
	if !decodeBody(w, r, &req, false) {
		return
	}
	if len(req.IDs) == 0 || len(req.IDs) > maxMarkIDs {
		writeError(w, http.StatusBadRequest, "bad_request")
		return
	}
	ids := make([]int64, 0, len(req.IDs))
	for _, raw := range req.IDs {
		id, ok := parseID(raw)
		if !ok {
			writeError(w, http.StatusBadRequest, "bad_request")
			return
		}
		ids = append(ids, id)
	}
	res, err := s.db.RestoreMuted(r.Context(), ids)
	if err != nil {
		s.serverError(w, "unmute", err)
		return
	}
	s.publishState(res, map[string]any{"muted": false})
	if len(res.MadeUnread) > 0 {
		s.publishState(store.StateResult{Changed: res.MadeUnread}, map[string]any{"read": false})
	}
	writeJSON(w, http.StatusOK, map[string]any{"changed": idStrings(nonNil(res.Changed)), "made_unread": idStrings(nonNil(res.MadeUnread))})
}

func nonNil(ids []int64) []int64 {
	if ids == nil {
		return []int64{}
	}
	return ids
}

func (s *Server) serverError(w http.ResponseWriter, what string, err error) {
	if errors.Is(err, store.ErrMaintenance) {
		// A search index rebuild owns the writer for up to 45 s: a temporary answer the client retries.
		s.log.Info("api: "+what+": deferred by maintenance", "err", err)
		w.Header().Set("Retry-After", strconv.Itoa(int(store.MaintenanceRetryAfter/time.Second)))
		writeError(w, http.StatusServiceUnavailable, "maintenance")
		return
	}
	if errors.Is(err, store.ErrStatsTooMany) {
		writeErrorMsg(w, http.StatusUnprocessableEntity, "range_too_big", "There is too much in this range to add up at once. Pick a shorter one.")
		return
	}
	if errors.Is(err, store.ErrOvertaken) {
		writeError(w, http.StatusUnauthorized, "auth") // the password, mode or session it rests on was replaced meanwhile
		return
	}
	store.LogFailure(s.log, slog.LevelError, "api: "+what, err)
	writeError(w, http.StatusInternalServerError, "internal")
}

// ---- SSE ----

// publishState sends items.state (or resync when too many ids) and schedules a
// counts event. extra carries read/starred.
func (s *Server) publishState(res store.StateResult, extra map[string]any) {
	if len(res.Changed) == 0 {
		return
	}
	if s.opt.Hub != nil {
		if len(res.Changed) > events.MaxStateIDs {
			s.opt.Hub.Publish("resync", map[string]any{})
		} else {
			ev := map[string]any{"ids": idStrings(res.Changed), "source": "web"}
			maps.Copy(ev, extra)
			if len(res.Restored) > 0 {
				ev["restored"] = idStrings(res.Restored)
			}
			s.opt.Hub.Publish("items.state", ev)
		}
	}
	s.noteCounts()
}

// noteCounts publishes a `counts` event at most once per CountsInterval: the
// first call goes out at once, later ones inside the interval collapse into one
// trailing event.
func (s *Server) noteCounts() {
	if s.opt.Hub == nil {
		return
	}
	s.cmu.Lock()
	if s.ctimer != nil || s.closed {
		s.cmu.Unlock()
		return
	}
	wait := s.opt.CountsInterval - time.Since(s.clast)
	if wait <= 0 {
		s.clast = time.Now()
		s.cmu.Unlock()
		s.publishCounts()
		return
	}
	s.ctimer = time.AfterFunc(wait, func() {
		s.cmu.Lock()
		s.ctimer = nil
		if s.closed {
			s.cmu.Unlock()
			return
		}
		s.clast = time.Now()
		s.cmu.Unlock()
		s.publishCounts()
	})
	s.cmu.Unlock()
}

func (s *Server) publishCounts() {
	s.pubMu.Lock()
	defer s.pubMu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	unread, _, err := s.db.Counts(ctx)
	if err != nil {
		s.log.Error("api: counts", "err", err)
		return
	}
	perFeed, err := s.db.FeedUnreadCounts(ctx)
	if err != nil {
		s.log.Error("api: counts", "err", err)
		return
	}
	feeds := make(map[string]int64, len(perFeed))
	for id, n := range perFeed {
		feeds[strconv.FormatInt(id, 10)] = n
	}
	muted, err := s.db.MutedCount(ctx)
	if err != nil {
		s.log.Error("api: counts", "err", err)
		return
	}
	s.opt.Hub.Publish("counts", map[string]any{"unread_total": unread, "muted": muted, "feeds": feeds})
}

// ---- POST /api/stats/events ----

type statsEventIn struct {
	Kind       string          `json:"kind"`
	ItemID     json.RawMessage `json:"item_id"`
	SessionKey string          `json:"session_key"`
	Value      *float64        `json:"value"`
	EventID    json.RawMessage `json:"event_id"` // 8..64 of [A-Za-z0-9_-]; anything else = absent
}

// statsEvents ingests web-only events. Everything invalid is dropped and the
// answer is 204 regardless (design §8): sendBeacon cannot read it anyway.
func (s *Server) statsEvents(w http.ResponseWriter, r *http.Request) {
	// Off means off: answer before reading the body's contents or opening a write transaction.
	// RecordMany keeps its own check as the backstop for a switch flipped mid-request.
	if on, err := store.StatsEnabled(r.Context(), s.db.Reader()); err != nil {
		s.serverError(w, "stats events", err)
		return
	} else if !on {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, statsBodyMax))
	var in struct {
		// Client is the attribution for a sendBeacon flush, which cannot set X-Kipple-Client: "web" or
		// "pwa"; anything else falls back to the header (and then to web).
		Client json.RawMessage `json:"client"`
		// Each event decodes on its own, so one mistyped field drops that event and no other.
		Events []json.RawMessage `json:"events"`
	}
	if err != nil || json.NewDecoder(bytes.NewReader(raw)).Decode(&in) != nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if len(in.Events) > maxStatsBatch {
		in.Events = in.Events[:maxStatsBatch]
	}
	cl := client(r)
	var inClient string
	_ = json.Unmarshal(in.Client, &inClient)
	if inClient == "web" || inClient == "pwa" {
		cl = inClient
	}
	evs := make([]stats.Event, 0, len(in.Events))
	{
		for _, rawEv := range in.Events {
			var e statsEventIn
			if json.Unmarshal(rawEv, &e) != nil {
				continue // a mistyped field drops this event only
			}
			switch e.Kind {
			case stats.KindReadTime, stats.KindScroll, stats.KindOpenOriginal, stats.KindShare:
			default:
				continue // open, star and unstar have their own endpoints
			}
			id, ok := parseID(e.ItemID)
			if !ok {
				continue
			}
			ev := stats.Event{Kind: e.Kind, Client: cl, ItemID: id, SessionKey: e.SessionKey}
			if e.Value != nil {
				// Clamp before converting: a float beyond int64 converts to an implementation-defined value.
				ev.Value, ev.HasValue = int64(max(-1e15, min(1e15, *e.Value))), true
			}
			var eid string
			if json.Unmarshal(e.EventID, &eid) == nil && stats.ValidEventID(eid) {
				ev.EventID = eid
			}
			evs = append(evs, ev)
		}
	}
	if len(evs) == 0 {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	err = s.db.WithWrite(r.Context(), func(ctx context.Context, tx *sql.Tx) error {
		return s.rec.RecordMany(tx, evs)
	})
	if err != nil {
		s.serverError(w, "stats events", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// Close cancels a pending trailing `counts` event and stops the image proxy's
// thumbnail workers, so no transcode is still writing when the image cache closes.
func (s *Server) Close() {
	s.apply.stop()
	s.apply.wg.Wait()
	s.backups.Close()
	if s.restore != nil {
		s.restore.Close()
	}
	s.imgMu.Lock()
	imgH := s.imgH
	s.imgClosed = true
	s.imgMu.Unlock()
	if imgH != nil {
		imgH.Close()
	}
	s.cmu.Lock()
	defer s.cmu.Unlock()
	s.closed = true
	if s.ctimer != nil {
		s.ctimer.Stop()
		s.ctimer = nil
	}
}

// maxMinutes bounds the reading-time filters to something a person could type.
const maxMinutes = 10000

// unknown (articles with no extracted text) is a length of its own, so it never combines with a range.
func validMinutes(minM, maxM int, unknown bool) bool {
	if unknown && (minM != 0 || maxM != 0) {
		return false
	}
	return minM >= 0 && maxM >= 0 && minM <= maxMinutes && maxM <= maxMinutes && (maxM == 0 || minM <= maxM)
}

// parseBound validates a mark-read bound. Rank order has no above or below, so
// only the two date orders are accepted.
func parseBound(order, side string, sortAt *int64, id json.RawMessage, inclusive bool) (store.Bound, bool) {
	b := store.Bound{Inclusive: inclusive}
	switch order {
	case "date":
	case "oldest":
		b.Oldest = true
	default:
		return b, false
	}
	switch side {
	case "above":
		b.Above = true
	case "below":
	default:
		return b, false
	}
	var ok bool
	if sortAt == nil || *sortAt < 0 {
		return b, false
	}
	b.SortAt = *sortAt
	if b.ID, ok = parseID(id); !ok {
		return b, false
	}
	return b, true
}
