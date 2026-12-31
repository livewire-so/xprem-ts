import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Base64CorruptInputError,
  JsonDecoder,
  JsonStreamDecoder,
  JsonSyntaxError,
  JsonUnmarshalTypeError,
  errJsonEOF,
  errJsonUnexpectedEOF,
  jsonCheckFixedArray,
  jsonCompactRaw,
  jsonDecode,
  jsonEncodeAny,
  jsonEncodeBool,
  jsonEncodeBytes,
  jsonEncodeFloat,
  jsonEncodeInt,
  jsonEncodeInt64,
  jsonEncodeUint64,
  jsonEncodeIntKeyMap,
  jsonEncodeQuoted,
  jsonEncodeRaw,
  jsonEncodeTime,
  jsonEncodeStringMap,
  jsonField,
  jsonQuote,
  jsonUnmarshal,
  type JsonDecodeOptions,
  type JsonField,
} from "./encoding_json.ts";
import { utf8Bytes } from "./strings.ts";
import { PortError } from "../types/errors.ts";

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
  assert.throws(() => jsonUnmarshal(utf8Bytes("{")), /unexpected end/);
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
    // Go's scanner is byte-based: NBSP is bytes C2 A0 and reports
    // the first byte as the Latin-1 character 'Â'.
    /invalid character 'Â' looking for beginning of value/,
  );
  assert.throws(() => jsonUnmarshal(utf8Bytes("\u00a0")), /invalid character/);
});

test("field fallback is EqualFold, not lowercasing", () => {
  assert.equal(jsonField({ "\u212aey": "kelvin" }, "key"), "kelvin");
  assert.equal(jsonField({ "\u017fecret": "long-s" }, "secret"), "long-s");
});

// --- D-21 decode runtime golden tests ---
// Expected messages, offsets, and merge outcomes below were produced
// by running Go's encoding/json on the same inputs (not guessed).

class Inner {
  a = 0;
  b = "";
}

const innerFields: JsonField<Inner>[] = [
  { name: "a", decode: (d, t) => { t.a = d.readInt(t.a, "int32", 32); } },
  { name: "b", decode: (d, t) => { t.b = d.readString(t.b); } },
];

class S {
  name = "";
  n = 0n;
  u = 0n;
  f = 0;
  ok = false;
  inner = new Inner();
  items: Inner[] | null = null;
  nums: number[] | null = null;
  m: Map<string, number> | null = null;
  mi: Map<string, Inner> | null = null;
  p: number | null = null;
  pi: Inner | null = null;
  raw: Uint8Array | null = null;
  bytes: Uint8Array | null = null;
  any: unknown = null;
  q = 0;
}

const sFields: JsonField<S>[] = [
  { name: "name", decode: (d, t) => { t.name = d.readString(t.name); } },
  { name: "n", decode: (d, t) => { t.n = d.readInt64(t.n); } },
  { name: "u", decode: (d, t) => { t.u = d.readUint64(t.u); } },
  { name: "f", decode: (d, t) => { t.f = d.readFloat(t.f, "float64", 64); } },
  { name: "ok", decode: (d, t) => { t.ok = d.readBool(t.ok); } },
  {
    name: "inner",
    decode: (d, t) => {
      t.inner = d.readStruct(t.inner, "Inner", "main.Inner", innerFields);
    },
  },
  {
    name: "items",
    decode: (d, t) => {
      t.items = d.readSlice(t.items, "[]main.Inner", () => new Inner(),
        (d, cur) => d.readStruct(cur, "Inner", "main.Inner", innerFields));
    },
  },
  {
    name: "nums",
    decode: (d, t) => {
      t.nums = d.readSlice(t.nums, "[]int32", () => 0,
        (d, cur) => d.readInt(cur, "int32", 32));
    },
  },
  {
    name: "m",
    decode: (d, t) => {
      t.m = d.readMap(t.m, "map[string]int32", () => 0,
        (d, cur) => d.readInt(cur, "int32", 32));
    },
  },
  {
    name: "mi",
    decode: (d, t) => {
      t.mi = d.readMap(t.mi, "map[string]main.Inner", () => new Inner(),
        (d, cur) => d.readStruct(cur, "Inner", "main.Inner", innerFields));
    },
  },
  {
    name: "p",
    decode: (d, t) => {
      t.p = d.readPointer(t.p, () => 0, (d, cur) => d.readInt(cur, "int32", 32));
    },
  },
  {
    name: "pi",
    decode: (d, t) => {
      t.pi = d.readPointer(t.pi, () => new Inner(),
        (d, cur) => d.readStruct(cur, "Inner", "main.Inner", innerFields));
    },
  },
  { name: "raw", decode: (d, t) => { t.raw = d.readRaw(t.raw); } },
  { name: "bytes", decode: (d, t) => { t.bytes = d.readBytes(t.bytes); } },
  { name: "any", decode: (d, t) => { t.any = d.readAny(t.any); } },
  { name: "q", decode: (d, t) => { t.q = d.readQuotedInt(t.q, "int32", 32); } },
];

function decodeS(
  input: string,
  existing?: S,
  options?: JsonDecodeOptions,
): S {
  return jsonDecode(
    utf8Bytes(input),
    (d) => d.readStruct(existing ?? new S(), "S", "main.S", sFields),
    options,
  );
}

function catchErr(fn: () => unknown): Error {
  try {
    fn();
  } catch (err) {
    if (err instanceof Error) return err;
    throw err;
  }
  throw new Error("expected throw");
}

function catchAs<T extends Error>(
  cls: new (...args: never[]) => T,
  fn: () => unknown,
): T {
  const err = catchErr(fn);
  assert.ok(err instanceof cls);
  return err as T;
}

test("syntax errors carry Go message and byte offset", () => {
  const cases: Array<[string, string, number]> = [
    ["", "unexpected end of JSON input", 0],
    [" ", "unexpected end of JSON input", 1],
    ["{", "unexpected end of JSON input", 1],
    ['{"a":}', "invalid character '}' looking for beginning of value", 6],
    ['{"a" 1}', "invalid character '1' after object key", 6],
    ['{"a":1,}', "invalid character '}' looking for beginning of object key string", 8],
    ["[1,]", "invalid character ']' looking for beginning of value", 4],
    ['{"a":1} x', "invalid character 'x' after top-level value", 9],
    ["{} {}", "invalid character '{' after top-level value", 4],
    ["tru", "invalid character ' ' in literal true (expecting 'e')", 3],
    ["fals", "invalid character ' ' in literal false (expecting 'e')", 4],
    ["nul", "invalid character ' ' in literal null (expecting 'l')", 3],
    ['{"a":nul}', "invalid character '}' in literal null (expecting 'l')", 9],
    ["01", "invalid character '1' after top-level value", 2],
    ['{"a":01}', "invalid character '1' after object key:value pair", 7],
    ["-", "invalid character ' ' in numeric literal", 1],
    ['{"a":-x}', "invalid character 'x' in numeric literal", 7],
    ["1.", "invalid character ' ' after decimal point in numeric literal", 2],
    ["1e", "invalid character ' ' in exponent of numeric literal", 2],
    ["1e+", "invalid character ' ' in exponent of numeric literal", 3],
    ["+1", "invalid character '+' looking for beginning of value", 1],
    [".5", "invalid character '.' looking for beginning of value", 1],
    ["'a'", "invalid character '\\'' looking for beginning of value", 1],
    ["\\", "invalid character '\\\\' looking for beginning of value", 1],
    ['"abc', "unexpected end of JSON input", 4],
    ['"a\\x"', "invalid character 'x' in string escape code", 4],
    ['"a\\', "invalid character ' ' in string escape code", 3],
    ['"a\\u12"', "invalid character '\"' in \\u hexadecimal character escape", 7],
    ['"a\\u12zz"', "invalid character 'z' in \\u hexadecimal character escape", 7],
    ['"a\x01b"', "invalid character '\\x01' in string literal", 3],
    ['{"a":1 "b":2}', "invalid character '\"' after object key:value pair", 8],
    ["[1 2]", "invalid character '2' after array element", 4],
    ["[truee]", "invalid character 'e' after array element", 6],
    ["{,}", "invalid character ',' looking for beginning of object key string", 2],
    ["{1:2}", "invalid character '1' looking for beginning of object key string", 2],
    ["[,]", "invalid character ',' looking for beginning of value", 2],
    ["[1,,2]", "invalid character ',' looking for beginning of value", 4],
    ["\x00", "invalid character '\\x00' looking for beginning of value", 1],
    ["\x7f", "invalid character '\\x7f' looking for beginning of value", 1],
    ["NaN", "invalid character 'N' looking for beginning of value", 1],
    ['{"a":1', "unexpected end of JSON input", 6],
    ["[1", "unexpected end of JSON input", 2],
  ];
  for (const [input, message, offset] of cases) {
    const err = catchAs(JsonSyntaxError, () => jsonUnmarshal(utf8Bytes(input)));
    assert.equal(err.message, message, input);
    assert.equal(err.offset, offset, input);
  }
  // Non-ASCII bytes report as Latin-1 characters of the raw byte.
  const nbsp = catchErr(() => jsonUnmarshal(utf8Bytes("\u00a01")));
  assert.equal(
    nbsp.message,
    "invalid character 'Â' looking for beginning of value",
  );
  const ff = catchErr(() => jsonUnmarshal(new Uint8Array([0xff])));
  assert.equal(ff.message, "invalid character 'ÿ' looking for beginning of value");
  // Max nesting depth 10000.
  const deep = "[".repeat(10001) + "]".repeat(10001);
  const deepErr = catchAs(JsonSyntaxError, () => jsonUnmarshal(utf8Bytes(deep)));
  assert.equal(deepErr.message, "invalid character '[' exceeded max depth");
  assert.equal(deepErr.offset, 10001);
  assert.ok(Array.isArray(jsonUnmarshal(
    utf8Bytes("[".repeat(10000) + "]".repeat(10000)),
  )));
});

