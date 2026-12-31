import assert from "node:assert/strict";
import { test } from "node:test";

import { zeroTime } from "../gostd/time.ts";
import {
  PgInterval,
  PgTimestamptz,
  PgUUID,
  formatRfc3339,
  fromPgTimestamptz,
  newUuidString,
  parsePgUUID,
  pgInfinity,
  pgNegativeInfinity,
  toInt32,
  toPgTimestamptz,
  toPgUUID,
  toPgUUIDPtr,
} from "./pgtypes.ts";

const canonical = "550e8400-e29b-41d4-a716-446655440000";

test("parsePgUUID follows uuid.Parse acceptance (Go probe 2026-12-31)", () => {
  for (const input of [
    canonical,
    "550E8400-E29B-41D4-A716-446655440000",
    "550e8400e29b41d4a716446655440000",
    "{550e8400-e29b-41d4-a716-446655440000}",
    "urn:uuid:550e8400-e29b-41d4-a716-446655440000",
    // The 45-char prefix is EqualFold-validated: any case folds.
    "URN:UUID:550e8400-e29b-41d4-a716-446655440000",
    "UrN:UuId:550e8400-e29b-41d4-a716-446655440000",
    // The 38-char wrapper bytes are not validated by uuid.Parse.
    "x550e8400-e29b-41d4-a716-446655440000x",
  ]) {
    const parsed = parsePgUUID(input);
    assert.equal(parsed.valid, true, input);
    assert.equal(parsed.string(), canonical, input);
  }
  assert.throws(() => parsePgUUID(""), /invalid uuid "": invalid UUID length: 0/);
  assert.throws(
    () => parsePgUUID("550e8400-e29b-41d4-a716-44665544000"),
    /invalid UUID length: 35/,
  );
  assert.throws(
    () => parsePgUUID("550e8400xe29b-41d4-a716-446655440000"),
    /invalid UUID format/,
  );
  assert.throws(
    () => parsePgUUID("zzzz8400-e29b-41d4-a716-446655440000"),
    /invalid UUID format/,
  );
  // A 45-char input whose prefix is not urn:uuid: in any case is
  // rejected with Go's exact text, not sliced off blindly.
  assert.throws(
    () => parsePgUUID("xxxxxxxxx550e8400-e29b-41d4-a716-446655440000"),
    /invalid uuid "xxxxxxxxx550e8400-e29b-41d4-a716-446655440000": invalid urn prefix: "xxxxxxxxx"/,
  );
  assert.throws(
    () => parsePgUUID("urn:uuidx550e8400-e29b-41d4-a716-446655440000"),
    /invalid urn prefix: "urn:uuidx"/,
  );
  assert.equal(
    toPgUUID("xxxxxxxxx550e8400-e29b-41d4-a716-446655440000").valid,
    false,
  );
});

test("PgUUID.scan follows pgtype.UUID.Scan, stricter than uuid.Parse", () => {
  const uuid = new PgUUID();
  uuid.scan(canonical);
  assert.equal(uuid.string(), canonical);
  uuid.scan("550e8400e29b41d4a716446655440000");
  assert.equal(uuid.string(), canonical);
  // Separator bytes are skipped without validation.
  uuid.scan("550e8400xe29b-41d4-a716-446655440000");
  assert.equal(uuid.string(), canonical);
  // Wrapped and URN forms reject here, unlike parsePgUUID.
  assert.throws(
    () => uuid.scan("{550e8400-e29b-41d4-a716-446655440000}"),
    /cannot parse UUID \{550e8400-e29b-41d4-a716-446655440000\}/,
  );
  assert.throws(
    () => uuid.scan("urn:uuid:550e8400-e29b-41d4-a716-446655440000"),
    /cannot parse UUID urn:uuid:/,
  );
  assert.throws(
    () => uuid.scan("550e8400-e29b-41d4-a716-44665544000z"),
    /encoding\/hex: invalid byte: U\+007A 'z'/,
  );
  assert.throws(
    () => uuid.scan("550e8400-e29b-41d4-a716-44665544000\u0001"),
    /encoding\/hex: invalid byte: U\+0001$/,
  );
  // On error the receiver is left exactly as it was (pgx assigns
  // only on success); it does not flip to invalid.
  assert.equal(uuid.valid, true);
  assert.equal(uuid.string(), canonical);
  // A []byte is rejected however well-formed, receiver untouched.
  assert.throws(
    () =>
      uuid.scan(new TextEncoder().encode(canonical)),
    /cannot scan \[\]uint8/,
  );
  assert.equal(uuid.string(), canonical);
  // Scan(nil) resets to the zero UUID.
  uuid.scan(null);
  assert.equal(uuid.valid, false);
  assert.equal(uuid.string(), "");
  assert.deepEqual([...uuid.bytes], new Array(16).fill(0));
});

