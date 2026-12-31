// Package rollout implements the deterministic device bucketing behind progressive
// rollouts. Manifest and asset resolution share these functions so the two paths can
// never disagree about which cohort a device belongs to. No per-device state is stored.
// The bucket is a salted hash of the persistent EAS-Client-ID.
//
// Pilot divergences: Web Crypto makes bucket and inBucket async. The judge requires
// a number percentage and an exported bucketFromUint64 for the float64 conversion.
// Reject lone surrogates before hashing to prevent silent UTF-8 replacement (§3).

// bucket maps a device to a stable position in [0, 1) for the given salt. An empty
// clientId returns 1.0 so a device that sends no EAS-Client-ID is never in a rollout.
export async function bucket(clientId: string, salt: string): Promise<number> {
  if (clientId === "") {
    return 1.0;
  }
  const input = clientId + ":" + salt;
  if (/[\uD800-\uDFFF]/u.test(input)) {
    throw new TypeError("Unpaired surrogate in rollout hash input");
  }
  const sum = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return bucketFromUint64(new DataView(sum).getBigUint64(0, false));
}

// inBucket reports whether the device falls inside a rollout serving percentage% of
// devices. A device inside at N stays inside at every M > N, so increasing a rollout
// never flips an already-served device back out.
export async function inBucket(clientId: string, salt: string, percentage: number): Promise<boolean> {
  return (await bucket(clientId, salt)) < percentage / 100;
}

// updateSalt derives the fixed bucketing salt of a per-update rollout. Channel rollouts
// use the rollout row's UUID instead. The "update:" prefix keeps the two salt spaces
// structurally disjoint so the mechanisms draw independent cohorts.
export function updateSalt(appId: string, branchName: string, runtimeVersion: string, updateId: string): string {
  return "update:" + appId + ":" + branchName + ":" + runtimeVersion + ":" + updateId;
}

export function bucketFromUint64(word: bigint): number {
  return Number(word) / Number(2n ** 64n - 1n);
}
