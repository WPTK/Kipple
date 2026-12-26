package backup

import (
	"context"
	"database/sql"
	"fmt"

	"github.com/WPTK/kipple/internal/store"
)

// checkContents refuses a database whose rows break rules that Kipple's own code keeps when it writes and no constraint
// of the schema says. It runs after checkSchema, so the tables are the ones Kipple made, and reads lengths and numbers,
// never the values.
func checkContents(ctx context.Context, db *sql.DB, version int, name string) error {
	if err := checkEncoding(ctx, db, name); err != nil {
		return err
	}
	if err := checkLengths(ctx, db, name); err != nil {
		return err
	}
	if err := checkRowNumbers(ctx, db, name); err != nil {
		return err
	}
	return checkFolders(ctx, db, version, name)
}

// checkEncoding refuses text that is not stored as UTF-8, the only encoding Kipple writes: what is read from another one
// is not always what is stored, and is then not found again.
func checkEncoding(ctx context.Context, db *sql.DB, name string) error {
	var encoding string
	if err := db.QueryRowContext(ctx, "PRAGMA encoding").Scan(&encoding); err != nil {
		return err
	}
	if encoding != "UTF-8" {
		return notKipple("%s is not a Kipple database (its text is stored as %s)", name, encoding)
	}
	return nil
}

// maxValueBytes is the longest value a restored database may hold, by table or by column, and maxOtherBytes the longest
// one in what is not named. The first start after a restore reads every article whole to clean it
// (store.EnsureContentPolicy) and needs several times its length for that. No release took a feed or a page of more than
// 10 MB. A list and a fetch read the key of each of many articles and the name of its feed, folder and filter, so those
// have far less.
//
// A column with more room than maxOtherBytes can hold a long text that an older release stored whole. Kipple reads only
// the beginning of it (store.AddressSQL and wordsSQL there), so it does not count for maxTableBytes either.
var maxValueBytes = map[string]int64{
	"item_content": 16 << 20, "item_fulltext": 16 << 20, "trimmed_content": 16 << 20, "trimmed_content.origin_title": 64 << 10,
	"items": 64 << 10, "items.title": 16 << 20, "items.url": 16 << 20, "items.author": 16 << 20, "items.image_url": 16 << 20,
	"stats_events.item_title": 16 << 20, "stats_events.item_url": 16 << 20,
	"feeds": 256 << 10, "feeds.site_url": 32 << 20, "feeds.description": 32 << 20, "feeds.last_error": 2 << 20,
	"fetch_log.error": 2 << 20, "feed_icon_checks.site_url": 32 << 20, "feed_icons.source_url": 2 << 20, "feed_icons.hash": 256,
	"folders": 4 << 10, "filters.name": 4 << 10,
}

const maxOtherBytes = 1 << 20

// maxTableBytes is the most that a table Kipple reads whole may hold, with rowBytes for each row besides its values: the
// web app's first request gives every feed, folder and setting at once, and every connection to the database holds the
// definitions of its tables. The feeds of a library that is as large as it can grow (store.MaxFeeds) take about 10 MB.
var maxTableBytes = map[string]int64{
	"feeds": 32 << 20, "feed_icon_checks": 32 << 20,
	"folders": 8 << 20, "filters": 8 << 20, "devices": 8 << 20, "settings": 2 << 20,
	"sqlite_schema": 1 << 20, "sqlite_sequence": 1 << 20,
}

const rowBytes = 512