test("syntax error beats type error and prevents mutation", () => {
  const s = new S();
  s.name = "pre";
  const err = catchAs(JsonSyntaxError, () => decodeS('{"name":1,"p":}', s));
  assert.equal(s.name, "pre");
  assert.equal(s.p, null);
});

test("type errors: Go message, fields, offset; decoding continues", () => {
  const s = new S();
  const err = catchAs(JsonUnmarshalTypeError, () => decodeS('{"n":"x","name":"after"}', s));
  assert.equal(
    err.message,
    "json: cannot unmarshal string into Go struct field S.n of type int64",
  );
  assert.equal(err.value, "string");
  assert.equal(err.goType, "int64");
  assert.equal(err.structName, "S");
  assert.equal(err.field, "n");
  assert.equal(err.offset, 8);
  assert.equal(s.name, "after"); // later fields still decode
  assert.equal(s.n, 0n);

  // First error wins.
  const err2 = catchErr(() => decodeS('{"n":"x","name":1}'));
  assert.equal(
    err2.message,
    "json: cannot unmarshal string into Go struct field S.n of type int64",
  );

  const table: Array<[string, string, string, string, number]> = [
    // input, message, structName, field, offset
    ['{"n":1.5}', "json: cannot unmarshal number 1.5 into Go struct field S.n of type int64", "S", "n", 8],
    ['{"n":9223372036854775808}', "json: cannot unmarshal number 9223372036854775808 into Go struct field S.n of type int64", "S", "n", 24],
    ['{"u":-1}', "json: cannot unmarshal number -1 into Go struct field S.u of type uint64", "S", "u", 7],
    ['{"f":1e999}', "json: cannot unmarshal number 1e999 into Go struct field S.f of type float64", "S", "f", 10],
    ['{"name":1}', "json: cannot unmarshal number into Go struct field S.name of type string", "S", "name", 9],
    ['{"ok":1}', "json: cannot unmarshal number into Go struct field S.ok of type bool", "S", "ok", 7],
    ['{"inner":1}', "json: cannot unmarshal number into Go struct field S.inner of type main.Inner", "S", "inner", 10],
    ['{"items":{}}', "json: cannot unmarshal object into Go struct field S.items of type []main.Inner", "S", "items", 10],
    ['{"m":[]}', "json: cannot unmarshal array into Go struct field S.m of type map[string]int32", "S", "m", 6],
    ['{"inner":{"a":"x"}}', "json: cannot unmarshal string into Go struct field Inner.inner.a of type int32", "Inner", "inner.a", 17],
    ['{"items":[{"a":"x"}]}', "json: cannot unmarshal string into Go struct field Inner.items.a of type int32", "Inner", "items.a", 18],
    ['{"nums":["x",2]}', "json: cannot unmarshal string into Go struct field S.nums of type int32", "S", "nums", 12],
    ['{"m":{"k":"x"}}', "json: cannot unmarshal string into Go struct field S.m of type int32", "S", "m", 13],
    ['{"p":"x"}', "json: cannot unmarshal string into Go struct field S.p of type int32", "S", "p", 8],
    ['{"bytes":1}', "json: cannot unmarshal number into Go struct field S.bytes of type []uint8", "S", "bytes", 10],
    ['{"any":1e999}', "json: cannot unmarshal number 1e999 into Go struct field S.any of type float64", "S", "any", 13],
  ];
  for (const [input, message, structName, field, offset] of table) {
    const e = catchAs(JsonUnmarshalTypeError, () => decodeS(input));
    assert.equal(e.message, message, input);
    assert.equal(e.structName, structName, input);
    assert.equal(e.field, field, input);
    assert.equal(e.offset, offset, input);
  }

  // Top-level mismatch has no struct/field.
  const top = catchAs(JsonUnmarshalTypeError, () => decodeS("123"));
  assert.equal(
    top.message,
    "json: cannot unmarshal number into Go value of type main.S",
  );
  assert.equal(top.structName, "");
  assert.equal(top.field, "");
  assert.equal(top.offset, 3);
  const topArr = catchAs(JsonUnmarshalTypeError, () => decodeS("[1]"));
  assert.equal(topArr.message,
    "json: cannot unmarshal array into Go value of type main.S");
  assert.equal(topArr.offset, 1);
});

test("duplicate keys merge; null no-op vs null clears", () => {
  const s = decodeS(
    '{"name":"a","name":"b","inner":{"a":1},"inner":{"b":"z"},' +
      '"m":{"a":1},"m":{"b":2},' +
      '"items":[{"a":1,"b":"x"}],"items":[{"a":9}]}',
  );
  assert.equal(s.name, "b");
  assert.deepEqual({ ...s.inner }, { a: 1, b: "z" });
  assert.deepEqual([...(s.m as Map<string, number>)], [["a", 1], ["b", 2]]);
  assert.equal(s.items?.length, 1);
  assert.deepEqual({ ...(s.items as Inner[])[0] }, { a: 9, b: "x" });

  const pre = new S();
  pre.name = "pre";
  pre.n = 5n;
  pre.inner = Object.assign(new Inner(), { a: 1, b: "keep" });
  pre.items = [Object.assign(new Inner(), { a: 1, b: "x" })];
  pre.m = new Map([["a", 1]]);
  pre.p = 7;
  pre.any = "keep";
  decodeS(
    '{"name":null,"n":null,"inner":null,"items":null,"m":null,' +
      '"p":null,"bytes":null,"any":null}',
    pre,
  );
  assert.equal(pre.name, "pre"); // scalar null no-op
  assert.equal(pre.n, 5n);
  assert.deepEqual({ ...pre.inner }, { a: 1, b: "keep" }); // struct no-op
  assert.equal(pre.items, null); // slice null clears
  assert.equal(pre.m, null); // map null clears
  assert.equal(pre.p, null); // pointer null clears
  assert.equal(pre.bytes, null);
  assert.equal(pre.any, null); // interface null clears

  // {"a":1,"a":null} scalar keeps 1; top-level null is a no-op.
  assert.equal(decodeS('{"n":1,"n":null}').n, 1n);
  const pre2 = new S();
  pre2.name = "pre";
  decodeS("null", pre2);
  assert.equal(pre2.name, "pre");
  // Absent fields keep pre-populated values.
  decodeS('{"name":"x"}', pre2);
  assert.equal(pre2.name, "x");
});

test("case-insensitive fallback is sequential; exact beats folded", () => {
  assert.equal(decodeS('{"NAME":"x"}').name, "x");
  assert.equal(decodeS('{"name":"a","NAME":"b"}').name, "b");
  assert.equal(decodeS('{"NAME":"b","name":"a"}').name, "a");
  // Two fields where a key exact-matches one and folds to the other.
  class Two { lower = ""; upper = ""; }
  const fields: JsonField<Two>[] = [
    { name: "name", decode: (d, t) => { t.lower = d.readString(t.lower); } },
    { name: "Name", decode: (d, t) => { t.upper = d.readString(t.upper); } },
  ];
  const two = jsonDecode(utf8Bytes('{"Name":"exact","NAME":"folded"}'),
    (d) => d.readStruct(new Two(), "Two", "main.Two", fields));
  assert.equal(two.upper, "exact");
  assert.equal(two.lower, "folded"); // first folded field in spec order
});

test("slice backing reuse, map fresh values, pointer reuse", () => {
  const s = new S();
  const backing = [
    Object.assign(new Inner(), { a: 1, b: "x" }),
    Object.assign(new Inner(), { a: 2, b: "y" }),
    Object.assign(new Inner(), { a: 3, b: "z" }),
  ];
  s.items = backing;
  decodeS('{"items":[{"a":9}]}', s);
  assert.equal(s.items, backing); // same array object
  assert.equal(backing.length, 1);
  assert.deepEqual({ ...backing[0] }, { a: 9, b: "x" }); // element merge

  const strs = jsonDecode(utf8Bytes("[null]"), (d) =>
    d.readSlice(["keep", "drop"], "[]string", () => "",
      (d, cur) => d.readString(cur)));
  assert.deepEqual(strs, ["keep"]); // null scalar element keeps old

  // Map values are fresh per occurrence (b is lost), entries survive.
  const s2 = decodeS(
    '{"mi":{"k":{"a":1,"b":"x"}},"mi":{"k":{"a":9},"j":{"a":2}}}',
  );
  assert.deepEqual({ ...(s2.mi as Map<string, Inner>).get("k") },
    { a: 9, b: "" });
  assert.deepEqual({ ...(s2.mi as Map<string, Inner>).get("j") },
    { a: 2, b: "" });

  // Pointer pointee reused for merge; allocated despite type error.
  const s3 = new S();
  const pointee = Object.assign(new Inner(), { a: 1, b: "keep" });
  s3.pi = pointee;
  decodeS('{"pi":{"a":9}}', s3);
  assert.equal(s3.pi, pointee);
  assert.deepEqual({ ...pointee }, { a: 9, b: "keep" });
  const s4 = new S();
  catchErr(() => decodeS('{"p":"x"}', s4));
  assert.equal(s4.p, 0); // non-nil zero, as Go

  // Empty vs nil.
  const s5 = decodeS('{"items":[],"m":{},"bytes":""}');
  assert.deepEqual(s5.items, []);
  assert.equal(s5.m?.size, 0);
  assert.equal(s5.bytes?.length, 0);
});

