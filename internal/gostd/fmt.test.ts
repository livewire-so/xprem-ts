import assert from "node:assert/strict";
import { test } from "node:test";
import { errorf, formatFloat, formatValue, sprintf } from "./fmt.ts";
import { errorsIs, PortError } from "../types/errors.ts";

test("Sprintf pilot verbs", () => {
  assert.equal(sprintf("%s=%d", "n", 42n), "n=42");
  assert.equal(sprintf("%q", 'a"b'), '"a\\"b"');
  assert.equal(sprintf("%v %v %v", true, null, 7n), "true <nil> 7");
  assert.equal(sprintf("%T %T %T", "s", 7n, true), "string int64 bool");
  assert.equal(sprintf("100%%"), "100%");
  assert.equal(sprintf("%s", new Uint8Array([0x68, 0x69])), "hi");
  assert.equal(sprintf("%q", 97n), "'a'");
  assert.equal(sprintf("%v", new Error("boom")), "boom");
});

test("Sprintf missing, extra, bad verb, no verb", () => {
  assert.equal(sprintf("%d %d", 1n), "1 %!d(MISSING)");
  assert.equal(sprintf("%d", 1n, "x"), "1%!(EXTRA string=x)");
  assert.equal(sprintf("%d", "x"), "%!d(string=x)");
  assert.equal(sprintf("%s", 42n), "%!s(int64=42)");
  assert.equal(sprintf("trailing %"), "trailing %!(NOVERB)");
});

test("%v composite shapes", () => {
  assert.equal(formatValue([1n, "a", true]), "[1 a true]");
  assert.equal(formatValue(new Uint8Array([1, 2, 255])), "[1 2 255]");
  assert.equal(formatValue({ b: 2n, a: 1n }), "map[a:1 b:2]");
  assert.equal(formatValue([]), "[]");
});

test("%v float64 uses Go 'g' shortest with exponent at 1e6 / 1e-5", () => {
  assert.equal(formatFloat(0), "0");
  assert.equal(formatFloat(-0), "-0");
  assert.equal(formatFloat(1.5), "1.5");
  assert.equal(formatFloat(999999), "999999");
  assert.equal(formatFloat(1000000), "1e+06");
  assert.equal(formatFloat(1234567.89), "1.23456789e+06");
  assert.equal(formatFloat(0.0001), "0.0001");
  assert.equal(formatFloat(0.00001), "1e-05");
  assert.equal(formatFloat(NaN), "NaN");
  assert.equal(formatFloat(Infinity), "+Inf");
  assert.equal(formatFloat(-Infinity), "-Inf");
  assert.equal(sprintf("%v", 0.1 + 0.2), "0.30000000000000004");
});


test("unimplemented Go verbs throw, never BADTYPE", () => {
  assert.throws(() => sprintf("%f", 1.5), /unsupported format directive %f/);
  assert.throws(() => sprintf("%x", 255n), /unsupported format directive %x/);
  assert.throws(() => sprintf("%5.2f", 1.5), /unsupported format directive/);
  assert.throws(() => sprintf("%t", true), /unsupported format directive/);
  // A verb Go does not define still renders Go's BADTYPE form.
  assert.equal(sprintf("%z", 1n), "%!z(int64=1)");
  assert.equal(sprintf("%V", 42), "%!V(int=42)");
});

test("%q surrogate rune substitutes U+FFFD; %d float is BADTYPE", () => {
  assert.equal(sprintf("%q", 0xd800n), "'�'");
  assert.equal(sprintf("%q", 0x110000n), "'�'");
  assert.equal(sprintf("%q", 97), "'a'");
  assert.equal(sprintf("%d", 1.5), "%!d(float64=1.5)");
  assert.equal(sprintf("%d", 1e21), "%!d(float64=1e+21)");
  assert.equal(sprintf("%v", 1e21), "1e+21");
});

class Point {
  X = 0;
  Y = 0;
  name = "";
  constructor(x: number, y: number, name: string) {
    this.X = x;
    this.Y = y;
    this.name = name;
  }
}

