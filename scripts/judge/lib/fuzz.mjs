// Adversarial property/fuzz checks for the ported pure functions.
//
// The golden fixtures pin fixed vectors; this harness explores the
// input space around them with a deterministic seeded PRNG (same
// seed, same cases, on Node and Bun -- a failure reproduces from the
// printed seed and iteration). Oracles, per section:
//   bucketing  exact differential vs the reference formula, plus
//              monotonicity/range/empty-client invariants.
//   json       exact differential vs the reference Go-JSON encoder
//              over generated values, floats from raw bit patterns,
//              strings with escapes/astral/lone surrogates, maps,
//              []byte and RawMessage shapes.
//   sfv        generated RFC 8941 dictionaries round-trip through
//              parseSfvDictionary; garbage never throws and
//              requestedSigningKey stays fail-closed (a present
//              header never resolves to "no signature").
//   header     HeaderDictionary encode -> SFV parse round-trip,
//              sorted keys, bound/unsafe members dropped.
//   failed-ids clean lists keep first-five-unique order; garbage
//              never throws and any result is <=5 unique canonical
//              UUIDs; parseUuid output is canonical and idempotent.
//   pattern    matchPattern vs an independent DP glob oracle;
//              collapseWildcards is idempotent and match-preserving.
//   signing    random bodies: port signature equals the reference
//              node:crypto signature byte for byte, tamper and
//              cross-key verification fail.
//
// runFuzz accepts module overrides so the source-mutation harness
// (lib/source-mutations.mjs) can point a section at a mutated copy
// of a port file and require this harness to go red.

import { readFileSync } from "node:fs";
import * as reference from "./reference.mjs";
import { portedVerify } from "./ported.mjs";
import * as bucketingModule from "../../../internal/rollout/bucketing.ts";
import * as cryptoModule from "../../../internal/crypto/crypto.ts";
import * as jsonModule from "../../../internal/gostd/encoding_json.ts";
import * as headerDictionaryModule from "../../../internal/services/header_dictionary.ts";
import * as manifestHandlerModule from "../../../internal/handlers/manifest_handler.ts";
import * as failedIdsModule from "../../../internal/update/failed_ids.ts";
import * as branchPatternModule from "../../../internal/branch/pattern.ts";

export const fuzzSections = [
  "bucketing",
  "json",
  "sfv",
  "header",
  "failed-ids",
  "pattern",
  "signing",
];

const defaultModules = {
  bucketing: bucketingModule,
  crypto: cryptoModule,
  json: jsonModule,
  headerDictionary: headerDictionaryModule,
  manifestHandler: manifestHandlerModule,
  failedIds: failedIdsModule,
  branchPattern: branchPatternModule,
};

// splitmix32: small, deterministic across runtimes (Math.imul only).
function makeRng(seed) {
  let state = seed >>> 0;
  const nextUint = () => {
    state = (state + 0x9e3779b9) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 16), 0x21f0aaad);
    z = Math.imul(z ^ (z >>> 15), 0x735a2d97);
    return (z ^ (z >>> 15)) >>> 0;
  };
  return {
    uint: nextUint,
    // Integer in [0, n).
    below: (n) => nextUint() % n,
    // Integer in [lo, hi].
    range: (lo, hi) => lo + (nextUint() % (hi - lo + 1)),
    pick: (items) => items[nextUint() % items.length],
    chance: (p) => nextUint() / 0x100000000 < p,
  };
}

class StopFuzz extends Error {}

class Checker {
  constructor(stopOnFirstFailure) {
    this.count = 0;
    this.failures = [];
    this.stopOnFirstFailure = stopOnFirstFailure;
    this.section = "";
    this.iteration = 0;
  }
  check(condition, detail, input) {
    this.count++;
    if (!condition) {
      this.failures.push({
        section: this.section,
        iteration: this.iteration,
        detail,
        input: input === undefined ? undefined : String(input).slice(0, 300),
      });
      if (this.stopOnFirstFailure) throw new StopFuzz();
    }
  }
  equal(actual, expected, detail, input) {
    this.check(
      Object.is(actual, expected),
      detail + ": expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual),
      input,
    );
  }
}

