package store

import (
	"testing"

	"github.com/stretchr/testify/require"
)

// A list shows the lead picture of the fetched page when the feed declared a small picture, and keeps a feed
// picture of a fair size or none (a picture the parser dropped as shared must not come back as the page's logo).
// Search, the card lists and the item detail agree.
func TestListsPreferTheFullTextPictureOverASmallOne(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	id := e.addFeed("https://ex.com/feed")
	e.fetchBody(id, rss(numbered(4)...))
	ids := []int64{}
	rows, err := e.db.Reader().QueryContext(e.ctx, "SELECT id FROM items WHERE feed_id = ? ORDER BY id", id)
	require.NoError(t, err)
	for rows.Next() {
		var n int64
		require.NoError(t, rows.Scan(&n))
		ids = append(ids, n)
	}
	require.NoError(t, rows.Close())
	require.Len(t, ids, 4)

	const page = "https://ex.com/page.jpg"
	feedPics := []any{"https://ex.com/a.jpg?resize=55%2C55", nil, "https://ex.com/big.jpg?resize=800%2C600", "https://ex.com/plain.jpg"}
	for i, n := range ids {
		e.exec("UPDATE items SET image_url = ? WHERE id = ?", feedPics[i], n)
		e.exec("INSERT INTO item_fulltext (item_id, content_html, content_text, word_count, image_url, extracted_at) VALUES (?, '<p>x</p>', 'x', 1, ?, 1)", n, page)
	}
	want := map[int64]string{ids[0]: page, ids[1]: "", ids[2]: "https://ex.com/big.jpg?resize=800%2C600", ids[3]: "https://ex.com/plain.jpg"}

	check := func(cards []Card) {
		t.Helper()
		require.Len(t, cards, 4)
		for _, c := range cards {
			if want[c.ID] == "" {
				require.Nil(t, c.Image, c.ID)
				continue
			}
			require.NotNil(t, c.Image, c.ID)
			require.Equal(t, want[c.ID], *c.Image, c.ID)
		}
	}
	cards, _, err := e.db.ListCards(e.ctx, CardQuery{View: "all", Limit: 50})
	require.NoError(t, err)
	check(cards)
	cards, _, err = e.db.ListCards(e.ctx, CardQuery{Query: "title", Limit: 50})
	require.NoError(t, err)
	check(cards)

	// The item detail reads the same picture as the list.
	for _, n := range ids {
		det, ok, err := e.db.GetItem(e.ctx, n, 0)
		require.NoError(t, err)
		require.True(t, ok)
		if want[n] == "" {
			require.Nil(t, det.Image, n)
			continue
		}
		require.NotNil(t, det.Image, n)
		require.Equal(t, want[n], *det.Image, n)
	}

	// No full-text row: the feed's own picture stays, even a small one.
	e.exec("DELETE FROM item_fulltext")
	cards, _, err = e.db.ListCards(e.ctx, CardQuery{View: "all", Limit: 50})
	require.NoError(t, err)
	for _, c := range cards {
		if c.ID == ids[0] {
			require.Equal(t, "https://ex.com/a.jpg?resize=55%2C55", *c.Image)
		}
		if c.ID == ids[1] {
			require.Nil(t, c.Image)
		}
	}
}
