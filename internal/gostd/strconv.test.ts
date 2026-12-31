import assert from "node:assert/strict";
import { test } from "node:test";
import {
  atoi,
  formatBool,
  formatInt,
  formatUint,
  itoa,
  formatFloat,
  parseBool,
  strconvParseFloat,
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

test("ParseFloat decimal, hex, special values", () => {
  assert.equal(strconvParseFloat("1.5"), 1.5);
  assert.equal(strconvParseFloat(".5"), 0.5);
  assert.equal(strconvParseFloat("5."), 5);
  assert.equal(strconvParseFloat("+.5e2"), 50);
  assert.equal(strconvParseFloat("1_000.5"), 1000.5);
  assert.equal(strconvParseFloat("1e1_0"), 1e10);
  assert.equal(strconvParseFloat("0x1p-2"), 0.25);
  assert.equal(strconvParseFloat("0x1.8p1"), 3);
  assert.equal(strconvParseFloat("0x_1p0"), 1);
  assert.equal(strconvParseFloat("0x1p1_0"), 1024);
  assert.equal(strconvParseFloat("inf"), Infinity);
  assert.equal(strconvParseFloat("-INF"), -Infinity);
  assert.equal(strconvParseFloat("Infinity"), Infinity);
  assert.ok(Number.isNaN(strconvParseFloat("NaN")));
  assert.ok(Object.is(strconvParseFloat("-0"), -0));
  for (const bad of ["", " 1", "1e", "0x1.8", "0x1p", "1__0", "_1", "1_", "0b1p0", "+NaN"]) {
    assert.throws(
      () => strconvParseFloat(bad),
      /strconv\.ParseFloat: parsing .*: invalid syntax/,
      bad,
    );
  }
});

test("ParseFloat range, underflow, bitSize", () => {
  assert.throws(
    () => strconvParseFloat("1e999"),
    /strconv\.ParseFloat: parsing "1e999": value out of range/,
  );
  assert.throws(() => strconvParseFloat("-1e999"), /value out of range/);
  assert.equal(strconvParseFloat("1e-999"), 0);
  assert.ok(Object.is(strconvParseFloat("-1e-999"), -0));
  assert.equal(strconvParseFloat("2.4e-324"), 0);
  assert.equal(strconvParseFloat("2.5e-324"), 5e-324);
  assert.equal(strconvParseFloat("0.1", 32), 0.10000000149011612);
  assert.equal(strconvParseFloat("0.1", 16), 0.1); // non-32 is float64
  assert.equal(strconvParseFloat("3.4028235e38", 32), 3.4028234663852886e38);
  assert.throws(() => strconvParseFloat("3.5e38", 32), /value out of range/);
  assert.equal(strconvParseFloat("1e-45", 32), 1.401298464324817e-45);
  assert.equal(strconvParseFloat("1e-46", 32), 0);
});

test("FormatFloat shortest forms", () => {
  const cases: Array<[number, string, string]> = [
    [0, "g", "0"], [-0, "g", "-0"], [1.5, "e", "1.5e+00"],
    [0, "e", "0e+00"], [1234567.89, "e", "1.23456789e+06"],
    [1e21, "f", "1000000000000000000000"], [0.00001, "f", "0.00001"],
    [100000, "g", "100000"], [1000000, "g", "1e+06"],
    [123456, "g", "123456"], [1234567, "g", "1.234567e+06"],
    [0.0001, "g", "0.0001"], [0.00001, "g", "1e-05"],
    [999999, "g", "999999"], [1.5, "x", "0x1.8p+00"],
    [0, "x", "0x0p+00"], [0.125, "x", "0x1p-03"],
    [5e-324, "x", "0x1p-1074"],
    [1.7976931348623157e308, "x", "0x1.fffffffffffffp+1023"],
    [1.5, "b", "6755399441055744p-52"], [0, "b", "0p-1074"],
    [5e-324, "b", "1p-1074"], [Infinity, "g", "+Inf"],
    [-Infinity, "x", "-Inf"], [NaN, "f", "NaN"],
    [1234567.89, "G", "1.23456789E+06"], [1.5, "X", "0X1.8P+00"],
  ];
  for (const [value, format, want] of cases) {
    assert.equal(formatFloat(value, format, -1), want, `${value} ${format}`);
  }
  assert.equal(formatFloat(0.1, "g", -1, 32), "0.1");
  assert.equal(formatFloat(1.5, "b", -1, 32), "12582912p-23");
  assert.equal(formatFloat(0, "b", -1, 32), "0p-149");
  assert.equal(formatFloat(5e-324, "g", -1, 32), "0");
  assert.equal(formatFloat(1.7976931348623157e308, "g", -1, 32), "+Inf");
});

test("FormatFloat precision rounds half-even on exact value", () => {
  const cases: Array<[number, string, number, string]> = [
    [2.5, "f", 0, "2"], [3.5, "f", 0, "4"], [0.125, "f", 2, "0.12"],
    [1.5, "e", 0, "2e+00"], [2.5, "e", 0, "2e+00"],
    [0.125, "g", 0, "0.1"], [0.125, "g", 2, "0.12"],
    [100000, "g", 0, "1e+05"], [100000, "g", 6, "100000"],
    [123.456, "g", 6, "123.456"], [123.456, "g", 3, "123"], [1234.56, "g", 3, "1.23e+03"],
    [1.5, "x", 0, "0x1p+01"], [1.5, "x", 2, "0x1.80p+00"],
    [100000, "x", 0, "0x1p+17"], [100000, "x", 2, "0x1.87p+16"],
    [1.7976931348623157e308, "x", 0, "0x1p+1024"],
    [0, "f", 2, "0.00"], [1.5, "f", 6, "1.500000"],
  ];
  for (const [value, format, prec, want] of cases) {
    assert.equal(
      formatFloat(value, format, prec), want, `${value} ${format} ${prec}`,
    );
  }
  assert.equal(formatFloat(1.5, "z", -1), "%z");
  assert.throws(
    () => formatFloat(1.5, "g", -1, 16),
    /strconv: illegal AppendFloat\/FormatFloat bitSize/,
  );
});
