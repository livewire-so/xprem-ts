// Golden vectors for the G-17 codec decision: compressBzip2 output
// must be byte-identical to Go's dsnet/compress writer at level 9, and
// Bzip2Reader must follow the Go standard library reader. The expected
// lengths and SHA-256 digests below were produced by running the Go
// original (internal/bsdiff compressBzip2 over github.com/dsnet/compress
// v0.0.1) on the same deterministic inputs on 2026-12-31; small outputs
// are pinned as full hex. Input generators are replicated exactly
// (LCG with uint32 wrap, pattern repeats).

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Bzip2Reader, compressBzip2, errEof } from "./bzip2.ts";

function sha256Hex(b: Uint8Array): string {
  return createHash("sha256").update(b).digest("hex");
}

function hex(b: Uint8Array): string {
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function lcg(n: number, seed: number): Uint8Array {
  const b = new Uint8Array(n);
  let x = seed >>> 0;
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    b[i] = (x >> 16) & 0xff;
  }
  return b;
}

function rep(pat: string, n: number): Uint8Array {
  const patBytes = new TextEncoder().encode(pat);
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    b[i] = patBytes[i % patBytes.length];
  }
  return b;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

// readAll mirrors io.ReadAll over the standard library reader.
export function readAllBzip2(data: Uint8Array, chunkSize = 65536): Uint8Array {
  const reader = new Bzip2Reader(data);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const buf = new Uint8Array(chunkSize);
    const { n, err } = reader.read(buf);
    if (n > 0) {
      chunks.push(buf.subarray(0, n));
      total += n;
    }
    if (err !== null) {
      if (err === errEof) break;
      throw err;
    }
    if (n === 0) {
      throw new Error("bzip2 reader returned 0 with no error");
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

const seq256 = new Uint8Array(256);
for (let i = 0; i < 256; i++) seq256[i] = i;
const runs = concat([
  new Uint8Array(300).fill(0x41),
  new Uint8Array(255).fill(0x42),
  new Uint8Array(256).fill(0x43),
  new Uint8Array(511).fill(0x44),
  new TextEncoder().encode("tail"),
]);
const mixed = concat([rep("abcd", 400000), lcg(600000, 7), rep("xyz", 400000)]);

const goldens: {
  name: string;
  data: Uint8Array;
  outLen: number;
  sha: string;
  hexOut?: string;
}[] = [
  {
    name: "empty",
    data: new Uint8Array(0),
    outLen: 14,
    sha: "d3dda84eb03b9738d118eb2be78e246106900493c0ae07819ad60815134a8058",
    hexOut: "425a683917724538509000000000",
  },
  {
    name: "one",
    data: new TextEncoder().encode("a"),
    outLen: 37,
    sha: "282ea473f04d7bcff77b9276c578b610094e10c8d2ff6d47ba6e1dab64583b4f",
    hexOut: "425a683931415926535919939b6b00000001002000200021184682ee48a70a120332736d60",
  },
  {
    name: "hello",
    data: new TextEncoder().encode("hello world\n"),
    outLen: 53,
    sha: "8b038a9b3752665fb8bec60e087a59f0c5db9402bcc8dd21250302fd89ec4037",
    hexOut:
      "425a68393141592653594eece8360000025180001040000644908020002228fd53f54ff40806040391f52e1772453850904eece836",
  },
  {
    name: "seq256",
    data: seq256,
    outLen: 401,
    sha: "ea92882da04a2498d5cdd0e8d9c9c6c290445d5942badccc510c5e8f98d1ef63",
  },
  {
    name: "seq256x40",
    data: concat(new Array<Uint8Array>(40).fill(seq256)),
    outLen: 826,
    sha: "262dccd2ee34c602d29876ecdbba7069fe6f8e061790e29ad579a8b744b54053",
  },
  {
    name: "runs",
    data: runs,
    outLen: 63,
    sha: "978ba7caeb6098256d7648c85f1657b5b7dea8014aa3a72a8e109b2cff44aa96",
    hexOut:
      "425a6839314159265359edddb8f2000002958080203c0020240400000820002129a991b28400c1047cabcace890bc0911cb7bb67c5dc914e14243b776e3c80",
  },
  {
    name: "abc1000",
    data: rep("abc", 3000),
    outLen: 45,
    sha: "1dd2fb99386464c9738b6cc78724f5901701775bac96e239dd21f64bae1aeb97",
    hexOut:
      "425a683931415926535995d0446b0001f381003800200021354d06635483aa41aa41e2ee48a70a1212ba088d60",
  },
  {
    name: "zeros100k",
    data: new Uint8Array(100000),
    outLen: 46,
    sha: "4d9632f49bb9c47025f51a6ca5b81431135182e47b01356a1a0f20950521eb60",
    hexOut:
      "425a6839314159265359bea9882b0000c45000c00004000008200020a534198c216c442f177245385090bea9882b",
  },
  {
    name: "same1m",
    data: new Uint8Array(1000000).fill(0x51),
    outLen: 48,
    sha: "123012ae91f828758003792101b1a5ab0db7cb42c5c7d75fde96f64dad18bb7b",
    hexOut:
      "425a68393141592653595028af3e0007a88240a00000020008200021354d06632a486d52921e2ee48a70a120a0515e7c",
  },
  {
    name: "periodic100k",
    data: rep("ab", 100000),
    outLen: 43,
    sha: "bf09351189f118566dd3836ca75618a632d081688b8ca41862ab06305ff5f0b5",
    hexOut:
      "425a6839314159265359d1e805a70061a781003000200020a408304941609282e2ee48a70a121a3d00b4e0",
  },
  {
    name: "periodic3_99999",
    data: rep("abc", 99999),
    outLen: 47,
    sha: "95c5e3275ad98e50016ebf2eb63ad457878af504cb554692cfb23a648614990d",
    hexOut:
      "425a6839314159265359f0672cfc00411a01003800200020a534198d25081d25081a4a103c5dc914e14243c19cb3f0",
  },
  {
    name: "lcg1000",
    data: lcg(1000, 42),
    outLen: 2054,
    sha: "8cfc99bda10ad3617818e11f69045ca87d2f8e54bd5867f33714cf28fcfc050e",
  },
  {
    name: "lcg100k",
    data: lcg(100000, 42),
    outLen: 101682,
    sha: "825675be7325aaef32947a3a42ac236b857c3371cfbc710cbccdcd3b8d1a4c04",
  },
  {
    name: "lcg1m (multi-block)",
    data: lcg(1000000, 42),
    outLen: 980103,
    sha: "b9463388160b8167e4d6e3465b36c5a8618484df31287fc3143d94ea244a2776",
  },
  {
    name: "words500k",
    data: rep("the quick brown fox jumps over the lazy dog. ", 500000),
    outLen: 219,
    sha: "ed61b8f195f589c926cf54052f71cbef8aca4dc88e473df752a0c6352084e2f3",
  },
  {
    name: "mixed1.4m (multi-block)",
    data: mixed,
    outLen: 598964,
    sha: "ae0b00d0e1cfe545cd7ef669db0a69410f44c5346542dd9bcdcf3338f2d64b41",
  },
  {
    name: "lcg900k (block boundary)",
    data: lcg(900000, 99),
    outLen: 878425,
    sha: "3a48af01f3910bd510300129a8e0f7864d50857a078cf07bb50654b10ffbbc51",
  },
  {
    name: "lcg901k (block boundary)",
    data: lcg(901000, 99),
    outLen: 880492,
    sha: "32fe7840a62bd8d6b80119994f134d2aaf31222cbe39a89c7fced2a4107c75a8",
  },
];

for (const g of goldens) {
  test(`compressBzip2 matches dsnet level 9: ${g.name}`, () => {
    const out = compressBzip2(g.data);
    assert.equal(out.length, g.outLen, "compressed length");
    assert.equal(sha256Hex(out), g.sha, "compressed bytes sha256");
    if (g.hexOut !== undefined) {
      assert.equal(hex(out), g.hexOut, "compressed bytes hex");
    }
  });

  test(`Bzip2Reader round-trips: ${g.name}`, () => {
    const out = compressBzip2(g.data);
    assert.deepEqual(readAllBzip2(out), g.data);
    // Small reads exercise the lazy block-CRC path across chunk edges.
    assert.deepEqual(readAllBzip2(out, 7), g.data);
  });
}

test("Bzip2Reader rejects bad magic and truncation like the standard library", () => {
  const good = compressBzip2(new TextEncoder().encode("hello world\n"));
  const badMagic = new Uint8Array(good);
  badMagic[0] = 0x58;
  assert.throws(() => readAllBzip2(badMagic), /bzip2 data invalid: bad magic value/);
  assert.throws(() => readAllBzip2(good.subarray(0, 10)), /unexpected EOF/);
  assert.throws(() => readAllBzip2(new Uint8Array(0)), /unexpected EOF/);
});

test("Bzip2Reader verifies block and file checksums at end of stream", () => {
  const good = compressBzip2(new TextEncoder().encode("hello world\n"));
  // Flip a bit in the stored block CRC (bytes 10..13 of the stream).
  const badBlockCrc = new Uint8Array(good);
  badBlockCrc[10] ^= 0xff;
  assert.throws(() => readAllBzip2(badBlockCrc), /block checksum mismatch/);
  // Flip a bit in the trailing file CRC.
  const badFileCrc = new Uint8Array(good);
  badFileCrc[badFileCrc.length - 1] ^= 0xff;
  assert.throws(() => readAllBzip2(badFileCrc), /file checksum mismatch/);
});

test("Bzip2Reader reads concatenated streams", () => {
  const a = compressBzip2(new TextEncoder().encode("first "));
  const b = compressBzip2(new TextEncoder().encode("second"));
  const joined = concat([a, b]);
  assert.equal(new TextDecoder().decode(readAllBzip2(joined)), "first second");
  // Trailing garbage after a complete stream is a continuation error.
  const garbage = concat([a, new TextEncoder().encode("XY")]);
  assert.throws(() => readAllBzip2(garbage), /bad magic value in continuation file/);
  const oneByte = concat([a, new TextEncoder().encode("B")]);
  assert.throws(() => readAllBzip2(oneByte), /unexpected EOF/);
});

test("Bzip2Reader lazy CRC: stopping early never sees the checksum error", () => {
  const good = compressBzip2(new TextEncoder().encode("hello world\n"));
  const badBlockCrc = new Uint8Array(good);
  badBlockCrc[10] ^= 0xff;
  const reader = new Bzip2Reader(badBlockCrc);
  const buf = new Uint8Array(5);
  const { n, err } = reader.read(buf);
  assert.equal(n, 5);
  assert.equal(err, null);
  assert.equal(new TextDecoder().decode(buf), "hello");
});
