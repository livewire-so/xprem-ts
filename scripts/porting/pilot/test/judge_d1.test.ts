// Judge tests for the D1 pilot shard: golden assertions derived from the
// Go originals and their existing tests (validation_test.go,
// metrics_test.go, update_feed_cursor_test.go, asset_mapping_test.go).
// Hand-derived where no Go test exists; no Go runtime was available in the
// pilot environment, so goldens are Go-semantics derivations, not captured
// Go output. See docs/porting/pilot/notes-d1.md.

import { test } from "node:test";
import assert from "node:assert/strict";

import { version } from "../src/internal/version/version.ts";
import { isValidUrl } from "../src/internal/helpers/url.ts";
import { stringInSlice, stringOrNil } from "../src/internal/helpers/string.ts";
import { normalizeTimestamp, normalizeTimestampToDuration } from "../src/internal/helpers/time.ts";
import {
  ValidationError, displayName, errorf, gitUrl, isValidationError, name,
  namePattern, numericId, rolloutPercentage,
} from "../src/internal/validation/validation.ts";
import {
  UpdateFeedCursor, decodeUpdateFeedCursor, encodeUpdateFeedCursor,
  marshalUpdateFeedCursor,
} from "../src/internal/types/update_feed_cursor.ts";
import {
  ChannelMapping, ExtraManifestData, FileMetadata, PlatformMetadata,
  PublishGroupsPage, RuntimeVersionWithStats, ShapedAsset, SourcemapIndex,
  Update, UpdateAssetMapping, UpdateFeedItem, UpdateItem, UpdateManifest,
  UpdateWithRollout, marshalChannelMapping, marshalExtraManifestData,
  marshalPublishGroupsPage, marshalRuntimeVersionWithStats,
  marshalSourcemapIndex, marshalUpdate, marshalUpdateFeedItem,
  marshalUpdateItem, marshalUpdateManifest, marshalUpdateWithRollout,
  parsePlatform,
} from "../src/internal/types/types.ts";
import {
  cleanupMetrics, initMetrics, prometheusHandler, resetMetricsForTest,
  trackActiveUser, trackAuthFailure, trackAuthThrottled, trackUpdateDownload,
  trackUpdateErrorUsers,
} from "../src/internal/metrics/metrics.ts";
import { joinErrors } from "../src/internal/types/errors.ts";
import {
  base64RawUrlEncode, goTimeEqual, goUtf8Bytes, parseGoTimeRFC3339Nano,
} from "../src/stubs/go_stdlib.ts";
import {
  Registry, getDefaultRegistry, setDefaultRegistryForTest,
} from "../src/stubs/prometheus.ts";
import {
  newMemorySetCacheForTest, setCacheForTest, setEnvForTest,
} from "../src/stubs/cache_config.ts";
import type { Cache } from "../src/stubs/cache_config.ts";

function throwsMessage(fn: () => unknown, message: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof Error);
    assert.equal(err.message, message);
    return true;
  });
}

// ------------------------------------------------------------------ version

test("version floor value", () => {
  assert.equal(version, "development");
});

// ------------------------------------------------------------------ helpers

test("isValidUrl golden table", () => {
  for (const ok of [
    "https://example.com", "http://example.com/path?q=1", "ftp://host",
    "https://user:pass@host", "https://host:8080", "http://[::1]:8080/",
    "a+b-c.d://host", "HTTPS://EXAMPLE.COM/Path",
  ]) {
    assert.equal(isValidUrl(ok), true, ok);
  }
  for (const bad of [
    "", "example.com", "/path", "//example.com/path", "https:///path",
    "https:example.com", "mailto:a@b.com", "://example.com",
    "https://exa mple.com", "https://example.com/%zz",
    "https://example.com:abc/", "1http://host",
  ]) {
    assert.equal(isValidUrl(bad), false, bad);
  }
});

test("string helpers", () => {
  assert.equal(stringInSlice("b", ["a", "b"]), true);
  assert.equal(stringInSlice("c", ["a", "b"]), false);
  assert.equal(stringInSlice("a", []), false);
  assert.equal(stringInSlice("a", null), false); // Go nil slice ranges empty
  assert.equal(stringOrNil(""), null);
  assert.equal(stringOrNil("x"), "x");
});

