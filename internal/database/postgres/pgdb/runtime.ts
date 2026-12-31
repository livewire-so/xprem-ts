// Hand-written runtime for the generated query layer (db.ts,
// models.ts, queries.sql.ts, serving_updates.sql.ts in this
// directory, emitted by scripts/porting/generate-pgdb.mjs). The
// generated files contain only per-query SQL text, parameter/row
// shapes and positional mapping; everything with semantics lives
// here once: the frozen executor interface (stage4-freeze.md D-4),
// the DbError shape, timestamptz as bigint nanoseconds (D-13), the
// pgtype NULL-vs-zero rules (PORTING.md section 10) and the
// per-column-type codecs the generator selects from.
//
// Driver contract (what a platform adapter must deliver for the
// codecs below to be exact; D-4 type parsers): int8 as exact string
// (never Number), numeric as string, timestamptz as raw ISO
// DateStyle text, bytea as Uint8Array, uuid as string, arrays as JS
// arrays with null elements preserved, jsonb as the parsed value
// (or raw text; both are accepted), interval as raw text. An
// adapter that hands back Date/number-truncated values violates
// D-4/D-13 before this layer ever sees them. The adapter pins
// DateStyle=ISO and IntervalStyle=postgres on every connection it
// hands out (startup parameters or SET at connect, re-applied when
// a pooled connection is reset): the timestamptz/interval codecs
// parse exactly those text forms and reject anything else, so a
// server or role default drifting to another style must never
// reach them. The full Executor contract — nested transactions,
// multi-statement text, signal meaning — is stated on the
// interface below; an adapter that cannot honor a clause fails
// closed at wiring time instead of approximating it.

import { KeysConfig, SigningKey, type SigningKeys } from "../../../../config/apps.ts";
import { sprintf } from "../../../gostd/fmt.ts";
import { stringFromUtf8, utf8Bytes } from "../../../gostd/strings.ts";
import { PortError } from "../../../types/errors.ts";

// --- Frozen executor interface (D-4, verbatim shape) ---------------

export interface QueryResult {
  rows: unknown[][]; // positional, generated layer maps by index
  rowCount: number; // rows affected/returned, driver-reported
}

export type IsolationLevel =
  "readCommitted" | "repeatableRead" | "serializable";

