import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatGoTimeRFC3339Nano,
  goTimeAdd,
  goTimeFromUnix,
  goTimeFromUnixMilli,
  goTimeIsZero,
  goTimeSub,
  goTimeUnixMilli,
  goTimeUnixSeconds,
  parseGoTimeRFC3339Nano,
  zeroGoTime,
} from "./time.ts";

test("zero time formats and parses as year 1", () => {
  assert.equal(formatGoTimeRFC3339Nano(zeroGoTime), "0001-01-01T00:00:00Z");
  assert.equal(goTimeIsZero(zeroGoTime), true);
  assert.equal(
    parseGoTimeRFC3339Nano("0001-01-01T00:00:00Z").unixNanos,
    zeroGoTime.unixNanos,
  );
});

test("RFC3339Nano fraction: trailing zeros trimmed, omitted when zero", () => {
  const base = parseGoTimeRFC3339Nano("2026-01-01T00:00:00Z");
  assert.equal(base.unixNanos, 1767225600n * 1000000000n);
  assert.equal(formatGoTimeRFC3339Nano(base), "2026-01-01T00:00:00Z");
  const frac = parseGoTimeRFC3339Nano("2026-01-01T00:00:00.120Z");
  assert.equal(formatGoTimeRFC3339Nano(frac), "2026-01-01T00:00:00.12Z");
  const nano = parseGoTimeRFC3339Nano("2026-01-01T00:00:00.000000001Z");
  assert.equal(nano.unixNanos - base.unixNanos, 1n);
  assert.equal(
    formatGoTimeRFC3339Nano(nano),
    "2026-01-01T00:00:00.000000001Z",
  );
  const full = parseGoTimeRFC3339Nano("2026-06-15T12:30:45.123456789Z");
  assert.equal(
    formatGoTimeRFC3339Nano(full),
    "2026-06-15T12:30:45.123456789Z",
  );
});

test("offset forms normalize to UTC", () => {
  const seoul = parseGoTimeRFC3339Nano("2026-01-01T09:00:00+09:00");
  assert.equal(formatGoTimeRFC3339Nano(seoul), "2026-01-01T00:00:00Z");
  const behind = parseGoTimeRFC3339Nano("2025-12-31T19:00:00-05:00");
  assert.equal(seoul.unixNanos, behind.unixNanos);
});

test("parse validates field ranges including leap years", () => {
  assert.equal(
    formatGoTimeRFC3339Nano(parseGoTimeRFC3339Nano("2024-02-29T00:00:00Z")),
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
    "2026-01-01T00:00:00.1234567890Z",
  ]) {
    assert.throws(() => parseGoTimeRFC3339Nano(bad), /parsing time/, bad);
  }
});

test("sub saturates, add and unix accessors floor correctly", () => {
  const epoch = goTimeFromUnix(0n, 0n);
  assert.equal(goTimeSub(epoch, zeroGoTime), 2n ** 63n - 1n);
  assert.equal(goTimeSub(zeroGoTime, epoch), -(2n ** 63n));
  assert.equal(goTimeSub(epoch, epoch), 0n);
  assert.equal(
    formatGoTimeRFC3339Nano(goTimeAdd(epoch, 1500000000n)),
    "1970-01-01T00:00:01.5Z",
  );
  assert.equal(goTimeUnixSeconds(goTimeFromUnix(0n, -1n)), -1n);
  assert.equal(goTimeUnixMilli(goTimeFromUnixMilli(-1500n)), -1500n);
  assert.equal(
    formatGoTimeRFC3339Nano(goTimeFromUnixMilli(-1n)),
    "1969-12-31T23:59:59.999Z",
  );
});

test("year outside [0,9999] is a marshal error", () => {
  const year10000 = parseGoTimeRFC3339Nano("9999-12-31T00:00:00Z");
  assert.equal(
    formatGoTimeRFC3339Nano(year10000),
    "9999-12-31T00:00:00Z",
  );
  assert.throws(
    () => formatGoTimeRFC3339Nano(goTimeAdd(year10000, 86400n * 1000000000n)),
    /year outside of range/,
  );
});
