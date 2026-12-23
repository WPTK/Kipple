package stats

import (
	"context"
	"database/sql"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/WPTK/kipple/internal/store"
)

func (r *rig) summary() *store.StatsSummary {
	r.t.Helper()
	d := r.clk.Now().UTC().Format("2006-01-02")
	from := r.clk.Now().AddDate(0, 0, -400).UTC().Format("2006-01-02")
	out, err := store.StatsSummaryFor(context.Background(), r.db.Reader(), store.StatsSummaryParams{Key: "custom", From: from, To: d, Now: r.clk.Now()})
	require.NoError(r.t, err)
	return out
}

// read records one opening of an article and, a while later, its first reading time.
func (r *rig) read(session string, seconds int64) {
	r.t.Helper()
	require.NoError(r.t, r.record(Event{Kind: KindOpen, Client: ClientWeb, ItemID: itemID, SessionKey: session}))
	if seconds == 0 {
		return
	}
	r.clk.Advance(time.Duration(seconds) * time.Second)
	require.NoError(r.t, r.record(Event{Kind: KindReadTime, Client: ClientWeb, ItemID: itemID, SessionKey: session, Value: seconds, HasValue: true}))
}

// A Kipple that has recorded time from its first article has no opening from before time was recorded: the first
// opening is stored some seconds before its own first reading time, and is judged by it like any other.
func TestFirstOpeningIsNotLegacy(t *testing.T) {
	t.Parallel()
	t.Run("read", func(t *testing.T) {
		t.Parallel()
		r := newRig(t)
		r.read("a", 13)
		s := r.summary()
		require.Zero(t, s.Totals.LegacyOpens)
		require.Equal(t, 1, s.Totals.ItemsRead)
		require.Equal(t, 1, s.Streaks.Longest)
	})
	t.Run("a glance", func(t *testing.T) {
		t.Parallel()
		r := newRig(t)
		r.read("a", 2)
		s := r.summary()
		require.Zero(t, s.Totals.LegacyOpens)
		require.Zero(t, s.Totals.ItemsRead, "2 s is not a read")
		require.Zero(t, s.Streaks.Longest)
	})
	t.Run("closed before any time was sent", func(t *testing.T) {
		t.Parallel()
		r := newRig(t)
		r.read("a", 0)
		s := r.summary()
		require.Zero(t, s.Totals.LegacyOpens)
		require.Zero(t, s.Totals.ItemsRead)
		r.clk.Advance(time.Hour)
		r.read("b", 20)
		s = r.summary()
		require.Zero(t, s.Totals.LegacyOpens)
		require.Equal(t, 1, s.Totals.ItemsRead)
	})
}

// A library that already holds the moment of its first reading time, as every version so far stored it: the opening
// that time belongs to is not an old one, nor is one that came between the two.
func TestFirstOpeningIsNotLegacyInAnExistingLibrary(t *testing.T) {
	t.Parallel()
	r := newRig(t)
	require.NoError(t, r.record(Event{Kind: KindOpen, Client: ClientWeb, ItemID: itemID, SessionKey: "a"}))
	r.clk.Advance(5 * time.Second)
	require.NoError(t, r.record(Event{Kind: KindOpen, Client: ClientWeb, ItemID: itemID, SessionKey: "b"}))
	r.clk.Advance(8 * time.Second)
	require.NoError(t, r.record(Event{Kind: KindReadTime, Client: ClientWeb, ItemID: itemID, SessionKey: "a", Value: 13, HasValue: true}))
	r.setSetting(store.SettingStatsTimedSince, r.clk.Now().Unix())
	require.Zero(t, r.summary().Totals.LegacyOpens)
}

// The openings of a library from before time was recorded stay reads whose time is unknown.
func TestOldLibraryKeepsItsLegacyOpens(t *testing.T) {
	t.Parallel()
	r := newRig(t)
	for _, s := range []string{"old1", "old2"} {
		r.read(s, 0)
		r.clk.Advance(time.Hour)
	}
	// That version did not store when time began.
	require.NoError(t, r.db.WithWrite(context.Background(), func(ctx context.Context, tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, "DELETE FROM settings WHERE key = ?", store.SettingStatsTimedSince)
		return err
	}))
	s := r.summary()
	require.Equal(t, 2, s.Totals.LegacyOpens)
	require.Equal(t, 1, s.Totals.ItemsRead)

	r.read("old3", 0) // the first opening after the update, which sends no time
	r.clk.Advance(time.Hour)
	r.read("new", 12)
	s = r.summary()
	require.Equal(t, 3, s.Totals.LegacyOpens, "nothing says that old3 was timed")
	r.clk.Advance(time.Hour)
	r.read("glance", 0)
	s = r.summary()
	require.Equal(t, 3, s.Totals.LegacyOpens)
	require.Equal(t, 5, s.Totals.Opens)
}
