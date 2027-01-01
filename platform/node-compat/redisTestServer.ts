// A minimal RESP peer on an ephemeral loopback port for both runtimes.
import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import assert from "node:assert/strict";
import { RespDecoder } from "../../internal/cache/redisWire.ts";

export async function redisTestServer() {
  const commands: string[][] = [];
  const sockets = new Set<Socket>();
  const values = new Map<string, string>();
  let connections = 0;
  let dropped = false;
  const server = createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    const decoder = new RespDecoder();
    socket.on("data", (chunk) => {
      for (const frame of decoder.push(chunk)) {
        assert.ok(Array.isArray(frame));
        const command = frame.map((arg) => {
          assert.ok(arg instanceof Uint8Array);
          return new TextDecoder().decode(arg);
        });
        commands.push(command);
        const [name, key, value] = command;
        switch (name) {
          case "HELLO": socket.write("%1\r\n+proto\r\n:3\r\n"); break;
          case "PING": socket.write("+PONG\r\n"); break;
          case "SET":
            values.set(key, value);
            socket.write("+OK\r\n");
            break;
          case "GET": {
            if (key === "drop" && !dropped) {
              dropped = true;
              socket.end("$5\r\npa");
              return;
            }
            const result = values.get(key);
            socket.write(result === undefined ? "$-1\r\n" : `$${Buffer.byteLength(result)}\r\n${result}\r\n`);
            break;
          }
          case "EVALSHA": socket.write("-NOSCRIPT No matching script\r\n"); break;
          case "EVAL": {
            const counter = command[3];
            const next = BigInt(values.get(counter) ?? "0") + 1n;
            values.set(counter, String(next));
            socket.write(`:${next}\r\n`);
            break;
          }
          default: socket.write("-ERR unknown command\r\n");
        }
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return {
    addr: `127.0.0.1:${addr.port}`,
    commands,
    connections: () => connections,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
