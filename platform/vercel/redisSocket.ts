// Vercel entry wiring for the shared Node-API TCP/TLS transport
// (platform/node-compat/redisSocket.ts): Vercel is a
// Node-function target, so the Node-API surface is the
// runtime's own. Sentinel stays refused at composition init
// on this runtime (D-18); only the socket transport is shared.
export { connectRedisSocket } from "../node-compat/redisSocket.ts";