test("int64/uint64 precision, float edges", () => {
  const s = decodeS(
    '{"n":9007199254740993,"u":18446744073709551615,"any":9007199254740993}',
  );
  assert.equal(s.n, 9007199254740993n);
  assert.equal(s.u, 18446744073709551615n);
  assert.equal(s.any, 9007199254740992); // float64 in interface{}
  assert.equal(decodeS('{"n":-9223372036854775808}').n, -9223372036854775808n);
  assert.ok(Object.is(decodeS('{"f":-0}').f, -0));
  assert.equal(decodeS('{"f":1e-999}').f, 0);
  const i8 = (input: string) => jsonDecode(utf8Bytes(input),
    (d) => d.readStruct({ v: 0 }, "T", "main.T", [
      { name: "v", decode: (d, t) => { t.v = d.readInt(t.v, "int8", 8); } },
    ]));
  assert.equal(i8('{"v":127}').v, 127);
  assert.match(catchErr(() => i8('{"v":128}')).message,
    /cannot unmarshal number 128 into Go struct field T\.v of type int8/);
  assert.match(catchErr(() => i8('{"v":1e2}')).message, /number 1e2/);
  const f32 = jsonDecode(utf8Bytes('{"v":0.1}'),
    (d) => d.readStruct({ v: 0 }, "T", "main.T", [
      { name: "v", decode: (d, t) => { t.v = d.readFloat(t.v, "float32", 32); } },
    ]));
  assert.equal(f32.v, Math.fround(0.1));
  assert.match(
    catchErr(() => jsonDecode(utf8Bytes('{"v":3.5e38}'),
      (d) => d.readStruct({ v: 0 }, "T", "main.T", [
        { name: "v", decode: (d, t) => { t.v = d.readFloat(t.v, "float32", 32); } },
      ]))).message,
    /cannot unmarshal number 3\.5e38 into Go struct field T\.v of type float32/,
  );
});

test("string escapes, surrogates, invalid UTF-8", () => {
  assert.equal(jsonUnmarshal(utf8Bytes('"\\ud800\\udc00"')), "\u{10000}");
  assert.equal(jsonUnmarshal(utf8Bytes('"\\ud800"')), "�");
  assert.equal(jsonUnmarshal(utf8Bytes('"\\udc00"')), "�");
  assert.equal(jsonUnmarshal(utf8Bytes('"\\ud800a"')), "�a");
  assert.equal(jsonUnmarshal(utf8Bytes('"\\ud800\\ud800"')), "��");
  assert.equal(jsonUnmarshal(utf8Bytes('"\\/\\b\\f\\u0041"')), "/\b\fA");
  const invalid = new Uint8Array([0x22, 0xff, 0xfe, 0x22]);
  assert.equal(jsonUnmarshal(invalid), "��");
  const s = decodeS('{"name":"héllo 😀"}');
  assert.equal(s.name, "héllo 😀");
});

test("bytes, raw, any", () => {
  const s = decodeS('{"bytes":"aGk=","raw":{"x": 1.0}}');
  assert.deepEqual([...(s.bytes as Uint8Array)], [104, 105]);
  assert.equal(new TextDecoder().decode(s.raw as Uint8Array), '{"x": 1.0}');
  assert.equal(
    new TextDecoder().decode(decodeS('{"raw":null}').raw as Uint8Array),
    "null",
  );
  // Raw is a copy.
  const input = utf8Bytes('{"raw":[1,2]}');
  const s2 = jsonDecode(input,
    (d) => d.readStruct(new S(), "S", "main.S", sFields));
  input[8] = 0x39;
  assert.equal(new TextDecoder().decode(s2.raw as Uint8Array), "[1,2]");
  // Base64 errors record and continue.
  const s3 = new S();
  const err = catchErr(() => decodeS('{"bytes":"!!!","name":"after"}', s3));
  assert.equal(err.message, "illegal base64 data at input byte 0");
  assert.equal(s3.name, "after");
  assert.equal(
    catchErr(() => decodeS('{"bytes":"aGk"}')).message,
    "illegal base64 data at input byte 0",
  );
  assert.equal(
    catchErr(() => decodeS('{"bytes":"aG$= "}')).message,
    "illegal base64 data at input byte 2",
  );
  // Any: duplicate null clears, __proto__ is an own property.
  assert.deepEqual(jsonUnmarshal(utf8Bytes('{"a":1,"a":null}')), { a: null });
  const proto = jsonUnmarshal(utf8Bytes('{"__proto__":{"x":1}}')) as
    Record<string, unknown>;
  assert.deepEqual(proto["__proto__"], { x: 1 });
  assert.equal(Object.getPrototypeOf(proto), Object.prototype);
  const anyPre = new S();
  anyPre.any = "keep";
  catchErr(() => decodeS('{"any":1e999}', anyPre));
  assert.equal(anyPre.any, "keep"); // top-level any overflow keeps existing
  assert.deepEqual(
    jsonUnmarshal(utf8Bytes('[1,"a",true,null,{"k":[]}]')),
    [1, "a", true, null, { k: [] }],
  );
});

test("quoted (,string) readers", () => {
  assert.equal(decodeS('{"q":"12"}').q, 12);
  assert.equal(decodeS('{"q":null}').q, 0);
  assert.equal(
    catchErr(() => decodeS('{"q":"x"}')).message,
    'json: invalid use of ,string struct tag, trying to unmarshal "x" into int32',
  );
  assert.equal(
    catchErr(() => decodeS('{"q":1}')).message,
    "json: invalid use of ,string struct tag, trying to unmarshal unquoted value into int32",
  );
  assert.equal(
    catchErr(() => decodeS('{"q":""}')).message,
    'json: invalid use of ,string struct tag, trying to unmarshal "" into int32',
  );
  assert.equal(
    catchErr(() => decodeS('{"q":" 12 "}')).message,
    'json: invalid use of ,string struct tag, trying to unmarshal " 12 " into int32',
  );
  assert.equal(
    catchErr(() => decodeS('{"q":"1.5"}')).message,
    "json: cannot unmarshal number 1.5 into Go struct field S.q of type int32",
  );
  assert.equal(
    catchErr(() => decodeS('{"q":"12x"}')).message,
    "json: cannot unmarshal number 12x into Go struct field S.q of type int32",
  );
  assert.equal(
    catchErr(() => decodeS('{"q":"\\"x\\""}')).message,
    "json: cannot unmarshal string into Go struct field S.q of type int32",
  );
  class Q { b = ""; c = false; d = 0; e = 0n; }
  const qFields: JsonField<Q>[] = [
    { name: "b", decode: (d, t) => { t.b = d.readQuotedString(t.b); } },
    { name: "c", decode: (d, t) => { t.c = d.readQuotedBool(t.c); } },
    { name: "d", decode: (d, t) => { t.d = d.readQuotedFloat(t.d, "float64", 64); } },
    { name: "e", decode: (d, t) => { t.e = d.readQuotedUint64(t.e); } },
  ];
  const decodeQ = (input: string) => jsonDecode(utf8Bytes(input),
    (d) => d.readStruct(new Q(), "Q", "main.Q", qFields));
  const q = decodeQ('{"b":"\\"hi\\"","c":"true","d":"1.5","e":"7"}');
  assert.deepEqual({ ...q }, { b: "hi", c: true, d: 1.5, e: 7n });
  assert.equal(
    catchErr(() => decodeQ('{"b":"hi"}')).message,
    'json: invalid use of ,string struct tag, trying to unmarshal "hi" into string',
  );
  assert.equal(
    catchErr(() => decodeQ('{"c":"yes"}')).message,
    'json: invalid use of ,string struct tag, trying to unmarshal "yes" into bool',
  );
  assert.equal(
    catchErr(() => decodeQ('{"c":"\\"true\\""}')).message,
    "json: cannot unmarshal string into Go struct field Q.c of type bool",
  );
  assert.equal(
    catchErr(() => decodeQ('{"e":"-1"}')).message,
    "json: cannot unmarshal number -1 into Go struct field Q.e of type uint64",
  );
});

test("unknown fields: skipped, or recorded under disallowUnknownFields", () => {
  const s = decodeS('{"zzz":{"deep":[1,{"x":"y"}]},"name":"x"}');
  assert.equal(s.name, "x");
  const s2 = new S();
  const err = catchErr(() =>
    decodeS('{"zzz":1,"name":"x"}', s2, { disallowUnknownFields: true }));
  assert.equal(err.message, 'json: unknown field "zzz"');
  assert.equal(s2.name, "x"); // decoding continues
});

test("int-key maps", () => {
  class T { m: Map<bigint, string> | null = null; }
  const fields: JsonField<T>[] = [
    {
      name: "m",
      decode: (d, t) => {
        t.m = d.readBigIntKeyMap(t.m, "map[int]string", "int", true, () => "",
          (d, cur) => d.readString(cur));
      },
    },
  ];
  const decodeT = (input: string) => jsonDecode(utf8Bytes(input),
    (d) => d.readStruct(new T(), "T", "main.T", fields));
  assert.deepEqual([...(decodeT('{"m":{"1":"a","-2":"b"}}').m as Map<bigint, string>)],
    [[1n, "a"], [-2n, "b"]]);
  const err = catchAs(JsonUnmarshalTypeError, () => decodeT('{"m":{"x":"b"}}'));
  assert.equal(
    err.message,
    "json: cannot unmarshal number x into Go struct field T.m of type int",
  );
  assert.equal(err.offset, 7);
});

