// Package gocheck cross-checks the judge golden fixtures against the Go
// original. The fixtures under ../fixtures are generated from (rollout,
// signing) or hand-authored against (go-json) the reference implementation
// in ../lib/reference.mjs; this test is what makes them an oracle instead
// of a self-consistent snapshot: if the Go original and the fixtures
// disagree, the port's judge is wrong and must be fixed first.
package gocheck

import (
	"bytes"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	xcrypto "xprem/internal/crypto"
	"xprem/internal/rollout"
)

func readFixture(t *testing.T, name string, dst any) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "fixtures", name))
	if err != nil {
		t.Fatalf("read fixture %s: %v", name, err)
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		t.Fatalf("parse fixture %s: %v", name, err)
	}
}

func parseBucket(t *testing.T, id, s string) float64 {
	t.Helper()
	v, err := strconv.ParseFloat(s, 64)
	if err != nil {
		t.Fatalf("%s: bucket %q does not parse: %v", id, s, err)
	}
	return v
}

type rolloutFixture struct {
	Version int `json:"version"`
	Named   []struct {
		ID       string          `json:"id"`
		ClientID string          `json:"clientID"`
		Salt     string          `json:"salt"`
		Bucket   string          `json:"bucket"`
		InBucket map[string]bool `json:"inBucket"`
	} `json:"named"`
	Uint64Boundaries []struct {
		ID       string          `json:"id"`
		Uint64   string          `json:"uint64"`
		Bucket   string          `json:"bucket"`
		InBucket map[string]bool `json:"inBucket"`
	} `json:"uint64Boundaries"`
	UpdateSalts []struct {
		ID             string `json:"id"`
		AppID          string `json:"appId"`
		BranchName     string `json:"branchName"`
		RuntimeVersion string `json:"runtimeVersion"`
		UpdateID       string `json:"updateId"`
		ClientID       string `json:"clientID"`
		Salt           string `json:"salt"`
		Bucket         string          `json:"bucket"`
	} `json:"updateSalts"`
	Bulk struct {
		Percentages []int    `json:"percentages"`
		Salts       []string `json:"salts"`
		Devices     []struct {
			ClientID string `json:"clientID"`
			Results  []struct {
				Bucket string `json:"bucket"`
				Mask   int    `json:"mask"`
			} `json:"results"`
		} `json:"devices"`
	} `json:"bulk"`
}

