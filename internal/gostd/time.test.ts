import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatDuration,
  formatRFC3339Nano,
  parseDuration,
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

// Golden vectors from Go time.ParseDuration / Duration.String (run
// against the Go toolchain, not derived by hand).
test("parseDuration accepts Go's grammar", () => {
  const cases: Array<[string, bigint]> = [
    ["0", 0n],
    ["+0", 0n],
    ["-0", 0n],
    ["0s", 0n],
    ["-0s", 0n],
    ["1ns", 1n],
    ["-1ns", -1n],
    ["+1.5h", 5400000000000n],
    ["1h30m", 5400000000000n],
    ["1.5s", 1500000000n],
    [".5s", 500000000n],
    ["-.5s", -500000000n],
    ["1.s", 1000000000n],
    ["1us", 1000n],
    ["1µs", 1000n],
    ["1μs", 1000n],
    ["1ms", 1000000n],
    ["1m", 60000000000n],
    ["1h", 3600000000000n],
    ["1.000000001s", 1000000001n],
    ["1.0000000001s", 1000000000n],
    ["1.5ns", 1n],
    ["0001s", 1000000000n],
    ["1h0.5m", 3630000000000n],
    ["1ns1ns", 2n],
    // Go computes the fraction in float64; a long run of 9s rounds
    // up to the next second.
    ["0.999999999999999999999s", 1000000000n],
    // leadingFraction stops accumulating at its uint64 guard and
    // ignores the remaining digits: hundreds of fraction digits
    // neither overflow float64 (no RangeError from BigInt(NaN))
    // nor drop the leading digits Go keeps.
    ["0." + "9".repeat(100) + "s", 1000000000n],
    ["0." + "9".repeat(308) + "s", 1000000000n],
    ["0." + "9".repeat(309) + "s", 1000000000n],
    ["0." + "9".repeat(400) + "s", 1000000000n],
    ["0." + "1".repeat(309) + "s", 111111111n],
    ["0." + "1".repeat(310) + "s", 111111111n],
    ["9223372036854775807ns", 9223372036854775807n],
    ["-9223372036854775808ns", -9223372036854775808n],
    ["2562047h47m16.854775807s", 9223372036854775807n],
    ["-2562047h47m16.854775808s", -9223372036854775808n],
    [
      "-4611686018427387904ns4611686018427387904ns",
      -9223372036854775808n,
    ],
  ];
  for (const [input, expected] of cases) {
    assert.equal(parseDuration(input), expected, input);
  }
});

test("parseDuration error text matches Go, overflow included", () => {
  const cases: Array<[string, string]> = [
    ["", 'time: invalid duration ""'],
    ["-", 'time: invalid duration "-"'],
    ["s", 'time: invalid duration "s"'],
    [".", 'time: invalid duration "."'],
    [".s", 'time: invalid duration ".s"'],
    ["--1s", 'time: invalid duration "--1s"'],
    [" 1s", 'time: invalid duration " 1s"'],
    ["1", 'time: missing unit in duration "1"'],
    ["1.", 'time: missing unit in duration "1."'],
    ["00", 'time: missing unit in duration "00"'],
    ["0.5", 'time: missing unit in duration "0.5"'],
    ["1h2", 'time: missing unit in duration "1h2"'],
    ["1.5.5s", 'time: missing unit in duration "1.5.5s"'],
    ["1x", 'time: unknown unit "x" in duration "1x"'],
    ["1h1x", 'time: unknown unit "x" in duration "1h1x"'],
    ["1e3s", 'time: unknown unit "e" in duration "1e3s"'],
    ["1s ", 'time: unknown unit "s " in duration "1s "'],
    ["1h-30m", 'time: unknown unit "h-" in duration "1h-30m"'],
    // The time package quotes non-ASCII bytes as \xNN.
    ["1€", 'time: unknown unit "\\xe2\\x82\\xac" in duration "1\\xe2\\x82\\xac"'],
    ["10000000000h", 'time: invalid duration "10000000000h"'],
    [
      "9223372036854775808ns",
      'time: invalid duration "9223372036854775808ns"',
    ],
    [
      "-9223372036854775809ns",
      'time: invalid duration "-9223372036854775809ns"',
    ],
    [
      "2562047h47m16.854775808s",
      'time: invalid duration "2562047h47m16.854775808s"',
    ],
    [
      "9223372036854775807ns1ns",
      'time: invalid duration "9223372036854775807ns1ns"',
    ],
    // Integer overflow is reported before the unit is read, but
    // exactly 2^63 reaches the unit check.
    [
      "99999999999999999999999x",
      'time: invalid duration "99999999999999999999999x"',
    ],
    [
      "9223372036854775808x",
      'time: unknown unit "x" in duration "9223372036854775808x"',
    ],
  ];
  for (const [input, message] of cases) {
    assert.throws(
      () => parseDuration(input),
      (err: unknown) =>
        err instanceof Error && err.message === message,
      input,
    );
  }
});

test("formatDuration matches Duration.String", () => {
  const cases: Array<[bigint, string]> = [
    [0n, "0s"],
    [1n, "1ns"],
    [-1n, "-1ns"],
    [999n, "999ns"],
    [1000n, "1µs"],
    [1500n, "1.5µs"],
    [10000n, "10µs"],
    [100000n, "100µs"],
    [999999n, "999.999µs"],
    [1000000n, "1ms"],
    [1234567n, "1.234567ms"],
    [1000000000n, "1s"],
    [1100000000n, "1.1s"],
    [1000000001n, "1.000000001s"],
    [60000000000n, "1m0s"],
    [61000000000n, "1m1s"],
    [3600000000000n, "1h0m0s"],
    [3661000000000n, "1h1m1s"],
    [86400000000000n, "24h0m0s"],
    [90061000000000n, "25h1m1s"],
    [-3661500000000n, "-1h1m1.5s"],
    [9223372036854775807n, "2562047h47m16.854775807s"],
    [-9223372036854775808n, "-2562047h47m16.854775808s"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(formatDuration(input), expected, String(input));
    assert.equal(parseDuration(expected), input, expected);
  }
});
