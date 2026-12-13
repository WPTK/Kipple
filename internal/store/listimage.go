package store

import (
	"database/sql/driver"

	"modernc.org/sqlite"

	"github.com/WPTK/kipple/internal/fetch"
)

// listImageFunc is ListImage as a SQL function: (the feed's picture, the full-text picture), NULLs read as "".
// Queries call it; no table, index or view may name it.
const listImageFunc = "kipple_list_image"

// ListImage is the picture a list shows for an item: the feed's own, unless it is missing or declares a small
// size (fetch.SmallPicture) and the fetched page gave a lead picture, which is then the better one.
func ListImage(feed, fulltext string) string {
	if fulltext != "" && (feed == "" || fetch.SmallPicture(feed)) {
		return fulltext
	}
	return feed
}

// listImageSQL is the picture column of a list query for items alias i.
func listImageSQL() string {
	return listImageFunc + "(i.image_url, (SELECT x.image_url FROM item_fulltext x WHERE x.item_id = i.id))"
}

func init() {
	sqlite.MustRegisterDeterministicScalarFunction(listImageFunc, 2, func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
		s := func(i int) string { v, _ := args[i].(string); return v }
		if v := ListImage(s(0), s(1)); v != "" {
			return v, nil
		}
		return nil, nil
	})
}