test("compact raw carries Go scanner message", () => {
  assert.equal(
    catchErr(() => jsonCompactRaw(utf8Bytes("{nope"))).message,
    "json: error calling MarshalJSON for type json.RawMessage: " +
      "invalid character 'n' looking for beginning of object key string",
  );
});

// --- S3a adversarial-review fix goldens ---
// Expected values/messages/offsets below were produced by running
// Go's encoding/json (go1.26) on the same inputs.

class Q {
  i = 0;
  u = 0n;
  f = 0;
  b = false;
  s = "";
  pi: number | null = null;
  ps: string | null = null;
  name = "";
}

const qFields: JsonField<Q>[] = [
  { name: "i", decode: (d, t) => { t.i = d.readQuotedInt(t.i, "int", 32); } },
  { name: "u", decode: (d, t) => { t.u = d.readQuotedUint64(t.u); } },
  { name: "f", decode: (d, t) => { t.f = d.readQuotedFloat(t.f, "float64", 64); } },
  { name: "b", decode: (d, t) => { t.b = d.readQuotedBool(t.b); } },
  { name: "s", decode: (d, t) => { t.s = d.readQuotedString(t.s); } },
  { name: "pi", decode: (d, t) => { t.pi = d.readQuotedPointerInt(t.pi, "int", 32); } },
  { name: "ps", decode: (d, t) => { t.ps = d.readQuotedPointerString(t.ps); } },
  { name: "name", decode: (d, t) => { t.name = d.readString(t.name); } },
];

function decodeQ(input: string, existing?: Q, options?: JsonDecodeOptions): Q {
  const target = existing ?? new Q();
  return jsonDecode(
    utf8Bytes(input),
    (d) => d.readStruct(target, "Q", "main.Q", qFields),
    options,
  );
}

test("quoted content invalid use aborts and supersedes recorded error", () => {
  const q = new Q();
  const err = catchErr(() =>
    decodeQ('{"name":1,"i":"x","s":"\\"after\\""}', q));
  assert.equal(
    err.message,
    'json: invalid use of ,string struct tag, trying to unmarshal "x" into int',
  );
  assert.equal(q.s, ""); // later field not decoded: abort
  // Supersedes an unknown-field recorded error too.
  const err2 = catchErr(() =>
    decodeQ('{"zzz":1,"i":"x"}', new Q(), { disallowUnknownFields: true }));
  assert.match(err2.message, /invalid use of ,string/);
  // Content type errors and unquoted values record and continue;
  // the first recorded error wins.
  const q2 = new Q();
  const err3 = catchErr(() => decodeQ('{"i":"1.5","name":"after"}', q2));
  assert.equal(
    err3.message,
    "json: cannot unmarshal number 1.5 into Go struct field Q.i of type int",
  );
  assert.equal(q2.name, "after");
  const q3 = new Q();
  const err4 = catchErr(() =>
    decodeQ('{"name":1,"i":12,"s":"\\"after\\""}', q3));
  assert.equal(
    err4.message,
    "json: cannot unmarshal number into Go struct field Q.name of type string",
  );
  assert.equal(q3.s, "after");
});

test("quoted null content is a no-op; pointer quoted clears", () => {
  const q = new Q();
  q.i = 7; q.f = 9; q.b = true; q.s = "pre"; q.pi = 7; q.ps = "pre";
  decodeQ(
    '{"i":"null","f":"null","b":"null","s":"null","pi":"null","ps":"null"}',
    q,
  );
  assert.equal(q.i, 7);
  assert.equal(q.f, 9);
  assert.equal(q.b, true);
  assert.equal(q.s, "pre");
  assert.equal(q.pi, null); // pointer clears on "null" content
  assert.equal(q.ps, null);
  q.pi = 7;
  decodeQ('{"pi":null}', q);
  assert.equal(q.pi, null);
});

test("quoted float uses Go ParseFloat grammar", () => {
  const ok: Array<[string, number]> = [
    ['{"f":"0x1p4"}', 16],
    ['{"f":"0x1.8p1"}', 3],
    ['{"f":"-0x1p4"}', -16],
    ['{"f":"0x_1p4"}', 16],
    ['{"f":"1_000"}', 1000],
    ['{"f":"1_000.5"}', 1000.5],
    ['{"f":"1_0e1_0"}', 1e11],
    ['{"f":"0x1p1_0"}', 1024],
    ['{"f":"-inf"}', -Infinity],
    ['{"f":"-Infinity"}', -Infinity],
    ['{"f":"5."}', 5],
    ['{"f":"01.5"}', 1.5],
    ['{"f":"1e-999"}', 0],
  ];
  for (const [input, expected] of ok) {
    assert.equal(decodeQ(input).f, expected, input);
  }
  const invalidUse = [
    '{"f":"+Inf"}', '{"f":"Infinity"}', '{"f":"nan"}', '{"f":".5"}',
    '{"f":"+1.5"}', '{"f":"_1000"}',
  ];
  for (const input of invalidUse) {
    assert.match(catchErr(() => decodeQ(input)).message,
      /invalid use of ,string/, input);
  }
  const typeErr = [
    '{"f":"0x10"}', '{"f":"0x1.8"}', '{"f":"1000_"}', '{"f":"1__000"}',
    '{"f":"1_.5"}', '{"f":"1._5"}', '{"f":"1.5e_10"}', '{"f":"-nan"}',
    '{"f":"1e999"}', '{"f":"0b101"}',
  ];
  for (const input of typeErr) {
    assert.match(catchErr(() => decodeQ(input)).message,
      /cannot unmarshal number .* into Go struct field Q\.f of type float64/,
      input);
  }
});

test("quoted int/bool/string content classification", () => {
  assert.equal(decodeQ('{"i":"012"}').i, 12);
  assert.equal(decodeQ('{"i":"-0"}').i, 0);
  for (const input of ['{"i":"+12"}', '{"u":"+1"}', '{"b":"1"}',
    '{"s":"123"}', '{"i":"\\"x"}', '{"b":"\\"x"}', '{"s":"\\"x"}']) {
    assert.match(catchErr(() => decodeQ(input)).message,
      /invalid use of ,string/, input);
  }
  for (const input of ['{"i":"0x10"}', '{"i":"1_000"}', '{"u":"-0"}',
    '{"u":"-1"}']) {
    assert.match(catchErr(() => decodeQ(input)).message,
      /cannot unmarshal number/, input);
  }
});

test("quoted pointer allocation timing and goType", () => {
  // Content present: allocate before judging, abort leaves non-nil.
  const q = new Q();
  const err = catchErr(() => decodeQ('{"pi":"x","name":"after"}', q));
  assert.equal(
    err.message,
    'json: invalid use of ,string struct tag, trying to unmarshal "x" into int',
  );
  assert.equal(q.pi, 0);
  assert.equal(q.name, ""); // aborted
  // Unquoted: no allocation, error names the pointer type, continues.
  const q2 = new Q();
  const err2 = catchErr(() => decodeQ('{"pi":12,"name":"after"}', q2));
  assert.equal(
    err2.message,
    "json: invalid use of ,string struct tag, trying to unmarshal unquoted value into *int",
  );
  assert.equal(q2.pi, null);
  assert.equal(q2.name, "after");
  // Content type error: allocated, names pointee type, continues.
  const q3 = new Q();
  const err3 = catchErr(() => decodeQ('{"pi":"1.5","name":"after"}', q3));
  assert.equal(
    err3.message,
    "json: cannot unmarshal number 1.5 into Go struct field Q.pi of type int",
  );
  assert.equal(q3.pi, 0);
  assert.equal(q3.name, "after");
  // String pointer allocates on invalid content too.
  const q4 = new Q();
  catchErr(() => decodeQ('{"ps":"hi"}', q4));
  assert.equal(q4.ps, "");
  assert.equal(decodeQ('{"pi":"12","ps":"\\"hi\\""}').pi, 12);
});

test("deep nesting: 5000 slices and 2000 recursive structs", () => {
  const depth = 5000;
  const input = "[".repeat(depth) + "1" + "]".repeat(depth);
  const deepReader = (d: JsonDecoder, cur: unknown): unknown =>
    d.peekKind() === "array"
      ? d.readSlice(cur as unknown[] | null, "[]int32", () => null,
          (d2, c) => deepReader(d2, c))
      : d.readInt((cur as number | null) ?? 0, "int32", 32);
  const out = jsonDecode(utf8Bytes(input), (d) => deepReader(d, null));
  let node: unknown = out;
  let levels = 0;
  while (Array.isArray(node)) {
    levels++;
    node = node[0];
  }
  assert.equal(levels, depth);
  assert.equal(node, 1);

  class Node {
    next: Node | null = null;
    v = 0;
  }
  const nodeFields: JsonField<Node>[] = [
    {
      name: "next",
      decode: (d, t) => {
        t.next = d.readPointer(t.next, () => new Node(),
          (d2, cur) => d2.readStruct(cur, "Node", "main.Node", nodeFields));
      },
    },
    { name: "v", decode: (d, t) => { t.v = d.readInt(t.v, "int32", 32); } },
  ];
  const structDepth = 2000;
  const structInput =
    '{"next":'.repeat(structDepth) + '{"v":42}' + "}".repeat(structDepth);
  const root = new Node();
  jsonDecode(utf8Bytes(structInput),
    (d) => d.readStruct(root, "Node", "main.Node", nodeFields));
  let cur: Node | null = root;
  let hops = 0;
  while (cur !== null && cur.next !== null) {
    cur = cur.next;
    hops++;
  }
  assert.equal(hops, structDepth);
  assert.equal(cur?.v, 42);
});

