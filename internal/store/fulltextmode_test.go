package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/sanitize"
)

// wholeEntry is long enough, and ends plainly enough, to be taken as a whole article.
var wholeEntry = "<p>" + strings.Repeat("A sentence of an article that goes on for a while. ", 12) + "</p>"

// complete is numbered(n) with whole entries.
func complete(n int) []spec {
	out := numbered(n)
	for i := range out {
		out[i].body = wholeEntry
	}
	return out
}

// textFeed is one feed with a whole entry and a teaser, and their ids.
func textFeed(t *testing.T, e *env) (feed, whole, teaser int64) {
	t.Helper()
	feed = e.addFeed("https://ex.com/feed")
	e.fetchBody(feed, rss(spec{guid: "whole", body: wholeEntry, age: 2 * time.Minute}, spec{guid: "teaser", body: "<p>Only the start.</p>", age: time.Minute}))
	id := func(guid string) int64 {
		return scalar[int64](t, e.db.Reader(), "SELECT id FROM items WHERE url = ?", "https://ex.com/"+guid)
	}
	return feed, id("whole"), id("teaser")
}

func (e *env) setFeedText(feed int64, mode string) {
	e.t.Helper()
	require.NoError(e.t, e.db.WithWrite(e.ctx, func(ctx context.Context, tx *sql.Tx) error {
		_, err := SetFeedTextMode(ctx, tx, feed, mode)
		return err
	}))
}

// extraction stores a successful extraction of words words.
func (e *env) extraction(id int64, words int) {
	e.t.Helper()
	require.NoError(e.t, e.db.SaveFulltext(e.ctx, id, 10, FulltextSave{HTML: "<p>PAGE</p>", Text: "PAGE", WordCount: words}))
}

// The article's own choice decides, then the feed's, then the global switch, then the shape of the entry. Every
// reader of the rule agrees: the extraction lookup, the article, a restore stub's twin queries and the guard.
func TestTextPrecedence(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	feed, whole, teaser := textFeed(t, e)
	for _, all := range []bool{false, true} {
		for _, item := range []*int{nil, new(0), new(1)} {
			for _, fm := range []string{TextAdapt, TextWeb, TextFeed} {
				for _, id := range []int64{whole, teaser} {
					name := fmt.Sprint(all, " ", item != nil && *item == 1, " ", item == nil, " ", fm, " teaser=", id == teaser)
					e.setAll(all)
					e.setFeedText(feed, fm)
					_, err := e.db.SetTextChoice(e.ctx, id, TextChoice{SetMode: true, Mode: item})
					require.NoError(t, err)
					want, source := 0, SourceAdapt
					switch {
					case item != nil:
						want, source = *item, SourceArticle
					case fm != TextAdapt:
						source = SourceFeed
						if fm == TextWeb {
							want = 1
						}
					case all:
						want, source = 1, SourceSetting
					case id == teaser:
						want = 1
					}
					it, ok, err := e.db.GetFulltextItem(e.ctx, id)
					require.NoError(t, err)
					require.True(t, ok)
					require.Equal(t, want, it.Effective, name)
					require.Equal(t, source, it.Source, name)
					require.Equal(t, fm, it.FeedMode, name)
					require.Equal(t, ShowingFeed, it.Showing, name+": nothing stored")
					det, _, err := e.db.GetItem(e.ctx, id, e.clk.Now().Unix())
					require.NoError(t, err)
					require.Equal(t, want, det.Fulltext.Effective, name)
					require.Equal(t, source, det.Fulltext.Source, name)
					require.Equal(t, ShowingFeed, det.Fulltext.Showing, name)
				}
			}
		}
	}
}

// A page with fewer words than the feed's entry never replaces it, unless the article itself asks for the page. The
// list card, the article and a Reader API stream agree on which text that is.
func TestShorterPageIsNotShown(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	feed, whole, teaser := textFeed(t, e)
	feedWords := scalar[int](t, e.db.Reader(), "SELECT word_count FROM items WHERE id = ?", whole)
	require.Greater(t, feedWords, 20)
	agree := func(id int64, showing string, words int, why string) {
		t.Helper()
		det, _, err := e.db.GetItem(e.ctx, id, e.clk.Now().Unix())
		require.NoError(t, err)
		require.Equal(t, showing, det.Fulltext.Showing, why)
		require.Equal(t, showing == ShowingWeb, det.ContentHTML == "<p>PAGE</p>", why)
		require.EqualValues(t, words, det.WordCount, why)
		cards, _, err := e.db.ListCards(e.ctx, CardQuery{View: "all", IDs: []int64{id}})
		require.NoError(t, err)
		require.EqualValues(t, words, cards[0].WordCount, why)
		require.NoError(t, e.db.StreamItems(e.ctx, []int64{id}, true, 0, func(r *ContentRow) error {
			require.Equal(t, showing == ShowingWeb, r.UseFulltext, why)
			return nil
		}))
		it, _, err := e.db.GetFulltextItem(e.ctx, id)
		require.NoError(t, err)
		require.Equal(t, showing, it.Showing, why)
	}

	e.extraction(whole, 5)
	agree(whole, ShowingFeed, feedWords, "adapt: a whole entry stays on the feed's text")
	e.setAll(true)
	agree(whole, ShowingFeed, feedWords, "global switch: the shorter page is not shown")
	e.setAll(false)
	e.setFeedText(feed, TextWeb)
	agree(whole, ShowingFeed, feedWords, "a feed on the web page: the shorter page is not shown")
	_, err := e.db.SetTextChoice(e.ctx, whole, TextChoice{SetMode: true, Mode: new(1)})
	require.NoError(t, err)
	agree(whole, ShowingWeb, 5, "the article's own choice is shown whatever its length")
	_, err = e.db.SetTextChoice(e.ctx, whole, TextChoice{SetMode: true})
	require.NoError(t, err)
	e.extraction(whole, feedWords)
	agree(whole, ShowingWeb, feedWords, "as many words as the feed's entry is enough")

	e.setFeedText(feed, TextAdapt)
	agree(whole, ShowingFeed, feedWords, "adapt: a whole entry, however long the page")
	e.extraction(teaser, 400)
	agree(teaser, ShowingWeb, 400, "adapt: a teaser shows its page")
	e.setFeedText(feed, TextFeed)
	agree(teaser, ShowingFeed, 3, "a feed on its own text")
}

