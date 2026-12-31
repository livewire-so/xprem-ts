// Regenerates the frozen golden fixtures from the reference implementation.
//
//   node scripts/judge/generate-fixtures.mjs              deterministic regen
//   node scripts/judge/generate-fixtures.mjs --check      verify, write nothing
//   node scripts/judge/generate-fixtures.mjs --rotate-keys
//                                                         mint NEW signing keys
//
// Deterministic regeneration and key rotation are separate operations:
// the default run recomputes rollout values and re-signs the signing bodies
// with the EXISTING fixture keys, so its output is byte-identical unless a
// case definition changed. Only --rotate-keys (alias --signing, kept for
// compatibility) replaces the key material, which changes every golden
// signature and must be reviewed as such.
//
// Circularity warning: values computed here come from lib/reference.mjs, so
// regenerating after changing the reference would silently move the goal
// posts. The fixtures are only an oracle once CI has confirmed them against
// the Go original (see README, "CI cross-checks"). Regenerate only when
// adding cases, and review the fixture diff like a spec change.
// go-json.json and blackbox-cases.json are hand-authored and never touched.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import * as reference from "./lib/reference.mjs";
import { validateGoldenFixtures } from "./lib/fixture-integrity.mjs";

const fixtureUrl = (name) => new URL("./fixtures/" + name, import.meta.url);

function assertEqual(actual, expected, label) {
  if (!Object.is(actual, expected)) {
    throw new Error("hand-derived expectation failed for " + label + ": " + actual + " !== " + expected);
  }
}

// Hand-derived boundary facts (independent of the reference implementation):
// float64(2^63)/2^64 = 0.5 exactly; float64(MaxUint64) rounds up to 2^64, so
// the maximum bucket is exactly 1.0; the comparison is strict.
assertEqual(String(reference.bucketFromUint64(0n)), "0", "uint64 0");
assertEqual(String(reference.bucketFromUint64(1n << 63n)), "0.5", "uint64 2^63");
assertEqual(String(reference.bucketFromUint64(reference.MAX_UINT64)), "1", "uint64 max");
assertEqual(reference.inBucketValue(0.5, 50), false, "threshold equality is out");
assertEqual(reference.inBucketValue(1.0, 100), false, "bucket 1.0 out at 100");
assertEqual(reference.inBucketValue(1.0, 101), true, "no clamping above 100");
assertEqual(reference.inBucketValue(0, 0), false, "0 percent admits nobody");
assertEqual(reference.bucket("", "any-salt"), 1.0, "empty clientID");

// The update component of an update salt is the decimal int64 row id
// (strconv.FormatInt(row.ID, 10) in the repositories), e.g. a
// UnixMilli-derived id like 17672256000001 -- not the update UUID, which
// only appears in the manifest body. IDs above 2^53 must survive verbatim:
// routing one through a JS Number would round it and change the salt.
const DECIMAL_UPDATE_ID = "17672256000001";
assertEqual(
  reference.updateSalt("app", "main", "1.0.0", "9007199254740993"),
  "update:app:main:1.0.0:9007199254740993",
  "update id above 2^53 stays exact",
);

const NAMED_PERCENTAGES = [-5, 0, 1, 10, 30, 50, 90, 99, 100, 101];
const CHANNEL_SALT = "3f6b2a90-7c1d-4e2a-9b0f-1a2b3c4d5e6f";
const UPDATE_SALT = reference.updateSalt(
  "00000000-0000-4000-8000-000000000001",
  "main",
  "1.0.0",
  DECIMAL_UPDATE_ID,
);

function namedCase(id, clientID, salt) {
  const inBucket = {};
  for (const percentage of NAMED_PERCENTAGES) {
    inBucket[String(percentage)] = reference.inBucket(clientID, salt, percentage);
  }
  return { id, clientID, salt, bucket: String(reference.bucket(clientID, salt)), inBucket };
}

