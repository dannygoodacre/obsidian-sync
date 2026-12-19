package api

import (
	"errors"
	"fmt"
	"net/http"
	"strings"

	"obsidian-sync/internal/store"
)

var (
	errPreconditionRequired = errors.New("precondition required") // 428
	errInvalidPrecondition  = errors.New("invalid precondition")  // 400
)

// parsePutPrecondition requires exactly one of If-Match: "<hash>" or If-None-Match: *.
// Every failure wraps errPreconditionRequired or errInvalidPrecondition.
func parsePutPrecondition(h http.Header) (store.Precondition, error) {
	ifNoneMatch := h.Values("If-None-Match")
	if len(ifNoneMatch) == 0 {
		hash, err := parseIfMatch(h)
		return store.Precondition{BaseHash: hash}, err
	}

	// The RFC allows both headers together; this API is deliberately stricter.
	if len(h.Values("If-Match")) > 0 {
		return store.Precondition{}, fmt.Errorf("%w: both If-Match and If-None-Match", errInvalidPrecondition)
	}
	if len(ifNoneMatch) != 1 || ifNoneMatch[0] != "*" {
		return store.Precondition{}, fmt.Errorf("%w: If-None-Match must be *", errInvalidPrecondition)
	}
	return store.Precondition{MustNotExist: true}, nil
}

// parseDeletePrecondition requires If-Match: "<hash>" and returns the base hash.
// Every failure wraps errPreconditionRequired or errInvalidPrecondition.
func parseDeletePrecondition(h http.Header) (string, error) {
	if len(h.Values("If-None-Match")) > 0 {
		return "", fmt.Errorf("%w: If-None-Match is not allowed on DELETE", errInvalidPrecondition)
	}
	return parseIfMatch(h)
}

func parseIfMatch(h http.Header) (string, error) {
	// Values, not Get: Get hides a second header line, and can't tell an empty header from a missing one.
	values := h.Values("If-Match")
	if len(values) == 0 {
		return "", errPreconditionRequired
	}

	hash, opened := strings.CutPrefix(values[0], `"`)
	hash, closed := strings.CutSuffix(hash, `"`)
	// Stored hashes are lowercase hex SHA-256 (I4), so no other value can ever match.
	isHash := len(hash) == 64 && strings.Trim(hash, "0123456789abcdef") == ""
	if len(values) != 1 || !opened || !closed || !isHash {
		return "", fmt.Errorf("%w: If-Match must be one double-quoted hash", errInvalidPrecondition)
	}
	return hash, nil
}
