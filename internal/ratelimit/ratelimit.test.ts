// Port of internal/ratelimit/ratelimit_test.go (same cases; async because
// the cache interface is async, D-22).

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../config/config.ts";
import { LocalCache } from "../cache/localCache.ts";
import { Addr, parseAddr } from "../gostd/net_netip.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import {
  defaultPerAccount,
  defaultPerIp,
  defaultWindowNs,
  Limiter,
  limiterCheckLogin,
  limiterCheckPasswordChange,
  limiterCheckRefresh,
  limiterCheckSsoCallback,
  limiterRecordLoginFailure,
  limiterRecordLoginSuccess,
  limiterRecordPasswordChangeFailure,
  limiterRecordPasswordChangeSuccess,
  limiterRecordRefreshFailure,
  limiterRecordSsoCallbackFailure,
  newLimiter,
  normalizeEmail,
  scopeLoginAccount,
} from "./ratelimit.ts";

function setupConfig(env: Record<string, string> = {}): void {
  resetConfigForTest();
  initConfigDefaults((key) => env[key] ?? "", {
    logger: {
      printf() {},
      fatalf(format: string): never {
        throw new Error(format);
      },
    },
  });
}

function newTestLimiter(perAccount: number, perIp: number): Limiter {
  setupConfig();
  return new Limiter({
    cache: new LocalCache({ version: "test" }),
    secret: utf8Bytes("test-secret"),
    windowNs: 15n * 60n * 1_000_000_000n,
    perAccount,
    perIp,
  });
}

function addr(raw: string): Addr {
  return parseAddr(raw);
}

test("login is refused once the account limit is reached", async () => {
  const limiter = newTestLimiter(3, 100);
  const email = "axel@example.com";
  const ip = addr("198.51.100.1");
  for (let attempt = 1; attempt <= 3; attempt++) {
    assert.equal((await limiter.checkLogin(email, ip)).allowed, true);
    await limiter.recordLoginFailure(email, ip);
  }
  const decision = await limiter.checkLogin(email, ip);
  assert.equal(decision.allowed, false);
  assert.equal(decision.retryAfterNs, 15n * 60n * 1_000_000_000n);
});

test("refusal is identical for an unknown account", async () => {
  const limiter = newTestLimiter(2, 100);
  const ip = addr("198.51.100.1");
  for (let i = 0; i < 2; i++) {
    await limiter.recordLoginFailure("axel@example.com", ip);
    await limiter.recordLoginFailure("nobody-here@example.com", ip);
  }
  assert.deepEqual(
    await limiter.checkLogin("axel@example.com", ip),
    await limiter.checkLogin("nobody-here@example.com", ip),
  );
  assert.equal(
    (await limiter.checkLogin("nobody-here@example.com", ip)).allowed,
    false,
  );
});

test("spelling the same account differently shares the counter", async () => {
  const limiter = newTestLimiter(3, 1000);
  const ip = addr("198.51.100.1");
  await limiter.recordLoginFailure("axel@example.com", ip);
  await limiter.recordLoginFailure("Axel@Example.com", ip);
  await limiter.recordLoginFailure("  AXEL@EXAMPLE.COM  ", ip);
  assert.equal((await limiter.checkLogin("axel@example.com", ip)).allowed, false);
});

test("a success clears the counter whatever the spelling", async () => {
  const limiter = newTestLimiter(2, 1000);
  const ip = addr("198.51.100.1");
  await limiter.recordLoginFailure("axel@example.com", ip);
  await limiter.recordLoginFailure("axel@example.com", ip);
  assert.equal((await limiter.checkLogin("axel@example.com", ip)).allowed, false);
  await limiter.recordLoginSuccess("Axel@Example.com");
  assert.equal((await limiter.checkLogin("axel@example.com", ip)).allowed, true);
});

test("normalization matches the account lookup", () => {
  // repository.NormalizeEmail is strings.ToLower(strings.TrimSpace(email));
  // the copy here must not drift from it.
  for (const [raw, want] of [
    ["axel@example.com", "axel@example.com"],
    ["Axel@Example.com", "axel@example.com"],
    ["  AXEL@EXAMPLE.COM  ", "axel@example.com"],
    ["\taxel@example.com\n", "axel@example.com"],
    ["", ""],
    ["Ünïcode@Example.COM", "ünïcode@example.com"],
  ] as const) {
    assert.equal(normalizeEmail(raw), want, raw);
  }
});

test("counters are separate per account", async () => {
  const limiter = newTestLimiter(2, 100);
  const ip = addr("198.51.100.1");
  await limiter.recordLoginFailure("axel@example.com", ip);
  await limiter.recordLoginFailure("axel@example.com", ip);
  assert.equal((await limiter.checkLogin("axel@example.com", ip)).allowed, false);
  assert.equal(
    (await limiter.checkLogin("someone-else@example.com", ip)).allowed,
    true,
  );
});

