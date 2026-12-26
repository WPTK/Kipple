package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"strconv"
	"time"
	"unicode/utf8"

	"github.com/WPTK/kipple/internal/sanitize"
)

// SettingContentPolicy is the sanitize.PolicyVersion the stored article HTML was last cleaned under.
// A restore deletes it (the backup's rows come from elsewhere), and raising the version leaves it
// behind, so EnsureContentPolicy cleans everything once more.
const SettingContentPolicy = "sys.content_policy"

// What one pass step reads, cleans and writes back: at most contentBatch rows, up to the one that makes contentBytes.
// contentHold is for how long one write transaction of a step takes further rows; the next one goes on with the rest.
// All rows of a step in one transaction could take longer than a write may (writeTimeout).
const (
	contentBatch = 200
	contentBytes = 1 << 20
	contentHold  = writeTimeout / 10
)

// contentTables are the tables holding stored article HTML: the feed's own content, extracted full text, and the
// stubs a trimmed item is restored from. count reads the stored word count of a row, and words is the statement
// that stores a recounted one; it takes the count and the row id.
//
// Extracted pages are recounted before the entries: an entry recounted first can be read as longer than its stored
// page meanwhile (a page is shown only when it is no shorter), so until the pass reached the pages, articles in a
// script the counter changed for would serve the entry, to the web app and to sync clients that keep it.
//
// The stubs come first as well as last: starring a trimmed article or marking it unread puts its stub back into
// item_content, which the pass may already be done with, and a trim moves an article the other way.
var contentTables = []struct {
	table, idCol, extra, count, words string
}{
	{"trimmed_content", "id", "", "word_count", "UPDATE trimmed_content SET word_count = ? WHERE id = ?"},
	{"item_fulltext", "item_id", " AND content_html IS NOT NULL", "word_count", "UPDATE item_fulltext SET word_count = ? WHERE item_id = ?"},
	{"item_content", "item_id", "", "(SELECT word_count FROM items WHERE id = item_content.item_id)", "UPDATE items SET word_count = ? WHERE id = ?"},
	{"trimmed_content", "id", "", "word_count", "UPDATE trimmed_content SET word_count = ? WHERE id = ?"},
}

// noteContentPolicy sets uncleaned when the library holds article HTML and no mark of the current policy version.
func (d *DB) noteContentPolicy(ctx context.Context) error {
	raw, ok, err := settingRawErr(ctx, d.reader, SettingContentPolicy)
	if err != nil {
		return fmt.Errorf("store: content policy: %w", err)
	}
	if ok && string(raw) == strconv.Itoa(sanitize.PolicyVersion) {
		return nil
	}
	for _, t := range contentTables {
		var held bool
		if err := d.reader.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM "+t.table+")").Scan(&held); err != nil {
			return fmt.Errorf("store: content policy: %w", err)
		}
		if held {
			d.uncleaned.Store(true)
			return nil
		}
	}
	return nil
}

// htmlOut returns what stored article HTML goes through before it leaves the store: nothing once the library is
// clean, the sanitizer until then, however long the pass takes. Ask for it before the row is read: a row read before
// the pass reached it may be used after the pass finished.
func (d *DB) htmlOut() func(string) string {
	if d.uncleaned.Load() {
		return d.resanitize
	}
	return func(s string) string { return s }
}

// resanitize is sanitize.Resanitize, of one long article at a time in the pass and on the way out together: cleaning takes
// many times an article's length in memory. The short ones, which are nearly all, do not wait for each other.
func (d *DB) resanitize(stored string) string {
	if len(stored) > 64<<10 {
		d.cleaning.Lock()
		defer d.cleaning.Unlock()
	}
	return sanitize.Resanitize(stored)
}

