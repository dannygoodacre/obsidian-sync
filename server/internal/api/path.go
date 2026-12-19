package api

import (
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

const maxPathBytes = 1024

var errInvalidPath = errors.New("invalid path")

// normalizePath converts a decoded URL path to NFC and validates it.
// Every failure wraps errInvalidPath.
func normalizePath(raw string) (string, error) {
	// JSON replaces invalid bytes with U+FFFD, so clients couldn't tell such paths apart in /v1/changes.
	if !utf8.ValidString(raw) {
		return "", fmt.Errorf("%w: not valid UTF-8", errInvalidPath)
	}

	// Normalise first (AT8): NFC can change the byte length, and the limit applies to the stored form.
	path := norm.NFC.String(raw)

	if len(path) > maxPathBytes {
		return "", fmt.Errorf("%w: longer than %d bytes", errInvalidPath, maxPathBytes)
	}
	if strings.ContainsAny(path, "\\\x00") {
		return "", fmt.Errorf("%w: contains a backslash or NUL", errInvalidPath)
	}
	for segment := range strings.SplitSeq(path, "/") {
		// An empty segment also means an empty path or a leading or trailing slash.
		if segment == "" {
			return "", fmt.Errorf("%w: empty segment", errInvalidPath)
		}
		// Encoded "." and ".." arrive here decoded, so this check is what stops them (AT12).
		if strings.HasPrefix(segment, ".") {
			return "", fmt.Errorf("%w: segment starts with a dot", errInvalidPath)
		}
	}
	return path, nil
}