test("normalizeTimestamp threshold and truncation", () => {
  assert.equal(normalizeTimestamp(0n).unixNanos, 0n);
  assert.equal(normalizeTimestamp(1753876800000n).unixNanos, 1753876800000000000n);
  // At the threshold the value is still milliseconds; above it, packed.
  assert.equal(normalizeTimestamp(9999999999999n).unixNanos, 9999999999999000000n);
  assert.equal(normalizeTimestamp(10000000000000n).unixNanos, 1000000000000000000n);
  // Packed values truncate toward zero on the /10.
  assert.equal(normalizeTimestamp(17538768000009n).unixNanos, 1753876800000000000n);
  assert.equal(normalizeTimestamp(-1n).unixNanos, -1000000n);
  assert.equal(normalizeTimestampToDuration(1753876800000n), 1753876800000000000n);
  // Sub saturates at the int64 duration bound for absurd inputs.
  assert.equal(normalizeTimestampToDuration(9223372036854775807n), 9223372036854775807n);
});

// --------------------------------------------------------------- validation

test("validation name rules and exact messages", () => {
  for (const ok of ["staging", "branch-1", "feature_x", "1.0.0", "prod.eu", "a".repeat(128)]) {
    name("branchName", ok);
  }
  throwsMessage(
    () => name("branchName", "pr-*"),
    'branchName: must not contain "*", which is reserved as the wildcard of API key access rules',
  );
  throwsMessage(() => name("branchName", ""), "branchName: must not be empty");
  throwsMessage(() => name("branchName", "a".repeat(129)), "branchName: exceeds max length 128");
  throwsMessage(() => name("branchName", "feature/x"), "branchName: must not contain path separators");
  throwsMessage(() => name("branchName", "feature\\x"), "branchName: must not contain path separators");
  throwsMessage(() => name("branchName", "."), 'branchName: "." is reserved');
  throwsMessage(() => name("branchName", ".."), 'branchName: ".." is reserved');
  throwsMessage(() => name("branchName", "bad\x00name"), "branchName: must not contain null bytes");
  throwsMessage(() => name("branchName", "bad\x01name"), "branchName: must not contain control characters");
  throwsMessage(() => name("branchName", "bad\tname"), "branchName: must not contain control characters");
  // Length is bytes, not characters: 43 Korean syllables = 129 bytes.
  throwsMessage(() => name("branchName", "가".repeat(43)), "branchName: exceeds max length 128");
  name("branchName", "가".repeat(42));
  // unicode.IsControl covers Latin-1 controls (NEL) but not Cf format chars.
  throwsMessage(() => name("branchName", "bad\x85name"), "branchName: must not contain control characters");
  name("branchName", "bad\u200dname");
});

test("validation namePattern wildcard and wider cap", () => {
  for (const ok of ["staging", "*", "pr-*", "*-eu", "pr-*-eu", "a*b*c", "a".repeat(255)]) {
    namePattern("pattern", ok);
  }
  throwsMessage(() => namePattern("pattern", "a".repeat(256)), "pattern: exceeds max length 255");
  throwsMessage(() => namePattern("pattern", "feature/*"), "pattern: must not contain path separators");
  throwsMessage(() => namePattern("pattern", ".."), 'pattern: ".." is reserved');
});

test("validation displayName rules", () => {
  for (const ok of ["Production", "My App", "Café EU", "app (staging)", "tabbed\tname", "가".repeat(85)]) {
    displayName("name", ok);
  }
  throwsMessage(() => displayName("name", ""), "name: must not be empty");
  throwsMessage(() => displayName("name", "   "), "name: must not be empty");
  // Go TrimSpace trims NBSP (unicode.IsSpace), unlike a naive ASCII trim.
  throwsMessage(() => displayName("name", "\u00a0"), "name: must not be empty");
  throwsMessage(() => displayName("name", "a".repeat(256)), "name: exceeds max length 255");
  throwsMessage(() => displayName("name", "가".repeat(86)), "name: exceeds max length 255");
  throwsMessage(() => displayName("name", "line\nbreak"), "name: must not contain control characters");
  throwsMessage(() => displayName("name", "bad\x0bname"), "name: must not contain control characters");
  throwsMessage(() => displayName("name", "bad\x00name"), "name: must not contain null bytes");
});