test("slice backing capacity survives shrink and regrow", () => {
  const s = new S();
  s.items = [
    Object.assign(new Inner(), { a: 1, b: "x" }),
    Object.assign(new Inner(), { a: 2, b: "y" }),
    Object.assign(new Inner(), { a: 3, b: "z" }),
  ];
  decodeS('{"items":[{"a":9}]}', s);
  assert.equal(s.items?.length, 1);
  decodeS('{"items":[{"a":7},{"a":8}]}', s);
  // Element 1 merges into the capacity element {a:2,b:"y"}.
  assert.deepEqual({ ...(s.items as Inner[])[1] }, { a: 8, b: "y" });

  // Same within one input via duplicate keys.
  const s2 = decodeS(
    '{"items":[{"a":1,"b":"x"},{"a":2,"b":"y"}],"items":[{"a":9}],' +
      '"items":[{"a":7},{}]}',
  );
  assert.deepEqual({ ...(s2.items as Inner[])[1] }, { a: 2, b: "y" });

  // Empty array discards capacity and identity; null too.
  const s3 = new S();
  const backing = [
    Object.assign(new Inner(), { a: 1, b: "x" }),
    Object.assign(new Inner(), { a: 2, b: "y" }),
  ];
  s3.items = backing;
  decodeS('{"items":[]}', s3);
  assert.notEqual(s3.items, backing);
  decodeS('{"items":[{"a":9},{}]}', s3);
  assert.deepEqual({ ...(s3.items as Inner[])[1] }, { a: 0, b: "" });
  const s4 = decodeS(
    '{"items":[{"a":1,"b":"x"},{"a":2,"b":"y"}],"items":null,' +
      '"items":[{"a":9},{}]}',
  );
  assert.deepEqual({ ...(s4.items as Inner[])[1] }, { a: 0, b: "" });

  // Scalar capacity element survives a null on regrow.
  const s5 = new S();
  s5.nums = [1, 2, 3];
  decodeS('{"nums":[9]}', s5);
  decodeS('{"nums":[7,null]}', s5);
  assert.deepEqual(s5.nums, [7, 2]);
});

test("bytes array form decodes like []uint8", () => {
  assert.deepEqual([...(decodeS('{"bytes":[104,105]}').bytes as Uint8Array)],
    [104, 105]);
  assert.equal(decodeS('{"bytes":[]}').bytes?.length, 0);
  const table: Array<[string, string, number]> = [
    ['{"bytes":[256]}',
      "json: cannot unmarshal number 256 into Go struct field S.bytes of type uint8", 13],
    ['{"bytes":[-1]}',
      "json: cannot unmarshal number -1 into Go struct field S.bytes of type uint8", 12],
    ['{"bytes":[1.5]}',
      "json: cannot unmarshal number 1.5 into Go struct field S.bytes of type uint8", 13],
    ['{"bytes":["a"]}',
      "json: cannot unmarshal string into Go struct field S.bytes of type uint8", 13],
    ['{"bytes":[[1]]}',
      "json: cannot unmarshal array into Go struct field S.bytes of type uint8", 11],
  ];
  for (const [input, message, offset] of table) {
    const err = catchAs(JsonUnmarshalTypeError, () => decodeS(input));
    assert.equal(err.message, message, input);
    assert.equal(err.offset, offset, input);
  }
  // Backing merge across forms and shrink/regrow.
  assert.deepEqual(
    [...(decodeS('{"bytes":"aGk=","bytes":[null,null]}').bytes as Uint8Array)],
    [104, 105],
  );
  assert.deepEqual(
    [...(decodeS('{"bytes":[104,105,33],"bytes":"aGk="}').bytes as Uint8Array)],
    [104, 105],
  );
  assert.deepEqual(
    [...(decodeS(
      '{"bytes":[104,105,33],"bytes":null,"bytes":[null,null]}',
    ).bytes as Uint8Array)],
    [0, 0],
  );
  const s = new S();
  decodeS('{"bytes":[104,105,33]}', s);
  decodeS('{"bytes":[9]}', s);
  decodeS('{"bytes":[null,null,null]}', s);
  assert.deepEqual([...(s.bytes as Uint8Array)], [9, 105, 33]);
});

test("bigint and narrow integer map keys", () => {
  class MK {
    a: Map<bigint, string> | null = null;
    b: Map<bigint, string> | null = null;
    c: Map<number, string> | null = null;
    e: Map<number, string> | null = null;
  }
  const fields: JsonField<MK>[] = [
    { name: "a", decode: (d, t) => {
        t.a = d.readBigIntKeyMap(t.a, "map[int64]string", "int64", true,
          () => "", (d2, cur) => d2.readString(cur)); } },
    { name: "b", decode: (d, t) => {
        t.b = d.readBigIntKeyMap(t.b, "map[uint64]string", "uint64", false,
          () => "", (d2, cur) => d2.readString(cur)); } },
    { name: "c", decode: (d, t) => {
        t.c = d.readIntKeyMap(t.c, "map[int32]string", "int32", 32, true,
          () => "", (d2, cur) => d2.readString(cur)); } },
    { name: "e", decode: (d, t) => {
        t.e = d.readIntKeyMap(t.e, "map[uint8]string", "uint8", 8, false,
          () => "", (d2, cur) => d2.readString(cur)); } },
  ];
  const decodeMK = (input: string) => {
    const target = new MK();
    return jsonDecode(utf8Bytes(input),
      (d) => d.readStruct(target, "MK", "main.MK", fields));
  };
  const mk = decodeMK(
    '{"a":{"+1":"x","-2":"y","01":"z","9007199254740993":"big"},' +
      '"b":{"18446744073709551615":"max"},"c":{"+1":"x"},"e":{"255":"y"}}',
  );
  assert.deepEqual([...(mk.a as Map<bigint, string>)],
    [[1n, "z"], [-2n, "y"], [9007199254740993n, "big"]]);
  assert.deepEqual([...(mk.b as Map<bigint, string>)],
    [[18446744073709551615n, "max"]]);
  assert.deepEqual([...(mk.c as Map<number, string>)], [[1, "x"]]);
  const table: Array<[string, string, number]> = [
    ['{"b":{"+1":"x"}}',
      "json: cannot unmarshal number +1 into Go struct field MK.b of type uint64", 7],
    ['{"b":{"-1":"x"}}',
      "json: cannot unmarshal number -1 into Go struct field MK.b of type uint64", 7],
    ['{"a":{"9223372036854775808":"x"}}',
      "json: cannot unmarshal number 9223372036854775808 into Go struct field MK.a of type int64", 7],
    ['{"e":{"256":"x"}}',
      "json: cannot unmarshal number 256 into Go struct field MK.e of type uint8", 7],
    ['{"c":{"1.0":"x"}}',
      "json: cannot unmarshal number 1.0 into Go struct field MK.c of type int32", 7],
  ];
  for (const [input, message, offset] of table) {
    const err = catchAs(JsonUnmarshalTypeError, () => decodeMK(input));
    assert.equal(err.message, message, input);
    assert.equal(err.offset, offset, input);
  }
});

test("time.Time hook: null no-op, abort errors, pointer allocation", () => {
  class TS {
    t = 0n;
    pt: bigint | null = null;
    name = "";
  }
  const fields: JsonField<TS>[] = [
    { name: "t", decode: (d, target) => { target.t = d.readTime(target.t); } },
    { name: "pt", decode: (d, target) => {
        target.pt = d.readPointer(target.pt, () => 0n,
          (d2, cur) => d2.readTime(cur)); } },
    { name: "name", decode: (d, target) => {
        target.name = d.readString(target.name); } },
  ];
  const decodeTS = (input: string, existing?: TS) => {
    const target = existing ?? new TS();
    return jsonDecode(utf8Bytes(input),
      (d) => d.readStruct(target, "TS", "main.TS", fields));
  };
  const ts = decodeTS('{"t":"2024-01-02T03:04:05Z"}');
  assert.equal(ts.t, 1704164645000000000n);
  const keep = new TS();
  keep.t = 123n;
  decodeTS('{"t":null,"pt":null}', keep);
  assert.equal(keep.t, 123n);
  assert.equal(keep.pt, null);
  assert.equal(
    catchErr(() => decodeTS('{"t":123}')).message,
    "Time.UnmarshalJSON: input is not a JSON string",
  );
  assert.equal(
    catchErr(() => decodeTS('{"t":"bad"}')).message,
    'parsing time "bad" as "2006-01-02T15:04:05Z07:00": cannot parse "bad" as "2006"',
  );
  assert.equal(
    catchErr(() => decodeTS('{"t":"2024-13-02T03:04:05Z"}')).message,
    'parsing time "2024-13-02T03:04:05Z": month out of range',
  );
  // Abort supersedes a recorded error and stops decoding.
  const ts2 = new TS();
  const err = catchErr(() => decodeTS('{"name":1,"t":"bad","pt":null}', ts2));
  assert.match(err.message, /parsing time/);
  // Pointer allocates before the hook error.
  const ts3 = new TS();
  catchErr(() => decodeTS('{"pt":"bad"}', ts3));
  assert.equal(ts3.pt, 0n);
});

