package greader

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"

	"github.com/stretchr/testify/require"
)

// A feed whose site address is its own feed file gives an empty htmlUrl, in the subscription list and in each item's
// origin, so no Google Reader compatible app opens the raw feed as the site. A feed with a separate site keeps it.
func TestHTMLURLEmptyWhenSiteIsTheFeedFile(t *testing.T) {
	h := newHarness(t)
	const selfURL = "https://self.example/feed.xml"
	self := h.addFeed(selfURL, "Self", "")
	site := h.addFeed("https://site.example/feed.xml", "Site", "")
	require.NoError(t, execSQL(h, "UPDATE feeds SET site_url = url WHERE id = ?", self))
	require.NoError(t, execSQL(h, "UPDATE feeds SET site_url = 'https://site.example/home' WHERE id = ?", site))
	h.addItem(self, itemSeed{Title: "from self"})
	h.addItem(site, itemSeed{Title: "from site"})

	r := h.get(rd + "subscription/list?output=json")
	require.Equal(t, http.StatusOK, r.Code, r.Body.String())
	var subs struct {
		Subscriptions []struct {
			ID      string `json:"id"`
			HTMLURL string `json:"htmlUrl"`
		} `json:"subscriptions"`
	}
	require.NoError(t, json.Unmarshal(r.Body.Bytes(), &subs))
	got := map[string]string{}
	for _, s := range subs.Subscriptions {
		got[s.ID] = s.HTMLURL
	}
	require.Equal(t, "", got[fmt.Sprintf("feed/%d", self)])
	require.Equal(t, "https://site.example/home", got[fmt.Sprintf("feed/%d", site)])

	r = h.get(rd + "stream/contents/user/-/state/com.google/reading-list?output=json")
	require.Equal(t, http.StatusOK, r.Code, r.Body.String())
	var items struct {
		Items []struct {
			Title  string `json:"title"`
			Origin struct {
				HTMLURL string `json:"htmlUrl"`
			} `json:"origin"`
		} `json:"items"`
	}
	require.NoError(t, json.Unmarshal(r.Body.Bytes(), &items))
	origin := map[string]string{}
	for _, it := range items.Items {
		origin[it.Title] = it.Origin.HTMLURL
	}
	require.Len(t, origin, 2)
	require.Equal(t, "", origin["from self"])
	require.Equal(t, "https://site.example/home", origin["from site"])
}
