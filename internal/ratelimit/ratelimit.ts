// Package ratelimit bounds how often a credential can be guessed.
//
// It counts FAILURES, not attempts. A dashboard user signing in correctly a
// hundred times a day never approaches a limit, while someone working through
// a password list reaches one quickly. Counting every attempt would throttle
// the legitimate traffic the server exists to serve.
//
// Every counter is a fixed window: it starts at the first failure and ends on
// schedule, and no later failure pushes its expiry further away. A sliding
// window would let an attacker who keeps hammering an account hold the block
// open indefinitely, which locks out the owner rather than the attacker and
// turns the protection into the denial of service. internal/cache's Incr
// applies the TTL on creation only for exactly this reason.
//
// Async coloring (D-22): the cache interface is async (Redis I/O), so every
// limiter method is async with the identical shape, including through the
// nil-limiter standalone functions below. The HMAC subject key is computed
// synchronously with the gostd SHA-256 (D-9), so no cache lookup awaits a
// hash.
//
// Hardening divergences from the Go original, deliberate and recorded
// here: reserve* methods atomically increment-and-judge so concurrent
// attempts cannot all pass a check-then-record gap; an unreadable
// counter value fails closed instead of open; IP subjects are
// normalized (4-in-6 unmapped, zone stripped) so one address cannot
// split its counter across spellings; reset failures are swallowed
// like record failures; an empty HMAC secret refuses to construct.

import { getEnv } from "../../config/config.ts";
import { PortError } from "../types/errors.ts";
import type { Cache } from "../cache/cache.ts";
import { bytesToHex, sha256 } from "../gostd/crypto_sha256.ts";
import type { Addr } from "../gostd/net_netip.ts";
import { atoi } from "../gostd/strconv.ts";
import { toLower, trimSpace, utf8Bytes } from "../gostd/strings.ts";
import { trackAuthFailure, trackAuthThrottled } from "../metrics/metrics.ts";

// The scopes a counter can belong to. They are separate namespaces: a failure
// against one never advances another, so throttling an account cannot throttle
// an unrelated IP.
export const scopeLoginAccount = "login_account";
export const scopeLoginIp = "login_ip";
export const scopeRefreshIp = "refresh_ip";
export const scopePasswordChange = "password_change";
export const scopeSsoCallbackIp = "sso_callback_ip";
export const scopeOAuthRegister = "oauth_register_ip";
export const scopeOAuthTokenIp = "oauth_token_ip";

// The limits. They are constants and not configuration: an operator is not
// going to tune these, and every knob offered here is one more way to deploy
// the server with its authentication protection quietly switched off.
//
// Only rejected credentials are counted, so the ceilings are reached by
// guessing and not by use. Ten failures per account in fifteen minutes leaves
// room for someone who has forgotten which password they used, and fifty per
// address covers a whole office behind one NAT, since only their mistakes
// count against it.
export const defaultWindowNs = 15n * 60n * 1_000_000_000n;
export const defaultPerAccount = 10;
export const defaultPerIp = 50;

// Decision is the answer to "may this credential be tried right now". When it
// is not allowed, retryAfterNs is what the caller should put in the
// Retry-After header (Go time.Duration, bigint nanoseconds).
export class Decision {
  allowed = false;
  retryAfterNs = 0n;

  constructor(init?: Partial<Decision>) {
    if (init) Object.assign(this, init);
  }

  // Retry-After header value in whole seconds, never below 1 on a
  // refusal (handlers.RenderThrottled floors the same way; flooring
  // here too keeps a zero-window limiter from emitting "0").
  retryAfterSeconds(): number {
    const seconds = Number(this.retryAfterNs / 1_000_000_000n);
    return seconds < 1 ? 1 : seconds;
  }
}

export interface LimiterOptions {
  cache: Cache;
  secret: Uint8Array;
  windowNs: bigint;
  perAccount: number;
  perIp: number;
}

// Limiter throttles the endpoints that accept a credential.
//
// Every method is safe on a nil receiver and allows the request in that case
// (the standalone limiterX functions below keep that guard reachable,
// PORTING.md section 1). The limiter is absent in stateless deployments and
// wherever the dashboard is switched off, and a nil check at each of a dozen
// call sites would be a dozen chances to forget one.
export class Limiter {
  cache: Cache;
  secret: Uint8Array;
  windowNs: bigint;
  perAccount: number;
  perIp: number;