test("%+v and %#v shapes", () => {
  const p = new Point(1, 2, "a");
  assert.equal(sprintf("%v", p), "{1 2 a}");
  assert.equal(sprintf("%+v", p), "{X:1 Y:2 name:a}");
  assert.equal(sprintf("%#v", p), 'Point{X:1, Y:2, name:"a"}');
  assert.equal(sprintf("%+v", [p]), "[{X:1 Y:2 name:a}]");
  assert.equal(sprintf("%#v", [1, 2]), "[]int{1, 2}");
  assert.equal(sprintf("%#v", [1, "a", null]), '[]interface {}{1, "a", interface {}(nil)}');
  assert.equal(sprintf("%#v", []), "[]interface {}{}");
  assert.equal(sprintf("%#v", new Uint8Array([1, 255])), "[]byte{0x1, 0xff}");
  assert.equal(sprintf("%#v", { b: 2, a: 1 }), 'map[string]int{"a":1, "b":2}');
  assert.equal(sprintf("%#v", { a: null }), 'map[string]interface {}{"a":interface {}(nil)}');
  assert.equal(sprintf("%#v", "hi\n"), '"hi\\n"');
  assert.equal(sprintf("%#v", null), "<nil>");
  assert.equal(sprintf("%#v", new Error("boom")), '&errors.errorString{s:"boom"}');
  assert.equal(sprintf("%+v", new Error("boom")), "boom");
  assert.equal(sprintf("%T", p), "Point");
});

test("width, precision, flags per verb", () => {
  assert.equal(
    sprintf("[%5d][%-5d][%05d][%+d][% d][%08.3d][%.0d][%5.0d]",
      42, 42, -42, 42, 42, 42, 0, 0),
    "[   42][42   ][-0042][+42][ 42][     042][][     ]",
  );
  assert.equal(
    sprintf("[%5s][%-5s][%05s][%.2s][%5.2s]", "hi", "hi", "hi", "hello", "hello"),
    "[   hi][hi   ][000hi][he][   he]",
  );
  assert.equal(sprintf("%.2s", "héllo"), "hé");
  assert.equal(sprintf("[%6s]", "hé"), "[    hé]");
  assert.equal(
    sprintf("[%5q][%-8q][%.2q][%#q][%#q][%+q]",
      "hi", "hi", "hello", "hi", "a`b", "héllo"),
    '[ "hi"]["hi"    ]["he"][`hi`]["a`b"]["h\\u00e9llo"]',
  );
  assert.equal(sprintf("%#q", "a\tb"), "`a\tb`");
  assert.equal(sprintf("%+q", 0xe9), "'\\u00e9'");
  assert.equal(sprintf("%05q", "hi"), '0"hi"');
  assert.equal(sprintf("[%10T][%-10T][%.2T][%08T]", "hi", "hi", "hi", "hi"),
    "[    string][string    ][st][00string]");
  assert.equal(sprintf("[%5%][%-5%]"), "[%][%]");
});

test("%v width and precision propagate into composites", () => {
  assert.equal(sprintf("%.3v", [1, 2, 3]), "[001 002 003]");
  assert.equal(sprintf("%.3v", { hello: 42 }), "map[hel:042]");
  assert.equal(sprintf("%08v", [1, 2]), "[00000001 00000002]");
  assert.equal(sprintf("%-8v", [1, 2]), "[1        2       ]");
  assert.equal(sprintf("%.2v", 123.456), "1.2e+02");
  assert.equal(sprintf("%8.3v", 123.456), "     123");
  assert.equal(sprintf("%08v", -42), "-0000042");
  assert.equal(sprintf("%+08v", 42), "00000042");
  assert.equal(sprintf("% v", [42, -1]), "[ 42 -1]");
  assert.equal(sprintf("%8v", null), "   <nil>");
  assert.equal(sprintf("%.2v", true), "true");
});