const STRING_PIECES = [
  "a", "Z", "0", ":", "|", "-", "_", "/", ".", " ", "\t", "\n", "\r",
  "\"", "\\", "<", ">", "&", "'", "=", ",", ";", "(", ")", "*", "?",
  "\u0000", "\u001f", "\u007f", "\b", "\f", "é", "기능", "🚀",
  "\ue000", "\u{10000}", "\u2028", "\u2029", "\ufffd", "\ufeff",
  "device", "salt", "update:", "main", "1.0.0",
];

function randomString(rng, maxPieces = 12) {
  const pieces = rng.below(maxPieces + 1);
  let out = "";
  for (let i = 0; i < pieces; i++) out += rng.pick(STRING_PIECES);
  return out;
}

function randomAscii(rng, alphabet, maxLength) {
  const length = rng.below(maxLength + 1);
  let out = "";
  for (let i = 0; i < length; i++) out += alphabet[rng.below(alphabet.length)];
  return out;
}

// --- bucketing -------------------------------------------------------------

function fuzzBucketing(checker, rng, modules, iterations) {
  const { bucket, inBucket, updateSalt } = modules.bucketing;
  for (let i = 0; i < iterations; i++) {
    checker.iteration = i;
    const clientID = rng.chance(0.05) ? "" : randomString(rng);
    const salt = randomString(rng);
    const actual = bucket(clientID, salt);
    checker.equal(actual, reference.bucket(clientID, salt), "bucket differential",
      JSON.stringify([clientID, salt]));
    checker.check(actual >= 0 && actual <= 1, "bucket in [0,1]", actual);
    if (clientID === "") checker.equal(actual, 1, "empty client buckets to 1");
    // Monotonicity across a percentage sweep, including unclamped ends.
    let previous = false;
    for (const percentage of [-10, 0, 1, 10, 25, 50, 75, 90, 99, 100, 101, 200]) {
      const inside = inBucket(clientID, salt, percentage);
      checker.equal(inside, reference.inBucket(clientID, salt, percentage),
        "inBucket differential @" + percentage, JSON.stringify([clientID, salt]));
      checker.check(!previous || inside, "inBucket monotonic @" + percentage,
        JSON.stringify([clientID, salt, actual]));
      previous = inside;
    }
    const appId = randomString(rng, 4);
    const branch = randomString(rng, 4);
    const runtime = randomString(rng, 3);
    // Row ids beyond 2^53 must survive as decimal strings.
    const updateId = rng.chance(0.3)
      ? (9007199254740992n + BigInt(rng.below(1000000))).toString()
      : String(rng.below(1000000000));
    checker.equal(
      updateSalt(appId, branch, runtime, updateId),
      reference.updateSalt(appId, branch, runtime, updateId),
      "updateSalt differential",
      JSON.stringify([appId, branch, runtime, updateId]),
    );
  }
}

// --- JSON ------------------------------------------------------------------

function randomFloat(rng) {
  // Raw bit patterns reach subnormals, huge exponents and -0 that
  // decimal generators never produce.
  const view = new DataView(new ArrayBuffer(8));
  view.setUint32(0, rng.uint());
  view.setUint32(4, rng.uint());
  return view.getFloat64(0);
}

