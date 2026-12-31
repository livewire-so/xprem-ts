// Judge tests for the pgdb runtime and the generated layer's
// observable behavior: D-13 timestamptz matrix, pgtype NULL rules,
// UUID spellings (including the pilot fake-brace defect), codec
// strictness, and :one/:many/:execrows/:execresult shapes over a
// recording fake Executor. Expected epoch values were measured
// against PostgreSQL 16 extract(epoch ...) (2026-12-31).
import assert from "node:assert/strict";
import { test } from "node:test";
import { errorsIs } from "../../../types/errors.ts";
import { Queries } from "./db.ts";
import {
  DbError,
  decodeBytes,
  decodeInt64,
  decodeSigningKeys,
  decodeString,
  decodeTimestamptz,
  decodeUpdateAssetMapping,
  encodeInt64,
  encodeTimestamptz,
  encodeUpdateAssetMapping,
  encodeUuid,
  errNoRows,
  formatPgInterval,
  formatPgTimestamptz,
  parsePgInterval,
  parsePgTimestamptz,
  parseUuidCanonical,
  toPgUUID,
  type Executor,
  type QueryResult,
} from "./runtime.ts";
import {
  AddAppSigningKeyParams,
  GetAppsRow,
  addAppSigningKeySql,
} from "./queries.sql.ts";
import * as barrel from "./queries.ts";

test("timestamptz parse/format matrix (D-13)", () => {
  const cases: [string, bigint, string][] = [
    // [input text, epoch ns, formatted UTC text]
    ["1970-01-01 00:00:00+00", 0n, "1970-01-01 00:00:00+00"],
    [
      "2026-01-02 03:04:05.123456+00",
      1767323045123456000n,
      "2026-01-02 03:04:05.123456+00",
    ],
    [
      "1969-12-31 23:59:59.999999+00",
      -1000n,
      "1969-12-31 23:59:59.999999+00",
    ],
    // Seconds-carrying historical offset.
    [
      "2026-01-02 03:04:05+05:53:28",
      1767301837000000000n,
      "2026-01-01 21:10:37+00",
    ],
    ["2026-01-02 03:04:05.1-05:30", 1767342845100000000n, "2026-01-02 08:34:05.1+00"],
    // BC years and the PostgreSQL lower bound.
    [
      "4713-01-01 00:00:00+00 BC",
      -210863520000000000000n,
      "4713-01-01 00:00:00+00 BC",
    ],
    [
      "0001-01-01 00:00:00+00 BC",
      -62167219200000000000n,
      "0001-01-01 00:00:00+00 BC",
    ],
    [
      "0001-01-01 00:00:00+00",
      -62135596800000000000n,
      "0001-01-01 00:00:00+00",
    ],
    // Years wider than four digits.
    [
      "10000-01-01 00:00:00+00",
      253402300800000000000n,
      "10000-01-01 00:00:00+00",
    ],
    [
      "294276-01-01 00:00:00+00",
      9224286393600000000000n,
      "294276-01-01 00:00:00+00",
    ],
  ];
  for (const [input, expectedNs, expectedText] of cases) {
    assert.equal(parsePgTimestamptz(input), expectedNs, input);
    assert.equal(formatPgTimestamptz(expectedNs), expectedText, input);
    assert.equal(parsePgTimestamptz(expectedText), expectedNs, input);
  }
});

test("timestamptz rejects infinity and non-ISO forms", () => {
  for (const bad of [
    "infinity",
    "-infinity",
    "2026-01-02",
    "01/02/2026 03:04:05+00",
    "2026-01-02T03:04:05Z",
    "2026-13-02 03:04:05+00",
    "2026-02-30 03:04:05+00",
    "2026-01-02 24:04:05+00",
    "0000-01-01 00:00:00+00",
    "2026-01-02 03:04:05.1234567+00",
    "2026-01-02 03:04:05",
  ]) {
    assert.throws(() => parsePgTimestamptz(bad), Error, bad);
  }
  assert.equal(decodeTimestamptz(null), null);
  assert.throws(() => decodeTimestamptz(1767323045123));
});

test("timestamptz sub-microsecond bind truncates to stored precision", () => {
  assert.equal(
    encodeTimestamptz(1767323045123456789n),
    "2026-01-02 03:04:05.123456+00",
  );
  assert.equal(encodeTimestamptz(null), null);
  // Ordering at sub-millisecond differences survives.
  assert.ok(
    parsePgTimestamptz("2026-01-02 03:04:05.123456+00") >
      parsePgTimestamptz("2026-01-02 03:04:05.123455+00"),
  );
});

test("uuid spellings match google/uuid.Parse, fake braces rejected", () => {
  const canonical = "11111111-aaaa-4bbb-8ccc-111111111111";
  assert.equal(parseUuidCanonical(canonical), canonical);
  assert.equal(parseUuidCanonical(canonical.toUpperCase()), canonical);
  assert.equal(parseUuidCanonical(`{${canonical}}`), canonical);
  assert.equal(parseUuidCanonical(`urn:uuid:${canonical}`), canonical);
  assert.equal(
    parseUuidCanonical("11111111aaaa4bbb8ccc111111111111"),
    canonical,
  );
  // Pilot defect: fake-brace input must not be accepted.
  assert.equal(parseUuidCanonical(`x${canonical}y`), null);
  assert.equal(parseUuidCanonical(`{${canonical}`), null);
  assert.equal(parseUuidCanonical("not-a-uuid"), null);
  assert.equal(parseUuidCanonical(""), null);
  // Malformed maps to SQL NULL, never the zero UUID.
  assert.equal(toPgUUID("not-a-uuid"), null);
  assert.equal(encodeUuid("not-a-uuid"), null);
  assert.equal(encodeUuid(null), null);
  assert.equal(
    encodeUuid(canonical.toUpperCase()),
    canonical,
  );
});

