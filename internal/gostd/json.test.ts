import assert from "node:assert/strict";
import { test } from "node:test";
import {
  goJsonCompactRaw,
  goJsonEncodeStringMap,
  goJsonField,
  goJsonQuote,
  goJsonUnmarshal,
} from "./json.ts";
import { goUtf8Bytes } from "./strings.ts";

test("JSON quote HTML-escapes like Go's default encoder", () => {
  assert.equal(goJsonQuote("<a> & </a>"), '"\\u003ca\\u003e \\u0026 \\u003c/a\\u003e"');
  assert.equal(goJsonQuote("\u2028\u2029"), '"\\u2028\\u2029"');
  assert.equal(goJsonQuote('"\n\r\t\x01'), '"\\"\\n\\r\\t\\u0001"');
  assert.equal(goJsonQuote("\x7f"), '"\x7f"'); // DEL passes through
  assert.equal(goJsonQuote("héllo 😀"), '"héllo 😀"');
  // Go substitutes U+FFFD for invalid UTF-8; lone surrogate is the
  // only JS input on that path (PORTING.md section 3 exception).
  assert.equal(goJsonQuote("\ud800"), '"\\ufffd"');
});

test("RawMessage compaction preserves literals and duplicate keys", () => {
  const raw = goUtf8Bytes(
    ' { "a" : "<b>&" , "n" : 1.0 , "e" : 1e2 , "a" : 2 } ',
  );
  assert.equal(
    goJsonCompactRaw(raw),
    '{"a":"\\u003cb\\u003e\\u0026","n":1.0,"e":1e2,"a":2}',
  );
  // Existing escapes survive byte-identical.
  assert.equal(goJsonCompactRaw(goUtf8Bytes('"\\u0041\\/"')), '"\\u0041\\/"');
  assert.equal(goJsonCompactRaw(goUtf8Bytes(" [ 1 , 2 ] ")), "[1,2]");
  assert.throws(() => goJsonCompactRaw(new Uint8Array([])), /unexpected end/);
  assert.throws(() => goJsonCompactRaw(goUtf8Bytes("{nope")), /MarshalJSON/);
});

test("unmarshal bounds: whole input only", () => {
  assert.deepEqual(goJsonUnmarshal(goUtf8Bytes('{"a":1}')), { a: 1 });
  assert.equal(goJsonUnmarshal(goUtf8Bytes(" null ")), null);
  assert.throws(() => goJsonUnmarshal(goUtf8Bytes("")), /unexpected end/);
  assert.throws(() => goJsonUnmarshal(goUtf8Bytes("{} {}")), /invalid/);
  assert.throws(() => goJsonUnmarshal(goUtf8Bytes("{")), /invalid/);
});

test("field lookup: exact tag wins over case-insensitive", () => {
  const obj = { Name: "folded", name: "exact" };
  assert.equal(goJsonField(obj, "name"), "exact");
  assert.equal(goJsonField({ NAME: "upper" }, "name"), "upper");
  assert.equal(goJsonField({}, "name"), undefined);
});

test("string map encoding sorts keys bytewise", () => {
  assert.equal(
    goJsonEncodeStringMap([
      ["2", "2"],
      ["10", "10"],
      ["a", '"<x>"'],
    ]),
    '{"10":10,"2":2,"a":"<x>"}',
  );
});