test("validation gitUrl normalization and rejection", () => {
  assert.equal(gitUrl("gitUrl", "https://github.com/acme/mobile"), "https://github.com/acme/mobile");
  assert.equal(gitUrl("gitUrl", "https://gitlab.com/acme/mobile/"), "https://gitlab.com/acme/mobile");
  assert.equal(gitUrl("gitUrl", "https://bitbucket.org/acme/mobile.git"), "https://bitbucket.org/acme/mobile");
  assert.equal(gitUrl("gitUrl", "http://git.internal:8080/team/mobile"), "http://git.internal:8080/team/mobile");
  assert.equal(gitUrl("gitUrl", "   "), "");
  // Scheme is lowercased by url.Parse; host case is preserved.
  assert.equal(gitUrl("gitUrl", "HTTPS://GitHub.COM/Acme/Mobile.git/"), "https://GitHub.COM/Acme/Mobile");
  assert.equal(gitUrl("gitUrl", "https://github.com/acme/mobile.git.git"), "https://github.com/acme/mobile.git");
  assert.equal(gitUrl("gitUrl", "https://github.com/acme/mo%20bile.git"), "https://github.com/acme/mo%20bile");
  // A bare trailing # leaves Fragment empty in Go and is accepted.
  assert.equal(gitUrl("gitUrl", "https://github.com/acme/mobile#"), "https://github.com/acme/mobile");

  throwsMessage(() => gitUrl("gitUrl", "git@github.com:acme/mobile.git"), "gitUrl: must be a valid HTTP(S) repository URL");
  // file:// has an empty host, so Go's first check fires before the scheme check.
  throwsMessage(() => gitUrl("gitUrl", "file:///tmp/mobile"), "gitUrl: must be a valid HTTP(S) repository URL");
  throwsMessage(() => gitUrl("gitUrl", "ssh://git@github.com/acme/mobile"), "gitUrl: must use http or https");
  throwsMessage(() => gitUrl("gitUrl", "https:///acme/mobile"), "gitUrl: must be a valid HTTP(S) repository URL");
  throwsMessage(() => gitUrl("gitUrl", "https://github.com"), "gitUrl: must include a repository path");
  throwsMessage(() => gitUrl("gitUrl", "https://github.com/.git"), "gitUrl: must include a repository path");
  throwsMessage(() => gitUrl("gitUrl", "https://user:token@github.com/acme/mobile"), "gitUrl: must not contain credentials");
  throwsMessage(() => gitUrl("gitUrl", "https://@github.com/acme/mobile"), "gitUrl: must not contain credentials");
  throwsMessage(() => gitUrl("gitUrl", "https://github.com/acme/mobile?token=x"), "gitUrl: must not contain a query string or fragment");
  throwsMessage(() => gitUrl("gitUrl", "https://github.com/acme/mobile?"), "gitUrl: must not contain a query string or fragment");
  throwsMessage(() => gitUrl("gitUrl", "https://github.com/acme/mobile#readme"), "gitUrl: must not contain a query string or fragment");
  throwsMessage(() => gitUrl("gitUrl", "https://github.com/acme/mobile\nother"), "gitUrl: must not contain control characters");
  throwsMessage(
    () => gitUrl("gitUrl", "https://github.com/acme/" + "a".repeat(2048)),
    "gitUrl: exceeds max length 2048",
  );
});

test("validation numericId and rolloutPercentage", () => {
  for (const ok of ["1", "42", "9223372036854775807", "+5"]) numericId("apiKeyId", ok);
  throwsMessage(() => numericId("apiKeyId", ""), "apiKeyId: must not be empty");
  throwsMessage(() => numericId("apiKeyId", "branch-2-id"), "apiKeyId: must be a numeric id");
  throwsMessage(() => numericId("apiKeyId", "1.5"), "apiKeyId: must be a numeric id");
  throwsMessage(() => numericId("apiKeyId", "99999999999999999999999"), "apiKeyId: must be a numeric id");
  throwsMessage(() => numericId("apiKeyId", "9223372036854775808"), "apiKeyId: must be a numeric id");
  throwsMessage(() => numericId("apiKeyId", "0"), "apiKeyId: must be a positive id");
  throwsMessage(() => numericId("apiKeyId", "-0"), "apiKeyId: must be a positive id");
  throwsMessage(() => numericId("apiKeyId", "-5"), "apiKeyId: must be a positive id");

  assert.equal(rolloutPercentage("rolloutPercentage", "1"), 1n);
  assert.equal(rolloutPercentage("rolloutPercentage", "100"), 100n);
  assert.equal(rolloutPercentage("rolloutPercentage", "+50"), 50n);
  assert.equal(rolloutPercentage("rolloutPercentage", "050"), 50n);
  for (const bad of ["", "0", "-5", "101", "abc", "20.5", " 50", "50 "]) {
    throwsMessage(
      () => rolloutPercentage("rolloutPercentage", bad),
      "rolloutPercentage: must be an integer between 1 and 99",
    );
  }
});

