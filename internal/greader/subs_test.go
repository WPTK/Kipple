package greader

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/events"
	"github.com/WPTK/kipple/internal/reach"
	"github.com/WPTK/kipple/internal/store"
)

func subsOf(t *testing.T, h *harness) []map[string]any {
	t.Helper()
	w := h.get(rd + "subscription/list?output=json")
	require.Equal(t, 200, w.Code)
	var out []map[string]any
	for _, s := range jsonBody(t, w)["subscriptions"].([]any) {
		out = append(out, s.(map[string]any))
	}
	return out
}

func findSub(subs []map[string]any, id string) map[string]any {
	for _, s := range subs {
		if s["id"] == id {
			return s
		}
	}
	return nil
}

func labelsOf(sub map[string]any) []string {
	var out []string
	for _, c := range sub["categories"].([]any) {
		out = append(out, c.(map[string]any)["label"].(string))
	}
	return out
}

func TestSubscriptionListShapeAndETag(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	f1 := h.addFeed("https://a.example/feed.xml", "Alpha", "Comics")
	h.addFeed("https://b.example/rss", "", "")

	w := h.get(rd + "subscription/list?output=json")
	require.Equal(t, 200, w.Code)
	require.Contains(t, w.Header().Get("Content-Type"), "application/json")
	etag := w.Header().Get("ETag")
	require.Regexp(t, `^"[0-9a-f]{16}"$`, etag)
	body := jsonBody(t, w)
	subs := body["subscriptions"].([]any)
	require.Len(t, subs, 2)
	a := findSub(subsOf(t, h), feedID(f1))
	require.Equal(t, "Alpha", a["title"])
	require.Equal(t, "https://a.example/feed.xml", a["url"])
	require.Equal(t, "https://a.example/", a["htmlUrl"])
	require.Equal(t, "", a["iconUrl"], "iconUrl is always present, empty when icon_urls is off")
	require.Equal(t, []string{"Comics"}, labelsOf(a))
	require.Equal(t, "user/-/label/Comics", a["categories"].([]any)[0].(map[string]any)["id"])

	// Conditional GET: match -> 304 empty; W/ prefix tolerated.
	w = h.do(http.MethodGet, base+rd+"subscription/list", "", map[string]string{"If-None-Match": etag})
	require.Equal(t, 304, w.Code)
	require.Empty(t, w.Body.String())
	w = h.do(http.MethodGet, base+rd+"subscription/list", "", map[string]string{"If-None-Match": "W/" + etag})
	require.Equal(t, 304, w.Code)
	w = h.do(http.MethodGet, base+rd+"subscription/list", "", map[string]string{"If-None-Match": `"other"`})
	require.Equal(t, 200, w.Code)
}

// partsWriter records the longest single write of an answer.
type partsWriter struct {
	*httptest.ResponseRecorder
	longest int
}

func (w *partsWriter) Write(b []byte) (int, error) {
	w.longest = max(w.longest, len(b))
	return w.ResponseRecorder.Write(b)
}

// subscription/list names a feed's folder twice, so the list of a large library is written feed by feed, not held whole.
func TestSubscriptionListIsWrittenInParts(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	folder := h.addFolder(strings.Repeat("n", 100))
	require.NoError(t, h.db.WithWrite(context.Background(), func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `INSERT INTO feeds (folder_id, url, url_key, host, title, site_url, next_fetch_at)
			WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < 300)
			SELECT ?1, 'https://f' || i || '.example/', 'f' || i || '.example/', 'f' || i || '.example', 'Feed <' || i || '>' || hex(zeroblob(2000)), '', 4102444800 FROM k`, folder)
		return err
	}))
	r := httptest.NewRequest(http.MethodGet, base+rd+"subscription/list?output=json", nil)
	r.Header.Set("Authorization", "GoogleLogin auth="+h.tok)
	w := &partsWriter{ResponseRecorder: httptest.NewRecorder()}
	h.h.ServeHTTP(w, r)
	require.Equal(t, http.StatusOK, w.Code)
	require.Len(t, jsonBody(t, w.ResponseRecorder)["subscriptions"], 300)
	require.Greater(t, w.Body.Len(), 1_000_000)
	require.Less(t, w.longest, 64<<10, "the longest part of a list of %d bytes", w.Body.Len())
}

func TestTagList(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	h.addFolder("News")
	w := h.get(rd + "tag/list?output=json")
	require.Equal(t, 200, w.Code)
	require.JSONEq(t, `{"tags":[{"id":"user/-/state/com.google/starred"},{"id":"user/-/state/com.google/reading-list"},
		{"id":"user/-/label/Uncategorized","type":"folder"},{"id":"user/-/label/News","type":"folder"}]}`, w.Body.String())
	etag := w.Header().Get("ETag")
	w = h.do(http.MethodGet, base+rd+"tag/list?types=1", "", map[string]string{"If-None-Match": etag})
	require.Equal(t, 304, w.Code)
	h.addFolder("Tech")
	w = h.do(http.MethodGet, base+rd+"tag/list", "", map[string]string{"If-None-Match": etag})
	require.Equal(t, 200, w.Code)
}

func TestQuickAddNewThenOldETagStillGets200WithNewFeed(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	h.addFeed("https://a.example/feed.xml", "Alpha", "")
	etag := h.get(rd + "subscription/list").Header().Get("ETag")

	w := h.post(rd+"subscription/quickadd", "T="+h.tok+"&quickadd="+url.QueryEscape("https://new.example/atom.xml"))
	require.Equal(t, 200, w.Code)
	res := jsonBody(t, w)
	require.EqualValues(t, 1, res["numResults"])
	require.Equal(t, "https://new.example/atom.xml", res["query"])
	require.Equal(t, "https://new.example/atom.xml", res["streamName"], "named by its URL until the first fetch")
	sid := res["streamId"].(string)
	require.Regexp(t, `^feed/\d+$`, sid)
	require.Equal(t, int32(1), h.wakes.Load(), "scheduler woken, no outbound HTTP")

	w = h.do(http.MethodGet, base+rd+"subscription/list", "", map[string]string{"If-None-Match": etag})
	require.Equal(t, 200, w.Code, "old ETag no longer matches")
	require.NotNil(t, findSub(subsOf(t, h), sid))
	require.EqualValues(t, 1, q[int](h, "SELECT enabled FROM feeds WHERE id = ?", strings.TrimPrefix(sid, "feed/")))
	require.Equal(t, h.clk.Now().Unix(), q[int64](h, "SELECT next_fetch_at FROM feeds WHERE id = ?", strings.TrimPrefix(sid, "feed/")))
}

