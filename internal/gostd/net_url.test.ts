import assert from "node:assert/strict";
import { test } from "node:test";
import {
  urlString,
  parseUrl,
  pathEscape,
  pathUnescape,
  parseQuery,
  queryEscape,
  queryUnescape,
} from "./net_url.ts";

test("parse and String round-trip a full URL", () => {
  const raw = "https://user:pass@example.com:8080/a/b?x=1&y=2#frag";
  const url = parseUrl(raw);
  assert.equal(url.scheme, "https");
  assert.deepEqual(url.user, { username: "user", password: "pass" });
  assert.equal(url.host, "example.com:8080");
  assert.equal(url.path, "/a/b");
  assert.equal(url.rawQuery, "x=1&y=2");
  assert.equal(url.fragment, "frag");
  assert.equal(urlString(url), raw);
});

test("scheme lowercased, opaque, scheme-relative, relative", () => {
  assert.equal(parseUrl("HTTPS://Example.COM/").scheme, "https");
  assert.equal(urlString(parseUrl("HTTPS://Example.COM/")), "https://Example.COM/");
  const opaque = parseUrl("mailto:someone@example.com?subject=hi");
  assert.equal(opaque.opaque, "someone@example.com");
  assert.equal(opaque.rawQuery, "subject=hi");
  assert.equal(urlString(opaque), "mailto:someone@example.com?subject=hi");
  const rel = parseUrl("//example.com/path");
  assert.equal(rel.host, "example.com");
  assert.equal(urlString(rel), "//example.com/path");
  assert.equal(parseUrl("a/b?x=1").path, "a/b");
  assert.equal(parseUrl("./a:b").path, "./a:b");
});

test("force query and fragment re-encoding", () => {
  const forced = parseUrl("https://example.com/path?");
  assert.equal(forced.forceQuery, true);
  assert.equal(urlString(forced), "https://example.com/path?");
  // '?' and '/' stay literal in a fragment.
  assert.equal(
    urlString(parseUrl("https://example.com/p#frag?x/y")),
    "https://example.com/p#frag?x/y",
  );
});

test("encoded path hint survives (%2F is not a separator)", () => {
  const url = parseUrl("https://example.com/a%2fb");
  assert.equal(url.path, "/a/b");
  assert.equal(url.rawPath, "/a%2fb");
  assert.equal(urlString(url), "https://example.com/a%2fb");
  const spaced = parseUrl("https://example.com/a%20b");
  assert.equal(spaced.path, "/a b");
  assert.equal(urlString(spaced), "https://example.com/a%20b");
});

test("IPv6 host with port", () => {
  const url = parseUrl("http://[::1]:8080/x");
  assert.equal(url.host, "[::1]:8080");
  assert.equal(urlString(url), "http://[::1]:8080/x");
});

test("parse errors carry Go shapes", () => {
  assert.throws(() => parseUrl(":foo"), /missing protocol scheme/);
  assert.throws(
    () => parseUrl("https://example.com:abc/"),
    /invalid port ":abc" after host/,
  );
  assert.throws(
    () => parseUrl("https://example.com/%zz"),
    /invalid URL escape "%zz"/,
  );
  assert.throws(
    () => parseUrl("https://example.com/\x01"),
    /invalid control character in URL/,
  );
  assert.throws(() => parseUrl("http://[::1/x"), /missing '\]' in host/);
});

test("the three escapes are distinct", () => {
  assert.equal(queryEscape("a b+c/d"), "a+b%2Bc%2Fd");
  assert.equal(pathEscape("a b/c;d,e?f"), "a%20b%2Fc%3Bd%2Ce%3Ff");
  assert.equal(queryUnescape("a+b%2Bc"), "a b+c");
  assert.equal(pathUnescape("a+b%20c"), "a+b c");
  assert.throws(() => queryUnescape("%zz"), /invalid URL escape/);
});


test("colon in first relative segment is an error, scheme is not", () => {
  assert.throws(
    () => parseUrl("1a:b"),
    /first path segment in URL cannot contain colon "1a"/,
  );
  assert.throws(() => parseUrl("a_b:c"), /cannot contain colon "a_b"/);
  assert.equal(parseUrl("a:b").opaque, "b");
  assert.equal(parseUrl("./a:b").path, "./a:b");
  assert.equal(parseUrl("a/b:c").path, "a/b:c");
});