test("interval round trip keeps months/days/microseconds separate", () => {
  assert.deepEqual(parsePgInterval("1 year 2 mons 3 days 04:05:06.5"), {
    months: 14,
    days: 3,
    microseconds: 14706500000n,
  });
  assert.deepEqual(parsePgInterval("-00:00:01"), {
    months: 0,
    days: 0,
    microseconds: -1000000n,
  });
  assert.equal(
    formatPgInterval({ months: 14, days: 3, microseconds: 14706500000n }),
    "14 mons 3 days 04:05:06.5",
  );
  assert.throws(() => parsePgInterval("tomorrow"));
});

test("codecs are strict about NULL and precision", () => {
  assert.throws(() => decodeString(null));
  assert.equal(decodeInt64("9007199254740993"), 9007199254740993n);
  assert.equal(encodeInt64(9007199254740993n), "9007199254740993");
  assert.throws(() => decodeInt64(1.5));
  assert.throws(() => decodeInt64("12x"));
  assert.equal(decodeBytes(null), null);
  assert.deepEqual(
    decodeBytes(new Uint8Array([1, 2])),
    new Uint8Array([1, 2]),
  );
});

test("jsonb override types decode and re-encode", () => {
  const mapping = decodeUpdateAssetMapping({
    launchAsset: {
      hash: "h",
      key: "k",
      fileExtension: ".bundle",
      contentType: "application/javascript",
    },
    assets: [],
  });
  assert.equal(mapping?.launchAsset.hash, "h");
  assert.equal(
    encodeUpdateAssetMapping(mapping),
    '{"launchAsset":{"hash":"h","key":"k","fileExtension":".bundle","contentType":"application/javascript"},"assets":[]}',
  );
  assert.equal(decodeUpdateAssetMapping(null), null);

  const keys = decodeSigningKeys({
    k1: {
      keys: { mode: "database", sealedPublicKey: "pub" },
      createdAt: 123,
    },
  });
  assert.equal(keys?.get("k1")?.keys.sealedPublicKey, "pub");
  assert.equal(keys?.get("k1")?.createdAt, 123n);
  assert.equal(decodeSigningKeys(null), null);
});

class RecordingExecutor implements Executor {
  calls: { text: string; params: unknown[] }[] = [];
  results: QueryResult[] = [];

  async query(text: string, params: unknown[]): Promise<QueryResult> {
    this.calls.push({ text, params });
    return this.results.shift() ?? { rows: [], rowCount: 0 };
  }

  async transaction<T>(
    fn: (tx: Executor) => Promise<T>,
  ): Promise<T> {
    return fn(this);
  }
}

const ctx = new AbortController().signal;

test("generated :one throws errNoRows, :many returns [] on empty", async () => {
  const db = new RecordingExecutor();
  const queries = new Queries(db);
  db.results.push({ rows: [], rowCount: 0 });
  await assert.rejects(
    () => queries.getAppById(ctx, "11111111-1111-1111-1111-111111111111"),
    (err: unknown) => errorsIs(err, errNoRows),
  );
  db.results.push({ rows: [], rowCount: 0 });
  assert.deepEqual(await queries.getApps(ctx), []);
  db.results.push({
    rows: [["11111111-1111-1111-1111-111111111111", "app"]],
    rowCount: 1,
  });
  const apps = await queries.getApps(ctx);
  assert.ok(apps[0] instanceof GetAppsRow);
  assert.equal(apps[0].name, "app");
});

test("generated params encode in Go argument order with exact SQL", async () => {
  const db = new RecordingExecutor();
  const queries = new Queries(db);
  db.results.push({ rows: [], rowCount: 1 });
  const affected = await queries.addAppSigningKey(
    ctx,
    new AddAppSigningKeyParams({
      keyId: "k1",
      keyPair: new TextEncoder().encode('{"keys":{}}'),
      appId: "11111111-AAAA-1111-1111-111111111111",
      maxKeys: 20,
    }),
  );
  assert.equal(affected, 1n);
  assert.equal(db.calls[0].text, addAppSigningKeySql);
  assert.deepEqual(db.calls[0].params, [
    "k1",
    '{"keys":{}}',
    "11111111-aaaa-1111-1111-111111111111",
    20,
  ]);
});

test("DbError carries the frozen fields and code", () => {
  const err = new DbError("duplicate key", {
    sqlState: "23505",
    constraint: "apps_pkey",
    table: "apps",
  });
  assert.equal(err.code, "DbError");
  assert.equal(err.sqlState, "23505");
  assert.equal(err.constraint, "apps_pkey");
  assert.equal(err.column, null);
  const connection = new DbError("connection refused");
  assert.equal(connection.sqlState, null);
});

test("queries.ts barrel re-exports the pgdb surface with identity", () => {
  assert.equal(barrel.Queries, Queries);
  assert.equal(barrel.DbError, DbError);
  assert.equal(barrel.errNoRows, errNoRows);
  assert.equal(barrel.GetAppsRow, GetAppsRow);
  assert.equal(barrel.addAppSigningKeySql, addAppSigningKeySql);
  assert.equal(typeof barrel.getLatestUpdateFeed, "function");
  assert.equal(typeof barrel.newQueries, "function");
});