test("PgUUID bytes length is a 16-byte invariant", () => {
  assert.throws(
    () => new PgUUID({ bytes: new Uint8Array(15), valid: true }),
    /PgUUID bytes length 15, want 16/,
  );
  assert.throws(
    () => new PgUUID({ bytes: new Uint8Array(17), valid: true }),
    /PgUUID bytes length 17, want 16/,
  );
  const uuid = parsePgUUID(canonical);
  uuid.bytes = new Uint8Array(3);
  assert.throws(() => uuid.string(), /PgUUID bytes length 3, want 16/);
  assert.throws(() => uuid.encode(), /PgUUID bytes length 3, want 16/);
});

test("PgUUID value/encode contract", () => {
  const nullUuid = new PgUUID();
  assert.equal(nullUuid.value(), null);
  assert.equal(nullUuid.encode(), null);
  assert.equal(nullUuid.encodeText(), null);
  const uuid = parsePgUUID(canonical);
  assert.equal(uuid.value(), canonical);
  assert.equal(uuid.encodeText(), canonical);
  const encoded = uuid.encode();
  assert.deepEqual(
    [...(encoded as Uint8Array)],
    [...uuid.bytes],
  );
  // encode returns a copy: mutating it cannot reach the receiver.
  (encoded as Uint8Array)[0] = 0xff;
  assert.equal(uuid.string(), canonical);
});

test("toPgUUID maps unparseable ids to NULL, never the zero UUID", () => {
  assert.equal(toPgUUID(canonical).string(), canonical);
  for (const bad of ["", "not-a-uuid", "550e8400"]) {
    const mapped = toPgUUID(bad);
    assert.equal(mapped.valid, false, bad);
    assert.equal(mapped.string(), "", bad);
  }
  assert.equal(toPgUUIDPtr(null).valid, false);
  assert.equal(toPgUUIDPtr(canonical).string(), canonical);
});

test("PgTimestamptz and PgInterval zero values", () => {
  const ts = new PgTimestamptz();
  assert.equal(ts.valid, false);
  assert.equal(ts.time, zeroTime);
  assert.equal(toPgTimestamptz(null).valid, false);
  assert.equal(toPgTimestamptz(123n).time, 123n);
  assert.equal(toPgTimestamptz(123n).valid, true);
  const interval = new PgInterval();
  assert.equal(interval.valid, false);
  assert.equal(interval.microseconds, 0n);
});

