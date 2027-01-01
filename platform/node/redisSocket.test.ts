import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { incrWithTtlScript } from "../../internal/cache/redisCache.ts";
import { createRedisClientFactory, RedisWireClient } from "../../internal/cache/redisWire.ts";
import { connectRedisSocket } from "./redisSocket.ts";
import { redisTestServer } from "../node-compat/redisTestServer.ts";

test("TCP pool authenticates, executes cache operations and retries a truncated reply", async () => {
  const server = await redisTestServer();
  const client = createRedisClientFactory(connectRedisSocket, {
    maxRetries: 1, dialAttempts: 1, sleep: async () => {},
  })({ addr: server.addr, username: "user", password: "secret", tlsConfig: null });
  assert.ok(client instanceof RedisWireClient);
  try {
    await client.ping(1000);
    await client.set("drop", "café", 30, 1000);
    assert.equal(await client.get("missing", 1000), null);
    assert.equal(await client.eval(incrWithTtlScript, ["n"], [60], 1000), 1n);
    assert.equal(await client.get("n", 1000), "1");
    assert.equal(server.connections(), 1);
    assert.equal(await client.get("drop", 1000), "café");
    assert.equal(server.connections(), 2);
    const hello = ["HELLO", "3", "AUTH", "user", "secret"];
    assert.deepEqual(server.commands, [
      hello, ["PING"], ["SET", "drop", "café", "EX", "30"], ["GET", "missing"],
      ["EVALSHA", createHash("sha1").update(incrWithTtlScript).digest("hex"), "1", "n", "60"],
      ["EVAL", incrWithTtlScript, "1", "n", "60"], ["GET", "n"], ["GET", "drop"],
      hello, ["GET", "drop"],
    ]);
  } finally {
    await client.close();
    await server.close();
  }
});