  constructor(options: LimiterOptions) {
    if (options.secret.length === 0) {
      // An empty HMAC key makes every subject key computable by
      // anyone holding cache access, defeating the hashing. The
      // server refuses to boot without JWT_SECRET; refuse here too
      // rather than silently degrading.
      throw new PortError(
        "ratelimit: empty HMAC secret (JWT_SECRET is not set)",
      );
    }
    this.cache = options.cache;
    this.secret = options.secret;
    this.windowNs = options.windowNs;
    this.perAccount = options.perAccount;
    this.perIp = options.perIp;
  }

  // CheckLogin reports whether this sign-in may be attempted at all, against
  // both the account being named and the address doing the naming.
  //
  // It is deliberately called BEFORE the password is verified. Password
  // hashing is expensive by design, so letting a throttled request reach it
  // would leave the CPU cost of an attack in place after removing its point.
  //
  // The answer does not depend on whether the account exists. The counter is
  // keyed on a hash of whatever email was submitted, present in the database
  // or not, and both cases produce the same refusal. Throttling only real
  // accounts would make the difference in behavior an oracle for enumerating
  // them, which is the reason this is keyed the way it is.
  async checkLogin(email: string, ip: Addr): Promise<Decision> {
    const decision = await this.check(
      scopeLoginAccount,
      normalizeEmail(email),
      this.accountLimit(),
    );
    if (!decision.allowed) return decision;
    return this.checkIp(scopeLoginIp, ip, this.ipLimit());
  }

  // RecordLoginFailure counts a rejected credential against both the account
  // and the address. Call it for rejected credentials only: a database
  // outage is the operator's problem, not a sign-in attempt, and counting
  // those would let an infrastructure blip lock every account.
  async recordLoginFailure(email: string, ip: Addr): Promise<void> {
    await this.record(
      scopeLoginAccount,
      normalizeEmail(email),
      this.accountLimit(),
    );
    await this.recordIp(scopeLoginIp, ip, this.ipLimit());
  }

  // RecordLoginSuccess clears the account's counter. The address counter is
  // deliberately left alone: one valid account is otherwise all an attacker
  // needs to wipe the address counter between rounds.
  async recordLoginSuccess(email: string): Promise<void> {
    await this.reset(scopeLoginAccount, normalizeEmail(email));
  }

  async checkRefresh(ip: Addr): Promise<Decision> {
    return this.checkIp(scopeRefreshIp, ip, this.ipLimit());
  }

  async recordRefreshFailure(ip: Addr): Promise<void> {
    await this.recordIp(scopeRefreshIp, ip, this.ipLimit());
  }

  async checkPasswordChange(userId: string): Promise<Decision> {
    return this.check(scopePasswordChange, userId, this.accountLimit());
  }

  async recordPasswordChangeFailure(userId: string): Promise<void> {
    await this.record(scopePasswordChange, userId, this.accountLimit());
  }

  async recordPasswordChangeSuccess(userId: string): Promise<void> {
    await this.reset(scopePasswordChange, userId);
  }

  async checkSsoCallback(ip: Addr): Promise<Decision> {
    return this.checkIp(scopeSsoCallbackIp, ip, this.ipLimit());
  }

  async recordSsoCallbackFailure(ip: Addr): Promise<void> {
    await this.recordIp(scopeSsoCallbackIp, ip, this.ipLimit());
  }

  async checkOAuthToken(ip: Addr): Promise<Decision> {
    return this.checkIp(scopeOAuthTokenIp, ip, this.ipLimit());
  }

  async recordOAuthTokenFailure(ip: Addr): Promise<void> {
    await this.recordIp(scopeOAuthTokenIp, ip, this.ipLimit());
  }

  // CheckOAuthRegister and RecordOAuthRegister bound how many OAuth clients
  // one address may create. Unlike every other scope this counts SUCCESSES:
  // dynamic client registration is unauthenticated by design (RFC 7591), so
  // the thing to bound is rows written, not credentials guessed.
  async checkOAuthRegister(ip: Addr): Promise<Decision> {
    return this.checkIp(scopeOAuthRegister, ip, this.ipLimit());
  }

  async recordOAuthRegister(ip: Addr): Promise<void> {
    await this.recordIp(scopeOAuthRegister, ip, this.ipLimit());
  }

