import { timeSub, unix, unixMilli } from "../gostd/time.ts";

// NormalizeTimestamp converts both legacy millisecond timestamps
// and new packed platform timestamps into a standard UTC time.Time object.
export function normalizeTimestamp(value: bigint): bigint {
  if (value > 9999999999999n) return unixMilli(value / 10n);
  return unixMilli(value);
}

// NormalizeTimestampToDuration extracts the time from both old and new formats
// and returns it as a time.Duration since the Unix Epoch.
export function normalizeTimestampToDuration(value: bigint): bigint {
  const epoch = unix(0n, 0n);
  return timeSub(normalizeTimestamp(value), epoch);
}