func TestRolloutGoldenAgainstGoOriginal(t *testing.T) {
	var fx rolloutFixture
	readFixture(t, "rollout.json", &fx)

	// Fixture integrity: a shrunk fixture must fail here too, not just in
	// the JS harness.
	if fx.Version != 2 {
		t.Fatalf("rollout fixture version = %d, want 2", fx.Version)
	}
	if len(fx.Named) < 15 || len(fx.Uint64Boundaries) < 11 || len(fx.UpdateSalts) < 4 {
		t.Fatalf("rollout fixture shrunk: named=%d boundaries=%d updateSalts=%d",
			len(fx.Named), len(fx.Uint64Boundaries), len(fx.UpdateSalts))
	}
	if len(fx.Bulk.Devices) < 2000 || len(fx.Bulk.Salts) < 2 {
		t.Fatalf("rollout bulk shrunk: devices=%d salts=%d",
			len(fx.Bulk.Devices), len(fx.Bulk.Salts))
	}

	for _, c := range fx.Named {
		want := parseBucket(t, c.ID, c.Bucket)
		if got := rollout.Bucket(c.ClientID, c.Salt); got != want {
			t.Errorf("%s: Bucket = %v, fixture %v", c.ID, got, want)
		}
		for pctStr, wantIn := range c.InBucket {
			pct, err := strconv.Atoi(pctStr)
			if err != nil {
				t.Fatalf("%s: percentage %q: %v", c.ID, pctStr, err)
			}
			if got := rollout.InBucket(c.ClientID, c.Salt, pct); got != wantIn {
				t.Errorf("%s: InBucket(%d) = %v, fixture %v", c.ID, pct, got, wantIn)
			}
		}
	}

	// Every uint64 boundary, recomputed with the exact Go arithmetic the
	// bucketing code performs: float64(u) / float64(math.MaxUint64).
	for _, c := range fx.Uint64Boundaries {
		u, err := strconv.ParseUint(c.Uint64, 10, 64)
		if err != nil {
			t.Fatalf("%s: uint64 %q: %v", c.ID, c.Uint64, err)
		}
		got := float64(u) / float64(math.MaxUint64)
		want := parseBucket(t, c.ID, c.Bucket)
		if got != want {
			t.Errorf("%s: float64(%d)/float64(MaxUint64) = %v, fixture %v", c.ID, u, got, want)
		}
		for pctStr, wantIn := range c.InBucket {
			pct, err := strconv.Atoi(pctStr)
			if err != nil {
				t.Fatalf("%s: percentage %q: %v", c.ID, pctStr, err)
			}
			if in := got < float64(pct)/100; in != wantIn {
				t.Errorf("%s: bucket %v inBucket(%d) = %v, fixture %v", c.ID, got, pct, in, wantIn)
			}
		}
	}

	for _, c := range fx.UpdateSalts {
		// The update component is a decimal int64 row id, as produced by
		// strconv.FormatInt(row.ID, 10) in the repositories -- including
		// ids above 2^53 that a JS Number would round.
		rowID, err := strconv.ParseInt(c.UpdateID, 10, 64)
		if err != nil || strconv.FormatInt(rowID, 10) != c.UpdateID {
			t.Errorf("%s: updateId %q is not a decimal int64 row id", c.ID, c.UpdateID)
		}
		if got := rollout.UpdateSalt(c.AppID, c.BranchName, c.RuntimeVersion, c.UpdateID); got != c.Salt {
			t.Errorf("%s: UpdateSalt = %q, fixture %q", c.ID, got, c.Salt)
		}
		want := parseBucket(t, c.ID, c.Bucket)
		if got := rollout.Bucket(c.ClientID, c.Salt); got != want {
			t.Errorf("%s: Bucket = %v, fixture %v", c.ID, got, want)
		}
	}

	for _, d := range fx.Bulk.Devices {
		if len(d.Results) != len(fx.Bulk.Salts) {
			t.Fatalf("%s: results dimension %d != salts %d",
				d.ClientID, len(d.Results), len(fx.Bulk.Salts))
		}
		for i, salt := range fx.Bulk.Salts {
			res := d.Results[i]
			want := parseBucket(t, d.ClientID, res.Bucket)
			if got := rollout.Bucket(d.ClientID, salt); got != want {
				t.Errorf("%s salt %d: Bucket = %v, fixture %v", d.ClientID, i, got, want)
			}
			for bit, pct := range fx.Bulk.Percentages {
				wantIn := res.Mask&(1<<bit) != 0
				if got := rollout.InBucket(d.ClientID, salt, pct); got != wantIn {
					t.Errorf("%s salt %d: InBucket(%d) = %v, fixture mask %d",
						d.ClientID, i, pct, got, res.Mask)
				}
			}
		}
	}
}

type signingFixture struct {
	Version int `json:"version"`
	Keys    []struct {
		KeyID           string `json:"keyId"`
		PrivatePKCS1PEM string `json:"privatePkcs1Pem"`
		PrivatePKCS8PEM string `json:"privatePkcs8Pem"`
		PublicSPKIPEM   string `json:"publicSpkiPem"`
	} `json:"keys"`
	Bodies []struct {
		ID                string            `json:"id"`
		DataUTF8          string            `json:"dataUtf8"`
		DataBase64        string            `json:"dataBase64"`
		SignaturesByKeyID map[string]string `json:"signaturesByKeyId"`
	} `json:"bodies"`
}

func parsePublicKey(t *testing.T, keyID, pemText string) *rsa.PublicKey {
	t.Helper()
	block, _ := pem.Decode([]byte(pemText))
	if block == nil {
		t.Fatalf("key %s: public key PEM does not decode", keyID)
	}
	parsed, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		t.Fatalf("key %s: ParsePKIXPublicKey: %v", keyID, err)
	}
	publicKey, ok := parsed.(*rsa.PublicKey)
	if !ok {
		t.Fatalf("key %s: public key is not RSA", keyID)
	}
	return publicKey
}