test("validation error identity across wrapping", () => {
  const base = errorf("keysConfig", "mode is required");
  assert.equal(base.field, "keysConfig");
  // Go struct field Message holds the raw message (callers read it
  // directly); Error() adds the field. In TS, Error.message must be the
  // full Error() text, so the raw field needs its own name.
  assert.equal(base.message, "keysConfig: mode is required");
  assert.equal((base as { messageText?: string }).messageText, "mode is required");
  assert.ok(isValidationError(base));
  const wrapped = joinErrors(new Error("context"), base);
  assert.ok(wrapped !== null && isValidationError(wrapped));
  assert.equal(isValidationError(new Error("nope")), false);
  assert.equal(isValidationError(null), false);
  const noField = errorf("", "plain");
  assert.equal(noField.message, "plain");
  assert.ok(base instanceof ValidationError);
});

// ------------------------------------------------------------------- cursor

const cursorItem = () => new UpdateFeedItem({
  branchId: 7n,
  feedCreatedAt: parseGoTimeRFC3339Nano("2026-07-30T12:00:00Z"),
  updateId: "1753876800000",
});

test("cursor exact encoding", () => {
  assert.equal(
    encodeUpdateFeedCursor(cursorItem()),
    "eyJjcmVhdGVkQXQiOiIyMDI2LTA3LTMwVDEyOjAwOjAwWiIsImJyYW5jaElkIjo3LCJ1cGRhdGVJZCI6MTc1Mzg3NjgwMDAwMH0",
  );
  assert.equal(
    marshalUpdateFeedCursor(new UpdateFeedCursor({
      createdAt: parseGoTimeRFC3339Nano("2026-07-30T12:00:00.123456789Z"),
      branchId: 9007199254740993n,
      updateId: 1n,
    })),
    '{"createdAt":"2026-07-30T12:00:00.123456789Z","branchId":9007199254740993,"updateId":1}',
  );
});

test("cursor decode Go JSON semantics", () => {
  const enc = (s: string) => base64RawUrlEncode(goUtf8Bytes(s));
  // Case-insensitive field match, unknown fields ignored.
  const folded = decodeUpdateFeedCursor(enc('{"CreatedAt":"2026-07-30T12:00:00Z","BRANCHID":7,"UpdateId":9,"extra":[1,2]}'));
  assert.equal(folded?.branchId, 7n);
  assert.equal(folded?.updateId, 9n);
  // Exact tag wins over a folded duplicate, either order.
  assert.equal(decodeUpdateFeedCursor(enc('{"createdAt":"2026-07-30T12:00:00Z","branchId":7,"BRANCHID":8,"updateId":9}'))?.branchId, 7n);
  assert.equal(decodeUpdateFeedCursor(enc('{"createdAt":"2026-07-30T12:00:00Z","BRANCHID":8,"branchId":7,"updateId":9}'))?.branchId, 7n);
  // Duplicate scalar: last wins; a following null is a no-op.
  assert.equal(decodeUpdateFeedCursor(enc('{"createdAt":"2026-07-30T12:00:00Z","branchId":7,"branchId":8,"updateId":9}'))?.branchId, 8n);
  assert.equal(decodeUpdateFeedCursor(enc('{"createdAt":"2026-07-30T12:00:00Z","branchId":7,"branchId":null,"updateId":9}'))?.branchId, 7n);
  // Offset timestamps normalize to the same instant.
  const offset = decodeUpdateFeedCursor(enc('{"createdAt":"2026-07-30T21:00:00+09:00","branchId":7,"updateId":9}'));
  assert.ok(offset !== null && goTimeEqual(offset.createdAt, parseGoTimeRFC3339Nano("2026-07-30T12:00:00Z")));
  // int64 precision survives.
  assert.equal(
    decodeUpdateFeedCursor(enc('{"createdAt":"2026-07-30T12:00:00Z","branchId":9007199254740993,"updateId":9223372036854775807}'))?.updateId,
    9223372036854775807n,
  );
  // Go base64 decoding ignores CR/LF.
  const good = encodeUpdateFeedCursor(cursorItem());
  assert.equal(decodeUpdateFeedCursor(good.slice(0, 10) + "\n" + good.slice(10))?.branchId, 7n);

  for (const bad of [
    enc("null"), enc("[]"), enc('"x"'), enc('{"createdAt":"2026-07-30T12:00:00Z","branchId":1.0,"updateId":1}'),
    enc('{"createdAt":"2026-07-30T12:00:00Z","branchId":9223372036854775808,"updateId":1}'),
    enc('{"createdAt":123,"branchId":1,"updateId":1}'),
    enc('{"createdAt":"2026-07-30 12:00:00","branchId":1,"updateId":1}'),
    enc('{"createdAt":"2026-07-30T12:00:00Z","branchId":1,"updateId":1} trailing'),
    good + "=", // RawURLEncoding rejects padding
  ]) {
    assert.throws(() => decodeUpdateFeedCursor(bad), undefined, bad);
  }
  throwsMessage(
    () => decodeUpdateFeedCursor(enc("{}")),
    "incomplete update feed cursor",
  );
});

