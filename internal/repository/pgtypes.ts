// Port of internal/repository/pgtypes.go, plus the pgtype wrapper
// shapes the repository layer constructs and reads (pgtype.UUID,
// pgtype.Timestamptz, pgtype.Interval from jackc/pgx).
//
// The database shard's generated pgdb layer is scalar at the
// boundary (coordinator decision): uuid columns/params cross as
// string | null, timestamptz as bigint | null (Unix nanos), and
// interval as a plain {months, days, microseconds} object or null.
// These wrapper classes therefore stay repository-internal: they
// carry the Go pgtype semantics (scan strictness, infinity,
// value()/encode()) and convert to scalars through the boundary
// helpers at the bottom of this file (uuidParam, uuidString,
// timestamptzParam, timestamptzTime, intervalParam). Canonicalizing
// through google/uuid semantics here also means the generated
// layer only ever receives a canonical uuid string or null, never
// a wrapped/URN form its own parser would reject. A malformed id
// binds SQL NULL, never the zero UUID (PORTING.md section 10). See
// blob_postgres.ts for the full database contract table.
//
// value()/encode() contract (pgx driver.Valuer + codec Encode):
// value() is the database/sql driver value (null for SQL NULL, the
// text form for UUID/Interval, the bigint Unix-nanos scalar or an
// infinity string for Timestamptz); encode() is the binary wire form
// (null for SQL NULL, otherwise a fresh Uint8Array the caller may
// mutate); encodeText() is the text wire form. All three are pure:
// they never mutate the receiver, and they re-normalize the public
// fields to their Go widths, so a field mutated after construction
// encodes exactly as the Go typed field would.
//
// Two different UUID parsers live here and must not be conflated:
// parsePgUUID is google/uuid Parse (canonical, raw hex, the 38-char
// wrapped form whose wrapper bytes Parse does not validate, and the
// 45-char urn form whose 9-byte prefix Parse validates with
// strings.EqualFold against "urn:uuid:"), while PgUUID.scan is
// pgtype.UUID.Scan (canonical with unvalidated separator bytes, or
// raw hex; wrapped forms rejected). The stage-3 pilot defect was
// using the first where Go used the second.

import { bytesEqualFold } from "../gostd/bytes.ts";
import { errorf } from "../gostd/fmt.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import { zeroTime } from "../gostd/time.ts";
import { PortError } from "../types/errors.ts";

