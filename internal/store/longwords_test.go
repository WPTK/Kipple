package store

import (
	"context"
	"database/sql"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/feedurl"
	"github.com/WPTK/kipple/internal/fetch"
	"github.com/WPTK/kipple/internal/filter"
)

// Releases before the limits stored titles and addresses of any length. A list shows such an article with as much of them
// as one stored now would have.
func TestListsCutWhatOlderReleasesStored(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.fetchBody(id, frss(fnumbered(3, func(int) string { return "zebra" })...))
	long := strings.Repeat("€", 100_000)
	first := int64(e.count("SELECT min(id) FROM items"))
	set := func(title, author, url, image, site string) {
		e.exec("UPDATE items SET title = ?, author = ?, url = ?, image_url = ?", title, author, url, image)
		e.exec("UPDATE feeds SET site_url = ?", site)
	}
	listed := func() []Card {
		var out []Card
		for _, q := range []CardQuery{{View: "unread"}, {View: "all", Query: "zebra"}, {IDs: []int64{first}}} {
			cards, _, err := e.db.ListCards(e.ctx, q)
			require.NoError(t, err)
			require.NotEmpty(t, cards)
			out = append(out, cards...)
		}
		det, ok, err := e.db.GetItem(e.ctx, out[0].ID, time.Now().Unix())
		require.NoError(t, err)
		require.True(t, ok)
		return append(out, det.Card)
	}
	set("zebra "+long, long, "http://a.example/"+long, "http://a.example/"+long, "http://a.example/"+long)
	e.exec("INSERT INTO items_fts(items_fts) VALUES('rebuild')")
	for _, c := range listed() {
		require.Equal(t, "zebra "+strings.Repeat("€", fetch.MaxWords-9)+"…", c.Title)
		require.Equal(t, strings.Repeat("€", fetch.MaxWords-3)+"…", c.Author)
		require.Empty(t, c.URL)
		require.Nil(t, c.Image)
	}
	latest, err := e.db.LatestHeadlines(e.ctx, 3)
	require.NoError(t, err)
	require.Len(t, latest[0].Items, 3)
	require.Equal(t, "zebra "+strings.Repeat("€", fetch.MaxWords-9)+"…", latest[0].Items[0].Title)
	subs, err := e.db.uiFeeds(e.ctx, StatusEnv{}, "f.id = ?", id)
	require.NoError(t, err)
	require.Empty(t, subs[0].SiteURL)

	most := fetch.MaxWords - len("…")
	for words, shown := range map[string]string{
		strings.Repeat("zebra ", 1000):                    fetch.CutWords(strings.Repeat("zebra ", 1000)),
		"zebra " + strings.Repeat("€", most-6):            "zebra " + strings.Repeat("€", most-6), // too many bytes, but no character is cut
		"zebra " + strings.Repeat("€", most-5):            "zebra " + strings.Repeat("€", most-6) + "…",
		"zebra\x00" + strings.Repeat("z", fetch.MaxWords): "zebra…",
	} {
		set(words, words, "", "", "")
		e.exec("INSERT INTO items_fts(items_fts) VALUES('rebuild')")
		for _, c := range listed() {
			require.Equal(t, []string{shown, shown}, []string{c.Title, c.Author})
		}
	}

	address := "http://a.example/" + strings.Repeat("p", feedurl.MaxLen-len("http://a.example/"))
	set("zebra", "a", address, address, address)
	e.exec("INSERT INTO items_fts(items_fts) VALUES('rebuild')")
	for _, c := range listed() {
		require.Equal(t, []string{"zebra", "a", address, address}, []string{c.Title, c.Author, c.URL, *c.Image})
	}
}

// The words around a match can be as long as the article.
func TestSnippetOfLongWordsIsCut(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.fetchBody(id, frss(fnumbered(1, func(int) string { return "a" })...))
	for _, text := range []string{"zebra " + strings.Repeat("x", 100_000), strings.Repeat("x", 100_000) + " zebra", strings.Repeat("x", 1195) + " zebra"} {
		e.exec("UPDATE item_content SET content_text = ?", text)
		e.exec("INSERT INTO items_fts(items_fts) VALUES('rebuild')")
		cards, _, err := e.db.ListCards(e.ctx, CardQuery{View: "all", Query: "zebra"})
		require.NoError(t, err)
		require.Len(t, cards, 1)
		require.LessOrEqual(t, len(cards[0].Snippet), 1200+len("<mark></mark>"))
		require.Equal(t, strings.Count(cards[0].Snippet, "<mark>"), strings.Count(cards[0].Snippet, "</mark>"))
	}
}