  // Atomic-reservation forms of the checks above (see reserve). The
  // login form reserves both counters; if the address reservation
  // refuses after the account reservation consumed a slot, the slot
  // stays consumed until the window expires or a success resets it --
  // bounded over-counting under attack, never under-counting.
  async reserveLogin(email: string, ip: Addr): Promise<Decision> {
    const decision = await this.reserve(
      scopeLoginAccount,
      normalizeEmail(email),
      this.accountLimit(),
    );
    if (!decision.allowed) return decision;
    return this.reserveIp(scopeLoginIp, ip, this.ipLimit());
  }

  async reserveRefresh(ip: Addr): Promise<Decision> {
    return this.reserveIp(scopeRefreshIp, ip, this.ipLimit());
  }

  async reservePasswordChange(userId: string): Promise<Decision> {
    return this.reserve(scopePasswordChange, userId, this.accountLimit());
  }

  async reserveSsoCallback(ip: Addr): Promise<Decision> {
    return this.reserveIp(scopeSsoCallbackIp, ip, this.ipLimit());
  }

  async reserveOAuthToken(ip: Addr): Promise<Decision> {
    return this.reserveIp(scopeOAuthTokenIp, ip, this.ipLimit());
  }

  async reserveOAuthRegister(ip: Addr): Promise<Decision> {
    return this.reserveIp(scopeOAuthRegister, ip, this.ipLimit());
  }

  accountLimit(): number {
    return this.perAccount;
  }

  ipLimit(): number {
    return this.perIp;
  }

  // denied is the one refusal shape: same Retry-After whatever limit
  // tripped, so the counters stay unobservable from outside.
  private denied(scope: string): Decision {
    trackAuthThrottled(scope);
    const retryAfterNs =
      this.windowNs > 0n ? this.windowNs : 1_000_000_000n;
    return new Decision({ allowed: false, retryAfterNs });
  }

  // check reads a counter without advancing it.
  //
  // Failure direction, split by what failed:
  // - cache unreachable (get throws): fails OPEN, as Go does. The
  //   alternative locks every operator out for a Redis blip, worse
  //   than temporarily losing brute-force protection on a surface
  //   whose failures still reach the audit log.
  // - counter present but unparseable, or negative: fails CLOSED.
  //   That is not an outage, it is corruption or tampering with the
  //   counter itself; Go's Atoi error path allows the request, which
  //   lets anyone who can write one bad value disable throttling for
  //   that subject permanently. Refusing costs one subject's sign-ins
  //   until the window expires; allowing costs the protection.
  async check(
    scope: string,
    subject: string,
    limit: number,
  ): Promise<Decision> {
    if (limit <= 0 || subject === "") {
      return new Decision({ allowed: true });
    }
    let raw: string;
    try {
      raw = await this.cache.get(this.key(scope, subject));
    } catch {
      return new Decision({ allowed: true });
    }
    if (raw === "") {
      return new Decision({ allowed: true });
    }
    let count: bigint;
    try {
      count = atoi(raw);
    } catch {
      return this.denied(scope);
    }
    if (count < 0n) {
      return this.denied(scope);
    }
    if (count < BigInt(limit)) {
      return new Decision({ allowed: true });
    }
    return this.denied(scope);
  }

  async record(scope: string, subject: string, limit: number): Promise<void> {
    if (limit <= 0 || subject === "") {
      return;
    }
    trackAuthFailure(scope);
    try {
      await this.cache.incr(
        this.key(scope, subject),
        Number(this.windowNs / 1_000_000_000n),
      );
    } catch {
      // Go discards the Incr error (`_, _ =`): a cache outage loses the
      // count, it does not fail the sign-in attempt being recorded.
    }
  }

  // reserve atomically advances the counter and judges the result:
  // the attempt is allowed iff its own increment lands at or below
  // the limit. This closes the check-then-record gap the split API
  // leaves open -- N concurrent guesses can no longer all observe
  // "below limit" before any of them records. Callers that verify a
  // credential should reserve BEFORE verifying (the increment is the
  // attempt's slot), then release on success via the record*Success
  // reset for account scopes. Counting attempts rather than failures
  // is the trade: a success consumes a slot until reset, which the
  // account-scope reset already handles; IP scopes have no reset, so
  // reserveIp is for endpoints where bounding attempts is the point
  // (OAuth registration already counts successes).
  //
  // Failure direction matches check: cache unreachable fails open
  // (availability), an unparseable counter fails closed (the incr
  // itself errors on a non-integer value in both cache backends).
  async reserve(
    scope: string,
    subject: string,
    limit: number,
  ): Promise<Decision> {
    if (limit <= 0 || subject === "") {
      return new Decision({ allowed: true });
    }
    let count: bigint;
    try {
      count = await this.cache.incr(
        this.key(scope, subject),
        Number(this.windowNs / 1_000_000_000n),
      );
    } catch (err) {
      if (isNonIntegerCounterError(err)) {
        return this.denied(scope);
      }
      return new Decision({ allowed: true });
    }
    if (count <= BigInt(limit)) {
      return new Decision({ allowed: true });
    }
    return this.denied(scope);
  }

