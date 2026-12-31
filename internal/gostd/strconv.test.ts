import assert from "node:assert/strict";
import { test } from "node:test";
import {
  goAtoi,
  goFormatBool,
  goFormatInt64,
  goFormatUint64,
  goItoa,
  goParseBool,
  goParseInt64,
  goParseUint64,
  goQuote,
  INT64_MAX,
  INT64_MIN,
  UINT64_MAX,
} from "./strconv.ts";

test("ParseInt64 range and syntax", () => {
  assert.equal(goParseInt64("0"), 0n);
  assert.equal(goParseInt64("+42"), 42n);
  assert.equal(goParseInt64("-42"), -42n);
  assert.equal(goParseInt64("9223372036854775807"), INT64_MAX);
  assert.equal(goParseInt64("-9223372036854775808"), INT64_MIN);
  assert.throws(
    () => goParseInt64("9223372036854775808"),
    /strconv\.ParseInt: parsing "9223372036854775808": value out of range/,
  );
  for (const bad of ["", " 42", "42 ", "4_2", "0x10", "--1", "+"]) {
    assert.throws(() => goParseInt64(bad), /invalid syntax/, bad);
  }
});

test("ParseInt base 0 prefixes and underscores", () => {
  assert.equal(goParseInt64("0x2a", 0), 42n);
  assert.equal(goParseInt64("0x_2a", 0), 42n);
  assert.equal(goParseInt64("010", 0), 8n);
  assert.equal(goParseInt64("0o17", 0), 15n);
  assert.equal(goParseInt64("0b101", 0), 5n);
  assert.equal(goParseInt64("1_000_000", 0), 1000000n);
  assert.throws(() => goParseInt64("1__000", 0), /invalid syntax/);
  assert.throws(() => goParseInt64("1000_", 0), /invalid syntax/);
  assert.throws(() => goParseInt64("08", 0), /invalid syntax/);
});

test("ParseUint64 and Atoi error naming", () => {
  assert.equal(goParseUint64("18446744073709551615"), UINT64_MAX);
  assert.throws(() => goParseUint64("-1"), /invalid syntax/);
  assert.throws(
    () => goAtoi("x"),
    /strconv\.Atoi: parsing "x": invalid syntax/,
  );
  assert.equal(goAtoi("-7"), -7n);
});

test("FormatInt / Itoa / FormatUint", () => {
  assert.equal(goFormatInt64(0n), "0");
  assert.equal(goFormatInt64(-255n, 16), "-ff");
  assert.equal(goFormatInt64(5n, 2), "101");
  assert.equal(goItoa(INT64_MIN), "-9223372036854775808");
  assert.equal(goFormatUint64(UINT64_MAX, 16), "ffffffffffffffff");
});

test("Quote is strconv.Quote", () => {
  assert.equal(goQuote("plain"), '"plain"');
  assert.equal(goQuote('a"b\\c\nd'), '"a\\"b\\\\c\\nd"');
  assert.equal(goQuote("\x07\b\f\r\t\v"), '"\\a\\b\\f\\r\\t\\v"');
  assert.equal(goQuote("\x01\x7f"), '"\\x01\\x7f"');
  assert.equal(goQuote("héllo 😀"), '"héllo 😀"');
  assert.equal(goQuote("\u00a0"), '"\\u00a0"'); // NBSP is not print
  assert.equal(goQuote("\u200b"), '"\\u200b"');
  assert.equal(goQuote("\u{e0001}"), '"\\U000e0001"'); // tag char, Cf
  assert.throws(() => goQuote("\ud800"), TypeError);
});

test("ParseBool / FormatBool", () => {
  for (const s of ["1", "t", "T", "TRUE", "true", "True"]) {
    assert.equal(goParseBool(s), true, s);
  }
  for (const s of ["0", "f", "F", "FALSE", "false", "False"]) {
    assert.equal(goParseBool(s), false, s);
  }
  assert.throws(() => goParseBool("yes"), /strconv\.ParseBool/);
  assert.equal(goFormatBool(true), "true");
  assert.equal(goFormatBool(false), "false");
});
