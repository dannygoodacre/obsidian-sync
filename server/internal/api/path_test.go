package api

import (
	"errors"
	"strings"
	"testing"
)

func TestNormalizePath(t *testing.T) {
	t.Skip("TODO(#7): normalizePath is not implemented yet")

	valid := []struct{ in, want string }{
		{"a.md", "a.md"},
		{"daily/2026-12-17.md", "daily/2026-12-17.md"},
		{"notes/with space.md", "notes/with space.md"},
		{"cafe\u0301.md", "caf\u00e9.md"}, // NFD é (e + combining accent) -> NFC é
		{"a..b.md", "a..b.md"},            // dots inside a name are fine
	}
	for _, tt := range valid {
		got, err := normalizePath(tt.in)
		if err != nil || got != tt.want {
			t.Errorf("normalizePath(%q) = (%q, %v), want (%q, nil)", tt.in, got, err, tt.want)
		}
	}

	invalid := []string{
		"",
		"/a.md",
		"a//b.md",
		"a/",
		"./a.md",
		"../x.md",
		"a/../b.md",
		".obsidian/app.json",
		"notes/.hidden.md",
		`a\b.md`,
		"a\x00.md",
		strings.Repeat("a", 1025),
	}
	for _, in := range invalid {
		if _, err := normalizePath(in); !errors.Is(err, errInvalidPath) {
			t.Errorf("normalizePath(%q) err = %v, want errInvalidPath", in, err)
		}
	}
}
