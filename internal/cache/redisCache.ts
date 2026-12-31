// Port of internal/cache/redisCache.go. The Redis wire client is a
// dependency decision (D-18), not a file decision: no client library is
// added here, and the semantics below run over the injected RedisClient
// interface. Until a runtime client lands behind that interface,
// CACHE_MODE=redis refuses startup instead of falling back to local.
// Known gaps at this seam: the TLS config is described, not applied (the
// client must honor rootCAsPem replacing system roots), and the CA PEM
// check recognizes a decodable CERTIFICATE block rather than fully parsing
// the X.509 certificate the way Go's AppendCertsFromPEM does.

import { base64StdDecode } from "../gostd/encoding_base64.ts";
import { sprintf } from "../gostd/fmt.ts";
import { stringFromUtf8 } from "../gostd/strings.ts";
import { PortError } from "../types/errors.ts";
import { withPrefix, type Cache } from "./cache.ts";

export interface RedisTlsConfig {
  minVersion: "TLS1.2";
  // null keeps the system roots; a configured CA replaces them (D-18).
  rootCAsPem: Uint8Array | null;
}

export interface RedisOptions {
  addr: string;
  password: string;
  username: string;
  tlsConfig: RedisTlsConfig | null;
}

export interface RedisFailoverOptions {
  sentinelAddrs: string[];
  masterName: string;
  password: string;
  sentinelPassword: string;
  username: string;
  tlsConfig: RedisTlsConfig | null;
}

// RedisClient is the go-redis UniversalClient surface this file uses.
// timeoutMs carries Go's per-call context deadline; setNx has none because
// Go TryLock runs on context.Background(). get resolves null for redis.Nil.
export interface RedisClient {
  ping(timeoutMs: number): Promise<void>;
  get(key: string, timeoutMs: number): Promise<string | null>;
  set(
    key: string,
    value: string,
    expirationSeconds: number,
    timeoutMs: number,
  ): Promise<void>;
  del(key: string, timeoutMs: number): Promise<void>;
  setNx(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  sAdd(key: string, members: string[], timeoutMs: number): Promise<bigint>;
  sCard(key: string, timeoutMs: number): Promise<bigint>;
  expire(key: string, ttlSeconds: number, timeoutMs: number): Promise<void>;
  eval(
    script: string,
    keys: string[],
    args: (string | number)[],
    timeoutMs: number,
  ): Promise<bigint>;
}

export type RedisClientFactory = (
  options: RedisOptions | RedisFailoverOptions,
) => RedisClient;

export interface RedisCacheDeps {
  print?: (line: string) => void;
  logPrintf?: (format: string, ...args: unknown[]) => void;
}

function defaultPrint(line: string): void {
  console.log(line);
}

function defaultLogPrintf(format: string, ...args: unknown[]): void {
  console.log(sprintf(format, ...args));
}

export function buildTlsConfig(caCertB64: string, deps?: RedisCacheDeps): RedisTlsConfig {
  const logPrintf = deps?.logPrintf ?? defaultLogPrintf;
  const tlsConfig: RedisTlsConfig = { minVersion: "TLS1.2", rootCAsPem: null };
  if (caCertB64 !== "") {
    let caCertPem: Uint8Array;
    try {
      caCertPem = base64StdDecode(caCertB64);
    } catch (err) {
      logPrintf(
        "Failed to decode CA certificate from base64: %v",
        err instanceof Error ? err.message : err,
      );
      return tlsConfig;
    }
    if (pemHasCertificate(caCertPem)) {
      tlsConfig.rootCAsPem = caCertPem;
    } else {
      logPrintf("Failed to append CA certificate to pool");
    }
  }
  return tlsConfig;
}

// pemHasCertificate stands in for x509.CertPool.AppendCertsFromPEM: true
// when at least one CERTIFICATE block carries decodable base64. Full DER
// validation is the recorded gap in the header.
function pemHasCertificate(pem: Uint8Array): boolean {
  const text = stringFromUtf8(pem);
  const begin = "-----BEGIN CERTIFICATE-----";
  const end = "-----END CERTIFICATE-----";
  let from = 0;
  for (;;) {
    const start = text.indexOf(begin, from);
    if (start < 0) return false;
    const bodyStart = start + begin.length;
    const stop = text.indexOf(end, bodyStart);
    if (stop < 0) return false;
    const body = text.slice(bodyStart, stop).replace(/[\t\r\n ]/g, "");
    try {
      base64StdDecode(body);
      return true;
    } catch {
      from = stop + end.length;
    }
  }
}

export async function newRedisCache(
  host: string,
  password: string,
  port: string,
  useTls: boolean,
  username: string,
  caCertB64: string,
  factory: RedisClientFactory,
  deps?: RedisCacheDeps,
): Promise<RedisCache> {
  const opts: RedisOptions = {
    addr: host + ":" + port,
    password,
    username: "",
    tlsConfig: null,
  };
  if (username !== "") {
    opts.username = username;
  }
  if (useTls) {
    opts.tlsConfig = buildTlsConfig(caCertB64, deps);
  }

  const client = factory(opts);
  // Go panics with the ping error itself; rethrow it unchanged.
  await client.ping(3000);

  return new RedisCache(client, deps);
}

// sentinelFailoverOptions keeps the two credentials apart: password and
// username authenticate against the Redis nodes, sentinelPassword against
// the Sentinels themselves. go-redis never reuses the first for the second,
// so a Sentinel started with requirepass answers NOAUTH unless it gets its
// own.
export function sentinelFailoverOptions(
  sentinelAddrs: string[],
  masterName: string,
  password: string,
  sentinelPassword: string,
  useTls: boolean,
  username: string,
  caCertB64: string,
  deps?: RedisCacheDeps,
): RedisFailoverOptions {
  const opts: RedisFailoverOptions = {
    sentinelAddrs,
    masterName,
    password,
    sentinelPassword,
    username: "",
    tlsConfig: null,
  };
  if (username !== "") {
    opts.username = username;
  }
  if (useTls) {
    opts.tlsConfig = buildTlsConfig(caCertB64, deps);
  }
  return opts;
}

export async function newRedisSentinelCache(
  sentinelAddrs: string[],
  masterName: string,
  password: string,
  sentinelPassword: string,
  useTls: boolean,
  username: string,
  caCertB64: string,
  factory: RedisClientFactory,
  deps?: RedisCacheDeps,
): Promise<RedisCache> {
  const client = factory(
    sentinelFailoverOptions(
      sentinelAddrs,
      masterName,
      password,
      sentinelPassword,
      useTls,
      username,
      caCertB64,
      deps,
    ),
  );

  try {
    await client.ping(5000);
  } catch (err) {
    throw new PortError(
      sprintf(
        "Redis Sentinel connection failed: %v",
        err instanceof Error ? err.message : err,
      ),
      { causes: [err] },
    );
  }

  (deps?.logPrintf ?? defaultLogPrintf)(
    "Connected to Redis via Sentinel (master: %s)",
    masterName,
  );
  return new RedisCache(client, deps);
}

// incrWithTtlScript is INCR plus an EXPIRE for any counter that has no
// deadline. It is a script rather than two round trips because the pair
// must not be interruptible: a process that died between the INCR and the
// EXPIRE would leave a counter with no TTL, and a rate-limit counter that
// never expires locks its subject out permanently, with no amount of
// waiting to recover. Redis runs a script to completion, so this pair
// cannot be split.
//
// The condition is "has no deadline" rather than "the counter reads 1",
// though both cover the ordinary creation case, since a key INCR has just
// brought into existence carries no TTL. Keying off the value alone leaves
// a hole: a key already holding a positive number without a TTL never
// passes through 1 again, so it would never be given a deadline. TTL
// answers -1 for exactly that state, which makes it the question actually
// being asked. LocalCache.Incr fills in a missing deadline for the same
// reason, and the two backends have to agree here or the limiter's behavior
// would depend on CACHE_MODE.
//
// A script also keeps this working on Redis 6, where EXPIRE has no NX flag.
// The script bytes are carried verbatim from Go (D-18).
export const incrWithTtlScript = `
	local value = redis.call('INCR', KEYS[1])
	if redis.call('TTL', KEYS[1]) < 0 then
		redis.call('EXPIRE', KEYS[1], ARGV[1])
	end
	return value
`;

export class RedisCache implements Cache {
  readonly client: RedisClient;
  private readonly print: (line: string) => void;