function randomJsonValue(rng, depth) {
  const kind = rng.below(depth > 0 ? 10 : 7);
  switch (kind) {
    case 0:
      return { port: null, ref: null };
    case 1: {
      const value = rng.chance(0.5);
      return { port: value, ref: value };
    }
    case 2: {
      let value = randomString(rng);
      if (rng.chance(0.1)) value += String.fromCharCode(rng.pick([0xd800, 0xdc00, 0xdfff]));
      return { port: value, ref: value };
    }
    case 3: {
      let value = randomFloat(rng);
      if (!Number.isFinite(value)) value = rng.pick([0, -0, 1e21, 1e-7, 0.1, 5e-324]);
      return { port: value, ref: value };
    }
    case 4: {
      const value = BigInt(rng.uint()) * (rng.chance(0.5) ? 1n : -1n) +
        BigInt(rng.below(1000));
      return { port: value, ref: value };
    }
    case 5: {
      const bytes = new Uint8Array(rng.below(20));
      for (let i = 0; i < bytes.length; i++) bytes[i] = rng.below(256);
      return { port: bytes, ref: reference.goBytes([...bytes]) };
    }
    case 6: {
      const items = [];
      const refItems = [];
      const length = rng.below(5);
      for (let i = 0; i < length; i++) {
        const item = randomJsonValue(rng, depth - 1);
        items.push(item.port);
        refItems.push(item.ref);
      }
      return { port: items, ref: refItems };
    }
    case 7: {
      // String-keyed map: insertion order is shuffled on purpose;
      // both encoders must emit Go byte order.
      const entries = [];
      const seen = new Set();
      const length = rng.below(6);
      for (let i = 0; i < length; i++) {
        const key = randomString(rng, 4) + "#" + i;
        if (seen.has(key)) continue;
        seen.add(key);
        const item = randomJsonValue(rng, depth - 1);
        entries.push([key, item]);
      }
      return {
        port: new Map(entries.map(([key, item]) => [key, item.port])),
        ref: reference.goMap(entries.map(([key, item]) => [key, item.ref])),
      };
    }
    case 8: {
      const entries = [];
      const seen = new Set();
      const length = rng.below(6);
      for (let i = 0; i < length; i++) {
        const key = rng.chance(0.4)
          ? BigInt(rng.range(-100, 100)) + (rng.chance(0.3) ? 9007199254740992n : 0n)
          : rng.range(-1000, 1000);
        const rendered = String(key);
        if (seen.has(rendered)) continue;
        seen.add(rendered);
        const item = randomJsonValue(rng, depth - 1);
        entries.push([key, item]);
      }
      return {
        port: new Map(entries.map(([key, item]) => [key, item.port])),
        ref: reference.goMap(entries.map(([key, item]) => [key, item.ref])),
      };
    }
    default: {
      const record = {};
      const entries = [];
      const length = rng.below(5);
      for (let i = 0; i < length; i++) {
        const key = "k" + rng.below(1000) + "_" + i;
        const item = randomJsonValue(rng, depth - 1);
        record[key] = item.port;
        entries.push([key, item.ref]);
      }
      return { port: record, ref: reference.goMap(entries) };
    }
  }
}

