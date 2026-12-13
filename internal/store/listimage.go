package store

import (
	"database/sql/driver"

	"modernc.org/sqlite"

	"github.com/WPTK/kipple/internal/fetch"
)

// smallPictureFunc is fetch.SmallPicture as a SQL function (NULL reads as ""). Queries call it; no table, index or
// view may name it.
const smallPictureFunc = "kipple_small_picture"

// ListImage is the picture a list shows for an item: the feed's own, unless it declares a small size
// (fetch.SmallPicture) and the fetched page gave a lead picture, which is then the better one. A feed with no
// picture stays without: the parser may have dropped one shared by many posts (a logo, a banner), and the page's
// picture is often that same logo.
func ListImage(feed, fulltext string) string {
	if fulltext != "" && fetch.SmallPicture(feed) {
		return fulltext
	}
	return feed
}

// listImageSQL is the picture column of a list query for items alias i. It is ListImage in SQL, and reads
// item_fulltext only for a feed picture that declares a small size: CASE skips the subquery otherwise, so the
// overflow pages behind item_fulltext.image_url (it follows content_html and content_text) are not walked for the
// rows of a normal list.
func listImageSQL() string {
	return "CASE WHEN " + smallPictureFunc + "(i.image_url) THEN COALESCE(NULLIF((SELECT x.image_url FROM item_fulltext x WHERE x.item_id = i.id), ''), i.image_url) ELSE i.image_url END"
}

func init() {
	sqlite.MustRegisterDeterministicScalarFunction(smallPictureFunc, 1, func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
		s, _ := args[0].(string)
		if fetch.SmallPicture(s) {
			return int64(1), nil
		}
		return int64(0), nil
	})
}
