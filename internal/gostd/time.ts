// time package subset (PORTING.md section 8): GoTime carries
// nanoseconds since the Unix epoch as bigint so sub-millisecond
// precision and the year-1 zero time survive; a JS Date (millisecond
// number) cannot represent either. Formatting/parsing is the
// RFC3339Nano form time.Time marshals as in JSON, in UTC.

import { GoStdError } from "./errors.ts";
import { goQuote } from "./strconv.ts";

export interface GoTime {
  readonly unixNanos: bigint;
}

// time.Time{} zero value: January 1, year 1, 00:00:00 UTC.
export const zeroGoTime: GoTime = { unixNanos: -62135596800000000000n };

const NANOS_PER_SECOND = 1000000000n;
const SECONDS_PER_DAY = 86400n;

// time.Unix(sec, nsec): nsec may be outside [0, 1e9) and is normalized.
export function goTimeFromUnix(sec: bigint, nsec: bigint): GoTime {
  return { unixNanos: sec * NANOS_PER_SECOND + nsec };
}

export function goTimeFromUnixMilli(ms: bigint): GoTime {
  return { unixNanos: ms * 1000000n };
}

export function goTimeIsZero(t: GoTime): boolean {
  return t.unixNanos === zeroGoTime.unixNanos;
}

export function goTimeEqual(a: GoTime, b: GoTime): boolean {
  return a.unixNanos === b.unixNanos;
}

export function goTimeBefore(a: GoTime, b: GoTime): boolean {
  return a.unixNanos < b.unixNanos;
}

export function goTimeAfter(a: GoTime, b: GoTime): boolean {
  return a.unixNanos > b.unixNanos;
}

// time.Time.Compare.
export function goTimeCompare(a: GoTime, b: GoTime): number {
  if (a.unixNanos < b.unixNanos) return -1;
  if (a.unixNanos > b.unixNanos) return 1;
  return 0;
}

const DURATION_MAX = 2n ** 63n - 1n;
const DURATION_MIN = -(2n ** 63n);

// time.Time.Sub: a duration in nanoseconds, saturating at the int64
// duration bounds when the difference overflows.
export function goTimeSub(a: GoTime, b: GoTime): bigint {
  const diff = a.unixNanos - b.unixNanos;
  if (diff > DURATION_MAX) return DURATION_MAX;
  if (diff < DURATION_MIN) return DURATION_MIN;
  return diff;
}

// time.Time.Add with a nanosecond duration.
export function goTimeAdd(t: GoTime, durationNanos: bigint): GoTime {
  return { unixNanos: t.unixNanos + durationNanos };
}

// t.Unix(): whole seconds since the epoch, floor for negative times
// with a nanosecond remainder (Go returns the second containing t).
export function goTimeUnixSeconds(t: GoTime): bigint {
  const sec = t.unixNanos / NANOS_PER_SECOND;
  return t.unixNanos % NANOS_PER_SECOND < 0n ? sec - 1n : sec;
}

// t.UnixMilli().
export function goTimeUnixMilli(t: GoTime): bigint {
  const ms = t.unixNanos / 1000000n;
  return t.unixNanos % 1000000n < 0n ? ms - 1n : ms;
}

function civilFromDays(z: bigint): [bigint, bigint, bigint] {
  // Howard Hinnant's civil_from_days, shifted so day 0 is 1970-01-01.
  const shifted = z + 719468n;
  const era = (shifted >= 0n ? shifted : shifted - 146096n) / 146097n;
  const doe = shifted - era * 146097n;
  const yoe = (doe - doe / 1460n + doe / 36524n - doe / 146096n) / 365n;
  const y = yoe + era * 400n;
  const doy = doe - (365n * yoe + yoe / 4n - yoe / 100n);
  const mp = (5n * doy + 2n) / 153n;
  const d = doy - (153n * mp + 2n) / 5n + 1n;
  const m = mp + (mp < 10n ? 3n : -9n);
  return [m <= 2n ? y + 1n : y, m, d];
}

function daysFromCivil(y: bigint, m: bigint, d: bigint): bigint {
  const yy = m <= 2n ? y - 1n : y;
  const era = (yy >= 0n ? yy : yy - 399n) / 400n;
  const yoe = yy - era * 400n;
  const mp = m > 2n ? m - 3n : m + 9n;
  const doy = (153n * mp + 2n) / 5n + d - 1n;
  const doe = yoe * 365n + yoe / 4n - yoe / 100n + doy;
  return era * 146097n + doe - 719468n;
}