func TestQuickAddIsIdempotentAcrossSchemes(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	id := h.addFeed("https://a.example/feed.xml", "Alpha", "")
	w := h.post(rd+"subscription/quickadd", "T="+h.tok+"&quickadd="+url.QueryEscape("http://a.example/feed.xml"))
	require.Equal(t, 200, w.Code)
	res := jsonBody(t, w)
	require.EqualValues(t, 1, res["numResults"])
	require.Equal(t, feedID(id), res["streamId"])
	require.Equal(t, "Alpha", res["streamName"])
	require.Equal(t, 1, q[int](h, "SELECT count(*) FROM feeds"))
	require.Equal(t, int32(0), h.wakes.Load())

	// A leading feed/ is stripped.
	w = h.post(rd+"subscription/quickadd", "quickadd=feed/https://a.example/feed.xml")
	require.Equal(t, feedID(id), jsonBody(t, w)["streamId"])
}

func TestQuickAddInvalidURL(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	for _, u := range []string{"not a url", "ftp://x.example/feed", "http://127.0.0.1/feed", "http://[::1]/feed", "http://169.254.169.254/latest"} {
		w := h.post(rd+"subscription/quickadd", "quickadd="+url.QueryEscape(u))
		require.Equal(t, 200, w.Code, u)
		res := jsonBody(t, w)
		require.EqualValues(t, 0, res["numResults"], u)
		require.NotEmpty(t, res["error"], u)
	}
	require.Equal(t, 0, q[int](h, "SELECT count(*) FROM feeds"))
}

func TestEditMoveRenameAndDefaultFolder(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	id := h.addFeed("https://a.example/feed.xml", "Alpha", "Old")
	fid := feedID(id)

	// ac=edit with a title and a label that does not exist yet: folder created.
	w := h.post(rd+"subscription/edit", "T="+h.tok+"&ac=edit&s="+fid+"&t=Renamed;Title&a=user/-/label/New")
	require.Equal(t, 200, w.Code)
	require.Equal(t, "OK", w.Body.String())
	s := findSub(subsOf(t, h), fid)
	require.Equal(t, "Renamed;Title", s["title"])
	require.Equal(t, []string{"New"}, labelsOf(s))

	// r= without a= moves to Uncategorized.
	w = h.post(rd+"subscription/edit", "T="+h.tok+"&ac=edit&s="+fid+"&r=user/-/label/New")
	require.Equal(t, "OK", w.Body.String())
	require.Equal(t, []string{"Uncategorized"}, labelsOf(findSub(subsOf(t, h), fid)))

	// a= and r= together (a move between folders).
	h.post(rd+"subscription/edit", "ac=edit&s="+fid+"&r=user/-/label/Old&a=user/-/label/Comics")
	require.Equal(t, []string{"Comics"}, labelsOf(findSub(subsOf(t, h), fid)))

	// Unknown feeds and bad refs still get OK.
	w = h.post(rd+"subscription/edit", "ac=edit&s=feed/9999&t=x")
	require.Equal(t, 200, w.Code)
	require.Equal(t, "OK", w.Body.String())
	w = h.post(rd+"subscription/edit", "ac=bogus&s=zzz")
	require.Equal(t, "OK", w.Body.String())
}

// A batch edit with one title for several feeds renames none of them; one title
// per feed renames each.
func TestBatchEditTitles(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	a := feedID(h.addFeed("https://a.example/feed.xml", "Alpha", "Old"))
	b := feedID(h.addFeed("https://b.example/feed.xml", "Beta", "Old"))
	h.post(rd+"subscription/edit", "T="+h.tok+"&ac=edit&s="+a+"&s="+b+"&t=Foo")
	subs := subsOf(t, h)
	require.Equal(t, "Alpha", findSub(subs, a)["title"])
	require.Equal(t, "Beta", findSub(subs, b)["title"])
	h.post(rd+"subscription/edit", "T="+h.tok+"&ac=edit&s="+a+"&s="+b+"&t=One&t=Two")
	subs = subsOf(t, h)
	require.Equal(t, "One", findSub(subs, a)["title"])
	require.Equal(t, "Two", findSub(subs, b)["title"])

	// Titles pair with the s= values as sent: an unusable s= does not shift its title onto the next feed.
	h.post(rd+"subscription/edit", "T="+h.tok+"&ac=edit&s=bogus&s="+a+"&s="+b+"&t=Skip&t=Uno&t=Dos")
	subs = subsOf(t, h)
	require.Equal(t, "Uno", findSub(subs, a)["title"])
	require.Equal(t, "Dos", findSub(subs, b)["title"])
	// Several titles that do not pair rename nothing, even when only one feed is usable.
	h.post(rd+"subscription/edit", "T="+h.tok+"&ac=edit&s=&s="+a+"&t=X&t=Y&t=Z")
	subs = subsOf(t, h)
	require.Equal(t, "Uno", findSub(subs, a)["title"])
	// So does one title for two s= values, even when only one of them is usable: it may be meant for the other.
	h.post(rd+"subscription/edit", "T="+h.tok+"&ac=edit&s=user/-/label/X&s="+a+"&t=Other")
	subs = subsOf(t, h)
	require.Equal(t, "Uno", findSub(subs, a)["title"])
}

func TestFolderNameWithSemicolonSurvives(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	id := h.addFeed("https://a.example/feed.xml", "Alpha", "")
	// Some clients leave ';' unencoded in a= values.
	h.post(rd+"subscription/edit", "T="+h.tok+"&ac=edit&s="+feedID(id)+"&a=user/-/label/Tech;News,Etc$")
	require.Equal(t, []string{"Tech;News,Etc$"}, labelsOf(findSub(subsOf(t, h), feedID(id))))
	w := h.get(rd + "tag/list")
	require.Contains(t, w.Body.String(), `"user/-/label/Tech;News,Etc$"`)
}

