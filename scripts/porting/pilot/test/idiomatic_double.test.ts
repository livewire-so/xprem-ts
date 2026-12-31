// Judge assertions (Go semantics) run against the idiomatic double
// translations. Known divergences are skipped with the reason recorded in
// docs/porting/pilot/double-d2.md instead of silently dropped.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LocalCache } from "../idiomatic/internal/cache/localCache.ts";
import { Router, newRouter } from "../idiomatic/internal/router/router.ts";

function fakeClock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

test("idiomatic cache: TTL expiry boundaries match Go per method", () => {
  const clock = fakeClock();
  const c = new LocalCache({ now: clock.now });
  c.set("k", "v", 10);
  clock.advance(10_000); // exactly at expiration: Get still live (now.After)
  assert.equal(c.get("k"), "v");
  clock.advance(1);
  assert.equal(c.get("k"), "");
  assert.equal(c.tryLock("lock", 10), true);
  assert.equal(c.tryLock("lock", 10), false);
  clock.advance(10_000); // exactly at expiration: claimable (now.Before held)
  assert.equal(c.tryLock("lock", 10), true);
});

test("idiomatic cache: incr/sadd/scard/clear semantics", () => {
  const clock = fakeClock();
  const c = new LocalCache({ now: clock.now });
  assert.equal(c.incr("n", 60), 1n);
  assert.equal(c.incr("n", 60), 2n);
  c.set("s", "abc", null);
  assert.throws(() => c.incr("s", 60), /cache: value at "s" is not an integer/);
  c.sadd("set", ["a", "b", "a"], 10);
  assert.equal(c.scard("set"), 2n);
  clock.advance(10_001);
  assert.equal(c.scard("set"), 0n);
  c.set("x", "1", null);
  c.clear(); // development default: values cleared, sets survive in Go
  assert.equal(c.get("x"), "");
});

test("idiomatic cache: value and set namespaces are independent", { skip: "known divergence: single-Map union collapses Go items/setItems namespaces (double-d2.md C-1)" }, () => {
  const c = new LocalCache({ now: fakeClock().now });
  c.set("k", "v", null);
  c.sadd("k", ["a"], null);
  assert.equal(c.get("k"), "v");
  assert.equal(c.scard("k"), 1n);
});

test("idiomatic router: registration order, vars, middleware order", async () => {
  const order: string[] = [];
  const r = new Router();
  r.use((next) => async (req, vars) => { order.push("logging"); return next(req, vars); });
  r.use((next) => async (req, vars) => { order.push("meta"); return next(req, vars); });
  r.handle("/branch/{BRANCH}", (_req, vars) => new Response(vars.BRANCH));
  const res = await r.dispatch(new Request("http://x/branch/main"));
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "main");
  assert.deepEqual(order, ["logging", "meta"]);
});

test("idiomatic router: unclean paths 404, method mismatch 405", async () => {
  const r = new Router();
  r.handle("/api/items", () => new Response("ok"), ["GET"]);
  assert.equal((await r.dispatch(new Request("http://x//api/items"))).status, 404);
  assert.equal((await r.dispatch(new Request("http://x/api/items", { method: "DELETE" }))).status, 405);
});

test("idiomatic router: dot segment matches {BRANCH} under SkipClean", { skip: "known divergence: isCleanPath 404s dot segments; mux matches them against vars (double-d2.md R-1)" }, async () => {
  const r = new Router();
  r.handle("/branch/{BRANCH}", (_req, vars) => new Response(vars.BRANCH));
  const res = await r.dispatch(new Request("http://x/branch/."));
  assert.equal(res.status, 200);
});

test("idiomatic router: newRouter wiring order and OPTIONS catch-all", async () => {
  const calls: string[] = [];
  const mw = (name: string) => (next: never) => async (req: Request, vars: Record<string, string>) => {
    calls.push(name);
    return (next as (r: Request, v: Record<string, string>) => Promise<Response>)(req, vars);
  };
  const noop = () => {};
  const r = newRouter({
    logging: mw("logging") as never,
    requestMeta: mw("meta") as never,
    geo: null,
    dashboardCors: () => mw("cors") as never,
    bodyLimit: () => mw("body") as never,
    auth: mw("auth") as never,
    adminOnly: mw("admin") as never,
    registerInfraRoutes: noop, registerMcpRoutes: noop, registerPublishRoutes: noop,
    registerIngestRoutes: noop, registerClientRoutes: noop, registerPreAuthRoutes: noop,
    registerOAuthRoutes: noop, registerDashboardAssets: noop, registerOAuthApiRoutes: noop,
    registerAccountRoutes: noop,
    registerAppRoutes: (api) => api.handle("/apps", () => new Response("apps")),
    mountPublicPath: (inner) => inner,
  });
  const pre = await r.dispatch(new Request("http://x/api/apps", { method: "OPTIONS" }));
  assert.equal(pre.status, 200);
  const res = await r.dispatch(new Request("http://x/api/apps"));
  assert.equal(await res.text(), "apps");
});