function fuzzJson(checker, rng, modules, iterations) {
  const json = modules.json;
  for (let i = 0; i < iterations; i++) {
    checker.iteration = i;
    const { port, ref } = randomJsonValue(rng, 3);
    let actual;
    let actualError = null;
    try {
      actual = json.jsonEncodeAny(port);
    } catch (error) {
      actualError = error;
    }
    let expected;
    let expectedError = null;
    try {
      expected = reference.goJsonEncode(ref);
    } catch (error) {
      expectedError = error;
    }
    checker.check(
      (actualError === null) === (expectedError === null),
      "jsonEncodeAny error agreement: port " + actualError + ", reference " + expectedError,
    );
    if (actualError === null && expectedError === null) {
      checker.equal(actual, expected, "jsonEncodeAny differential");
      // The output must at least be valid JSON for a strict parser.
      let parses = true;
      try {
        JSON.parse(actual);
      } catch {
        parses = false;
      }
      checker.check(parses, "jsonEncodeAny output parses", actual);
    }
  }
  // Float formatting from bit patterns, both widths.
  for (let i = 0; i < iterations; i++) {
    checker.iteration = i;
    const value = randomFloat(rng);
    for (const bitSize of [64, 32]) {
      let actual;
      let actualError = null;
      try {
        actual = json.jsonEncodeFloat(value, bitSize);
      } catch (error) {
        actualError = error;
      }
      let expected;
      let expectedError = null;
      try {
        expected = reference.goJsonEncodeFloat(value, bitSize);
      } catch (error) {
        expectedError = error;
      }
      checker.check(
        (actualError === null) === (expectedError === null),
        "jsonEncodeFloat" + bitSize + " error agreement for " + value,
      );
      if (actualError === null && expectedError === null) {
        checker.equal(actual, expected, "jsonEncodeFloat" + bitSize + " differential", value);
        const parsed = Number(actual);
        const roundTrips = bitSize === 32
          ? Math.fround(parsed) === Math.fround(value)
          : parsed === value;
        checker.check(roundTrips, "jsonEncodeFloat" + bitSize + " round-trips", value + " -> " + actual);
      }
    }
    const text = randomString(rng) +
      (rng.chance(0.15) ? String.fromCharCode(rng.pick([0xd800, 0xdfff])) : "");
    checker.equal(json.jsonQuote(text), reference.goJsonEncodeString(text),
      "jsonQuote differential", JSON.stringify(text));
  }
  // RawMessage compaction and integer range boundaries.
  for (let i = 0; i < Math.ceil(iterations / 3); i++) {
    checker.iteration = i;
    const inner = randomJsonValue(rng, 1);
    let rawText;
    try {
      rawText = reference.goJsonEncode(inner.ref);
    } catch {
      continue;
    }
    const spaced = "  " + rawText.replaceAll(",", " , ").replaceAll(":", " : ") + "\n";
    // Whitespace insertion above also lands inside strings; only use
    // it when it stays valid JSON with the same parse tree.
    let usable = true;
    try {
      usable = JSON.stringify(JSON.parse(spaced)) === JSON.stringify(JSON.parse(rawText));
    } catch {
      usable = false;
    }
    if (usable) {
      checker.equal(
        json.jsonEncodeRaw(new TextEncoder().encode(spaced)),
        reference.goJsonEncode(reference.goRaw(spaced)),
        "jsonEncodeRaw differential",
        spaced,
      );
    }
    checker.equal(json.jsonEncodeBytes(null), "null", "nil []byte encodes null");
    checker.equal(json.jsonEncodeBytes(new Uint8Array(0)), '""', "empty []byte encodes empty string");
    checker.equal(json.jsonEncodeRaw(null), "null", "nil RawMessage encodes null");
    const int64 = BigInt(rng.uint()) - 2147483648n + (rng.chance(0.2) ? 9223372036854775807n : 0n);
    const inRange = int64 >= -9223372036854775808n && int64 <= 9223372036854775807n;
    let threw = false;
    try {
      json.jsonEncodeInt64(int64);
    } catch {
      threw = true;
    }
    checker.equal(threw, !inRange, "jsonEncodeInt64 range check", int64);
  }
}

// --- SFV / header dictionary ----------------------------------------------

const SFV_KEY_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789_*-";

function randomSfvKey(rng) {
  let key = "abcdefghijklmnopqrstuvwxyz*"[rng.below(27)];
  key += randomAscii(rng, SFV_KEY_CHARS, 8);
  return key;
}

function escapeSfvString(value) {
  return value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"");
}

function fuzzJsonBoundaries(checker, modules) {
  checker.iteration = -1;
  const json = modules.json;
  // Notation thresholds and range edges random bit patterns rarely
  // land on: f form for 1e-6 <= |x| < 1e21, e form outside it, in
  // both widths (float32 thresholds compare in float32).
  for (const value of [
    1e20, 9.999999e20, 1e21, -1e21, 1e-6, 9.999999e-7, 1e-7,
    123456789.12345679, 5e-324, 1.7976931348623157e308, 0.1, -0,
  ]) {
    for (const bitSize of [64, 32]) {
      let actual;
      let actualError = null;
      try {
        actual = json.jsonEncodeFloat(value, bitSize);
      } catch (error) {
        actualError = error;
      }
      let expected;
      let expectedError = null;
      try {
        expected = reference.goJsonEncodeFloat(value, bitSize);
      } catch (error) {
        expectedError = error;
      }
      checker.check(
        (actualError === null) === (expectedError === null),
        "jsonEncodeFloat" + bitSize + " boundary error agreement for " + value,
      );
      if (actualError === null && expectedError === null) {
        checker.equal(actual, expected,
          "jsonEncodeFloat" + bitSize + " boundary differential", value);
      }
    }
  }
}

