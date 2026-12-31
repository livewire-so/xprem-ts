import assert from "node:assert/strict";
import { test } from "node:test";
import { FakeClock } from "../types/clock.ts";
import { PortError } from "../types/errors.ts";
import { utf8Bytes, stringFromUtf8 } from "../gostd/strings.ts";
import type { RedisOptions, RedisFailoverOptions } from "./redisCache.ts";
import {
  createRedisClientFactory, encodeRedisCommand, RedisError, RedisWireClient, RespDecoder,
  type RedisSocket, type RedisWireDeps, type RedisConnectOptions,
} from "./redisWire.ts";

const options: RedisOptions = { addr: "host:6379", username: "", password: "", tlsConfig: null };
const hello = "%1\r\n+proto\r\n:3\r\n";
const ok = "+OK\r\n";
const pong = "+PONG\r\n";
const bulk = (value: string) => `$${utf8Bytes(value).length}\r\n${value}\r\n`;
const command = (...args: string[]) => `*${args.length}\r\n${args.map(bulk).join("")}`;
const helloCmd = command("HELLO", "3");
const pingCmd = command("PING");

class FakeSocket implements RedisSocket {
  writes: string[] = [];
  closed = false;
  private replies: (string | null)[];
  private chunks: (Uint8Array | null)[] = [];
  private wake?: () => void;

  constructor(...replies: (string | null)[]) {
    this.replies = replies;
  }

  feed(reply: string | null): void {
    if (reply === null) this.chunks.push(null);
    else for (const byte of utf8Bytes(reply)) this.chunks.push(Uint8Array.of(byte));
    this.wake?.();
  }

  async write(data: Uint8Array): Promise<void> {
    this.writes.push(stringFromUtf8(data));
    const reply = this.replies.shift();
    if (reply !== undefined) this.feed(reply);
  }

  async read(): Promise<Uint8Array | null> {
    if (!this.closed && !this.chunks.length) {
      await new Promise<void>((resolve) => { this.wake = resolve; });
    }
    return this.chunks.shift() ?? null;
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }
}

