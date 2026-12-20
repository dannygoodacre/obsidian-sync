package main

import (
	"strings"
	"testing"
	"time"
)

const goodToken = "0123456789abcdef0123456789abcdef" // 32 bytes

func env(m map[string]string) func(string) string {
	return func(k string) string { return m[k] }
}

// AT15: invalid values refuse to start with an error naming the variable.
func TestLoadConfigInvalid(t *testing.T) {
	tests := []struct {
		name string
		env  map[string]string
		want string
	}{
		{"max bytes not a number", map[string]string{"SYNC_MAX_BYTES": "abc"}, "SYNC_MAX_BYTES"},
		{"max bytes zero", map[string]string{"SYNC_MAX_BYTES": "0"}, "SYNC_MAX_BYTES"},
		{"max bytes negative", map[string]string{"SYNC_MAX_BYTES": "-1"}, "SYNC_MAX_BYTES"},
		{"retention days unit", map[string]string{"SYNC_BLOB_RETENTION": "1d"}, "SYNC_BLOB_RETENTION"},
		{"retention zero", map[string]string{"SYNC_BLOB_RETENTION": "0s"}, "SYNC_BLOB_RETENTION"},
		{"retention negative", map[string]string{"SYNC_BLOB_RETENTION": "-1h"}, "SYNC_BLOB_RETENTION"},
		{"shutdown timeout garbage", map[string]string{"SYNC_SHUTDOWN_TIMEOUT": "x"}, "SYNC_SHUTDOWN_TIMEOUT"},
		{"shutdown timeout zero", map[string]string{"SYNC_SHUTDOWN_TIMEOUT": "0s"}, "SYNC_SHUTDOWN_TIMEOUT"},
		{"no token", map[string]string{"SYNC_TOKEN": ""}, "SYNC_TOKEN"},
		{"31-byte token", map[string]string{"SYNC_TOKEN": goodToken[:31]}, "SYNC_TOKEN"},
		// 16 two-byte runes is 16 characters but 32 bytes: valid. 15 is 30 bytes: not.
		{"short multibyte token", map[string]string{"SYNC_TOKEN": strings.Repeat("é", 15)}, "SYNC_TOKEN"},
		{"token with trailing newline", map[string]string{"SYNC_TOKEN": goodToken + "\n"}, "SYNC_TOKEN"},
		{"token with a space", map[string]string{"SYNC_TOKEN": " " + goodToken}, "SYNC_TOKEN"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			e := map[string]string{"SYNC_TOKEN": goodToken}
			for k, v := range tt.env {
				e[k] = v
			}
			_, err := loadConfig(env(e))
			if err == nil {
				t.Fatal("want error, got nil")
			}
			if !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("error %q does not name %s", err, tt.want)
			}
		})
	}
}

// AT15: a 32-byte token made of 16 two-byte characters is accepted.
func TestLoadConfigTokenCountsBytes(t *testing.T) {
	if _, err := loadConfig(env(map[string]string{"SYNC_TOKEN": strings.Repeat("é", 16)})); err != nil {
		t.Fatal(err)
	}
}

// AT15: one start-up attempt reports every problem.
func TestLoadConfigReportsAllErrors(t *testing.T) {
	_, err := loadConfig(env(map[string]string{
		"SYNC_MAX_BYTES": "abc", "SYNC_BLOB_RETENTION": "1d", "SYNC_SHUTDOWN_TIMEOUT": "x",
	}))
	if err == nil {
		t.Fatal("want error")
	}
	for _, k := range []string{"SYNC_TOKEN", "SYNC_MAX_BYTES", "SYNC_BLOB_RETENTION", "SYNC_SHUTDOWN_TIMEOUT"} {
		if !strings.Contains(err.Error(), k) {
			t.Errorf("error %q does not name %s", err, k)
		}
	}
}

// AT15: the token's value must never leak into an error, valid or not.
func TestLoadConfigErrorOmitsToken(t *testing.T) {
	for _, tok := range []string{"SECRETshort", goodToken} {
		_, err := loadConfig(env(map[string]string{"SYNC_TOKEN": tok, "SYNC_MAX_BYTES": "abc"}))
		if err == nil {
			t.Fatal("want error")
		}
		if strings.Contains(err.Error(), tok) {
			t.Fatalf("error leaks token: %q", err)
		}
	}
}

// AT15: given only a valid token, every other value is its default; empty counts as unset.
func TestLoadConfigDefaults(t *testing.T) {
	want := config{
		Addr: "127.0.0.1:8080", DB: "./vault.db", Token: goodToken,
		MaxBytes: 52428800, BlobRetention: 720 * time.Hour, ShutdownTimeout: 10 * time.Second,
	}
	for _, e := range []map[string]string{
		{"SYNC_TOKEN": goodToken},
		{"SYNC_TOKEN": goodToken, "SYNC_ADDR": "", "SYNC_DB": "", "SYNC_MAX_BYTES": "", "SYNC_BLOB_RETENTION": "", "SYNC_SHUTDOWN_TIMEOUT": ""},
	} {
		got, err := loadConfig(env(e))
		if err != nil {
			t.Fatal(err)
		}
		if got != want {
			t.Fatalf("got %+v, want %+v", got, want)
		}
	}
}

// AT15: valid overrides are used.
func TestLoadConfigOverrides(t *testing.T) {
	got, err := loadConfig(env(map[string]string{
		"SYNC_TOKEN": goodToken, "SYNC_ADDR": ":9", "SYNC_DB": "/x.db",
		"SYNC_MAX_BYTES": "7", "SYNC_BLOB_RETENTION": "1h30m", "SYNC_SHUTDOWN_TIMEOUT": "2s",
	}))
	if err != nil {
		t.Fatal(err)
	}
	want := config{Addr: ":9", DB: "/x.db", Token: goodToken, MaxBytes: 7, BlobRetention: 90 * time.Minute, ShutdownTimeout: 2 * time.Second}
	if got != want {
		t.Fatalf("got %+v, want %+v", got, want)
	}
}
