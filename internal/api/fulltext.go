package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/WPTK/kipple/internal/ftrun"
	"github.com/WPTK/kipple/internal/store"
)

// extractBudget is the most time the page's server has in a synchronous extraction, and the most that the waits for
// others take together (design §7.1, ftrun.Request.Timeout).
const extractBudget = 15 * time.Second

type fulltextResponse struct {
	Mode      *int   `json:"mode"`
	Effective int    `json:"effective"`
	Status    string `json:"status"` // ok | error | skipped
	// The article as GET /api/items/{id} reads it now: the text it shows, that text's length and its full
	// text state. Sent when the web page is that text, and whenever the request stored a choice, so a switch
	// is shown from this answer. Otherwise content_html and reading_minutes are null, word_count is 0 and
	// fulltext is absent.
	ContentHTML    *string         `json:"content_html"`
	WordCount      int64           `json:"word_count"`
	ReadingMinutes *int64          `json:"reading_minutes"`
	Fulltext       *store.Fulltext `json:"fulltext,omitempty"`
	Error          *string         `json:"error"`     // why this attempt failed, with status error
	Showing        string          `json:"showing"`   // feed | web: the text the article shows now
	FeedMode       string          `json:"feed_mode"` // adapt | web | feed
	Source         string          `json:"source"`    // article | feed | setting | adapt
	// Replaced is set when the request changed the feed's choice: what the article and the feed had before.
	Replaced *replacedChoices `json:"replaced,omitempty"`
}

// replacedChoices is an article's own choice and its feed's, as a switch found them.
type replacedChoices struct {
	Mode     *int   `json:"mode"`
	FeedMode string `json:"feed_mode"`
}

