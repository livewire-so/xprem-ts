package livekit

import (
	"encoding/json"
	"strings"
	"testing"

	"xprem/internal/crypto"
)

// Seed-normalization and database-ownership unit proofs: each case here
// is a mutation that previously compared equal (or connected elsewhere)
// and must now be distinguished or refused.

func TestExactNumbersKeepsDecimalPrecision(t *testing.T) {
	decode := func(text string) any {
		var value any
		decoder := json.NewDecoder(strings.NewReader(text))
		decoder.UseNumber()
		if err := decoder.Decode(&value); err != nil {
			t.Fatal(err)
		}
		return exactNumbers(value)
	}
	// Distinct arbitrary-precision decimals must stay distinct (they
	// previously rounded through float64 to the same value).
	a := decode(`1.00000000000000001`)
	b := decode(`1.0`)
	aJSON, _ := json.Marshal(a)
	bJSON, _ := json.Marshal(b)
	if string(aJSON) == string(bJSON) {
		t.Fatalf("decimal precision lost: %s == %s", aJSON, bJSON)
	}
	if _, tagged := a.(map[string]any); !tagged {
		t.Fatalf("non-round-tripping decimal must be tagged, got %T %v", a, a)
	}
	// Exactly representable values stay numeric.
	if got := decode(`1.5`); got != 1.5 {
		t.Fatalf("1.5 must stay numeric, got %v", got)
	}
	if got := decode(`42`); got != int64(42) {
		t.Fatalf("42 must stay an integer, got %v", got)
	}
}

func TestExactNumbersTaggedObjectCollision(t *testing.T) {
	decode := func(text string) any {
		var value any
		decoder := json.NewDecoder(strings.NewReader(text))
		decoder.UseNumber()
		if err := decoder.Decode(&value); err != nil {
			t.Fatal(err)
		}
		return exactNumbers(value)
	}
	number := decode(`9007199254740993`)
	object := decode(`{"$int64": "9007199254740993"}`)
	numberJSON, _ := json.Marshal(number)
	objectJSON, _ := json.Marshal(object)
	if string(numberJSON) == string(objectJSON) {
		t.Fatalf("stored object collides with tagged number: %s", numberJSON)
	}
}

func TestLeaderIDShapeMinuteOrSecondTwenty(t *testing.T) {
	for _, value := range []string{
		"host_2026_01_01T15_20_05_123",
		"host_2026_01_01T15_05_20_123",
		"my-host_2026_12_31T23_59_59_1",
	} {
		if !isLeaderIDShape(value) {
			t.Fatalf("leader id %q must match", value)
		}
	}
	for _, value := range []string{
		"host_2026_13_01T15_20_05_123",
		"host_not-a-timestamp_123",
		"_2026_01_01T15_20_05_123",
		"host_2026_01_01T15_20_05_abc",
	} {
		if isLeaderIDShape(value) {
			t.Fatalf("leader id %q must not match", value)
		}
	}
}

func TestNormalizeSeedSnapshotAdminPasswordVerified(t *testing.T) {
	t.Setenv("ADMIN_EMAIL", "judge-admin@example.com")
	t.Setenv("ADMIN_PASSWORD", "Judge-Admin-Password-1!")
	goodHash, err := crypto.HashPassword("Judge-Admin-Password-1!")
	if err != nil {
		t.Fatal(err)
	}
	otherHash, err := crypto.HashPassword("a-different-password")
	if err != nil {
		t.Fatal(err)
	}
	adminRow := func(hash string) DBSnapshot {
		return DBSnapshot{"users": {{
			"id":            "11111111-1111-4111-8111-111111111111",
			"email":         "judge-admin@example.com",
			"password_hash": hash,
			"is_admin":      true,
			"created_at":    "2026-01-01T00:00:00Z",
			"updated_at":    "2026-01-01T00:00:00Z",
		}}}
	}
	normalized, err := NormalizeSeedSnapshot(adminRow(goodHash))
	if err != nil {
		t.Fatalf("verified admin hash must normalize: %v", err)
	}
	if normalized["users"][0]["password_hash"] != "<bcrypt:verified>" {
		t.Fatalf("admin hash marker = %v", normalized["users"][0]["password_hash"])
	}
	// A different valid bcrypt hash is a different admin password: error,
	// never a shape-only marker.
	if _, err := NormalizeSeedSnapshot(adminRow(otherHash)); err == nil {
		t.Fatal("different admin password hash must be rejected")
	}
	// A non-admin user row is never masked, whatever its hash shape.
	other := DBSnapshot{"users": {{
		"id":            "22222222-2222-4222-8222-222222222222",
		"email":         "someone@example.com",
		"password_hash": otherHash,
		"is_admin":      false,
		"created_at":    "2026-01-01T00:00:00Z",
	}}}
	normalized, err = NormalizeSeedSnapshot(other)
	if err != nil {
		t.Fatal(err)
	}
	if normalized["users"][0]["password_hash"] != otherHash {
		t.Fatal("non-admin password hash must compare exactly")
	}
}

func TestValidateAdminURLRejectsDatabaseOverrides(t *testing.T) {
	for _, raw := range []string{
		"postgres://postgres@localhost:5432/judge_admin?dbname=other",
		"postgres://postgres@localhost:5432/judge_admin?database=other",
		"postgres://postgres@localhost:5432/judge_admin?sslmode=disable&DBName=other",
		"mysql://localhost/judge_admin",
	} {
		if err := ValidateAdminURL(raw); err == nil {
			t.Fatalf("admin URL %q must be rejected", raw)
		}
	}
	if err := ValidateAdminURL(
		"postgres://postgres@localhost:5432/judge_admin?sslmode=disable"); err != nil {
		t.Fatalf("plain admin URL must pass: %v", err)
	}
	derived, err := DatabaseURLFor(
		"postgres://postgres@localhost:5432/judge_admin?sslmode=disable", "judge_a_1")
	if err != nil {
		t.Fatal(err)
	}
	if derived != "postgres://postgres@localhost:5432/judge_a_1?sslmode=disable" {
		t.Fatalf("derived URL = %q", derived)
	}
	if _, err := DatabaseURLFor(
		"postgres://postgres@localhost:5432/judge_admin?dbname=other", "judge_a_1"); err == nil {
		t.Fatal("deriving from an override admin URL must be rejected")
	}
}