test("cursor encode refusals exact messages", () => {
  const nonNumeric = cursorItem();
  nonNumeric.updateId = "not-a-number";
  throwsMessage(
    () => encodeUpdateFeedCursor(nonNumeric),
    "cannot page past update not-a-number: its id is not numeric",
  );
  const noBranch = cursorItem();
  noBranch.branchId = 0n;
  throwsMessage(
    () => encodeUpdateFeedCursor(noBranch),
    "cannot page past update 1753876800000: incomplete feed row",
  );
  const plus = cursorItem();
  plus.updateId = "+123";
  assert.equal(decodeUpdateFeedCursor(encodeUpdateFeedCursor(plus))?.updateId, 123n);
});

// -------------------------------------------------------------------- types

test("types marshal omitempty and field order", () => {
  assert.equal(
    marshalUpdateItem(new UpdateItem()),
    '{"updateUUID":"","updateId":"","createdAt":"","commitHash":"","platform":""}',
  );
  // Non-nil pointers to zero values are NOT omitted by omitempty.
  assert.equal(
    marshalUpdateItem(new UpdateItem({ rolloutPercentage: 0n, controlUpdateId: "", message: "hi" })),
    '{"updateUUID":"","updateId":"","createdAt":"","commitHash":"","platform":"","message":"hi","rolloutPercentage":0,"controlUpdateId":""}',
  );
  // HTML escaping in strings.
  assert.equal(
    marshalUpdateItem(new UpdateItem({ message: "<a>&\u2028" })),
    '{"updateUUID":"","updateId":"","createdAt":"","commitHash":"","platform":"","message":"\\u003ca\\u003e\\u0026\\u2028"}',
  );
  // Embedded flattening at the embed position; json:"-" fields absent.
  assert.equal(
    marshalUpdateFeedItem(new UpdateFeedItem({ branch: "main", runtimeVersion: "1.0.0", branchId: 7n })),
    '{"updateUUID":"","updateId":"","createdAt":"","commitHash":"","platform":"","branch":"main","runtimeVersion":"1.0.0"}',
  );
  // Nil slice -> null, empty -> []; nextCursor without omitempty -> null.
  assert.equal(marshalPublishGroupsPage(new PublishGroupsPage()), '{"items":null,"nextCursor":null}');
  assert.equal(
    marshalPublishGroupsPage(new PublishGroupsPage({ items: [], nextCursor: "" })),
    '{"items":[],"nextCursor":""}',
  );
  // Duration is a plain nanosecond number; tag is updateUuid (lowercase u).
  assert.equal(
    marshalUpdate(new Update({ appId: "a", createdAt: 1753876800000000000n })),
    '{"appId":"a","branch":"","runtimeVersion":"","updateId":"","createdAt":1753876800000000000}',
  );
  assert.equal(
    marshalUpdate(new Update({ updateUuid: "u" })),
    '{"appId":"","branch":"","runtimeVersion":"","updateId":"","createdAt":0,"updateUuid":"u"}',
  );
  assert.equal(
    marshalUpdateWithRollout(new UpdateWithRollout({ rolloutPercentage: 0n })),
    '{"appId":"","branch":"","runtimeVersion":"","updateId":"","createdAt":0,"rolloutPercentage":0}',
  );
  // Pointer fields without omitempty emit null; omitempty pointers vanish.
  assert.equal(
    marshalChannelMapping(new ChannelMapping()),
    '{"releaseChannelName":"","releaseChannelId":"","branchName":null,"branchId":null,"createdAt":null}',
  );
  // omitempty bool: false omitted, true present.
  assert.equal(
    marshalRuntimeVersionWithStats(new RuntimeVersionWithStats()),
    '{"runtimeVersion":"","lastUpdatedAt":"","createdAt":"","numberOfUpdates":0}',
  );
  assert.equal(
    marshalRuntimeVersionWithStats(new RuntimeVersionWithStats({ activeRollout: true })),
    '{"runtimeVersion":"","lastUpdatedAt":"","createdAt":"","numberOfUpdates":0,"activeRollout":true}',
  );
  assert.equal(
    marshalSourcemapIndex(new SourcemapIndex({ segments: 0n })),
    '{"hash":"","status":"","segments":0,"attempts":0,"updatedAt":""}',
  );
});