func TestEditSubscribeAndUnsubscribeByURL(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	w := h.post(rd+"subscription/edit", "T="+h.tok+"&ac=subscribe&s=feed/"+url.QueryEscape("https://one.example/rss")+
		"&s=feed/"+url.QueryEscape("https://two.example/rss")+"&t=One&t=Two&a=user/-/label/Reading")
	require.Equal(t, "OK", w.Body.String())
	subs := subsOf(t, h)
	require.Len(t, subs, 2)
	require.Equal(t, "One", subs[0]["title"])
	require.Equal(t, []string{"Reading"}, labelsOf(subs[0]))
	require.Equal(t, int32(2), h.wakes.Load())

	// Subscribing again moves/renames an existing feed only when asked.
	h.post(rd+"subscription/edit", "ac=subscribe&s=feed/"+url.QueryEscape("https://one.example/rss"))
	require.Equal(t, "One", subsOf(t, h)[0]["title"])
	require.Equal(t, int32(2), h.wakes.Load())

	h.post(rd+"subscription/edit", "ac=unsubscribe&s=feed/"+url.QueryEscape("https://one.example/rss"))
	require.Len(t, subsOf(t, h), 1)
}

func TestUnsubscribeArchivesStarredItems(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	f := h.addFeed("https://a.example/feed.xml", "Alpha", "")
	keep := h.addItem(f, itemSeed{Title: "starred one", Starred: true})
	gone := h.addItem(f, itemSeed{Title: "plain"})
	other := h.addFeed("https://b.example/feed.xml", "Beta", "")

	w := h.post(rd+"subscription/edit", "T="+h.tok+"&ac=unsubscribe&s="+feedID(f))
	require.Equal(t, "OK", w.Body.String())
	require.Equal(t, 0, q[int](h, "SELECT count(*) FROM items WHERE id = ?", gone))
	arch := q[int64](h, "SELECT feed_id FROM items WHERE id = ?", keep)
	require.Equal(t, "archive", q[string](h, "SELECT disabled_reason FROM feeds WHERE id = ?", arch))
	require.Equal(t, "Alpha", q[string](h, "SELECT origin_title FROM items WHERE id = ?", keep))
	require.Equal(t, 0, q[int](h, "SELECT count(*) FROM feeds WHERE id = ?", f))
	// The archive feed is never a subscription, even while it holds items.
	require.Nil(t, findSub(subsOf(t, h), feedID(arch)))
	require.NotNil(t, findSub(subsOf(t, h), feedID(other)))

	// The archived starred item is still in the starred stream.
	sw := h.get(rd + "stream/items/ids?output=json&s=" + starred)
	require.Contains(t, sw.Body.String(), `"`+FormatDecimal(keep)+`"`)

	// Unsubscribing the archive while it holds starred items is skipped: the reply
	// is still OK and the items survive.
	w = h.post(rd+"subscription/edit", "T="+h.tok+"&ac=unsubscribe&s="+feedID(arch))
	require.Equal(t, "OK", w.Body.String())
	require.Equal(t, 1, q[int](h, "SELECT count(*) FROM items WHERE id = ?", keep))
	require.Nil(t, findSub(subsOf(t, h), feedID(arch)))
}

// The archive feed shows up nowhere a client lists feeds (subscription/list,
// unread-count, a folder's label stream), while its starred items stay in the
// starred stream and in stream/items/contents under their original feed's name.
func TestArchiveFeedIsNeverListed(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	f := h.addFeed("https://a.example/feed.xml", "Alpha", "")
	keep := h.addItem(f, itemSeed{Title: "starred unread", Starred: true})
	other := h.addFeed("https://b.example/feed.xml", "Beta", "")
	plain := h.addItem(other, itemSeed{Title: "plain unread"})
	require.Equal(t, "OK", h.post(rd+"subscription/edit", "T="+h.tok+"&ac=unsubscribe&s="+feedID(f)).Body.String())
	arch := q[int64](h, "SELECT feed_id FROM items WHERE id = ?", keep)
	require.Equal(t, "archive", q[string](h, "SELECT disabled_reason FROM feeds WHERE id = ?", arch))
	folder := q[string](h, "SELECT fo.name FROM feeds f JOIN folders fo ON fo.id = f.folder_id WHERE f.id = ?", other)
	require.Equal(t, folder, q[string](h, "SELECT fo.name FROM feeds f JOIN folders fo ON fo.id = f.folder_id WHERE f.id = ?", arch),
		"the archive feed shares the default folder with Beta")

	subs := subsOf(t, h)
	require.Len(t, subs, 1)
	require.Equal(t, feedID(other), subs[0]["id"])

	var uc struct {
		Max          int64 `json:"max"`
		UnreadCounts []struct {
			ID    string `json:"id"`
			Count int64  `json:"count"`
		} `json:"unreadcounts"`
	}
	require.NoError(t, json.Unmarshal(h.get(rd+"unread-count?output=json").Body.Bytes(), &uc))
	counts := map[string]int64{}
	for _, r := range uc.UnreadCounts {
		counts[r.ID] = r.Count
	}
	require.NotContains(t, counts, feedID(arch), "no unread-count row for the archive feed")
	require.Equal(t, int64(1), counts[labelPrefix+folder], "the folder counts only its listed feeds")
	require.Equal(t, int64(2), counts[stateReadingList], "reading-list still counts the archived unread item it serves")

	label := h.get(rd + "stream/items/ids?output=json&n=100&s=" + url.QueryEscape(labelPrefix+folder)).Body.String()
	require.Contains(t, label, `"`+FormatDecimal(plain)+`"`)
	require.NotContains(t, label, `"`+FormatDecimal(keep)+`"`, "the folder's stream leaves the archived item out")

	stars := h.get(rd + "stream/items/ids?output=json&s=" + starred).Body.String()
	require.Contains(t, stars, `"`+FormatDecimal(keep)+`"`)
	var body struct {
		Items []struct {
			Categories []string `json:"categories"`
			Origin     struct {
				Title string `json:"title"`
			} `json:"origin"`
		} `json:"items"`
	}
	require.NoError(t, json.Unmarshal(h.post(rd+"stream/items/contents", "T="+h.tok+"&i="+FormatLongID(keep)).Body.Bytes(), &body))
	require.Len(t, body.Items, 1)
	require.Equal(t, "Alpha", body.Items[0].Origin.Title, "the original feed's name")
	require.Contains(t, body.Items[0].Categories, stateStarred)
	for _, c := range body.Items[0].Categories {
		require.False(t, strings.HasPrefix(c, labelPrefix), "an archived item is in no folder: %s", c)
	}
}