function computeRollout() {
  const named = [
    namedCase("empty-client-channel-salt", "", CHANNEL_SALT),
    namedCase("empty-client-empty-salt", "", ""),
    namedCase("uuid-client-channel-salt", "9d2f0c4a-5b6e-47a1-8c3d-2e4f6a8b0c1d", CHANNEL_SALT),
    namedCase("uuid-client-update-salt", "9d2f0c4a-5b6e-47a1-8c3d-2e4f6a8b0c1d", UPDATE_SALT),
    namedCase("unicode-client", "기기-🚀-é", CHANNEL_SALT),
    namedCase("unicode-salt", "device-1", "솔트-🧂"),
    namedCase("whitespace-client-not-empty", " ", CHANNEL_SALT),
    namedCase("colon-in-client", "a:b", "c"),
    // Same hash input "a:b:c" as the previous case: the separator does not
    // make (clientID, salt) pairs unambiguous. Pinned, not endorsed.
    namedCase("colon-in-salt-same-input", "a", "b:c"),
    namedCase("empty-salt", "device-1", ""),
    namedCase("long-client", "x".repeat(1000), CHANNEL_SALT),
    namedCase("long-salt", "device-1", "s".repeat(1000)),
    namedCase("client-equals-salt", CHANNEL_SALT, CHANNEL_SALT),
    namedCase("uppercase-client", "DEVICE-ABC", CHANNEL_SALT),
    namedCase("lowercase-client", "device-abc", CHANNEL_SALT),
  ];

  const BOUNDARY_PERCENTAGES = [0, 1, 10, 50, 99, 100, 101];
  const boundaryValues = [
    ["uint64-zero", 0n],
    ["uint64-one", 1n],
    ["uint64-2pow53", 1n << 53n],
    ["uint64-2pow53-plus-1-rounds-down", (1n << 53n) + 1n],
    ["just-below-half", (1n << 63n) - 1024n],
    ["exactly-half", 1n << 63n],
    ["above-half-rounds-to-half", (1n << 63n) + 1024n],
    ["just-above-half", (1n << 63n) + 2048n],
    ["near-max-representable", reference.MAX_UINT64 - 2047n],
    ["near-max-rounds-to-one", reference.MAX_UINT64 - 1023n],
    ["uint64-max", reference.MAX_UINT64],
  ];
  const uint64Boundaries = boundaryValues.map(([id, value]) => {
    const bucketValue = reference.bucketFromUint64(value);
    const inBucket = {};
    for (const percentage of BOUNDARY_PERCENTAGES) {
      inBucket[String(percentage)] = reference.inBucketValue(bucketValue, percentage);
    }
    return { id, uint64: value.toString(10), bucket: String(bucketValue), inBucket };
  });

  const updateSalts = [
    {
      id: "update-salt-basic",
      appId: "00000000-0000-4000-8000-000000000001",
      branchName: "main",
      runtimeVersion: "1.0.0",
      updateId: DECIMAL_UPDATE_ID,
      clientID: "9d2f0c4a-5b6e-47a1-8c3d-2e4f6a8b0c1d",
    },
    {
      id: "update-salt-colons-in-branch",
      appId: "app",
      branchName: "feature:x",
      runtimeVersion: "2.0.0",
      updateId: "17672256000002",
      clientID: "device-1",
    },
    {
      // 2^53 + 1: the smallest positive integer a JS Number cannot hold.
      // String(Number("9007199254740993")) is "9007199254740992", so any
      // implementation that routes the row id through Number salts a
      // different cohort and fails this case.
      id: "update-salt-id-above-2pow53",
      appId: "00000000-0000-4000-8000-000000000001",
      branchName: "main",
      runtimeVersion: "1.0.0",
      updateId: "9007199254740993",
      clientID: "9d2f0c4a-5b6e-47a1-8c3d-2e4f6a8b0c1d",
    },
    {
      id: "update-salt-int64-max",
      appId: "00000000-0000-4000-8000-000000000001",
      branchName: "main",
      runtimeVersion: "1.0.0",
      updateId: "9223372036854775807",
      clientID: "device-1",
    },
  ].map((testCase) => {
    const salt = reference.updateSalt(
      testCase.appId,
      testCase.branchName,
      testCase.runtimeVersion,
      testCase.updateId,
    );
    return { ...testCase, salt, bucket: String(reference.bucket(testCase.clientID, salt)) };
  });

  const BULK_PERCENTAGES = [1, 10, 30, 50, 90, 99];
  const BULK_SALTS = [CHANNEL_SALT, UPDATE_SALT];
  const BULK_COUNT = 2000;
  const devices = [];
  for (let i = 0; i < BULK_COUNT; i++) {
    const clientID = "device-" + String(i).padStart(6, "0");
    const results = BULK_SALTS.map((salt) => {
      let mask = 0;
      BULK_PERCENTAGES.forEach((percentage, bit) => {
        if (reference.inBucket(clientID, salt, percentage)) mask |= 1 << bit;
      });
      return { bucket: String(reference.bucket(clientID, salt)), mask };
    });
    devices.push({ clientID, results });
  }

  return {
    version: 2,
    note:
      "Bucket values are exact double round-trip strings. Bulk mask bit i is " +
      "inBucket at percentages[i]; assignment must match device-for-device, " +
      "not just in distribution. Update salts end with the decimal int64 " +
      "row id, as in the Go repositories.",
    named,
    uint64Boundaries,
    updateSalts,
    bulk: { percentages: BULK_PERCENTAGES, salts: BULK_SALTS, devices },
  };
}

