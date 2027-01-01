// Mutation self-verification: each entry breaks exactly one semantic
// rule in the ported subject (lib/ported.mjs) and must turn the golden
// judge red. A mutation that stays green means the fixtures do not
// actually pin that rule, so the harness fails itself in that case.
//
// Mutations are wrappers around the ported implementation: the
// mutated function replaces one port behaviour while every other
// check still runs port code. Source-level mutations of the port
// files themselves are the separate harness in
// lib/source-mutations.mjs; this layer proves the fixtures pin each
// rule, that layer proves a real source edit is caught.
//
// Each mutation names the suite that pins its rule and detection
// stops at the first red check: re-running the full census (bulk
// devices, RSA signing) per mutation proved nothing extra.

import { constants, createHash, createSign } from "node:crypto";
import * as reference from "./reference.mjs";
import { fixtures, runGolden } from "./golden.mjs";
import { portedImpl } from "./ported.mjs";

export const mutations = [
  {
    id: "salt-separator",
    description: 'bucket hash input uses "|" instead of ":" between clientID and salt',
    suites: ["rollout-named"],
    overrides: (base) => ({
      bucket(clientID, salt) {
        if (clientID === "") return 1.0;
        const sum = createHash("sha256").update(clientID + "|" + salt, "utf8").digest();
        return reference.bucketFromUint64(sum.readBigUInt64BE(0));
      },
      inBucket(clientID, salt, percentage) {
        return this.bucket(clientID, salt) < percentage / 100;
      },
    }),
  },
  {
    id: "comparator-less-equal",
    description: "inBucket uses <= instead of < (threshold equality admitted)",
    suites: ["rollout-named"],
    overrides: (base) => ({
      inBucket(clientID, salt, percentage) {
        return base.bucket(clientID, salt) <= percentage / 100;
      },
    }),
  },
  {
    id: "empty-client-admitted",
    description: "empty clientID buckets to 0.0 instead of 1.0",
    suites: ["rollout-named"],
    overrides: (base) => ({
      bucket(clientID, salt) {
        if (clientID === "") return 0.0;
        return base.bucket(clientID, salt);
      },
      inBucket(clientID, salt, percentage) {
        return this.bucket(clientID, salt) < percentage / 100;
      },
    }),
  },
  {
    id: "uint64-float-conversion-order",
    description:
      "bucket computed from the top 53 hash bits (u >> 11) / 2^53 instead of " +
      "float64(uint64) / float64(MaxUint64)",
    suites: ["rollout-named"],
    overrides: (base) => ({
      bucket(clientID, salt) {
        if (clientID === "") return 1.0;
        const sum = createHash("sha256").update(clientID + ":" + salt, "utf8").digest();
        return Number(sum.readBigUInt64BE(0) >> 11n) / 2 ** 53;
      },
      inBucket(clientID, salt, percentage) {
        return this.bucket(clientID, salt) < percentage / 100;
      },
    }),
  },
  {
    id: "little-endian-uint64",
    description: "first 8 hash bytes read little-endian instead of big-endian",
    suites: ["rollout-named"],
    overrides: (base) => ({
      bucket(clientID, salt) {
        if (clientID === "") return 1.0;
        const sum = createHash("sha256").update(clientID + ":" + salt, "utf8").digest();
        return reference.bucketFromUint64(sum.readBigUInt64LE(0));
      },
      inBucket(clientID, salt, percentage) {
        return this.bucket(clientID, salt) < percentage / 100;
      },
    }),
  },
  {
    id: "signed-byte-flipped",
    description: "one byte of the signed data is flipped before signing",
    suites: ["signing"],
    overrides: (base) => ({
      sign(data, privateKeyPem) {
        const mutated = data.length === 0 ? Buffer.from([0]) : Buffer.from(data);
        if (data.length > 0) mutated[0] ^= 0x01;
        return base.sign(mutated, privateKeyPem);
      },
    }),
  },
  {
    id: "rsa-pss-instead-of-pkcs1v15",
    description: "signing uses RSA-PSS padding instead of PKCS#1 v1.5",
    suites: ["signing"],
    overrides: (base) => ({
      sign(data, privateKeyPem) {
        const signer = createSign("RSA-SHA256");
        signer.update(data);
        signer.end();
        return signer
          .sign({ key: privateKeyPem, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 })
          .toString("base64");
      },
    }),
  },
  {
    id: "json-html-escape-omitted",
    description: "Go JSON encoder does not escape <, >, &",
    suites: ["go-json"],
    overrides: (base) => ({
      goJsonEncode(value, options = {}) {
        return base.goJsonEncode(value, options)
          .replaceAll("\\u003c", "<")
          .replaceAll("\\u003e", ">")
          .replaceAll("\\u0026", "&");
      },
    }),
  },
  {
    id: "json-nil-slice-as-empty",
    description: "nil slice/map encode as []/{} instead of null",
    suites: ["go-json"],
    overrides: (base) => ({
      goJsonEncode(value, options = {}) {
        const text = base.goJsonEncode(value, options);
        return text
          .replace('"nilSlice":null', '"nilSlice":[]')
          .replace('"nilMap":null', '"nilMap":{}')
          .replace('"nilBytes":null', '"nilBytes":""');
      },
    }),
  },
  {
    id: "json-map-keys-unsorted",
    description: "map entries encode in insertion order instead of Go key order",
    suites: ["go-json"],
    overrides: (base) => ({
      goJsonEncode(value, options = {}) {
        const reorder = (node) => {
          if (node === null || typeof node !== "object") return node;
          if (Array.isArray(node)) return node.map(reorder);
          if (node.$go === "map") {
            if (node.entries.length === 0) return node;
            // Reverse-sorted entries, then encode through a struct so
            // the encoder preserves this (wrong) order verbatim.
            const entries = [...node.entries].sort(([a], [b]) =>
              String(b).localeCompare(String(a)),
            );
            return reference.goStruct(
              entries.map(([key, entryValue]) => ({
                name: String(key),
                value: reorder(entryValue),
              })),
            );
          }
          if (node.$go === "struct") {
            return reference.goStruct(
              node.fields.map((field) => ({ ...field, value: reorder(field.value) })),
            );
          }
          if (node.$go === "ptr") return reference.goPtr(reorder(node.value));
          return node;
        };
        return base.goJsonEncode(reorder(value), options);
      },
    }),
  },
  {
    id: "update-salt-id-via-number",
    description:
      "update salt routes the decimal int64 row id through a JS Number, " +
      "rounding ids above 2^53 (9007199254740993 -> 9007199254740992)",
    suites: ["rollout-salt"],
    overrides: (base) => ({
      updateSalt(appId, branchName, runtimeVersion, updateId) {
        return base.updateSalt(
          appId, branchName, runtimeVersion, String(Number(updateId)),
        );
      },
    }),
  },
  {
    id: "signing-key-argument-ignored",
    description:
      "signing always uses the main fixture key, ignoring the key argument " +
      "(the requested keyid is not honoured)",
    suites: ["signing"],
    overrides: (base) => ({
      sign(data, _privateKeyPem) {
        return base.sign(data, fixtures.signing.keys[0].privatePkcs1Pem);
      },
    }),
  },
  {
    id: "verify-key-argument-ignored",
    description:
      "verification always uses the main fixture public key, ignoring the " +
      "key argument (cross-key signatures wrongly verify)",
    suites: ["signing"],
    overrides: (base) => ({
      verify(data, signatureBase64, _publicKeyPem) {
        return base.verify(
          data, signatureBase64, fixtures.signing.keys[0].publicSpkiPem,
        );
      },
    }),
  },
  {
    id: "json-map-int-keys-numeric-sort",
    description:
      "integer map keys sort numerically (-1, 2, 10) instead of as rendered " +
      "strings (-1, 10, 2)",
    suites: ["go-json"],
    overrides: (base) => ({
      goJsonEncode(value, options = {}) {
        const reorder = (node) => {
          if (node === null || typeof node !== "object") return node;
          if (Array.isArray(node)) return node.map(reorder);
          if (node.$go === "map") {
            const entries = [...node.entries];
            if (entries.length > 0 && entries.every(([key]) => typeof key === "number" || typeof key === "bigint")) {
              entries.sort(([a], [b]) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
              return reference.goStruct(
                entries.map(([key, entryValue]) => ({
                  name: String(key),
                  value: reorder(entryValue),
                })),
              );
            }
            return reference.goMap(entries.map(([key, v]) => [key, reorder(v)]));
          }
          if (node.$go === "struct") {
            return reference.goStruct(
              node.fields.map((field) => ({ ...field, value: reorder(field.value) })),
            );
          }
          if (node.$go === "ptr") return reference.goPtr(reorder(node.value));
          return node;
        };
        return base.goJsonEncode(reorder(value), options);
      },
    }),
  },
  {
    id: "json-astral-keys-utf16-sort",
    description:
      "map keys sort by JS UTF-16 code units instead of UTF-8 bytes " +
      "(astral keys jump before U+E000)",
    suites: ["go-json"],
    overrides: (base) => ({
      goJsonEncode(value, options = {}) {
        const reorder = (node) => {
          if (node === null || typeof node !== "object") return node;
          if (Array.isArray(node)) return node.map(reorder);
          if (node.$go === "map") {
            const entries = [...node.entries];
            const hasAstral = entries.some(
              ([key]) => typeof key === "string" && [...key].some((ch) => ch.codePointAt(0) > 0xffff),
            );
            if (!hasAstral) {
              return reference.goMap(entries.map(([key, v]) => [key, reorder(v)]));
            }
            entries.sort(([a], [b]) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
            return reference.goStruct(
              entries.map(([key, entryValue]) => ({
                name: String(key),
                value: reorder(entryValue),
              })),
            );
          }
          if (node.$go === "struct") {
            return reference.goStruct(
              node.fields.map((field) => ({ ...field, value: reorder(field.value) })),
            );
          }
          if (node.$go === "ptr") return reference.goPtr(reorder(node.value));
          return node;
        };
        return base.goJsonEncode(reorder(value), options);
      },
    }),
  },
  {
    id: "json-invalid-utf8-raw-replacement",
    description:
      "invalid UTF-8 bytes encode as a raw U+FFFD character instead of the " +
      "\\ufffd escape Go emits per byte",
    suites: ["go-json"],
    overrides: (base) => ({
      goJsonEncode(value, options = {}) {
        return base.goJsonEncode(value, options).replaceAll("\\ufffd", "�");
      },
    }),
  },
  {
    id: "json-backspace-formfeed-long-escapes",
    description:
      "backspace/form feed use \\u0008 / \\u000c long escapes instead of " +
      "the \\b / \\f short escapes Go emits",
    suites: ["go-json"],
    overrides: (base) => ({
      goJsonEncode(value, options = {}) {
        return base.goJsonEncode(value, options)
          .replaceAll("\\b", "\\u0008")
          .replaceAll("\\f", "\\u000c");
      },
    }),
  },
  {
    id: "json-raw-empty-as-null",
    description:
      "an empty non-nil RawMessage encodes as null instead of raising the " +
      "Marshal error Go raises",
    suites: ["go-json"],
    overrides: (base) => ({
      goJsonEncode(value, options = {}) {
        const rewrite = (node) => {
          if (node === null || typeof node !== "object") return node;
          if (Array.isArray(node)) return node.map(rewrite);
          if (node.$go === "raw" && node.json === "") return reference.goRaw(null);
          if (node.$go === "struct") {
            return reference.goStruct(
              node.fields.map((field) => ({ ...field, value: rewrite(field.value) })),
            );
          }
          if (node.$go === "map") {
            return reference.goMap(node.entries.map(([key, v]) => [key, rewrite(v)]));
          }
          if (node.$go === "ptr") return reference.goPtr(rewrite(node.value));
          return node;
        };
        return base.goJsonEncode(rewrite(value), options);
      },
    }),
  },
];

export async function runMutations() {
  const base = portedImpl();
  const results = [];
  for (const mutation of mutations) {
    const overrides = mutation.overrides(base);
    // Bind overrides so `this` inside a mutation sees its sibling overrides.
    for (const [name, fn] of Object.entries(overrides)) {
      overrides[name] = fn.bind(overrides);
    }
    const outcome = await runGolden(
      { ...base, ...overrides },
      { suites: mutation.suites, stopOnFirstFailure: true },
    );
    results.push({
      id: mutation.id,
      description: mutation.description,
      detected: outcome.failures.length > 0,
      failureCount: outcome.failures.length,
      firstFailure: outcome.failures[0] ?? null,
    });
  }
  return results;
}