test("custom UnmarshalJSON hook: peek context, abort, type-error fill", () => {
  class Custom {
    raw = "";
    n = 0;
  }
  const seen: Array<Record<string, unknown>> = [];
  const hook = (existing: Custom, raw: Uint8Array, ctx: {
    offset: number; kind: string; structName: string; fieldPath: string;
  }): Custom => {
    const text = new TextDecoder().decode(raw);
    seen.push({ text, ...ctx });
    existing.raw = text;
    if (text === '"bad"') throw new Error("custom boom");
    if (text === '"typeerr"') {
      throw new JsonUnmarshalTypeError("string", "int", "", "", 0);
    }
    existing.n++;
    return existing;
  };
  class CS {
    c = new Custom();
    pc: Custom | null = null;
    name = "";
  }
  const fields: JsonField<CS>[] = [
    { name: "c", decode: (d, t) => {
        t.c = d.readCustom(t.c, "main.Custom", hook); } },
    { name: "pc", decode: (d, t) => {
        t.pc = d.readPointer(t.pc, () => new Custom(),
          (d2, cur) => d2.readCustom(cur, "main.Custom", hook)); } },
    { name: "name", decode: (d, t) => { t.name = d.readString(t.name); } },
  ];
  const decodeCS = (input: string, existing?: CS) => {
    const target = existing ?? new CS();
    return jsonDecode(utf8Bytes(input),
      (d) => d.readStruct(target, "CS", "main.CS", fields));
  };
  const cs = decodeCS('{"c":null}');
  assert.equal(cs.c.raw, "null"); // hook receives null
  assert.equal(cs.c.n, 1);
  assert.deepEqual(seen[0], {
    text: "null", offset: 5, kind: "null", goType: "main.Custom",
    structName: "CS", fieldPath: "c",
  });
  // Pointer null clears without invoking the hook.
  const before = seen.length;
  const cs2 = new CS();
  cs2.pc = new Custom();
  decodeCS('{"pc":null}', cs2);
  assert.equal(cs2.pc, null);
  assert.equal(seen.length, before);
  // Hook error aborts, supersedes, later fields untouched; pointer
  // was allocated before the call.
  const cs3 = new CS();
  const err = catchErr(() =>
    decodeCS('{"name":1,"pc":"bad","name":"after"}', cs3));
  assert.equal(err.message, "custom boom");
  assert.equal(cs3.name, "");
  assert.equal(cs3.pc?.raw, '"bad"');
  // Hook type error gets struct/field context filled, offset kept.
  const err2 = catchAs(JsonUnmarshalTypeError,
    () => decodeCS('{"c":"typeerr"}'));
  assert.equal(
    err2.message,
    "json: cannot unmarshal string into Go struct field CS.c of type int",
  );
  assert.equal(err2.offset, 0);
});

test("fixed array reader: tail zero, excess skipped unchecked", () => {
  class Arr {
    a: number[] = [1, 2, 3];
    s: Inner[] = [
      Object.assign(new Inner(), { a: 1, b: "x" }),
      Object.assign(new Inner(), { a: 2, b: "y" }),
    ];
    name = "";
  }
  const fields: JsonField<Arr>[] = [
    { name: "a", decode: (d, t) => {
        t.a = d.readArray(t.a, 3, "[3]int32", () => 0,
          (d2, cur) => d2.readInt(cur, "int32", 32)); } },
    { name: "s", decode: (d, t) => {
        t.s = d.readArray(t.s, 2, "[2]main.Inner", () => new Inner(),
          (d2, cur) => d2.readStruct(cur, "Inner", "main.Inner", innerFields)); } },
    { name: "name", decode: (d, t) => { t.name = d.readString(t.name); } },
  ];
  const decodeArr = (input: string, existing?: Arr, options?: JsonDecodeOptions) => {
    const target = existing ?? new Arr();
    return jsonDecode(utf8Bytes(input),
      (d) => d.readStruct(target, "Arr", "main.Arr", fields), options);
  };
  assert.deepEqual(decodeArr('{"a":[9]}').a, [9, 0, 0]); // tail zeroed
  assert.deepEqual(decodeArr('{"a":[9,8,7,6,5]}').a, [9, 8, 7]);
  assert.deepEqual(decodeArr('{"a":null}').a, [1, 2, 3]); // null no-op
  assert.deepEqual(decodeArr('{"a":[]}').a, [0, 0, 0]);
  const structArr = decodeArr('{"s":[{"a":9}]}');
  assert.deepEqual({ ...structArr.s[0] }, { a: 9, b: "x" }); // merge in range
  assert.deepEqual({ ...structArr.s[1] }, { a: 0, b: "" }); // tail zero
  // Excess elements: no type errors, no unknown-field errors.
  const excess = decodeArr(
    '{"a":[1,2,3,"x",1e999],"s":[{"a":1},{"a":2},{"zzz":1}],"name":"ok"}',
    new Arr(),
    { disallowUnknownFields: true },
  );
  assert.deepEqual(excess.a, [1, 2, 3]);
  assert.equal(excess.name, "ok");
  const err = catchAs(JsonUnmarshalTypeError, () => decodeArr('{"a":5}'));
  assert.equal(
    err.message,
    "json: cannot unmarshal number into Go struct field Arr.a of type [3]int32",
  );
  const arr2 = new Arr();
  catchErr(() => decodeArr('{"a":[9,"x",7]}', arr2));
  assert.deepEqual(arr2.a, [9, 2, 7]); // element error keeps old, continues
});

test("unsupported kind reader records type error and continues", () => {
  class U {
    ch: unknown = null;
    name = "";
  }
  const fields: JsonField<U>[] = [
    { name: "ch", decode: (d, t) => {
        t.ch = d.readUnsupported(t.ch, "chan int32"); } },
    { name: "name", decode: (d, t) => { t.name = d.readString(t.name); } },
  ];
  const decodeU = (input: string, existing?: U) => {
    const target = existing ?? new U();
    return jsonDecode(utf8Bytes(input),
      (d) => d.readStruct(target, "U", "main.U", fields));
  };
  assert.equal(decodeU('{"name":"x"}').name, "x"); // absent: no error
  assert.equal(decodeU('{"ch":null}').ch, null); // null no-op
  const u = new U();
  const err = catchAs(JsonUnmarshalTypeError,
    () => decodeU('{"ch":1,"name":"after"}', u));
  assert.equal(
    err.message,
    "json: cannot unmarshal number into Go struct field U.ch of type chan int32",
  );
  assert.equal(u.name, "after");
});

test("stream decoder framing: EOF, trailing, partial mutation", () => {
  const readS = (existing: S) => (d: JsonDecoder) =>
    d.readStruct(existing, "S", "main.S", sFields);
  const dec = new JsonStreamDecoder(utf8Bytes('{"name":"a"} {"name":"b"}'));
  const s = new S();
  dec.decode(readS(s));
  assert.equal(s.name, "a");
  assert.equal(dec.inputOffset(), 12);
  assert.equal(dec.more(), true);
  dec.decode(readS(s));
  assert.equal(s.name, "b");
  assert.equal(dec.more(), false);
  assert.equal(catchErr(() => dec.decode(readS(s))), errJsonEOF);

  for (const input of ["", "   "]) {
    const d2 = new JsonStreamDecoder(utf8Bytes(input));
    assert.equal(catchErr(() => d2.decode((d) => d.readAny(null))), errJsonEOF);
  }
  for (const input of ["{", "[1,", "tru", '"abc', "-", "1."]) {
    const d2 = new JsonStreamDecoder(utf8Bytes(input));
    assert.equal(
      catchErr(() => d2.decode((d) => d.readAny(null))),
      errJsonUnexpectedEOF,
      input,
    );
  }
  // Syntax error: absolute offset, no mutation, stream does not
  // advance (same error again).
  const dec3 = new JsonStreamDecoder(
    utf8Bytes('{"name":"a"} {"name":1} {"name":}'));
  const s3 = new S();
  dec3.decode(readS(s3));
  const typeErr = catchAs(JsonUnmarshalTypeError, () => dec3.decode(readS(s3)));
  assert.equal(typeErr.offset, 10); // relative to the value
  assert.equal(s3.name, "a"); // partial mutation state kept
  s3.name = "pre";
  const syntaxErr = catchAs(JsonSyntaxError, () => dec3.decode(readS(s3)));
  assert.equal(syntaxErr.offset, 33); // absolute in the stream
  assert.equal(s3.name, "pre"); // syntax error: no mutation
  assert.equal(
    catchAs(JsonSyntaxError, () => dec3.decode(readS(s3))).offset,
    33,
  );
  // disallowUnknownFields travels to nested structs.
  const dec4 = new JsonStreamDecoder(utf8Bytes('{"inner":{"zzz":1}}'));
  dec4.disallowUnknownFields();
  assert.equal(
    catchErr(() => dec4.decode(readS(new S()))).message,
    'json: unknown field "zzz"',
  );
  // allowTrailingData option on jsonDecode; default rejects.
  assert.equal(
    decodeS('{"name":"x"} {"name":"y"}', new S(),
      { allowTrailingData: true }).name,
    "x",
  );
  assert.throws(() => decodeS('{"name":"x"} {}'), /after top-level value/);
  // The option is readable back for generated-code forwarding.
  let seenDisallow: boolean | undefined;
  jsonDecode(utf8Bytes("{}"), (d) => {
    seenDisallow = d.disallowUnknownFields;
    return d.readStruct(new S(), "S", "main.S", sFields);
  }, { disallowUnknownFields: true });
  assert.equal(seenDisallow, true);
});