function fuzzSfv(checker, rng, modules, iterations) {
  const { parseSfvDictionary, requestedSigningKey } = modules.manifestHandler;
  for (let i = 0; i < iterations; i++) {
    checker.iteration = i;
    // Generated dictionary: string members must round-trip, other
    // members must stay non-string, keyid negotiation must follow.
    const members = [];
    const seen = new Set();
    const count = rng.range(1, 5);
    for (let m = 0; m < count; m++) {
      let key = m === 0 && rng.chance(0.7) ? "keyid" : randomSfvKey(rng);
      if (seen.has(key)) key = key + "x" + m;
      seen.add(key);
      const kind = rng.below(6);
      if (kind === 0) {
        const value = randomAscii(rng, "abcXYZ019 -_./", 10);
        members.push({ key, encoded: key + "=\"" + escapeSfvString(value) + "\"", stringValue: value });
      } else if (kind === 1) {
        members.push({ key, encoded: key + "=" + rng.range(-100000, 100000), stringValue: null });
      } else if (kind === 2) {
        members.push({ key, encoded: key + "=?" + rng.below(2), stringValue: null });
      } else if (kind === 3) {
        members.push({ key, encoded: key + "=tok" + randomAscii(rng, "abcXYZ019", 6), stringValue: null });
      } else if (kind === 4) {
        members.push({ key, encoded: key, stringValue: null });
      } else {
        members.push({
          key,
          encoded: key + "=(" + rng.range(0, 99) + " \"s\" ?1)",
          stringValue: null,
        });
      }
    }
    const header = members.map((member) => member.encoded).join(", ");
    const parsed = parseSfvDictionary(header);
    checker.check(parsed !== null, "generated dictionary parses", header);
    if (parsed !== null) {
      for (const member of members) {
        const value = parsed.get(member.key);
        if (member.stringValue !== null) {
          checker.equal(value, member.stringValue, "SFV string member round-trips", header);
        } else {
          checker.check(typeof value !== "string", "SFV non-string member stays non-string", header);
        }
      }
    }
    const keyidMember = members.find((member) => member.key === "keyid");
    const expectedKey = keyidMember?.stringValue ? keyidMember.stringValue : "main";
    checker.equal(requestedSigningKey([header]), expectedKey,
      "requestedSigningKey follows dictionary", header);

    // Garbage: never throws, present header never fails open.
    const garbage = randomAscii(rng, "abcXYZ019=,;()\"\\:?@%.*-_ \t", 40);
    let garbageParsed;
    let threw = false;
    try {
      garbageParsed = parseSfvDictionary(garbage);
    } catch {
      threw = true;
    }
    checker.check(!threw, "parseSfvDictionary never throws", JSON.stringify(garbage));
    checker.check(garbageParsed === null || garbageParsed instanceof Map,
      "parseSfvDictionary returns Map or null", JSON.stringify(garbage));
    const resolved = requestedSigningKey([garbage]);
    checker.check(garbage === "" || resolved !== "",
      "requestedSigningKey fail-closed on garbage", JSON.stringify(garbage));
  }
  // Fixed adversarial invariants the generators above may miss.
  checker.iteration = -1;
  checker.equal(parseSfvDictionary("Keyid=\"main\""), null,
    "uppercase SFV key is a syntax error");
  checker.equal(requestedSigningKey(["keyid=\"\""]), "main",
    "empty keyid falls back to main, never unsigned");
  checker.equal(requestedSigningKey([]), "", "absent header asks for no signature");
  checker.equal(requestedSigningKey([""]), "", "empty header asks for no signature");
  checker.equal(requestedSigningKey(["true"]), "main",
    "non-dictionary header still asks for a signature");
  const duplicate = parseSfvDictionary("keyid=\"first\", keyid=\"second\"");
  checker.equal(duplicate?.get("keyid"), "second", "duplicate SFV key keeps last value");
  checker.equal(requestedSigningKey(["keyid=\"a\", keyid=\"b\""]), "b",
    "duplicate keyid negotiation keeps last value");
}

