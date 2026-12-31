// Port of internal/cache/redisCache.go. The Redis wire client is a
// dependency decision (D-18), not a file decision: no client library is
// added here, and the semantics below run over the injected RedisClient
// interface. Until a runtime client lands behind that interface,
// CACHE_MODE=redis refuses startup instead of falling back to local.
// TODO(port): runtime Redis wire client behind the RedisClient seam —
// Node/Bun redis+Sentinel, Vercel redis only, Workers/Supabase Edge
// refuse CACHE_MODE=redis (D-18)
//
// Seam contract for whoever implements RedisClient. The Go side is
// go-redis v9 with zero-value Options/FailoverOptions apart from the
// fields this file sets, so the client must reproduce go-redis defaults,
// not invent its own:
// - Connection: RESP3 (Protocol defaults to 3, HELLO handshake), dial
//   timeout 5s with 5 dial retries at 100ms, pool size 10*GOMAXPROCS
//   equivalent, pool timeout readTimeout+1s, conn max idle 30m.
// - Commands: read timeout 3s, write timeout = read timeout, max retries
//   3 with backoff 8ms..512ms on retryable errors. AUTH with username
//   only when non-empty; Sentinel auth uses sentinelPassword only, never
//   the node password. TLS minimum 1.2; a configured CA (rootCAsPem)
//   REPLACES the system roots, it does not extend them.
// - timeoutMs is Go's per-call context deadline and is a hard bound, not
//   a hint: the client must abandon the call by then (socket deadline or
//   abort), including pool wait and retries, and surface an error.
//   timeoutMs <= 0 means the deadline already passed: fail without
//   sending. setNx has no timeoutMs because Go TryLock runs on
//   context.Background(); only the go-redis socket timeouts above bound
//   it. sadd's sAdd+expire share one 2s deadline (one Go ctx), so the
//   expire call receives only the time the sAdd left over.
// - eval is go-redis Script.Run: EVALSHA with the script's SHA-1 first,
//   and on a NOSCRIPT error retry once with EVAL carrying the full
//   script. Any other error surfaces as-is.
// - TTL arguments arrive as whole seconds (normalized at the Cache
//   boundary). ttl <= 0 keeps go-redis/Redis semantics exactly: set with
//   expiration <= 0 stores with no expiry (plain SET); setNx with 0 is
//   SETNX with no expiry, with a negative ttl it is SET ... EX <negative>
//   NX and Redis answers an invalid-expire-time error; expire with
//   ttl <= 0 deletes the key immediately; the incr script's EXPIRE with
//   ttl <= 0 likewise deletes the counter after incrementing. The client
//   must not clamp, reject, or reinterpret these values.
// - get resolves null exactly for redis.Nil (missing key); every other
//   failure rejects. sAdd/expire/eval reject on error; the caller decides
//   which errors Go discards.

import { configLogger } from "../../config/config.ts";
import { base64StdDecode } from "../gostd/encoding_base64.ts";
import { sprintf } from "../gostd/fmt.ts";
import { stringFromUtf8 } from "../gostd/strings.ts";
import { systemClock, type Clock } from "../types/clock.ts";
import { PortError } from "../types/errors.ts";
import { normalizeTtlSeconds, withPrefix, type Cache } from "./cache.ts";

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
  // Go fmt.Println (clear): stdout, no prefix.
  print?: (line: string) => void;
  // Go log.Printf: stderr with date/time prefix and peer-address
  // redaction, via the config logger by default (PORTING.md section 14).
  logPrintf?: (format: string, ...args: unknown[]) => void;
  // Monotonic clock for the shared sadd deadline; system clock by default.
  clock?: Clock;
}

function defaultPrint(line: string): void {
  console.log(line);
}

function defaultLogPrintf(format: string, ...args: unknown[]): void {
  configLogger().printf(format, ...args);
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
// when at least one CERTIFICATE block DER-parses as an X.509 certificate
// (see isCertificateDer for the exact level). Blocks that fail to decode
// or parse are skipped, exactly as Go skips them; only a pool with no
// usable certificate at all reports failure. Note the whole PEM is handed
// to the client as rootCAsPem, so a bundle mixing one valid CA with junk
// blocks keeps the junk for the client's own parser to skip, as Go's pool
// would.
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
    // PEM headers (Key: Value lines before a blank line) are not base64;
    // Go's pem.Decode separates them, so drop them here too.
    const body = text
      .slice(bodyStart, stop)
      .split("\n")
      .filter((line) => !/^[A-Za-z][A-Za-z0-9-]*:/.test(line.trim()))
      .join("")
      .replace(/[\t\r ]/g, "");
    try {
      if (isCertificateDer(base64StdDecode(body))) {
        return true;
      }
    } catch {
      // Undecodable block: Go skips it and keeps scanning.
    }
    from = stop + end.length;
  }
}

interface DerElement {
  tag: number;
  contentStart: number;
  contentEnd: number;
  next: number;
}