test("readInt bitSize above 32 is rejected, not lossy", () => {
  for (const bitSize of [0, 24, 64]) {
    assert.match(
      catchErr(() => jsonDecode(utf8Bytes("1"),
        (d) => d.readInt(0, "int", bitSize))).message,
      /bitSize/,
    );
  }
  assert.match(
    catchErr(() => jsonDecode(utf8Bytes('"1"'),
      (d) => d.readQuotedInt(0, "int", 64))).message,
    /bitSize/,
  );
  assert.match(
    catchErr(() => jsonDecode(utf8Bytes("{}"),
      (d) => d.readIntKeyMap(null, "map[int]string", "int", 64, true,
        () => "", (d2, cur) => d2.readString(cur)))).message,
    /bitSize/,
  );
});

test("base64 error offsets match Go CorruptInputError", () => {
  const table: Array<[string, number]> = [
    ["YQ", 0], ["YQ=", 3], ["YQ===", 4], ["YQ==YQ==", 4], ["Y===", 1],
    ["====", 0], ["Y Q==", 1], ["YQ== ", 4], ["####", 0], ["YWI", 0],
    ["YWJjZA", 4], ["aGk", 0], ["aG$=", 2], ["Y", 0], ["YY", 0],
    ["YYY", 0], ["YYYYY", 4], ["Y=Y=", 1], ["=YQ=", 0], ["YQ=A", 2],
    ["YQ=\n", 4], ["YQ=\n\n", 5], ["YQ=$", 2], ["YQ=\nA", 3],
    ["\n\nYQ", 2], ["Y\nQ", 1], ["YQ\n", 1], ["YW\nJjZA", 5],
    ["AB=C", 2], ["ABC=D", 4], ["AB==CD", 4], ["é", 0],
  ];
  for (const [text, offset] of table) {
    const err = catchAs(Base64CorruptInputError, () =>
      decodeS(JSON.stringify({ bytes: text })));
    assert.equal(err.offset, offset, JSON.stringify(text));
    assert.equal(err.code, "CorruptInputError");
    assert.equal(err.message, `illegal base64 data at input byte ${offset}`);
  }
  // Newlines are ignored anywhere in valid input.
  assert.deepEqual(
    [...(decodeS('{"bytes":"YWJj\\nZA=="}').bytes as Uint8Array)],
    [97, 98, 99, 100],
  );
  assert.deepEqual(
    [...(decodeS('{"bytes":"\\nYQ==\\n\\n"}').bytes as Uint8Array)],
    [97],
  );
});

test("syntax error quoteChar escapes control bytes like Go", () => {
  const inString: Array<[number, string]> = [
    [0x0d, "'\\r'"], [0x0a, "'\\n'"], [0x09, "'\\t'"], [0x0b, "'\\v'"],
    [0x0c, "'\\f'"], [0x07, "'\\a'"], [0x08, "'\\b'"], [0x00, "'\\x00'"],
    [0x1f, "'\\x1f'"],
  ];
  for (const [byte, quoted] of inString) {
    const err = catchErr(() =>
      jsonUnmarshal(new Uint8Array([0x22, 0x61, byte, 0x62, 0x22])));
    assert.equal(
      err.message,
      `invalid character ${quoted} in string literal`,
      `byte ${byte}`,
    );
  }
  const inLiteral: Array<[number, string]> = [
    [0x7f, "'\\x7f'"], [0x80, "'\\u0080'"], [0x85, "'\\u0085'"],
    [0x9f, "'\\u009f'"], [0xa0, "'\\u00a0'"], [0xad, "'\\u00ad'"],
    [0xa1, "'¡'"], [0xb5, "'µ'"], [0xff, "'ÿ'"],
  ];
  for (const [byte, quoted] of inLiteral) {
    const err = catchErr(() =>
      jsonUnmarshal(new Uint8Array([0x74, 0x72, 0x75, byte])));
    assert.equal(
      err.message,
      `invalid character ${quoted} in literal true (expecting 'e')`,
      `byte ${byte}`,
    );
  }
});

test("direct decoder use, abort partial state, placeholder cleanup", () => {
  // Direct JsonDecoder: readers drive themselves, finish applies
  // trailing/recorded-error rules.
  const s = new S();
  const d = new JsonDecoder(utf8Bytes('{"name":"x","n":5}'));
  assert.equal(d.peekKind(), "object");
  d.readStruct(s, "S", "main.S", sFields);
  d.finish();
  assert.equal(s.name, "x");
  assert.equal(s.n, 5n);

  // Abort deep inside a slice installs completed elements and the
  // allocated pointer, not placeholders.
  class Holder {
    items: Q[] | null = null;
  }
  const holderFields: JsonField<Holder>[] = [
    { name: "items", decode: (d2, t) => {
        t.items = d2.readSlice(t.items, "[]main.Q", () => new Q(),
          (d3, cur) => d3.readStruct(cur, "Q", "main.Q", qFields)); } },
  ];
  const holder = new Holder();
  const err = catchErr(() => jsonDecode(
    utf8Bytes('{"items":[{"i":"1"},{"pi":"x"},{"i":"3"}]}'),
    (d2) => d2.readStruct(holder, "Holder", "main.Holder", holderFields),
  ));
  assert.match(err.message, /invalid use of ,string/);
  assert.equal(holder.items?.length, 2);
  assert.equal(holder.items?.[0].i, 1);
  assert.equal(holder.items?.[1].pi, 0);

  // A contract-violating field callback does not leak the
  // placeholder into the target.
  class Bad { v = 7; }
  const bad = new Bad();
  const badFields: JsonField<Bad>[] = [
    { name: "v", decode: (d2, t) => {
        t.v = d2.readInt(t.v, "int32", 32);
        t.v = d2.readInt(t.v, "int32", 32);
      } },
  ];
  assert.match(
    catchErr(() => jsonDecode(utf8Bytes('{"v":1}'),
      (d2) => d2.readStruct(bad, "Bad", "main.Bad", badFields))).message,
    /contract violation/,
  );
  assert.equal(bad.v, 7);
});

test("marshal float formatting follows Go notation thresholds", () => {
  const f64: Array<[number, string]> = [
    [0.1, "0.1"],
    [100, "100"],
    [1e20, "100000000000000000000"],
    [1e21, "1e+21"],
    [0.000001, "0.000001"],
    [1e-7, "1e-7"],
    [1.5e-7, "1.5e-7"],
    [-0, "-0"],
    [0, "0"],
    [123456789.123456789, "123456789.12345679"],
    [5e-324, "5e-324"],
    [1.7976931348623157e308, "1.7976931348623157e+308"],
    [-2.5e-10, "-2.5e-10"],
  ];
  for (const [value, expected] of f64) {
    assert.equal(jsonEncodeFloat(value, 64), expected, String(value));
  }
  // float32 prints the shortest float32 round-trip.
  assert.equal(jsonEncodeFloat(0.1, 32), "0.1");
  assert.equal(jsonEncodeFloat(0.333333333333, 32), "0.33333334");
  assert.equal(jsonEncodeFloat(123456789, 32), "123456790");
  assert.equal(jsonEncodeFloat(1e21, 32), "1e+21");
  assert.equal(jsonEncodeFloat(1e-7, 32), "1e-7");
  assert.equal(jsonEncodeFloat(-0, 32), "-0");
  assert.throws(() => jsonEncodeFloat(NaN, 64), /unsupported value: NaN/);
  assert.throws(() => jsonEncodeFloat(Infinity, 64), /unsupported value: \+Inf/);
  assert.throws(() => jsonEncodeFloat(-Infinity, 32), /unsupported value: -Inf/);
});

test("marshal bytes/raw/time/quoted/int-key-map primitives", () => {
  assert.equal(jsonEncodeBytes(null), "null");
  assert.equal(jsonEncodeBytes(undefined), "null");
  assert.equal(jsonEncodeBytes(new Uint8Array(0)), '""');
  assert.equal(jsonEncodeBytes(utf8Bytes("hello")), '"aGVsbG8="');
  assert.equal(jsonEncodeRaw(null), "null");
  assert.equal(jsonEncodeRaw(undefined), "null");
  assert.equal(jsonEncodeRaw(utf8Bytes(' { "a" : 1 } ')), '{"a":1}');
  assert.throws(() => jsonEncodeRaw(new Uint8Array(0)), /MarshalJSON/);
  // Zero time and a fractional instant.
  assert.equal(jsonEncodeTime(-62135596800000000000n), '"0001-01-01T00:00:00Z"');
  assert.equal(
    jsonEncodeTime(1767323045500000000n),
    '"2026-01-02T03:04:05.5Z"',
  );
  assert.throws(
    () => jsonEncodeTime(253402300800000000000n), // year 10000
    /error calling MarshalJSON for type time\.Time: Time\.MarshalJSON: year outside of range/,
  );
  assert.equal(jsonEncodeQuoted("123"), '"123"');
  assert.equal(jsonEncodeQuoted('"hi"'), '"\\"hi\\""');
  // Int keys sort by decimal string, not numerically.
  assert.equal(
    jsonEncodeIntKeyMap([[10n, '"ten"'], [2n, '"two"'], [-1n, '"neg"']]),
    '{"-1":"neg","10":"ten","2":"two"}',
  );
  assert.equal(jsonQuote("\b\f"), '"\\b\\f"');
});