func TestSigningGoldenAgainstGoOriginal(t *testing.T) {
	var fx signingFixture
	readFixture(t, "signing.json", &fx)
	if fx.Version != 2 || len(fx.Keys) < 2 || len(fx.Bodies) < 7 {
		t.Fatalf("signing fixture shrunk: version=%d keys=%d bodies=%d",
			fx.Version, len(fx.Keys), len(fx.Bodies))
	}
	publicKeys := map[string]*rsa.PublicKey{}
	for _, key := range fx.Keys {
		publicKeys[key.KeyID] = parsePublicKey(t, key.KeyID, key.PublicSPKIPEM)
	}

	for _, b := range fx.Bodies {
		data := b.DataUTF8
		if b.DataBase64 != "" {
			raw, err := base64.StdEncoding.DecodeString(b.DataBase64)
			if err != nil {
				t.Fatalf("%s: dataBase64: %v", b.ID, err)
			}
			data = string(raw)
		}
		digest := sha256.Sum256([]byte(data))
		for _, key := range fx.Keys {
			want, ok := b.SignaturesByKeyID[key.KeyID]
			if !ok {
				t.Errorf("%s: no golden signature for key %s", b.ID, key.KeyID)
				continue
			}
			for name, pemText := range map[string]string{
				"pkcs1": key.PrivatePKCS1PEM,
				"pkcs8": key.PrivatePKCS8PEM,
			} {
				got, err := xcrypto.SignRSASHA256(data, pemText)
				if err != nil {
					t.Errorf("%s/%s/%s: SignRSASHA256: %v", b.ID, key.KeyID, name, err)
					continue
				}
				if got != want {
					t.Errorf("%s/%s/%s: signature mismatch\n got %s\nwant %s",
						b.ID, key.KeyID, name, got, want)
				}
			}
			signature, err := base64.StdEncoding.DecodeString(want)
			if err != nil {
				t.Fatalf("%s/%s: golden signature is not base64: %v", b.ID, key.KeyID, err)
			}
			if err := rsa.VerifyPKCS1v15(publicKeys[key.KeyID], crypto.SHA256, digest[:], signature); err != nil {
				t.Errorf("%s/%s: VerifyPKCS1v15 under its own key: %v", b.ID, key.KeyID, err)
			}
			// Cross-key negative: key selection must be observable.
			for otherID, otherKey := range publicKeys {
				if otherID == key.KeyID {
					continue
				}
				if err := rsa.VerifyPKCS1v15(otherKey, crypto.SHA256, digest[:], signature); err == nil {
					t.Errorf("%s: signature by %s verifies under %s", b.ID, key.KeyID, otherID)
				}
			}
		}
	}
}

// ---------------------------------------------------------------------------
// Go JSON encoding: every fixture case marshaled from the equivalent Go
// type and compared byte for byte. Cases without a registered Go value
// (and registered values with no fixture case) fail, so coverage cannot
// silently shrink on either side. The one deliberate exclusion is
// string-lone-surrogates: a lone UTF-16 surrogate is a JS-string state
// with no Go string equivalent (Go strings are bytes; the byte-level
// invalid-UTF-8 cases cover the Go side of that rule).

type goJSONFixture struct {
	Version int `json:"version"`
	Cases   []struct {
		ID            string `json:"id"`
		Expected      string `json:"expected"`
		ExpectedError bool   `json:"expectedError"`
		Options       *struct {
			Newline    bool  `json:"newline"`
			EscapeHTML *bool `json:"escapeHTML"`
		} `json:"options"`
	} `json:"cases"`
}

