package greader

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"

	"github.com/WPTK/kipple/internal/sanitize"
	"github.com/WPTK/kipple/internal/store"
)

func (a *API) registerStreams() {
	a.routes["stream/items/ids"] = route{h: (*call).streamItemIDs}
	a.routes["stream/items/contents"] = route{h: (*call).streamItemContents}
	a.routes["stream/contents"] = route{h: (*call).streamContents, prefix: true}
}

const (
	// contentCap is the per-item content limit (design §6.6), cut UTF-8-safely.
	contentCap = 500_000
	// maxContentIDs is the number of i= ids honoured per contents request.
	maxContentIDs = 1000
)

func (c *call) jsonStart() *bufio.Writer {
	c.w.Header().Set("Content-Type", "application/json; charset=utf-8")
	c.w.WriteHeader(http.StatusOK)
	return bufio.NewWriterSize(c.w, 32<<10)
}

// streamItemIDs is GET stream/items/ids: itemRefs as decimal id strings and a
// string continuation, omitted on the last page. Rows are written as they are read.
func (c *call) streamItemIDs() {
	f, page, err := c.streamReq(maxIDsN)
	if err != nil {
		c.serverError("resolve stream", err)
		return
	}

	var bw *bufio.Writer
	first := true
	last, more, err := c.a.db.StreamIDs(c.r.Context(), f, page, func(id int64) error {
		if bw == nil {
			bw = c.jsonStart()
			_, _ = bw.WriteString(`{"itemRefs":[`)
		}
		if !first {
			_ = bw.WriteByte(',')
		}
		first = false
		_, _ = bw.WriteString(`{"id":"`)
		_, _ = bw.WriteString(FormatDecimal(id))
		_, err := bw.WriteString(`"}`)
		return err
	})
	if err != nil {
		if bw == nil {
			c.serverError("stream ids", err)
			return
		}
		// Truncated response; the client retries. A write that failed because the client went away is a dropped request too.
		store.LogFailure(c.a.log, slog.LevelError, "greader: stream ids aborted", errors.Join(err, c.r.Context().Err()))
		return
	}
	if bw == nil {
		bw = c.jsonStart()
		_, _ = bw.WriteString(`{"itemRefs":[`)
	}
	_, _ = bw.WriteString(`]`)
	if more {
		_, _ = bw.WriteString(`,"continuation":"` + FormatDecimal(last) + `"`)
	}
	_, _ = bw.WriteString(`}`)
	_ = bw.Flush()
}

// streamItemContents is POST stream/items/contents (GET tolerated).
func (c *call) streamItemContents() {
	ids := c.parseItemIDs(c.p.All("i"))
	if len(ids) > maxContentIDs {
		c.a.log.Warn("greader: contents id list truncated", "ids", len(ids), "kept", maxContentIDs, "ua", c.r.UserAgent())
		ids = ids[:maxContentIDs]
	}
	c.warnNoIDs(len(ids))
	c.writeContents(stateReadingList, "", ids, c.p.Get("r") == "o")
}

// streamContents is GET stream/contents[/<stream>] for Reader API
// clients: the ids filter with n capped at 1000, then the contents.
func (c *call) streamContents() {
	f, page, err := c.streamReq(maxContentsN)
	if err != nil {
		c.serverError("resolve stream", err)
		return
	}
	var ids []int64
	last, more, err := c.a.db.StreamIDs(c.r.Context(), f, page, func(id int64) error {
		ids = append(ids, id)
		return nil
	})
	if err != nil {
		c.serverError("stream contents", err)
		return
	}
	cont := ""
	if more {
		cont = FormatDecimal(last)
	}
	sid, _ := c.streamID()
	if strings.TrimSpace(sid) == "" {
		sid = stateReadingList
	}
	c.writeContents(sid, cont, ids, page.Asc)
}