  async reset(scope: string, subject: string): Promise<void> {
    if (subject === "") {
      return;
    }
    try {
      await this.cache.delete(this.key(scope, subject));
    } catch {
      // A failed reset leaves the counter to expire on schedule; it
      // must not fail the successful sign-in that triggered it.
    }
  }

  // checkIp and recordIp skip an address that did not parse. Folding every
  // unparseable address onto one shared key would let a single client
  // exhaust a counter that then blocks every other client whose address
  // also failed to parse, so an unknown address is simply not counted.
  // The account counter still bounds guessing for login; IP-only
  // scopes (refresh, OAuth) rely on the peer address parsing, which
  // the entry layer guarantees for a real connection -- an
  // unparseable peer there means a broken proxy chain, and counting
  // it under a shared key would throttle every such client together.
  async checkIp(scope: string, ip: Addr, limit: number): Promise<Decision> {
    const subject = normalizeIpSubject(ip);
    if (subject === null) {
      return new Decision({ allowed: true });
    }
    return this.check(scope, subject, limit);
  }

  async recordIp(scope: string, ip: Addr, limit: number): Promise<void> {
    const subject = normalizeIpSubject(ip);
    if (subject === null) {
      return;
    }
    await this.record(scope, subject, limit);
  }

  async reserveIp(
    scope: string,
    ip: Addr,
    limit: number,
  ): Promise<Decision> {
    const subject = normalizeIpSubject(ip);
    if (subject === null) {
      return new Decision({ allowed: true });
    }
    return this.reserve(scope, subject, limit);
  }

  // key derives the cache key for a subject.
  //
  // The subject is hashed rather than stored. An email address is personal
  // data and a cache is not where it should accumulate, least of all in a
  // shared Redis an operator may not consider sensitive. The HMAC also
  // stops anyone holding only cache access from confirming that a given
  // address has an account here, since without the key they cannot compute
  // the key to look for. The scope is mixed in so the same subject in two
  // scopes cannot collide.
  key(scope: string, subject: string): string {
    const mac = hmacSha256(
      this.secret,
      concatBytes(utf8Bytes(scope), new Uint8Array([0]), utf8Bytes(subject)),
    );
    return "ratelimit:" + scope + ":" + bytesToHex(mac.subarray(0, 16));
  }
}

// New builds the limiter with the constants above. The HMAC key is
// JWT_SECRET, which the server already refuses to boot without, so this
// introduces no new secret for an operator to manage.
export function newLimiter(cache: Cache): Limiter {
  return new Limiter({
    cache,
    secret: utf8Bytes(getEnv("JWT_SECRET")),
    windowNs: defaultWindowNs,
    perAccount: defaultPerAccount,
    perIp: defaultPerIp,
  });
}

// normalizeEmail must stay identical to repository.NormalizeEmail
// (strings.ToLower(strings.TrimSpace(email))): the counter is keyed
// on the same spelling the account lookup uses, so case/whitespace
// variants of one account share a counter and distinct accounts
// never merge. Plus-addressing and dots are NOT folded, because the
// account lookup does not fold them either -- folding here alone
// would let one account's failures throttle another's sign-ins.
export function normalizeEmail(email: string): string {
  return toLower(trimSpace(email));
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

// crypto/hmac with SHA-256, over the gostd synchronous hasher.
function hmacSha256(key: Uint8Array, message: Uint8Array): Uint8Array {
  const blockSize = 64;
  const keyBlock = new Uint8Array(blockSize);
  if (key.length > blockSize) {
    keyBlock.set(sha256(key));
  } else {
    keyBlock.set(key);
  }
  const innerPad = new Uint8Array(blockSize);
  const outerPad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i++) {
    innerPad[i] = keyBlock[i] ^ 0x36;
    outerPad[i] = keyBlock[i] ^ 0x5c;
  }
  return sha256(concatBytes(outerPad, sha256(concatBytes(innerPad, message))));
}