test("marshal interface values", () => {
  assert.equal(jsonEncodeAny(null), "null");
  assert.equal(jsonEncodeAny(true), "true");
  assert.equal(jsonEncodeAny("x<"), '"x\\u003c"');
  assert.equal(jsonEncodeAny(1.5), "1.5");
  assert.equal(jsonEncodeAny(9007199254740993n), "9007199254740993");
  assert.equal(jsonEncodeAny([1, "a", null]), '[1,"a",null]');
  assert.equal(jsonEncodeAny({ b: 1, a: 2 }), '{"a":2,"b":1}');
  assert.equal(
    jsonEncodeAny(new Map([["b", 1], ["a", 2]])),
    '{"a":2,"b":1}',
  );
  assert.equal(jsonEncodeAny(utf8Bytes("hi")), '"aGk="');
  assert.throws(() => jsonEncodeAny(undefined), /unsupported type/);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => jsonEncodeAny(cyclic), /cycle/);
  // Integer map keys render decimal and sort by that string.
  assert.equal(
    jsonEncodeAny(new Map<unknown, unknown>([[10, "a"], [2, "b"], [-1n, "c"]])),
    '{"-1":"c","10":"a","2":"b"}',
  );
  assert.equal(jsonEncodeAny(new Map()), "{}");
  assert.throws(
    () => jsonEncodeAny(new Map<unknown, unknown>([["a", 1], [2, 2]])),
    /unsupported type: map\[interface \{\}\]interface \{\}/,
  );
  assert.throws(
    () => jsonEncodeAny(new Map([[1.5, "a"]])),
    /unsupported type: map\[float64\]interface \{\}/,
  );
  assert.throws(
    () => jsonEncodeAny(new Map([[true, "a"]])),
    /unsupported type: map\[bool\]interface \{\}/,
  );
  // Bigint in an interface is a Go integer: int64/uint64 union.
  assert.equal(jsonEncodeAny(18446744073709551615n), "18446744073709551615");
  assert.throws(() => jsonEncodeAny(18446744073709551616n), /out of range/);
  assert.throws(() => jsonEncodeAny(-9223372036854775809n), /out of range/);
  assert.throws(
    () => jsonEncodeAny(new Map([[18446744073709551616n, "a"]])),
    /out of range/,
  );
});

test("float32 marshal: Ryu tie margins, float32 thresholds, overflow", () => {
  // Exact distance tie with a symmetric rounding interval:
  // margins tie too, Go picks the even last digit.
  assert.equal(jsonEncodeFloat(-1.31640625, 32), "-1.3164062");
  assert.equal(jsonEncodeFloat(1.31640625, 32), "1.3164062");
  // Exact distance tie at a power of two: the grid gap below is
  // half the gap above, the lower candidate sits closer to the
  // lower interval bound, and Go picks the upper candidate.
  assert.equal(jsonEncodeFloat(0.000244140625, 32), "0.00024414063");
  assert.equal(jsonEncodeFloat(-0.000244140625, 32), "-0.00024414063");
  // Threshold compares in float32: float32(1e-6) is not < 1e-6.
  assert.equal(jsonEncodeFloat(1e-6, 32), "0.000001");
  assert.equal(jsonEncodeFloat(9e-7, 32), "9e-7");
  assert.equal(jsonEncodeFloat(1e21, 32), "1e+21");
  // Finite float64 overflowing float32 is Go's unsupported value,
  // never invalid JSON.
  assert.throws(() => jsonEncodeFloat(1e39, 32), /unsupported value: \+Inf/);
  assert.throws(() => jsonEncodeFloat(-1e39, 32), /unsupported value: -Inf/);
  assert.equal(jsonEncodeFloat(3.4028235e38, 32), "3.4028235e+38");
});

test("float marshal fuzz sample: round-trip and shortest digits", () => {
  // Deterministic PRNG over raw bit patterns.
  let state = 0x12345678;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };
  const view = new DataView(new ArrayBuffer(8));
  const digitsOf = (out: string) =>
    out.replace("-", "").split("e")[0].replace(".", "").replace(/^0+/, "")
      .replace(/0+$/, "").length;
  for (let i = 0; i < 2000; i++) {
    view.setUint32(0, next());
    const f32 = view.getFloat32(0);
    if (!Number.isFinite(f32) || f32 === 0) continue;
    const out32 = jsonEncodeFloat(f32, 32);
    assert.equal(Math.fround(Number(out32)), f32, out32);
    // No shorter precision round-trips.
    for (let prec = 1; prec < digitsOf(out32); prec++) {
      const center = BigInt(
        Math.abs(f32).toExponential(prec - 1).split("e")[0].replace(".", ""),
      );
      const scale = Number(
        Math.abs(f32).toExponential(prec - 1).split("e")[1],
      ) - prec + 1;
      for (const d of [center - 1n, center, center + 1n]) {
        if (d > 0n) {
          assert.notEqual(
            Math.fround(Number(`${d}e${scale}`)),
            Math.abs(f32),
            `${out32} not shortest`,
          );
        }
      }
    }
    view.setUint32(0, next());
    view.setUint32(4, next());
    const f64 = view.getFloat64(0);
    if (!Number.isFinite(f64) || f64 === 0) continue;
    const out64 = jsonEncodeFloat(f64, 64);
    assert.equal(Number(out64), f64, out64);
  }
});

test("integer marshal boundary checks name the Go type", () => {
  assert.equal(jsonEncodeInt64(-9223372036854775808n), "-9223372036854775808");
  assert.throws(() => jsonEncodeInt64(9223372036854775808n), /out of range for int64/);
  assert.throws(
    () => jsonEncodeInt64(9223372036854775808n, "time.Duration"),
    /out of range for time\.Duration/,
  );
  assert.equal(jsonEncodeUint64(18446744073709551615n), "18446744073709551615");
  assert.throws(() => jsonEncodeUint64(-1n), /out of range for uint64/);
  assert.equal(jsonEncodeInt(-128, "int8", 8, true), "-128");
  assert.throws(() => jsonEncodeInt(128, "int8", 8, true), /out of range for int8/);
  assert.throws(() => jsonEncodeInt(1.5, "int8", 8, true), /out of range for int8/);
  assert.throws(() => jsonEncodeInt(-1, "uint32", 32, false), /out of range for uint32/);
  assert.throws(
    () => jsonEncodeIntKeyMap([[128, '"x"']], "int8", 8, true),
    /out of range for int8/,
  );
  assert.throws(
    () => jsonEncodeIntKeyMap([[1.5, '"x"']], "int8", 8, true),
    /out of range for int8/,
  );
});

test("marshal boundary checks: bool, fixed array, time, map duplicates", () => {
  assert.equal(jsonEncodeBool(true), "true");
  assert.equal(jsonEncodeBool(false), "false");
  // Truthy/falsy non-bools have no Go bool counterpart.
  assert.throws(
    () => jsonEncodeBool(1 as unknown as boolean),
    /unsupported value: 1 is not a bool value/,
  );
  assert.throws(
    () => jsonEncodeBool("true" as unknown as boolean, "fixture.Flag"),
    /is not a fixture\.Flag value/,
  );
  assert.throws(
    () => jsonEncodeBool(undefined as unknown as boolean),
    /is not a bool value/,
  );
  // Fixed arrays hold exactly N elements.
  assert.deepEqual(jsonCheckFixedArray([1n, 2n], 2, "[2]int"), [1n, 2n]);
  assert.throws(
    () => jsonCheckFixedArray([1n], 2, "[2]int"),
    /is not a \[2\]int value/,
  );
  assert.throws(
    () => jsonCheckFixedArray("ab" as unknown as string[], 2, "[2]string"),
    /is not a \[2\]string value/,
  );
  assert.throws(
    () => jsonCheckFixedArray(undefined as unknown as [], 0, "[0]int"),
    /is not a \[0\]int value/,
  );
  // A non-bigint time is a PortError, never a raw TypeError.
  for (const bad of [0, "2026-01-02", null, undefined]) {
    assert.throws(
      () => jsonEncodeTime(bad as unknown as bigint),
      (err: unknown) =>
        err instanceof PortError && /is not a time\.Time value/.test(err.message),
    );
  }
  // Duplicate rendered map keys have no Go map counterpart.
  assert.throws(
    () => jsonEncodeStringMap([["a", "1"], ["a", "2"]]),
    /duplicate map key "a"/,
  );
  assert.throws(
    () => jsonEncodeIntKeyMap([[1, '"x"'], [1n, '"y"']]),
    /duplicate map key "1"/,
  );
  assert.throws(
    () => jsonEncodeAny(new Map<unknown, unknown>([[1, "x"], [1n, "y"]])),
    /duplicate map key "1"/,
  );
  // Float32Array is a Go []float32: float32 shortest digits.
  assert.equal(
    jsonEncodeAny(new Float32Array([0.1, 0.000244140625, -0])),
    "[0.1,0.00024414063,-0]",
  );
  assert.equal(
    jsonEncodeAny({ f: new Float32Array([1.31640625]) }),
    '{"f":[1.3164062]}',
  );
  assert.throws(
    () => jsonEncodeAny(new Float32Array([NaN])),
    /unsupported value: NaN/,
  );
});
