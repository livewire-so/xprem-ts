import assert from "node:assert/strict";
import { test } from "node:test";
import { compileRegexp, mustCompileRegexp } from "./regexp.ts";
import { utf8Bytes } from "./strings.ts";

// The five production patterns, copied from the MIT Go sources;
// expected results produced by running Go regexp on them.
const gcpSecretVersionName = mustCompileRegexp(
  "^projects/[a-z0-9-]+/secrets/[A-Za-z0-9_-]+/versions/([0-9]+|latest)$",
);
const historyAssetKeyPattern = mustCompileRegexp("[^a-zA-Z0-9._-]");
const manifestKeyPattern = mustCompileRegexp("^[0-9a-f]{32}$");
const peerAddressPattern = mustCompileRegexp(
  "(?:\\[[0-9A-Fa-f:.]+(?:%[^\\]\\s]+)?\\]|(?:\\d+\\.){3}\\d+):\\d+",
);
const awsSecretID = mustCompileRegexp("^[A-Za-z0-9/_+=.@:-]{1,600}$");

test("GCP secret version name pattern", () => {
  assert.equal(
    gcpSecretVersionName.matchString(
      "projects/my-proj1/secrets/My_Secret-1/versions/latest",
    ),
    true,
  );
  assert.equal(
    gcpSecretVersionName.matchString("projects/My/secrets/x/versions/1"),
    false,
  );
  assert.deepEqual(
    gcpSecretVersionName.findStringSubmatch(
      "projects/p/secrets/s/versions/42",
    ),
    ["projects/p/secrets/s/versions/42", "42"],
  );
});

test("history asset key pattern strips non-ASCII runes whole", () => {
  assert.equal(
    historyAssetKeyPattern.replaceAllString("a b/c:dé_e.f-g", ""),
    "abcd_e.f-g",
  );
  assert.equal(historyAssetKeyPattern.replaceAllString("é", "X"), "X");
  // Astral rune is one match, not two surrogate halves.
  assert.equal(historyAssetKeyPattern.replaceAllString("\u{10000}", "X"), "X");
});

test("manifest key pattern", () => {
  assert.equal(
    manifestKeyPattern.matchString("0123456789abcdef0123456789abcdef"),
    true,
  );
  assert.equal(
    manifestKeyPattern.matchString("0123456789ABCDEF0123456789abcdef"),
    false,
  );
  assert.equal(manifestKeyPattern.matchString("abc"), false);
});

test("peer address redaction pattern, string and bytes", () => {
  assert.equal(
    peerAddressPattern.replaceAllString(
      "from 1.2.3.4:8080 and [fe80::1%eth0]:443 v1.2.3.4 x",
      "REDACTED",
    ),
    "from REDACTED and REDACTED v1.2.3.4 x",
  );
  assert.equal(
    peerAddressPattern.replaceAllString("[::1]:80", "[REDACTED]"),
    "[REDACTED]",
  );
  const redacted = peerAddressPattern.replaceAll(
    utf8Bytes("peer 10.0.0.1:9000 ok"),
    utf8Bytes("REDACTED"),
  );
  assert.equal(new TextDecoder().decode(redacted), "peer REDACTED ok");
});

test("AWS secret id pattern", () => {
  assert.equal(awsSecretID.matchString("a/b_c+d=e.f@g:h-i"), true);
  assert.equal(awsSecretID.matchString("has space"), false);
  assert.equal(awsSecretID.matchString(""), false);
});

test("RE2 class semantics: \\s excludes \\v, \\d ASCII, dot excludes only \\n", () => {
  assert.equal(mustCompileRegexp("\\s").matchString("\v"), false);
  assert.equal(mustCompileRegexp("\\s").matchString("\f"), true);
  assert.equal(mustCompileRegexp("\\s").matchString("\u00a0"), false);
  assert.equal(mustCompileRegexp("\\d").matchString("٥"), false);
  assert.equal(mustCompileRegexp("a.c").matchString("a\rc"), true);
  assert.equal(mustCompileRegexp("a.c").matchString("a\nc"), false);
  assert.equal(mustCompileRegexp("(?s)a.c").matchString("a\nc"), true);
  assert.equal(mustCompileRegexp(".").findString("\u{10000}"), "\u{10000}");
  // (?i) with \w must not admit Kelvin sign / long s.
  assert.equal(mustCompileRegexp("(?i)\\w").matchString("\u212a"), false);
  assert.equal(mustCompileRegexp("(?i)\\w").matchString("\u017f"), false);
  assert.equal(mustCompileRegexp("(?i)k").matchString("\u212a"), true);
});

test("anchors and multiline follow RE2", () => {
  assert.equal(mustCompileRegexp("^b").matchString("a\nb"), false);
  assert.equal(mustCompileRegexp("(?m)^b").matchString("a\nb"), true);
  assert.equal(mustCompileRegexp("a$").matchString("a\n"), false);
  assert.equal(mustCompileRegexp("(?m)a$").matchString("a\n"), true);
});

test("Go Expand replacement rules", () => {
  const re = mustCompileRegexp("(a)(b)?");
  assert.equal(re.replaceAllString("a", "$1-$2"), "a-");
  assert.equal(re.replaceAllString("a", "$$"), "$");
  assert.equal(re.replaceAllString("a", "$0"), "a");
  assert.equal(re.replaceAllString("a", "${1}x"), "ax");
  assert.equal(re.replaceAllString("a", "$1x"), "");
  assert.equal(re.replaceAllString("a", "$"), "$");
  assert.equal(re.replaceAllString("a", "$x"), "");
  const named = mustCompileRegexp("(?P<name>a)");
  assert.equal(named.replaceAllString("a", "$name/${name}"), "a/a");
});

test("unsupported constructs fail loud", () => {
  assert.throws(() => compileRegexp("(a)\\1"), /unsupported construct/);
  assert.throws(() => compileRegexp("a(?=b)"), /unsupported construct/);
  assert.throws(() => compileRegexp("\\Aa"), /unsupported construct/);
  assert.throws(() => compileRegexp("a{2,1}"), {
    message: "error parsing regexp: invalid repeat count: `{2,1}`",
  });
});