test("PgTimestamptz infinity modifier and value/encode contract", () => {
  const nullTs = new PgTimestamptz();
  assert.equal(nullTs.value(), null);
  assert.equal(nullTs.encode(), null);
  assert.equal(nullTs.encodeText(), null);
  assert.equal(nullTs.infinityModifier, 0);

  const inf = new PgTimestamptz({ valid: true, infinityModifier: pgInfinity });
  assert.equal(inf.value(), "infinity");
  assert.equal(inf.encodeText(), "infinity");
  assert.deepEqual(
    [...(inf.encode() as Uint8Array)],
    [0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
  );
  // Infinity renders through formatRfc3339 as Go's zero Time.
  assert.equal(formatRfc3339(inf.time), "0001-01-01T00:00:00Z");
  assert.equal(fromPgTimestamptz(inf), zeroTime);

  const negInf = new PgTimestamptz({
    valid: true,
    infinityModifier: pgNegativeInfinity,
  });
  assert.equal(negInf.value(), "-infinity");
  assert.equal(negInf.encodeText(), "-infinity");
  assert.deepEqual(
    [...(negInf.encode() as Uint8Array)],
    [0x80, 0, 0, 0, 0, 0, 0, 0],
  );

  // A modifier outside -1/0/1 wraps to int8 and renders as pgx does.
  const invalid = new PgTimestamptz({ valid: true, infinityModifier: 7 });
  assert.equal(invalid.value(), "invalid");
  assert.equal(invalid.encodeText(), "");
  assert.deepEqual(
    [...(invalid.encode() as Uint8Array)],
    new Array(8).fill(0),
  );
  assert.equal(
    new PgTimestamptz({ infinityModifier: 257 }).infinityModifier,
    1,
  );

  // Finite: 2000-01-01T00:00:00Z encodes as zero microseconds.
  const y2k = new PgTimestamptz({ time: 946684800000000000n, valid: true });
  assert.equal(y2k.value(), 946684800000000000n);
  assert.deepEqual(
    [...(y2k.encode() as Uint8Array)],
    new Array(8).fill(0),
  );
  assert.equal(y2k.encodeText(), "2000-01-01 00:00:00Z");
  // Sub-microsecond digits truncate within the containing second,
  // including before the epoch (pgx Unix()+Nanosecond()/1000).
  const preEpoch = new PgTimestamptz({ time: -500n, valid: true });
  assert.equal(preEpoch.encodeText(), "1969-12-31 23:59:59.999999Z");
  const micro = new DataView(
    (preEpoch.encode() as Uint8Array).buffer,
  ).getBigInt64(0, false);
  assert.equal(micro, -946684800000001n);
  // BC years render with the BC suffix and the shifted year.
  const bc = new PgTimestamptz({
    time: -62198657755000000000n,
    valid: true,
  });
  assert.equal(bc.encodeText(), "0002-01-02 03:04:05Z BC");
});

test("PgInterval int32/int64 boundaries and value/encode contract", () => {
  const nullInterval = new PgInterval();
  assert.equal(nullInterval.value(), null);
  assert.equal(nullInterval.encode(), null);
  assert.equal(nullInterval.encodeText(), null);

  const interval = new PgInterval({
    microseconds: 1500000n,
    days: 2,
    months: 3,
    valid: true,
  });
  assert.equal(interval.value(), "3 mon 2 day 00:00:01.500000");
  assert.equal(interval.encodeText(), "3 mon 2 day 00:00:01.500000");
  const view = new DataView((interval.encode() as Uint8Array).buffer);
  assert.equal(view.getBigInt64(0, false), 1500000n);
  assert.equal(view.getInt32(8, false), 2);
  assert.equal(view.getInt32(12, false), 3);

  assert.equal(
    new PgInterval({ microseconds: -1500000n, valid: true }).value(),
    "-00:00:01.500000",
  );
  // int32 fields wrap at construction and again at encode time.
  const wrapped = new PgInterval({
    days: 2147483648,
    months: -2147483649,
    valid: true,
  });
  assert.equal(wrapped.days, -2147483648);
  assert.equal(wrapped.months, 2147483647);
  wrapped.days = 4294967297;
  const wrappedView = new DataView(
    (wrapped.encode() as Uint8Array).buffer,
  );
  assert.equal(wrappedView.getInt32(8, false), 1);
  // int64 microseconds wrap; the minimum renders as pgx prints it.
  const min = new PgInterval({
    microseconds: -(2n ** 63n),
    valid: true,
  });
  assert.equal(min.value(), "--2562047788:00:-54.-775808");
  assert.equal(
    new PgInterval({ microseconds: 2n ** 63n, valid: true })
      .microseconds,
    -(2n ** 63n),
  );
  assert.equal(
    new PgInterval({
      days: -2147483648,
      months: 2147483647,
      valid: true,
    }).value(),
    "2147483647 mon -2147483648 day 00:00:00",
  );
});

test("formatRfc3339 drops the fraction like time.RFC3339", () => {
  // 2026-12-31T12:34:56.789Z in Unix nanoseconds.
  const nanos = 1798720496789000000n;
  assert.equal(formatRfc3339(nanos), "2026-12-31T12:34:56Z");
  assert.equal(formatRfc3339(0n), "1970-01-01T00:00:00Z");
  assert.equal(formatRfc3339(-500000000n), "1969-12-31T23:59:59Z");
});

test("formatRfc3339 prints Go years outside [0, 9999] (Go probe)", () => {
  // time.Date(y, 1, 2, 3, 4, 5, UTC).Format(time.RFC3339).
  const cases: Array<[bigint, string]> = [
    [253402398245000000000n, "10000-01-02T03:04:05Z"],
    [253370862245000000000n, "9999-01-02T03:04:05Z"],
    [-62167121755000000000n, "0000-01-02T03:04:05Z"],
    [-62198657755000000000n, "-0001-01-02T03:04:05Z"],
    [-63555656155000000000n, "-0044-01-02T03:04:05Z"],
    [-377736641755000000000n, "-10000-01-02T03:04:05Z"],
  ];
  for (const [nanos, want] of cases) {
    assert.equal(formatRfc3339(nanos), want);
  }
});

test("newUuidString mints version-4 variant-1 UUIDs from the seam", () => {
  const fixed = (length: number): Uint8Array =>
    new Uint8Array(length).fill(0xab);
  assert.equal(
    newUuidString(fixed),
    "abababab-abab-4bab-abab-abababababab",
  );
  const minted = newUuidString();
  assert.match(
    minted,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
});

test("toInt32 wraps like a Go int32 conversion", () => {
  assert.equal(toInt32(42n), 42);
  assert.equal(toInt32(2n ** 31n), -2147483648);
  assert.equal(toInt32(-1n), -1);
  assert.equal(toInt32(2n ** 32n + 5n), 5);
});