// writeContents streams the envelope and one item at a time (the full item
// slice is never built).
func (c *call) writeContents(streamID, continuation string, ids []int64, asc bool) {
	var bw *bufio.Writer
	begin := func() {
		bw = c.jsonStart()
		_, _ = bw.WriteString(`{"id":`)
		_, _ = bw.Write(marshal(streamID))
		_, _ = bw.WriteString(`,"updated":` + strconv.FormatInt(c.a.now().Unix(), 10))
		if continuation != "" {
			_, _ = bw.WriteString(`,"continuation":"` + continuation + `"`)
		}
		_, _ = bw.WriteString(`,"items":[`)
	}
	first := true
	var scratch bytes.Buffer // reused for every item of the response
	err := c.a.db.StreamItems(c.r.Context(), ids, asc, c.a.holdCut(), func(r *store.ContentRow) error {
		if bw == nil {
			begin()
		}
		if !first {
			_ = bw.WriteByte(',')
		}
		first = false
		return writeItem(bw, &scratch, r)
	})
	if err != nil {
		if bw == nil {
			c.serverError("stream contents", err)
			return
		}
		c.a.log.LogAttrs(c.r.Context(), slog.LevelError, "greader: contents aborted", slog.Any("err", err))
		return
	}
	if bw == nil {
		begin()
	}
	_, _ = bw.WriteString(`]}`)
	_ = bw.Flush()
}

type hrefJSON struct {
	Href string `json:"href"`
}

type altJSON struct {
	Href string `json:"href"`
	Type string `json:"type"`
}

type summaryJSON struct {
	Direction string `json:"direction"`
	Content   string `json:"content"`
}

type originJSON struct {
	StreamID string `json:"streamId"`
	Title    string `json:"title"`
	HTMLURL  string `json:"htmlUrl"`
}

type enclosureJSON struct {
	Href   string `json:"href"`
	URL    string `json:"url"`
	Type   string `json:"type"`
	Length int64  `json:"length"`
}

// An item (design §6.6) is written in three parts so its article is encoded once and written twice,
// as summary and as content: the fields before them (itemHead), the article (summaryJSON), and the
// fields after them (itemTail). The bytes are those of one object with the fields in this order:
// id, crawlTimeMsec, timestampUsec, published, updated, title, author, canonical, alternate, summary,
// content, categories, origin, enclosure. Strings are never null; summary, content, categories and
// origin are always present (strict client decoders need them).
type itemHead struct {
	ID            string     `json:"id"`
	CrawlTimeMsec string     `json:"crawlTimeMsec"`
	TimestampUsec string     `json:"timestampUsec"`
	Published     int64      `json:"published"`
	Updated       int64      `json:"updated"`
	Title         string     `json:"title"`
	Author        string     `json:"author"`
	Canonical     []hrefJSON `json:"canonical"`
	Alternate     []altJSON  `json:"alternate"`
}

type itemTail struct {
	Categories []string        `json:"categories"`
	Origin     originJSON      `json:"origin"`
	Enclosure  []enclosureJSON `json:"enclosure,omitempty"`
}

// writeItem writes one item to bw. scratch is reused between items, so a response holds one
// encoded article at a time, whatever its size.
func writeItem(bw *bufio.Writer, scratch *bytes.Buffer, r *store.ContentRow) error {
	head, body, tail := itemParts(r)
	enc := func(v any) []byte {
		scratch.Reset()
		e := json.NewEncoder(scratch)
		e.SetEscapeHTML(false)
		if err := e.Encode(v); err != nil {
			return nil
		}
		return bytes.TrimRight(scratch.Bytes(), "\n")
	}
	h := enc(head)
	if len(h) < 2 {
		return errors.New("greader: encode item")
	}
	_, _ = bw.Write(h[:len(h)-1]) // without its closing brace
	b := enc(body)
	_, _ = bw.WriteString(`,"summary":`)
	_, _ = bw.Write(b)
	_, _ = bw.WriteString(`,"content":`)
	_, _ = bw.Write(b)
	t := enc(tail)
	if len(t) < 2 {
		return errors.New("greader: encode item")
	}
	_ = bw.WriteByte(',')
	_, err := bw.Write(t[1:]) // without its opening brace
	return err
}

