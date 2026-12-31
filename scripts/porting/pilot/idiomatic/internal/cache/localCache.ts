// Idiomatic double-translation of internal/cache/localCache.go (stage-3 pilot).
// Written from the Go original only, as a senior TS implementer would:
// one Map with a discriminated union instead of three parallel maps,
// lazy expiry instead of a periodic sweep, no lock (single-threaded JS),
// options object for the clock/prefix/version seams.
export interface LocalCacheOptions {
  now?: () => number; // ms epoch
  prefix?: string;
  version?: string;
  log?: (line: string) => void;
}

type Entry =
  | { kind: "value"; value: string; expiresAt: number | null }
  | { kind: "set"; members: Set<string>; expiresAt: number | null };

const DEFAULT_PREFIX = "expoopenota";

export class LocalCache {
  readonly #entries = new Map<string, Entry>();
  readonly #now: () => number;
  readonly #prefix: string;
  readonly #version: string;
  readonly #log: (line: string) => void;

  constructor(opts: LocalCacheOptions = {}) {
    this.#now = opts.now ?? (() => Date.now());
    this.#prefix = opts.prefix || DEFAULT_PREFIX;
    this.#version = opts.version ?? "development";
    this.#log = opts.log ?? ((line) => console.log(line));
  }

  #key(key: string): string {
    return `${this.#prefix}:${key}`;
  }

  // Live value entry or undefined; an expired entry is dropped on sight.
  // Go boundary: expired iff now > expiration (== is still live).
  #liveValue(key: string): Extract<Entry, { kind: "value" }> | undefined {
    const k = this.#key(key);
    const e = this.#entries.get(k);
    if (e?.kind !== "value") return undefined;
    if (e.expiresAt !== null && this.#now() > e.expiresAt) {
      this.#entries.delete(k);
      return undefined;
    }
    return e;
  }

  get(key: string): string {
    return this.#liveValue(key)?.value ?? "";
  }

  set(key: string, value: string, ttlSeconds: number | null): void {
    this.#entries.set(this.#key(key), {
      kind: "value",
      value,
      expiresAt: ttlSeconds === null ? null : this.#now() + ttlSeconds * 1000,
    });
  }

  delete(key: string): void {
    const k = this.#key(key);
    if (this.#entries.get(k)?.kind === "value") this.#entries.delete(k);
  }

  clear(): void {
    if (this.#version !== "development") {
      this.#log("Cache can only be cleared in development mode.");
      return;
    }
    for (const [k, e] of this.#entries) {
      if (e.kind === "value") this.#entries.delete(k);
    }
  }

  tryLock(key: string, ttlSeconds: number): boolean {
    const now = this.#now();
    const held = this.#entries.get(this.#key(key));
    // Go boundary: held iff no expiry or now < expiration (== is claimable).
    if (held?.kind === "value" && (held.expiresAt === null || now < held.expiresAt)) {
      return false;
    }
    this.#entries.set(this.#key(key), {
      kind: "value",
      value: "locked",
      expiresAt: now + ttlSeconds * 1000,
    });
    return true;
  }

  sadd(key: string, members: string[], ttlSeconds: number | null): void {
    const now = this.#now();
    const k = this.#key(key);
    let e = this.#entries.get(k);
    if (e?.kind !== "set" || (e.expiresAt !== null && now > e.expiresAt)) {
      e = {
        kind: "set",
        members: new Set(),
        expiresAt: ttlSeconds === null ? null : now + ttlSeconds * 1000,
      };
      this.#entries.set(k, e);
    }
    for (const m of members) e.members.add(m);
  }

  incr(key: string, ttlSeconds: number): bigint {
    const now = this.#now();
    const existing = this.#entries.get(this.#key(key));
    // Go boundary: counter is live iff no expiry or now < expiration.
    if (
      existing?.kind === "value" &&
      (existing.expiresAt === null || now < existing.expiresAt)
    ) {
      if (!/^[+-]?\d+$/.test(existing.value)) {
        throw new Error(`cache: value at "${key}" is not an integer`);
      }
      const next = BigInt(existing.value) + 1n;
      existing.value = next.toString();
      existing.expiresAt ??= now + ttlSeconds * 1000;
      return next;
    }
    this.#entries.set(this.#key(key), {
      kind: "value",
      value: "1",
      expiresAt: now + ttlSeconds * 1000,
    });
    return 1n;
  }

  scard(key: string): bigint {
    const e = this.#entries.get(this.#key(key));
    if (e?.kind !== "set") return 0n;
    if (e.expiresAt !== null && this.#now() > e.expiresAt) return 0n;
    return BigInt(e.members.size);
  }
}
