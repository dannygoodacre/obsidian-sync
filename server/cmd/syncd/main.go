package main

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"obsidian-sync/internal/api"
	"obsidian-sync/internal/store"
)

const gcInterval = 24 * time.Hour

func main() {
	sigs := make(chan os.Signal, 2)
	signal.Notify(sigs, os.Interrupt, syscall.SIGTERM)
	ctx, cancel := context.WithCancel(context.Background())
	force := make(chan struct{})
	// The first signal starts a graceful shutdown; a second one cuts the wait short (AT18).
	go func() {
		<-sigs
		cancel()
		<-sigs
		close(force)
	}()
	os.Exit(run(ctx, force, os.Getenv, os.Stderr, nil))
}

// run starts syncd and blocks until ctx is cancelled and shutdown has finished. It returns the
// exit code: 0 clean, 1 runtime failure or forced shutdown, 2 invalid config. Closing force
// stops waiting for in-flight requests. onListen, if set, gets the bound address, so tests can
// listen on port 0.
func run(ctx context.Context, force <-chan struct{}, getenv func(string) string, stderr io.Writer, onListen func(net.Addr)) (code int) {
	cfg, err := loadConfig(getenv)
	if err != nil {
		fmt.Fprintf(stderr, "syncd: invalid config:\n%v\n", err)
		return 2
	}
	slog.SetDefault(slog.New(slog.NewTextHandler(stderr, nil)))

	st, err := store.Open(ctx, cfg.DB)
	if err != nil {
		if ctx.Err() != nil { // a signal during startup is a clean stop, not a failure
			slog.Info("shutting down")
			return 0
		}
		slog.Error("open store failed", "err", err)
		return 1
	}
	// Deferred first so it runs last: the store closes only after the HTTP server and the GC
	// loop can no longer touch it (AT18).
	defer func() {
		if err := st.Close(); err != nil {
			slog.Error("close store failed", "err", err)
			code = 1
		}
		slog.Info("syncd stopped", "exit_code", code)
	}()

	gcCtx, stopGC := context.WithCancel(context.Background())
	gcDone := make(chan struct{})
	go func() {
		defer close(gcDone)
		runGC(gcCtx, st, gcInterval, cfg.BlobRetention)
	}()
	defer func() { stopGC(); <-gcDone }()

	ln, err := net.Listen("tcp", cfg.Addr)
	if err != nil {
		if ctx.Err() != nil {
			slog.Info("shutting down")
			return 0
		}
		slog.Error("listen failed", "addr", cfg.Addr, "err", err)
		return 1
	}

	var handlers gate
	srv := &http.Server{
		Handler: handlers.wrap(api.New(st, cfg.Token, cfg.MaxBytes).Handler()),
		// No ReadTimeout or WriteTimeout, so a slow upload of up to SYNC_MAX_BYTES still completes.
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	serveErr := make(chan error, 1)
	go func() { serveErr <- srv.Serve(ln) }()

	slog.Info("syncd started", "addr", ln.Addr().String(), "db", cfg.DB, "max_bytes", cfg.MaxBytes,
		"blob_retention", cfg.BlobRetention, "shutdown_timeout", cfg.ShutdownTimeout)
	if onListen != nil {
		onListen(ln.Addr())
	}

	select {
	case <-ctx.Done():
		slog.Info("shutting down")
	case err := <-serveErr:
		slog.Error("http server failed", "err", err)
		code = 1
	}

	wait, stopWait := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
	defer stopWait()
	go func() {
		select {
		case <-force:
			slog.Warn("second signal: not waiting for in-flight requests")
			stopWait()
		case <-wait.Done():
		}
	}()
	if err := srv.Shutdown(wait); err != nil {
		// A write that's cut off is rolled back by SQLite, and the client retries (AT18).
		slog.Warn("shutdown wait ended; closing open connections", "err", err)
		// Closing a connection cancels its request's context, so a write held in the store
		// rolls back now instead of after busy_timeout.
		_ = srv.Close()
		code = 1
	}
	handlers.close()
	return code
}

// gate lets the store close only once no handler can use it: net/http doesn't wait for
// handlers after Close, and a request it has already read can still reach its handler then (AT18).
type gate struct {
	mu      sync.RWMutex
	closing bool
	running sync.WaitGroup
}

func (g *gate) wrap(h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		g.mu.RLock()
		if g.closing {
			g.mu.RUnlock()
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(w, `{"error":"unavailable","message":"shutting down"}`+"\n")
			return
		}
		g.running.Add(1) // under the read lock, so never concurrent with Wait from zero
		g.mu.RUnlock()
		defer g.running.Done()
		h.ServeHTTP(w, r)
		if handlerReturned != nil {
			handlerReturned()
		}
	})
}

// handlerReturned is a test hook, nil in production: it runs after the API handler returns but
// before the gate stops counting it, so a test can hold a request there while shutdown runs.
var handlerReturned func()

// close turns away new requests and waits for running ones.
func (g *gate) close() {
	g.mu.Lock()
	g.closing = true
	g.mu.Unlock()
	g.running.Wait()
}