test("types marshal RawMessage semantics", () => {
  assert.equal(
    marshalExtraManifestData(new ExtraManifestData({ expoClient: goUtf8Bytes(' { "a" : "<b>&" } '), branch: "main" })),
    '{"expoClient":{"a":"\\u003cb\\u003e\\u0026"},"branch":"main"}',
  );
  assert.equal(
    marshalExtraManifestData(new ExtraManifestData()),
    '{"expoClient":null,"branch":""}',
  );
  assert.throws(() => marshalExtraManifestData(new ExtraManifestData({ expoClient: new Uint8Array(0) })));
  assert.throws(() => marshalExtraManifestData(new ExtraManifestData({ expoClient: goUtf8Bytes("nope") })));
  // Number literals and duplicate keys survive compaction.
  assert.equal(
    marshalUpdateManifest(new UpdateManifest({ metadata: goUtf8Bytes('{"a":1.0,"a":2}') })),
    '{"id":"","createdAt":"","runtimeVersion":"","metadata":{"a":1.0,"a":2},"assets":null,"launchAsset":{"hash":"","key":"","fileExtension":"","contentType":"","url":""},"extra":{"expoClient":null,"branch":""}}',
  );
});

test("types parsePlatform and FileMetadata copy semantics", () => {
  assert.equal(parsePlatform("ios"), "ios");
  assert.equal(parsePlatform("android"), "android");
  throwsMessage(() => parsePlatform("web"), 'invalid platform "web"');
  throwsMessage(() => parsePlatform('a"b'), 'invalid platform "a\\"b"');

  const fm = new FileMetadata({
    ios: new PlatformMetadata({ bundle: "b", assets: [] }),
  });
  const got = fm.platformMetadata("ios");
  got.bundle = "mutated";
  assert.equal(fm.ios.bundle, "b"); // struct value copy
  assert.equal(got.assets, fm.ios.assets); // slice header copy shares backing
  throwsMessage(() => fm.platformMetadata("web"), "unsupported platform: web");
});

test("types UpdateAssetMapping scan/value semantics", () => {
  const original = new UpdateAssetMapping({
    launchAsset: new ShapedAsset({ hash: "h", key: "k", fileExtension: ".hbc", contentType: "application/javascript" }),
    assets: [new ShapedAsset({ hash: "a", key: "b", fileExtension: ".png", contentType: "image/png" })],
  });
  assert.equal(
    new TextDecoder().decode(original.value()),
    '{"launchAsset":{"hash":"h","key":"k","fileExtension":".hbc","contentType":"application/javascript"},"assets":[{"hash":"a","key":"b","fileExtension":".png","contentType":"image/png"}]}',
  );
  const scanned = new UpdateAssetMapping();
  scanned.scan(original.value());
  assert.deepStrictEqual(scanned, original);
  // configFiles omitempty: empty slice omitted too (and therefore scans
  // back as nil, not empty - the asymmetry is Go's).
  const withEmpty = new UpdateAssetMapping({ configFiles: [] });
  assert.ok(!new TextDecoder().decode(withEmpty.value()).includes("configFiles"));

  // Case-insensitive keys, unknown fields ignored.
  const folded = new UpdateAssetMapping();
  folded.scan('{"LAUNCHASSET":{"Hash":"h2"},"unknown":true}');
  assert.equal(folded.launchAsset.hash, "h2");

  // JSON null into a struct field is a no-op; into a slice it sets nil.
  const pre = new UpdateAssetMapping({
    launchAsset: new ShapedAsset({ hash: "keep" }),
    assets: [new ShapedAsset({ hash: "a" })],
  });
  pre.scan('{"launchAsset":null,"assets":null}');
  assert.equal(pre.launchAsset.hash, "keep");
  assert.equal(pre.assets, null);

  // Decoding into a pre-populated slice reuses elements: fields the new
  // element does not carry survive (PORTING.md section 4e).
  const reuse = new UpdateAssetMapping({
    assets: [new ShapedAsset({ hash: "old", key: "keep-key" })],
  });
  reuse.scan('{"assets":[{"hash":"new"}]}');
  assert.equal(reuse.assets?.[0].hash, "new");
  assert.equal(reuse.assets?.[0].key, "keep-key");

  throwsMessage(() => new UpdateAssetMapping().scan(42), "cannot scan float64 into UpdateAssetMapping");
  throwsMessage(() => new UpdateAssetMapping().scan(true), "cannot scan bool into UpdateAssetMapping");
  assert.throws(() => new UpdateAssetMapping().scan("nope"));
  assert.throws(() => new UpdateAssetMapping().scan("[]"));
  assert.throws(() => new UpdateAssetMapping().scan('{"assets":[{"hash":1}]}'));
});

