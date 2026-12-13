package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"

	"github.com/WPTK/kipple/internal/opml"
	"github.com/WPTK/kipple/internal/store"
)

// runImport implements `kipple import [flags] <file|->`. It opens the store like
// serve does but starts no scheduler and no listener, so it works with serve
// stopped or running (SQLite WAL + busy_timeout serialize the one write
// transaction). New feeds are inserted with next_fetch_at = now; the serve
// scheduler fetches them as ordinary due feeds on its next tick (design §4.9).
func runImport(args []string) error {
	fs := newFlagSet("import", os.Stderr)
	dataDir := fs.String("data", defaultDataDir, "data directory")
	days := fs.Int("mark-read-older-than-days", 0, "mark items older than N days (1-365) read on each new feed's first fetch")
	move := fs.Bool("move-existing", false, "move feeds that already exist into the file's folders")
	if err := fs.Parse(args); err != nil {
		return err
	}
	dataGiven := false
	fs.Visit(func(f *flag.Flag) { dataGiven = dataGiven || f.Name == "data" })
	if err := refuseMovedData(dataGiven); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return fmt.Errorf("usage: kipple import [--data DIR] [-mark-read-older-than-days N] [-move-existing] <file.opml | ->")
	}
	if *days < 0 || *days > 365 {
		return fmt.Errorf("-mark-read-older-than-days must be 0 or 1-365")
	}

	var in io.Reader = os.Stdin
	if p := fs.Arg(0); p != "-" {
		f, err := os.Open(p)
		if err != nil {
			return err
		}
		defer f.Close()
		in = f
	}
	doc, err := opml.Parse(in)
	if ref, ok := opml.AsRefused(err); ok {
		name := fs.Arg(0)
		if name == "-" {
			name = "standard input"
		}
		return fmt.Errorf("%s: %w", name, ref) // the words the web import shows, not the parser's internal text
	}
	if err != nil {
		return err
	}

	logger := slog.New(slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	if err := ensureDataDir(*dataDir); err != nil {
		return fmt.Errorf("data dir: %w", err)
	}
	ctx := context.Background()
	db, err := store.Open(ctx, store.Options{Path: filepath.Join(*dataDir, "kipple.db"), Logger: logger, NoMigrate: true, NoCheckpoint: true})
	if err != nil {
		return fmt.Errorf("store: %w", err)
	}
	defer func() {
		if err := db.Close(); err != nil {
			logger.Warn("closing store", "err", err)
		}
	}()

	res, err := opml.Import(ctx, db, doc, opml.ImportOptions{MarkReadOlderThanDays: *days, MoveExisting: *move})
	if err != nil {
		return err
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	if err := enc.Encode(res); err != nil {
		return err
	}
	fmt.Fprintf(os.Stderr, "imported %d new feeds (%d folders created, %d already present, %d moved); the running server fetches them on its next tick\n",
		res.FeedsAdded, res.FoldersCreated, len(res.FeedsExisting), len(res.FeedsMoved))
	if res.FoldersCreated > 0 || len(res.FeedsMoved) > 0 {
		// This command writes the database directly, so the server sends open web apps no event.
		fmt.Fprintln(os.Stderr, "reload any open Kipple web app to see the new folders and moved feeds")
	}
	return nil
}