// The shorter-page guard compares the counts the real counter gives text without spaces between words:
// a Japanese teaser with links after it is shorter than its page, and a whole entry is longer than a
// sign-in stub of three short chunks.
func TestShorterPageGuardCountsJapanese(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	feed := e.addFeed("https://ex.com/feed")
	para := "<p>" + strings.Repeat("今日は新しい版を出しました。変わったところを順に説明します。", 4) + "</p>"
	e.fetchBody(feed, rss(
		spec{guid: "teaser", body: `<p>新しい版を出しました。詳しくは記事で… <a href="https://ex.com/teaser">続き</a> <a href="https://x.example/s">共有</a> <a href="https://y.example/s">保存</a> <a href="https://z.example/s">印刷</a></p>`, age: 2 * time.Minute},
		spec{guid: "whole", body: para + para, age: time.Minute}))
	e.setFeedText(feed, TextWeb)
	page := func(guid, html string) (id int64) {
		id = scalar[int64](t, e.db.Reader(), "SELECT id FROM items WHERE url = ?", "https://ex.com/"+guid)
		text := sanitize.PlainText(html)
		require.NoError(t, e.db.SaveFulltext(e.ctx, id, 10, FulltextSave{HTML: html, Text: text, WordCount: sanitize.WordCount(text)}))
		return id
	}
	showing := func(id int64) string {
		det, _, err := e.db.GetItem(e.ctx, id, e.clk.Now().Unix())
		require.NoError(t, err)
		return det.Fulltext.Showing
	}
	require.Equal(t, ShowingWeb, showing(page("teaser", para+para+para+para)), "the whole page of a teaser is shown")
	require.Equal(t, ShowingFeed, showing(page("whole", "<p>ログイン して ください</p>")), "a stub shorter than the entry is not")
}

// A transient failure older than the retry window is not reported on the article, so opening it asks for
// the page again; a recent one, or a permanent one, still is.
func TestStaleTransientFailureIsNotReported(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, whole, teaser := textFeed(t, e)
	const at = 1000
	window := int64(TransientRetryAfter / time.Second)
	require.NoError(t, e.db.SaveFulltext(e.ctx, teaser, at, FulltextSave{Error: "503", ErrorTransient: true}))
	require.NoError(t, e.db.SaveFulltext(e.ctx, whole, at, FulltextSave{Error: "404"}))
	reported := func(id, now int64) bool {
		det, _, err := e.db.GetItem(e.ctx, id, now)
		require.NoError(t, err)
		return det.Fulltext.Error != nil
	}
	require.True(t, reported(teaser, at+window), "a transient failure within the window")
	require.False(t, reported(teaser, at+window+1), "a transient failure past the window")
	require.True(t, reported(whole, at+window+1), "a permanent failure")
}

// The reading-length filter counts the words of the text the article shows, in every case: the article's
// own choice, the feed's, the global switch, no stored page or a shorter or longer one, and an entry cut
// short or whole.
func TestReadingLengthFilterCountsTheTextShown(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	feed, whole, teaser := textFeed(t, e)
	const entryWords, shorter, longer = 1000, 500, 2000 // 5, 3 and 9 minutes
	e.exec("UPDATE items SET word_count = ? WHERE feed_id = ?", entryWords, feed)
	listed := func(id int64, minutes int64) bool {
		cards, _, err := e.db.ListCards(e.ctx, CardQuery{View: "all", FeedID: feed, MinMinutes: int(minutes), MaxMinutes: int(minutes)})
		require.NoError(t, err)
		for _, c := range cards {
			if c.ID == id {
				return true
			}
		}
		return false
	}
	shown := map[string]int{}
	for _, all := range []bool{false, true} {
		for _, item := range []*int{nil, new(0), new(1)} {
			for _, fm := range []string{TextAdapt, TextWeb, TextFeed} {
				for _, pageWords := range []int{0, shorter, longer} {
					for _, id := range []int64{whole, teaser} {
						art := "none"
						if item != nil {
							art = strconv.Itoa(*item)
						}
						name := fmt.Sprint("all=", all, " article=", art, " feed=", fm, " page=", pageWords, " teaser=", id == teaser)
						e.setAll(all)
						e.setFeedText(feed, fm)
						_, err := e.db.SetTextChoice(e.ctx, id, TextChoice{SetMode: true, Mode: item})
						require.NoError(t, err)
						e.exec("DELETE FROM item_fulltext WHERE item_id = ?", id)
						if pageWords > 0 {
							e.extraction(id, pageWords)
						}
						// The expected text follows from the rule itself, not from what the statement under test says.
						effective := 0
						switch {
						case item != nil:
							effective = *item
						case fm == TextWeb:
							effective = 1
						case fm == TextFeed:
						case all, id == teaser:
							effective = 1
						}
						showsWeb := pageWords > 0 && (item != nil && *item == 1 || effective == 1 && pageWords >= entryWords)
						det, _, err := e.db.GetItem(e.ctx, id, e.clk.Now().Unix())
						require.NoError(t, err)
						require.Equal(t, map[bool]string{true: ShowingWeb, false: ShowingFeed}[showsWeb], det.Fulltext.Showing, name)
						want := int64(entryWords)
						if showsWeb {
							want = int64(pageWords)
						}
						require.Equal(t, want, det.WordCount, name)
						shown[det.Fulltext.Showing]++
						m := (want + wordsPerMinute - 1) / wordsPerMinute
						require.True(t, listed(id, m), name)
						for _, other := range []int64{entryWords, shorter, longer} {
							if om := (other + wordsPerMinute - 1) / wordsPerMinute; om != m {
								require.False(t, listed(id, om), "%s: listed at %d minutes", name, om)
							}
						}
					}
				}
			}
		}
	}
	require.NotZero(t, shown[ShowingWeb])
	require.NotZero(t, shown[ShowingFeed])
}