test("a successful login clears the account counter", async () => {
  const limiter = newTestLimiter(3, 100);
  const email = "axel@example.com";
  const ip = addr("198.51.100.1");
  await limiter.recordLoginFailure(email, ip);
  await limiter.recordLoginFailure(email, ip);
  await limiter.recordLoginSuccess(email);
  for (let attempt = 1; attempt <= 3; attempt++) {
    assert.equal((await limiter.checkLogin(email, ip)).allowed, true);
    await limiter.recordLoginFailure(email, ip);
  }
  assert.equal((await limiter.checkLogin(email, ip)).allowed, false);
});

test("a successful login does not clear the address counter", async () => {
  const limiter = newTestLimiter(100, 3);
  const ip = addr("198.51.100.1");
  for (let i = 0; i < 3; i++) {
    await limiter.recordLoginFailure("victim@example.com", ip);
  }
  await limiter.recordLoginSuccess("attacker@example.com");
  assert.equal(
    (await limiter.checkLogin("another-victim@example.com", ip)).allowed,
    false,
  );
});

test("the address limit trips independently of the account", async () => {
  const limiter = newTestLimiter(100, 3);
  const ip = addr("198.51.100.1");
  await limiter.recordLoginFailure("a@example.com", ip);
  await limiter.recordLoginFailure("b@example.com", ip);
  await limiter.recordLoginFailure("c@example.com", ip);
  assert.equal((await limiter.checkLogin("d@example.com", ip)).allowed, false);
  assert.equal(
    (await limiter.checkLogin("d@example.com", addr("203.0.113.9"))).allowed,
    true,
  );
});

test("a distributed attack on one account is stopped by the account limit", async () => {
  const limiter = newTestLimiter(3, 100);
  const email = "axel@example.com";
  for (let i = 0; i < 3; i++) {
    const from = addr(`203.0.113.${i + 1}`);
    assert.equal((await limiter.checkLogin(email, from)).allowed, true);
    await limiter.recordLoginFailure(email, from);
  }
  assert.equal(
    (await limiter.checkLogin(email, addr("203.0.113.200"))).allowed,
    false,
  );
});

test("concurrent failures do not overshoot the limit", async () => {
  const attempts = 50;
  const limiter = newTestLimiter(attempts, 1000);
  const email = "axel@example.com";
  const ip = addr("198.51.100.1");
  await Promise.all(
    Array.from({ length: attempts }, () =>
      limiter.recordLoginFailure(email, ip),
    ),
  );
  assert.equal((await limiter.checkLogin(email, ip)).allowed, false);
});

test("scopes do not share counters", async () => {
  const limiter = newTestLimiter(2, 100);
  const subject = "axel@example.com";
  await limiter.recordPasswordChangeFailure(subject);
  await limiter.recordPasswordChangeFailure(subject);
  assert.equal((await limiter.checkPasswordChange(subject)).allowed, false);
  assert.equal(
    (await limiter.checkLogin(subject, addr("198.51.100.1"))).allowed,
    true,
  );
});

test("an invalid address is not counted", async () => {
  const limiter = newTestLimiter(100, 2);
  const invalid = new Addr();
  for (let i = 0; i < 5; i++) {
    await limiter.recordLoginFailure("a@example.com", invalid);
  }
  assert.equal(
    (await limiter.checkLogin("b@example.com", invalid)).allowed,
    true,
  );
});

test("a nil limiter allows everything without panicking", async () => {
  const ip = addr("198.51.100.1");
  assert.equal((await limiterCheckLogin(null, "axel@example.com", ip)).allowed, true);
  assert.equal((await limiterCheckRefresh(null, ip)).allowed, true);
  assert.equal((await limiterCheckPasswordChange(null, "u-1")).allowed, true);
  assert.equal((await limiterCheckSsoCallback(null, ip)).allowed, true);
  await limiterRecordLoginFailure(null, "axel@example.com", ip);
  await limiterRecordLoginSuccess(null, "axel@example.com");
  await limiterRecordRefreshFailure(null, ip);
  await limiterRecordPasswordChangeFailure(null, "u-1");
  await limiterRecordPasswordChangeSuccess(null, "u-1");
  await limiterRecordSsoCallbackFailure(null, ip);
});

test("the subject never appears in the key", () => {
  const limiter = newTestLimiter(10, 50);
  const key = limiter.key(scopeLoginAccount, "axel@example.com");
  assert.equal(key.includes("axel@example.com"), false);
  assert.equal(key.includes("axel"), false);
  assert.equal(key.includes("example.com"), false);
  assert.equal(key.includes(scopeLoginAccount), true);
  // Golden vector: HMAC-SHA256("test-secret", "login_account\0axel@example.com")
  // first 16 bytes hex, computed with the Go original's construction.
  assert.equal(
    key,
    "ratelimit:login_account:325fb0b1b8be2bacffdbe510425468fd",
  );
});

