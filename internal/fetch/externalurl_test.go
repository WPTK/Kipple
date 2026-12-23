package fetch

import (
	"testing"

	"github.com/stretchr/testify/require"
)

// A JSON Feed entry that only points at another page opens that page, and is keyed as it always was: an article stored
// before it had an address is still the same article. Its relative links do not start from the other page.
func TestJSONExternalURLIsTheLinkAndNotTheIdentity(t *testing.T) {
	t.Parallel()
	doc := func(external string) *Feed {
		f, err := ParseFeed([]byte(`{"version":"https://jsonfeed.org/version/1.1","title":"Links","home_page_url":"https://blog.test/","items":[
			{"id":"1","title":"Only external","content_html":"<a href=\"/note\">note</a>"`+external+`},
			{"id":"2","title":"Both","url":"https://blog.test/2","content_text":"x"`+external+`},
			{"title":"No id","content_text":"no id text"`+external+`}]}`), ParseOptions{FeedURL: "https://blog.test/feed.json"})
		require.NoError(t, err)
		require.Len(t, f.Items, 3)
		return f
	}
	was, now := doc(""), doc(`,"external_url":"https://other.test/a?b=1"`)
	require.Equal(t, "https://other.test/a?b=1", now.Items[0].URL)
	require.Equal(t, "https://blog.test/2", now.Items[1].URL, "an entry with an address of its own keeps it")
	require.Equal(t, "https://other.test/a?b=1", now.Items[2].URL)
	for i := range was.Items {
		a, b := was.Items[i], now.Items[i]
		require.Equal(t, a.UID, b.UID)
		require.Equal(t, a.AltUID, b.AltUID)
		require.Equal(t, a.RawLink, b.RawLink)
		require.Equal(t, a.LinkHash, b.LinkHash)
		require.Equal(t, a.ContentHTML, b.ContentHTML)
		require.Equal(t, a.TextHash, b.TextHash)
	}
	require.Empty(t, doc(`,"external_url":"javascript:alert(1)"`).Items[0].URL)
}