function hexValue(byte: number): number {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10;
  return -1;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

// Go typed-field normalization: a value stored in an int8/int32/int64
// field wraps modulo 2^width (PORTING.md section 2), never clamps.
// Constructors apply it, and value()/encode() re-apply it because the
// fields are public and mutable in TS where Go's are width-typed.
function wrapInt8(value: number): number {
  if (!Number.isFinite(value)) {
    throw new PortError(
      "repository: InfinityModifier must be a finite number",
    );
  }
  return Number(BigInt.asIntN(8, BigInt(Math.trunc(value))));
}

function wrapInt32(value: number): number {
  if (!Number.isFinite(value)) {
    throw new PortError("repository: int32 field must be a finite number");
  }
  return Number(BigInt.asIntN(32, BigInt(Math.trunc(value))));
}

function wrapInt64(value: bigint): bigint {
  return BigInt.asIntN(64, value);
}

// PgUUID is pgtype.UUID: 16 bytes plus the SQL NULL flag. The byte
// length is a Go [16]byte invariant, enforced at construction and
// re-checked by string()/value()/encode() against later mutation.
export class PgUUID {
  bytes: Uint8Array = new Uint8Array(16);
  valid = false;

  constructor(init?: Partial<PgUUID>) {
    if (init?.bytes !== undefined) {
      assertPgUuidBytes(init.bytes);
      this.bytes = new Uint8Array(init.bytes);
    }
    if (init?.valid !== undefined) {
      this.valid = init.valid;
    }
  }

  // string is pgtype.UUID.String: "" for SQL NULL, lowercase
  // hyphenated otherwise (the zero UUID included).
  string(): string {
    if (!this.valid) {
      return "";
    }
    assertPgUuidBytes(this.bytes);
    const hex = bytesToHex(this.bytes);
    return (
      `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-` +
      `${hex.slice(16, 20)}-${hex.slice(20)}`
    );
  }

  // scan is pgtype.UUID.Scan: nil resets the receiver to the zero
  // UUID (SQL NULL); a string is 36 chars with the four separator
  // bytes skipped unvalidated, or 32 raw hex chars; anything else
  // (a []byte included, however well-formed) is rejected with
  // pgtype's "cannot scan %T". On any error the receiver is left
  // exactly as it was, as pgx leaves it: the parse completes into a
  // local before the receiver is assigned.
  scan(src: string | Uint8Array | null): void {
    if (src === null) {
      this.bytes = new Uint8Array(16);
      this.valid = false;
      return;
    }
    if (typeof src !== "string") {
      throw errorf("cannot scan %T", src);
    }
    const bytes = utf8Bytes(src);
    let digits: Uint8Array;
    if (bytes.length === 36) {
      digits = new Uint8Array(32);
      let at = 0;
      for (let i = 0; i < 36; i++) {
        if (i === 8 || i === 13 || i === 18 || i === 23) {
          continue;
        }
        digits[at++] = bytes[i];
      }
    } else if (bytes.length === 32) {
      digits = bytes;
    } else {
      throw new PortError(`cannot parse UUID ${src}`);
    }
    const parsed = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      const high = hexValue(digits[i * 2]);
      if (high < 0) {
        throw hexInvalidByteError(digits[i * 2]);
      }
      const low = hexValue(digits[i * 2 + 1]);
      if (low < 0) {
        throw hexInvalidByteError(digits[i * 2 + 1]);
      }
      parsed[i] = (high << 4) | low;
    }
    this.bytes = parsed;
    this.valid = true;
  }

  // value is pgtype.UUID.Value: nil for SQL NULL, the canonical
  // string otherwise.
  value(): string | null {
    if (!this.valid) {
      return null;
    }
    return this.string();
  }

  // encode is the binary codec form: nil for SQL NULL, otherwise a
  // copy of the 16 bytes.
  encode(): Uint8Array | null {
    if (!this.valid) {
      return null;
    }
    assertPgUuidBytes(this.bytes);
    return new Uint8Array(this.bytes);
  }

  // encodeText is the text codec form, identical to value().
  encodeText(): string | null {
    return this.value();
  }
}

function assertPgUuidBytes(bytes: Uint8Array): void {
  if (bytes.length !== 16) {
    throw new PortError(
      `repository: PgUUID bytes length ${bytes.length}, want 16`,
    );
  }
}

// encoding/hex's InvalidByteError text: the byte as U+XXXX, plus the
// quoted character when it is printable ASCII.
function hexInvalidByteError(byte: number): PortError {
  const code = byte.toString(16).toUpperCase().padStart(4, "0");
  if (byte >= 0x20 && byte < 0x7f) {
    return new PortError(
      `encoding/hex: invalid byte: U+${code} '${String.fromCharCode(byte)}'`,
    );
  }
  return new PortError(`encoding/hex: invalid byte: U+${code}`);
}

// PgInfinityModifier is pgtype.InfinityModifier (int8): the
// timestamptz infinity marker, distinct from the finite time.
export type PgInfinityModifier = number;
export const pgFinite: PgInfinityModifier = 0;
export const pgInfinity: PgInfinityModifier = 1;
export const pgNegativeInfinity: PgInfinityModifier = -1;

// infinityModifierString is InfinityModifier.String().
function infinityModifierString(modifier: number): string {
  switch (wrapInt8(modifier)) {
    case pgFinite:
      return "finite";
    case pgInfinity:
      return "infinity";
    case pgNegativeInfinity:
      return "-infinity";
    default:
      return "invalid";
  }
}

// PgTimestamptz is pgtype.Timestamptz: bigint Unix nanoseconds
// (D-13; zeroTime is the Go zero time), the infinity modifier, and
// the SQL NULL flag. An infinity row carries valid=true with
// time=zeroTime, exactly as pgx scans it.
export class PgTimestamptz {
  time: bigint = zeroTime;
  infinityModifier: PgInfinityModifier = pgFinite;
  valid = false;

  constructor(init?: Partial<PgTimestamptz>) {
    if (init?.time !== undefined) {
      this.time = init.time;
    }
    if (init?.infinityModifier !== undefined) {
      this.infinityModifier = wrapInt8(init.infinityModifier);
    }
    if (init?.valid !== undefined) {
      this.valid = init.valid;
    }
  }