// Executor is the one driver seam every database caller goes
// through. The contract an adapter must implement, clause by
// clause (each exists because a caller already relies on it):
//
// query:
//   - Rows are positional (unknown[][]) in result-column order;
//     rowCount is the driver-reported affected/returned count.
//     Server errors cross only as DbError; driver error objects
//     never cross (see DbError below).
//   - Empty params with multi-statement text executes through the
//     simple query protocol, so goose SQL sections and DDL batches
//     run as written; the extended protocol rejects multi-statement
//     text, so routing empty-params text through it is a contract
//     violation, not a fallback. With params, text is a single
//     statement and params bind positionally ($1..$n).
//   - signal aborts this query: the adapter cancels it server-side
//     (cancel request, or destroys the connection when cancellation
//     is impossible) and rejects. An already-aborted signal rejects
//     without executing. Omitting the signal means no caller
//     deadline; the adapter imposes none of its own.
//   - Queries issued on a transaction executor run on that
//     transaction's one connection, serialized by the adapter;
//     queries on a pool executor may use any pooled connection.
//
// transaction:
//   - fn runs inside one transaction on one connection. fn's error
//     propagates unwrapped after rollback; a commit failure
//     rejects instead of resolving. isolation/readOnly apply to
//     the outermost transaction only.
//   - Nesting is a SAVEPOINT on the same connection, never a
//     second pool checkout: transaction() called on a transaction
//     executor issues SAVEPOINT, RELEASE on success and ROLLBACK
//     TO SAVEPOINT (then RELEASE) on fn's error, so an inner
//     failure the caller catches leaves the outer transaction
//     usable. A second checkout deadlocks a pool of one (the
//     migration runner holding the goose transaction while a Go
//     migration opened its own is the case this clause exists
//     for). isolation/readOnly on a nested call cannot take
//     effect mid-transaction, so the adapter rejects them there
//     instead of silently ignoring them.
//   - signal governs begin and fn's execution: aborting while fn
//     runs rolls the transaction back and rejects. Once fn has
//     resolved, commit runs to a known outcome and a late abort
//     does not rewrite it — the caller must never be told
//     "canceled" for a transaction that committed. Hold-style
//     callers that keep a transaction open past acquisition
//     (advisory_lock.ts) detach the caller signal themselves;
//     adapters never invent that detachment.
export interface Executor {
  query(
    text: string,
    params: unknown[],
    signal?: AbortSignal,
  ): Promise<QueryResult>;
  transaction<T>(
    fn: (tx: Executor) => Promise<T>,
    options?: {
      isolation?: IsolationLevel;
      readOnly?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<T>;
}

// DbError is the one error shape that crosses the executor
// interface (D-4): a PortError with code "DbError" carrying the
// SQLSTATE and the server fields repositories branch on. Driver
// error objects never cross. Connection-level failures have
// sqlState null and are distinguishable by that alone.
export interface DbErrorFields {
  sqlState?: string | null;
  constraint?: string | null;
  table?: string | null;
  column?: string | null;
  detail?: string | null;
}

export class DbError extends PortError {
  readonly sqlState: string | null;
  readonly constraint: string | null;
  readonly table: string | null;
  readonly column: string | null;
  readonly detail: string | null;

  constructor(
    message: string,
    fields?: DbErrorFields,
    causes?: unknown[],
  ) {
    super(message, { code: "DbError", causes });
    this.sqlState = fields?.sqlState ?? null;
    this.constraint = fields?.constraint ?? null;
    this.table = fields?.table ?? null;
    this.column = fields?.column ?? null;
    this.detail = fields?.detail ?? null;
  }
}

// errNoRows is pgx.ErrNoRows: a :one query that matched nothing.
// Identity is the check (errorsIs), never the message.
export const errNoRows = new PortError("no rows in result set", {
  code: "ErrNoRows",
});

// CommandTag is pgconn.CommandTag reduced to what callers read:
// RowsAffected. The full tag string ("UPDATE 3") is driver text the
// port does not reproduce; rowCount is the observable part.
export class CommandTag {
  readonly affected: bigint;

  constructor(affected: bigint) {
    this.affected = affected;
  }

  rowsAffected(): bigint {
    return this.affected;
  }
}

// --- timestamptz: bigint nanoseconds (D-13) -------------------------
//
// PostgreSQL stores microseconds; the text form under
// DateStyle=ISO is "YYYY-MM-DD HH:MM:SS[.ffffff]+HH[:MM[:SS]]" with
// a trailing " BC" for BC years and years wider than four digits
// printed in full. infinity/-infinity have no bigint
// representation and are rejected, never mapped to a sentinel
// instant (D-13 amendment). Offset seconds (historical LMT offsets
// such as +05:53:28) are accepted. The scalar is the instant;
// formatting is UTC, so an offset input re-formats in +00 form
// (instant-equal, not byte-equal).

const NANOS_PER_SECOND = 1_000_000_000n;
const SECONDS_PER_DAY = 86_400n;

// Days from civil date (Howard Hinnant's algorithm), astronomical
// year numbering: year 0 is 1 BC, year -4712 is 4713 BC. Exact in
// bigint for the whole PostgreSQL range (4713 BC .. 294276 AD).
function daysFromCivil(year: bigint, month: bigint, day: bigint): bigint {
  const y = month <= 2n ? year - 1n : year;
  const era = (y >= 0n ? y : y - 399n) / 400n;
  const yoe = y - era * 400n; // [0, 399]
  const mp = month > 2n ? month - 3n : month + 9n; // [0, 11]
  const doy = (153n * mp + 2n) / 5n + day - 1n;
  const doe = yoe * 365n + yoe / 4n - yoe / 100n + doy;
  return era * 146_097n + doe - 719_468n;
}

function civilFromDays(z: bigint): [bigint, bigint, bigint] {
  const shifted = z + 719_468n;
  const era = (shifted >= 0n ? shifted : shifted - 146_096n) / 146_097n;
  const doe = shifted - era * 146_097n; // [0, 146096]
  const yoe =
    (doe - doe / 1460n + doe / 36_524n - doe / 146_096n) / 365n;
  const y = yoe + era * 400n;
  const doy = doe - (365n * yoe + yoe / 4n - yoe / 100n);
  const mp = (5n * doy + 2n) / 153n;
  const day = doy - (153n * mp + 2n) / 5n + 1n;
  const month = mp < 10n ? mp + 3n : mp - 9n;
  return [month <= 2n ? y + 1n : y, month, day];
}

function isLeapYear(year: bigint): boolean {
  // Astronomical numbering: year 0 (1 BC) is a leap year in the
  // proleptic Gregorian calendar PostgreSQL uses.
  const mod = (a: bigint, b: bigint): bigint => ((a % b) + b) % b;
  return mod(year, 4n) === 0n && (mod(year, 100n) !== 0n || mod(year, 400n) === 0n);
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const timestamptzPattern =
  /^(\d+)-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?([+-]\d{2}(?::\d{2}(?::\d{2})?)?)( BC)?$/;

// parsePgTimestamptz parses PostgreSQL ISO-DateStyle timestamptz
// text to bigint nanoseconds since the Unix epoch. Anything else
// (another DateStyle, infinity, a date without a time) is an
// error: silently guessing a format is how instants shift.
export function parsePgTimestamptz(text: string): bigint {
  if (text === "infinity" || text === "-infinity") {
    throw new PortError(
      sprintf(
        "timestamptz %q has no bigint nanosecond representation (D-13)",
        text,
      ),
    );
  }
  const match = timestamptzPattern.exec(text);
  if (match === null) {
    throw new PortError(
      sprintf("cannot parse timestamptz text %q as ISO DateStyle", text),
    );
  }
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, fracText, offsetText, bcText] =
    match;
  const printedYear = BigInt(yearText);
  if (printedYear === 0n) {
    // PostgreSQL has no year zero in either era.
    throw new PortError(
      sprintf("cannot parse timestamptz text %q: year zero does not exist", text),
    );
  }
  const year = bcText !== undefined ? 1n - printedYear : printedYear;
  const month = BigInt(monthText);
  const day = BigInt(dayText);
  const hour = BigInt(hourText);
  const minute = BigInt(minuteText);
  const second = BigInt(secondText);
  if (month < 1n || month > 12n) {
    throw new PortError(sprintf("timestamptz %q: month out of range", text));
  }
  const monthLength =
    DAYS_IN_MONTH[Number(month) - 1] + (month === 2n && isLeapYear(year) ? 1 : 0);
  if (day < 1n || day > BigInt(monthLength)) {
    throw new PortError(sprintf("timestamptz %q: day out of range", text));
  }
  if (hour > 23n || minute > 59n || second > 59n) {
    throw new PortError(sprintf("timestamptz %q: time out of range", text));
  }
  const micros =
    fracText === undefined ? 0n : BigInt(fracText.padEnd(6, "0"));
  const offsetSign = offsetText.startsWith("-") ? -1n : 1n;
  const offsetParts = offsetText.slice(1).split(":");
  const offsetHour = BigInt(offsetParts[0]);
  const offsetMinute = offsetParts.length > 1 ? BigInt(offsetParts[1]) : 0n;
  const offsetSecond = offsetParts.length > 2 ? BigInt(offsetParts[2]) : 0n;
  if (offsetHour > 15n || offsetMinute > 59n || offsetSecond > 59n) {
    throw new PortError(sprintf("timestamptz %q: offset out of range", text));
  }
  const offsetSeconds =
    offsetSign * (offsetHour * 3600n + offsetMinute * 60n + offsetSecond);
  const days = daysFromCivil(year, month, day);
  const epochSeconds =
    days * SECONDS_PER_DAY +
    hour * 3600n +
    minute * 60n +
    second -
    offsetSeconds;
  return epochSeconds * NANOS_PER_SECOND + micros * 1000n;
}

// formatPgTimestamptz renders bigint nanoseconds as PostgreSQL
// ISO-DateStyle timestamptz text in UTC, for binding. PostgreSQL
// stores microseconds, so sub-microsecond digits cannot survive
// the column; they are truncated toward negative infinity (the
// floor the stored value takes), matching the loss Go's pgtype
// encoding already accepts. Values read back are always exact
// multiples of 1000.
export function formatPgTimestamptz(unixNanos: bigint): string {
  const microsTotal = floorDiv(unixNanos, 1000n);
  const microsPerDay = SECONDS_PER_DAY * 1_000_000n;
  const days = floorDiv(microsTotal, microsPerDay);
  let rest = microsTotal - days * microsPerDay; // [0, microsPerDay)
  const [year, month, day] = civilFromDays(days);
  const hour = rest / 3_600_000_000n;
  rest -= hour * 3_600_000_000n;
  const minute = rest / 60_000_000n;
  rest -= minute * 60_000_000n;
  const second = rest / 1_000_000n;
  const micros = rest - second * 1_000_000n;
  const pad = (value: bigint, width: number): string =>
    value.toString().padStart(width, "0");
  let yearText: string;
  let eraText = "";
  if (year <= 0n) {
    yearText = pad(1n - year, 4);
    eraText = " BC";
  } else {
    yearText = pad(year, 4);
  }
  const fracText =
    micros === 0n
      ? ""
      : "." + pad(micros, 6).replace(/0+$/, "");
  return (
    `${yearText}-${pad(month, 2)}-${pad(day, 2)} ` +
    `${pad(hour, 2)}:${pad(minute, 2)}:${pad(second, 2)}${fracText}+00${eraText}`
  );
}

function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && (a < 0n) !== (b < 0n) ? q - 1n : q;
}

// --- UUID (pgtype.UUID, repository.ToPgUUID semantics) --------------
//
// google/uuid.Parse accepts exactly: canonical hyphenated, braced
// {canonical} (real braces only; a fake-brace x<uuid>y is
// rejected), urn:uuid:canonical, and 32 raw hex digits, in either
// case. A malformed id maps to SQL NULL through toPgUUID, never
// to the zero UUID (PORTING.md section 10 pilot rule).

const uuidHex = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const uuidPatterns: [RegExp, number][] = [
  [new RegExp(`^${uuidHex}$`), 0],
  [new RegExp(`^\\{${uuidHex}\\}$`), 1],
  [new RegExp(`^urn:uuid:${uuidHex}$`), 9],
  [/^[0-9a-fA-F]{32}$/, -1],
];

// parseUuidCanonical returns the lowercase canonical form, or null
// when uuid.Parse would reject the input.
export function parseUuidCanonical(id: string): string | null {
  for (const [pattern, prefixLength] of uuidPatterns) {
    if (!pattern.test(id)) {
      continue;
    }
    if (prefixLength === -1) {
      const raw = id.toLowerCase();
      return (
        `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-` +
        `${raw.slice(16, 20)}-${raw.slice(20)}`
      );
    }
    return id.slice(prefixLength, prefixLength + 36).toLowerCase();
  }
  return null;
}

// toPgUUID is repository.ToPgUUID: malformed maps to SQL NULL.
export function toPgUUID(id: string): string | null {
  return parseUuidCanonical(id);
}

// --- Interval (pgtype.Interval) --------------------------------------

// PgInterval is pgtype.Interval: months, days and microseconds are
// independent fields in PostgreSQL, not a single duration.
export interface PgInterval {
  months: number;
  days: number;
  microseconds: bigint;
}

export function formatPgInterval(interval: PgInterval): string {
  const sign = interval.microseconds < 0n ? "-" : "";
  const absMicros =
    interval.microseconds < 0n
      ? -interval.microseconds
      : interval.microseconds;
  const hours = absMicros / 3_600_000_000n;
  const minutes = (absMicros % 3_600_000_000n) / 60_000_000n;
  const seconds = (absMicros % 60_000_000n) / 1_000_000n;
  const micros = absMicros % 1_000_000n;
  const pad = (value: bigint): string => value.toString().padStart(2, "0");
  const frac =
    micros === 0n
      ? ""
      : "." + micros.toString().padStart(6, "0").replace(/0+$/, "");
  return (
    `${interval.months} mons ${interval.days} days ` +
    `${sign}${pad(hours)}:${pad(minutes)}:${pad(seconds)}${frac}`
  );
}

const intervalPattern =
  /^(?:(-?\d+) years? )?(?:(-?\d+) mons? )?(?:(-?\d+) days? )?(?:(-)?(\d+):(\d{2}):(\d{2})(?:\.(\d{1,6}))?)?$/;

// parsePgInterval parses the default (postgres) IntervalStyle text
// a driver returns as raw text: "1 year 2 mons 3 days 04:05:06".
export function parsePgInterval(text: string): PgInterval {
  const match = intervalPattern.exec(text.trim());
  if (
    match === null ||
    (match[1] === undefined &&
      match[2] === undefined &&
      match[3] === undefined &&
      match[5] === undefined)
  ) {
    throw new PortError(sprintf("cannot parse interval text %q", text));
  }
  const years = match[1] === undefined ? 0 : Number(match[1]);
  const months = match[2] === undefined ? 0 : Number(match[2]);
  const days = match[3] === undefined ? 0 : Number(match[3]);
  let microseconds = 0n;
  if (match[5] !== undefined) {
    microseconds =
      BigInt(match[5]) * 3_600_000_000n +
      BigInt(match[6]) * 60_000_000n +
      BigInt(match[7]) * 1_000_000n +
      (match[8] === undefined
        ? 0n
        : BigInt(match[8].padEnd(6, "0")));
    if (match[4] !== undefined) {
      microseconds = -microseconds;
    }
  }
  return { months: years * 12 + months, days, microseconds };
}

// --- JSONB-typed columns (sqlc overrides) ----------------------------

// TODO(port): UpdateAssetMapping/ShapedAsset/SourcemapIndexStatus
// move to internal/types/types.ts when that file ports; the shapes
// are frozen here so the generated layer and its callers do not
// fork them (gap: types.go not yet ported)
export interface ShapedAsset {
  hash: string;
  key: string;
  fileExtension: string;
  contentType: string;
}

export interface UpdateAssetMapping {
  launchAsset: ShapedAsset;
  assets: ShapedAsset[] | null;
  configFiles?: { path: string; hash: string }[] | null;
}

export type SourcemapIndexStatus = string;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// jsonbValue normalizes a driver jsonb value to the parsed form:
// the D-4 contract is the parsed value, raw text/bytes are also
// accepted so an adapter returning either stays exact.
function jsonbValue(value: unknown): unknown {
  if (typeof value === "string") {
    return JSON.parse(value) as unknown;
  }
  if (value instanceof Uint8Array) {
    return JSON.parse(stringFromUtf8(value)) as unknown;
  }
  return value;
}

function decodeShapedAsset(value: unknown): ShapedAsset {
  if (!isRecord(value)) {
    throw new PortError("cannot scan jsonb value into ShapedAsset");
  }
  return {
    hash: decodeString(value["hash"]),
    key: decodeString(value["key"]),
    fileExtension: decodeString(value["fileExtension"]),
    contentType: decodeString(value["contentType"]),
  };
}

export function decodeUpdateAssetMapping(
  value: unknown,
): UpdateAssetMapping | null {
  if (value === null || value === undefined) {
    return null;
  }
  const parsed = jsonbValue(value);
  if (!isRecord(parsed)) {
    throw new PortError("cannot scan jsonb value into UpdateAssetMapping");
  }
  const assets = parsed["assets"];
  const configFiles = parsed["configFiles"];
  const mapping: UpdateAssetMapping = {
    launchAsset: decodeShapedAsset(parsed["launchAsset"]),
    assets:
      assets === null || assets === undefined
        ? null
        : (assets as unknown[]).map(decodeShapedAsset),
  };
  if (configFiles !== null && configFiles !== undefined) {
    mapping.configFiles = (configFiles as unknown[]).map((entry) => {
      if (!isRecord(entry)) {
        throw new PortError("cannot scan jsonb value into ConfigFile");
      }
      return {
        path: decodeString(entry["path"]),
        hash: decodeString(entry["hash"]),
      };
    });
  }
  return mapping;
}

function encodeShapedAsset(asset: ShapedAsset): Record<string, unknown> {
  return {
    hash: asset.hash,
    key: asset.key,
    fileExtension: asset.fileExtension,
    contentType: asset.contentType,
  };
}

// encodeUpdateAssetMapping is UpdateAssetMapping.Value(): Go JSON
// field order, configFiles omitted when empty (omitempty).
export function encodeUpdateAssetMapping(
  mapping: UpdateAssetMapping | null,
): string | null {
  if (mapping === null) {
    return null;
  }
  const value: Record<string, unknown> = {
    launchAsset: encodeShapedAsset(mapping.launchAsset),
    assets:
      mapping.assets === null
        ? null
        : mapping.assets.map(encodeShapedAsset),
  };
  if (
    mapping.configFiles !== null &&
    mapping.configFiles !== undefined &&
    mapping.configFiles.length > 0
  ) {
    value["configFiles"] = mapping.configFiles.map((entry) => ({
      path: entry.path,
      hash: entry.hash,
    }));
  }
  return JSON.stringify(value);
}

type KeysConfigStringField =
  | "mode"
  | "publicPath"
  | "privatePath"
  | "publicSecretId"
  | "privateSecretId"
  | "publicB64"
  | "privateB64"
  | "sealedPublicKey"
  | "sealedPrivateKey"
  | "publicSecretVersionName"
  | "privateSecretVersionName";

const keysConfigJsonFields: [string, KeysConfigStringField][] = [
  ["mode", "mode"],
  ["publicPath", "publicPath"],
  ["privatePath", "privatePath"],
  ["publicSecretId", "publicSecretId"],
  ["privateSecretId", "privateSecretId"],
  ["publicB64", "publicB64"],
  ["privateB64", "privateB64"],
  ["sealedPublicKey", "sealedPublicKey"],
  ["sealedPrivateKey", "sealedPrivateKey"],
  ["publicSecretVersionName", "publicSecretVersionName"],
  ["privateSecretVersionName", "privateSecretVersionName"],
];

// decodeSigningKeys scans the apps.additional_signing_keys jsonb
// object into config.SigningKeys. JSON null and SQL NULL both
// arrive as null here and stay null (the D-4 jsonb caveat: they
// are indistinguishable client-side and must not be branched on).
export function decodeSigningKeys(value: unknown): SigningKeys | null {
  if (value === null || value === undefined) {
    return null;
  }
  const parsed = jsonbValue(value);
  if (!isRecord(parsed)) {
    throw new PortError("cannot scan jsonb value into SigningKeys");
  }
  const keys: SigningKeys = new Map();
  for (const [id, entry] of Object.entries(parsed)) {
    if (!isRecord(entry) || !isRecord(entry["keys"])) {
      throw new PortError("cannot scan jsonb value into SigningKey");
    }
    const keysConfig = new KeysConfig();
    for (const [jsonName, field] of keysConfigJsonFields) {
      const fieldValue = entry["keys"][jsonName];
      if (fieldValue !== undefined) {
        keysConfig[field] = decodeString(fieldValue);
      }
    }
    const createdAt = entry["createdAt"];
    keys.set(
      id,
      new SigningKey({
        keys: keysConfig,
        createdAt:
          createdAt === undefined ? 0n : decodeInt64(createdAt),
      }),
    );
  }
  return keys;
}

// --- Per-type codecs selected by the generator -----------------------
//
// Decode is strict: a NULL into a non-null Go field, or a driver
// value of the wrong shape, is an error, exactly as pgx Scan
// errors. Nothing is coerced through Number where precision could
// be lost (int8), and nothing is stringified into existence.

function scanError(what: string, value: unknown): PortError {
  return new PortError(
    sprintf(
      "cannot scan %s into %s",
      value === null ? "NULL" : typeof value,
      what,
    ),
  );
}

export function decodeString(value: unknown): string {
  if (typeof value !== "string") throw scanError("string", value);
  return value;
}

export function decodeNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return decodeString(value);
}