// A choice made on one article reaches the next one of the feed, and the two are stored in one write.
func TestTextChoiceCarriesToTheFeed(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	feed, whole, teaser := textFeed(t, e)
	e.fetchBody(e.addFeed("https://ex.com/second"), rss(spec{guid: "other", body: "<p>Only the start.</p>"}))
	other := scalar[int64](t, e.db.Reader(), "SELECT id FROM items WHERE url = 'https://ex.com/other'")
	eff := func(id int64) int {
		it, _, err := e.db.GetFulltextItem(e.ctx, id)
		require.NoError(t, err)
		return it.Effective
	}
	got, err := e.db.SetTextChoice(e.ctx, whole, TextChoice{SetMode: true, Mode: new(1), Feed: TextWeb})
	require.NoError(t, err)
	require.Equal(t, TextStored{Found: true, Feed: feed, WasFeed: TextAdapt}, got)
	require.Equal(t, 1, eff(whole))
	require.Equal(t, 1, scalar[int](t, e.db.Reader(), "SELECT fulltext FROM feeds WHERE id = ?", feed))
	e.exec("UPDATE items SET fulltext_mode = NULL WHERE id = ?", whole)
	require.Equal(t, 1, eff(whole), "the feed's choice, with none on the article")

	got, err = e.db.SetTextChoice(e.ctx, whole, TextChoice{Feed: TextWeb})
	require.NoError(t, err)
	require.Zero(t, got.Feed, "nothing changed")

	e.exec("UPDATE items SET fulltext_mode = 1 WHERE id = ?", whole)
	got, err = e.db.SetTextChoice(e.ctx, whole, TextChoice{SetMode: true, Mode: new(0), Feed: TextFeed})
	require.NoError(t, err)
	require.Equal(t, TextStored{Found: true, Feed: feed, WasMode: new(1), WasFeed: TextWeb}, got, "what the two had before")
	require.Equal(t, 0, eff(teaser), "the next article of the feed, a teaser, stays on the feed's text")
	require.Equal(t, 1, eff(other), "another feed keeps its own choice")
	require.Equal(t, 0, scalar[int](t, e.db.Reader(), "SELECT fulltext FROM feeds WHERE id = ?", feed))
	require.Equal(t, fmt.Sprintf("[%d]", feed), scalar[string](t, e.db.Reader(), "SELECT value FROM settings WHERE key = ?", SettingFeedTextOnly))

	got, err = e.db.SetTextChoice(e.ctx, teaser, TextChoice{Feed: TextAdapt})
	require.NoError(t, err)
	require.Equal(t, feed, got.Feed)
	require.Equal(t, 1, eff(teaser))
	require.Equal(t, 0, e.count("SELECT count(*) FROM settings WHERE key = ?", SettingFeedTextOnly), "no row when the list is empty")

	got, err = e.db.SetTextChoice(e.ctx, 999, TextChoice{Feed: TextWeb})
	require.NoError(t, err)
	require.Equal(t, TextStored{}, got)
}

// The archive feed keeps no choice, and a deleted feed leaves none behind for a feed that gets its id.
func TestTextChoiceLifetime(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	feed, whole, _ := textFeed(t, e)
	other := e.addFeed("https://other.example/feed")
	e.setFeedText(other, TextFeed)
	e.setFeedText(feed, TextFeed)
	e.exec("UPDATE items SET starred = 1 WHERE id = ?", whole)
	require.NoError(t, e.db.DeleteFeed(e.ctx, feed, false))
	require.Equal(t, fmt.Sprintf("[%d]", other), scalar[string](t, e.db.Reader(), "SELECT value FROM settings WHERE key = ?", SettingFeedTextOnly))
	got, err := e.db.SetTextChoice(e.ctx, whole, TextChoice{SetMode: true, Mode: new(1), Feed: TextWeb})
	require.NoError(t, err)
	require.True(t, got.Found)
	require.Zero(t, got.Feed, "the archive feed")
	require.Equal(t, 0, e.count("SELECT count(*) FROM feeds WHERE disabled_reason = 'archive' AND fulltext = 1"))
}

// An earlier release has no kipple_cut_short function: the stored schema must never name it.
func TestSchemaDoesNotNameTheCutShortFunction(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	require.Zero(t, e.count("SELECT count(*) FROM sqlite_schema WHERE sql LIKE '%' || ? || '%'", cutShortFunc))
}