const SIGNING_BODY_DEFS = [
  {
    id: "manifest-body",
    dataUtf8:
      '{"id":"11111111-2222-4333-8444-555555555555","createdAt":"2026-01-01T00:00:00.000Z",' +
      '"runtimeVersion":"1.0.0","metadata":{},"assets":[],' +
      '"launchAsset":{"hash":"abc","key":"bundle","contentType":"application/javascript",' +
      '"url":"https://example.com/assets?x=1\\u0026y=2"},' +
      '"extra":{"expoClient":{"name":"app"},"branch":"main"}}',
  },
  { id: "directive-body", dataUtf8: '{"type":"noUpdateAvailable"}' },
  {
    id: "rollback-body",
    dataUtf8: '{"type":"rollBackToEmbedded","parameters":{"commitTime":"2026-01-01T00:00:00.000Z"}}',
  },
  { id: "empty-body", dataUtf8: "" },
  { id: "unicode-body", dataUtf8: "서명 대상 본문 🚀 é" },
  { id: "binary-body", dataBase64: Buffer.from([0, 1, 2, 3, 250, 251, 252, 253, 254, 255]).toString("base64") },
  { id: "long-body", dataUtf8: "x".repeat(100000) },
];

function mintKey(keyId) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    keyId,
    bits: 2048,
    privatePkcs1Pem: privateKey.export({ type: "pkcs1", format: "pem" }),
    privatePkcs8Pem: privateKey.export({ type: "pkcs8", format: "pem" }),
    publicSpkiPem: publicKey.export({ type: "spki", format: "pem" }),
  };
}

// Two keys, always: with a single key, an implementation that ignores the
// key argument (or the requested keyid) and always signs/verifies with the
// one key it has is indistinguishable from a correct one. The secondary key
// exists to make key selection observable (cross-key verification must fail).
function computeSigning(existing, rotateKeys) {
  let keys;
  if (rotateKeys || !existing) {
    keys = [mintKey("main"), mintKey("secondary")];
  } else if (Array.isArray(existing.keys) && existing.keys.length >= 2) {
    keys = existing.keys;
  } else if (existing.key) {
    // Migration from the single-key v1 fixture: keep the existing main key
    // (its golden signatures stay valid), mint only the secondary.
    keys = [{ keyId: "main", ...existing.key }, mintKey("secondary")];
  } else {
    keys = [mintKey("main"), mintKey("secondary")];
  }
  const bodies = SIGNING_BODY_DEFS.map((body) => {
    const data =
      body.dataBase64 !== undefined
        ? Buffer.from(body.dataBase64, "base64")
        : Buffer.from(body.dataUtf8, "utf8");
    const signaturesByKeyId = {};
    for (const key of keys) {
      signaturesByKeyId[key.keyId] = reference.signRSASHA256Node(data, key.privatePkcs1Pem);
    }
    return { ...body, signaturesByKeyId };
  });
  return {
    version: 2,
    warning:
      "TEST-ONLY key pairs generated for golden vectors. Never use them to " +
      "sign real updates; they are committed on purpose and must be treated " +
      "as public. Two keys exist so key selection is observable: a signature " +
      "made with one must never verify under the other.",
    keys,
    bodies,
  };
}

const checkOnly = process.argv.includes("--check");
const rotateKeys =
  process.argv.includes("--rotate-keys") || process.argv.includes("--signing");

const rollout = computeRollout();
const signingPath = fixtureUrl("signing.json");
const existingSigning = existsSync(signingPath)
  ? JSON.parse(readFileSync(signingPath, "utf8"))
  : null;
const signing = computeSigning(existingSigning, rotateKeys);

const goJson = JSON.parse(readFileSync(fixtureUrl("go-json.json"), "utf8"));
const integrityErrors = validateGoldenFixtures({ rollout, signing, goJson });
if (integrityErrors.length) {
  console.error("generated fixtures fail integrity validation:");
  for (const error of integrityErrors) console.error("  " + error);
  process.exit(1);
}

const outputs = [
  ["rollout.json", rollout],
  ["signing.json", signing],
];
let drift = 0;
for (const [name, value] of outputs) {
  const text = JSON.stringify(value, null, 1) + "\n";
  const path = fixtureUrl(name);
  const current = existsSync(path) ? readFileSync(path, "utf8") : null;
  if (checkOnly) {
    if (current !== text) {
      drift++;
      console.log(name + ": DRIFT (regeneration would change it)");
    } else {
      console.log(name + ": up to date");
    }
  } else {
    writeFileSync(path, text);
    console.log(name + ": " + (current === text ? "unchanged" : "rewritten"));
  }
}
console.log(
  "rollout: " + rollout.named.length + " named, " + rollout.uint64Boundaries.length +
    " uint64 boundaries, " + rollout.updateSalts.length + " update salts, " +
    rollout.bulk.devices.length + " bulk devices x " + rollout.bulk.salts.length + " salts",
);
console.log(
  "signing: " + signing.keys.length + " keys (" +
    signing.keys.map((key) => key.keyId).join(", ") + "), " + signing.bodies.length +
    " bodies" + (rotateKeys ? " (keys ROTATED)" : " (existing keys kept)"),
);
if (checkOnly && drift) process.exit(1);