export function decodeInt64(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && /^-?\d+$/.test(value)) {
    return BigInt(value);
  }
  if (
    typeof value === "number" &&
    Number.isSafeInteger(value)
  ) {
    return BigInt(value);
  }
  throw scanError("int64", value);
}

export function decodeNullableInt64(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  return decodeInt64(value);
}

export function decodeInt32(value: unknown): number {
  const wide = decodeInt64(value);
  if (wide < -2_147_483_648n || wide > 2_147_483_647n) {
    throw scanError("int32", value);
  }
  return Number(wide);
}

export function decodeNullableInt32(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return decodeInt32(value);
}

export function decodeBool(value: unknown): boolean {
  if (typeof value !== "boolean") throw scanError("bool", value);
  return value;
}

export function decodeNullableBool(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  return decodeBool(value);
}

export function decodeFloat64(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  throw scanError("float64", value);
}

export function decodeNullableFloat64(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return decodeFloat64(value);
}

// decodeBytes is a []byte column: bytea arrives as Uint8Array,
// jsonb as raw text or the parsed value (re-encoded; PostgreSQL
// already normalized the stored jsonb, so the bytes are the
// normalized form either way). NULL stays null (Go nil slice).
export function decodeBytes(value: unknown): Uint8Array | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (typeof value === "string") return utf8Bytes(value);
  return utf8Bytes(JSON.stringify(value));
}

