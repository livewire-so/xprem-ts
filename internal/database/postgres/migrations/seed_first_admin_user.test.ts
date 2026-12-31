// Port of seed_first_admin_user_test.go assertions, plus the up
// path over a recording fake Executor (skip when users exist,
// insert with the injected UUID otherwise).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../../../config/config.ts";
import type { Executor, QueryResult } from "../pgdb/runtime.ts";
import {
  initSeedFirstAdminUserMigration,
  resolveSeedAdminCredentials,
  upSeedFirstAdminUser,
} from "./20260717100100_seed_first_admin_user.ts";

const env = new Map<string, string>();
function setupEnv(values: Record<string, string> = {}): void {
  env.clear();
  for (const [k, v] of Object.entries(values)) env.set(k, v);
  resetConfigForTest();
  initConfigDefaults((key) => env.get(key) ?? "", {
    logger: { printf: () => undefined, fatalf: () => { throw new Error("fatal"); } },
  });
}

const ctx = new AbortController().signal;

test("TestResolveSeedAdminCredentialsFailsFastWhenUnset", () => {
  const cases: [string, string, string][] = [
    ["both missing", "", ""],
    ["email missing", "", "Sup3rSecret!"],
    ["password missing", "admin@example.com", ""],
    ["blank email", "   ", "Sup3rSecret!"],
  ];
  for (const [name, email, password] of cases) {
    setupEnv({ ADMIN_EMAIL: email, ADMIN_PASSWORD: password });
    assert.throws(
      () => resolveSeedAdminCredentials(),
      /ADMIN_EMAIL and ADMIN_PASSWORD/,
      name,
    );
  }
});

test("TestResolveSeedAdminCredentialsRejectsMalformedEmail", () => {
  setupEnv({ ADMIN_EMAIL: "not-an-email", ADMIN_PASSWORD: "Sup3rSecret!" });
  assert.throws(() => resolveSeedAdminCredentials());
});

test("TestResolveSeedAdminCredentialsRejectsMailboxFormEmail", () => {
  setupEnv({
    ADMIN_EMAIL: "Admin <admin@example.com>",
    ADMIN_PASSWORD: "Sup3rSecret!",
  });
  assert.throws(() => resolveSeedAdminCredentials());
});

test("TestResolveSeedAdminCredentialsEnforcesPasswordPolicy", () => {
  setupEnv({ ADMIN_EMAIL: "admin@example.com", ADMIN_PASSWORD: "weak" });
  assert.throws(
    () => resolveSeedAdminCredentials(),
    (err: unknown) => {
      const message = err instanceof Error ? err.message : "";
      return (
        message.includes("ADMIN_PASSWORD") &&
        message.includes(
          "at least 8 characters, an uppercase letter, a lowercase letter, a digit and a special character",
        ) &&
        message.includes("Set a compliant ADMIN_PASSWORD and restart")
      );
    },
  );
});

test("seed email matches Go mail.ParseAddress dot-atom domains", () => {
  // Go parses the domain as dot-atom text, not a hostname:
  // underscore and hyphen-edged labels and single-label domains
  // are accepted exactly as mail.ParseAddress accepts them.
  for (const email of [
    "admin@acme_dev.com",
    "admin@_acme.com",
    "admin@acme_.com",
    "admin@-acme-.com",
    "admin@acme",
    "admin@[127.0.0.1]",
    '"ad min"@acme.com',
  ]) {
    setupEnv({ ADMIN_EMAIL: email, ADMIN_PASSWORD: "Sup3rSecret!" });
    const [resolved] = resolveSeedAdminCredentials();
    assert.equal(resolved, email.toLowerCase(), email);
  }
  for (const email of [
    "admin@acme..com",
    "admin@.acme.com",
    "admin@acme.com.",
    "admin@acme com",
    "ad..min@acme.com",
    "admin@acme,com",
    "admin@[127.0.0.1",
  ]) {
    setupEnv({ ADMIN_EMAIL: email, ADMIN_PASSWORD: "Sup3rSecret!" });
    assert.throws(() => resolveSeedAdminCredentials(), /not a plain email/, email);
  }
});

test("TestResolveSeedAdminCredentialsNormalizesEmail", () => {
  setupEnv({
    ADMIN_EMAIL: "  Admin@Example.COM ",
    ADMIN_PASSWORD: "Sup3rSecret!",
  });
  const [email, password] = resolveSeedAdminCredentials();
  assert.equal(email, "admin@example.com");
  assert.equal(password, "Sup3rSecret!");
});

class FakeTx implements Executor {
  calls: { text: string; params: unknown[] }[] = [];
  userCount = "0";

  async query(text: string, params: unknown[]): Promise<QueryResult> {
    this.calls.push({ text, params });
    if (text.includes("COUNT(*)")) {
      return { rows: [[this.userCount]], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  }

  async transaction<T>(fn: (tx: Executor) => Promise<T>): Promise<T> {
    return fn(this);
  }
}

test("upSeedFirstAdminUser skips when users already exist", async () => {
  setupEnv({});
  initSeedFirstAdminUserMigration(null);
  const tx = new FakeTx();
  tx.userCount = "3";
  await upSeedFirstAdminUser(ctx, tx);
  assert.equal(tx.calls.length, 1);
});

test("upSeedFirstAdminUser inserts the first admin", async () => {
  setupEnv({
    ADMIN_EMAIL: "admin@example.com",
    ADMIN_PASSWORD: "Sup3rSecret!",
  });
  initSeedFirstAdminUserMigration({
    newUuid: () => "11111111-1111-1111-1111-111111111111",
  });
  const tx = new FakeTx();
  await upSeedFirstAdminUser(ctx, tx);
  assert.equal(tx.calls.length, 2);
  assert.ok(tx.calls[1].text.startsWith("INSERT INTO users"));
  assert.equal(tx.calls[1].params[0], "11111111-1111-1111-1111-111111111111");
  assert.equal(tx.calls[1].params[1], "admin@example.com");
  assert.ok(String(tx.calls[1].params[2]).startsWith("$2"));
  initSeedFirstAdminUserMigration(null);
});

test("upSeedFirstAdminUser fails closed without a UUID source", async () => {
  setupEnv({
    ADMIN_EMAIL: "admin@example.com",
    ADMIN_PASSWORD: "Sup3rSecret!",
  });
  initSeedFirstAdminUserMigration(null);
  const tx = new FakeTx();
  await assert.rejects(
    () => upSeedFirstAdminUser(ctx, tx),
    /no UUID source is wired/,
  );
});
