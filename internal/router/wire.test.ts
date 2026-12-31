// Wire hardening tests: GeoIP detection spellings, explicit-null
// geoMiddleware, and missing-part refusal.

import assert from "node:assert/strict";
import { test } from "node:test";
import { newRequestScope } from "../middleware/http.ts";
import { makeContainer, setupConfig } from "./test_helpers.ts";
import { geoConfigured, initDependencies } from "./wire.ts";

test("geo detection is conservative about spellings", () => {
  const env = (values: Record<string, string>) => (key: string) =>
    values[key] ?? "";
  for (const value of ["true", "True", "TRUE", "1", "yes", "on", "t"]) {
    assert.equal(
      geoConfigured(env({ TRUST_GEOIP_HEADERS: value })),
      true,
      value,
    );
  }
  for (const value of ["", "false", "False", "FALSE", "0", "f", "F"]) {
    assert.equal(
      geoConfigured(env({ TRUST_GEOIP_HEADERS: value })),
      false,
      value,
    );
  }
  assert.equal(geoConfigured(env({ MAXMIND_ACCOUNT_ID: "123" })), true);
  assert.equal(geoConfigured(env({ MAXMIND_LICENSE_KEY: "key" })), true);
  assert.equal(geoConfigured(env({})), false);
});

test("explicit null geoMiddleware still denies when configured", async () => {
  setupConfig();
  const container = makeContainer({ geoMiddleware: null });
  assert.notEqual(container.geoMiddleware, null);
  const middleware = container.geoMiddleware as NonNullable<
    typeof container.geoMiddleware
  >;
  const next = async () => new Response(null, { status: 200 });
  const configured = await middleware(next)(
    new Request("http://test/manifest"),
    newRequestScope({
      path: "/manifest",
      getenv: (key) => (key === "TRUST_GEOIP_HEADERS" ? "1" : ""),
    }),
  );
  assert.equal(configured.status, 403);
  const unconfigured = await middleware(next)(
    new Request("http://test/manifest"),
    newRequestScope({ path: "/manifest", getenv: () => "" }),
  );
  assert.equal(unconfigured.status, 200);
});

test("initDependencies refuses null required parts", () => {
  setupConfig();
  assert.throws(
    () =>
      initDependencies({
        authHandler: null as never,
      }),
    /missing injected parts/,
  );
});
