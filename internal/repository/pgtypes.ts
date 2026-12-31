// Port of internal/repository/pgtypes.go, plus the pgtype wrapper
// shapes the repository layer constructs and reads (pgtype.UUID,
// pgtype.Timestamptz, pgtype.Interval from jackc/pgx).
//
// TODO(port): the generated pgdb layer (database shard) owns these
// wrapper types in the final tree; until it lands, the shapes frozen
// here are the assumption the repository compiles against, and the
// generated layer must use structurally identical types (same fields,
// same string()/scan() behavior) or import these classes. A malformed
// id binds SQL NULL (valid=false), never the zero UUID (PORTING.md
// section 10).
//
// Two different UUID parsers live here and must not be conflated:
// parsePgUUID is google/uuid Parse (canonical, raw hex, and the
// 38/45-char wrapped forms, whose wrapper bytes Parse does not
// validate), while PgUUID.scan is pgtype.UUID.Scan (canonical with
// unvalidated separator bytes, or raw hex; wrapped forms rejected).
// The stage-3 pilot defect was using the first where Go used the
// second.

import { errorf } from "../gostd/fmt.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import { formatRFC3339Nano, zeroTime } from "../gostd/time.ts";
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

// PgUUID is pgtype.UUID: 16 bytes plus the SQL NULL flag.
export class PgUUID {
  bytes: Uint8Array = new Uint8Array(16);
  valid = false;

  constructor(init?: Partial<PgUUID>) {
    if (init?.bytes !== undefined) {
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
    const hex = bytesToHex(this.bytes);
    return (
      `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-` +
      `${hex.slice(16, 20)}-${hex.slice(20)}`
    );
  }

  // scan is pgtype.UUID.Scan over a string: 36 chars with the four
  // separator bytes skipped unvalidated, or 32 raw hex chars. Any
  // other length is "cannot parse UUID <input>"; a non-hex digit is
  // the encoding/hex error. On error the receiver is left invalid,
  // as pgx leaves it.
  scan(src: string): void {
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
      this.valid = false;
      throw new PortError(`cannot parse UUID ${src}`);
    }
    const parsed = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      const high = hexValue(digits[i * 2]);
      if (high < 0) {
        this.valid = false;
        throw hexInvalidByteError(digits[i * 2]);
      }
      const low = hexValue(digits[i * 2 + 1]);
      if (low < 0) {
        this.valid = false;
        throw hexInvalidByteError(digits[i * 2 + 1]);
      }
      parsed[i] = (high << 4) | low;
    }
    this.bytes = parsed;
    this.valid = true;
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

// PgTimestamptz is pgtype.Timestamptz: bigint Unix nanoseconds
// (D-13; zeroTime is the Go zero time) plus the SQL NULL flag.
export class PgTimestamptz {
  time: bigint = zeroTime;
  valid = false;

  constructor(init?: Partial<PgTimestamptz>) {
    Object.assign(this, init);
  }
}

// PgInterval is pgtype.Interval. Only the microseconds form is
// constructed in this package (the refresh-token replay grace).
export class PgInterval {
  microseconds: bigint = 0n;
  days = 0;
  months = 0;
  valid = false;

  constructor(init?: Partial<PgInterval>) {
    Object.assign(this, init);
  }
}

// parseUuidBytes is google/uuid Parse: 36-char canonical (hyphens
// validated), 32-char raw hex, 38-char wrapped and 45-char
// urn-prefixed forms whose wrapper/prefix bytes Parse slices off
// without validating. Errors are Go's exact texts.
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
    case 45:
      digits = canonicalDigits(bytes.subarray(9, 45));
      break;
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
export function fromPgTimestamptz(ts: PgTimestamptz): bigint | null {
  if (!ts.valid) {
    return null;
  }
  return ts.time;
}

// formatRfc3339 is time.Time.Format(time.RFC3339) in UTC: seconds
// precision, no fraction. gostd carries only the Nano form; stripping
// its fraction is exact because the layout has no fractional field.
// Go formats DB times in the location pgx scanned them into (local
// time); the D-13 bigint scalar has no location, so UTC is the
// recorded divergence for non-UTC server timezones. Shared by the
// repository files; integration may move it to gostd/time.ts.
export function formatRfc3339(unixNanos: bigint): string {
  const nano = formatRFC3339Nano(unixNanos);
  const dot = nano.indexOf(".");
  return dot === -1 ? nano : nano.slice(0, dot) + "Z";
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