  // value is pgtype.Timestamptz.Value: nil for SQL NULL, the
  // infinity string for a non-finite modifier ("invalid" for a
  // modifier outside -1/0/1, as Go renders it), otherwise the time
  // scalar.
  value(): bigint | string | null {
    if (!this.valid) {
      return null;
    }
    if (wrapInt8(this.infinityModifier) !== pgFinite) {
      return infinityModifierString(this.infinityModifier);
    }
    return this.time;
  }

  // encode is the binary codec form: nil for SQL NULL, otherwise
  // int64 microseconds since 2000-01-01 UTC, big-endian. Infinity
  // uses the int64 min/max sentinels; a modifier outside -1/0/1
  // falls through pgx's switch and encodes 0. Finite times truncate
  // sub-microsecond digits the way pgx's Unix()+Nanosecond()/1000
  // arithmetic does (toward the start of the containing second,
  // including before the epoch), and the int64 arithmetic wraps as
  // Go's does at the extremes.
  encode(): Uint8Array | null {
    if (!this.valid) {
      return null;
    }
    let microsecSinceY2K: bigint;
    switch (wrapInt8(this.infinityModifier)) {
      case pgFinite: {
        const seconds = floorDiv(this.time, 1_000_000_000n);
        const nanos = this.time - seconds * 1_000_000_000n;
        microsecSinceY2K = wrapInt64(
          seconds * 1_000_000n + nanos / 1000n - 946_684_800_000_000n,
        );
        break;
      }
      case pgInfinity:
        microsecSinceY2K = 2n ** 63n - 1n;
        break;
      case pgNegativeInfinity:
        microsecSinceY2K = -(2n ** 63n);
        break;
      default:
        microsecSinceY2K = 0n;
        break;
    }
    const out = new Uint8Array(8);
    new DataView(out.buffer).setBigInt64(0, microsecSinceY2K, false);
    return out;
  }

  // encodeText is the text codec form: nil for SQL NULL, the
  // infinity string for a non-finite modifier ("" for a modifier
  // outside -1/0/1, where pgx's switch leaves the string empty),
  // otherwise the UTC wall clock truncated to microseconds in
  // PostgreSQL's layout, with the BC suffix for year <= 0.
  encodeText(): string | null {
    if (!this.valid) {
      return null;
    }
    switch (wrapInt8(this.infinityModifier)) {
      case pgInfinity:
        return "infinity";
      case pgNegativeInfinity:
        return "-infinity";
      case pgFinite:
        break;
      default:
        return "";
    }
    const { year, month, day, hour, minute, second, nanos } =
      civilFromUnixNanos(this.time);
    let outYear = year;
    let bc = false;
    if (outYear <= 0n) {
      outYear = -outYear + 1n;
      bc = true;
    }
    const pad = (v: bigint, w: number): string =>
      String(v).padStart(w, "0");
    let out =
      `${formatGoYear(outYear)}-${pad(month, 2)}-${pad(day, 2)} ` +
      `${pad(hour, 2)}:${pad(minute, 2)}:${pad(second, 2)}`;
    const micros = nanos / 1000n;
    if (micros !== 0n) {
      out += "." + pad(micros, 6).replace(/0+$/, "");
    }
    out += "Z";
    if (bc) {
      out += " BC";
    }
    return out;
  }
}

// PgInterval is pgtype.Interval: int64 microseconds, int32 days,
// int32 months, plus the SQL NULL flag. Only the microseconds form
// is constructed in this package (the refresh-token replay grace).
// Construction and encoding wrap each field to its Go width.
export class PgInterval {
  microseconds: bigint = 0n;
  days = 0;
  months = 0;
  valid = false;

  constructor(init?: Partial<PgInterval>) {
    if (init?.microseconds !== undefined) {
      this.microseconds = wrapInt64(init.microseconds);
    }
    if (init?.days !== undefined) {
      this.days = wrapInt32(init.days);
    }
    if (init?.months !== undefined) {
      this.months = wrapInt32(init.months);
    }
    if (init?.valid !== undefined) {
      this.valid = init.valid;
    }
  }

  // value is pgtype.Interval.Value: nil for SQL NULL, otherwise the
  // text codec form.
  value(): string | null {
    return this.encodeText();
  }

