package store

import (
	"context"
	"database/sql"
	"testing"

	"github.com/stretchr/testify/require"
)

func (e *env) insertStat(kind, session string, ts int64) {
	e.t.Helper()
	require.NoError(e.t, e.db.WithWrite(e.ctx, func(ctx context.Context, tx *sql.Tx) error {
		return InsertStat(ctx, tx, StatRow{TS: ts, LocalDate: "2026-09-01", Kind: kind, Client: "web", ItemID: 1, FeedID: 1, FeedTitle: "F", SessionKey: session})
	}))
}

const timedSinceRow = `FROM settings WHERE key = 'sys.stats_timed_since'`

func TestStatsTimedSinceIsTheFirstOpenOfNewStatistics(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	e.insertStat("star", "", 50)
	require.Zero(t, e.count(`SELECT count(*) `+timedSinceRow), "a star is not a reading")
	for i, k := range []string{"open", "open", "read_time", "scroll"} {
		e.insertStat(k, "k", int64(100*(i+1)))
		require.Equal(t, 100, e.count(`SELECT CAST(value AS INTEGER) `+timedSinceRow), "only the first is kept")
	}
}

// Opens from before time was recorded do not say when it began: the first timed row does, with the open it belongs to.
func TestStatsTimedSinceStoredOnFirstTimedRow(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	seedOpens(t, e, 2, "2026-08-01") // ts 1001 and 1002
	e.insertStat("open", "a", 5000)
	e.insertStat("open", "b", 5001)
	require.Zero(t, e.count(`SELECT count(*) `+timedSinceRow), "nothing timed yet")
	e.insertStat("read_time", "b", 5012)
	require.Equal(t, 5001, e.count(`SELECT CAST(value AS INTEGER) `+timedSinceRow))
	e.insertStat("read_time", "a", 5020)
	require.Equal(t, 5001, e.count(`SELECT CAST(value AS INTEGER) `+timedSinceRow), "only the first is kept")
	// a's own time shows that it was timed too, whatever the setting says; the two before it stay old.
	require.EqualValues(t, 5000, mustCut(t, e))
}

// seedOpens inserts n open rows in chunks, each its own WithWrite call: a single 25,000-row insert
// (one recursive-CTE statement, or one exec loop) risks WithWrite's fixed 10 s deadline under
// `-race`, whose instrumentation slows every exec down a lot even though the test is fine without
// it (this tripped CI once; not a production concern, since production never inserts like this).
func seedOpens(t testing.TB, e *env, n int, date string) {
	t.Helper()
	const chunk = 5000
	for start := 0; start < n; start += chunk {
		end := min(start+chunk, n)
		e.exec(`WITH RECURSIVE c(i) AS (SELECT ?1 + 1 UNION ALL SELECT i+1 FROM c WHERE i < ?2)
			INSERT INTO stats_events (ts, local_date, local_hour, local_weekday, kind, client, item_id, feed_id, feed_title)
			SELECT 1000 + i, ?3, 9, 0, 'open', 'web', i, 1, 'F' FROM c`, start, end, date)
	}
}

func TestStatsDeleteWindowsAndProgress(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	seedOpens(t, e, 25000, "2026-09-20")
	calls := 0
	n, err := StatsDelete(e.ctx, e.db, "2026-09-20", "2026-09-20", func() { calls++ })
	require.NoError(t, err)
	require.Equal(t, 25000, n)
	require.Equal(t, 3, calls, "one progress call per 10,000-id window")
	require.Zero(t, e.count("SELECT count(*) FROM stats_events"))
}