// ftFixture is one feed with two items: a (mode NULL) and b (mode forced 0).
func ftFixture(t *testing.T, e *env, feedFT bool) (feed, a, b int64) {
	t.Helper()
	feed = e.addFeed("https://ex.com/feed")
	e.fetchBody(feed, rss(complete(2)...))
	e.exec("UPDATE feeds SET fulltext = ? WHERE id = ?", feedFT, feed)
	var ids []int64
	rows, err := e.db.reader.Query("SELECT id FROM items WHERE feed_id = ? ORDER BY id", feed)
	require.NoError(t, err)
	for rows.Next() {
		var id int64
		require.NoError(t, rows.Scan(&id))
		ids = append(ids, id)
	}
	require.NoError(t, rows.Close())
	require.Len(t, ids, 2)
	e.exec("UPDATE items SET fulltext_mode = 0 WHERE id = ?", ids[1])
	return feed, ids[0], ids[1]
}

func (e *env) setAll(v any) {
	e.t.Helper()
	require.NoError(e.t, e.db.SetSettings(e.ctx, map[string]any{SettingFulltextAll: v}))
}

func TestFulltextAllCacheFlipsImmediately(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	require.False(t, e.db.FulltextAll(e.ctx))
	e.setAll(true)
	require.True(t, e.db.FulltextAll(e.ctx))
	e.setAll(nil) // null resets to the default
	require.False(t, e.db.FulltextAll(e.ctx))
	e.setAll(true)
	require.True(t, e.db.FulltextAll(e.ctx))
	e.setAll(false)
	require.False(t, e.db.FulltextAll(e.ctx))
}

func TestFulltextAllGetFulltextItemAndSnapshot(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	feed, a, b := ftFixture(t, e, false)
	eff := func(id int64) int {
		it, ok, err := e.db.GetFulltextItem(e.ctx, id)
		require.NoError(t, err)
		require.True(t, ok)
		return it.Effective
	}
	require.Equal(t, 0, eff(a))
	require.False(t, e.snap(feed).Fulltext)
	e.setAll(true)
	require.Equal(t, 1, eff(a), "follows the switch (feed is off)")
	require.Equal(t, 0, eff(b), "item override 0 wins")
	require.True(t, e.snap(feed).Fulltext, "ingest picks new items for a feed that is off")
	e.exec("UPDATE items SET fulltext_mode = 1 WHERE id = ?", a)
	e.setAll(false)
	require.Equal(t, 1, eff(a), "item override 1 wins")
	require.False(t, e.snap(feed).Fulltext)
	// Flipping the switch backfills nothing.
	e.setAll(true)
	require.Equal(t, 0, e.count("SELECT count(*) FROM item_fulltext"))
	require.Equal(t, 0, e.count("SELECT count(*) FROM items WHERE fulltext_mode IS NULL"), "no stored mode was touched")
}

func TestFulltextAllGuardedSave(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, a, b := ftFixture(t, e, false)
	url := func(id int64) string {
		return scalar[string](t, e.db.Reader(), "SELECT url FROM items WHERE id = ?", id)
	}
	save := FulltextSave{HTML: "<p>x</p>", Text: "x", WordCount: 1}
	ok, err := e.db.SaveFulltextIfURL(e.ctx, a, url(a), 10, save)
	require.NoError(t, err)
	require.False(t, ok, "feed off, switch off: dropped")
	e.setAll(true)
	ok, err = e.db.SaveFulltextIfURL(e.ctx, a, url(a), 10, save)
	require.NoError(t, err)
	require.True(t, ok, "switch on: saved")
	ok, err = e.db.SaveFulltextIfURL(e.ctx, b, url(b), 10, save)
	require.NoError(t, err)
	require.False(t, ok, "item forced off: dropped even with the switch on")
}

func TestFulltextAllItemDetailAndBootstrap(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	_, a, b := ftFixture(t, e, false)
	e.exec("INSERT INTO item_fulltext (item_id, content_html, content_text, word_count, extracted_at) VALUES (?, '<p>FULL</p>', 'FULL', 3000, 1)", a)
	e.exec("INSERT INTO item_fulltext (item_id, content_html, content_text, word_count, extracted_at) VALUES (?, '<p>FULLB</p>', 'FULLB', 3000, 1)", b)
	now := e.clk.Now().Unix()
	det, ok, err := e.db.GetItem(e.ctx, a, now)
	require.NoError(t, err)
	require.True(t, ok)
	require.Equal(t, 0, det.Fulltext.Effective)
	require.True(t, det.Fulltext.Available)
	require.NotEqual(t, "<p>FULL</p>", det.ContentHTML)

	e.setAll(true)
	det, _, _ = e.db.GetItem(e.ctx, a, now)
	require.Equal(t, 1, det.Fulltext.Effective)
	require.Nil(t, det.Fulltext.Mode)
	require.Equal(t, "<p>FULL</p>", det.ContentHTML, "content selection follows the switch")
	det, _, _ = e.db.GetItem(e.ctx, b, now)
	require.Equal(t, 0, det.Fulltext.Effective, "item override 0")
	require.NotEqual(t, "<p>FULLB</p>", det.ContentHTML)

	feeds, err := e.db.UIFeeds(e.ctx, StatusEnv{Now: e.clk.Now()})
	require.NoError(t, err)
	require.Len(t, feeds, 1)
	require.False(t, feeds[0].Fulltext, "the feed's own flag is unchanged")
}

func TestFulltextAllStubEffective(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	feed, _, _ := ftFixture(t, e, false)
	e.fetchBody(feed, rss(complete(70)...))
	e.exec("UPDATE feeds SET retention = 50 WHERE id = ?", feed)
	_, err0 := e.db.TrimOnly(e.ctx, feed, "retention")
	require.NoError(t, err0)
	now := e.clk.Now().Unix()
	require.Positive(t, e.count("SELECT count(*) FROM trimmed_items WHERE feed_id = ?", feed))
	a := scalar[int64](t, e.db.Reader(), "SELECT id FROM trimmed_items WHERE feed_id = ? LIMIT 1", feed)
	det, ok, err := e.db.GetItem(e.ctx, a, now)
	require.NoError(t, err)
	require.True(t, ok)
	require.True(t, det.Trimmed)
	require.Equal(t, 0, det.Fulltext.Effective)
	e.setAll(true)
	det, _, _ = e.db.GetItem(e.ctx, a, now)
	require.Equal(t, 1, det.Fulltext.Effective)
}