// readDerElement parses one DER TLV at offset: single-byte tag (the
// certificate structure uses no multi-byte tags), definite length in
// short or long form, content fully inside the buffer. Indefinite length
// (0x80) is BER, not DER, and Go's parser rejects it.
function readDerElement(der: Uint8Array, offset: number): DerElement | null {
  if (offset + 2 > der.length) return null;
  const tag = der[offset];
  if ((tag & 0x1f) === 0x1f) return null;
  let pos = offset + 1;
  const firstLength = der[pos++];
  let length: number;
  if (firstLength < 0x80) {
    length = firstLength;
  } else {
    const lengthBytes = firstLength & 0x7f;
    if (lengthBytes === 0 || lengthBytes > 4 || pos + lengthBytes > der.length) return null;
    length = 0;
    for (let i = 0; i < lengthBytes; i++) {
      length = length * 256 + der[pos++];
    }
    // DER requires the shortest length encoding.
    if (length < 0x80) return null;
  }
  const contentEnd = pos + length;
  if (contentEnd > der.length) return null;
  return { tag, contentStart: pos, contentEnd, next: contentEnd };
}

// isCertificateDer checks the RFC 5280 Certificate structure at DER
// level: SEQUENCE { tbsCertificate SEQUENCE, signatureAlgorithm SEQUENCE
// starting with an OID, signatureValue BIT STRING } consuming the whole
// buffer, with a non-empty tbs whose first element is the [0] version or
// the serial INTEGER. That is deliberately short of Go's
// x509.ParseCertificate (no validity/name/key parsing), but it rejects
// what the previous base64-only check accepted: arbitrary bytes, a
// truncated certificate, or a different ASN.1 structure (a private key,
// a CSR) in a CERTIFICATE block. A structurally valid shell with garbage
// fields passes here where Go would refuse it; the TLS client re-parses
// rootCAsPem with its platform parser, which is the backstop.
function isCertificateDer(der: Uint8Array): boolean {
  const outer = readDerElement(der, 0);
  if (outer === null || outer.tag !== 0x30 || outer.next !== der.length) return false;
  const tbs = readDerElement(der, outer.contentStart);
  if (tbs === null || tbs.tag !== 0x30 || tbs.next > outer.contentEnd) return false;
  const tbsFirst = readDerElement(der, tbs.contentStart);
  if (tbsFirst === null || (tbsFirst.tag !== 0xa0 && tbsFirst.tag !== 0x02)) return false;
  if (tbsFirst.next > tbs.contentEnd) return false;
  const algorithm = readDerElement(der, tbs.next);
  if (algorithm === null || algorithm.tag !== 0x30 || algorithm.next > outer.contentEnd) {
    return false;
  }
  const algorithmOid = readDerElement(der, algorithm.contentStart);
  if (algorithmOid === null || algorithmOid.tag !== 0x06 || algorithmOid.next > algorithm.contentEnd) {
    return false;
  }
  const signature = readDerElement(der, algorithm.next);
  if (signature === null || signature.tag !== 0x03 || signature.next !== outer.contentEnd) {
    return false;
  }
  // BIT STRING content starts with the unused-bits count, 0..7.
  return signature.contentEnd > signature.contentStart && der[signature.contentStart] <= 7;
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
  private readonly clock: Clock;

  constructor(client: RedisClient, deps?: RedisCacheDeps) {
    this.client = client;
    this.print = deps?.print ?? defaultPrint;
    this.clock = deps?.clock ?? systemClock;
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
    const expiration = ttl === null ? 0 : normalizeTtlSeconds(ttl);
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
    return this.client.setNx(withPrefix(key), "locked", normalizeTtlSeconds(ttl));
  }

  async sadd(key: string, members: string[], ttl: number | null): Promise<void> {
    if (members.length === 0) {
      return;
    }
    const fullKey = withPrefix(key);
    // Go runs SAdd and Expire under one 2s context, so the pair shares a
    // deadline: expire gets only the time sAdd left over, and a slow sAdd
    // can starve it entirely (timeoutMs <= 0, which the seam defines as
    // already-expired; the error is ignored, as in Go).
    const deadlineNs = this.clock.nowMonotonicNs() + 2_000_000_000n;
    const remainingMs = (): number =>
      Number(deadlineNs - this.clock.nowMonotonicNs()) / 1_000_000;
    const added = await this.client.sAdd(fullKey, members, remainingMs());
    if (ttl !== null && added > 0n) {
      try {
        await this.client.expire(fullKey, normalizeTtlSeconds(ttl), remainingMs());
      } catch {
        // Go ignores the Expire error.
      }
    }
  }

  async scard(key: string): Promise<bigint> {
    return this.client.sCard(withPrefix(key), 2000);
  }

  async incr(key: string, ttl: number): Promise<bigint> {
    return this.client.eval(incrWithTtlScript, [withPrefix(key)], [normalizeTtlSeconds(ttl)], 2000);
  }
}