test("explicit indexes and star width/precision", () => {
  assert.equal(sprintf("%[2]d %[1]d %d", 10, 20, 30), "20 10 20");
  assert.equal(sprintf("%[1]d %d", 10, 20), "10 20");
  assert.equal(sprintf("%[2]s %[1]s %% %s", "a", "b", "c"), "b a % b");
  assert.equal(sprintf("%[2]d", 10, 20, 30), "20"); // no EXTRA when reordered
  assert.equal(sprintf("%[1]d %[1]d", 7, 8), "7 7");
  assert.equal(sprintf("%*d|%-*d|%.*s", 5, 42, 5, 42, 2, "hello"),
    "   42|42   |he");
  assert.equal(sprintf("%[2]*[1]d", 42, 5), "   42");
  assert.equal(sprintf("%[3]*[1]d", 42, 5, 8), "      42");
  assert.equal(sprintf("%*d", -5, 42), "42   ");
  assert.equal(sprintf("%*d", "x", 42), "%!(BADWIDTH)42");
  assert.equal(sprintf("%.*d", "x", 42), "%!(BADPREC)42");
  assert.equal(sprintf("%.*s", -1, "hello"), "%!(BADPREC)hello");
  assert.equal(sprintf("%*d", 5), "%!d(MISSING)");
  for (const bad of ["%[3]d", "%[0]d", "%[]d", "%[x]d", "%[2]5d"]) {
    assert.equal(sprintf(bad, 10, 20), "%!d(BADINDEX)", bad);
  }
  assert.equal(sprintf("%5", 42), "%!(NOVERB)%!(EXTRA int=42)");
  assert.equal(sprintf("%5z|%-5z|%05z|%.2z", 42, 42, 42, "hello"),
    "%!z(int=   42)|%!z(int=42   )|%!z(int=00042)|%!z(string=he)");
  assert.equal(sprintf("%s|%q", null, null), "%!s(<nil>)|%!q(<nil>)");
});

test("Errorf wraps %w operands as causes", () => {
  const sentinel = new PortError("boom", { code: "ErrBoom" });
  const wrapped = errorf("wrap: %w", sentinel);
  assert.equal(wrapped.message, "wrap: boom");
  assert.equal(errorsIs(wrapped, sentinel), true);
  const other = new Error("b");
  const multi = errorf("%w and %w", sentinel, other);
  assert.equal(multi.message, "boom and b");
  assert.deepEqual(multi.causes, [sentinel, other]);
  const dup = errorf("%w %w", sentinel, sentinel);
  assert.deepEqual(dup.causes, [sentinel, sentinel]);
  const bad = errorf("bad %w", "x");
  assert.equal(bad.message, "bad %!w(string=x)");
  assert.deepEqual(bad.causes, []);
  assert.equal(errorf("nil %w", null).message, "nil %!w(<nil>)");
  assert.equal(errorf("%5w|%-8w", sentinel, sentinel).message,
    " boom|boom    ");
  assert.equal(sprintf("%w", sentinel),
    "%!w(*errors.errorString=&{boom})");
  assert.equal(sprintf("%#v", wrapped),
    '&fmt.wrapError{msg:"wrap: boom", err:&errors.errorString{s:"boom"}}');
});

// Golden vectors below are measured against Go's fmt (tools/go/bin/go)
// for the stage5 S2 adversarial-review findings.

