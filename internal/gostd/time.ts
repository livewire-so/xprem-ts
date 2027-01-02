// time package subset (PORTING.md section 8, frozen in
// docs/porting/interface-decisions.md sections 1 and 12): a time value is a
// bigint nanosecond count since the Unix epoch - the same scalar as
// the injected clock (internal/types/clock.ts) and the generated
// layer's timestamptz - so sub-millisecond precision and the year-1
// zero time survive; a JS Date (millisecond number) cannot represent
// either. There is no wrapper struct. Formatting/parsing is the
// RFC3339Nano form time.Time marshals as in JSON, in UTC.

import { PortError } from "../types/errors.ts";
import { quote } from "./strconv.ts";
import { utf8Bytes } from "./strings.ts";

// time.Time{} zero value: January 1, year 1, 00:00:00 UTC, as
// nanoseconds since the Unix epoch.
export const zeroTime: bigint = -62135596800000000000n;

const NANOS_PER_SECOND = 1000000000n;
const SECONDS_PER_DAY = 86400n;

// time.Unix(sec, nsec): nsec may be outside [0, 1e9) and is normalized.
export function unix(sec: bigint, nsec: bigint): bigint {
  return sec * NANOS_PER_SECOND + nsec;
}

// time.UnixMilli(ms).
export function unixMilli(ms: bigint): bigint {
  return ms * 1000000n;
}

// t.IsZero().
export function timeIsZero(unixNanos: bigint): boolean {
  return unixNanos === zeroTime;
}

// t.Equal(u).
export function timeEqual(a: bigint, b: bigint): boolean {
  return a === b;
}

// t.Before(u).
export function timeBefore(a: bigint, b: bigint): boolean {
  return a < b;
}

// t.After(u).
export function timeAfter(a: bigint, b: bigint): boolean {
  return a > b;
}

// time.Time.Compare.
export function timeCompare(a: bigint, b: bigint): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

const DURATION_MAX = 2n ** 63n - 1n;
const DURATION_MIN = -(2n ** 63n);

// time.Time.Sub: a duration in nanoseconds, saturating at the int64
// duration bounds when the difference overflows.
export function timeSub(a: bigint, b: bigint): bigint {
  const diff = a - b;
  if (diff > DURATION_MAX) return DURATION_MAX;
  if (diff < DURATION_MIN) return DURATION_MIN;
  return diff;
}

// time.Time.Add with a nanosecond duration.
export function timeAdd(unixNanos: bigint, durationNanos: bigint): bigint {
  return unixNanos + durationNanos;
}

// t.Unix(): whole seconds since the epoch, floor for negative times
// with a nanosecond remainder (Go returns the second containing t).
export function timeUnix(unixNanos: bigint): bigint {
  const sec = unixNanos / NANOS_PER_SECOND;
  return unixNanos % NANOS_PER_SECOND < 0n ? sec - 1n : sec;
}