func goJSONValues() map[string]any {
	zero := 0
	emptyString := ""
	return map[string]any{
		"struct-field-order": struct {
			ID             string `json:"id"`
			CreatedAt      string `json:"createdAt"`
			RuntimeVersion string `json:"runtimeVersion"`
			Assets         []any  `json:"assets"`
			LaunchAsset    struct {
				Hash        string `json:"hash"`
				Key         string `json:"key"`
				ContentType string `json:"contentType"`
			} `json:"launchAsset"`
		}{
			ID: "u-1", CreatedAt: "2026-01-01T00:00:00Z", RuntimeVersion: "1.0.0",
			Assets: []any{},
			LaunchAsset: struct {
				Hash        string `json:"hash"`
				Key         string `json:"key"`
				ContentType string `json:"contentType"`
			}{Hash: "abc", Key: "bundle", ContentType: "application/javascript"},
		},
		"omitempty-zero-values-dropped": struct {
			A    bool           `json:"a,omitempty"`
			B    int            `json:"b,omitempty"`
			C    string         `json:"c,omitempty"`
			D    *int           `json:"d,omitempty"`
			E    []int          `json:"e,omitempty"`
			F    map[string]int `json:"f,omitempty"`
			G    []int          `json:"g,omitempty"`
			H    []byte         `json:"h,omitempty"`
			Keep string         `json:"keep"`
		}{E: []int{}, F: map[string]int{}, H: []byte{}, Keep: "x"},
		"omitempty-nonempty-kept": struct {
			PtrZero        *int    `json:"ptrZero,omitempty"`
			PtrEmptyString *string `json:"ptrEmptyString,omitempty"`
			StructZero     struct {
				X int `json:"x"`
			} `json:"structZero,omitempty"`
			One    int  `json:"one,omitempty"`
			Truthy bool `json:"truthy,omitempty"`
		}{PtrZero: &zero, PtrEmptyString: &emptyString, One: 1, Truthy: true},
		"nil-vs-empty-collections": struct {
			NilSlice   []int          `json:"nilSlice"`
			EmptySlice []int          `json:"emptySlice"`
			NilMap     map[string]int `json:"nilMap"`
			EmptyMap   map[string]int `json:"emptyMap"`
			NilBytes   []byte         `json:"nilBytes"`
			EmptyBytes []byte         `json:"emptyBytes"`
		}{EmptySlice: []int{}, EmptyMap: map[string]int{}, EmptyBytes: []byte{}},
		"bytes-base64": struct {
			A []byte `json:"a"`
			B []byte `json:"b"`
			C []byte `json:"c"`
		}{A: []byte("hello"), B: []byte{251, 255, 190}, C: []byte{0}},
		"html-escaping": struct {
			Branch string `json:"branch"`
			URL    string `json:"url"`
		}{Branch: "a<b>c&d", URL: "https://example.com/?a=1&b=2"},
		"string-escapes":            "q\"bs\\nl\ncr\rtb\t nul\x00 us\x1f del\x7f slash/ apos'",
		"string-backspace-formfeed": "\b\f",
		"line-separators-escaped":   "a\u2028b\u2029c",
		"unicode-raw": struct {
			Branch string `json:"branch"`
			Emoji  string `json:"emoji"`
		}{Branch: "기능-브랜치", Emoji: "🚀"},
		"invalid-utf8-replaced":               string([]byte{255, 97, 195, 40}),
		"invalid-utf8-truncated-multibyte":    string([]byte{226, 130, 65}),
		"invalid-utf8-overlong-and-surrogate": string([]byte{192, 175, 237, 160, 128}),
		"string-bytes-bom-preserved":          string([]byte{239, 187, 191, 97}),
		"string-bytes-genuine-replacement-raw": string([]byte{239, 191, 189}),
		"map-string-keys-byte-order": map[string]int{
			"b": 1, "A": 2, "a": 3, "é": 4, "z": 5,
		},
		"map-astral-keys-byte-order": map[string]int{
			"\U00010000": 1, "\ue000": 2, "z": 3,
		},
		// Integer keys are stringified, then sorted as strings: -1, 10, 2.
		"map-int-keys-string-order": map[int]string{10: "ten", 2: "two", -1: "neg"},
		"map-int64-keys-exact": map[int64]string{
			9007199254740993: "plus-one", 9007199254740992: "exact", -1: "neg",
		},
		"map-invalid-utf8-key": map[string]int{
			string([]byte{255, 97}): 1, "a": 2,
		},
		"integers-exact": []any{
			int64(math.MinInt64), int64(math.MaxInt64), uint64(math.MaxUint64),
			9007199254740991, 0, -1, time.Duration(1500000000),
		},
		"float64-format": []float64{
			0.1, 100, 1e20, 1e21, 0.000001, 1e-7, 1.5e-7,
			math.Copysign(0, -1), 123456789.123456789,
			math.SmallestNonzeroFloat64, math.MaxFloat64, -2.5e-10,
		},
		"float32-format":  []float32{0.1, 0.333333333333, 1.5, -4033553.17633543, 3.992493366651398e+36},
		"float-nan-error": math.NaN(),
		"float-inf-error": math.Inf(1),
		"raw-message-compacted": struct {
			Metadata json.RawMessage `json:"metadata"`
		}{Metadata: json.RawMessage(` { "a" : "<x>&", "n": 1.0, "m": 1e2, "s": "a b" } `)},
		"raw-message-nil":           []json.RawMessage{nil},
		"raw-message-empty-error":   json.RawMessage{},
		"raw-message-invalid-error": json.RawMessage("{"),
		"manifest-extra-omitempty": []struct {
			ExpoClient           json.RawMessage `json:"expoClient"`
			Branch               string          `json:"branch"`
			BranchSurfingRefused string          `json:"branchSurfingRefused,omitempty"`
		}{
			{ExpoClient: json.RawMessage(`{"name":"app"}`), Branch: "main"},
			{ExpoClient: json.RawMessage(`{"name":"app"}`), Branch: "main", BranchSurfingRefused: "qa"},
		},
		"directive-shapes": []any{
			struct {
				Type       string `json:"type"`
				Parameters struct {
					CommitTime string `json:"commitTime"`
				} `json:"parameters"`
			}{
				Type: "rollBackToEmbedded",
				Parameters: struct {
					CommitTime string `json:"commitTime"`
				}{CommitTime: "2026-01-01T00:00:00.000Z"},
			},
			struct {
				Type string `json:"type"`
			}{Type: "noUpdateAvailable"},
		},
		"encoder-newline": struct {
			OK bool `json:"ok"`
		}{OK: true},
		"escape-html-off":          "<a>&",
		"nested-nulls-and-zeros":   []any{nil, 0, "", false, []int{}, map[string]int{}},
		"empty-struct":             []any{struct{}{}, map[string]int{}},
		"struct-vs-map-order-contrast": []any{
			struct {
				Z int `json:"z"`
				A int `json:"a"`
			}{Z: 1, A: 2},
			map[string]int{"z": 1, "a": 2},
		},
	}
}

