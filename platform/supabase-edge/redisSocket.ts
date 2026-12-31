// D-18 requires Supabase Edge and Workers to refuse CACHE_MODE=redis.
// Composition roots must leave this adapter unwired pending an amendment.
// Deno caCerts adds trust anchors and cannot express replacement of roots.
import type { RedisConnect } from "../../internal/cache/redisWire.ts";
import { PortError } from "../../internal/types/errors.ts";

interface Conn {
  read(data: Uint8Array): Promise<number | null>;
  write(data: Uint8Array): Promise<number>;
  close(): void;
}

interface Address {
  hostname: string;
  port: number;
}

declare const Deno: {
  connect(options: Address): Promise<Conn>;
  connectTls(options: Address & { caCerts?: string[] }): Promise<Conn>;
};

export const connectRedisSocket: RedisConnect = async ({ host, port, tls }, timeoutMs) => {
  if (tls && tls.rootCAsPem !== null) {
    throw new PortError("redis: Deno TLS cannot replace system roots (D-18)");
  }
  if (typeof Deno === "undefined") throw new PortError("redis: Deno socket API unavailable");
  const address = { hostname: host, port };
  const dial = tls ? Deno.connectTls({
    ...address,
    caCerts: undefined,
  }) : Deno.connect(address);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let conn: Conn;
  try {
    conn = await Promise.race([
      dial,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new PortError("redis: dial timeout")), timeoutMs);
      }),
    ]);
  } catch (error) {
    void dial.then((late) => late.close()).catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }

  let closed = false;
  return {
    async read() {
      const bytes = new Uint8Array(16_384);
      const n = await conn.read(bytes);
      return n === null ? null : bytes.subarray(0, n);
    },
    async write(data) {
      for (let offset = 0; offset < data.length;) {
        const n = await conn.write(data.subarray(offset));
        if (!n) throw new PortError("short write");
        offset += n;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      conn.close();
    },
  };
};
