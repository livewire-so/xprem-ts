import assert from "node:assert/strict";
import { test } from "node:test";

import { zeroTime } from "../gostd/time.ts";
import {
  PgInterval,
  PgTimestamptz,
  PgUUID,
  formatRfc3339,
  newUuidString,
  parsePgUUID,
  toInt32,
  toPgTimestamptz,
  toPgUUID,
  toPgUUIDPtr,
} from "./pgtypes.ts";

const canonical = "550e8400-e29b-41d4-a716-446655440000";

test("parsePgUUID follows uuid.Parse acceptance (Go probe 2026-12-31)", () => {
  for (const input of [
    canonical,
    "550E8400-E29B-41D4-A716-446655440000",
    "550e8400e29b41d4a716446655440000",
    "{550e8400-e29b-41d4-a716-446655440000}",
    "urn:uuid:550e8400-e29b-41d4-a716-446655440000",
    // The wrapper/prefix bytes are not validated by uuid.Parse.
    "x550e8400-e29b-41d4-a716-446655440000x",
    "xxxxxxxxx550e8400-e29b-41d4-a716-446655440000",
  ]) {
    const parsed = parsePgUUID(input);
    assert.equal(parsed.valid, true, input);
    assert.equal(parsed.string(), canonical, input);
  }
  assert.throws(() => parsePgUUID(""), /invalid uuid "": invalid UUID length: 0/);
  assert.throws(
    () => parsePgUUID("550e8400-e29b-41d4-a716-44665544000"),
    /invalid UUID length: 35/,
  );
  assert.throws(
    () => parsePgUUID("550e8400xe29b-41d4-a716-446655440000"),
    /invalid UUID format/,
  );
  assert.throws(
    () => parsePgUUID("zzzz8400-e29b-41d4-a716-446655440000"),
    /invalid UUID format/,
  );
});

test("PgUUID.scan follows pgtype.UUID.Scan, stricter than uuid.Parse", () => {
  const uuid = new PgUUID();
  uuid.scan(canonical);
  assert.equal(uuid.string(), canonical);
  uuid.scan("550e8400e29b41d4a716446655440000");
  assert.equal(uuid.string(), canonical);
  // Separator bytes are skipped without validation.
  uuid.scan("550e8400xe29b-41d4-a716-446655440000");
  assert.equal(uuid.string(), canonical);
  // Wrapped and URN forms reject here, unlike parsePgUUID.
  assert.throws(
    () => uuid.scan("{550e8400-e29b-41d4-a716-446655440000}"),
    /cannot parse UUID \{550e8400-e29b-41d4-a716-446655440000\}/,
  );
  assert.throws(
    () => uuid.scan("urn:uuid:550e8400-e29b-41d4-a716-446655440000"),
    /cannot parse UUID urn:uuid:/,
  );
  assert.throws(
    () => uuid.scan("550e8400-e29b-41d4-a716-44665544000z"),
    /encoding\/hex: invalid byte: U\+007A 'z'/,
  );
  assert.throws(
    () => uuid.scan("550e8400-e29b-41d4-a716-44665544000\u0001"),
    /encoding\/hex: invalid byte: U\+0001$/,
  );
});

test("toPgUUID maps unparseable ids to NULL, never the zero UUID", () => {
  assert.equal(toPgUUID(canonical).string(), canonical);
  for (const bad of ["", "not-a-uuid", "550e8400"]) {
    const mapped = toPgUUID(bad);
    assert.equal(mapped.valid, false, bad);
    assert.equal(mapped.string(), "", bad);
  }
  assert.equal(toPgUUIDPtr(null).valid, false);
  assert.equal(toPgUUIDPtr(canonical).string(), canonical);
});

test("PgTimestamptz and PgInterval zero values", () => {
  const ts = new PgTimestamptz();
  assert.equal(ts.valid, false);
  assert.equal(ts.time, zeroTime);
  assert.equal(toPgTimestamptz(null).valid, false);
  assert.equal(toPgTimestamptz(123n).time, 123n);
  assert.equal(toPgTimestamptz(123n).valid, true);
  const interval = new PgInterval();
  assert.equal(interval.valid, false);
  assert.equal(interval.microseconds, 0n);
});

test("formatRfc3339 drops the fraction like time.RFC3339", () => {
  // 2026-12-31T12:34:56.789Z in Unix nanoseconds.
  const nanos = 1798720496789000000n;
  assert.equal(formatRfc3339(nanos), "2026-12-31T12:34:56Z");
  assert.equal(formatRfc3339(0n), "1970-01-01T00:00:00Z");
});

test("newUuidString mints version-4 variant-1 UUIDs from the seam", () => {
  const fixed = (length: number): Uint8Array =>
    new Uint8Array(length).fill(0xab);
  assert.equal(
    newUuidString(fixed),
    "abababab-abab-4bab-abab-abababababab",
  );
  const minted = newUuidString();
  assert.match(
    minted,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
});

test("toInt32 wraps like a Go int32 conversion", () => {
  assert.equal(toInt32(42n), 42);
  assert.equal(toInt32(2n ** 31n), -2147483648);
  assert.equal(toInt32(-1n), -1);
  assert.equal(toInt32(2n ** 32n + 5n), 5);
});