// ------------------------------------------------------------------ metrics

function setupMetrics(): void {
  setEnvForTest("PROMETHEUS_ENABLED", "true");
  setDefaultRegistryForTest(new Registry());
  setCacheForTest(newMemorySetCacheForTest());
  resetMetricsForTest();
  initMetrics();
}

function exposition(): string {
  return getDefaultRegistry().exposition();
}

function sampleValue(name: string, labels: Record<string, string>): number | null {
  for (const line of exposition().split("\n")) {
    if (!line.startsWith(name + "{")) continue;
    const match = Object.entries(labels).every(([k, v]) => line.includes(`${k}="${v}"`));
    if (match) return Number(line.slice(line.lastIndexOf(" ") + 1));
  }
  return null;
}

test("metrics download counter, guards, exposition shape", () => {
  setupMetrics();
  trackUpdateDownload("app-1", "ios", "1.0.0", "stable", "update42", "normal");
  trackUpdateDownload("app-1", "ios", "1.0.0", "stable", "update42", "normal");
  // Empty runtime/updateType are not guarded in Go.
  trackUpdateDownload("app-1", "ios", "", "stable", "update42", "");
  trackUpdateDownload("", "ios", "1.0.0", "stable", "update42", "normal");
  trackUpdateDownload("app-1", "ios", "1.0.0", "stable", "", "normal");
  assert.equal(sampleValue("update_downloads_total", { appId: "app-1", update: "update42", updateType: "normal" }), 2);
  assert.ok(exposition().includes(
    "# HELP update_downloads_total Total number of update downloads per appId, platform, runtime version, branch and update\n" +
    "# TYPE update_downloads_total gauge\n" +
    'update_downloads_total{appId="app-1",platform="ios",runtime="",branch="stable",update="update42",updateType=""} 1\n',
  ));
});

test("metrics active/error unique users and global gauge", () => {
  setupMetrics();
  trackActiveUser("app-1", "client1", "ios", "1.0.0", "stable", "update42");
  trackActiveUser("app-1", "client1", "ios", "1.0.0", "stable", "update42");
  trackActiveUser("app-1", "client2", "ios", "1.0.0", "stable", "update42");
  trackActiveUser("app-2", "client1", "ios", "1.0.0", "stable", "update42");
  assert.equal(sampleValue("active_users_total", { appId: "app-1", update: "update42" }), 2);
  assert.equal(sampleValue("active_users_total", { appId: "app-2", update: "update42" }), 1);
  assert.equal(sampleValue("global_active_users_total", { appId: "app-1", platform: "ios" }), 2);

  // Empty update becomes "unknown" for error users; guards still apply.
  trackUpdateErrorUsers("app-1", "client1", "ios", "1.0.0", "stable", "");
  trackUpdateErrorUsers("app-1", "client1", "ios", "", "stable", "update42");
  assert.equal(sampleValue("update_error_users_total", { appId: "app-1", update: "unknown" }), 1);

  // Oversized clientId is dropped; the cap is bytes (43 syllables = 129).
  trackActiveUser("app-3", "가".repeat(43), "ios", "1.0.0", "stable", "update42");
  assert.equal(sampleValue("active_users_total", { appId: "app-3" }), null);
  trackActiveUser("app-3", "가".repeat(42), "ios", "1.0.0", "stable", "update42");
  assert.equal(sampleValue("active_users_total", { appId: "app-3" }), 1);
});