func TestUnsubscribeStarredFeedAndArchiveTogether(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	f := h.addFeed("https://a.example/feed.xml", "Alpha", "")
	keep := h.addItem(f, itemSeed{Title: "starred one", Starred: true})
	h.post(rd+"subscription/edit", "T="+h.tok+"&ac=unsubscribe&s="+feedID(f))
	arch := q[int64](h, "SELECT feed_id FROM items WHERE id = ?", keep)
	g := h.addFeed("https://b.example/feed.xml", "Beta", "")
	kept2 := h.addItem(g, itemSeed{Title: "starred two", Starred: true})

	// One request naming the archive feed (first) and a starred feed.
	w := h.post(rd+"subscription/edit", "T="+h.tok+"&ac=unsubscribe&s="+feedID(arch)+"&s="+feedID(g))
	require.Equal(t, "OK", w.Body.String())
	require.Equal(t, 1, q[int](h, "SELECT count(*) FROM items WHERE id = ?", keep))
	require.Equal(t, 1, q[int](h, "SELECT count(*) FROM items WHERE id = ?", kept2))
	require.Equal(t, 2, q[int](h, "SELECT count(*) FROM items WHERE starred = 1"))
}

func TestRenameTagAndMerge(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	a := h.addFeed("https://a.example/f", "A", "Old Name")
	b := h.addFeed("https://b.example/f", "B", "Target")

	w := h.post(rd+"rename-tag", "T="+h.tok+"&s=user/-/label/Old Name&dest=user/-/label/Renamed")
	require.Equal(t, "OK", w.Body.String())
	require.Equal(t, []string{"Renamed"}, labelsOf(findSub(subsOf(t, h), feedID(a))))

	// Merge: the destination already exists (case-insensitively).
	h.post(rd+"rename-tag", "s=user/-/label/Renamed&dest=user/-/label/target")
	subs := subsOf(t, h)
	require.Equal(t, []string{"Target"}, labelsOf(findSub(subs, feedID(a))))
	require.Equal(t, []string{"Target"}, labelsOf(findSub(subs, feedID(b))))
	require.Equal(t, 0, q[int](h, "SELECT count(*) FROM folders WHERE name = 'Renamed'"))

	// Unknown tag: OK.
	w = h.post(rd+"rename-tag", "s=user/-/label/Nope&dest=user/-/label/X")
	require.Equal(t, "OK", w.Body.String())

	// The default folder may be renamed.
	h.post(rd+"rename-tag", "s=user/-/label/Uncategorized&dest=user/-/label/Inbox")
	require.Equal(t, "Inbox", q[string](h, "SELECT name FROM folders WHERE id = 1"))
}

func TestDisableTagRawBodyFallback(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	news := h.addFeed("https://a.example/f", "A", "News & Politics+")
	plain := h.addFeed("https://b.example/f", "B", "Sports")
	// A different folder that the '&'-split value ("News ") could hit by mistake.
	h.addFolder("News")

	// Parameter order: T first, s last, no re-encoding of the folder id.
	w := h.do(http.MethodPost, base+rd+"disable-tag", "T="+h.tok+"&s=user/-/label/News & Politics+", nil)
	require.Equal(t, 200, w.Code)
	require.Equal(t, "OK", w.Body.String())
	require.Equal(t, 0, q[int](h, "SELECT count(*) FROM folders WHERE name = 'News & Politics+'"))
	require.Equal(t, 1, q[int](h, "SELECT count(*) FROM folders WHERE name = 'News'"), "the look-alike folder survives")
	subs := subsOf(t, h)
	require.Equal(t, []string{"Uncategorized"}, labelsOf(findSub(subs, feedID(news))), "feeds fall back to Uncategorized")
	require.Equal(t, []string{"Sports"}, labelsOf(findSub(subs, feedID(plain))))

	// A plainly encoded id works too, and the default folder is never deleted.
	h.post(rd+"disable-tag", "T="+h.tok+"&s="+url.QueryEscape("user/-/label/Sports"))
	require.Equal(t, 0, q[int](h, "SELECT count(*) FROM folders WHERE name = 'Sports'"))
	h.post(rd+"disable-tag", "T="+h.tok+"&s=user/-/label/Uncategorized")
	require.Equal(t, 1, q[int](h, "SELECT count(*) FROM folders WHERE id = 1"))
	w = h.post(rd+"disable-tag", "T="+h.tok+"&s=user/-/label/Nope")
	require.Equal(t, "OK", w.Body.String())
}

func TestSubscriptionImportOPML(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	opmlBody := `<?xml version="1.0"?><opml version="2.0"><head/><body>
	<outline text="Tech; News &amp; More">
	  <outline type="rss" text="Alpha &amp; Omega; Inc" xmlUrl="https://a.example/rss?x=1;y=2"/>
	</outline></body></opml>`
	// Raw OPML body: text/xml, no T, exactly 200.
	w := h.do(http.MethodPost, base+rd+"subscription/import", opmlBody, map[string]string{"Content-Type": "text/xml"})
	require.Equal(t, 200, w.Code)
	require.Equal(t, int32(1), h.wakes.Load())
	subs := subsOf(t, h)
	require.Len(t, subs, 1)
	require.Equal(t, "Alpha & Omega; Inc", subs[0]["title"])
	require.Equal(t, []string{"Tech; News & More"}, labelsOf(subs[0]))
	require.Contains(t, w.Header().Get("Cache-Control"), "no-cache")

	// Requires the header; a T does not authenticate the raw route.
	w = h.do(http.MethodPost, base+rd+"subscription/import", opmlBody, map[string]string{"Authorization": "", "Content-Type": "text/xml"})
	require.Equal(t, 401, w.Code)

	// Re-import adds nothing; garbage is a 400 that never wedges the queue with a 5xx.
	w = h.do(http.MethodPost, base+rd+"subscription/import", opmlBody, map[string]string{"Content-Type": "text/xml"})
	require.Equal(t, 200, w.Code)
	require.Len(t, subsOf(t, h), 1)
	w = h.do(http.MethodPost, base+rd+"subscription/import", "<<<not xml", map[string]string{"Content-Type": "text/xml"})
	require.Equal(t, 400, w.Code)
}

