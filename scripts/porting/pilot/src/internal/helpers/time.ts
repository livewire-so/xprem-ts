import { goTimeFromUnixMilli, goTimeSub } from "../../stubs/go_stdlib.ts";
import type { GoTime } from "../../stubs/go_stdlib.ts";

// NormalizeTimestamp converts both legacy millisecond timestamps
// and new packed platform timestamps into a standard UTC time.Time object.
export function normalizeTimestamp(value: bigint): GoTime {
  if (value > 9999999999999n) {
    return goTimeFromUnixMilli(value / 10n);
  }
  return goTimeFromUnixMilli(value);
}

// NormalizeTimestampToDuration extracts the time from both old and new formats
// and returns it as a time.Duration since the Unix Epoch.
export function normalizeTimestampToDuration(value: bigint): bigint {
  const epoch = goTimeFromUnixMilli(0n);
  return goTimeSub(normalizeTimestamp(value), epoch);
}
