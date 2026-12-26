package api

import (
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// tiedFixture seeds a feed whose items share sort_at values in groups of three,
// so every page boundary can fall inside a tie.
func tiedFixture(h *harness, n int) (feed int64, ids []int64) {
	feed = h.addFeed("A", 0)
	for i := range n {
		ids = append(ids, h.addItem(feed, seedItem{SortAt: int64(1000 + i/3)}))
	}
	return feed, ids
}

// pageAll follows next_cursor and returns every id in served order.
func pageAll(t *testing.T, h *harness, c *http.Cookie, query string, limit int) []string {
	t.Helper()
	var got []string
	cursor := ""
	for range 200 {
		path := fmt.Sprintf("/api/items?%s&limit=%d", query, limit)
		if cursor != "" {
			path += "&cursor=" + cursor
		}
		code, body, _ := h.api(c, "GET", path, "")
		require.Equal(t, 200, code)
		got = append(got, itemIDs(t, body)...)
		next, _ := body["next_cursor"].(string)
		if next == "" {
			return got
		}
		cursor = next
	}
	t.Fatal("paging did not terminate")
	return nil
}

func TestListItemsOrderOldestPagination(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	_, ids := tiedFixture(h, 23)
	asc := strs(ids...)
	desc := slices.Clone(asc)
	slices.Reverse(desc)
	for _, limit := range []int{1, 2, 3, 4, 5, 7, 23, 50} {
		require.Equal(t, asc, pageAll(t, h, c, "view=all&order=oldest", limit), "oldest limit=%d", limit)
		require.Equal(t, desc, pageAll(t, h, c, "view=all&order=date", limit), "date limit=%d", limit)
		require.Equal(t, desc, pageAll(t, h, c, "view=all", limit), "default limit=%d", limit)
	}
}

func TestListItemsOldestSearch(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	f := h.addFeed("A", 0)
	var want []int64
	for i := range 9 {
		want = append(want, h.addItem(f, seedItem{Text: "zebra herd", SortAt: int64(500 + i/2)}))
	}
	h.addItem(f, seedItem{Text: "nothing here"})
	require.Equal(t, strs(want...), pageAll(t, h, c, "q=zebra&order=oldest", 2))
	slices.Reverse(want)
	require.Equal(t, strs(want...), pageAll(t, h, c, "q=zebra", 2))
}

func TestListItemsCursorOrderMismatch(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	f := h.addFeed("A", 0)
	for range 6 {
		h.addItem(f, seedItem{Text: "zebra", SortAt: 700})
	}
	cursorOf := func(query string) string {
		code, body, _ := h.api(c, "GET", "/api/items?"+query+"&limit=2", "")
		require.Equal(t, 200, code)
		cur, _ := body["next_cursor"].(string)
		require.NotEmpty(t, cur)
		return cur
	}
	date, oldest, rank := cursorOf("view=all"), cursorOf("view=all&order=oldest"), cursorOf("q=zebra&order=rank")
	require.NotEqual(t, date, oldest)
	for _, tc := range []struct{ name, query, cursor string }{
		{"oldest cursor on date", "view=all", oldest},
		{"date cursor on oldest", "view=all&order=oldest", date},
		{"rank cursor on oldest", "q=zebra&order=oldest", rank},
		{"oldest cursor on rank", "q=zebra&order=rank", oldest},
		{"date cursor on rank", "q=zebra&order=rank", date},
		{"rank cursor on date", "q=zebra", rank},
	} {
		code, out, _ := h.api(c, "GET", "/api/items?"+tc.query+"&cursor="+tc.cursor, "")
		require.Equal(t, 400, code, tc.name)
		require.Equal(t, "bad_cursor", out["error"], tc.name)
	}
	// An old untagged cursor still means date order.
	code, _, _ := h.api(c, "GET", "/api/items?view=all&cursor="+date, "")
	require.Equal(t, 200, code)
	code, _, _ = h.api(c, "GET", "/api/items?view=all&order=sideways", "")
	require.Equal(t, 400, code)
}

func TestListItemsReadingTime(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	f := h.addFeed("A", 0)
	h.addItem(f, seedItem{Words: 0, SortAt: 1}) // no extracted text: matches no reading-time filter
	short := h.addItem(f, seedItem{Words: 50, SortAt: 2})
	one := h.addItem(f, seedItem{Words: 230, SortAt: 3})
	two := h.addItem(f, seedItem{Words: 231, SortAt: 4})
	five := h.addItem(f, seedItem{Words: 1150, SortAt: 5})
	six := h.addItem(f, seedItem{Words: 1151, SortAt: 6})
	list := func(q string) []string {
		code, body, _ := h.api(c, "GET", "/api/items?view=all&order=oldest&"+q, "")
		require.Equal(t, 200, code)
		return itemIDs(t, body)
	}
	require.Equal(t, strs(short, one, two, five), list("max_minutes=5"))
	require.Equal(t, strs(two, five, six), list("min_minutes=2"))
	require.Equal(t, strs(two, five), list("min_minutes=2&max_minutes=5"))
	require.Equal(t, strs(short, one, two, five, six), list("min_minutes=1"))
	require.Equal(t, strs(five), list("min_minutes=5&max_minutes=5"))
	for _, bad := range []string{"min_minutes=x", "max_minutes=-1", "min_minutes=5&max_minutes=2", "min_minutes=-3", "unknown_length=0", "unknown_length=yes", "unknown_length=1&min_minutes=1", "unknown_length=1&max_minutes=5"} {
		code, _, _ := h.api(c, "GET", "/api/items?"+bad, "")
		require.Equal(t, 400, code, bad)
	}
}

// unknown_length is the one list no minutes range can ask for: the articles with no extracted text.
func TestListItemsUnknownLength(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	f := h.addFeed("A", 0)
	none := h.addItem(f, seedItem{Words: 0, SortAt: 1})
	h.addItem(f, seedItem{Words: 50, SortAt: 2})
	h.addItem(f, seedItem{Words: 5000, SortAt: 3})
	none2 := h.addItem(f, seedItem{Words: 0, SortAt: 4})
	code, body, _ := h.api(c, "GET", "/api/items?view=all&order=oldest&unknown_length=1", "")
	require.Equal(t, 200, code)
	require.Equal(t, strs(none, none2), itemIDs(t, body))
	// The four sections partition the articles. The edges are 460 and 461 words (2 and 3 minutes) and 1610 and 1611
	// (7 and 8 minutes): each article lands in exactly one.
	edge := map[int]int64{
		460:  h.addItem(f, seedItem{Words: 460, SortAt: 5}),
		461:  h.addItem(f, seedItem{Words: 461, SortAt: 6}),
		1610: h.addItem(f, seedItem{Words: 1610, SortAt: 7}),
		1611: h.addItem(f, seedItem{Words: 1611, SortAt: 8}),
	}
	buckets := []string{"max_minutes=2", "min_minutes=3&max_minutes=7", "min_minutes=8", "unknown_length=1"}
	seen := map[string]int{}
	inBucket := map[string][]string{}
	for _, q := range buckets {
		code, body, _ := h.api(c, "GET", "/api/items?view=all&"+q, "")
		require.Equal(t, 200, code)
		for _, id := range itemIDs(t, body) {
			seen[id]++
			inBucket[q] = append(inBucket[q], id)
		}
	}
	for id, n := range seen {
		require.Equal(t, 1, n, "article %s is in %d sections", id, n)
	}
	require.Len(t, seen, 8) // every article seeded above
	require.Contains(t, inBucket["max_minutes=2"], strs(edge[460])[0])
	require.Contains(t, inBucket["min_minutes=3&max_minutes=7"], strs(edge[461])[0])
	require.Contains(t, inBucket["min_minutes=3&max_minutes=7"], strs(edge[1610])[0])
	require.Contains(t, inBucket["min_minutes=8"], strs(edge[1611])[0])
}

// A mark-read scope with unknown_length marks only the articles with no extracted text, bound and all.
func TestMarkReadUnknownLength(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	f := h.addFeed("A", 0)
	none := h.addItem(f, seedItem{Words: 0, SortAt: 1})
	h.addItem(f, seedItem{Words: 5000, SortAt: 2})
	none2 := h.addItem(f, seedItem{Words: 0, SortAt: 3})
	none3 := h.addItem(f, seedItem{Words: 0, SortAt: 4})
	mark := func(scope map[string]any, extra map[string]any) (int, map[string]any) {
		req := map[string]any{"scope": scope, "read": true}
		maps.Copy(req, extra)
		code, out, _ := h.api(c, "POST", "/api/items/mark-read", jsonStr(req))
		return code, out
	}
	// Combined with a range it is a 400.
	for _, bad := range []map[string]any{
		{"all": true, "view": "unread", "unknown_length": true, "min_minutes": 3},
		{"all": true, "view": "unread", "unknown_length": true, "max_minutes": 7},
	} {
		code, _ := mark(bad, nil)
		require.Equal(t, 400, code)
	}
	// Below none2 in the newest-first list: the older rows, of which only the unknown-length one is marked.
	code, out := mark(map[string]any{"all": true, "view": "unread", "unknown_length": true},
		map[string]any{"bound": map[string]any{"order": "date", "side": "below", "inclusive": false,
			"anchor": map[string]any{"sort_at": 3, "id": fmt.Sprint(none2)}}})
	require.Equal(t, 200, code)
	require.Equal(t, strs(none), anyStrs(out["changed"]))
	code, out = mark(map[string]any{"all": true, "view": "unread", "unknown_length": true}, nil)
	require.Equal(t, 200, code)
	got := anyStrs(out["changed"])
	slices.Sort(got)
	want := strs(none2, none3)
	slices.Sort(want)
	require.Equal(t, want, got)
	require.Equal(t, 1, h.count("SELECT count(*) FROM items WHERE read = 0"), "the long article stays unread")
}

func TestMarkReadBoundTable(t *testing.T) {
	t.Parallel()
	// The bound must equal "the rows the list shows before/after the anchor",
	// so the expectation is derived by listing in that order and slicing.
	for _, order := range []string{"date", "oldest"} {
		for _, side := range []string{"above", "below"} {
			for _, inclusive := range []bool{false, true} {
				name := fmt.Sprintf("%s/%s/inclusive=%v", order, side, inclusive)
				t.Run(name, func(t *testing.T) {
					h := newHarness(t)
					c := h.login()
					_, ids := tiedFixture(h, 12)
					for _, k := range []int{0, 1, 4, 5, 11} { // ends and tie-group middles
						h.exec("UPDATE items SET read = 0, read_at = NULL")
						code, body, _ := h.api(c, "GET", "/api/items?view=all&limit=100&order="+order, "")
						require.Equal(t, 200, code)
						shown := itemIDs(t, body)
						require.Len(t, shown, len(ids))
						anchor := body["items"].([]any)[k].(map[string]any)
						lo, hi := 0, k // above: rows before the anchor
						if side == "below" {
							lo, hi = k+1, len(shown)
						}
						if inclusive {
							if side == "above" {
								hi++
							} else {
								lo--
							}
						}
						want := slices.Clone(shown[lo:hi])
						slices.Sort(want)
						req := map[string]any{
							"scope": map[string]any{"all": true, "view": "all"}, "read": true,
							"bound": map[string]any{"order": order, "side": side, "inclusive": inclusive,
								"anchor": map[string]any{"sort_at": anchor["sort_at"], "id": anchor["id"]}},
						}
						code, out, _ := h.api(c, "POST", "/api/items/mark-read", jsonStr(req))
						require.Equal(t, 200, code)
						got := anyStrs(out["changed"])
						slices.Sort(got)
						require.Equal(t, want, got, "anchor index %d", k)
						require.Equal(t, len(want), h.count("SELECT count(*) FROM items WHERE read = 1"))
					}
				})
			}
		}
	}
}

func TestMarkReadBoundMaxIDGuard(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	f := h.addFeed("A", 0)
	old1 := h.addItem(f, seedItem{SortAt: 100})
	anchor := h.addItem(f, seedItem{SortAt: 200})
	old2 := h.addItem(f, seedItem{SortAt: 300})
	snapshot := old2
	late := h.addItem(f, seedItem{SortAt: 250}) // arrived after the list loaded, sorts inside the range
	req := func(side string) string {
		return jsonStr(map[string]any{
			"scope": map[string]any{"all": true}, "read": true, "max_id": sid(snapshot),
			"bound": map[string]any{"order": "date", "side": side,
				"anchor": map[string]any{"sort_at": 200, "id": sid(anchor)}},
		})
	}
	code, out, _ := h.api(c, "POST", "/api/items/mark-read", req("above"))
	require.Equal(t, 200, code)
	require.Equal(t, strs(old2), anyStrs(out["changed"]), "the late item sorts inside the range but is never swept")
	code, out, _ = h.api(c, "POST", "/api/items/mark-read", req("below"))
	require.Equal(t, 200, code)
	require.Equal(t, strs(old1), anyStrs(out["changed"]))
	require.Equal(t, 0, h.count("SELECT read FROM items WHERE id = ?", late))
	require.Equal(t, 0, h.count("SELECT read FROM items WHERE id = ?", anchor), "the anchor is excluded")
}

func TestMarkReadBoundScopes(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	fo := h.addFolder("News")
	a, b := h.addFeed("A", 0), h.addFeed("B", fo)
	a1 := h.addItem(a, seedItem{SortAt: 10, Text: "zebra"})
	b1 := h.addItem(b, seedItem{SortAt: 20, Text: "zebra", Starred: true})
	a2 := h.addItem(a, seedItem{SortAt: 30, Text: "zebra", Starred: true})
	b2 := h.addItem(b, seedItem{SortAt: 40, Text: "plain"})
	a3 := h.addItem(a, seedItem{SortAt: 50, Text: "zebra"})
	ledger := h.addItem(a, seedItem{SortAt: 5})
	h.trim(ledger, false, h.clk.Now().Unix())
	bound := func(order, side string, sortAt int64, id int64) map[string]any {
		return map[string]any{"order": order, "side": side, "anchor": map[string]any{"sort_at": sortAt, "id": sid(id)}}
	}
	do := func(scope map[string]any, bd map[string]any) []string {
		h.exec("UPDATE items SET read = 0")
		req := map[string]any{"scope": scope, "read": true}
		if bd != nil {
			req["bound"] = bd
		}
		code, out, _ := h.api(c, "POST", "/api/items/mark-read", jsonStr(req))
		require.Equal(t, 200, code)
		got := anyStrs(out["changed"])
		slices.Sort(got)
		return got
	}
	// Newest first, so "above" the item at 30 is 40 and 50.
	require.Equal(t, strs(b2, a3), do(map[string]any{"all": true}, bound("date", "above", 30, a2)))
	require.Equal(t, strs(a1, b1), do(map[string]any{"all": true}, bound("date", "below", 30, a2)))
	require.Equal(t, strs(a3), do(map[string]any{"feed_id": sid(a)}, bound("date", "above", 30, a2)))
	require.Equal(t, strs(b1), do(map[string]any{"folder_id": fo}, bound("oldest", "above", 40, b2)))
	require.Equal(t, strs(a2), do(map[string]any{"all": true, "view": "starred"}, bound("date", "above", 20, b1)))
	require.Equal(t, strs(a3), do(map[string]any{"all": true, "q": "zebra"}, bound("date", "above", 30, a2)))
	require.Equal(t, strs(a1, b1), do(map[string]any{"all": true, "q": "zebra"}, bound("date", "below", 30, a2)))
	require.Equal(t, strs(a1, b1, a2), do(map[string]any{"all": true, "q": "zebra"}, bound("oldest", "above", 50, a3)))
	require.Equal(t, 0, h.count("SELECT count(*) FROM trimmed_items WHERE read = 1"), "a bounded scope never touches the ledger")
	// A search with no hits marks nothing.
	require.Empty(t, do(map[string]any{"all": true, "q": "nonesuch"}, nil))
	// Unbounded search scope: every hit, still no ledger.
	require.Equal(t, strs(a1, b1, a2, a3), do(map[string]any{"all": true, "q": "zebra"}, nil))
	require.Equal(t, 0, h.count("SELECT count(*) FROM trimmed_items WHERE read = 1"))
	// An unfiltered scope keeps the ledger update.
	do(map[string]any{"all": true}, nil)
	require.Equal(t, 1, h.count("SELECT count(*) FROM trimmed_items WHERE read = 1"))
}

func TestMarkReadBoundReadingTime(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	f := h.addFeed("A", 0)
	a := h.addItem(f, seedItem{SortAt: 10, Words: 100})
	h.addItem(f, seedItem{SortAt: 20, Words: 2000})
	d := h.addItem(f, seedItem{SortAt: 30, Words: 200})
	e := h.addItem(f, seedItem{SortAt: 40, Words: 0})
	body := jsonStr(map[string]any{"read": true, "scope": map[string]any{"all": true, "max_minutes": 5},
		"bound": map[string]any{"order": "date", "side": "above", "anchor": map[string]any{"sort_at": 15, "id": sid(a)}}})
	code, out, _ := h.api(c, "POST", "/api/items/mark-read", body)
	require.Equal(t, 200, code)
	require.Equal(t, strs(d), anyStrs(out["changed"]), "long and text-less items are outside the filter")
	require.Equal(t, 0, h.count("SELECT read FROM items WHERE id = ?", e))
}

func TestMarkReadBoundValidation(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	f := h.addFeed("A", 0)
	id := h.addItem(f, seedItem{})
	anchor := map[string]any{"sort_at": 1, "id": sid(id)}
	ok := map[string]any{"order": "date", "side": "above", "anchor": anchor}
	with := func(k string, v any) map[string]any {
		m := map[string]any{}
		maps.Copy(m, ok)
		m[k] = v
		return m
	}
	all := map[string]any{"all": true}
	for _, tc := range []struct {
		name string
		body map[string]any
	}{
		{"bound without scope", map[string]any{"ids": []string{sid(id)}, "read": true, "bound": ok}},
		{"rank order", map[string]any{"scope": all, "read": true, "bound": with("order", "rank")}},
		{"empty order", map[string]any{"scope": all, "read": true, "bound": with("order", "")}},
		{"bad side", map[string]any{"scope": all, "read": true, "bound": with("side", "beside")}},
		{"no anchor", map[string]any{"scope": all, "read": true, "bound": map[string]any{"order": "date", "side": "above"}}},
		{"anchor id missing", map[string]any{"scope": all, "read": true, "bound": with("anchor", map[string]any{"sort_at": 1})}},
		{"anchor sort_at missing", map[string]any{"scope": all, "read": true, "bound": with("anchor", map[string]any{"id": sid(id)})}},
		{"anchor bad id", map[string]any{"scope": all, "read": true, "bound": with("anchor", map[string]any{"sort_at": 1, "id": "x"})}},
		{"unread with bound", map[string]any{"scope": all, "read": false, "bound": ok}},
		{"unknown view", map[string]any{"scope": map[string]any{"all": true, "view": "archived"}, "read": true}},
		{"bad minutes", map[string]any{"scope": map[string]any{"all": true, "min_minutes": 9, "max_minutes": 2}, "read": true}},
		{"negative minutes", map[string]any{"scope": map[string]any{"all": true, "min_minutes": -1}, "read": true}},
	} {
		code, out, _ := h.api(c, "POST", "/api/items/mark-read", jsonStr(tc.body))
		require.Equal(t, 400, code, tc.name)
		require.Equal(t, "bad_request", out["error"], tc.name)
	}
	require.Equal(t, 0, h.count("SELECT read FROM items WHERE id = ?", id))
}

func TestMarkReadBoundUndoAndEvents(t *testing.T) {
	t.Parallel()
	rec := &countingRecorder{}
	h := newHarness(t, func(o *Options) { o.Stats = rec })
	c := h.login()
	_, ids := tiedFixture(h, 6)
	sub := h.hub.Subscribe(h.hub.LastID())
	defer sub.Close()
	body := jsonStr(map[string]any{"scope": map[string]any{"all": true}, "read": true, "reason": "bulk",
		"bound": map[string]any{"order": "date", "side": "below", "anchor": map[string]any{"sort_at": 1001, "id": sid(ids[3])}}})
	code, out, _ := h.api(c, "POST", "/api/items/mark-read", body)
	require.Equal(t, 200, code)
	changed := anyStrs(out["changed"])
	require.Len(t, changed, 3)
	require.Equal(t, float64(3), out["count"])
	require.Equal(t, true, out["undoable"])
	var types []string
	var stateIDs []string
	for _, ev := range drain(sub, "", 800*time.Millisecond) {
		types = append(types, ev.Type)
		if ev.Type == "items.state" {
			var d struct {
				IDs []string `json:"ids"`
			}
			require.NoError(t, json.Unmarshal(ev.Data, &d))
			stateIDs = d.IDs
		}
	}
	require.Contains(t, types, "items.state")
	require.Contains(t, types, "counts")
	require.ElementsMatch(t, changed, stateIDs)

	// Undo is the existing by-id mark-unread: it restores exactly those ids and writes no stats.
	code, out, _ = h.api(c, "POST", "/api/items/mark-read", jsonStr(map[string]any{"ids": changed, "read": false}))
	require.Equal(t, 200, code)
	require.ElementsMatch(t, changed, anyStrs(out["changed"]))
	require.Equal(t, 0, h.count("SELECT count(*) FROM items WHERE read = 1"))
	require.Equal(t, 0, h.count("SELECT count(*) FROM items WHERE read_at IS NOT NULL"))
	require.Equal(t, 0, h.count("SELECT count(*) FROM stats_events"))
	require.Zero(t, rec.n.Load())
}

// More trimmed articles than an undo can list are marked in batches (store.MarkLongScope).
func TestMarkReadOverALongLedger(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	f, other := h.addFeed("A", 0), h.addFeed("B", 0)
	add := func(feed int64, from, n int) {
		h.exec(fmt.Sprintf(`INSERT INTO trimmed_items (id, feed_id, uid, read, trimmed_at, last_seen_at)
			WITH RECURSIVE n(i) AS (SELECT %d UNION ALL SELECT i + 1 FROM n WHERE i < %d)
			SELECT 1790000000000000 + i, ?, 'l' || i, 0, 1790000000, 1790000000 FROM n`, from, from+n-1), feed)
	}
	const rows, part = maxLedgerIDs + 5, 5_000 // in parts: under the race detector one write of them all is long
	for from := 1; from <= rows; from += part {
		add(f, from, min(part, rows-from+1))
	}
	add(other, rows+1, 3)
	item := h.addItem(f, seedItem{})

	code, out, _ := h.api(c, "POST", "/api/items/mark-read", fmt.Sprintf(`{"scope":{"feed_id":"%d"},"read":true}`, f))
	require.Equal(t, 200, code)
	require.Equal(t, float64(1), out["count"], "the article")
	require.Equal(t, false, out["undoable"])
	require.Empty(t, out["ledger_ids"])
	require.Equal(t, 1, h.count("SELECT read FROM items WHERE id = ?", item))
	require.Equal(t, 0, h.count("SELECT count(*) FROM trimmed_items WHERE read = 0 AND feed_id = ?", f))
	require.Equal(t, 3, h.count("SELECT count(*) FROM trimmed_items WHERE read = 0 AND feed_id = ?", other), "outside the scope")

	// The ledger has a limit of its own: an undo can list more rows than articles.
	h.exec("UPDATE trimmed_items SET read = 0 WHERE id <= ?", 1790000000000000+maxMarkIDs+1)
	code, out, _ = h.api(c, "POST", "/api/items/mark-read", fmt.Sprintf(`{"scope":{"feed_id":"%d"},"read":true}`, f))
	require.Equal(t, 200, code)
	require.Len(t, out["ledger_ids"], maxMarkIDs+1)
}

func TestMarkReadOverCapWithholdsIDs(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	f := h.addFeed("A", 0)
	h.exec(fmt.Sprintf(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < %d)
		INSERT INTO items (id, feed_id, published_at, sort_at, uid, content_hash, text_hash, title)
		SELECT 1790251200000000 + 1000000 * i, ?, 1, i, 'cap' || i, 'c', 't', 'x' FROM n`, maxMarkIDs+5), f)
	sub := h.hub.Subscribe(h.hub.LastID())
	defer sub.Close()
	code, out, _ := h.api(c, "POST", "/api/items/mark-read", `{"scope":{"all":true},"read":true}`)
	require.Equal(t, 200, code)
	require.Equal(t, float64(maxMarkIDs+5), out["count"])
	require.Equal(t, false, out["undoable"])
	require.Empty(t, out["changed"])
	var types []string
	for _, ev := range drain(sub, "", 300*time.Millisecond) {
		types = append(types, ev.Type)
	}
	require.Contains(t, types, "resync")
}
