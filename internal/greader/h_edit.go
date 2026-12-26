package greader

import (
	"context"
	"database/sql"
	"slices"
	"strconv"

	"github.com/WPTK/kipple/internal/events"
	"github.com/WPTK/kipple/internal/stats"
	"github.com/WPTK/kipple/internal/store"
)

func (a *API) registerEdit() {
	a.routes["edit-tag"] = route{h: (*call).editTag, post: true}
	a.routes["mark-all-as-read"] = route{h: (*call).markAllAsRead, post: true}
}

// tagOp is one state change requested by an a= or r= value.
type tagOp struct {
	read    *bool // set read state
	starred *bool // set starred state
}

// tagOps maps a= (add) and r= (remove) tag values to state changes (design §6.7).
// Labels, broadcast, like, tracking-* and unknown tags are ignored. Every change runs over all the ids of the
// request inside a write transaction, so of those to the same state only the last is made: at most two in all,
// however many tags a request repeats.
func tagOps(add, remove []string) []tagOp {
	var read, starred *bool
	for _, v := range add {
		switch n, _ := stateName(v); n {
		case "read":
			read = new(true)
		case "kept-unread":
			read = new(false)
		case "starred":
			starred = new(true)
		}
	}
	for _, v := range remove {
		switch n, _ := stateName(v); n {
		case "read":
			read = new(false)
		case "kept-unread":
			read = new(true)
		case "starred":
			starred = new(false)
		}
	}
	var ops []tagOp
	if read != nil {
		ops = append(ops, tagOp{read: read})
	}
	if starred != nil {
		ops = append(ops, tagOp{starred: starred})
	}
	return ops
}

// editTag is POST edit-tag. It is always 200 OK: zero ids, unknown ids, trimmed
// ids and an empty i all succeed (a non-2xx wedges a client's sync queue).
func (c *call) editTag() {
	raw := c.p.All("i")
	if len(raw) > maxEditIDs {
		raw = raw[:maxEditIDs] // process the first maxEditIDs, still 200 (never wedge a client's queue)
	}
	ids := c.parseItemIDs(raw)
	c.warnNoIDs(len(ids))
	ops := tagOps(c.p.All("a"), c.p.All("r"))
	if len(ids) == 0 || len(ops) == 0 {
		c.ok()
		return
	}
	parts := [][]int64{ids}
	if slices.ContainsFunc(ops, func(op tagOp) bool { return op.read != nil && !*op.read || op.starred != nil && *op.starred }) {
		var err error
		if parts, err = c.a.db.RestoreParts(c.r.Context(), ids); err != nil {
			c.serverError("edit-tag", err)
			return
		}
	}
	for _, part := range parts {
		if err := c.edit(part, ops); err != nil {
			c.serverError("edit-tag", err)
			return
		}
	}
	c.ok()
}

// edit makes the changes of an edit-tag to ids in one write transaction and publishes them.
func (c *call) edit(ids []int64, ops []tagOp) error {
	now := c.a.now().Unix()
	type change struct {
		op  tagOp
		res store.StateResult
	}
	var changes []change
	err := c.a.db.WithWrite(c.r.Context(), func(ctx context.Context, tx *sql.Tx) error {
		changes = changes[:0]
		for _, op := range ops {
			var res store.StateResult
			var err error
			switch {
			case op.read != nil:
				res, err = store.SetRead(ctx, tx, ids, *op.read, now)
			case op.starred != nil:
				res, err = store.SetStarred(ctx, tx, ids, *op.starred, now)
			}
			if err != nil {
				return err
			}
			if op.starred != nil && c.a.opt.Stats != nil {
				// one star/unstar row per id RETURNING showed changing (restores included), at most one of each a day
				kind := stats.KindUnstar
				if *op.starred {
					kind = stats.KindStar
				}
				if err := c.a.opt.Stats.RecordStars(tx, kind, stats.ClientAPI, res.Changed); err != nil {
					return err
				}
			}
			changes = append(changes, change{op, res})
		}
		return nil
	})
	if err != nil {
		return err
	}
	for _, ch := range changes {
		if len(ch.res.Changed) == 0 {
			continue
		}
		if len(ch.res.Changed) > events.MaxStateIDs {
			// too big for one event (and for every subscriber's buffer): tell
			// clients to refetch instead of listing thousands of ids
			c.a.publish("resync", map[string]any{})
			continue
		}
		ev := map[string]any{"ids": idStrings(ch.res.Changed), "source": stats.ClientAPI}
		if ch.op.read != nil {
			ev["read"] = *ch.op.read
		}
		if ch.op.starred != nil {
			ev["starred"] = *ch.op.starred
		}
		if len(ch.res.Restored) > 0 {
			ev["restored"] = idStrings(ch.res.Restored)
		}
		c.a.publish("items.state", ev)
	}
	return nil
}

// maxEditIDs caps the item ids processed in one edit-tag request; the rest are ignored.
const maxEditIDs = 10000

func idStrings(ids []int64) []string {
	out := make([]string, len(ids))
	for i, id := range ids {
		out[i] = FormatDecimal(id)
	}
	return out
}

// normalizeTS converts a mark-all-as-read ts to microseconds by digit count
// (design §3): 1-12 digits seconds, 13-15 milliseconds, 16 microseconds, 17 or
// more nanoseconds. ok is false for absent, zero, non-digit or overflowing
// values (and one that rounds to zero microseconds), which fall back to the committed max id.
func normalizeTS(s string) (us int64, ok bool) {
	if !allDigits(s) {
		return 0, false
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n == 0 {
		return 0, false
	}
	switch l := len(s); {
	case l <= 12:
		return n * 1_000_000, true
	case l <= 15:
		return n * 1_000, true
	case l == 16:
		return n, true
	default:
		us = n / 1_000
		return us, us != 0
	}
}

// markAllAsRead is POST mark-all-as-read. It never produces stats and is
// always OK. The unread and kept-unread streams mark like the reading list; the
// read, broadcast and unknown streams are no-ops.
func (c *call) markAllAsRead() {
	ctx := c.r.Context()
	f, err := c.streamFilter()
	if err != nil {
		c.serverError("mark-all-as-read", err)
		return
	}
	// Only unread items are ever marked, so an unread or kept-unread stream is the
	// reading list (or its scope), and the read stream has nothing to mark.
	if f.Empty || slices.Contains(f.Read, 1) {
		c.ok()
		return
	}
	scope := store.MarkScope{FeedID: f.FeedID, FolderID: f.FolderID, Starred: len(f.Starred) > 0, HoldCut: c.a.holdCut(), HoldPending: c.a.db.HoldPending()}
	ts, ok := normalizeTS(c.p.Get("ts"))
	if !ok {
		if ts, err = c.a.db.MaxCommittedID(ctx); err != nil {
			c.serverError("mark-all-as-read", err)
			return
		}
	}
	now := c.a.now().Unix()
	n, err := c.a.db.MarkAllReadBatched(ctx, scope, ts, now)
	if n > 0 {
		c.a.publish("resync", map[string]any{}) // earlier batches stay committed when a later one fails
	}
	if err != nil {
		c.serverError("mark-all-as-read", err)
		return
	}
	c.ok()
}