test("the key depends on the secret", () => {
  const first = newTestLimiter(10, 50);
  const second = newTestLimiter(10, 50);
  second.secret = utf8Bytes("a-different-secret");
  assert.notEqual(
    first.key(scopeLoginAccount, "axel@example.com"),
    second.key(scopeLoginAccount, "axel@example.com"),
  );
});

test("an empty subject is not counted", async () => {
  const limiter = newTestLimiter(2, 100);
  for (let i = 0; i < 5; i++) {
    await limiter.record(scopeLoginAccount, "", limiter.accountLimit());
  }
  assert.equal(
    (await limiter.check(scopeLoginAccount, "", limiter.accountLimit()))
      .allowed,
    true,
  );
});

test("an unreadable counter refuses the request", async () => {
  // Hardening divergence from Go: a present-but-unparseable counter
  // is corruption/tampering, not an outage, so it fails closed. A
  // cache that cannot be reached at all still fails open (below).
  const limiter = newTestLimiter(1, 1);
  await limiter.cache.set(
    limiter.key(scopeLoginAccount, "axel@example.com"),
    "not-a-number",
    60,
  );
  const decision = await limiter.checkLogin(
    "axel@example.com",
    addr("198.51.100.1"),
  );
  assert.equal(decision.allowed, false);
  assert.equal(decision.retryAfterSeconds(), 900);
});

test("an unreachable cache allows the request", async () => {
  const limiter = newTestLimiter(1, 1);
  limiter.cache = {
    ...limiter.cache,
    async get() {
      throw new Error("connection refused");
    },
  } as typeof limiter.cache;
  assert.equal(
    (await limiter.checkLogin("axel@example.com", addr("198.51.100.1")))
      .allowed,
    true,
  );
});

test("reserve admits exactly the limit under concurrency", async () => {
  const limiter = newTestLimiter(10, 1000);
  const ip = addr("198.51.100.1");
  const decisions = await Promise.all(
    Array.from({ length: 50 }, () =>
      limiter.reserveLogin("axel@example.com", ip),
    ),
  );
  assert.equal(decisions.filter((d) => d.allowed).length, 10);
  assert.equal(decisions.filter((d) => !d.allowed).length, 40);
});

test("reserve over a corrupted counter refuses", async () => {
  const limiter = newTestLimiter(10, 1000);
  await limiter.cache.set(
    limiter.key(scopeLoginAccount, "axel@example.com"),
    "not-a-number",
    60,
  );
  assert.equal(
    (await limiter.reserveLogin("axel@example.com", addr("198.51.100.1")))
      .allowed,
    false,
  );
});

test("ip spellings share one counter", async () => {
  const limiter = newTestLimiter(100, 2);
  await limiter.recordLoginFailure("a@example.com", addr("203.0.113.9"));
  await limiter.recordLoginFailure(
    "b@example.com",
    addr("::ffff:203.0.113.9"),
  );
  assert.equal(
    (await limiter.checkLogin("c@example.com", addr("203.0.113.9"))).allowed,
    false,
  );
  const zoned = newTestLimiter(100, 1);
  await zoned.recordLoginFailure("a@example.com", addr("fe80::1%eth0"));
  assert.equal(
    (await zoned.checkLogin("b@example.com", addr("fe80::1"))).allowed,
    false,
  );
});

test("an empty secret refuses to construct", () => {
  setupConfig();
  assert.throws(
    () =>
      new Limiter({
        cache: new LocalCache({ version: "test" }),
        secret: new Uint8Array(0),
        windowNs: defaultWindowNs,
        perAccount: 10,
        perIp: 50,
      }),
    /empty HMAC secret/,
  );
});

test("a failed reset does not fail the success", async () => {
  const limiter = newTestLimiter(2, 100);
  limiter.cache = {
    ...limiter.cache,
    async delete() {
      throw new Error("connection refused");
    },
  } as typeof limiter.cache;
  await limiter.recordLoginSuccess("axel@example.com");
});

test("new reads the defaults", () => {
  setupConfig({ JWT_SECRET: "secret" });
  const limiter = newLimiter(new LocalCache({ version: "test" }));
  assert.equal(limiter.windowNs, defaultWindowNs);
  assert.equal(limiter.perAccount, defaultPerAccount);
  assert.equal(limiter.perIp, defaultPerIp);
  assert.equal(
    limiter.key(scopeLoginAccount, "axel@example.com").includes("axel"),
    false,
  );
});