export function decodeUuid(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw scanError("pgtype.UUID", value);
  const canonical = parseUuidCanonical(value);
  if (canonical === null) throw scanError("pgtype.UUID", value);
  return canonical;
}

export function decodeTimestamptz(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw scanError("pgtype.Timestamptz", value);
  }
  return parsePgTimestamptz(value);
}

export function decodeInterval(value: unknown): PgInterval | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw scanError("pgtype.Interval", value);
  }
  return parsePgInterval(value);
}

// decodePrefix is a netip.Prefix (inet) value kept in its text
// form; the driver returns PostgreSQL's inet text verbatim.
export function decodePrefix(value: unknown): string {
  const text = decodeString(value);
  if (text === "") throw scanError("netip.Prefix", value);
  return text;
}

export function decodeStatus(value: unknown): SourcemapIndexStatus {
  return decodeString(value);
}

export function decodeUnknown(value: unknown): unknown {
  return value === undefined ? null : value;
}

function decodeArray<T>(
  value: unknown,
  what: string,
  element: (entry: unknown) => T,
): T[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) throw scanError(what, value);
  return value.map(element);
}

export function decodeStringArray(
  value: unknown,
): (string | null)[] | null {
  return decodeArray(value, "[]string", decodeNullableString);
}

export function decodeInt64Array(
  value: unknown,
): (bigint | null)[] | null {
  return decodeArray(value, "[]int64", decodeNullableInt64);
}

