// Package rollout implements the deterministic device bucketing behind progressive
// rollouts. Manifest and asset resolution share these functions so the two paths can
// never disagree about which cohort a device belongs to. No per-device state is stored:
// the bucket is a salted hash of the persistent EAS-Client-ID.

import { sha256 } from "../gostd/crypto_sha256.ts";
import { utf8Bytes } from "../gostd/strings.ts";

// bucket maps a device to a stable position in [0, 1) for the given salt. An empty
// clientId returns 1.0 so a device that sends no EAS-Client-ID is never in a rollout.
export function bucket(clientId: string, salt: string): number {
  if (clientId === "") {
    return 1.0;
  }
  const sum = sha256(utf8Bytes(clientId + ":" + salt));
  // binary.BigEndian.Uint64(sum[:8]), converted to float64, then divided by
  // float64(math.MaxUint64) — in that order (PORTING.md section 2). No bigint
  // division, no pre-scaling: float64 rounding at the boundary decides
  // device assignment.
  let word = 0n;
  for (let i = 0; i < 8; i++) {
    word = (word << 8n) | BigInt(sum[i]);
  }
  return Number(word) / Number(2n ** 64n - 1n);
}

// inBucket reports whether the device falls inside a rollout serving percentage% of
// devices. Monotonic in percentage: a device inside at N stays inside at every M > N,
// so increasing a rollout never flips an already-served device back out.
export function inBucket(clientId: string, salt: string, percentage: number): boolean {
  return bucket(clientId, salt) < percentage / 100;
}

// updateSalt derives the fixed bucketing salt of a per-update rollout. Channel rollouts
// use the rollout row's UUID instead; the "update:" prefix keeps the two salt spaces
// structurally disjoint so the mechanisms draw independent cohorts.
export function updateSalt(appId: string, branchName: string, runtimeVersion: string, updateId: string): string {
  return "update:" + appId + ":" + branchName + ":" + runtimeVersion + ":" + updateId;
}