test("metrics label folding and series cap", () => {
  setupMetrics();
  const longRuntime = "v".repeat(129);
  trackActiveUser("fold-app", "client-1", "ios", longRuntime, "main", "update-1");
  assert.equal(sampleValue("active_users_total", { appId: "fold-app", runtime: "other", update: "other" }), 1);
  assert.equal(sampleValue("active_users_total", { appId: "fold-app", runtime: longRuntime }), null);
  // Byte-length fold: 43 Korean syllables exceed 128 bytes.
  trackUpdateErrorUsers("err-app", "client-1", "ios", "가".repeat(43), "main", "update-1");
  assert.equal(sampleValue("update_error_users_total", { appId: "err-app", runtime: "other" }), 1);

  setupMetrics();
  for (let i = 0; i < 10100; i++) {
    trackActiveUser("cap-app", "client-1", "ios", "1.0.0", "main", `update-${i}`);
  }
  const series = exposition().split("\n").filter((l) => l.startsWith("active_users_total{")).length;
  assert.ok(series <= 10001, `series ${series}`);
  assert.ok(sampleValue("active_users_total", { appId: "cap-app", runtime: "other", update: "other" }) !== null);
});

test("metrics registry lifecycle semantics", () => {
  setupMetrics();
  // MustRegister panics on duplicate registration.
  assert.throws(() => initMetrics());
  cleanupMetrics();
  initMetrics(); // after unregister, registration succeeds again
  cleanupMetrics();

  // ResetMetricsForTest does not reset the auth counters.
  setupMetrics();
  trackAuthThrottled("judge-scope-a");
  trackAuthFailure("judge-scope-a");
  resetMetricsForTest();
  setDefaultRegistryForTest(new Registry());
  initMetrics();
  assert.equal(sampleValue("auth_throttled_attempts_total", { scope: "judge-scope-a" }), 1);
  trackAuthThrottled("judge-scope-a");
  assert.equal(sampleValue("auth_throttled_attempts_total", { scope: "judge-scope-a" }), 2);
  assert.ok(exposition().includes("# TYPE auth_throttled_attempts_total counter\n"));
});

test("metrics disabled gate and cache error paths", () => {
  setupMetrics();
  setEnvForTest("PROMETHEUS_ENABLED", "false");
  trackActiveUser("disabled-app", "client-a", "ios", "1.0.0", "main", "update-1");
  trackUpdateErrorUsers("disabled-app", "client-a", "ios", "1.0.0", "main", "update-1");
  assert.equal(sampleValue("active_users_total", { appId: "disabled-app" }), null);
  // Downloads and auth counters are not gated by PROMETHEUS_ENABLED in Go.
  trackUpdateDownload("disabled-app", "ios", "1.0.0", "main", "update-1", "normal");
  assert.equal(sampleValue("update_downloads_total", { appId: "disabled-app" }), 1);
  setEnvForTest("PROMETHEUS_ENABLED", "true");
  trackActiveUser("disabled-app", "client-a", "ios", "1.0.0", "main", "update-1");
  assert.equal(sampleValue("active_users_total", { appId: "disabled-app" }), 1);

  // Sadd error is ignored; Scard error aborts before setting the gauge.
  const failingSadd: Cache = {
    sadd: () => { throw new Error("sadd down"); },
    scard: () => 5n,
  };
  setCacheForTest(failingSadd);
  trackActiveUser("sadd-app", "client-a", "ios", "1.0.0", "main", "update-1");
  assert.equal(sampleValue("active_users_total", { appId: "sadd-app" }), 5);
  const failingScard: Cache = {
    sadd: () => {},
    scard: () => { throw new Error("scard down"); },
  };
  setCacheForTest(failingScard);
  trackActiveUser("scard-app", "client-a", "ios", "1.0.0", "main", "update-1");
  assert.equal(sampleValue("active_users_total", { appId: "scard-app" }), null);
});

test("metrics handler serves exposition", async () => {
  setupMetrics();
  trackUpdateDownload("app-1", "ios", "1.0.0", "stable", "update42", "normal");
  const response = prometheusHandler()(new Request("http://localhost/metrics"));
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.ok(body.includes("update_downloads_total"));
  assert.ok(body.includes('appId="app-1"'));
});