func TestFulltextAllHold(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	feed, a, b := ftFixture(t, e, false)
	list := func() map[int64]bool {
		got := map[int64]bool{}
		_, _, err := e.db.StreamIDs(e.ctx, StreamFilter{FeedID: feed, HoldCut: 1}, IDPage{N: 100}, func(id int64) error { got[id] = true; return nil })
		require.NoError(t, err)
		return got
	}
	content := func() map[int64]bool {
		got := map[int64]bool{}
		require.NoError(t, e.db.StreamItems(e.ctx, []int64{a, b}, true, 1, func(r *ContentRow) error { got[r.ID] = true; return nil }))
		return got
	}
	unread := func() int64 {
		rows, err := e.db.UnreadCounts(e.ctx, 1)
		require.NoError(t, err)
		var n int64
		for _, r := range rows {
			n += r.Count
		}
		return n
	}
	e.db.MarkFulltextPending(a, b) // both were queued by the ingest pool
	// Hold cut of 1: every item counts as younger than the hold window, so only
	// items that are not full text are visible.
	require.Equal(t, map[int64]bool{a: true, b: true}, list())
	require.Equal(t, map[int64]bool{a: true, b: true}, content())
	require.EqualValues(t, 2, unread())

	e.setAll(true)
	require.Equal(t, map[int64]bool{b: true}, list(), "a is held now (b is forced off)")
	require.Equal(t, map[int64]bool{b: true}, content())
	require.EqualValues(t, 1, unread())

	// Mark-all-as-read skips the held item too.
	_, err := e.db.MarkAllReadBatched(e.ctx, MarkScope{FeedID: feed, HoldCut: 1, HoldPending: e.db.HoldPending()}, 1<<62, e.clk.Now().Unix())
	require.NoError(t, err)
	require.Equal(t, 1, e.count("SELECT read FROM items WHERE id = ?", b))
	require.Equal(t, 0, e.count("SELECT read FROM items WHERE id = ?", a))

	// A stored result releases the hold.
	e.exec("INSERT INTO item_fulltext (item_id, content_html, extracted_at) VALUES (?, '<p>x</p>', 1)", a)
	require.Equal(t, map[int64]bool{a: true, b: true}, list())
}

func TestFavoritesDroppedWithFolderAndFeed(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	fo, err := e.db.CreateFolder(e.ctx, "News", 0, 5)
	require.NoError(t, err)
	fo2, err := e.db.CreateFolder(e.ctx, "Other", 0, 6)
	require.NoError(t, err)
	f1 := e.addFeed("https://ex.com/one")
	f2 := e.addFeed("https://ex.com/two")
	s := func(n int64) string { return strconv.FormatInt(n, 10) }
	favs := []any{
		map[string]any{"t": "folder", "id": s(fo.ID)}, map[string]any{"t": "folder", "id": s(fo2.ID)},
		map[string]any{"t": "feed", "id": s(f1)}, map[string]any{"t": "feed", "id": s(f2)},
	}
	require.NoError(t, e.db.SetSettings(e.ctx, map[string]any{SettingFavorites: favs}))
	get := func() string {
		return scalar[string](t, e.db.Reader(), "SELECT value FROM settings WHERE key = ?", SettingFavorites)
	}

	_, err = e.db.DeleteFolder(e.ctx, fo.ID)
	require.NoError(t, err)
	require.JSONEq(t, fmt.Sprintf(`[{"t":"folder","id":"%d"},{"t":"feed","id":"%d"},{"t":"feed","id":"%d"}]`, fo2.ID, f1, f2), get())

	require.NoError(t, e.db.DeleteFeed(e.ctx, f1, false))
	_, err = e.db.Unsubscribe(e.ctx, []FeedRef{{ID: f2}})
	require.NoError(t, err)
	require.JSONEq(t, fmt.Sprintf(`[{"t":"folder","id":"%d"}]`, fo2.ID), get())

	// No stored row: deleting still works and writes nothing.
	require.NoError(t, e.db.SetSettings(e.ctx, map[string]any{SettingFavorites: nil}))
	f3 := e.addFeed("https://ex.com/three")
	require.NoError(t, e.db.DeleteFeed(e.ctx, f3, false))
	require.Equal(t, 0, e.count("SELECT count(*) FROM settings WHERE key = ?", SettingFavorites))
}

func TestFulltextAllCancelledContextDoesNotPoisonCache(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	e.setAll(true) // invalidates: the next read is a cache miss
	cctx, cancel := context.WithCancel(e.ctx)
	cancel()
	// The miss loads under a context that survives the caller's cancellation, so
	// even a dead request gets the real value...
	require.True(t, e.db.FulltextAll(cctx))
	// ...and whatever it cached is the truth for the next, healthy caller.
	require.True(t, e.db.FulltextAll(e.ctx))
}

func TestBoolCacheSkipsFailedLoads(t *testing.T) {
	t.Parallel()
	var c boolCache
	calls := 0
	fail := func() (bool, error) { calls++; return false, errors.New("boom") }
	require.False(t, c.get(fail))
	require.False(t, c.get(fail))
	require.Equal(t, 2, calls, "a failed load is retried, never cached")
	require.True(t, c.get(func() (bool, error) { return true, nil }))
	require.True(t, c.get(fail), "a good value is cached")
}