func TestSubscriptionExport(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	h.addFeed("https://a.example/rss", "Alpha", "Comics")
	w := h.get(rd + "subscription/export")
	require.Equal(t, 200, w.Code)
	require.Contains(t, w.Header().Get("Content-Disposition"), "attachment")
	require.Contains(t, w.Body.String(), `xmlUrl="https://a.example/rss"`)
	require.Contains(t, w.Body.String(), "Comics")
}

func TestUnreadCount(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	f1 := h.addFeed("https://a.example/f", "A", "Comics")
	f2 := h.addFeed("https://b.example/f", "B", "Comics")
	f3 := h.addFeed("https://c.example/f", "C", "")
	h.addItem(f1, itemSeed{Title: "1"})
	last := h.addItem(f1, itemSeed{Title: "2"})
	h.addItem(f1, itemSeed{Title: "read", Read: true})
	h.addItem(f2, itemSeed{Title: "3"})
	h.addItem(f3, itemSeed{Title: "trimmed away"})
	h.trim(h.addItem(f3, itemSeed{Title: "unread trimmed"}), true)

	w := h.get(rd + "unread-count?output=json")
	require.Equal(t, 200, w.Code)
	res := jsonBody(t, w)
	require.EqualValues(t, 4, res["max"])
	counts := map[string]map[string]any{}
	for _, u := range res["unreadcounts"].([]any) {
		m := u.(map[string]any)
		counts[m["id"].(string)] = m
	}
	require.EqualValues(t, 4, counts[stateReadingList]["count"])
	require.EqualValues(t, 3, counts["user/-/label/Comics"]["count"])
	require.EqualValues(t, 2, counts[feedID(f1)]["count"])
	require.EqualValues(t, 1, counts[feedID(f2)]["count"])
	require.EqualValues(t, 1, counts[feedID(f3)]["count"], "ledger rows are never counted")
	require.Equal(t, FormatDecimal(last), counts[feedID(f1)]["newestItemTimestampUsec"])
}

func TestIconEndpoint(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	f := h.addFeed("https://a.example/f", "A", "")
	require.NoError(t, execSQL(h, "INSERT INTO feed_icons (feed_id, data, content_type, hash, fetched_at) VALUES (?, x'89504e47', 'image/png', 'abc123', 1)", f))

	// On by default (a stored row is only needed to turn it off); no public URL yet, so no iconUrl.
	require.Equal(t, "", subsOf(t, h)[0]["iconUrl"])
	require.NoError(t, execSQL(h, "INSERT INTO settings (key, value) VALUES ('greader.icon_urls', 'false')"))
	require.Equal(t, 404, h.do(http.MethodGet, base+"/icon/"+FormatDecimal(f)+"-abc123", "", map[string]string{"Authorization": ""}).Code, "off when set to false")
	h.api.opt.Reach = reach.Fixed(reach.State{PublicURL: "https://rss.example.org/", PublicHost: "rss.example.org"})
	require.Equal(t, "", subsOf(t, h)[0]["iconUrl"], "off when set to false")
	require.NoError(t, execSQL(h, "DELETE FROM settings WHERE key = 'greader.icon_urls'")) // back to the default: on
	h.api.opt.Reach = reach.Fixed(reach.State{PublicURL: "https://rss.example.org/", PublicHost: "rss.example.org"})
	signed := FormatDecimal(f) + "-abc123-" + iconMAC(testSecret, f, "abc123")
	require.Equal(t, "https://rss.example.org/api/greader.php/icon/"+signed, subsOf(t, h)[0]["iconUrl"])
	w := h.do(http.MethodGet, base+"/icon/"+signed, "", map[string]string{"Authorization": ""})
	require.Equal(t, 200, w.Code, "a URL from the subscription list needs no token")
	require.Equal(t, "image/png", w.Header().Get("Content-Type"))
	require.Equal(t, "public, max-age=31536000, immutable", w.Header().Get("Cache-Control"), "the address names the bytes")
	require.Equal(t, "\x89PNG", w.Body.String())
	require.Equal(t, 404, h.do(http.MethodGet, base+"/icon/"+FormatDecimal(f)+"-wrong-"+iconMAC(testSecret, f, "wrong"), "", nil).Code)
}

// The content hash of an icon is public (anyone can hash a site's icon), so a URL without the
// account's mark, or with one made for another feed or hash, answers 404 like an unknown icon.
func TestIconURLNeedsTheAccountMark(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	f := h.addFeed("https://a.example/f", "A", "")
	g := h.addFeed("https://b.example/f", "B", "")
	require.NoError(t, execSQL(h, "INSERT INTO feed_icons (feed_id, data, content_type, hash, fetched_at) VALUES (?, x'89504e47', 'image/png', 'abc123', 1)", f))
	noAuth := map[string]string{"Authorization": ""}
	icon := func(path string) int { return h.do(http.MethodGet, base+"/icon/"+path, "", noAuth).Code }

	id := FormatDecimal(f)
	require.Equal(t, 200, icon(id+"-abc123-"+iconMAC(testSecret, f, "abc123")))
	require.Equal(t, 404, icon(id+"-abc123"), "no mark")
	require.Equal(t, 404, icon(id+"-abc123-"), "empty mark")
	require.Equal(t, 404, icon(id+"-abc123-"+iconMAC(testSecret, f, "other")), "mark for another hash")
	require.Equal(t, 404, icon(id+"-abc123-"+iconMAC(testSecret, g, "abc123")), "mark for another feed")
	require.Equal(t, 404, icon(id+"-abc123-"+iconMAC("another-secret", f, "abc123")), "mark from another account")

	// A mark made under the account's earlier secret stops working once the secret changes.
	old := id + "-abc123-" + iconMAC(testSecret, f, "abc123")
	require.Equal(t, 200, icon(old))
	require.NoError(t, execSQL(h, "UPDATE account SET secret = 'ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100' WHERE id = 1"))
	h.clk.Advance(acctTTL + time.Second) // the account snapshot is reloaded
	require.Equal(t, 404, icon(old), "mark from before the secret changed")
	require.Equal(t, 200, icon(id+"-abc123-"+iconMAC("ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100", f, "abc123")))
}

