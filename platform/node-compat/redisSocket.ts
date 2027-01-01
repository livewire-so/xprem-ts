// Shared Node-API TCP/TLS transport (Node, and Bun/Vercel through
// their Node surfaces; wrappers in platform/<runtime>/). Pause
// after each data event so a slow consumer
// applies backpressure to the socket, including while idle in the pool.
import { connect as tcpConnect, isIP, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { RedisConnect, RedisSocket } from "../../internal/cache/redisWire.ts";
import { PortError } from "../../internal/types/errors.ts";

function transport(socket: Socket): RedisSocket {
  const chunks: Uint8Array[] = [];
  let wake: (() => void) | undefined;
  let failure: Error | undefined;
  let ended = false;
  let destroyed = false;
  function finish(error?: Error): void {
    failure ??= error;
    ended = true;
    wake?.();
  }
  socket.on("error", finish);
  socket.on("end", () => finish());
  socket.on("close", () => finish());
  socket.on("data", (data: Uint8Array) => {
    socket.pause();
    chunks.push(data);
    wake?.();
  });
  return {
    async read() {
      while (!chunks.length && !ended) {
        await new Promise<void>((resolve) => {
          wake = resolve;
          socket.resume();
        });
        wake = undefined;
      }
      if (chunks.length) return chunks.shift()!;
      if (failure) throw failure;
      return null;
    },
    async write(data) {
      if (ended) throw failure ?? new PortError("EOF");
      await new Promise<void>((resolve, reject) => {
        function done(error?: Error | null): void {
          socket.off("error", done);
          socket.off("close", onClose);
          socket.off("drain", drained);
          if (error) reject(error);
          else resolve();
        }
        function onClose(): void {
          done(failure ?? new PortError("EOF"));
        }
        function drained(): void {
          done();
        }
        socket.once("error", done);
        socket.once("close", onClose);
        try {
          if (!socket.write(data, (error) => done(error ?? undefined))) {
            socket.once("drain", drained);
          }
        } catch (error) {
          done(error instanceof Error ? error : new PortError(String(error)));
        }
      });
    },
    close() {
      if (destroyed) return;
      destroyed = true;
      finish();
      socket.destroy();
    },
  };
}

export const connectRedisSocket: RedisConnect = ({ host, port, tls }, timeoutMs) =>
  new Promise((resolve, reject) => {
    const socket = tls ? tlsConnect({
      host, port,
      minVersion: "TLSv1.2",
      rejectUnauthorized: true,
      servername: isIP(host) ? undefined : host,
      ca: tls.rootCAsPem === null ? undefined : Buffer.from(tls.rootCAsPem),
    }) : tcpConnect({ host, port });
    const ready = tls ? "secureConnect" : "connect";
    const timer = setTimeout(() => fail(new PortError("redis: dial timeout")), timeoutMs);
    function cleanup(): void {
      clearTimeout(timer);
      socket.off(ready, connected);
      socket.off("error", fail);
      socket.off("close", onClose);
    }
    function fail(error: Error): void {
      cleanup();
      socket.destroy();
      reject(error);
    }
    function onClose(): void {
      fail(new PortError("EOF"));
    }
    function connected(): void {
      cleanup();
      socket.setKeepAlive(true, 300_000);
      socket.setNoDelay(true);
      resolve(transport(socket));
    }
    socket.once("error", fail);
    socket.once("close", onClose);
    socket.once(ready, connected);
  });