// itemFulltext is POST /api/items/{id}/fulltext (design §7.1, §7.5).
//
// mode: 1 or 0 sets items.fulltext_mode, null clears it (follow the feed), an
// omitted field keeps it. feed_mode (adapt, web or feed) sets the choice of the
// article's feed in the same transaction; omitted keeps it. When the effective
// mode is 1 and there is no stored extraction it extracts synchronously; ?refresh=1 forces a new attempt, which
// is also how a failed extraction is retried (a stored failure is reported as
// is, so opening the article does not refetch a page that already failed).
// The exception is a transient failure (timeout, connection error, 5xx, 429)
// last attempted over an hour ago, which the endpoint retries by itself;
// permanent ones (404, 403, not readable) and failures stored without a class
// stay sticky.
func (s *Server) itemFulltext(w http.ResponseWriter, r *http.Request) {
	id, ok := pathItemID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	var body struct {
		Mode     json.RawMessage `json:"mode"`
		FeedMode *string         `json:"feed_mode"`
	}
	if !decodeBody(w, r, &body, true) {
		return
	}
	setMode := false
	var mode *int
	switch strings.TrimSpace(string(body.Mode)) {
	case "":
	case "null":
		setMode = true
	case "1", "0":
		setMode = true
		m := int(strings.TrimSpace(string(body.Mode))[0] - '0')
		mode = &m
	default:
		writeError(w, http.StatusBadRequest, "bad_request")
		return
	}
	choice := store.TextChoice{SetMode: setMode, Mode: mode}
	if body.FeedMode != nil {
		if !isTextMode(*body.FeedMode) {
			writeError(w, http.StatusBadRequest, "bad_request")
			return
		}
		choice.Feed = *body.FeedMode
	}
	refresh := r.URL.Query().Get("refresh") == "1"
	ctx := r.Context()

	chose := choice.SetMode || choice.Feed != ""
	var stored store.TextStored
	if chose {
		var err error
		if stored, err = s.db.SetTextChoice(ctx, id, choice); err != nil {
			s.serverError(w, "fulltext mode", err)
			return
		}
		if !stored.Found {
			writeError(w, http.StatusNotFound, "not_found")
			return
		}
		if stored.Feed != 0 {
			s.publishFeedChanged(stored.Feed)
		}
	}
	it, found, err := s.db.GetFulltextItem(ctx, id)
	if err != nil {
		s.serverError(w, "fulltext", err)
		return
	}
	if !found {
		writeError(w, http.StatusNotFound, "not_found") // includes restore stubs: they have no live row to extract for
		return
	}

	resp := fulltextResponse{Mode: it.Mode, Effective: it.Effective, Status: "skipped"}
	hasGood := it.HasRow && it.HTML != ""
	switch {
	case it.Effective != 1:
	case hasGood && !refresh:
		resp.Status = "ok"
	case it.HasRow && !hasGood && it.Error != "" && !refresh &&
		!store.RetriesTransient(it.ErrorTransient, it.AttemptedAt, s.now().Unix()):
		resp.Status, resp.Error = "error", &it.Error
	default:
		// One run per item across the whole process: the runner extracts, saves
		// and only then publishes the outcome, so an item the ingest pool is
		// extracting right now is joined rather than fetched twice, and the
		// per-host limit covers this fetch too. A joined run whose save was
		// refused (the pool's guard: full text turned off, URL changed) or cut off
		// by shutdown is not usable here, so this request runs its own once. One that gave up waiting is the answer.
		budget := s.opt.ExtractBudget
		if budget <= 0 {
			budget = extractBudget
		}
		var out ftrun.Outcome
		var err error
		for range 2 {
			out, err = s.runner.Run(ctx, ftrun.Request{Item: it, Now: s.now().Unix(), Timeout: budget})
			if out.Joined && (errors.Is(err, ftrun.ErrAborted) || (err == nil && !out.Written && !out.Busy)) {
				continue
			}
			break
		}
		if err != nil {
			if ctx.Err() != nil {
				return // the caller went away while waiting on a shared run
			}
			s.serverError(w, "fulltext save", err)
			return
		}
		if out.Save.Error != "" && !out.Written && !chose {
			// Nothing was stored (the wait for the site or for large feeds took too long), so the article is as it was:
			// answered as an error to retry, so the reader is told rather than shown no change. A request that
			// stored a choice keeps its 200, which carries what the choice now shows.
			w.Header().Set("Retry-After", "5")
			writeErrorMsg(w, http.StatusServiceUnavailable, "busy", out.Save.Error)
			return
		}
		if out.Save.Error == "" {
			resp.Status = "ok"
		} else {
			msg := out.Save.Error
			resp.Status, resp.Error = "error", &msg // a failed refresh keeps the earlier extraction
		}
		// What is shown follows what is stored now.
		if cur, found, err := s.db.GetFulltextItem(ctx, id); err != nil {
			if ctx.Err() != nil {
				return // the caller went away; the run itself was stored
			}
			s.serverError(w, "fulltext", err)
			return
		} else if found {
			it = cur
		}
	}
	resp.Showing, resp.FeedMode, resp.Source = it.Showing, it.FeedMode, it.Source
	if stored.Feed != 0 {
		resp.Replaced = &replacedChoices{Mode: stored.WasMode, FeedMode: stored.WasFeed}
	}
	if chose || it.Showing == store.ShowingWeb {
		det, found, err := s.db.GetItem(ctx, id, s.now().Unix())
		if err != nil {
			if ctx.Err() != nil {
				return // the caller went away; the run itself was stored
			}
			s.serverError(w, "fulltext", err)
			return
		}
		if found {
			s.proxyDetail(ctx, &det)
			resp.ContentHTML, resp.WordCount, resp.ReadingMinutes, resp.Fulltext = &det.ContentHTML, det.WordCount, det.ReadingMinutes, &det.Fulltext
			resp.Mode, resp.Effective = det.Fulltext.Mode, det.Fulltext.Effective
			resp.Showing, resp.FeedMode, resp.Source = det.Fulltext.Showing, det.Fulltext.FeedMode, det.Fulltext.Source
		}
	}
	writeJSON(w, http.StatusOK, resp)
}
