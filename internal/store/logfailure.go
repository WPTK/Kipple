package store

import (
	"context"
	"errors"
	"log/slog"
)

// LogFailure logs err, of work done for a request, at level; or at debug when the work was called off: whoever asked
// went away (a page closed or reloaded while it loads), which is no fault of the server's.
func LogFailure(log *slog.Logger, level slog.Level, msg string, err error, args ...any) {
	if errors.Is(err, context.Canceled) {
		level = slog.LevelDebug
	}
	log.Log(context.Background(), level, msg, append([]any{"err", err}, args...)...)
}