function fuzzHeader(checker, rng, modules, iterations) {
  const { HeaderDictionary, escapeStructuredString, isStructuredStringSafe } =
    modules.headerDictionary;
  const { parseSfvDictionary } = modules.manifestHandler;
  for (let i = 0; i < iterations; i++) {
    checker.iteration = i;
    const dictionary = new HeaderDictionary();
    const expected = new Map();
    const count = rng.range(0, 6);
    for (let m = 0; m < count; m++) {
      const key = randomSfvKey(rng) + m;
      // Safe alphabet includes quote, backslash and comma: the
      // escaping must carry them through an SFV parse unchanged.
      const value = randomAscii(rng, "abcXYZ019 \"\\,;=/-_.", 24) || "v";
      dictionary.set(key, value);
      if (isStructuredStringSafe(value)) expected.set(key, value);
    }
    const encoded = dictionary.encode();
    if (expected.size === 0) {
      checker.equal(encoded, "", "empty dictionary encodes empty");
      continue;
    }
    const parsed = parseSfvDictionary(encoded);
    checker.check(parsed !== null, "encoded dictionary parses as SFV", encoded);
    if (parsed !== null) {
      checker.equal(parsed.size, expected.size, "encoded dictionary member count", encoded);
      for (const [key, value] of expected) {
        checker.equal(parsed.get(key), value, "header member round-trips", encoded);
      }
    }
    // Keys render in sorted order: same state, same bytes. The
    // expected encoding is rebuilt from the member set (values may
    // contain key-shaped text, so extracting keys by regex from the
    // encoded form would judge the values, not the ordering).
    const expectedEncoded = [...expected.keys()].sort()
      .map((key) => key + "=\"" + escapeStructuredString(expected.get(key)) + "\"")
      .join(", ");
    checker.equal(encoded, expectedEncoded, "header encoding sorted and escaped");
    // Escaping alone round-trips through the SFV string parser.
    const raw = randomAscii(rng, "ab\"\\", 12);
    const reparsed = parseSfvDictionary("k=\"" + escapeStructuredString(raw) + "\"");
    checker.equal(reparsed?.get("k"), raw, "escapeStructuredString round-trips",
      JSON.stringify(raw));
  }
  checker.iteration = -1;
  const bounded = new HeaderDictionary();
  bounded.set("k", "x".repeat(513));
  checker.equal(bounded.encode(), "", "oversize header member dropped, not cut");
  bounded.set("k", "x".repeat(512));
  checker.check(bounded.encode().length > 512, "512-byte header member kept");
  const unsafe = new HeaderDictionary();
  unsafe.set("k", "café");
  checker.equal(unsafe.encode(), "", "non-ASCII header member dropped");
  unsafe.set("k", "a\nb");
  checker.equal(unsafe.encode(), "", "control-char header member dropped");
}

// --- failed update ids ------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function randomUuid(rng) {
  const hex = "0123456789abcdef";
  let out = "";
  for (let i = 0; i < 32; i++) {
    if (i === 8 || i === 12 || i === 16 || i === 20) out += "-";
    out += hex[rng.below(16)];
  }
  return out;
}

