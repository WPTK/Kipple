package opml

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/store"
)

// A feed's full text choice survives an export and an import; "1" is still the web page.
func TestTextChoiceRoundTrip(t *testing.T) {
	t.Parallel()
	src := openDB(t)
	r := importString(t, src, `<opml xmlns:kipple="`+NS+`"><body>
	<outline text="W" xmlUrl="http://w.test/rss" kipple:fulltext="1"/>
	<outline text="F" xmlUrl="http://f.test/rss" kipple:fulltext="feed"/>
	<outline text="Off" xmlUrl="http://o.test/rss" kipple:fulltext="0"/>
	<outline text="None" xmlUrl="http://n.test/rss"/>
	<outline text="Bad" xmlUrl="http://b.test/rss" kipple:fulltext="sometimes"/>
	</body></opml>`, ImportOptions{})
	require.Equal(t, 5, r.FeedsAdded)
	require.Equal(t, []string{`http://b.test/rss: kipple:fulltext=sometimes`}, r.InvalidAttrs)
	choices := func(db *store.DB) map[string]string {
		rows, err := db.Reader().QueryContext(context.Background(), "SELECT f.url, "+store.FeedTextModeSQL("f")+" FROM feeds f")
		require.NoError(t, err)
		defer rows.Close()
		got := map[string]string{}
		for rows.Next() {
			var u, mode string
			require.NoError(t, rows.Scan(&u, &mode))
			got[u] = mode
		}
		require.NoError(t, rows.Err())
		return got
	}
	want := map[string]string{
		"http://w.test/rss": store.TextWeb, "http://f.test/rss": store.TextFeed, "http://o.test/rss": store.TextAdapt,
		"http://n.test/rss": store.TextAdapt, "http://b.test/rss": store.TextAdapt,
	}
	require.Equal(t, want, choices(src))

	out := export(t, src)
	require.Contains(t, out, `kipple:fulltext="1"`)
	require.Contains(t, out, `kipple:fulltext="feed"`)
	dst := openDB(t)
	importString(t, dst, out, ImportOptions{})
	require.Equal(t, want, choices(dst))
}