  constructor(client: RedisClient, deps?: RedisCacheDeps) {
    this.client = client;
    this.print = deps?.print ?? defaultPrint;
  }

  async get(key: string): Promise<string> {
    try {
      const val = await this.client.get(withPrefix(key), 2000);
      return val ?? "";
    } catch {
      return "";
    }
  }

  async set(key: string, value: string, ttl: number | null): Promise<void> {
    const expiration = ttl === null ? 0 : ttl;
    await this.client.set(withPrefix(key), value, expiration, 2000);
  }

  async delete(key: string): Promise<void> {
    // Go discards the Del result, errors included.
    try {
      await this.client.del(withPrefix(key), 2000);
    } catch {
      // ignored, as in Go
    }
  }

  async clear(): Promise<void> {
    // Always a no-op print, even in development: the asymmetry with the
    // local cache is deliberate (D-18).
    this.print("Cache can only be cleared in development mode.");
  }

  async tryLock(key: string, ttl: number): Promise<boolean> {
    // SetNX "locked" with TTL, no owner token and no unlock (D-18).
    return this.client.setNx(withPrefix(key), "locked", ttl);
  }

  async sadd(key: string, members: string[], ttl: number | null): Promise<void> {
    if (members.length === 0) {
      return;
    }
    const fullKey = withPrefix(key);
    const added = await this.client.sAdd(fullKey, members, 2000);
    if (ttl !== null && added > 0n) {
      try {
        await this.client.expire(fullKey, ttl, 2000);
      } catch {
        // Go ignores the Expire error.
      }
    }
  }

  async scard(key: string): Promise<bigint> {
    return this.client.sCard(withPrefix(key), 2000);
  }

  async incr(key: string, ttl: number): Promise<bigint> {
    return this.client.eval(incrWithTtlScript, [withPrefix(key)], [ttl], 2000);
  }
}