function fixture(sockets: FakeSocket[], deps: RedisWireDeps = {}, config: RedisOptions | RedisFailoverOptions = options) {
  const calls: RedisConnectOptions[] = [];
  const sleeps: number[] = [];
  const client = new RedisWireClient(config, async (target) => {
    const socket = sockets[calls.length];
    calls.push(target);
    if (!socket) throw new PortError("unexpected dial");
    return socket;
  }, {
    dialAttempts: 1, maxRetries: 0, random: () => 0.5,
    sleep: async (ms) => { sleeps.push(ms); }, ...deps,
  });
  return { client, calls, sleeps };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("command bytes use UTF-8 byte lengths and decimal integers", async () => {
  assert.deepEqual(encodeRedisCommand(["SET", "π", "", 21, -5n]),
    utf8Bytes("*5\r\n$3\r\nSET\r\n$2\r\nπ\r\n$0\r\n\r\n$2\r\n21\r\n$2\r\n-5\r\n"));
  assert.throws(() => encodeRedisCommand(["\udfff"]), TypeError);
  const { client, calls } = fixture([]);
  await assert.rejects(client.get("\ud800", 500), TypeError);
  assert.equal(calls.length, 0);
});

test("RESP2/3 compound reply split at every byte, including attributes and binary bulk", () => {
  const bytes = utf8Bytes(
    "|1\r\n+key\r\n+value\r\n*8\r\n%1\r\n+name\r\n~2\r\n#t\r\n#f\r\n" +
    ",-1.25e2\r\n(123456789012345678901234567890\r\n=6\r\ntxt:hi\r\n" +
    "$-1\r\n*-1\r\n_\r\n" + bulk("é\r\n\0") + ">2\r\n+event\r\n:-7\r\n+end\r\n",
  );
  const expected = [
    [new Map([["name", new Set([true, false])]]), -125, 123456789012345678901234567890n,
      { format: "txt", data: utf8Bytes("hi") }, null, null, null, utf8Bytes("é\r\n\0")],
    { push: ["event", -7n] }, "end",
  ];
  for (let i = 0; i <= bytes.length; i++) {
    const decoder = new RespDecoder();
    assert.deepEqual([...decoder.push(bytes.subarray(0, i)), ...decoder.push(bytes.subarray(i))], expected);
  }
  const decoder = new RespDecoder();
  assert.deepEqual(Array.from(bytes).flatMap((b) => decoder.push(Uint8Array.of(b))), expected);
  assert.deepEqual(decoder.push(utf8Bytes(",inf\r\n,-inf\r\n,nan\r\n")), [Infinity, -Infinity, NaN]);
  const [error] = decoder.push(utf8Bytes("-NOSCRIPT No matching script\r\n"));
  assert.ok(error instanceof RedisError);
  assert.equal(error.prefix, "NOSCRIPT");
  assert.equal(error.message, "NOSCRIPT No matching script");
});

test("malformed frames, oversized declarations and excessive depth fail closed", () => {
  for (const bad of [
    "?", "+str\n", "+str\rx", ":1.2\r\n", "(x\r\n", "$bad\r\n", "$-2\r\n", "$1\r\na!!",
    "#yes\r\n", "=3\r\nfoo\r\n", "_0\r\n", ",0x10\r\n", "*1\r\n".repeat(129),
    "$536870913\r\n", "*1000001\r\n", "%1000001\r\n", "~1000001\r\n", "+" + "a".repeat(1048577),
  ]) assert.throws(() => new RespDecoder().push(utf8Bytes(bad)), PortError);
});

test("HELLO variants, legacy AUTH fallback, DB selection and RESP2 without credentials", async () => {
  for (const username of ["", "user"]) {
    for (const password of ["", "secret"]) {
      for (const legacy of [true, false]) {
        const replies = [legacy ? "-ERR unknown command\r\n" : hello];
        const expected = [password ? command("HELLO", "3", "AUTH", username || "default", password) : helloCmd];
        if (legacy && password) {
          replies.push(ok);
          expected.push(username ? command("AUTH", username, password) : command("AUTH", password));
        }
        const db = username ? 2 : 0;
        if (db) {
          replies.push(ok);
          expected.push(command("SELECT", "2"));
        }
        const socket = new FakeSocket(...replies, ">1\r\n+ignore\r\n" + bulk("PONG"));
        const { client } = fixture([socket], {}, { ...options, username, password, db });
        await client.ping(500);
        assert.deepEqual(socket.writes, [...expected, pingCmd]);
        await client.close();
      }
    }
  }
});

test("failed AUTH and SELECT chain the server error and discard the socket without dial retries", async () => {
  for (const auth of [true, false]) {
    const socket = new FakeSocket(auth ? "-ERR old\r\n" : hello, "-ERR denied\r\n");
    const { client, calls } = fixture([socket], { dialAttempts: 5 }, { ...options, password: "pw", db: 1 });
    await assert.rejects(client.ping(500), (error: unknown) => {
      assert.ok(error instanceof PortError && error.cause instanceof RedisError);
      assert.equal(error.message, auth ? "failed to authenticate: ERR denied" :
        "failed to initialize connection options: ERR denied");
      return true;
    });
    assert.equal(calls.length, 1);
    assert.ok(socket.closed);
  }
});

test("one pooled connection carries the TTL matrix, GET, DEL and set members", async () => {
  const socket = new FakeSocket(hello, ok, ok, ok, ok, "_\r\n", "-ERR invalid expire time\r\n",
    "$-1\r\n", bulk("☃"), ":1\r\n", ":2\r\n", ":3\r\n", ":1\r\n", ":0\r\n");
  const { client, calls } = fixture([socket]);
  for (const ttl of [0, 5, -1]) await client.set("k", "v", ttl, 500);
  assert.equal(await client.setNx("k", "v", 0), true);
  assert.equal(await client.setNx("k", "v", 5), false);
  await assert.rejects(client.setNx("k", "v", -1), /invalid expire time/);
  assert.equal(await client.get("k", 500), null);
  assert.equal(await client.get("k", 500), "☃");
  await client.del("k", 500);
  assert.equal(await client.sAdd("k", ["x", "y"], 500), 2n);
  assert.equal(await client.sCard("k", 500), 3n);
  await client.expire("k", -1, 500);
  await client.expire("k", 0, 500);
  assert.deepEqual(socket.writes, [
    helloCmd, command("SET", "k", "v"), command("SET", "k", "v", "EX", "5"), command("SET", "k", "v"),
    command("SET", "k", "v", "NX"), command("SET", "k", "v", "EX", "5", "NX"),
    command("SET", "k", "v", "EX", "-1", "NX"), command("GET", "k"), command("GET", "k"),
    command("DEL", "k"), command("SADD", "k", "x", "y"), command("SCARD", "k"),
    command("EXPIRE", "k", "-1"), command("EXPIRE", "k", "0"),
  ]);
  assert.equal(calls.length, 1);
  await client.close();
});

test("EVALSHA uses SHA-1, falls back once only on NOSCRIPT and accepts Lua numeric bulk", async () => {
  const miss = "-NOSCRIPT missing\r\n";
  const socket = new FakeSocket(hello, miss, bulk("-72"), ":9\r\n", "-ERR script\r\n", miss, miss);
  const { client } = fixture([socket]);
  const run = () => client.eval("abc", ["a", "b"], [3, "str"], 500);
  assert.equal(await run(), -72n);
  assert.equal(await run(), 9n);
  await assert.rejects(run(), /ERR script/);
  await assert.rejects(run(), /NOSCRIPT missing/);
  const tail = ["2", "a", "b", "3", "str"];
  const sha = command("EVALSHA", "a9993e364706816aba3e25717850c26c9cd0d89d", ...tail);
  const script = command("EVAL", "abc", ...tail);
  assert.deepEqual(socket.writes, [helloCmd, sha, script, sha, sha, sha, script]);
  await client.close();
});

test("EOF, malformed replies, wrong types and READONLY destroy sockets before retry", async () => {
  for (const bad of [null, "!bad\r\n", ":123\r\n", "-READONLY old primary\r\n"]) {
    const first = new FakeSocket(hello, bad);
    const second = new FakeSocket(hello, pong);
    const { client, sleeps } = fixture([first, second], { maxRetries: 1 });
    await client.ping(500);
    assert.ok(first.closed);
    assert.deepEqual(second.writes, [helloCmd, pingCmd]);
    assert.deepEqual(sleeps, [16]);
    await client.close();
  }
});

test("server errors preserve healthy connections and retry only transient replies", async () => {
  const errors = ["LOADING", "TRYAGAIN", "MASTERDOWN", "CLUSTERDOWN", "NOREPLICAS", "ERR max number of clients reached"];
  const socket = new FakeSocket(hello, "-WRONGTYPE nope\r\n", ...errors.map((e) => `-${e} busy\r\n`), pong);
  const { client, sleeps, calls } = fixture([socket], { maxRetries: errors.length, maxRetryBackoffMs: 70 });
  await assert.rejects(client.ping(500), RedisError);
  assert.deepEqual(sleeps, []);
  await client.ping(500);
  assert.deepEqual(sleeps, [16, 24, 40, 70, 70, 70]);
  assert.equal(calls.length, 1);
  await client.close();
});

test("dial attempts precede command retries, with a single remaining budget", async () => {
  const clock = new FakeClock();
  const limits: number[] = [];
  const sleeps: number[] = [];
  const socket = new FakeSocket(hello, pong);
  const client = new RedisWireClient(options, async (_, limit) => {
    limits.push(limit);
    if (limits.length <= 5) throw new PortError("refused");
    return socket;
  }, {
    clock, random: () => 0,
    sleep: async (ms) => { sleeps.push(ms); clock.advance(BigInt(ms) * 1_000_000n); },
  });
  await client.ping(700);
  assert.deepEqual(limits, [700, 600, 500, 400, 300, 292]);
  assert.deepEqual(sleeps, [100, 100, 100, 100, 8]);
  await client.close();
});

test("read and write timeouts discard every failed attempt, including setNx", async () => {
  for (const write of [false, true]) {
    const sockets = [new FakeSocket(hello), new FakeSocket(hello)];
    if (write) {
      for (const socket of sockets) socket.write = () => new Promise<void>(() => {});
    }
    const { client, calls } = fixture(sockets, {
      maxRetries: 1, readTimeoutMs: write ? 500 : 5, writeTimeoutMs: write ? 5 : 500,
    });
    await assert.rejects(client.setNx("k", "v", 0), write ? /write timeout/ : /read timeout/);
    assert.equal(calls.length, 2);
    assert.ok(sockets.every((socket) => socket.closed));
    await client.close();
  }
});

test("expired context sends nothing and a pending read is closed without retries", async () => {
  const socket = new FakeSocket(hello);
  const { client, calls, sleeps } = fixture([socket], { maxRetries: 3 });
  for (const ms of [0, -1]) await assert.rejects(client.ping(ms), /context deadline exceeded/);
  assert.equal(calls.length, 0);
  await assert.rejects(client.ping(20), /context deadline exceeded/);
  assert.equal(calls.length, 1);
  assert.deepEqual(sleeps, []);
  assert.ok(socket.closed);
});

test("call deadline bounds a stalled dial, disposing late successes and capping backoff", async () => {
  const socket = new FakeSocket();
  let finish!: (value: RedisSocket) => void;
  const client = new RedisWireClient(options, () => new Promise((resolve) => { finish = resolve; }));
  await assert.rejects(client.ping(10), /context deadline exceeded/);
  finish(socket);
  await tick();
  assert.ok(socket.closed);
  const first = new FakeSocket(hello, null);
  const f = fixture([first], { clock: new FakeClock(), maxRetries: 3 });
  await assert.rejects(f.client.ping(10), /context deadline exceeded/);
  assert.deepEqual(f.sleeps, [10]);
  assert.equal(f.calls.length, 1);
});

test("a single reservation serializes concurrent commands in FIFO order", async () => {
  const socket = new FakeSocket(hello);
  const { client, calls } = fixture([socket], { poolSize: 1 });
  const results = Promise.all(["one", "two", "three"].map((key) => client.get(key, 1000)));
  for (const key of ["one", "two", "three"]) {
    await tick();
    assert.equal(socket.writes.at(-1), command("GET", key));
    socket.feed(bulk(key));
  }
  assert.deepEqual(await results, ["one", "two", "three"]);
  assert.equal(calls.length, 1);
  await client.close();
});

test("pool waits expire independently, timed-out waiters cannot steal a slot", async () => {
  const socket = new FakeSocket(hello);
  const { client } = fixture([socket], { poolSize: 1, poolTimeoutMs: 20 });
  const held = client.ping(1000);
  await assert.rejects(client.ping(5), { message: "context deadline exceeded" });
  await assert.rejects(client.ping(500), { message: "redis: connection pool timeout" });
  socket.feed(pong);
  await held;
  socket.feed(pong);
  await client.ping(500);
  assert.deepEqual(socket.writes, [helloCmd, pingCmd, pingCmd]);
  await client.close();
});

test("close interrupts waiters, pending reads and new operations and is idempotent", async () => {
  const socket = new FakeSocket(hello);
  const { client } = fixture([socket], { poolSize: 1 });
  const check = () => assert.rejects(client.ping(1000), { message: "redis: client is closed" });
  const both = Promise.all([check(), check()]);
  await tick();
  await Promise.all([client.close(), client.close(), both]);
  assert.ok(socket.closed);
  await check();
});

test("idle eviction uses monotonic time and keeps sockets at exactly the idle limit", async () => {
  const clock = new FakeClock();
  const first = new FakeSocket(hello, pong, pong);
  const { client, calls } = fixture([first, new FakeSocket(hello, pong)], { clock, connMaxIdleMs: 10 });
  await client.ping(500);
  clock.advance(10_000_000n);
  await client.ping(500);
  assert.equal(calls.length, 1);
  clock.advance(10_000_001n);
  await client.ping(500);
  assert.equal(calls.length, 2);
  assert.ok(first.closed);
  await client.close();
});

test("address parsing accepts IPv6 and localhost defaults, rejects invalid ports before dialing", async () => {
  for (const [addr, host] of [["[::1]:6379", "::1"], [":6379", "localhost"], ["", "localhost"]]) {
    const { client, calls } = fixture([new FakeSocket(hello, pong)], {}, { ...options, addr });
    await client.ping(500);
    assert.deepEqual(calls, [{ host, port: 6379, tls: null }]);
    await client.close();
  }
  const factory = createRedisClientFactory(async () => { throw new PortError("unexpected dial"); });
  for (const addr of ["x", "x:", "x:0", "x:-1", "x:123a", "x:65536", "::1:6379", "[::1]"]) {
    assert.throws(() => factory({ ...options, addr }), PortError);
  }
});

const sentinelOptions: RedisFailoverOptions = {
  sentinelAddrs: ["s1:26379", "s2:26379"], masterName: "main",
  username: "node", password: "private", sentinelPassword: "watch", db: 4,
  tlsConfig: { minVersion: "TLS1.2", rootCAsPem: Uint8Array.of(1) },
};
const discover = command("SENTINEL", "get-master-addr-by-name", "main");
const sentinelHello = command("HELLO", "3", "AUTH", "default", "watch");
const masterReply = (host: string) => command(host, "6379");
const subscribed = ">3\r\n+subscribe\r\n++switch-master\r\n:1\r\n";

test("Sentinel fallback, isolated credentials and a switch notification invalidate the pool", async () => {
  const missing = new FakeSocket(hello, command("bad", "65536"));
  const lookup = new FakeSocket("-ERR legacy\r\n", ok, masterReply("old"));
  const watch = new FakeSocket(hello, subscribed);
  const old = new FakeSocket(hello, ok, pong, pong);
  const next = new FakeSocket(hello, ok, pong);
  const { client, calls } = fixture([missing, lookup, watch, old, next], {}, sentinelOptions);
  await client.ping(1000);
  await tick();
  assert.deepEqual(missing.writes, [sentinelHello, discover]);
  assert.deepEqual(lookup.writes, [sentinelHello, command("AUTH", "watch"), discover]);
  assert.ok(missing.closed && lookup.closed);
  assert.deepEqual(watch.writes, [sentinelHello, command("SUBSCRIBE", "+switch-master")]);
  assert.deepEqual(old.writes, [
    command("HELLO", "3", "AUTH", "node", "private"), command("SELECT", "4"), pingCmd,
  ]);
  watch.feed(">3\r\n+message\r\n++switch-master\r\n+other old 6379 new 6380\r\n");
  await tick();
  await client.ping(500);
  assert.ok(!old.closed);
  watch.feed(">3\r\n+message\r\n++switch-master\r\n+main old 6379 new 6380\r\n");
  await tick();
  assert.ok(old.closed);
  await client.ping(500);
  assert.deepEqual(calls.map(({ host, port }) => [host, port]), [
    ["s1", 26379], ["s2", 26379], ["s2", 26379], ["old", 6379], ["new", 6380],
  ]);
  assert.ok(calls.every((target) => target.tls === sentinelOptions.tlsConfig));
  await client.close();
  assert.ok(watch.closed && next.closed);
});

test("failed master handshake triggers fresh discovery and the subscription accepts RESP2 arrays", async () => {
  const watch = new FakeSocket(hello, command("subscribe", "+switch-master", "1"));
  const broken = new FakeSocket(null);
  const second = new FakeSocket(hello, ok, pong);
  const { client, calls } = fixture([
    new FakeSocket(hello, masterReply("old")), watch, broken,
    new FakeSocket(hello, masterReply("second")), second,
    new FakeSocket(hello, ok, pong),
  ], {}, sentinelOptions);
  await client.ping(1000);
  assert.ok(broken.closed);
  watch.feed(command("message", "+switch-master", "main second 6379 third 6379"));
  await tick();
  assert.ok(second.closed);
  await client.ping(500);
  assert.deepEqual(calls.map((target) => target.host), ["s1", "s1", "old", "s1", "second", "third"]);
  await client.close();
});

test("Sentinel subscription failures back off independently and close interrupts sleep", async () => {
  const delays: number[] = [];
  const { client } = fixture([
    new FakeSocket(hello, masterReply("node")), new FakeSocket(null), new FakeSocket(hello, ok, pong),
  ], {
    sleep: async (ms) => {
      delays.push(ms);
      if (delays.length === 7) await new Promise<void>(() => {});
    },
  }, sentinelOptions);
  await client.ping(1000);
  await tick();
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  await client.close();
});
