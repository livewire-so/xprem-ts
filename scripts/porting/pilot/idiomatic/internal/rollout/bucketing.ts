// Idiomatic edition (pilot double translation): same observable behavior as
// internal/rollout/bucketing.go, written as plain modern TypeScript.
const encoder = new TextEncoder();
const MAX_UINT64_AS_FLOAT = Number(2n ** 64n - 1n);

export function bucketFromUint64(word: bigint): number {
  return Number(word) / MAX_UINT64_AS_FLOAT;
}

export async function bucket(clientId: string, salt: string): Promise<number> {
  if (clientId === "") return 1;
  const input = `${clientId}:${salt}`;
  // TextEncoder would silently replace lone surrogates with U+FFFD, changing
  // the hashed bytes; Go hashes raw header bytes, which TS strings cannot
  // represent, so refuse instead.
  if (/[\uD800-\uDFFF]/u.test(input)) throw new TypeError("Unpaired surrogate in rollout hash input");
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return bucketFromUint64(new DataView(digest).getBigUint64(0, false));
}

export async function inBucket(clientId: string, salt: string, percentage: number): Promise<boolean> {
  return (await bucket(clientId, salt)) < percentage / 100;
}

export const updateSalt = (appId: string, branchName: string, runtimeVersion: string, updateId: string): string =>
  `update:${appId}:${branchName}:${runtimeVersion}:${updateId}`;
