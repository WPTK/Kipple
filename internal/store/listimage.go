package store

import (
	"database/sql/driver"

	"modernc.org/sqlite"

	"github.com/WPTK/kipple/internal/fetch"
)

// smallPictureFunc is fetch.SmallPicture as a SQL function (NULL reads as ""). Queries call it; no table, index or
// view may name it.
const smallPictureFunc = "kipple_small_picture"

// listImageSQL is the picture column of a list query for items alias i: the feed's own picture, unless it declares
// a small size (fetch.SmallPicture) and the fetched page gave a lead picture, which is then the better one. A feed
// with no picture stays without: the parser may have dropped one shared by many posts (a logo, a banner), and the
// page's picture is often that same logo. It reads item_fulltext only for a feed picture that declares a small size: CASE skips the subquery otherwise, so the
// overflow pages behind item_fulltext.image_url (it follows content_html and content_text) are not walked for the
// rows of a normal list.
//
// shortcut: smallness is judged from the address alone. A picture that the feed declared small only by a width and
// height attribute (media:thumbnail) is not seen as small here, though the fetch ranked it so; schema 25 has no column
// for the declared size. Upgrade when a schema change can store it.
func listImageSQL() string {
	return "CASE WHEN " + longAddressSQL("i.image_url") + " THEN '' WHEN " + smallPictureFunc + "(i.image_url) THEN COALESCE(NULLIF((SELECT " +
		AddressSQL("x.image_url") + " FROM item_fulltext x WHERE x.item_id = i.id), ''), i.image_url) ELSE i.image_url END"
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
