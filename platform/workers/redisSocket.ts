/// <reference path="./cloudflare-sockets.d.ts" />
// D-18 requires Workers and Supabase Edge to refuse CACHE_MODE=redis.
// Composition roots must leave this adapter unwired pending an amendment.
import type { RedisConnect } from "../../internal/cache/redisWire.ts";
import { PortError } from "../../internal/types/errors.ts";

export const connectRedisSocket: RedisConnect = async ({ host, port, tls }, timeoutMs) => {
  if (tls && tls.rootCAsPem !== null) {
    throw new PortError("redis: Workers TLS cannot replace system roots (D-18)");
  }
  const { connect } = await import("cloudflare:sockets");
  const socket = connect({ hostname: host, port }, { secureTransport: tls ? "on" : "off" });
  void socket.closed.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      socket.opened,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new PortError("redis: dial timeout")), timeoutMs);
      }),
    ]);
  } catch (error) {
    void socket.close().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }

  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();
  let closing: Promise<void> | undefined;
  return {
    async read() {
      const chunk = await reader.read();
      return chunk.done ? null : chunk.value;
    },
    write: (data) => writer.write(data),
    close: () => closing ??= socket.close(),
  };
};