// t.UnixMilli().
export function timeUnixMilli(unixNanos: bigint): bigint {
  const ms = unixNanos / 1000000n;
  return unixNanos % 1000000n < 0n ? ms - 1n : ms;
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
export function formatRFC3339Nano(unixNanos: bigint): string {
  let seconds = unixNanos / NANOS_PER_SECOND;
  let nanos = unixNanos % NANOS_PER_SECOND;
  if (nanos < 0n) {
    nanos += NANOS_PER_SECOND;
    seconds -= 1n;
  }
  const days =
    seconds / SECONDS_PER_DAY - (seconds % SECONDS_PER_DAY < 0n ? 1n : 0n);
  const secsOfDay = seconds - days * SECONDS_PER_DAY;
  const [year, month, day] = civilFromDays(days);
  if (year < 0n || year > 9999n) {
    throw new PortError("Time.MarshalJSON: year outside of range [0,9999]");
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
// The fractional second accepts '.' or ',' and any digit count,
// truncating past nanoseconds, as Go's parser does. Offset forms
// are accepted and normalized to UTC: the frozen bigint scalar
// does not preserve the offset (decision recorded in
// interface-decisions.md section 12), so re-formatting an offset input
// yields the Z form of the same instant - instant-equal, not
// byte-equal. A call site that must preserve wire bytes keeps the
// original string. Field ranges are validated the way Go validates
// them; a leap second (60) is rejected, as Go rejects it.
export function parseRFC3339Nano(s: string): bigint {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:[.,](\d+))?(Z|[+-]\d{2}:\d{2})$/.exec(
      s,
    );
  if (match === null) {
    throw new PortError(
      `parsing time ${quote(s)} as "2006-01-02T15:04:05.999999999Z07:00": cannot parse`,
    );
  }
  const [, y, mo, d, h, mi, sec, frac, zone] = match;
  const year = BigInt(y);
  const month = BigInt(mo);
  const day = BigInt(d);
  const outOfRange = (what: string): PortError =>
    new PortError(`parsing time ${quote(s)}: ${what} out of range`);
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
  const nanos =
    frac === undefined ? 0n : BigInt(frac.slice(0, 9).padEnd(9, "0"));
  return seconds * NANOS_PER_SECOND + nanos;
}

// time.Duration is a nanosecond count (bigint here, as everywhere in
// this file). Duration.String: the largest unit is hours (no days);
// below one second it switches to ms/µs/ns with a trimmed fraction;
// zero is "0s". The µ is U+00B5, as Go prints.
export function formatDuration(durationNanos: bigint): string {
  if (durationNanos === 0n) return "0s";
  const sign = durationNanos < 0n ? "-" : "";
  const ns = durationNanos < 0n ? -durationNanos : durationNanos;
  if (ns < 1000n) return sign + ns + "ns";
  if (ns < 1000000n) return sign + durationDecimal(ns, 3) + "µs";
  if (ns < NANOS_PER_SECOND) return sign + durationDecimal(ns, 6) + "ms";
  const hours = ns / 3600000000000n;
  const minutes = (ns / 60000000000n) % 60n;
  const seconds = ns % 60000000000n;
  return (
    sign +
    (hours > 0n ? hours + "h" : "") +
    (hours > 0n || minutes > 0n ? minutes + "m" : "") +
    durationDecimal(seconds, 9) +
    "s"
  );
}

function durationDecimal(ns: bigint, places: number): string {
  const digits = String(ns).padStart(places + 1, "0");
  const fraction = digits.slice(-places).replace(/0+$/, "");
  return (
    digits.slice(0, -places) + (fraction === "" ? "" : "." + fraction)
  );
}

const DURATION_UNITS = new Map<string, bigint>([
  ["ns", 1n],
  ["us", 1000n],
  ["µs", 1000n], // U+00B5 micro sign
  ["μs", 1000n], // U+03BC Greek mu
  ["ms", 1000000n],
  ["s", NANOS_PER_SECOND],
  ["m", 60000000000n],
  ["h", 3600000000000n],
]);

// The time package quotes durations in errors with its own quoter,
// not strconv.Quote: bytes outside printable ASCII become \xNN per
// UTF-8 byte (so µ is "\xc2\xb5"), '"' and '\\' are escaped, and
// 0x7f stays literal.
function quoteDuration(s: string): string {
  let out = '"';
  for (const b of utf8Bytes(s)) {
    if (b === 0x22 || b === 0x5c) {
      out += "\\" + String.fromCharCode(b);
    } else if (b >= 0x20 && b <= 0x7f) {
      out += String.fromCharCode(b);
    } else {
      out += "\\x" + b.toString(16).padStart(2, "0");
    }
  }
  return out + '"';
}

// time.ParseDuration: a sequence of decimal numbers, each with an
// optional fraction and a unit suffix (ns/us/µs/μs/ms/s/m/h), an
// optional leading sign, and the special case "0" (also signed)
// needing no unit. Overflow past the int64 duration bounds - the
// negative bound admits 2^63 - is an "invalid duration" error, as
// in Go. The fraction is Go's leadingFraction: a uint64 accumulator
// that stops growing (and stops scaling) once it would overflow,
// consuming but ignoring the remaining digits, then one float64
// multiply. So a long run of 9s rounds the way Go rounds it, and a
// fraction with hundreds of digits neither overflows to Infinity
// nor loses the leading digits Go keeps.
export function parseDuration(s: string): bigint {
  const orig = s;
  const invalid = (): PortError =>
    new PortError(`time: invalid duration ${quoteDuration(orig)}`);
  let neg = false;
  if (s.startsWith("-") || s.startsWith("+")) {
    neg = s.startsWith("-");
    s = s.slice(1);
  }
  if (s === "" || s === "0") {
    if (s === "0") return 0n;
    throw invalid();
  }
  const limit = neg ? 2n ** 63n : DURATION_MAX;
  let total = 0n;
  while (s !== "") {
    if (!/[0-9.]/.test(s[0])) throw invalid();
    let i = 0;
    let value = 0n;
    while (i < s.length && s[i] >= "0" && s[i] <= "9") {
      value = value * 10n + BigInt(s[i]);
      // Go's leadingInt overflows above 2^63 before the unit is
      // even read, so this error precedes an unknown-unit error.
      if (value > 2n ** 63n) throw invalid();
      i++;
    }
    const pre = i > 0;
    let fraction = 0n;
    let scale = 1;
    let post = false;
    if (s[i] === ".") {
      i++;
      const fracStart = i;
      // leadingFraction's overflow guard: once the accumulator is
      // past (2^63-1)/10, or the next digit would push it past
      // 2^63, accumulation and scaling stop for good; the rest of
      // the digits are consumed and ignored.
      let overflow = false;
      while (i < s.length && s[i] >= "0" && s[i] <= "9") {
        if (!overflow) {
          if (fraction > (2n ** 63n - 1n) / 10n) {
            overflow = true;
          } else {
            const next = fraction * 10n + BigInt(s[i]);
            if (next > 2n ** 63n) {
              overflow = true;
            } else {
              fraction = next;
              scale *= 10;
            }
          }
        }
        i++;
      }
      post = i > fracStart;
    }
    if (!pre && !post) throw invalid();
    const unitStart = i;
    while (i < s.length && !/[0-9.]/.test(s[i])) i++;
    if (i === unitStart) {
      throw new PortError(
        `time: missing unit in duration ${quoteDuration(orig)}`,
      );
    }
    const unitName = s.slice(unitStart, i);
    const unit = DURATION_UNITS.get(unitName);
    if (unit === undefined) {
      throw new PortError(
        `time: unknown unit ${quoteDuration(unitName)} ` +
          `in duration ${quoteDuration(orig)}`,
      );
    }
    s = s.slice(i);
    if (value > limit / unit) throw invalid();
    let segment = value * unit;
    if (fraction > 0n) {
      // float64(f) * (float64(unit) / scale), truncated to uint64.
      // The guard above bounds fraction to 2^63 and scale to 1e19,
      // so this is always finite.
      segment += BigInt(
        Math.trunc(Number(fraction) * (Number(unit) / scale)),
      );
    }
    total += segment;
    if (total > limit) throw invalid();
  }
  return neg ? -total : total;
}
