package api

import (
	"errors"
	"net/http"
	"strings"
	"testing"

	"obsidian-sync/internal/store"
)

func TestParsePrecondition(t *testing.T) {
	hash := strings.Repeat("0123456789abcdef", 4)
	quoted := `"` + hash + `"`
	required, invalid := errPreconditionRequired, errInvalidPrecondition

	tests := []struct {
		name        string
		ifMatch     []string // one element per header line; nil = not sent
		ifNoneMatch []string
		wantPut     store.Precondition
		putErr      error
		wantDelete  string
		deleteErr   error
	}{
		{"If-Match", []string{quoted}, nil, store.Precondition{BaseHash: hash}, nil, hash, nil},
		{"If-None-Match *", nil, []string{"*"}, store.Precondition{MustNotExist: true}, nil, "", invalid},
		{"neither", nil, nil, store.Precondition{}, required, "", required},
		{"both", []string{quoted}, []string{"*"}, store.Precondition{}, invalid, "", invalid},
		{"both, If-None-Match empty", []string{quoted}, []string{""}, store.Precondition{}, invalid, "", invalid},
		{"both, If-Match empty", []string{""}, []string{"*"}, store.Precondition{}, invalid, "", invalid},

		{"If-Match unquoted", []string{hash}, nil, store.Precondition{}, invalid, "", invalid},
		{"If-Match no closing quote", []string{`"` + hash}, nil, store.Precondition{}, invalid, "", invalid},
		{"If-Match no opening quote", []string{hash + `"`}, nil, store.Precondition{}, invalid, "", invalid},
		{"If-Match weak", []string{"W/" + quoted}, nil, store.Precondition{}, invalid, "", invalid},
		{"If-Match *", []string{"*"}, nil, store.Precondition{}, invalid, "", invalid},
		{"If-Match list", []string{quoted + ", " + quoted}, nil, store.Precondition{}, invalid, "", invalid},
		{"If-Match on two lines", []string{quoted, quoted}, nil, store.Precondition{}, invalid, "", invalid},
		{"If-Match empty", []string{""}, nil, store.Precondition{}, invalid, "", invalid},
		{"If-Match empty quotes", []string{`""`}, nil, store.Precondition{}, invalid, "", invalid},
		{"If-Match not a hash", []string{`"xyz"`}, nil, store.Precondition{}, invalid, "", invalid},
		{"If-Match 64 non-hex", []string{`"` + strings.Repeat("g", 64) + `"`}, nil, store.Precondition{}, invalid, "", invalid},
		{"If-Match uppercase", []string{strings.ToUpper(quoted)}, nil, store.Precondition{}, invalid, "", invalid},

		{"If-None-Match hash", nil, []string{quoted}, store.Precondition{}, invalid, "", invalid},
		{"If-None-Match quoted *", nil, []string{`"*"`}, store.Precondition{}, invalid, "", invalid},
		{"If-None-Match empty", nil, []string{""}, store.Precondition{}, invalid, "", invalid},
		{"If-None-Match on two lines", nil, []string{"*", "*"}, store.Precondition{}, invalid, "", invalid},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			h := http.Header{}
			for _, v := range tt.ifMatch {
				h.Add("If-Match", v)
			}
			for _, v := range tt.ifNoneMatch {
				h.Add("If-None-Match", v)
			}

			pre, err := parsePutPrecondition(h)
			if pre != tt.wantPut || !errors.Is(err, tt.putErr) {
				t.Errorf("PUT = (%+v, %v), want (%+v, %v)", pre, err, tt.wantPut, tt.putErr)
			}
			base, err := parseDeletePrecondition(h)
			if base != tt.wantDelete || !errors.Is(err, tt.deleteErr) {
				t.Errorf("DELETE = (%q, %v), want (%q, %v)", base, err, tt.wantDelete, tt.deleteErr)
			}
		})
	}
}
