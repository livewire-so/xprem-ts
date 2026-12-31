import assert from "node:assert/strict";
import { test } from "node:test";
import {
  urlString,
  parseUrl,
  pathEscape,
  pathUnescape,
  queryEscape,
  queryUnescape,
} from "./net_url.ts";

test("parse and String round-trip a full URL", () => {
  const raw = "https://user:pass@example.com:8080/a/b?x=1&y=2#frag";
  const url = parseUrl(raw);
  assert.equal(url.scheme, "https");
  assert.equal(url.user, "user:pass");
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