// A filter that reads the text of the articles there are goes through all of them, once each and newest first, however
// few make a page of its scan and whichever way SQLite finds them.
func TestAFilterReadsLongArticlesInSmallerPages(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	const n = 600
	var feeds [2]int64
	for i := range feeds {
		feeds[i] = e.addFeed(fmt.Sprintf("http://%c.example/feed", 'a'+i))
		e.exec("UPDATE feeds SET retention = 0 WHERE id = ?", feeds[i])
		e.fetchBody(feeds[i], frss(fnumbered(n, func(int) string { return "a" })...))
	}
	e.exec("UPDATE items SET read = id % 2")
	for i := range 10 { // 39 MB, which takes longer than one write may when the machine is slow
		e.exec("UPDATE item_content SET content_text = ? WHERE item_id % 10 = ?", strings.Repeat("x ", filter.MaxTextContentScan/2-10)+"zebra", i)
	}
	all := e.ids("SELECT id FROM items ORDER BY id DESC")
	require.Greater(t, len(all), retroPage)
	for _, c := range []struct {
		feed int64
		read bool
		want []int64
	}{
		{0, true, all},
		{0, false, e.ids("SELECT id FROM items WHERE read = 0 ORDER BY id DESC")},
		{feeds[0], true, e.ids("SELECT id FROM items WHERE feed_id = ? ORDER BY id DESC", feeds[0])},
		{feeds[0], false, e.ids("SELECT id FROM items WHERE feed_id = ? AND read = 0 ORDER BY id DESC", feeds[0])},
	} {
		r := filter.Rule{Scope: filter.ScopeGlobal, Fields: []filter.Field{filter.FieldContent}}
		if c.feed != 0 {
			r.Scope, r.FeedID = filter.ScopeFeed, c.feed
		}
		var got []int64
		_, err := e.db.retroScan(e.ctx, r, colsFor([]filter.Rule{r}), c.read, time.Time{}, func(page []retroItem) error {
			require.LessOrEqual(t, len(page), retroBytes/filter.MaxTextContentScan+2)
			for _, it := range page {
				require.True(t, strings.HasSuffix(it.content, "zebra"))
				got = append(got, it.id)
			}
			return nil
		})
		require.NoError(t, err)
		require.Equal(t, c.want, got)
	}
	f := newFilter("mute", "zebra")
	f.Fields = []string{string(filter.FieldContent)}
	res, err := e.db.PreviewFilter(e.ctx, f, true, time.Minute)
	require.NoError(t, err)
	require.Equal(t, []int{2 * n, 2 * n}, []int{res.Scanned, res.Matches})
}

// linkEntry is one RSS entry without a date; an empty guid leaves the element out.
type linkEntry struct{ guid, title, link string }