func TestNormalizeFavoriteID(t *testing.T) {
	t.Parallel()
	for in, want := range map[string]string{"7": "7", "007": "7", "9223372036854775807": "9223372036854775807"} {
		got, ok := NormalizeFavoriteID(in)
		require.True(t, ok, in)
		require.Equal(t, want, got)
	}
	for _, in := range []string{"", "0", "000", "-1", "+5", "1a", "9223372036854775808", "9999999999999999999"} {
		_, ok := NormalizeFavoriteID(in)
		require.False(t, ok, in)
	}
}

// Every path that deletes a folder or feed cleans its favorite in the same
// transaction: the Reader API label rename-merge and disable-tag, too.
func TestFavoritesDroppedByReaderLabelPaths(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	a, err := e.db.CreateFolder(e.ctx, "A", 0, 5)
	require.NoError(t, err)
	b, err := e.db.CreateFolder(e.ctx, "B", 0, 6)
	require.NoError(t, err)
	c, err := e.db.CreateFolder(e.ctx, "C", 0, 7)
	require.NoError(t, err)
	s := func(n int64) string { return strconv.FormatInt(n, 10) }
	// "0" + s(id) is a legacy spelling written before ids were normalised.
	favs := []any{
		map[string]any{"t": "folder", "id": "0" + s(a.ID)}, map[string]any{"t": "folder", "id": s(b.ID)},
		map[string]any{"t": "folder", "id": s(c.ID)}, map[string]any{"t": "feed", "id": s(a.ID)},
	}
	require.NoError(t, e.db.SetSettings(e.ctx, map[string]any{SettingFavorites: favs}))
	get := func() string {
		return scalar[string](t, e.db.Reader(), "SELECT value FROM settings WHERE key = ?", SettingFavorites)
	}

	// Merge A into B: A is deleted, so its favorite (legacy spelling) goes.
	require.NoError(t, renameLabel(e.ctx, e.db, a.ID, "B"))
	require.JSONEq(t, fmt.Sprintf(`[{"t":"folder","id":"%d"},{"t":"folder","id":"%d"},{"t":"feed","id":"%d"}]`, b.ID, c.ID, a.ID), get())

	// A plain rename deletes nothing.
	require.NoError(t, renameLabel(e.ctx, e.db, b.ID, "B2"))
	require.Contains(t, get(), fmt.Sprintf(`"id":"%d"`, b.ID))

	_, err = e.db.DeleteFolder(e.ctx, c.ID) // disable-tag's delete
	require.NoError(t, err)
	require.JSONEq(t, fmt.Sprintf(`[{"t":"folder","id":"%d"},{"t":"feed","id":"%d"}]`, b.ID, a.ID), get())

	// The default folder is never deleted, so its favorite stays.
	require.NoError(t, e.db.SetSettings(e.ctx, map[string]any{SettingFavorites: []any{map[string]any{"t": "folder", "id": "1"}}}))
	_, err = e.db.DeleteFolder(e.ctx, 1)
	require.ErrorIs(t, err, ErrDefaultFolder)
	require.JSONEq(t, `[{"t":"folder","id":"1"}]`, get())
}

func TestMergedSettingsNormalizesFavorites(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	e.exec(`INSERT INTO settings (key, value) VALUES (?, ?)`, SettingFavorites,
		`[{"t":"feed","id":"007"},{"t":"feed","id":"7"},{"t":"feed","id":"0"},{"t":"tag","id":"3"}]`)
	m, err := e.db.MergedSettings(e.ctx)
	require.NoError(t, err)
	require.Equal(t, []any{map[string]any{"t": "feed", "id": "7"}}, m[SettingFavorites])
}

func TestHoldIgnoresItemsTheQueueNeverAccepted(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	feed, a, b := ftFixture(t, e, true) // a follows the feed (full text); b is forced off
	require.NotZero(t, b)
	held := func() bool {
		got := false
		require.NoError(t, e.db.StreamItems(e.ctx, []int64{a}, true, 1, func(r *ContentRow) error { got = true; return nil }))
		return !got
	}
	_ = feed
	require.False(t, held(), "never queued: not held")
	e.db.MarkFulltextPending(a)
	require.True(t, held())
	e.db.ClearFulltextPending(a)
	require.False(t, held())
}

func TestFeedFulltextNowUsesCurrentState(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	feed := e.addFeed("https://ex.com/feed")
	on, err := e.db.FeedFulltextNow(e.ctx, feed)
	require.NoError(t, err)
	require.False(t, on)
	e.exec("UPDATE feeds SET fulltext = 1 WHERE id = ?", feed)
	on, _ = e.db.FeedFulltextNow(e.ctx, feed)
	require.True(t, on)
	e.exec("UPDATE feeds SET fulltext = 0 WHERE id = ?", feed)
	on, _ = e.db.FeedFulltextNow(e.ctx, feed)
	require.False(t, on, "a feed that adapts fetches a page only when an article is opened")
	require.False(t, e.snap(feed).Fulltext)
	e.setAll(true)
	on, _ = e.db.FeedFulltextNow(e.ctx, feed)
	require.True(t, on)
	require.True(t, e.snap(feed).Fulltext)
	e.setFeedText(feed, TextFeed)
	on, _ = e.db.FeedFulltextNow(e.ctx, feed)
	require.False(t, on, "the feed's own choice beats the global switch")
	require.False(t, e.snap(feed).Fulltext)
}