func itemParts(r *store.ContentRow) (itemHead, summaryJSON, itemTail) {
	content := r.HTML
	if r.UseFulltext && r.FulltextHTML.Valid {
		content = r.FulltextHTML.String
	}
	updated := r.Published
	if r.Updated.Valid {
		updated = r.Updated.Int64
	}
	cats := []string{stateReadingList}
	if r.Folder != "" { // an archived item is in no folder (its feed is not a subscription)
		cats = append(cats, labelPrefix+r.Folder)
	}
	if r.Read {
		cats = append(cats, stateRead)
	}
	if r.Starred {
		cats = append(cats, stateStarred)
	}
	title := r.OriginTitle
	if title == "" {
		title = r.FeedTitle
	}
	// The article goes in both summary and content: clients read one or the other (the Google
	// Reader API set content for full articles, summary for excerpts). Under gzip the second copy of
	// an article up to about 32 KB (the compression window) costs almost nothing; a longer one, such
	// as a full-text extraction, about doubles on the wire (docs/performance.md).
	body := summaryJSON{Direction: "ltr", Content: truncateUTF8(content, contentCap)}
	return itemHead{
		ID:            FormatLongID(r.ID),
		CrawlTimeMsec: strconv.FormatInt(r.ID/1000, 10),
		TimestampUsec: strconv.FormatInt(r.ID, 10),
		Published:     r.Published,
		Updated:       updated,
		Title:         r.Title,
		Author:        r.Author,
		Canonical:     []hrefJSON{{Href: webAddress(r.URL)}},
		Alternate:     []altJSON{{Href: webAddress(r.URL), Type: "text/html"}},
	}, body, itemTail{
		Categories: cats,
		Origin:     originJSON{StreamID: feedID(r.FeedID), Title: title, HTMLURL: webAddress(r.SiteURL)},
		Enclosure:  parseEnclosures(r.Enclosures),
	}
}

// truncateUTF8 cuts s to at most max bytes without splitting a rune, a tag or a character reference. s is sanitizer
// output, where a literal '<' only opens a tag and a literal '>' only closes one (text and attribute values are
// escaped), so a '<' after the last '>' means the cut fell inside a tag: the cut moves back to that '<'. An '&'
// after the last ';' and the last '>' is a reference the cut would end inside: the cut moves back to it.
func truncateUTF8(s string, max int) string {
	out, _ := sanitize.CutHTML(s, max)
	return out
}

// parseEnclosures converts item_content.enclosures_json ([{url,type,length}],
// length a string) to the Reader shape; nil when there are none.
func parseEnclosures(raw string) []enclosureJSON {
	if raw == "" {
		return nil
	}
	var in []struct {
		URL    string `json:"url"`
		Type   string `json:"type"`
		Length string `json:"length"`
	}
	if err := json.Unmarshal([]byte(raw), &in); err != nil || len(in) == 0 {
		return nil
	}
	out := make([]enclosureJSON, 0, len(in))
	for _, e := range in {
		n, _ := strconv.ParseInt(e.Length, 10, 64)
		if a := webAddress(e.URL); a != "" {
			out = append(out, enclosureJSON{Href: a, URL: a, Type: e.Type, Length: n})
		}
	}
	return out
}

// webAddress is s when it is an http or https address, as the fetch stores them, and "" otherwise: a restored library can
// hold others.
func webAddress(s string) string {
	if a := strings.ToLower(s[:min(len(s), len("https://"))]); strings.HasPrefix(a, "http://") || a == "https://" {
		return s
	}
	return ""
}

// parseItemIDs parses i= values in any accepted id form, skipping the rest
// (unparseable non-empty values are logged at DEBUG).
func (c *call) parseItemIDs(values []string) []int64 {
	ids := make([]int64, 0, len(values))
	for _, v := range values {
		if id, ok := ParseItemID(v); ok {
			ids = append(ids, id)
		} else if strings.TrimSpace(v) != "" {
			c.a.log.Debug("greader: skipping unparseable item id", "value", logCut(v))
		}
	}
	return ids
}
