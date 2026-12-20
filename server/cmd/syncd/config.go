package main

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode"
)

// minTokenBytes is the shortest accepted SYNC_TOKEN. Bytes, not characters,
// so a short multi-byte token can't slip under the entropy floor.
const minTokenBytes = 32

type config struct {
	Addr            string
	DB              string
	Token           string
	MaxBytes        int64
	BlobRetention   time.Duration
	ShutdownTimeout time.Duration
}

// loadConfig reads and validates the environment through getenv, so tests
// don't touch the real process environment. An empty value counts as unset
// (default applies) except SYNC_TOKEN. Every problem is collected so one
// start-up attempt shows them all (AT15).
func loadConfig(getenv func(string) string) (config, error) {
	var errs []error
	orDefault := func(key, def string) string {
		if v := getenv(key); v != "" {
			return v
		}
		return def
	}

	c := config{
		Addr:  orDefault("SYNC_ADDR", "127.0.0.1:8080"),
		DB:    orDefault("SYNC_DB", "./vault.db"),
		Token: getenv("SYNC_TOKEN"),
	}

	// The token's value must never appear in an error: these messages reach logs (AT15).
	if len(c.Token) < minTokenBytes {
		errs = append(errs, fmt.Errorf("SYNC_TOKEN: required, must be at least %d bytes", minTokenBytes))
	}
	// A pasted newline would otherwise surface later as every request getting 401.
	if strings.ContainsFunc(c.Token, unicode.IsSpace) {
		errs = append(errs, errors.New("SYNC_TOKEN: must not contain whitespace"))
	}

	n, err := strconv.ParseInt(orDefault("SYNC_MAX_BYTES", "52428800"), 10, 64)
	switch {
	case err != nil:
		errs = append(errs, fmt.Errorf("SYNC_MAX_BYTES: not a whole number of bytes: %q", getenv("SYNC_MAX_BYTES")))
	case n <= 0:
		errs = append(errs, fmt.Errorf("SYNC_MAX_BYTES: must be greater than zero, got %d", n))
	default:
		c.MaxBytes = n
	}

	for _, d := range []struct {
		key, def string
		dst      *time.Duration
	}{
		{"SYNC_BLOB_RETENTION", "720h", &c.BlobRetention},
		{"SYNC_SHUTDOWN_TIMEOUT", "10s", &c.ShutdownTimeout},
	} {
		v, err := time.ParseDuration(orDefault(d.key, d.def))
		switch {
		case err != nil:
			errs = append(errs, fmt.Errorf("%s: not a valid duration (e.g. 720h, 30s): %q", d.key, getenv(d.key)))
		case v <= 0:
			errs = append(errs, fmt.Errorf("%s: must be greater than zero, got %s", d.key, v))
		default:
			*d.dst = v
		}
	}

	if err := errors.Join(errs...); err != nil {
		return config{}, err
	}
	return c, nil
}