// Reading time follows the text the reader shows: the stored extraction's while full text is in effect and an
// extraction succeeded, the feed's own otherwise. The list filter, the card, the item and a mark by length agree.
func TestReadingLengthFollowsShownText(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	feed, a, b := ftFixture(t, e, true)
	e.exec("UPDATE items SET word_count = 40 WHERE feed_id = ?", feed)
	e.exec("INSERT INTO item_fulltext (item_id, content_html, content_text, word_count, extracted_at) VALUES (?, '<p>long</p>', 'long', 3000, 1)", a)
	e.exec("INSERT INTO item_fulltext (item_id, content_html, content_text, word_count, extracted_at, error) VALUES (?, NULL, '', 0, 1, 'boom')", b)
	listed := func(q CardQuery) []int64 {
		cards, _, err := e.db.ListCards(e.ctx, q)
		require.NoError(t, err)
		var ids []int64
		for _, c := range cards {
			ids = append(ids, c.ID)
		}
		return ids
	}
	long := CardQuery{View: "all", MinMinutes: 8, Limit: 10}
	require.Equal(t, []int64{a}, listed(long), "the extraction's 3000 words, not the feed's 40; a failed extraction does not count")
	cards, _, err := e.db.ListCards(e.ctx, CardQuery{View: "all", IDs: []int64{a}})
	require.NoError(t, err)
	require.Equal(t, readingMinutes(3000), cards[0].ReadingMinutes)
	det, ok, err := e.db.GetItem(e.ctx, a, e.clk.Now().Unix())
	require.NoError(t, err)
	require.True(t, ok)
	require.Equal(t, readingMinutes(3000), det.ReadingMinutes)

	// Full text in effect but the extraction failed: the reader shows the feed's text, so the count is its 40 words
	// and the article has a known length.
	e.exec("UPDATE items SET fulltext_mode = NULL WHERE id = ?", b)
	require.Equal(t, []int64{b}, listed(CardQuery{View: "all", MaxMinutes: 1, Limit: 10}))
	require.Empty(t, listed(CardQuery{View: "all", UnknownLength: true, Limit: 10}))
	cards, _, err = e.db.ListCards(e.ctx, CardQuery{View: "all", IDs: []int64{b}})
	require.NoError(t, err)
	require.EqualValues(t, 40, cards[0].WordCount)
	e.exec("UPDATE items SET fulltext_mode = 0 WHERE id = ?", b)

	// Full text off: the extraction row stays, but the reader shows the feed's own text.
	e.exec("UPDATE feeds SET fulltext = 0 WHERE id = ?", feed)
	require.Empty(t, listed(long))
	require.ElementsMatch(t, []int64{a, b}, listed(CardQuery{View: "all", MaxMinutes: 1, Limit: 10}))

	// A mark by length takes the same rows as the list.
	e.exec("UPDATE feeds SET fulltext = 1 WHERE id = ?", feed)
	max, err := e.db.MaxCommittedID(e.ctx)
	require.NoError(t, err)
	require.NoError(t, e.db.WithWrite(e.ctx, func(ctx context.Context, tx *sql.Tx) error {
		_, err := MarkScopeRead(ctx, tx, MarkScope{}, MarkFilter{MinMinutes: 8}, max, 1)
		return err
	}))
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE read = 1"))
	require.Equal(t, 1, e.count("SELECT count(*) FROM items WHERE read = 1 AND id = "+strconv.FormatInt(a, 10)))
}

// The reading-time filters ask which text is shown only where the answer can differ, and still agree with the
// count on the card whatever the two counts, the choices and the switch are.
func TestReadingFiltersAgreeWithTheCard(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	counts := []int{0, 40, 600, 2500}
	pages := []int{-2, -1, 5, 600, 2500} // -2: no page stored; -1: a failed one
	var feeds []int64
	for _, body := range []string{"<p>Only the start.</p>", wholeEntry} {
		specs := numbered(len(counts) * len(pages) * 3)
		name := fmt.Sprintf("f%d", len(feeds))
		for i := range specs {
			specs[i].guid, specs[i].body = name+specs[i].guid, body
		}
		feed := e.addFeed("https://ex.com/" + name)
		e.fetchBody(feed, rss(specs...))
		first := scalar[int64](t, e.db.Reader(), "SELECT min(id) FROM items WHERE feed_id = ?", feed)
		next := first
		for _, c := range counts {
			for _, p := range pages {
				for _, mode := range []any{nil, 0, 1} {
					e.exec("UPDATE items SET word_count = ?, fulltext_mode = ? WHERE id = ?", c, mode, next)
					switch p {
					case -2:
					case -1:
						e.exec("INSERT INTO item_fulltext (item_id, content_html, word_count, extracted_at, error) VALUES (?, NULL, 0, 1, 'boom')", next)
					default:
						e.exec("INSERT INTO item_fulltext (item_id, content_html, word_count, extracted_at) VALUES (?, '<p>page</p>', ?, 1)", next, p)
					}
					next = scalar[int64](t, e.db.Reader(), "SELECT COALESCE(min(id), 0) FROM items WHERE feed_id = ? AND id > ?", feed, next)
				}
			}
		}
		require.Zero(t, next, "every item was set up")
		feeds = append(feeds, feed)
	}
	matches := func(q CardQuery, words int64) bool {
		if q.UnknownLength {
			return words == 0
		}
		return words > int64(max(q.MinMinutes-1, 0))*wordsPerMinute && (q.MaxMinutes == 0 || words <= int64(q.MaxMinutes)*wordsPerMinute)
	}
	list := func(q CardQuery) []Card {
		q.View, q.Limit = "all", CardMaxLimit
		cards, _, err := e.db.ListCards(e.ctx, q)
		require.NoError(t, err)
		return cards
	}
	for _, all := range []bool{false, true} {
		e.setAll(all)
		for _, fm := range []string{TextAdapt, TextWeb, TextFeed} {
			for _, feed := range feeds {
				e.setFeedText(feed, fm)
				cards := list(CardQuery{FeedID: feed})
				require.Len(t, cards, len(counts)*len(pages)*3)
				for _, f := range []CardQuery{{MinMinutes: 1}, {MaxMinutes: 1}, {MinMinutes: 3, MaxMinutes: 5}, {MinMinutes: 8}, {MaxMinutes: 11}, {UnknownLength: true}} {
					var want, got []int64
					for _, c := range cards {
						if matches(f, c.WordCount) {
							want = append(want, c.ID)
						}
					}
					f.FeedID = feed
					for _, c := range list(f) {
						got = append(got, c.ID)
					}
					require.Equal(t, want, got, "all=%v feed=%s filter=%+v", all, fm, f)
				}
			}
		}
	}
}