function fuzzFailedIds(checker, rng, modules, iterations) {
  const { parseFailedUpdateIds, parseUuid } = modules.failedIds;
  for (let i = 0; i < iterations; i++) {
    checker.iteration = i;
    // Clean list: first five unique valid ids, in order.
    const ids = [];
    const entries = [];
    const count = rng.range(0, 9);
    for (let e = 0; e < count; e++) {
      if (rng.chance(0.25) && ids.length > 0) {
        entries.push("\"" + rng.pick(ids) + "\"");
        continue;
      }
      if (rng.chance(0.2)) {
        entries.push("\"" + randomAscii(rng, "xyz-{}", 12) + "\"");
        continue;
      }
      const id = randomUuid(rng);
      if (!ids.includes(id)) ids.push(id);
      const form = rng.below(4);
      const rendered = form === 0 ? id
        : form === 1 ? id.toUpperCase()
        : form === 2 ? "urn:uuid:" + id
        : "{" + id + "}";
      entries.push("\"" + rendered + "\"");
    }
    const header = entries.join(", ");
    const parsed = parseFailedUpdateIds(header);
    const expected = ids.slice(0, 5);
    checker.equal(
      JSON.stringify(parsed),
      JSON.stringify(expected.length === 0 ? null : expected),
      "clean failed-ids list keeps first five unique",
      header,
    );

    // Garbage: never throws, result invariant holds.
    const garbage = randomString(rng, 20);
    let garbageParsed;
    let threw = false;
    try {
      garbageParsed = parseFailedUpdateIds(garbage);
    } catch {
      threw = true;
    }
    checker.check(!threw, "parseFailedUpdateIds never throws", JSON.stringify(garbage));
    checker.check(
      garbageParsed === null ||
        (Array.isArray(garbageParsed) && garbageParsed.length <= 5 &&
          new Set(garbageParsed).size === garbageParsed.length &&
          garbageParsed.every((id) => UUID_RE.test(id))),
      "garbage failed-ids result invariant",
      JSON.stringify(garbage) + " -> " + JSON.stringify(garbageParsed),
    );

    // parseUuid: canonical output, idempotent, uppercase folds.
    const id = randomUuid(rng);
    checker.equal(parseUuid(id.toUpperCase()), id, "parseUuid folds uppercase", id);
    checker.equal(parseUuid("urn:uuid:" + id), id, "parseUuid urn form", id);
    checker.equal(parseUuid("{" + id + "}"), id, "parseUuid braced form", id);
    checker.equal(parseUuid(id.replaceAll("-", "")), id, "parseUuid raw hex form", id);
    const mutated = randomAscii(rng, "0123456789abcdefxyz-{}", 38);
    const mutatedParsed = parseUuid(mutated);
    checker.check(
      mutatedParsed === null ||
        (UUID_RE.test(mutatedParsed) && parseUuid(mutatedParsed) === mutatedParsed),
      "parseUuid output canonical and idempotent",
      mutated,
    );
  }
  checker.iteration = -1;
  // The 512-byte bound: a valid id entirely past it is never reached.
  const lateId = "11111111-1111-4111-8111-111111111111";
  const padded = "\"" + "x".repeat(520) + "\", \"" + lateId + "\"";
  checker.equal(parseFailedUpdateIds(padded), null,
    "failed id past the 512-byte bound is not reached");
  checker.equal(parseFailedUpdateIds(""), null, "empty failed-ids header is null");
}

// --- branch pattern ---------------------------------------------------------

function globOracle(pattern, name) {
  if (pattern === "") return false;
  // Classic DP glob: "*" matches any run, everything else literal.
  const dp = Array.from({ length: pattern.length + 1 }, () =>
    new Array(name.length + 1).fill(false));
  dp[0][0] = true;
  for (let i = 1; i <= pattern.length; i++) {
    if (pattern[i - 1] === "*") dp[i][0] = dp[i - 1][0];
  }
  for (let i = 1; i <= pattern.length; i++) {
    for (let j = 1; j <= name.length; j++) {
      dp[i][j] = pattern[i - 1] === "*"
        ? dp[i - 1][j] || dp[i][j - 1]
        : dp[i - 1][j - 1] && pattern[i - 1] === name[j - 1];
    }
  }
  return dp[pattern.length][name.length];
}

function fuzzPattern(checker, rng, modules, iterations) {
  const { matchPattern, collapseWildcards } = modules.branchPattern;
  for (let i = 0; i < iterations; i++) {
    checker.iteration = i;
    const pattern = randomAscii(rng, "ab*-/", 10);
    const name = randomAscii(rng, "ab-/", 10);
    checker.equal(matchPattern(pattern, name), globOracle(pattern, name),
      "matchPattern differential", JSON.stringify([pattern, name]));
    const collapsed = collapseWildcards(pattern);
    checker.check(!collapsed.includes("**"), "collapseWildcards removes runs", pattern);
    checker.equal(collapseWildcards(collapsed), collapsed,
      "collapseWildcards idempotent", pattern);
    checker.equal(matchPattern(collapsed, name), matchPattern(pattern, name),
      "collapseWildcards preserves matching", JSON.stringify([pattern, name]));
  }
  checker.iteration = -1;
  // Anchor overlap: the prefix and suffix must not share characters.
  checker.equal(matchPattern("ab*ba", "aba"), false, "pattern anchors do not overlap");
  checker.equal(matchPattern("a*a", "a"), false, "pattern anchors do not overlap (single char)");
  checker.equal(matchPattern("a*a", "aa"), true, "wildcard matches empty run");
  checker.equal(matchPattern("", ""), false, "empty pattern matches nothing");
  checker.equal(matchPattern("*", ""), true, "bare wildcard matches empty name");
}

