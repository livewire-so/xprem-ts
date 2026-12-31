import assert from "node:assert/strict";
import { test } from "node:test";
import {
  jsonCompactRaw,
  jsonEncodeStringMap,
  jsonField,
  jsonQuote,
  jsonUnmarshal,
} from "./encoding_json.ts";
import { utf8Bytes } from "./strings.ts";

test("JSON quote HTML-escapes like Go's default encoder", () => {
  assert.equal(jsonQuote("<a> & </a>"), '"\\u003ca\\u003e \\u0026 \\u003c/a\\u003e"');
  assert.equal(jsonQuote("\u2028\u2029"), '"\\u2028\\u2029"');
  assert.equal(jsonQuote('"\n\r\t\x01'), '"\\"\\n\\r\\t\\u0001"');
  assert.equal(jsonQuote("\x7f"), '"\x7f"'); // DEL passes through
  assert.equal(jsonQuote("héllo 😀"), '"héllo 😀"');
  // Go substitutes U+FFFD for invalid UTF-8; lone surrogate is the
  // only JS input on that path (PORTING.md section 3 exception).
  assert.equal(jsonQuote("\ud800"), '"\\ufffd"');
});

test("RawMessage compaction preserves literals and duplicate keys", () => {
  const raw = utf8Bytes(
    ' { "a" : "<b>&" , "n" : 1.0 , "e" : 1e2 , "a" : 2 } ',
  );
  assert.equal(
    jsonCompactRaw(raw),
    '{"a":"\\u003cb\\u003e\\u0026","n":1.0,"e":1e2,"a":2}',
  );
  // Existing escapes survive byte-identical.
  assert.equal(jsonCompactRaw(utf8Bytes('"\\u0041\\/"')), '"\\u0041\\/"');
  assert.equal(jsonCompactRaw(utf8Bytes(" [ 1 , 2 ] ")), "[1,2]");
  assert.throws(() => jsonCompactRaw(new Uint8Array([])), /unexpected end/);
  assert.throws(() => jsonCompactRaw(utf8Bytes("{nope")), /MarshalJSON/);
});

test("unmarshal bounds: whole input only", () => {
  assert.deepEqual(jsonUnmarshal(utf8Bytes('{"a":1}')), { a: 1 });
  assert.equal(jsonUnmarshal(utf8Bytes(" null ")), null);
  assert.throws(() => jsonUnmarshal(utf8Bytes("")), /unexpected end/);
  assert.throws(() => jsonUnmarshal(utf8Bytes("{} {}")), /invalid/);
  assert.throws(() => jsonUnmarshal(utf8Bytes("{")), /invalid/);
});

test("field lookup: exact tag wins over case-insensitive", () => {
  const obj = { Name: "folded", name: "exact" };
  assert.equal(jsonField(obj, "name"), "exact");
  assert.equal(jsonField({ NAME: "upper" }, "name"), "upper");
  assert.equal(jsonField({}, "name"), undefined);
});

test("string map encoding sorts keys bytewise", () => {
  assert.equal(
    jsonEncodeStringMap([
      ["2", "2"],
      ["10", "10"],
      ["a", '"<x>"'],
    ]),
    '{"10":10,"2":2,"a":"<x>"}',
  );
});


test("unmarshal rejects float64 overflow and non-JSON whitespace", () => {
  assert.throws(
    () => jsonUnmarshal(utf8Bytes("1e999")),
    /cannot unmarshal number 1e999 into Go value of type float64/,
  );
  assert.throws(
    () => jsonUnmarshal(utf8Bytes('{"a":1e999}')),
    /cannot unmarshal number/,
  );
  // 1e999 inside a string is data, not a number literal.
  assert.equal(jsonUnmarshal(utf8Bytes('"1e999"')), "1e999");
  assert.throws(
    () => jsonUnmarshal(utf8Bytes("\u00a01")),
    /invalid character '\\u00a0' looking for beginning of value/,
  );
  assert.throws(() => jsonUnmarshal(utf8Bytes("\u00a0")), /invalid character/);
});

test("field fallback is EqualFold, not lowercasing", () => {
  assert.equal(jsonField({ "\u212aey": "kelvin" }, "key"), "kelvin");
  assert.equal(jsonField({ "\u017fecret": "long-s" }, "secret"), "long-s");
});