// With no API password there is no Reader API account to sign for: the route answers 404 for any mark.
func TestIconURLWithoutAPIPasswordIs404(t *testing.T) {
	t.Parallel()
	h := newHarness(t, harnessOpts{noAPIPassword: true})
	f := h.addFeed("https://a.example/f", "A", "")
	require.NoError(t, execSQL(h, "INSERT INTO feed_icons (feed_id, data, content_type, hash, fetched_at) VALUES (?, x'89504e47', 'image/png', 'abc123', 1)", f))
	w := h.do(http.MethodGet, base+"/icon/"+FormatDecimal(f)+"-abc123-"+iconMAC(testSecret, f, "abc123"), "", map[string]string{"Authorization": ""})
	require.Equal(t, 404, w.Code)
}

// Every feed.changed event carries the feed id as a string, like the web API and
// the scheduler do (a JSON number would lose precision in JS clients).
func TestFeedChangedEventsCarryStringFeedID(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	hub := events.New()
	h.api.opt.Events = hub
	sub := hub.Subscribe(0)
	defer sub.Close()
	feedChanged := func() []map[string]any {
		var out []map[string]any
		for {
			select {
			case ev := <-sub.C:
				if ev.Type == "feed.changed" {
					var m map[string]any
					require.NoError(t, json.Unmarshal(ev.Data, &m))
					out = append(out, m)
				}
			default:
				return out
			}
		}
	}
	requireStrings := func(evs []map[string]any, n int, what string) {
		t.Helper()
		require.Len(t, evs, n, what)
		for _, m := range evs {
			require.IsType(t, "", m["feed_id"], what)
			require.NotEmpty(t, m["feed_id"], what)
		}
	}

	// subscribe (afterSubscribe)
	require.Equal(t, "OK", h.post(rd+"subscription/edit", "T="+h.tok+"&ac=subscribe&s=feed/"+url.QueryEscape("https://one.example/rss")).Body.String())
	requireStrings(feedChanged(), 1, "subscribe")

	// edit / unsubscribe (publishFeeds)
	id := h.addFeed("https://a.example/feed.xml", "Alpha", "Old")
	h.post(rd+"subscription/edit", "T="+h.tok+"&ac=edit&s="+feedID(id)+"&t=Renamed")
	evs := feedChanged()
	require.NotEmpty(t, evs, "edit")
	requireStrings(evs, len(evs), "edit")
	require.Equal(t, strconv.FormatInt(id, 10), evs[0]["feed_id"])
	h.post(rd+"subscription/edit", "T="+h.tok+"&ac=unsubscribe&s="+feedID(id))
	evs = feedChanged()
	requireStrings(evs, len(evs), "unsubscribe")

	// OPML import
	opmlBody := `<?xml version="1.0"?><opml version="2.0"><head/><body><outline type="rss" text="Z" xmlUrl="https://z.example/rss"/></body></opml>`
	w := h.do(http.MethodPost, base+rd+"subscription/import", opmlBody, map[string]string{"Content-Type": "text/xml"})
	require.Equal(t, 200, w.Code)
	requireStrings(feedChanged(), 1, "import")
}

// Some clients send folder names with '&' and '+' unencoded; every label-carrying
// parameter must see the whole name and never create a truncated folder.
var rawFolderNames = []string{"News & Politics+", "R&D", "A+B", "Tom & Jerry", "Café & Thé", "日本&ニュース", "Plain Name"}

func folderCount(h *harness) int { return q[int](h, "SELECT count(*) FROM folders") }

func TestRawLabelNamesSubscriptionEdit(t *testing.T) {
	t.Parallel()
	for _, name := range rawFolderNames {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t)
			f := h.addFeed("https://a.example/f", "A", "")
			before := folderCount(h)
			id := "user/-/label/" + clientEnc(name)
			// Some clients encode '&' and '+', so the name arrives exactly (phase 1 parser).
			want := name
			// edit, a= last and in the middle (before T=), then r= to go back.
			h.post(rd+"subscription/edit", "T="+h.tok+"&ac=edit&s=feed/"+strconv.FormatInt(f, 10)+"&a="+id)
			require.Equal(t, before+1, folderCount(h), "exactly one folder created")
			require.Equal(t, 1, q[int](h, "SELECT count(*) FROM folders WHERE name = ?", want), "whole name")
			h.post(rd+"subscription/edit", "ac=edit&s=feed/"+strconv.FormatInt(f, 10)+"&a="+id+"&T="+h.tok)
			require.Equal(t, before+1, folderCount(h))
			require.Equal(t, []string{want}, labelsOf(findSub(subsOf(t, h), feedID(f))))
			h.post(rd+"subscription/edit", "T="+h.tok+"&ac=edit&s=feed/"+strconv.FormatInt(f, 10)+"&r="+id)
			require.Equal(t, []string{"Uncategorized"}, labelsOf(findSub(subsOf(t, h), feedID(f))))

			// subscribe (existing feed URL, no fetch) files it under the whole name too.
			h.post(rd+"subscription/edit", "T="+h.tok+"&ac=subscribe&s=feed/https://a.example/f&a="+id)
			require.Equal(t, before+1, folderCount(h))
			require.Equal(t, []string{want}, labelsOf(findSub(subsOf(t, h), feedID(f))))
		})
	}
}