  // encode is the binary codec form: nil for SQL NULL, otherwise
  // int64 microseconds, int32 days, int32 months, big-endian.
  encode(): Uint8Array | null {
    if (!this.valid) {
      return null;
    }
    const out = new Uint8Array(16);
    const view = new DataView(out.buffer);
    view.setBigInt64(0, wrapInt64(this.microseconds), false);
    view.setInt32(8, wrapInt32(this.days), false);
    view.setInt32(12, wrapInt32(this.months), false);
    return out;
  }

  // encodeText is pgx's text codec form, replicated including its
  // int64-minimum overflow rendering (the absolute value wraps, so
  // the sign and field values come out as pgx prints them).
  encodeText(): string | null {
    if (!this.valid) {
      return null;
    }
    const months = wrapInt32(this.months);
    const days = wrapInt32(this.days);
    let buf = "";
    if (months !== 0) {
      buf += `${months} mon `;
    }
    if (days !== 0) {
      buf += `${days} day `;
    }
    let absMicroseconds = wrapInt64(this.microseconds);
    if (absMicroseconds < 0n) {
      absMicroseconds = wrapInt64(-absMicroseconds);
      buf += "-";
    }
    const hours = absMicroseconds / 3_600_000_000n;
    const minutes = (absMicroseconds % 3_600_000_000n) / 60_000_000n;
    const seconds = (absMicroseconds % 60_000_000n) / 1_000_000n;
    buf +=
      `${goPadInt(hours, 2)}:${goPadInt(minutes, 2)}:` +
      goPadInt(seconds, 2);
    const microseconds = absMicroseconds % 1_000_000n;
    if (microseconds !== 0n) {
      buf += "." + goPadInt(microseconds, 6);
    }
    return buf;
  }
}

// goPadInt is fmt's %0Nd for a signed value: the sign counts toward
// the width and zeros pad after it.
function goPadInt(value: bigint, width: number): string {
  const digits = String(value < 0n ? -value : value).padStart(
    value < 0n ? width - 1 : width,
    "0",
  );
  return value < 0n ? "-" + digits : digits;
}

function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
}

interface CivilTime {
  year: bigint;
  month: bigint;
  day: bigint;
  hour: bigint;
  minute: bigint;
  second: bigint;
  nanos: bigint;
}

// civilFromUnixNanos splits the scalar into UTC civil fields with
// floor semantics, so pre-epoch instants land in the containing
// second exactly as Go's wall clock does.
function civilFromUnixNanos(unixNanos: bigint): CivilTime {
  const seconds = floorDiv(unixNanos, 1_000_000_000n);
  const nanos = unixNanos - seconds * 1_000_000_000n;
  const days = floorDiv(seconds, 86_400n);
  const secsOfDay = seconds - days * 86_400n;
  const [year, month, day] = civilFromDays(days);
  return {
    year,
    month,
    day,
    hour: secsOfDay / 3600n,
    minute: (secsOfDay % 3600n) / 60n,
    second: secsOfDay % 60n,
    nanos,
  };
}

function civilFromDays(z: bigint): [bigint, bigint, bigint] {
  // Howard Hinnant's civil_from_days, shifted so day 0 is 1970-01-01.
  const shifted = z + 719468n;
  const era = floorDiv(shifted, 146097n);
  const doe = shifted - era * 146097n;
  const yoe = (doe - doe / 1460n + doe / 36524n - doe / 146096n) / 365n;
  const y = yoe + era * 400n;
  const doy = doe - (365n * yoe + yoe / 4n - yoe / 100n);
  const mp = (5n * doy + 2n) / 153n;
  const d = doy - (153n * mp + 2n) / 5n + 1n;
  const m = mp + (mp < 10n ? 3n : -9n);
  return [m <= 2n ? y + 1n : y, m, d];
}

// formatGoYear is time.Format's "2006" field (appendInt(year, 4)):
// zero-padded to four digits, wider years printed in full, negative
// years signed and padded after the sign (-0001, -10000). Format
// never range-errors; only MarshalJSON does.
function formatGoYear(year: bigint): string {
  const digits = String(year < 0n ? -year : year).padStart(4, "0");
  return year < 0n ? "-" + digits : digits;
}

