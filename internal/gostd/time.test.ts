import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatRFC3339Nano,
  parseRFC3339Nano,
  timeAdd,
  timeIsZero,
  timeSub,
  timeUnix,
  timeUnixMilli,
  unix,
  unixMilli,
  zeroTime,
} from "./time.ts";

test("zero time formats and parses as year 1", () => {
  assert.equal(formatRFC3339Nano(zeroTime), "0001-01-01T00:00:00Z");
  assert.equal(timeIsZero(zeroTime), true);
  assert.equal(
    parseRFC3339Nano("0001-01-01T00:00:00Z"),
    zeroTime,
  );
});

test("RFC3339Nano fraction: trailing zeros trimmed, omitted when zero", () => {
  const base = parseRFC3339Nano("2026-01-01T00:00:00Z");
  assert.equal(base, 1767225600n * 1000000000n);
  assert.equal(formatRFC3339Nano(base), "2026-01-01T00:00:00Z");
  const frac = parseRFC3339Nano("2026-01-01T00:00:00.120Z");
  assert.equal(formatRFC3339Nano(frac), "2026-01-01T00:00:00.12Z");
  const nano = parseRFC3339Nano("2026-01-01T00:00:00.000000001Z");
  assert.equal(nano - base, 1n);
  assert.equal(
    formatRFC3339Nano(nano),
    "2026-01-01T00:00:00.000000001Z",
  );
  const full = parseRFC3339Nano("2026-06-15T12:30:45.123456789Z");
  assert.equal(
    formatRFC3339Nano(full),
    "2026-06-15T12:30:45.123456789Z",
  );
});

test("offset forms normalize to UTC", () => {
  const seoul = parseRFC3339Nano("2026-01-01T09:00:00+09:00");
  assert.equal(formatRFC3339Nano(seoul), "2026-01-01T00:00:00Z");
  const behind = parseRFC3339Nano("2025-12-31T19:00:00-05:00");
  assert.equal(seoul, behind);
});

test("parse validates field ranges including leap years", () => {
  assert.equal(
    formatRFC3339Nano(parseRFC3339Nano("2024-02-29T00:00:00Z")),
    "2024-02-29T00:00:00Z",
  );
  for (const bad of [
    "2023-02-29T00:00:00Z",
    "2026-13-01T00:00:00Z",
    "2026-01-32T00:00:00Z",
    "2026-01-01T24:00:00Z",
    "2026-01-01T00:00:60Z",
    "2026-01-01 00:00:00Z",
    "2026-01-01T00:00:00",
  ]) {
    assert.throws(() => parseRFC3339Nano(bad), /parsing time/, bad);
  }
});

test("sub saturates, add and unix accessors floor correctly", () => {
  const epoch = unix(0n, 0n);
  assert.equal(timeSub(epoch, zeroTime), 2n ** 63n - 1n);
  assert.equal(timeSub(zeroTime, epoch), -(2n ** 63n));
  assert.equal(timeSub(epoch, epoch), 0n);
  assert.equal(
    formatRFC3339Nano(timeAdd(epoch, 1500000000n)),
    "1970-01-01T00:00:01.5Z",
  );
  assert.equal(timeUnix(unix(0n, -1n)), -1n);
  assert.equal(timeUnixMilli(unixMilli(-1500n)), -1500n);
  assert.equal(
    formatRFC3339Nano(unixMilli(-1n)),
    "1969-12-31T23:59:59.999Z",
  );
});

test("year outside [0,9999] is a marshal error", () => {
  const year10000 = parseRFC3339Nano("9999-12-31T00:00:00Z");
  assert.equal(
    formatRFC3339Nano(year10000),
    "9999-12-31T00:00:00Z",
  );
  assert.throws(
    () => formatRFC3339Nano(timeAdd(year10000, 86400n * 1000000000n)),
    /year outside of range/,
  );
});


test("fraction accepts comma and >9 digits, truncating to nanos", () => {
  assert.equal(
    parseRFC3339Nano("2024-01-02T15:04:05,123456789012Z"),
    parseRFC3339Nano("2024-01-02T15:04:05.123456789Z"),
  );
  assert.equal(
    parseRFC3339Nano("2024-01-02T15:04:05.9999999999Z"),
    parseRFC3339Nano("2024-01-02T15:04:05.999999999Z"),
  );
});

test("offset is normalized, not preserved (recorded decision)", () => {
  const parsed = parseRFC3339Nano("2024-01-02T15:04:05+09:00");
  assert.equal(formatRFC3339Nano(parsed), "2024-01-02T06:04:05Z");
});