// Nil-limiter guards, reachable as standalone functions (section 1): a nil
// limiter allows everything and records nothing, never panics.
export async function limiterCheckLogin(
  limiter: Limiter | null,
  email: string,
  ip: Addr,
): Promise<Decision> {
  if (limiter === null) return new Decision({ allowed: true });
  return limiter.checkLogin(email, ip);
}

export async function limiterRecordLoginFailure(
  limiter: Limiter | null,
  email: string,
  ip: Addr,
): Promise<void> {
  if (limiter === null) return;
  await limiter.recordLoginFailure(email, ip);
}

export async function limiterRecordLoginSuccess(
  limiter: Limiter | null,
  email: string,
): Promise<void> {
  if (limiter === null) return;
  await limiter.recordLoginSuccess(email);
}

export async function limiterCheckRefresh(
  limiter: Limiter | null,
  ip: Addr,
): Promise<Decision> {
  if (limiter === null) return new Decision({ allowed: true });
  return limiter.checkRefresh(ip);
}

export async function limiterRecordRefreshFailure(
  limiter: Limiter | null,
  ip: Addr,
): Promise<void> {
  if (limiter === null) return;
  await limiter.recordRefreshFailure(ip);
}

export async function limiterCheckPasswordChange(
  limiter: Limiter | null,
  userId: string,
): Promise<Decision> {
  if (limiter === null) return new Decision({ allowed: true });
  return limiter.checkPasswordChange(userId);
}

export async function limiterRecordPasswordChangeFailure(
  limiter: Limiter | null,
  userId: string,
): Promise<void> {
  if (limiter === null) return;
  await limiter.recordPasswordChangeFailure(userId);
}

export async function limiterRecordPasswordChangeSuccess(
  limiter: Limiter | null,
  userId: string,
): Promise<void> {
  if (limiter === null) return;
  await limiter.recordPasswordChangeSuccess(userId);
}

export async function limiterCheckSsoCallback(
  limiter: Limiter | null,
  ip: Addr,
): Promise<Decision> {
  if (limiter === null) return new Decision({ allowed: true });
  return limiter.checkSsoCallback(ip);
}

export async function limiterRecordSsoCallbackFailure(
  limiter: Limiter | null,
  ip: Addr,
): Promise<void> {
  if (limiter === null) return;
  await limiter.recordSsoCallbackFailure(ip);
}

export async function limiterCheckOAuthToken(
  limiter: Limiter | null,
  ip: Addr,
): Promise<Decision> {
  if (limiter === null) return new Decision({ allowed: true });
  return limiter.checkOAuthToken(ip);
}

export async function limiterRecordOAuthTokenFailure(
  limiter: Limiter | null,
  ip: Addr,
): Promise<void> {
  if (limiter === null) return;
  await limiter.recordOAuthTokenFailure(ip);
}

export async function limiterCheckOAuthRegister(
  limiter: Limiter | null,
  ip: Addr,
): Promise<Decision> {
  if (limiter === null) return new Decision({ allowed: true });
  return limiter.checkOAuthRegister(ip);
}

export async function limiterRecordOAuthRegister(
  limiter: Limiter | null,
  ip: Addr,
): Promise<void> {
  if (limiter === null) return;
  await limiter.recordOAuthRegister(ip);
}

// normalizeIpSubject is the one spelling an address is counted under:
// 4-in-6 unmapped to the IPv4 form and the zone stripped, so
// ::ffff:203.0.113.9, 203.0.113.9 and fe80::1%eth0 / fe80::1 cannot
// split one client's failures across counters. Null for an address
// that did not parse (not counted, see checkIp).
export function normalizeIpSubject(ip: Addr): string | null {
  if (!ip.isValid()) return null;
  return ip.unmap().withZone("").string();
}

// The cache backends error on incr over a non-integer value (Redis
// INCR, and the local cache mirrors it); that error is corruption,
// not an outage, so reserve fails closed on it alone.
function isNonIntegerCounterError(err: unknown): boolean {
  return (
    err instanceof Error && err.message.includes("is not an integer")
  );
}

export async function limiterReserveLogin(
  limiter: Limiter | null,
  email: string,
  ip: Addr,
): Promise<Decision> {
  if (limiter === null) return new Decision({ allowed: true });
  return limiter.reserveLogin(email, ip);
}

export async function limiterReserveOAuthRegister(
  limiter: Limiter | null,
  ip: Addr,
): Promise<Decision> {
  if (limiter === null) return new Decision({ allowed: true });
  return limiter.reserveOAuthRegister(ip);
}