// EnsureContentPolicy cleans the stored article HTML (feed content, extracted text and restore stubs) again with
// the current policy, unless it was already cleaned under this policy version, then records the version.
// It also counts the words of every row again (sanitize.WordCount), so raising the version after the counter
// changed recounts stored rows. It returns the number of rows it changed. Rows already clean and counted are not
// written. Cleaning happens outside the
// write transaction, in batches, so the writer is only held to store the rows that changed. The version is
// recorded after the last batch, so a pass that stops early starts again from the first row (rows already clean
// are read but not written).
func (d *DB) EnsureContentPolicy(ctx context.Context) (changed int, err error) {
	want := strconv.Itoa(sanitize.PolicyVersion)
	if raw, ok, err := settingRawErr(ctx, d.reader, SettingContentPolicy); err != nil {
		return 0, err
	} else if ok && string(raw) == want {
		return 0, nil
	}
	if d.uncleaned.Load() {
		d.log.Info("store: cleaning the HTML of the stored articles again, which takes a while in a large library")
	}
	for _, t := range contentTables {
		// From the lowest id there can be.
		from := int64(math.MinInt64)
		for {
			n, last, done, err := d.cleanBatch(ctx, t.table, t.idCol, t.extra, t.count, t.words, from)
			if err != nil {
				return changed, fmt.Errorf("store: clean %s: %w", t.table, err)
			}
			changed += n
			if done || last == math.MaxInt64 {
				break
			}
			from = last + 1
		}
	}
	err = d.WithWrite(ctx, func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `INSERT INTO settings (key, value) VALUES (?, ?)
			ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = unixepoch()`, SettingContentPolicy, want)
		return err
	})
	if err == nil {
		d.uncleaned.Store(false)
	}
	return changed, err
}

// cleanBatch cleans the next rows of table from id `from` on (see contentBatch), and returns how many it changed, the
// last id it looked at and whether the table is finished. A row whose HTML is already clean but whose stored word
// count differs from its text's has only the count written. A row is written back only if it still holds the HTML
// that was read: one a fetch replaced meanwhile came in under the current policy and counter already.
func (d *DB) cleanBatch(ctx context.Context, table, idCol, extra, count, words string, from int64) (changed int, last int64, done bool, err error) {
	type row struct {
		id                int64
		html, clean, text string
		words             int
		countOnly         bool // the HTML is clean: only the word count is stale
	}
	rows, err := d.reader.QueryContext(ctx, `SELECT `+idCol+`, content_html, COALESCE(content_text, ''), COALESCE(`+count+`, 0) FROM `+table+
		` WHERE `+idCol+` >= ?`+extra+` ORDER BY `+idCol+` LIMIT ?`, from, contentBatch)
	if err != nil {
		return 0, from, false, err
	}
	var batch, dirty []row
	size := 0
	for size < contentBytes && rows.Next() {
		var r row
		if err := rows.Scan(&r.id, &r.html, &r.text, &r.words); err != nil {
			_ = rows.Close()
			return 0, from, false, err
		}
		batch = append(batch, r)
		size += len(r.html) + len(r.text)
	}
	done = size < contentBytes && len(batch) < contentBatch // the rows ended
	if err := rows.Close(); err != nil {
		return 0, from, false, err
	}
	if err := rows.Err(); err != nil {
		return 0, from, false, err
	}
	for _, r := range batch {
		last = r.id
		if clean := d.resanitize(r.html); clean != r.html {
			dirty = append(dirty, row{id: r.id, html: r.html, clean: clean})
		} else if cut := len(r.text) <= maxSearchText && len(r.text) > maxSearchText-utf8.UTFMax; cut {
			continue // the count is of the whole text, and only its start is stored (searchText)
		} else if n := sanitize.WordCount(r.text); n != r.words {
			dirty = append(dirty, row{id: r.id, html: r.html, words: n, countOnly: true})
		}
	}
	if len(dirty) == 0 {
		return 0, last, done, nil
	}
	seen := 0 // rows of dirty that are dealt with
	write := func(ctx context.Context, tx *sql.Tx) error {
		began, from := time.Now(), seen
		for _, r := range dirty[from:] {
			if seen > from && time.Since(began) > contentHold {
				break
			}
			seen++
			// Compared here and not by the statement: what is read need not compare as equal to what is stored.
			var now sql.NullString
			err := tx.QueryRowContext(ctx, `SELECT content_html FROM `+table+` WHERE `+idCol+` = ?`, r.id).Scan(&now)
			if errors.Is(err, sql.ErrNoRows) || err == nil && now.String != r.html {
				continue
			}
			if err != nil {
				return err
			}
			if !r.countOnly {
				text := sanitize.PlainText(r.clean)
				if _, err := tx.ExecContext(ctx, `UPDATE `+table+` SET content_html = ?, content_text = ? WHERE `+idCol+` = ?`, r.clean, searchText(text), r.id); err != nil {
					return err
				}
				r.words = sanitize.WordCount(text)
			}
			if _, err := tx.ExecContext(ctx, words, r.words, r.id); err != nil {
				return err
			}
			changed++
		}
		return nil
	}
	for seen < len(dirty) {
		if err := d.WithWrite(ctx, write); err != nil {
			return 0, from, false, err
		}
	}
	return changed, last, done, nil
}