// parseUuidBytes is google/uuid Parse: 36-char canonical (hyphens
// validated), 32-char raw hex, 38-char wrapped (wrapper bytes not
// validated; only the middle 36 are examined) and 45-char
// urn-prefixed (the 9-byte prefix validated with strings.EqualFold
// against "urn:uuid:", so any case folds but nothing else does).
// Errors are Go's exact texts.
function parseUuidBytes(id: string): Uint8Array {
  const bytes = utf8Bytes(id);
  let digits: Uint8Array;
  switch (bytes.length) {
    case 36:
      digits = canonicalDigits(bytes);
      break;
    case 38:
      digits = canonicalDigits(bytes.subarray(1, 37));
      break;
    case 45: {
      const prefix = bytes.subarray(0, 9);
      if (!bytesEqualFold(prefix, utf8Bytes("urn:uuid:"))) {
        throw errorf("invalid urn prefix: %q", prefix);
      }
      digits = canonicalDigits(bytes.subarray(9, 45));
      break;
    }
    case 32:
      digits = bytes;
      break;
    default:
      throw new PortError(`invalid UUID length: ${bytes.length}`);
  }
  const parsed = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    const high = hexValue(digits[i * 2]);
    const low = hexValue(digits[i * 2 + 1]);
    if (high < 0 || low < 0) {
      throw new PortError("invalid UUID format");
    }
    parsed[i] = (high << 4) | low;
  }
  return parsed;
}

function canonicalDigits(bytes: Uint8Array): Uint8Array {
  if (
    bytes[8] !== 0x2d ||
    bytes[13] !== 0x2d ||
    bytes[18] !== 0x2d ||
    bytes[23] !== 0x2d
  ) {
    throw new PortError("invalid UUID format");
  }
  const digits = new Uint8Array(32);
  let at = 0;
  for (let i = 0; i < 36; i++) {
    if (i === 8 || i === 13 || i === 18 || i === 23) {
      continue;
    }
    digits[at++] = bytes[i];
  }
  return digits;
}

// ParsePgUUID parses id, refusing a malformed one rather than handing the
// database a NULL.
export function parsePgUUID(id: string): PgUUID {
  let parsed: Uint8Array;
  try {
    parsed = parseUuidBytes(id);
  } catch (err) {
    throw errorf("invalid uuid %q: %w", id, err);
  }
  return new PgUUID({ bytes: parsed, valid: true });
}

// ParsePgUUIDs parses every id; nil for an empty input.
export function parsePgUUIDs(ids: string[] | null): PgUUID[] | null {
  if (ids === null || ids.length === 0) {
    return null;
  }
  const parsed: PgUUID[] = [];
  for (const id of ids) {
    parsed.push(parsePgUUID(id));
  }
  return parsed;
}

// ToPgUUID maps a malformed id to the SQL NULL uuid; callers whose input is
// not validated upstream should use ParsePgUUID.
export function toPgUUID(id: string): PgUUID {
  try {
    return parsePgUUID(id);
  } catch {
    return new PgUUID();
  }
}

// ToPgUUIDPtr maps a nil pointer to the SQL NULL uuid.
export function toPgUUIDPtr(id: string | null): PgUUID {
  if (id === null) {
    return new PgUUID();
  }
  return toPgUUID(id);
}

// ToPgTimestamptz maps a nil pointer to the SQL NULL timestamptz.
export function toPgTimestamptz(t: bigint | null): PgTimestamptz {
  if (t === null) {
    return new PgTimestamptz();
  }
  return new PgTimestamptz({ time: t, valid: true });
}

// FromPgTimestamptz maps the SQL NULL timestamptz to a nil pointer.
// An infinity row maps to its zero time, as Go's &ts.Time does; the
// modifier is not consulted.
export function fromPgTimestamptz(ts: PgTimestamptz): bigint | null {
  if (!ts.valid) {
    return null;
  }
  return ts.time;
}