func TestRawLabelNamesRenameAndDisable(t *testing.T) {
	t.Parallel()
	for _, name := range rawFolderNames {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t)
			f := h.addFeed("https://a.example/f", "A", name)
			h.addFolder("News")
			h.addFolder("R")
			h.addFolder("A")
			h.addFolder("Tom ")
			before := folderCount(h)
			id := "user/-/label/" + clientEnc(name)
			// rename-tag: s= raw in the middle, dest= raw last (the order is T, s, dest).
			h.post(rd+"rename-tag", "T="+h.tok+"&s="+id+"&dest=user/-/label/"+clientEnc("Renamed & Co+"))
			require.Equal(t, before, folderCount(h), "rename creates nothing")
			require.Equal(t, []string{"Renamed & Co+"}, labelsOf(findSub(subsOf(t, h), feedID(f))))
			// and back, dest carrying the odd name.
			h.post(rd+"rename-tag", "s=user/-/label/"+clientEnc("Renamed & Co+")+"&T="+h.tok+"&dest="+id)
			require.Equal(t, before, folderCount(h))
			require.Equal(t, []string{name}, labelsOf(findSub(subsOf(t, h), feedID(f))))
			// disable-tag, raw last and raw in the middle.
			h.post(rd+"disable-tag", "T="+h.tok+"&s=user/-/label/"+name)
			require.Equal(t, before-1, folderCount(h))
			require.Equal(t, 4, q[int](h, "SELECT count(*) FROM folders WHERE name IN ('News','R','A','Tom ')"), "look-alikes survive")
			require.Equal(t, []string{"Uncategorized"}, labelsOf(findSub(subsOf(t, h), feedID(f))))
		})
	}
}

func TestParseUserPath(t *testing.T) {
	t.Parallel()
	n, ok := parseUserPath("user/-/label/Tech", "/label/")
	require.True(t, ok)
	require.Equal(t, "Tech", n)
	_, ok = parseUserPath("user/-/label/  ", "/label/")
	require.False(t, ok)
	_, ok = parseUserPath("user/-/state/com.google/", "/state/com.google/")
	require.False(t, ok)
	n, ok = parseUserPath("user/1/state/com.google/read", "/state/com.google/")
	require.True(t, ok)
	require.Equal(t, "read", n)
	_, ok = parseUserPath("feed/1", "/label/")
	require.False(t, ok)
}

// clientEnc encodes a folder name the way some clients do for a=/r=/t=/rename-tag: percent
// encoding with '&' and '+' encoded too (client research).
func clientEnc(s string) string { return strings.ReplaceAll(url.QueryEscape(s), "+", "%20") }

// A rename-tag merge that turns folder filters into feed filters announces
// filters.changed, so an open Filters screen reloads; a plain rename does not.
func TestRenameTagAnnouncesFiltersChanged(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	hub := events.New()
	h.api.opt.Events = hub
	sub := hub.Subscribe(0)
	defer sub.Close()
	count := func() int {
		n := 0
		for {
			select {
			case ev := <-sub.C:
				if ev.Type == "filters.changed" {
					n++
				}
			default:
				return n
			}
		}
	}
	h.addFeed("https://a.example/feed.xml", "Alpha", "Old")
	h.addFeed("https://b.example/feed.xml", "Beta", "New")
	old, found, err := h.db.FindLabel(t.Context(), []string{"Old"})
	require.NoError(t, err)
	require.True(t, found)
	_, err = h.db.CreateFilter(t.Context(), store.Filter{Enabled: true, Scope: "folder", FolderID: &old, Kind: "text", Terms: []string{"x"},
		Fields: []string{"title"}, WholeWord: true, FoldDiacritics: true, Action: "mute"})
	require.NoError(t, err)
	count()
	h.post(rd+"rename-tag", "T="+h.tok+"&s=user/-/label/New&dest=user/-/label/Newer")
	require.Equal(t, 0, count(), "a plain rename changes no filter")
	h.post(rd+"rename-tag", "T="+h.tok+"&s=user/-/label/Old&dest=user/-/label/Newer")
	require.Equal(t, 1, count(), "the merge converted the folder filter")
}

// Every folder mutation over the Reader API announces folder.changed.
func TestFolderChangedEventsFromReaderAPI(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	hub := events.New()
	h.api.opt.Events = hub
	sub := hub.Subscribe(0)
	defer sub.Close()
	count := func() int {
		n := 0
		for {
			select {
			case ev := <-sub.C:
				if ev.Type == "folder.changed" {
					n++
				}
			default:
				return n
			}
		}
	}
	id := h.addFeed("https://a.example/feed.xml", "Alpha", "Old")
	count()

	h.post(rd+"subscription/edit", "T="+h.tok+"&ac=subscribe&s=feed/"+url.QueryEscape("https://one.example/rss")+"&a=user/-/label/Made")
	require.Equal(t, 1, count(), "subscribe into a new folder")
	h.post(rd+"subscription/edit", "T="+h.tok+"&ac=edit&s="+feedID(id)+"&t=OnlyATitle")
	require.Equal(t, 0, count(), "a title edit moves nothing")
	h.post(rd+"subscription/edit", "T="+h.tok+"&ac=edit&s="+feedID(id)+"&a=user/-/label/Elsewhere")
	require.Equal(t, 1, count(), "edit into a new folder")
	h.post(rd+"subscription/edit", "T="+h.tok+"&ac=edit&s="+feedID(id)+"&r=user/-/label/Elsewhere")
	require.Equal(t, 1, count(), "edit to the default folder")
	h.post(rd+"rename-tag", "T="+h.tok+"&s=user/-/label/Made&dest=user/-/label/Merged")
	require.Equal(t, 1, count(), "rename-tag")
	h.post(rd+"rename-tag", "T="+h.tok+"&s=user/-/label/Nope&dest=user/-/label/Zip")
	require.Equal(t, 0, count(), "renaming a folder that does not exist changes nothing")
	h.post(rd+"disable-tag", "T="+h.tok+"&s=user/-/label/Merged")
	require.Equal(t, 1, count(), "disable-tag")
	h.post(rd+"subscription/import", `<?xml version="1.0"?><opml version="2.0"><head/><body><outline text="Imp"><outline type="rss" text="B" xmlUrl="https://b.example/f.xml"/></outline></body></opml>`)
	require.Equal(t, 1, count(), "import creating a folder")
}