test("verbs recurse into composite elements, keys, and fields", () => {
  assert.equal(sprintf("%s", ["a", "b"]), "[a b]");
  assert.equal(sprintf("%d", [1, 2]), "[1 2]");
  assert.equal(sprintf("%q", ["a", "b"]), '["a" "b"]');
  assert.equal(sprintf("%z", { a: 1 }), "map[%!z(string=a):%!z(int=1)]");
  assert.equal(sprintf("%s", { a: "x" }), "map[a:x]");
  assert.equal(sprintf("%d", { a: 1 }), "map[%!d(string=a):1]");
  assert.equal(sprintf("%q", { a: "x" }), 'map["a":"x"]');
  const p = new Point(1, 2, "a");
  assert.equal(sprintf("%s", p), "{%!s(int=1) %!s(int=2) a}");
  assert.equal(sprintf("%d", p), "{1 2 %!d(string=a)}");
  assert.equal(sprintf("%q", p), "{'\\x01' '\\x02' \"a\"}");
  assert.equal(sprintf("%s", [1, 2]), "[%!s(int=1) %!s(int=2)]");
  assert.equal(sprintf("%d", ["a", "b"]), "[%!d(string=a) %!d(string=b)]");
  assert.equal(sprintf("%q", [97, 98]), "['a' 'b']");
  assert.equal(sprintf("%z", [1, 2]), "[%!z(int=1) %!z(int=2)]");
  assert.equal(sprintf("%s", [["a"], ["b", "c"]]), "[[a] [b c]]");
  assert.equal(sprintf("%d", new Uint8Array([1, 2])), "[1 2]");
  assert.equal(sprintf("%z", new Uint8Array([1, 2])),
    "[%!z(uint8=1) %!z(uint8=2)]");
  assert.equal(sprintf("%q", [new Uint8Array([0x68, 0x69])]), '["hi"]');
  assert.equal(sprintf("%5s", ["a", "bb"]), "[    a    bb]");
  assert.equal(sprintf("%.1s", ["abc", "de"]), "[a d]");
  assert.equal(sprintf("%+d", [1, -2]), "[+1 -2]");
  assert.equal(sprintf("%#q", ["a", "b"]), "[`a` `b`]");
  assert.equal(sprintf("%s", [new Error("boom")]), "[boom]");
  assert.equal(sprintf("%q", [new Error("boom")]), '["boom"]');
  assert.equal(sprintf("%s", [null, "a"]), "[<nil> a]");
  assert.equal(sprintf("%d", [null, 1]), "[<nil> 1]");
  assert.equal(sprintf("%q", [null]), "[<nil>]");
  assert.equal(sprintf("%5s", [null]), "[<nil>]");
  assert.equal(sprintf("%d", new Error("boom")), "&{%!d(string=boom)}");
  assert.equal(sprintf("%z", [new Error("boom")]),
    "[%!z(*errors.errorString=&{boom})]");
});

test("% .[n]verb grammar: precision index positions", () => {
  assert.equal(sprintf("%.[2]d", 10, 20), "20");
  assert.equal(sprintf("%.[1]d|%d", 10, 20, 30), "10|20");
  assert.equal(sprintf("%5.[2]d|%d", 10, 42, 9), "   42|9");
  assert.equal(sprintf("%[2].3d|%d", 10, 20, 30), "%!d(BADINDEX)|20");
  assert.equal(sprintf("%[1].[2]*s", "hello", 2), "%!s(BADINDEX)");
  assert.equal(sprintf("%[3].*d|%d", 10, 2, 42, 7), "%!d(BADINDEX)|7");
  assert.equal(sprintf("%[1].*s|%s", "hello", 2, "x"),
    "%!(BADPREC)%!s(BADINDEX)|%!s(int=2)");
  assert.equal(sprintf("%.*[2]d", 3, 42), "042");
  assert.equal(sprintf("%[2]*.[3]d|%d", 42, 5, 7, 9), "    7|9");
  assert.equal(sprintf("%.[2]*s|%s", "hello", 2, "x"), "x|%!s(MISSING)");
  assert.equal(sprintf("%.[2]*[1]s|%s", "hello", 2, "x"), "he|%!s(int=2)");
  assert.equal(sprintf("%.[9]d|%d", 10, 20), "%!d(BADINDEX)|10");
  assert.equal(sprintf("%[9]*d|%d|%d", 10, 20, 30), "%!d(BADINDEX)|20|30");
  assert.equal(sprintf("%.[2]5d|%d", 10, 20, 30), "00020|30");
});

test("%q of an error quotes its message", () => {
  assert.equal(sprintf("%q", new Error("boom")), '"boom"');
  assert.equal(sprintf("%#q", new Error("boom")), "`boom`");
  assert.equal(sprintf("%.2q", new Error("boom")), '"bo"');
  assert.equal(sprintf("%+q", new Error("héllo")), '"h\\u00e9llo"');
  assert.equal(sprintf("%5q", new Error("hi")), ' "hi"');
  assert.equal(sprintf("%#q", new Error("a`b")), '"a`b"');
});