// checkLengths refuses a database with a longer value, or more in one table, than those. Only the lengths are read, not
// the values.
func checkLengths(ctx context.Context, db *sql.DB, name string) error {
	rows, err := db.QueryContext(ctx, `SELECT t.name, c.name FROM pragma_table_list t JOIN pragma_table_info(t.name) c
		WHERE t.schema = 'main' AND t.type IN ('table', 'shadow') ORDER BY t.name, c.cid`)
	if err != nil {
		return err
	}
	defer rows.Close()
	columns := map[string][]string{}
	for rows.Next() {
		var table, column string
		if err := rows.Scan(&table, &column); err != nil {
			return err
		}
		columns[table] = append(columns[table], column)
	}
	rows.Close() // before the next query: openUntrusted has one connection
	if err := rows.Err(); err != nil {
		return err
	}
	for table, cols := range columns {
		var n int64
		longest, sum := make([]sql.NullInt64, len(cols)), make([]float64, len(cols))
		read, into := "count(*)", []any{&n}
		for i, c := range cols {
			read += fmt.Sprintf(`, max(octet_length(%[1]q)), total(octet_length(%[1]q))`, c)
			into = append(into, &longest[i], &sum[i])
		}
		if err := db.QueryRowContext(ctx, "SELECT "+read+` FROM "`+table+`"`).Scan(into...); err != nil {
			return fmt.Errorf("%s: read the lengths in %s: %w", name, table, err)
		}
		all := float64(n * rowBytes)
		for i, c := range cols {
			most := maxBytes(table, c)
			if longest[i].Int64 > most {
				return fmt.Errorf("%s holds a value of %d bytes in %q of %s, and Kipple can read at most %d", name, longest[i].Int64, c, table, most)
			}
			if most <= maxOtherBytes {
				all += sum[i]
			}
		}
		if most, ok := maxTableBytes[table]; ok && all > float64(most) {
			return fmt.Errorf("%s holds %d rows of %s that take %d bytes, and Kipple can read at most %d at once", name, n, table, int64(all), most)
		}
	}
	return nil
}

// maxBytes is the longest value a column of a restored database may hold.
func maxBytes(table, column string) int64 {
	if n, ok := maxValueBytes[table+"."+column]; ok {
		return n
	}
	if n, ok := maxValueBytes[table]; ok {
		return n
	}
	return maxOtherBytes
}

// maxRowNumber is the largest number that survives JSON and JavaScript; Kipple's own stay far below it.
const maxRowNumber = 1<<53 - 1

// checkRowNumbers refuses a database in which a table that never reuses a row number (AUTOINCREMENT) has none left to
// give out, by its counter or by a row: nothing could be added to it.
func checkRowNumbers(ctx context.Context, db *sql.DB, name string) error {
	rows, err := db.QueryContext(ctx, "SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE '%AUTOINCREMENT%'")
	if err != nil {
		return err
	}
	defer rows.Close()
	var tables []string
	for rows.Next() {
		var t string
		if err := rows.Scan(&t); err != nil {
			return err
		}
		tables = append(tables, t)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	rows.Close() // the one connection is needed below
	for _, t := range tables {
		var high int64
		if err := db.QueryRowContext(ctx, `SELECT max(COALESCE((SELECT max(rowid) FROM "`+t+`"), 0), COALESCE((SELECT max(CAST(seq AS INTEGER)) FROM sqlite_sequence WHERE name = ?), 0))`, t).Scan(&high); err != nil {
			return fmt.Errorf("%s: read the row numbers of %q: %w", name, t, err)
		}
		if high > maxRowNumber {
			return fmt.Errorf("%s is damaged: the table %q has no row numbers left", name, t)
		}
	}
	return nil
}

// checkFolders refuses folders that are not the tree Kipple's writer keeps (internal/store/folders.go): every folder
// below a top level one, at most store.MaxFolderDepth levels. It also refuses more full folder names (the names above a
// folder count in each below it) than Kipple can read at once: a sync app's list of feeds, and the statistics, give each
// feed the full name of its folder.
func checkFolders(ctx context.Context, db *sql.DB, version int, name string) error {
	if version < 12 { // folders had no parents
		return nil
	}
	var outside int
	var paths float64
	if err := db.QueryRowContext(ctx, `WITH RECURSIVE tree(id, depth, path) AS (
		SELECT id, 1, octet_length(name) FROM folders WHERE parent_id IS NULL
		UNION ALL SELECT f.id, tree.depth + 1, tree.path + 1 + octet_length(f.name) FROM tree JOIN folders f ON f.parent_id = tree.id WHERE tree.depth < ?)
		SELECT (SELECT count(*) FROM folders) - count(*), total(path * (1 + (SELECT count(*) FROM feeds WHERE folder_id = tree.id))) FROM tree`, store.MaxFolderDepth).Scan(&outside, &paths); err != nil {
		return fmt.Errorf("read folders: %w", err)
	}
	if outside > 0 {
		return notKipple("%s holds folders that are not a tree", name)
	}
	if most := maxTableBytes["feeds"]; paths > float64(most) {
		return fmt.Errorf("%s holds folders whose full names take %d bytes with their feeds, and Kipple can read at most %d at once", name, int64(paths), most)
	}
	return nil
}
