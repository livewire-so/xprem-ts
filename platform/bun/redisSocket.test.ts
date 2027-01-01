import { test } from "node:test";
import assert from "node:assert/strict";
import { RedisWireClient } from "../../internal/cache/redisWire.ts";
import { redisTestServer } from "../node-compat/redisTestServer.ts";
import { connectRedisSocket } from "./redisSocket.ts";

test("Bun adapter ping and get over loopback TCP", async () => {
  const server = await redisTestServer();
  const client = new RedisWireClient({
    addr: server.addr, username: "", password: "", tlsConfig: null,
  }, connectRedisSocket, { dialAttempts: 1, maxRetries: 0 });
  try {
    await client.ping(1000);
    await client.set("key", "value", 0, 1000);
    assert.equal(await client.get("key", 1000), "value");
    assert.equal(server.connections(), 1);
  } finally {
    await client.close();
    await server.close();
  }
});
