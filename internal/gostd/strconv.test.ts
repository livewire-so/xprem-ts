import assert from "node:assert/strict";
import { test } from "node:test";
import {
  atoi,
  formatBool,
  formatInt,
  formatUint,
  itoa,
  parseBool,
  strconvParseInt,
  parseUint,
  quote,
  INT64_MAX,
  INT64_MIN,
  UINT64_MAX,
} from "./strconv.ts";

test("ParseInt64 range and syntax", () => {
  assert.equal(strconvParseInt("0"), 0n);
  assert.equal(strconvParseInt("+42"), 42n);
  assert.equal(strconvParseInt("-42"), -42n);
  assert.equal(strconvParseInt("9223372036854775807"), INT64_MAX);
  assert.equal(strconvParseInt("-9223372036854775808"), INT64_MIN);
  assert.throws(
    () => strconvParseInt("9223372036854775808"),
    /strconv\.ParseInt: parsing "9223372036854775808": value out of range/,
  );
  for (const bad of ["", " 42", "42 ", "4_2", "0x10", "--1", "+"]) {
    assert.throws(() => strconvParseInt(bad), /invalid syntax/, bad);
  }
});

test("ParseInt base 0 prefixes and underscores", () => {
  assert.equal(strconvParseInt("0x2a", 0), 42n);
  assert.equal(strconvParseInt("0x_2a", 0), 42n);
  assert.equal(strconvParseInt("010", 0), 8n);
  assert.equal(strconvParseInt("0o17", 0), 15n);
  assert.equal(strconvParseInt("0b101", 0), 5n);
  assert.equal(strconvParseInt("1_000_000", 0), 1000000n);
  assert.throws(() => strconvParseInt("1__000", 0), /invalid syntax/);
  assert.throws(() => strconvParseInt("1000_", 0), /invalid syntax/);
  assert.throws(() => strconvParseInt("08", 0), /invalid syntax/);
});

test("ParseUint64 and Atoi error naming", () => {
  assert.equal(parseUint("18446744073709551615"), UINT64_MAX);
  assert.throws(() => parseUint("-1"), /invalid syntax/);
  assert.throws(
    () => atoi("x"),
    /strconv\.Atoi: parsing "x": invalid syntax/,
  );
  assert.equal(atoi("-7"), -7n);
});

test("FormatInt / Itoa / FormatUint", () => {
  assert.equal(formatInt(0n), "0");
  assert.equal(formatInt(-255n, 16), "-ff");
  assert.equal(formatInt(5n, 2), "101");
  assert.equal(itoa(INT64_MIN), "-9223372036854775808");
  assert.equal(formatUint(UINT64_MAX, 16), "ffffffffffffffff");
});

test("Quote is strconv.Quote", () => {
  assert.equal(quote("plain"), '"plain"');
  assert.equal(quote('a"b\\c\nd'), '"a\\"b\\\\c\\nd"');
  assert.equal(quote("\x07\b\f\r\t\v"), '"\\a\\b\\f\\r\\t\\v"');
  assert.equal(quote("\x01\x7f"), '"\\x01\\x7f"');
  assert.equal(quote("héllo 😀"), '"héllo 😀"');
  assert.equal(quote("\u00a0"), '"\\u00a0"'); // NBSP is not print
  assert.equal(quote("\u200b"), '"\\u200b"');
  assert.equal(quote("\u{e0001}"), '"\\U000e0001"'); // tag char, Cf
  assert.throws(() => quote("\ud800"), TypeError);
});

test("ParseBool / FormatBool", () => {
  for (const s of ["1", "t", "T", "TRUE", "true", "True"]) {
    assert.equal(parseBool(s), true, s);
  }
  for (const s of ["0", "f", "F", "FALSE", "false", "False"]) {
    assert.equal(parseBool(s), false, s);
  }
  assert.throws(() => parseBool("yes"), /strconv\.ParseBool/);
  assert.equal(formatBool(true), "true");
  assert.equal(formatBool(false), "false");
});


test("ParseInt/ParseUint bitSize range and illegal base/bitSize", () => {
  assert.equal(strconvParseInt("127", 10, 8), 127n);
  assert.equal(strconvParseInt("-128", 10, 8), -128n);
  assert.throws(() => strconvParseInt("128", 10, 8), /value out of range/);
  assert.throws(() => strconvParseInt("-129", 10, 8), /value out of range/);
  assert.equal(parseUint("255", 10, 8), 255n);
  assert.throws(() => parseUint("256", 10, 8), /value out of range/);
  assert.equal(strconvParseInt("42", 10, 0), 42n); // bitSize 0 = int
  assert.throws(
    () => strconvParseInt("1", 1, 64),
    /strconv: illegal ParseInt base 1/,
  );
  assert.throws(
    () => parseUint("1", 37, 64),
    /strconv: illegal ParseUint base 37/,
  );
  assert.throws(
    () => strconvParseInt("1", 10, 65),
    /strconv: illegal ParseInt bitSize 65/,
  );
});