var goJSONExcluded = map[string]string{
	"string-lone-surrogates": "JS-string state with no Go string equivalent; " +
		"the invalid-UTF-8 byte cases cover the Go side",
}

func TestGoJSONGoldenAgainstGoOriginal(t *testing.T) {
	var fx goJSONFixture
	readFixture(t, "go-json.json", &fx)
	if fx.Version != 2 || len(fx.Cases) < 37 {
		t.Fatalf("go-json fixture shrunk: version=%d cases=%d", fx.Version, len(fx.Cases))
	}
	values := goJSONValues()
	seen := map[string]bool{}
	for _, c := range fx.Cases {
		seen[c.ID] = true
		if _, excluded := goJSONExcluded[c.ID]; excluded {
			continue
		}
		value, ok := values[c.ID]
		if !ok {
			t.Errorf("%s: no equivalent Go value registered in gocheck", c.ID)
			continue
		}
		var got []byte
		var err error
		if c.Options == nil {
			got, err = json.Marshal(value)
		} else {
			var buf bytes.Buffer
			encoder := json.NewEncoder(&buf)
			if c.Options.EscapeHTML != nil {
				encoder.SetEscapeHTML(*c.Options.EscapeHTML)
			}
			err = encoder.Encode(value)
			got = buf.Bytes()
			if err == nil && !c.Options.Newline {
				got = bytes.TrimSuffix(got, []byte("\n"))
			}
		}
		if c.ExpectedError {
			if err == nil {
				t.Errorf("%s: Marshal succeeded with %s, fixture expects an error", c.ID, got)
			}
			continue
		}
		if err != nil {
			t.Errorf("%s: Marshal error %v, fixture expects %s", c.ID, err, c.Expected)
			continue
		}
		if string(got) != c.Expected {
			t.Errorf("%s:\n got %q\nwant %q", c.ID, got, c.Expected)
		}
	}
	for id := range values {
		if !seen[id] {
			t.Errorf("%s: Go value registered but fixture case is missing", id)
		}
	}
	for id, reason := range goJSONExcluded {
		if !seen[id] {
			t.Errorf("%s: excluded (%s) but fixture case is missing", id, reason)
		}
		if strings.TrimSpace(reason) == "" {
			t.Errorf("%s: exclusion without a reason", id)
		}
	}
}