export function decodeInt32Array(
  value: unknown,
): (number | null)[] | null {
  return decodeArray(value, "[]int32", decodeNullableInt32);
}

export function decodeUuidArray(
  value: unknown,
): (string | null)[] | null {
  return decodeArray(value, "[]pgtype.UUID", decodeUuid);
}

export function decodeBytesArray(
  value: unknown,
): (Uint8Array | null)[] | null {
  return decodeArray(value, "[][]byte", decodeBytes);
}

export function decodePrefixArray(
  value: unknown,
): (string | null)[] | null {
  return decodeArray(value, "[]netip.Prefix", (entry) =>
    entry === null || entry === undefined ? null : decodePrefix(entry),
  );
}

// Encode side: parameters in the exact scalar form the adapter
// binds. int8 binds as its exact decimal string, timestamptz as
// ISO text, jsonb byte slices as text; NULL is null everywhere a
// pgtype/pointer zero value binds NULL (never ""/0/zero UUID).

export function encodeString(value: string): string {
  return value;
}

export function encodeNullableString(value: string | null): string | null {
  return value;
}

export function encodeInt64(value: bigint): string {
  return value.toString();
}

export function encodeNullableInt64(value: bigint | null): string | null {
  return value === null ? null : value.toString();
}

export function encodeInt32(value: number): number {
  if (!Number.isInteger(value)) throw scanError("int32", value);
  return value;
}

