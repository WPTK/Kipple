package api

import (
	"net/http"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/sanitize"
)

// adaptFeed is a feed with no full text choice whose own site is the article server, so an entry
// of it can be taken as cut short.
func (h *harness) adaptFeed(site *ftSite) int64 {
	h.t.Helper()
	feed := h.addFeed("Adapt", 0)
	h.exec("UPDATE feeds SET site_url = ?, allow_private_net = 1, host = '127.0.0.1' WHERE id = ?", site.URL+"/", feed)
	return feed
}

// adaptItem is an entry of that feed with text as its own content.
func (h *harness) adaptItem(site *ftSite, feed int64, text string) int64 {
	h.t.Helper()
	id := h.addItem(feed, seedItem{Text: text, Words: sanitize.WordCount(text)})
	h.exec("UPDATE items SET url = ? WHERE id = ?", site.URL+"/posts/"+sid(id)+".html", id)
	return id
}

const teaserText = "Only the start of it."

// wholeText is a complete entry with more words than the article server's page.
var wholeText = strings.Repeat("One more sentence of a whole entry. ", 600)

func (h *harness) opened(c *http.Cookie, id int64) (det, ft map[string]any) {
	h.t.Helper()
	code, det, _ := h.api(c, "GET", "/api/items/"+sid(id), "")
	require.Equal(h.t, 200, code)
	return det, det["fulltext"].(map[string]any)
}

func (h *harness) switchText(c *http.Cookie, id int64, body string) map[string]any {
	h.t.Helper()
	code, res, raw := h.api(c, "POST", "/api/items/"+sid(id)+"/fulltext", body)
	require.Equal(h.t, 200, code, raw.Body.String())
	return res
}

// With no setting changed, a teaser-only entry is to be read as its web page, and asking for it
// serves that page.
func TestTeaserEntryOpensOnItsWebPage(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	site := newFTSite(t)
	id := h.adaptItem(site, h.adaptFeed(site), teaserText)

	det, ft := h.opened(c, id)
	require.EqualValues(t, 1, ft["effective"])
	require.Equal(t, "adapt", ft["source"])
	require.Equal(t, "adapt", ft["feed_mode"])
	require.Equal(t, "feed", ft["showing"], "nothing fetched yet")
	require.Nil(t, ft["mode"])
	require.Contains(t, det["content_html"], teaserText)
	require.EqualValues(t, 0, site.hits.Load(), "reading an article fetches nothing by itself")

	res := h.switchText(c, id, "{}")
	require.Equal(t, "ok", res["status"])
	require.Equal(t, "web", res["showing"])
	require.Contains(t, res["content_html"], "quick brown fox")

	det, ft = h.opened(c, id)
	require.Equal(t, "web", ft["showing"])
	require.Contains(t, det["content_html"], "quick brown fox")
	require.Nil(t, ft["mode"], "no choice was stored")
	require.Zero(t, h.count("SELECT count(*) FROM feeds WHERE fulltext = 1"))
}

// A page that cannot be fetched leaves the feed's text, and the answer says no one chose the page.
func TestTeaserEntryKeepsItsTextWhenThePageFails(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	site := newFTSite(t)
	site.fail.Store(true)
	id := h.adaptItem(site, h.adaptFeed(site), teaserText)

	res := h.switchText(c, id, "{}")
	require.Equal(t, "error", res["status"])
	require.Equal(t, "feed", res["showing"])
	require.Equal(t, "adapt", res["source"])
	require.Nil(t, res["content_html"])
	require.NotContains(t, res, "fulltext", "nothing was chosen and the page is not shown")
	det, ft := h.opened(c, id)
	require.Equal(t, "feed", ft["showing"])
	require.Contains(t, det["content_html"], teaserText)

	// A tap asks again.
	site.fail.Store(false)
	code, res, _ := h.api(c, "POST", "/api/items/"+sid(id)+"/fulltext?refresh=1", `{"mode":1,"feed_mode":"web"}`)
	require.Equal(t, 200, code)
	require.Equal(t, "ok", res["status"])
	require.Equal(t, "web", res["showing"])
}

// A tap for a page that cannot be fetched stores the choice and answers with the feed's text, saying why.
func TestChosenPageThatFailsAnswersWithTheFeedText(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	site := newFTSite(t)
	site.fail.Store(true)
	id := h.adaptItem(site, h.adaptFeed(site), wholeText)

	res := h.switchText(c, id, `{"mode":1,"feed_mode":"web"}`)
	require.Equal(t, "error", res["status"])
	require.NotEmpty(t, res["error"])
	require.Equal(t, "feed", res["showing"])
	require.Contains(t, res["content_html"], "whole entry")
	require.Equal(t, map[string]any{"mode": nil, "feed_mode": "adapt"}, res["replaced"])
	det, ft := h.opened(c, id)
	require.EqualValues(t, 1, ft["mode"], "the choice is kept")
	require.Equal(t, ft, res["fulltext"])
	require.Equal(t, "article", ft["source"])
	require.Contains(t, det["content_html"], "whole entry")
}