func linkDoc(es ...linkEntry) []byte {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title>`)
	for _, x := range es {
		b.WriteString("<item>")
		if x.guid != "" {
			b.WriteString(`<guid isPermaLink="false">` + x.guid + "</guid>")
		}
		b.WriteString("<title>" + x.title + "</title><link>" + x.link + "</link><description>body</description></item>")
	}
	b.WriteString("</channel></rss>")
	return []byte(b.String())
}

// An article whose address is too long to keep, or whose title is cut, is the same one when it gets another key, and
// when an older release stored them whole. Another article never takes its place, nor its star.
func TestAnArticleWithLongWordsComesInOnce(t *testing.T) {
	t.Parallel()
	var (
		long  = "https://ex.com/" + strings.Repeat("p", feedurl.MaxLen)
		words = strings.Repeat("w", 3*fetch.MaxWords)
	)
	for _, c := range []struct {
		name          string
		mode          string // of the second document, when it is another one
		first, second []linkEntry
		new           int
	}{
		{"its guid is repeated", "", []linkEntry{{"g", "A", long}}, []linkEntry{{"g", "A", long}, {"g", "B", long + "2"}}, 1},
		{"its guid is repeated, and is another's now", "", []linkEntry{{"g", "A", long}}, []linkEntry{{"g", "C", long + "3"}, {"g", "B", long + "2"}}, 2},
		{"its guid is repeated no more", "", []linkEntry{{"g", "A", long}, {"g", "B", long + "2"}}, []linkEntry{{"g", "A", long}}, 0},
		{"its link is shared", "", []linkEntry{{"", "A", long}}, []linkEntry{{"", "A", long}, {"", "B", long}}, 1},
		{"its link is shared, and is another's now", "", []linkEntry{{"", "A", long}}, []linkEntry{{"", "C", long}, {"", "B", long}}, 2},
		{"its link is shared, the title is long", "", []linkEntry{{"", words, "https://ex.com/1"}}, []linkEntry{{"", words, "https://ex.com/1"}, {"", "B", "https://ex.com/1"}}, 1},
		{"the feed goes by links now", fetch.DedupLink, []linkEntry{{"g", "A", long}, {"h", "B", long + "2"}}, []linkEntry{{"g", "A", long}, {"h", "B", long + "2"}}, 0},
		{"the feed goes by links now, two have the title", fetch.DedupLink, []linkEntry{{"g", "A", long}, {"h", "A", long + "2"}}, []linkEntry{{"g", "A", long}}, 1},
	} {
		for _, older := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s, older release %v", c.name, older), func(t *testing.T) {
				t.Parallel()
				e := newEnv(t)
				id := e.addFeed("http://a.example/feed")
				require.Equal(t, len(c.first), e.fetchBody(id, linkDoc(c.first...)).New)
				if older {
					for _, x := range c.first {
						e.exec("UPDATE items SET title = ?1, url = ?2 WHERE substr(title, 1, 5) = substr(?1, 1, 5)", x.title, x.link)
					}
				}
				e.exec("UPDATE items SET starred = 1")
				had := e.count("SELECT count(*) FROM items")
				if c.mode != "" {
					e.exec("UPDATE feeds SET dedup_mode = ?, rekey_pending = 1 WHERE id = ?", c.mode, id)
				}
				require.Equal(t, c.new, e.fetchBody(id, linkDoc(c.second...)).New)
				var starred int
				for _, x := range c.first {
					starred += e.count("SELECT count(*) FROM items WHERE starred = 1 AND substr(title, 1, 5) = substr(?, 1, 5)", x.title)
				}
				require.Positive(t, starred)
				require.Equal(t, had, e.count("SELECT count(*) FROM items WHERE starred = 1"))
				for _, x := range c.second {
					if !slices.ContainsFunc(c.first, func(y linkEntry) bool { return y.title == x.title }) {
						require.Equal(t, 0, e.count("SELECT count(*) FROM items WHERE starred = 1 AND title = ?", x.title), x.title)
					}
				}
			})
		}
	}

	t.Run("an older release had another key for it", func(t *testing.T) {
		t.Parallel()
		e := newEnv(t)
		id := e.addFeed("http://a.example/feed")
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"https://ids.ex.com/b", "A", long})).New)
		e.exec("UPDATE items SET url = ?", long)
		again := e.okResult(e.snap(id), atomDocBase("https://ex.com/", atomEntry{"https://ids.ex.com/a/../b", "A", long}))
		known, err := e.db.KnownItems(e.ctx, id, again.Feed.Items)
		require.NoError(t, err)
		require.True(t, known[again.Feed.Items[0].UID])
		require.Equal(t, 0, e.commit(again).New)

		// Without the address, a key that may be another entry's is not enough.
		e.exec("UPDATE items SET starred = 1")
		require.Equal(t, 1, e.fetchBody(id, atomDoc(atomEntry{"https://ids.ex.com/c/../b", "Y", long + "2"})).New)
		require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE starred = 1 AND title = 'A'"))
	})

	t.Run("the feed goes by links now, another has the title", func(t *testing.T) {
		t.Parallel()
		e := newEnv(t)
		id := e.addFeed("http://a.example/feed")
		e.fetchBody(id, linkDoc(linkEntry{"g", "Daily", long}))
		e.exec("UPDATE feeds SET dedup_mode = ?, rekey_pending = 1 WHERE id = ?", fetch.DedupLink, id)
		doc := strings.ReplaceAll(string(linkDoc(linkEntry{"h", "Daily", long + "2"})), "body", "another text")
		require.Equal(t, 1, e.fetchBody(id, []byte(doc)).New)
	})
}

// Releases before 2.0.2 could store a NUL character, at which SQLite ends a text that it cuts.
func TestWordsAfterANulAreRead(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	entry := linkEntry{"", "before after", "https://ex.com/1"}
	e.fetchBody(id, linkDoc(entry))
	e.exec("UPDATE items SET title = 'before' || char(0) || ' after', content_hash = 'x'")
	res, err := e.db.PreviewFilter(e.ctx, newFilter("mute", "after"), true, time.Minute)
	require.NoError(t, err)
	require.Equal(t, 1, res.Matches)
	require.Equal(t, 1, e.fetchBody(id, linkDoc(entry, linkEntry{"", "B", "https://ex.com/1"})).New)
}

// A commit that changes an article cuts what an older release stored, and one that no longer gives the feed an address,
// or one too long, takes such a one away. A shorter one stays.
func TestACommitCutsWhatOlderReleasesStored(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	entry := linkEntry{"g", "A", "https://ex.com/1"}
	e.fetchBody(id, linkDoc(entry))
	long := strings.Repeat("€", 100_000)
	e.exec("UPDATE items SET title = ?1, author = ?1, url = 'https://ex.com/' || ?1, image_url = 'https://ex.com/' || ?1, content_hash = 'x'", long)
	e.exec("UPDATE feeds SET site_url = 'https://ex.com/' || ?", long)
	require.Equal(t, 0, e.fetchBody(id, linkDoc(entry)).New)
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE title = 'A' AND author = '' AND url = 'https://ex.com/1' AND image_url IS NULL"))
	require.Equal(t, 1, e.count("SELECT count(*) FROM feeds WHERE site_url = ''"))
	e.exec("UPDATE feeds SET site_url = 'https://ex.com/'")
	e.fetchBody(id, linkDoc(entry, linkEntry{"h", "B", "https://ex.com/2"}))
	require.Equal(t, 1, e.count("SELECT count(*) FROM feeds WHERE site_url = 'https://ex.com/'"))
}

// What else reads one title or address, or those of many articles, has no more of them than a list.
func TestLongWordsAreCutWhereverTheyAreRead(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("http://a.example/feed")
	e.fetchBody(id, linkDoc(linkEntry{"g", "A", "https://ex.com/1"}))
	item := scalar[int64](t, e.db.Reader(), "SELECT id FROM items")
	now := e.clk.Now().Unix()
	long := strings.Repeat("€", 100_000)
	cut := strings.Repeat("€", fetch.MaxWords-3) + "…"
	e.exec("UPDATE items SET title = ?1, author = ?1, url = 'https://ex.com/' || ?1", long)
	e.exec("UPDATE feeds SET site_url = 'https://ex.com/' || ?", long)

	snap, ok, err := StatItemSnapshot(e.ctx, e.db.Reader(), item)
	require.NoError(t, err)
	require.True(t, ok)
	require.Equal(t, []string{cut, ""}, []string{snap.ItemTitle, snap.ItemURL})
	row := StatRow{TS: now, LocalDate: "2026-10-15", Kind: "open", Client: "web", FeedID: id, FeedTitle: "Feed"}
	require.NoError(t, e.db.WithWrite(e.ctx, func(ctx context.Context, tx *sql.Tx) error { return InsertItemStats(ctx, tx, row, []int64{item}) }))
	require.Equal(t, 1, e.count("SELECT count(*) FROM stats_events WHERE item_title = ? AND item_url IS NULL", cut))
	e.exec("UPDATE stats_events SET item_title = ?1, item_url = 'https://ex.com/' || ?1", long)
	page, err := StatsExportPage(e.ctx, e.db.Reader(), "", "", true, 0, 1<<40, 10)
	require.NoError(t, err)
	require.Len(t, page, 1)
	require.Equal(t, []string{cut, ""}, []string{page[0].ItemTitle.String, page[0].ItemURL.String})

	require.NoError(t, e.db.StreamItems(e.ctx, []int64{item}, true, 0, func(r *ContentRow) error {
		require.Equal(t, []string{cut, cut, "", ""}, []string{r.Title, r.Author, r.URL, r.SiteURL})
		return nil
	}))

	job, ok, err := e.db.NextIconJob(e.ctx, e.db.FetchSettings(e.ctx), now, nil)
	require.NoError(t, err)
	require.True(t, ok)
	require.Empty(t, job.SiteURL)
	require.NoError(t, e.db.SaveIconCheck(e.ctx, job, nil, "", 0, now, now+3600))
	require.Equal(t, 1, e.count("SELECT count(*) FROM feed_icon_checks WHERE site_url = ''"))
	_, ok, err = e.db.NextIconJob(e.ctx, e.db.FetchSettings(e.ctx), now, nil)
	require.NoError(t, err)
	require.False(t, ok, "it was just looked up")

	e.exec("INSERT INTO trimmed_items (id, feed_id, uid, read, trimmed_at, last_seen_at) VALUES (1, ?, 'x', 1, ?, ?)", id, now, now)
	e.exec(`INSERT INTO trimmed_content (id, published_at, sort_at, word_count, content_hash, text_hash, title, author, url, image_url, content_html, content_text)
		VALUES (1, 1, 1, 1, 'h', 'h', ?1, ?1, 'https://ex.com/' || ?1, 'https://ex.com/' || ?1, 'x', 'x')`, long)
	det, ok, err := e.db.GetItem(e.ctx, 1, now)
	require.NoError(t, err)
	require.True(t, ok)
	require.True(t, det.Trimmed)
	require.Equal(t, []string{cut, cut, "", ""}, []string{det.Title, det.Author, det.URL, det.Feed.SiteURL})
	require.Nil(t, det.Image)
}
