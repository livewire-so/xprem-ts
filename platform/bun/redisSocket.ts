// Bun uses the Node TCP/TLS implementation. Its compatibility must be
// exercised with real loopback sockets under Bun in both adapter suites.
import type { RedisConnect } from "../../internal/cache/redisWire.ts";
import { connectRedisSocket as nodeConnect } from "../node/redisSocket.ts";

export const connectRedisSocket: RedisConnect = nodeConnect;