test("RawFragment preserved when it differs from default encoding", () => {
  const url = parseUrl("https://example.com/p#fr%61g");
  assert.equal(url.fragment, "frag");
  assert.equal(url.rawFragment, "fr%61g");
  assert.equal(urlString(url), "https://example.com/p#fr%61g");
  const plain = parseUrl("https://example.com/p#frag");
  assert.equal(plain.rawFragment, "");
  assert.equal(urlString(plain), "https://example.com/p#frag");
});

test("userinfo decodes and re-encodes, password presence kept", () => {
  const url = parseUrl("http://u%3Ap:p%40ss@example.com/");
  assert.deepEqual(url.user, { username: "u:p", password: "p@ss" });
  assert.equal(urlString(url), "http://u%3Ap:p%40ss@example.com/");
  const noPass = parseUrl("http://user@example.com/");
  assert.deepEqual(noPass.user, { username: "user", password: null });
  assert.equal(urlString(noPass), "http://user@example.com/");
  const emptyPass = parseUrl("http://user:@example.com/");
  assert.deepEqual(emptyPass.user, { username: "user", password: "" });
  assert.equal(urlString(emptyPass), "http://user:@example.com/");
});

test("host percent-decodes; decoded structural char rejected", () => {
  const url = parseUrl("http://ho%73t:8080/p");
  assert.equal(url.host, "host:8080");
  assert.equal(urlString(url), "http://host:8080/p");
  assert.throws(
    () => parseUrl("http://ho%2Fst/"),
    /invalid character in host name/,
  );
  // IPv6 zone escape stays encoded in Host, as Go keeps it.
  assert.equal(parseUrl("http://[fe80::1%25eth0]/").host, "[fe80::1%25eth0]");
});

// Golden vectors from Go url.ParseQuery (run against the Go
// toolchain, not derived by hand).
test("parseQuery collects repeated keys and bare keys", () => {
  const cases: Array<[string, Array<[string, string[]]>]> = [
    ["", []],
    ["a=1&b=2", [["a", ["1"]], ["b", ["2"]]]],
    ["a=1&a=2&a=3", [["a", ["1", "2", "3"]]]],
    ["a", [["a", [""]]]],
    ["a=", [["a", [""]]]],
    ["=v", [["", ["v"]]]],
    ["a=b=c", [["a", ["b=c"]]]],
    ["a=1&&b=2", [["a", ["1"]], ["b", ["2"]]]],
    ["&", []],
    ["a=1&", [["a", ["1"]]]],
    ["a=hello+world", [["a", ["hello world"]]]],
    ["a=%2B", [["a", ["+"]]]],
    ["a=%41+%42", [["a", ["A B"]]]],
    ["a=1%3Bb=2", [["a", ["1;b=2"]]]],
    ["k=%e2%82%ac", [["k", ["€"]]]],
    ["%3D=v", [["=", ["v"]]]],
  ];
  for (const [query, expected] of cases) {
    const { values, error } = parseQuery(query);
    assert.equal(error, null, query);
    assert.deepEqual([...values], expected, query);
  }
});

test("parseQuery keeps valid pairs beside the error, as Go does", () => {
  const cases: Array<[string, Array<[string, string[]]>, string]> = [
    ["a=%zz", [], 'invalid URL escape "%zz"'],
    ["%zz=1", [], 'invalid URL escape "%zz"'],
    ["a=%2", [], 'invalid URL escape "%2"'],
    ["a=%", [], 'invalid URL escape "%"'],
    ["a=1;b=2", [], "invalid semicolon separator in query"],
    [";", [], "invalid semicolon separator in query"],
    ["a;b=1", [], "invalid semicolon separator in query"],
    [
      "x=1&y=%zz&z=3",
      [["x", ["1"]], ["z", ["3"]]],
      'invalid URL escape "%zz"',
    ],
    ["x=%zz&y=2", [["y", ["2"]]], 'invalid URL escape "%zz"'],
    [
      "a=1;b=2&c=3",
      [["c", ["3"]]],
      "invalid semicolon separator in query",
    ],
    ["a=1&a=%zz", [["a", ["1"]]], 'invalid URL escape "%zz"'],
    // A semicolon error replaces an earlier escape error; a later
    // escape error does not replace an earlier one.
    ["a=%zz;b=1", [], "invalid semicolon separator in query"],
    ["a;b=1&c=%zz", [], "invalid semicolon separator in query"],
    ["a=%zz&b=%yy", [], 'invalid URL escape "%zz"'],
  ];
  for (const [query, expected, message] of cases) {
    const { values, error } = parseQuery(query);
    assert.deepEqual([...values], expected, query);
    assert.equal(error?.message, message, query);
  }
});
