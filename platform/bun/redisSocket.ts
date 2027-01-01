// Bun entry wiring for the shared Node-API TCP/TLS transport
// (platform/node-compat/redisSocket.ts), used through Bun's
// Node compatibility surface. Its compatibility must be
// exercised with real loopback sockets under Bun in both
// adapter suites; Bun code never imports platform/node/
// directly (PORTING.md section 12).
export { connectRedisSocket } from "../node-compat/redisSocket.ts";