// --- signing ----------------------------------------------------------------

const signingFixture = JSON.parse(
  readFileSync(new URL("../fixtures/signing.json", import.meta.url), "utf8"),
);

async function fuzzSigning(checker, rng, modules, iterations) {
  const { signRSASHA256 } = modules.crypto;
  const keys = signingFixture.keys;
  for (let i = 0; i < iterations; i++) {
    checker.iteration = i;
    const length = rng.pick([0, 1, 31, 32, 33, 255, 1024, rng.below(4096)]);
    const data = new Uint8Array(length);
    for (let b = 0; b < length; b++) data[b] = rng.below(256);
    const key = keys[i % keys.length];
    const other = keys[(i + 1) % keys.length];
    const signature = await signRSASHA256(data, key.privatePkcs1Pem);
    checker.equal(
      signature,
      reference.signRSASHA256Node(Buffer.from(data), key.privatePkcs1Pem),
      "port signature equals reference signature",
      "body length " + length + ", key " + key.keyId,
    );
    checker.equal(await portedVerify(data, signature, key.publicSpkiPem), true,
      "port signature verifies", key.keyId);
    const tampered = data.length === 0 ? new Uint8Array([0]) : new Uint8Array(data);
    if (data.length > 0) tampered[0] ^= 0x01;
    checker.equal(await portedVerify(tampered, signature, key.publicSpkiPem), false,
      "tampered body does not verify", key.keyId);
    checker.equal(await portedVerify(data, signature, other.publicSpkiPem), false,
      "cross-key signature does not verify", key.keyId + " vs " + other.keyId);
  }
}

// --- runner -----------------------------------------------------------------

const sectionRunners = {
  "bucketing": (checker, rng, modules, scale) =>
    fuzzBucketing(checker, rng, modules, Math.round(4000 * scale)),
  "json": (checker, rng, modules, scale) => {
    fuzzJsonBoundaries(checker, modules);
    return fuzzJson(checker, rng, modules, Math.round(2500 * scale));
  },
  "sfv": (checker, rng, modules, scale) =>
    fuzzSfv(checker, rng, modules, Math.round(3000 * scale)),
  "header": (checker, rng, modules, scale) =>
    fuzzHeader(checker, rng, modules, Math.round(1500 * scale)),
  "failed-ids": (checker, rng, modules, scale) =>
    fuzzFailedIds(checker, rng, modules, Math.round(2500 * scale)),
  "pattern": (checker, rng, modules, scale) =>
    fuzzPattern(checker, rng, modules, Math.round(6000 * scale)),
  "signing": (checker, rng, modules, scale) =>
    fuzzSigning(checker, rng, modules, Math.max(4, Math.round(16 * scale))),
};

export async function runFuzz(options = {}) {
  const seed = options.seed ?? 0x5eed;
  const scale = options.scale ?? 1;
  const sections = options.sections ?? fuzzSections;
  const modules = { ...defaultModules, ...(options.modules ?? {}) };
  const checker = new Checker(options.stopOnFirstFailure ?? false);
  const perSection = {};
  try {
    for (const section of sections) {
      const runner = sectionRunners[section];
      if (!runner) throw new Error("unknown fuzz section: " + section);
      checker.section = section;
      const before = checker.count;
      // Per-section seed stream: adding a section does not reshuffle
      // the cases of the others.
      const rng = makeRng(seed ^ (fuzzSections.indexOf(section) + 1) * 0x85ebca6b);
      await runner(checker, rng, modules, scale);
      perSection[section] = checker.count - before;
    }
  } catch (error) {
    if (!(error instanceof StopFuzz)) throw error;
    perSection[checker.section] = perSection[checker.section] ?? 0;
  }
  return {
    seed,
    scale,
    total: checker.count,
    passed: checker.count - checker.failures.length,
    failures: checker.failures,
    perSection,
  };
}