// A complete entry is read as the feed sent it, and a shorter fetched page never replaces it
// unless the article itself is switched to the page.
func TestWholeEntryKeepsItsTextOverAShorterPage(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	site := newFTSite(t)
	id := h.adaptItem(site, h.adaptFeed(site), wholeText)

	det, ft := h.opened(c, id)
	require.EqualValues(t, 0, ft["effective"])
	require.Equal(t, "feed", ft["showing"])
	require.Contains(t, det["content_html"], "whole entry")
	res := h.switchText(c, id, "{}")
	require.Equal(t, "skipped", res["status"])
	require.EqualValues(t, 0, site.hits.Load())

	require.NoError(t, h.db.SetSettings(t.Context(), map[string]any{"fetch.fulltext_all": true}))
	res = h.switchText(c, id, "{}")
	require.Equal(t, "ok", res["status"])
	require.Equal(t, "feed", res["showing"], "the page has fewer words")
	require.Nil(t, res["content_html"])
	require.EqualValues(t, 0, res["word_count"])
	det, ft = h.opened(c, id)
	require.Equal(t, "feed", ft["showing"])
	require.Equal(t, true, ft["available"])
	require.Contains(t, det["content_html"], "whole entry")
	require.EqualValues(t, h.count("SELECT word_count FROM items WHERE id = ?", id), det["word_count"])

	res = h.switchText(c, id, `{"mode":1}`)
	require.Equal(t, "web", res["showing"], "the article's own choice")
	require.Contains(t, res["content_html"], "quick brown fox")
	det, ft = h.opened(c, id)
	require.Equal(t, "web", ft["showing"])
	require.Contains(t, det["content_html"], "quick brown fox")
}

// A switch made on one article, sent with the feed's choice, decides the feed's next article.
func TestSwitchCarriesToTheNextArticleOfTheFeed(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	site := newFTSite(t)
	feed := h.adaptFeed(site)
	first, next, whole := h.adaptItem(site, feed, teaserText), h.adaptItem(site, feed, teaserText), h.adaptItem(site, feed, wholeText)
	bootFeed := func() map[string]any {
		_, body, _ := h.api(c, "GET", "/api/bootstrap", "")
		return body["feeds"].([]any)[0].(map[string]any)
	}

	res := h.switchText(c, first, `{"mode":0,"feed_mode":"feed"}`)
	require.Equal(t, "feed", res["showing"])
	require.Equal(t, "feed", res["feed_mode"])
	require.Equal(t, map[string]any{"mode": nil, "feed_mode": "adapt"}, res["replaced"], "what the switch found")
	require.Contains(t, res["content_html"], teaserText, "a switch to the feed's text answers with it")
	_, ft := h.opened(c, next)
	require.EqualValues(t, 0, ft["effective"], "a teaser, but the feed is on its own text")
	require.Equal(t, "feed", ft["source"])
	require.Equal(t, "feed", bootFeed()["fulltext_mode"])
	require.Equal(t, false, bootFeed()["fulltext"])
	require.EqualValues(t, 0, site.hits.Load())

	res = h.switchText(c, whole, `{"mode":1,"feed_mode":"web"}`)
	require.Equal(t, "web", res["showing"], "the tapped article shows what was asked, though its page is shorter")
	require.Equal(t, map[string]any{"mode": nil, "feed_mode": "feed"}, res["replaced"])
	_, ft = h.opened(c, next)
	require.EqualValues(t, 1, ft["effective"])
	require.Equal(t, "feed", ft["source"])
	require.Equal(t, true, bootFeed()["fulltext"])

	// "Just this article" puts the feed back and keeps the article's choice.
	res = h.switchText(c, whole, `{"feed_mode":"adapt"}`)
	require.Equal(t, map[string]any{"mode": float64(1), "feed_mode": "web"}, res["replaced"])
	require.EqualValues(t, 1, res["mode"])
	require.Equal(t, "web", res["showing"])
	_, ft = h.opened(c, next)
	require.Equal(t, "adapt", ft["source"])
	// Undo puts both back.
	res = h.switchText(c, whole, `{"mode":null,"feed_mode":"adapt"}`)
	require.Nil(t, res["mode"])
	require.Equal(t, "feed", res["showing"])
	require.NotContains(t, res, "replaced", "the feed already had that choice")
	// The answer is the article as it is read: its text, that text's length and its state.
	det, _ := h.opened(c, whole)
	require.Equal(t, det["content_html"], res["content_html"])
	require.Equal(t, det["word_count"], res["word_count"])
	require.Equal(t, det["reading_minutes"], res["reading_minutes"])
	require.NotNil(t, res["reading_minutes"])
	require.Equal(t, det["fulltext"], res["fulltext"])

	code, _, _ := h.api(c, "POST", "/api/items/"+sid(first)+"/fulltext", `{"mode":1,"feed_mode":"page"}`)
	require.Equal(t, 400, code)
	_, ft = h.opened(c, first)
	require.EqualValues(t, 0, ft["mode"], "a refused request changes nothing")
}

// The feed editor's three choices, and the on/off flag an earlier page sends.
func TestPatchFeedTextChoice(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	c := h.login()
	feed := h.addFeed("Choice", 0)
	path := "/api/feeds/" + sid(feed)
	for _, tc := range []struct {
		body, mode string
		flag       bool
	}{
		{`{"fulltext_mode":"web"}`, "web", true},
		{`{"fulltext_mode":"feed"}`, "feed", false},
		{`{"custom_title":"Renamed"}`, "feed", false},
		{`{"fulltext":true}`, "web", true},
		{`{"fulltext":false}`, "adapt", false},
		{`{"fulltext_mode":"adapt"}`, "adapt", false},
	} {
		code, body, raw := h.api(c, "PATCH", path, tc.body)
		require.Equal(t, 200, code, raw.Body.String())
		require.Equal(t, tc.mode, body["fulltext_mode"], tc.body)
		require.Equal(t, tc.flag, body["fulltext"], tc.body)
		_, got, _ := h.api(c, "GET", path, "")
		require.Equal(t, tc.mode, got["fulltext_mode"], tc.body)
	}
	for _, bad := range []string{`{"fulltext_mode":"page"}`, `{"fulltext_mode":null}`, `{"fulltext_mode":true}`, `{"fulltext_mode":"web","fulltext":true}`} {
		code, _, _ := h.api(c, "PATCH", path, bad)
		require.Equal(t, 400, code, bad)
	}
}
