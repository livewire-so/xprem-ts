// Workers entry boot wiring: composition must be registered with
// ctx.waitUntil, or the runtime can freeze the isolate after the
// first (boot-shape) response and /ready never flips -- measured
// locally 2027-01-01, where /ready stayed on the boot 503 until a
// local warmup loop kept the isolate alive.

import assert from "node:assert/strict";
import { test } from "node:test";
import handler from "./workers.ts";

test("fetch registers composition with waitUntil while not ready", async () => {
  const registered: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      registered.push(promise);
    },
    passThroughOnException() {},
  };
  // Empty bindings: composition refuses (JWT_SECRET is not set) and
  // the app stays not-ready, which is exactly the state that must
  // keep registering the boot promise. /hc still answers 200 from
  // the boot handler.
  const hc = await handler.fetch(new Request("http://x/hc"), {}, ctx);
  assert.equal(hc.status, 200);
  assert.equal(registered.length, 1);
  // The registered promise is the caught boot promise: it settles
  // without rejecting into waitUntil.
  await registered[0];

  const ready = await handler.fetch(new Request("http://x/ready"), {}, ctx);
  assert.equal(ready.status, 503);
  assert.equal(registered.length, 2);
  await registered[1];
});