// formatRfc3339 is time.Time.Format(time.RFC3339) in UTC: seconds
// precision, no fraction, and Go's year field outside [0, 9999]
// (10000 prints in full, year -1 prints -0001; Format has no range
// error, unlike the MarshalJSON form gostd's formatRFC3339Nano
// mirrors, which is why this does not delegate to it).
//
// UTC divergence, recorded deliberately: Go formats most DB times
// in whatever location pgx scanned them into. With pgx's default
// codec that is the process-local zone for binary results
// (time.Unix returns Local) and the session-zone offset PostgreSQL
// rendered for text results, so on a non-UTC server Go emits the
// local wall clock with a ±hh:mm offset where this emits the UTC
// wall clock with Z: same instant, different bytes. The D-13
// bigint scalar carries no location, so the divergence is
// unrecoverable at this layer and integration must either pin the
// deployment to UTC (process TZ and PG session timezone) or record
// the byte difference as accepted. Call sites where Go formats
// .UTC() explicitly (bundle patches, surfable-branch last update)
// and the bucket paths (NormalizeTimestamp is UTC) are exact. An
// infinity timestamptz reaches here as zeroTime and renders
// 0001-01-01T00:00:00Z, matching Go's zero Time. Shared by the
// repository files; integration may move it to gostd/time.ts.
export function formatRfc3339(unixNanos: bigint): string {
  const { year, month, day, hour, minute, second } =
    civilFromUnixNanos(unixNanos);
  const pad = (v: bigint): string => String(v).padStart(2, "0");
  return (
    `${formatGoYear(year)}-${pad(month)}-${pad(day)}` +
    `T${pad(hour)}:${pad(minute)}:${pad(second)}Z`
  );
}

// --- Scalar boundary conversion (database shard contract) --------

// uuidParam converts an id to the pgdb uuid scalar: the canonical
// lowercase string, or null (SQL NULL) for a malformed id. This is
// ToPgUUID followed by pgtype.UUID.Value.
export function uuidParam(id: string): string | null {
  return toPgUUID(id).value();
}

// uuidParamPtr is uuidParam for a nullable id.
export function uuidParamPtr(id: string | null): string | null {
  if (id === null) {
    return null;
  }
  return uuidParam(id);
}

// uuidString renders a pgdb uuid scalar the way pgtype.UUID.String
// renders the wrapper: "" for SQL NULL, the string otherwise.
export function uuidString(id: string | null): string {
  return id ?? "";
}

// timestamptzParam converts a nullable time scalar to the pgdb
// timestamptz scalar, unchanged: null is SQL NULL, a bigint is
// Unix nanoseconds. (Infinity has no scalar form; the generated
// layer rejects it on decode, so it never reaches the repository.)
export function timestamptzParam(t: bigint | null): bigint | null {
  return t;
}

// timestamptzTime reads a pgdb timestamptz scalar the way Go reads
// pgtype.Timestamptz.Time: the zero time for SQL NULL.
export function timestamptzTime(t: bigint | null): bigint {
  return t ?? zeroTime;
}

// PgIntervalParam is the pgdb interval scalar shape.
export interface PgIntervalParam {
  months: number;
  days: number;
  microseconds: bigint;
}

// intervalParam converts the wrapper to the pgdb interval scalar:
// null for SQL NULL, otherwise the three independent fields at
// their Go widths.
export function intervalParam(
  interval: PgInterval,
): PgIntervalParam | null {
  if (!interval.valid) {
    return null;
  }
  return {
    months: wrapInt32(interval.months),
    days: wrapInt32(interval.days),
    microseconds: wrapInt64(interval.microseconds),
  };
}

// toInt32 is Go's int64/int -> int32 conversion: wrap modulo 2^32
// (PORTING.md section 2), never clamp. Percentages and row limits
// cross into int32 sqlc params through here.
export function toInt32(value: bigint): number {
  return Number(BigInt.asIntN(32, value));
}

// newUuidString is uuid.New().String(): a version-4 UUID from the
// injected RNG (PORTING.md section 8), lowercase hyphenated. The
// default source is crypto.getRandomValues, which is synchronous and
// not a coloring source (D-22); tests inject a fixed source.
export function newUuidString(
  randomBytes: (length: number) => Uint8Array = (length) =>
    crypto.getRandomValues(new Uint8Array(length)),
): string {
  const bytes = randomBytes(16);
  if (bytes.length !== 16) {
    throw new PortError(
      "repository: random source returned wrong length for a UUID",
    );
  }
  const id = new Uint8Array(bytes);
  id[6] = (id[6] & 0x0f) | 0x40;
  id[8] = (id[8] & 0x3f) | 0x80;
  return new PgUUID({ bytes: id, valid: true }).string();
}