func TestQuickAddFetchNowOnlyWhenSettingOn(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	var calls []int64
	h.api.opt.FetchNow = func(_ context.Context, id int64, wait time.Duration) {
		require.Equal(t, subscribeFetchWait, wait)
		calls = append(calls, id)
	}
	add := func(u string) map[string]any {
		w := h.post(rd+"subscription/quickadd", "T="+h.tok+"&quickadd="+url.QueryEscape(u))
		require.Equal(t, 200, w.Code)
		return jsonBody(t, w)
	}
	res := add("https://off.example/feed.xml")
	require.Empty(t, calls, "default: no synchronous fetch")
	require.Equal(t, "https://off.example/feed.xml", res["streamName"], "named by its URL until the scheduler's first fetch")

	require.NoError(t, h.db.SetSettings(context.Background(), map[string]any{"greader.subscribe_fetch_now": true}))
	h.api.opt.FetchNow = func(_ context.Context, id int64, wait time.Duration) {
		require.Equal(t, subscribeFetchWait, wait)
		calls = append(calls, id)
		// What a successful first fetch does to the name.
		require.NoError(t, h.db.WithWrite(context.Background(), func(ctx context.Context, tx *sql.Tx) error {
			_, err := tx.ExecContext(ctx, "UPDATE feeds SET title = 'On Air' WHERE id = ?", id)
			return err
		}))
	}
	res = add("https://on.example/feed.xml")
	require.Len(t, calls, 1)
	require.Equal(t, "feed/"+strconv.FormatInt(calls[0], 10), res["streamId"])
	require.Equal(t, "On Air", res["streamName"], "the name the synchronous first fetch gave the feed")

	add("https://on.example/feed.xml")
	require.Len(t, calls, 1, "an existing feed is never fetched by a client")
}

// A folder name the store refuses (too long, control characters) is client
// data: 200 OK, never a 5xx; an edit or rename changes nothing, a subscribe files
// the new feed in the default folder.
func TestReaderFolderNameLimitsAreOKNoOps(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	f := h.addFeed("https://a.example/f", "A", "News")
	long := strings.Repeat("x", 101)

	w := h.post(rd+"subscription/edit", "T=x&ac=edit&s=feed/"+strconv.FormatInt(f, 10)+"&a="+url.QueryEscape("user/-/label/"+long))
	require.Equal(t, 200, w.Code)
	require.Equal(t, "OK", w.Body.String())
	require.Equal(t, "News", q[string](h, "SELECT fo.name FROM feeds f JOIN folders fo ON fo.id = f.folder_id WHERE f.id = ?", f))

	w = h.post(rd+"subscription/edit", "T=x&ac=subscribe&s=feed/"+url.QueryEscape("https://b.example/f")+"&a="+url.QueryEscape("user/-/label/bad\x01name"))
	require.Equal(t, 200, w.Code)
	require.Equal(t, 1, q[int](h, "SELECT count(*) FROM feeds WHERE url LIKE 'https://b.example/%' AND folder_id = 1"), "subscribed, into the default folder")

	w = h.post(rd+"rename-tag", "T=x&s="+url.QueryEscape("user/-/label/News")+"&dest="+url.QueryEscape("user/-/label/"+long))
	require.Equal(t, 200, w.Code)
	require.Equal(t, 1, q[int](h, "SELECT count(*) FROM folders WHERE name = 'News'"))
	require.Zero(t, q[int](h, "SELECT count(*) FROM folders WHERE length(name) > 100"))
}

func TestEditSubscribeAcceptsAddressWithoutFeedPrefix(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	w := h.post(rd+"subscription/edit", "T="+h.tok+"&ac=subscribe&s="+url.QueryEscape("https://one.example/rss")+
		"&s=feed/"+url.QueryEscape("https://two.example/rss")+"&t=One&t=Two&a=user/-/label/Reading")
	require.Equal(t, "OK", w.Body.String())
	subs := subsOf(t, h)
	require.Len(t, subs, 2)
	require.Equal(t, "One", subs[0]["title"])
	require.Equal(t, "https://one.example/rss", subs[0]["url"])
	require.Equal(t, []string{"Reading"}, labelsOf(subs[0]))
	require.Equal(t, "Two", subs[1]["title"])

	// The bare form finds the feed the prefixed form made.
	h.post(rd+"subscription/edit", "ac=subscribe&s="+url.QueryEscape("https://two.example/rss"))
	require.Len(t, subsOf(t, h), 2)

	// Another kind of stream id is no address: nothing is created.
	before := folderCount(h)
	w = h.post(rd+"subscription/edit", "ac=subscribe&s="+url.QueryEscape("user/-/label/Reading")+
		"&s="+url.QueryEscape("user/-/state/com.google/starred"))
	require.Equal(t, "OK", w.Body.String())
	require.Len(t, subsOf(t, h), 2)
	require.Equal(t, before, folderCount(h))
}

func TestRenameTagAcceptsBareDestLabel(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	a := h.addFeed("https://a.example/f", "A", "Old Name")

	w := h.post(rd+"rename-tag", "T="+h.tok+"&s=user/-/label/Old Name&dest=Plain")
	require.Equal(t, "OK", w.Body.String())
	require.Equal(t, []string{"Plain"}, labelsOf(findSub(subsOf(t, h), feedID(a))))

	// A nested bare name resolves like the prefixed form.
	h.post(rd+"rename-tag", "s=user/-/label/Plain&dest="+url.QueryEscape("Top/Inner"))
	require.Equal(t, []string{"Top/Inner"}, labelsOf(findSub(subsOf(t, h), feedID(a))))

	// A dest that is another kind of id, or blank, changes nothing.
	h.post(rd+"rename-tag", "s=user/-/label/Top/Inner&dest="+url.QueryEscape("user/-/state/com.google/starred"))
	h.post(rd+"rename-tag", "s=user/-/label/Top/Inner&dest="+url.QueryEscape("  "))
	require.Equal(t, []string{"Top/Inner"}, labelsOf(findSub(subsOf(t, h), feedID(a))))
}
