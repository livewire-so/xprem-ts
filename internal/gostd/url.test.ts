import assert from "node:assert/strict";
import { test } from "node:test";
import {
  goUrlString,
  parseGoUrl,
  urlPathEscape,
  urlPathUnescape,
  urlQueryEscape,
  urlQueryUnescape,
} from "./url.ts";

test("parse and String round-trip a full URL", () => {
  const raw = "https://user:pass@example.com:8080/a/b?x=1&y=2#frag";
  const url = parseGoUrl(raw);
  assert.equal(url.scheme, "https");
  assert.equal(url.user, "user:pass");
  assert.equal(url.host, "example.com:8080");
  assert.equal(url.path, "/a/b");
  assert.equal(url.rawQuery, "x=1&y=2");
  assert.equal(url.fragment, "frag");
  assert.equal(goUrlString(url), raw);
});

test("scheme lowercased, opaque, scheme-relative, relative", () => {
  assert.equal(parseGoUrl("HTTPS://Example.COM/").scheme, "https");
  assert.equal(goUrlString(parseGoUrl("HTTPS://Example.COM/")), "https://Example.COM/");
  const opaque = parseGoUrl("mailto:someone@example.com?subject=hi");
  assert.equal(opaque.opaque, "someone@example.com");
  assert.equal(opaque.rawQuery, "subject=hi");
  assert.equal(goUrlString(opaque), "mailto:someone@example.com?subject=hi");
  const rel = parseGoUrl("//example.com/path");
  assert.equal(rel.host, "example.com");
  assert.equal(goUrlString(rel), "//example.com/path");
  assert.equal(parseGoUrl("a/b?x=1").path, "a/b");
  assert.equal(parseGoUrl("./a:b").path, "./a:b");
});

test("force query and fragment re-encoding", () => {
  const forced = parseGoUrl("https://example.com/path?");
  assert.equal(forced.forceQuery, true);
  assert.equal(goUrlString(forced), "https://example.com/path?");
  // '?' and '/' stay literal in a fragment.
  assert.equal(
    goUrlString(parseGoUrl("https://example.com/p#frag?x/y")),
    "https://example.com/p#frag?x/y",
  );
});

test("encoded path hint survives (%2F is not a separator)", () => {
  const url = parseGoUrl("https://example.com/a%2fb");
  assert.equal(url.path, "/a/b");
  assert.equal(url.rawPath, "/a%2fb");
  assert.equal(goUrlString(url), "https://example.com/a%2fb");
  const spaced = parseGoUrl("https://example.com/a%20b");
  assert.equal(spaced.path, "/a b");
  assert.equal(goUrlString(spaced), "https://example.com/a%20b");
});

test("IPv6 host with port", () => {
  const url = parseGoUrl("http://[::1]:8080/x");
  assert.equal(url.host, "[::1]:8080");
  assert.equal(goUrlString(url), "http://[::1]:8080/x");
});

test("parse errors carry Go shapes", () => {
  assert.throws(() => parseGoUrl(":foo"), /missing protocol scheme/);
  assert.throws(
    () => parseGoUrl("https://example.com:abc/"),
    /invalid port ":abc" after host/,
  );
  assert.throws(
    () => parseGoUrl("https://example.com/%zz"),
    /invalid URL escape "%zz"/,
  );
  assert.throws(
    () => parseGoUrl("https://example.com/\x01"),
    /invalid control character in URL/,
  );
  assert.throws(() => parseGoUrl("http://[::1/x"), /missing '\]' in host/);
});

test("the three escapes are distinct", () => {
  assert.equal(urlQueryEscape("a b+c/d"), "a+b%2Bc%2Fd");
  assert.equal(urlPathEscape("a b/c;d,e?f"), "a%20b%2Fc%3Bd%2Ce%3Ff");
  assert.equal(urlQueryUnescape("a+b%2Bc"), "a b+c");
  assert.equal(urlPathUnescape("a+b%20c"), "a+b c");
  assert.throws(() => urlQueryUnescape("%zz"), /invalid URL escape/);
});