test("%q of []byte escapes invalid UTF-8 as \\xNN", () => {
  const invalid = new Uint8Array([0xff, 0xfe, 0x61]);
  assert.equal(sprintf("%q", invalid), '"\\xff\\xfea"');
  assert.equal(sprintf("%.2q", invalid), '"\\xff\\xfe"');
  assert.equal(sprintf("%.1q", invalid), '"\\xff"');
  assert.equal(sprintf("%#q", new Uint8Array([0xff, 0x61])), '"\\xffa"');
  const eacute = new TextEncoder().encode("éllo");
  assert.equal(sprintf("%.1q", eacute), '"é"');
  assert.equal(sprintf("%.2q", eacute), '"él"');
  assert.equal(sprintf("%+q", new TextEncoder().encode("hé")), '"h\\u00e9"');
  assert.equal(sprintf("%q", new Uint8Array([0x00, 0x1f, 0x7f])),
    '"\\x00\\x1f\\x7f"');
});

test("map keys sort bytewise over UTF-8", () => {
  const m = { "\u{10000}": 1, "\ue000": 2, z: 3 };
  assert.equal(sprintf("%v", m), "map[z:3 \ue000:2 \u{10000}:1]");
  assert.equal(sprintf("%#v", { "\u{10000}": 1, "\ue000": 2 }),
    'map[string]int{"\\ue000":2, "\u{10000}":1}');
});

test("%#v width and precision reach map keys and []byte elements", () => {
  assert.equal(sprintf("%#8v", { a: 1 }), 'map[string]int{     "a":       1}');
  assert.equal(sprintf("%#.3v", { hello: 42 }), 'map[string]int{"hel":042}');
  assert.equal(sprintf("%#5v", new Uint8Array([1, 255])),
    "[]byte{  0x1,  0xff}");
  assert.equal(sprintf("%#.3v", new Uint8Array([1, 255])),
    "[]byte{0x001, 0x0ff}");
  assert.equal(sprintf("%#08v", new Uint8Array([1, 255])),
    "[]byte{0x00000001, 0x000000ff}");
  assert.equal(sprintf("%#08.3v", new Uint8Array([1, 255])),
    "[]byte{   0x001,    0x0ff}");
  assert.equal(sprintf("%#.0v", new Uint8Array([0, 1])), "[]byte{, 0x1}");
  assert.equal(sprintf("%#10v", new Error("boom")),
    '&errors.errorString{s:    "boom"}');
  assert.equal(sprintf("%#.2v", new Error("boom")),
    '&errors.errorString{s:"bo"}');
  // A nested []byte is []uint8 in Go's %#v, the alias is top-level only.
  assert.equal(sprintf("%#v", [new Uint8Array([1, 2])]),
    "[][]uint8{[]uint8{0x1, 0x2}}");
});

class PathError extends PortError {
  path: string;
  code2: number;
  constructor(path: string, code2: number) {
    super("my: " + path);
    this.path = path;
    this.code2 = code2;
  }
}

