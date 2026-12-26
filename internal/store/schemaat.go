package store

import (
	"context"
	"database/sql"
	"fmt"
	"log/slog"
	"strings"
)

// SchemaObject is one row of sqlite_master: a table, index, trigger or view.
type SchemaObject struct {
	Type  string
	Name  string
	Table string // tbl_name: the table an index or trigger belongs to
	SQL   string // "" for the indexes SQLite makes itself
	Shape string // a table's or index's structure as SQLite reads it (see shape); "" for the rest
}

// SchemaAt builds a fresh database at schema version (1 to LatestVersion) in
// memory and returns its schema objects: what a Kipple database at that version
// holds and nothing else, each table and index with its Shape. A restore
// compares an uploaded database against it.
func SchemaAt(ctx context.Context, version int) ([]SchemaObject, error) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		return nil, err
	}
	defer db.Close()
	db.SetMaxOpenConns(1) // one connection: one in-memory database
	if err := BuildSchema(ctx, db, version); err != nil {
		return nil, err
	}
	out, err := ReadSchema(ctx, db)
	if err != nil {
		return nil, err
	}
	for i := range out {
		if out[i].Shape, err = Shape(ctx, db, out[i]); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// BuildSchema applies the migrations up to version to the empty database db
// (one connection) and sets its user_version, as a Kipple of that version
// would have left it.
func BuildSchema(ctx context.Context, db *sql.DB, version int) error {
	ms, err := loadMigrations()
	if err != nil {
		return err
	}
	if version < 1 || version > len(ms) {
		return fmt.Errorf("store: no schema %d", version)
	}
	for _, m := range ms[:version] {
		if _, err := db.ExecContext(ctx, m.sql); err != nil {
			return fmt.Errorf("store: build schema %d: %s: %w", version, m.name, err)
		}
	}
	_, err = db.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", version))
	return err
}

// TryUpgrade applies the migrations still missing from the database file at path, a throwaway copy, the way the
// next start applies them, and returns the error that start would stop on.
func TryUpgrade(ctx context.Context, path string) error {
	ms, err := loadMigrations()
	if err != nil {
		return err
	}
	db, err := sql.Open("sqlite", buildDSN(path, "writer"))
	if err != nil {
		return err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	cur, err := pragmaInt(ctx, db, "user_version")
	if err != nil {
		return err
	}
	d := &DB{writer: db, log: slog.New(slog.DiscardHandler)}
	for _, m := range ms[min(cur, len(ms)):] {
		if err := d.applyMigration(ctx, m); err != nil {
			return err
		}
	}
	return db.Close()
}

// ReadSchema lists the schema objects of the main database of q, from
// sqlite_master alone: nothing in the database runs. Shape is left empty.
func ReadSchema(ctx context.Context, q Querier) ([]SchemaObject, error) {
	rows, err := q.QueryContext(ctx, "SELECT type, name, tbl_name, ifnull(sql, '') FROM main.sqlite_master ORDER BY type, name")
	if err != nil {
		return nil, fmt.Errorf("store: read schema: %w", err)
	}
	var out []SchemaObject
	for rows.Next() {
		var o SchemaObject
		if err := rows.Scan(&o.Type, &o.Name, &o.Table, &o.SQL); err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, o)
	}
	rows.Close() // before any next query: SchemaAt's database has one connection
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// Shape describes what a table or index is, from SQLite's own reading of it:
// for a table its kind (ordinary, virtual or shadow), WITHOUT ROWID and STRICT,
// and each column's name, declared type, NOT NULL, primary key place and hidden
// or generated flag. For an index, UNIQUE, partial, and each key column's name
// (or expression), order and collation. "" for the rest. It says nothing of
// constraints or defaults: those are in an object's text, which a restore
// compares first, by NormalizeSQL, from sqlite_master alone.
// Reading it runs SQLite's own code on the object (a virtual table is
// connected), so a restore reads shapes only of objects whose names and text
// it has already matched.
func Shape(ctx context.Context, q Querier, o SchemaObject) (string, error) {
	var b strings.Builder
	switch o.Type {
	case "table":
		var kind string
		var wr, strict int
		if err := q.QueryRowContext(ctx, `SELECT type, wr, strict FROM pragma_table_list(?) WHERE schema = 'main'`, o.Name).Scan(&kind, &wr, &strict); err != nil {
			return "", err
		}
		fmt.Fprintf(&b, "%s wr=%d strict=%d", kind, wr, strict)
		rows, err := q.QueryContext(ctx, `SELECT name, upper(type), "notnull", pk, hidden FROM pragma_table_xinfo(?) ORDER BY cid`, o.Name)
		if err != nil {
			return "", err
		}
		defer rows.Close()
		for rows.Next() {
			var name, typ string
			var notNull, pk, hidden int
			if err := rows.Scan(&name, &typ, &notNull, &pk, &hidden); err != nil {
				return "", err
			}
			fmt.Fprintf(&b, "; %s %s notnull=%d pk=%d hidden=%d", name, typ, notNull, pk, hidden)
		}
		return b.String(), rows.Err()
	case "index":
		var unique, partial int
		if err := q.QueryRowContext(ctx, `SELECT "unique", partial FROM pragma_index_list(?) WHERE name = ?`, o.Table, o.Name).Scan(&unique, &partial); err != nil {
			return "", err
		}
		fmt.Fprintf(&b, "unique=%d partial=%d", unique, partial)
		rows, err := q.QueryContext(ctx, `SELECT ifnull(name, '(expression)'), "desc", ifnull(coll, '') FROM pragma_index_xinfo(?) WHERE key = 1 ORDER BY seqno`, o.Name)
		if err != nil {
			return "", err
		}
		defer rows.Close()
		for rows.Next() {
			var name, coll string
			var desc int
			if err := rows.Scan(&name, &desc, &coll); err != nil {
				return "", err
			}
			fmt.Fprintf(&b, "; %s desc=%d %s", name, desc, coll)
		}
		return b.String(), rows.Err()
	}
	return "", nil
}

// NormalizeSQL is the text of a statement with its comments dropped and each
// run of whitespace outside quotes folded to one space, so two spellings of one
// definition compare equal and any other difference does not.
func NormalizeSQL(s string) string {
	var b strings.Builder
	space := false
	for i := 0; i < len(s); {
		c := s[i]
		switch {
		case strings.HasPrefix(s[i:], "--"):
			for i < len(s) && s[i] != '\n' {
				i++
			}
			space = true
		case strings.HasPrefix(s[i:], "/*"):
			if end := strings.Index(s[i+2:], "*/"); end >= 0 {
				i += end + 4
			} else {
				i = len(s)
			}
			space = true
		case c == ' ' || c == '\t' || c == '\n' || c == '\r':
			i++
			space = true
		default:
			if space && b.Len() > 0 {
				b.WriteByte(' ')
			}
			space = false
			closing := byte(0) // the closing quote, when c opens one
			switch c {
			case '\'', '"', '`':
				closing = c
			case '[':
				closing = ']'
			}
			if closing == 0 {
				b.WriteByte(c)
				i++
				break
			}
			j := i + 1
			for j < len(s) {
				if s[j] == closing {
					if closing != ']' && j+1 < len(s) && s[j+1] == closing { // a doubled quote is a literal one
						j += 2
						continue
					}
					break
				}
				j++
			}
			j = min(j+1, len(s))
			b.WriteString(s[i:j])
			i = j
		}
	}
	return b.String()
}