export function encodeNullableInt32(value: number | null): number | null {
  return value === null ? null : encodeInt32(value);
}

export function encodeBool(value: boolean): boolean {
  return value;
}

export function encodeNullableBool(value: boolean | null): boolean | null {
  return value;
}

export function encodeNullableFloat64(value: number | null): number | null {
  return value;
}

export function encodeBytes(value: Uint8Array | null): string | null {
  return value === null ? null : stringFromUtf8(value);
}

export function encodeUuid(value: string | null): string | null {
  if (value === null) return null;
  const canonical = parseUuidCanonical(value);
  if (canonical === null) {
    // A non-null malformed uuid parameter binds NULL, the same
    // observable outcome as pgtype.UUID{Valid:false}.
    return null;
  }
  return canonical;
}

export function encodeTimestamptz(value: bigint | null): string | null {
  return value === null ? null : formatPgTimestamptz(value);
}

export function encodeInterval(value: PgInterval | null): string | null {
  return value === null ? null : formatPgInterval(value);
}

export function encodeStatus(value: SourcemapIndexStatus): string {
  return value;
}

export function encodeUnknown(value: unknown): unknown {
  return value === undefined ? null : value;
}

function encodeArray<T, U>(
  value: T[] | null,
  element: (entry: T) => U,
): U[] | null {
  return value === null ? null : value.map(element);
}

export function encodeStringArray(
  value: (string | null)[] | null,
): (string | null)[] | null {
  return encodeArray(value, encodeNullableString);
}

export function encodeInt64Array(
  value: (bigint | null)[] | null,
): (string | null)[] | null {
  return encodeArray(value, encodeNullableInt64);
}

export function encodeInt32Array(
  value: (number | null)[] | null,
): (number | null)[] | null {
  return encodeArray(value, encodeNullableInt32);
}

export function encodeUuidArray(
  value: (string | null)[] | null,
): (string | null)[] | null {
  return encodeArray(value, encodeUuid);
}

export function encodeBytesArray(
  value: (Uint8Array | null)[] | null,
): (string | null)[] | null {
  return encodeArray(value, encodeBytes);
}

export function encodePrefixArray(
  value: (string | null)[] | null,
): (string | null)[] | null {
  return encodeArray(value, encodeNullableString);
}