test("EXTRA nil, %T inference matches %#v, wrap and typed error names", () => {
  assert.equal(sprintf("%d", 1, null), "1%!(EXTRA <nil>)");
  assert.equal(sprintf("x", null, null), "x%!(EXTRA <nil>, <nil>)");
  assert.equal(sprintf("x", [1, 2]), "x%!(EXTRA []int=[1 2])");
  assert.equal(sprintf("%T", [1, 2]), "[]int");
  assert.equal(sprintf("%T", []), "[]interface {}");
  assert.equal(sprintf("%T", { a: 1 }), "map[string]int");
  assert.equal(sprintf("%T", {}), "map[string]interface {}");
  assert.equal(sprintf("%T", [[1]]), "[][]int");
  assert.equal(sprintf("%T", [{ a: 1 }]), "[]map[string]int");
  assert.equal(sprintf("%T", { a: [1] }), "map[string][]int");
  assert.equal(sprintf("%T", [new Uint8Array([1])]), "[][]uint8");
  assert.equal(sprintf("%T", [1, "a"]), "[]interface {}");
  const wrapped = errorf("w: %w", new Error("boom"));
  assert.equal(sprintf("%T", wrapped), "*fmt.wrapError");
  const multi = errorf("%w %w", new Error("a"), new Error("b"));
  assert.equal(sprintf("%T", multi), "*fmt.wrapErrors");
  assert.equal(sprintf("%#v", multi),
    '&fmt.wrapErrors{msg:"a b", errs:[]error{' +
      '&errors.errorString{s:"a"}, &errors.errorString{s:"b"}}}');
  const badWrap = errorf("bad %w", "x");
  assert.equal(sprintf("%T", badWrap), "*fmt.wrapError");
  assert.equal(sprintf("%#v", badWrap),
    '&fmt.wrapError{msg:"bad %!w(string=x)", err:error(nil)}');
  const typed = new PathError("p", 3);
  assert.equal(sprintf("%T", typed), "*PathError");
  assert.equal(sprintf("%#v", typed), '&PathError{path:"p", code2:3}');
  assert.equal(sprintf("%v", typed), "my: p");
  assert.equal(sprintf("%d", typed), "&{%!d(string=p) 3}");
});

test("%[n]% leaves the next implicit operand at args[n-1]", () => {
  assert.equal(sprintf("%[2]%|%d", 10, 20, 30), "%|20");
  assert.equal(sprintf("%[1]%|%d", 10, 20), "%|10");
  assert.equal(sprintf("%[3]%|%d", 10, 20, 30, 40), "%|30");
  assert.equal(sprintf("%[9]%|%d", 10, 20), "%|10");
  assert.equal(sprintf("%d|%[9]%|%d", 10, 20, 30), "10|%|20");
  assert.equal(sprintf("%[2]%", 10, 20, 30), "%");
});

test("bad-verb and sharp/plus/space flag handling", () => {
  assert.equal(sprintf("%+s", 42), "%!s(int=+42)");
  assert.equal(sprintf("%+z", 1.5), "%!z(float64=+1.5)");
  assert.equal(sprintf("%#d", "hi"), "%!d(string=hi)");
  assert.equal(sprintf("%#z", "hi"), "%!z(string=hi)");
  assert.equal(sprintf("%#s", 42), "%!s(int=42)");
  assert.equal(sprintf("%#08.3v", 42), "     042");
  assert.equal(sprintf("%#08v", 42), "00000042");
  assert.equal(sprintf("%#08v", "hi"), '0000"hi"');
  assert.equal(sprintf("%# v", 42), " 42");
  assert.equal(sprintf("%# v", "hi"), '"hi"');
  assert.equal(sprintf("%# v", [1, 2]), "[]int{ 1,  2}");
  assert.equal(sprintf("%+v", 42), "42");
  assert.equal(sprintf("%8w", new Error("boom")),
    "%!w(*errors.errorString=&{    boom})");
  assert.equal(sprintf("%-8w", new Error("boom")),
    "%!w(*errors.errorString=&{boom    })");
  assert.equal(sprintf("%#w", new Error("boom")),
    '%!w(*errors.errorString=&errors.errorString{s:"boom"})');
  assert.equal(sprintf("%+w", new Error("boom")),
    "%!w(*errors.errorString=&{s:boom})");
  assert.equal(sprintf("%#w", "x"), '%!w(string="x")');
  assert.equal(errorf("%8w", new Error("boom")).message, "    boom");
  const sharpWrap = errorf("%#w", new Error("boom"));
  assert.equal(sharpWrap.message,
    '&%!w(errors.errorString=errors.errorString{s:"boom"})');
  assert.equal(errorsIs(sharpWrap, sharpWrap.causes[0]), true);
  assert.equal(sprintf("%T", sharpWrap), "*fmt.wrapError");
  assert.equal(errorf("%#8w", new Error("boom")).message,
    '&%!w(errors.errorString=errors.errorString{s:  "boom"})');
  assert.equal(errorf("%#+w", new PathError("p", 3)).message,
    '&%!w(PathError=PathError{path:"p", code2:3})');
});
