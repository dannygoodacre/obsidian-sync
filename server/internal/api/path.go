package api

import "errors"

var errInvalidPath = errors.New("invalid path")

// normalizePath converts a raw URL path to NFC and validates it.
// Every failure wraps errInvalidPath.
func normalizePath(raw string) (string, error) {
	// TODO(#7): implement.
	return "", errors.New("not implemented")
}
