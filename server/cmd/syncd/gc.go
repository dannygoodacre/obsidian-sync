package main

import (
	"context"
	"log/slog"
	"time"

	"obsidian-sync/internal/store"
)

// runGC deletes expired blobs (I8) once straight away and then on every tick, until ctx is done.
// A failed run is logged and the loop carries on: GC must never take the server down (AT17).
func runGC(ctx context.Context, st *store.Store, interval, retention time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	// Checked before each run, because select picks randomly when a tick and cancellation are both ready.
	for ctx.Err() == nil {
		n, err := st.GC(ctx, time.Now().Add(-retention))
		if err != nil {
			slog.Error("blob gc failed", "err", err)
		} else {
			slog.Info("blob gc", "deleted", n)
		}

		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