function isLeapYear(year: bigint): boolean {
  return year % 4n === 0n && (year % 100n !== 0n || year % 400n === 0n);
}

function daysInMonth(year: bigint, month: bigint): bigint {
  switch (month) {
    case 2n:
      return isLeapYear(year) ? 29n : 28n;
    case 4n: case 6n: case 9n: case 11n:
      return 30n;
    default:
      return 31n;
  }
}

// time.Time marshals as RFC3339Nano in its location; gostd times are
// UTC, so the zone is Z. Trailing fraction zeros are trimmed, the
// fraction is omitted when zero, and years outside [0, 9999] are a
// marshal error in Go.
export function formatGoTimeRFC3339Nano(t: GoTime): string {
  let seconds = t.unixNanos / NANOS_PER_SECOND;
  let nanos = t.unixNanos % NANOS_PER_SECOND;
  if (nanos < 0n) {
    nanos += NANOS_PER_SECOND;
    seconds -= 1n;
  }
  const days =
    seconds / SECONDS_PER_DAY - (seconds % SECONDS_PER_DAY < 0n ? 1n : 0n);
  const secsOfDay = seconds - days * SECONDS_PER_DAY;
  const [year, month, day] = civilFromDays(days);
  if (year < 0n || year > 9999n) {
    throw new GoStdError("Time.MarshalJSON: year outside of range [0,9999]");
  }
  const hh = secsOfDay / 3600n;
  const mm = (secsOfDay % 3600n) / 60n;
  const ss = secsOfDay % 60n;
  const pad = (v: bigint, w: number): string => String(v).padStart(w, "0");
  let out =
    `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}` +
    `T${pad(hh, 2)}:${pad(mm, 2)}:${pad(ss, 2)}`;
  if (nanos !== 0n) {
    out += "." + pad(nanos, 9).replace(/0+$/, "");
  }
  return out + "Z";
}

// Parses the RFC3339Nano form Go's time.Time JSON unmarshal accepts.
// Offset forms are accepted and normalized to UTC; Go keeps the parsed
// location, which is observable only through formatting in that zone -
// gostd formats and compares in UTC. Field ranges are validated the
// way Go validates them (month/day including leap years, clock fields,
// offset fields); a leap second (60) is rejected, as Go rejects it.
export function parseGoTimeRFC3339Nano(s: string): GoTime {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(
      s,
    );
  if (match === null) {
    throw new GoStdError(
      `parsing time ${goQuote(s)} as "2006-01-02T15:04:05.999999999Z07:00": cannot parse`,
    );
  }
  const [, y, mo, d, h, mi, sec, frac, zone] = match;
  const year = BigInt(y);
  const month = BigInt(mo);
  const day = BigInt(d);
  const outOfRange = (what: string): GoStdError =>
    new GoStdError(`parsing time ${goQuote(s)}: ${what} out of range`);
  if (month < 1n || month > 12n) throw outOfRange("month");
  if (day < 1n || day > daysInMonth(year, month)) throw outOfRange("day");
  if (BigInt(h) > 23n) throw outOfRange("hour");
  if (BigInt(mi) > 59n) throw outOfRange("minute");
  if (BigInt(sec) > 59n) throw outOfRange("second");
  let offsetSeconds = 0n;
  if (zone !== "Z") {
    const offsetHour = BigInt(zone.slice(1, 3));
    const offsetMinute = BigInt(zone.slice(4, 6));
    if (offsetHour > 23n || offsetMinute > 59n) {
      throw outOfRange("timezone offset");
    }
    const sign = zone.startsWith("-") ? -1n : 1n;
    offsetSeconds = sign * (offsetHour * 3600n + offsetMinute * 60n);
  }
  const days = daysFromCivil(year, month, day);
  const seconds =
    days * SECONDS_PER_DAY +
    BigInt(h) * 3600n +
    BigInt(mi) * 60n +
    BigInt(sec) -
    offsetSeconds;
  const nanos = frac === undefined ? 0n : BigInt(frac.padEnd(9, "0"));
  return { unixNanos: seconds * NANOS_PER_SECOND + nanos };
}
