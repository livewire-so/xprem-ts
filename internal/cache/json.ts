// Port of internal/cache/json.go. D-21 generated decode/marshal pairs are
// injected by callers; slice pairs are composed from generated fields and marshalers.

import { utf8Bytes } from "../gostd/strings.ts";
import type { Cache } from "./cache.ts";

// getJson reads key from c into a T; ok is false on a miss or an entry that
// no longer decodes, which the caller treats as a miss and refetches. The
// value is null exactly when ok is false (Go's zero T).
export async function getJson<T>(
  c: Cache,
  key: string,
  decode: (bytes: Uint8Array) => T,
): Promise<[T | null, boolean]> {
  try {
    const raw = await c.get(key);
    if (raw === "") return [null, false];
    return [decode(utf8Bytes(raw)), true];
  } catch {
    return [null, false];
  }
}

// setJson stores value under key; a nil ttlSeconds means no expiry. A value
// that fails to marshal is skipped, never stored partially.
export async function setJson<T>(
  c: Cache,
  key: string,
  value: T,
  ttlSeconds: number | null,
  marshal: (value: T) => string,
): Promise<void> {
  let payload: string;
  try {
    payload = marshal(value);
  } catch {
    return;
  }
  try {
    await c.set(key, payload, ttlSeconds);
  } catch {
    // Go discards the Set error.
  }
}