// readLists is a test helper: the ids of an "all" list with the given reading filter, plain or as a search.
func (e *env) readLists(t *testing.T, q CardQuery) (plain, search []int64) {
	t.Helper()
	q.View, q.Limit = "all", 10
	cards, _, err := e.db.ListCards(e.ctx, q)
	require.NoError(t, err)
	for _, c := range cards {
		plain = append(plain, c.ID)
	}
	q.Query = "title "
	cards, _, _, err = e.db.ListCardsFB(e.ctx, q)
	require.NoError(t, err)
	for _, c := range cards {
		search = append(search, c.ID)
	}
	return plain, search
}

// The extraction's count is used only where the reader shows the extraction: an item forced off keeps the feed's
// count, an item forced on counts the extraction even on a feed with full text off, and fetch.fulltext_all applies
// to every item that is not forced off. The plain list and the search list agree in each case.
func TestReadingLengthFollowsEffectiveMode(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	feed, a, b := ftFixture(t, e, false) // feed full text off; a has no mode, b is forced off
	e.exec("UPDATE items SET word_count = 40 WHERE feed_id = ?", feed)
	for _, id := range []int64{a, b} {
		e.exec("INSERT INTO item_fulltext (item_id, content_html, content_text, word_count, extracted_at) VALUES (?, '<p>long</p>', 'long', 3000, 1)", id)
	}
	long := CardQuery{MinMinutes: 8}
	short := CardQuery{MaxMinutes: 1}
	both := func(q CardQuery, want ...int64) {
		t.Helper()
		plain, search := e.readLists(t, q)
		require.ElementsMatch(t, want, plain)
		require.ElementsMatch(t, want, search)
	}

	// Full text off everywhere: both items show the feed's 40 words.
	both(long)
	both(short, a, b)

	// An item forced on counts its extraction although its feed has full text off.
	e.exec("UPDATE items SET fulltext_mode = 1 WHERE id = ?", a)
	both(long, a)
	both(short, b)

	// An item forced off keeps the feed's count even with a successful extraction, and under the global switch.
	e.exec("UPDATE items SET fulltext_mode = NULL WHERE id = ?", a)
	e.setAll(true)
	both(long, a)
	both(short, b)
	e.setAll(false)
	both(long)
	both(short, a, b)

	// The card's own count and minutes follow the same rule in a search.
	e.exec("UPDATE items SET fulltext_mode = 1 WHERE id = ?", a)
	cards, _, _, err := e.db.ListCardsFB(e.ctx, CardQuery{View: "all", Query: "title ", Limit: 10})
	require.NoError(t, err)
	words := map[int64]int64{}
	for _, c := range cards {
		words[c.ID] = c.WordCount
	}
	require.Equal(t, map[int64]int64{a: 3000, b: 40}, words)
}

// An item with no feed words but a successful extraction is not "unknown length", and an item whose feed text
// has words but whose extraction counted none is.
func TestUnknownLengthFollowsShownText(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	feed, a, b := ftFixture(t, e, true)
	e.exec("UPDATE items SET fulltext_mode = NULL WHERE feed_id = ?", feed)
	unknown := func(want ...int64) {
		t.Helper()
		plain, search := e.readLists(t, CardQuery{UnknownLength: true})
		require.ElementsMatch(t, want, plain)
		require.ElementsMatch(t, want, search)
	}

	// Feed text of 40 words and an extraction of 3000: the length is known.
	e.exec("UPDATE items SET word_count = 40 WHERE feed_id = ?", feed)
	e.exec("INSERT INTO item_fulltext (item_id, content_html, content_text, word_count, extracted_at) VALUES (?, '<p>long</p>', 'long', 3000, 1)", a)
	unknown()

	// A feed text with no words and an extraction of 3000: still known.
	e.exec("UPDATE items SET word_count = 0 WHERE id = ?", a)
	unknown()

	// Feed text of 40 words and a successful extraction with none: the shorter page is not shown, so known.
	e.exec("UPDATE items SET word_count = 40 WHERE id = ?", b)
	e.exec("INSERT INTO item_fulltext (item_id, content_html, content_text, word_count, extracted_at) VALUES (?, '<p></p>', '', 0, 1)", b)
	unknown()
	// The article's own choice shows that empty page: unknown.
	e.exec("UPDATE items SET fulltext_mode = 1 WHERE id = ?", b)
	unknown(b)
	e.exec("UPDATE items SET fulltext_mode = NULL WHERE id = ?", b)

	// Full text off: both show the feed's own text, so a (no words) is unknown and b is not.
	e.exec("UPDATE feeds SET fulltext = 0 WHERE id = ?", feed)
	unknown(a)
}
