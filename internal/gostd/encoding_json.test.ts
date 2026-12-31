import assert from "node:assert/strict";
import { test } from "node:test";
import {
  JsonSyntaxError,
  JsonUnmarshalTypeError,
  jsonCompactRaw,
  jsonDecode,
  jsonEncodeStringMap,
  jsonField,
  jsonQuote,
  jsonUnmarshal,
  type JsonDecodeOptions,
  type JsonField,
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
  { name: "a", decode: (d, t) => { t.a = d.readInt(t.a, "int", 64); } },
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
      t.nums = d.readSlice(t.nums, "[]int", () => 0,
        (d, cur) => d.readInt(cur, "int", 64));
    },
  },
  {
    name: "m",
    decode: (d, t) => {
      t.m = d.readMap(t.m, "map[string]int", () => 0,
        (d, cur) => d.readInt(cur, "int", 64));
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
      t.p = d.readPointer(t.p, () => 0, (d, cur) => d.readInt(cur, "int", 64));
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
  { name: "q", decode: (d, t) => { t.q = d.readQuotedInt(t.q, "int", 64); } },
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
    ['"a\\u12"', "invalid character '\\\"' in \\u hexadecimal character escape", 7],
    ['"a\\u12zz"', "invalid character 'z' in \\u hexadecimal character escape", 7],
    ['"a\x01b"', "invalid character '\\x01' in string literal", 3],
    ['{"a":1 "b":2}', "invalid character '\\\"' after object key:value pair", 8],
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
    ['{"m":[]}', "json: cannot unmarshal array into Go struct field S.m of type map[string]int", "S", "m", 6],
    ['{"inner":{"a":"x"}}', "json: cannot unmarshal string into Go struct field Inner.inner.a of type int", "Inner", "inner.a", 17],
    ['{"items":[{"a":"x"}]}', "json: cannot unmarshal string into Go struct field Inner.items.a of type int", "Inner", "items.a", 18],
    ['{"nums":["x",2]}', "json: cannot unmarshal string into Go struct field S.nums of type int", "S", "nums", 12],
    ['{"m":{"k":"x"}}', "json: cannot unmarshal string into Go struct field S.m of type int", "S", "m", 13],
    ['{"p":"x"}', "json: cannot unmarshal string into Go struct field S.p of type int", "S", "p", 8],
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
    'json: invalid use of ,string struct tag, trying to unmarshal "x" into int',
  );
  assert.equal(
    catchErr(() => decodeS('{"q":1}')).message,
    "json: invalid use of ,string struct tag, trying to unmarshal unquoted value into int",
  );
  assert.equal(
    catchErr(() => decodeS('{"q":""}')).message,
    'json: invalid use of ,string struct tag, trying to unmarshal "" into int',
  );
  assert.equal(
    catchErr(() => decodeS('{"q":" 12 "}')).message,
    'json: invalid use of ,string struct tag, trying to unmarshal " 12 " into int',
  );
  assert.equal(
    catchErr(() => decodeS('{"q":"1.5"}')).message,
    "json: cannot unmarshal number 1.5 into Go struct field S.q of type int",
  );
  assert.equal(
    catchErr(() => decodeS('{"q":"12x"}')).message,
    "json: cannot unmarshal number 12x into Go struct field S.q of type int",
  );
  assert.equal(
    catchErr(() => decodeS('{"q":"\\"x\\""}')).message,
    "json: cannot unmarshal string into Go struct field S.q of type int",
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
  class T { m: Map<number, string> | null = null; }
  const fields: JsonField<T>[] = [
    {
      name: "m",
      decode: (d, t) => {
        t.m = d.readIntKeyMap(t.m, "map[int]string", "int", 64, () => "",
          (d, cur) => d.readString(cur));
      },
    },
  ];
  const decodeT = (input: string) => jsonDecode(utf8Bytes(input),
    (d) => d.readStruct(new T(), "T", "main.T", fields));
  assert.deepEqual([...(decodeT('{"m":{"1":"a","-2":"b"}}').m as Map<number, string>)],
    [[1, "a"], [-2, "b"]]);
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
