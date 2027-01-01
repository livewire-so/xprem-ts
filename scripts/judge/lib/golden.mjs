// Golden-vector checks. Every check compares an implementation under test
// against a frozen fixture value; nothing here derives its expectation from
// the implementation, which is what lets the mutation harness prove the
// judge can go red.
//
// Subjects: the ported TypeScript modules (lib/ported.mjs) are the
// primary subject. lib/reference.mjs runs as a cross-check oracle so a
// fixture/reference drift is distinguishable from a port defect, and
// so the shapes with no port counterpart (uint64 boundary conversion,
// escapeHTML=false, invalid-UTF-8 map keys) stay pinned somewhere.
// A subject declares those shapes in `exclusions`; excluded checks are
// counted and reported with their reason, never counted as passes.
//
// runGolden(impl, options):
//   impl     subject interface (see referenceImpl / portedImpl);
//            sign/verify may be async.
//   suites   optional subset of suite names to run (mutation harness
//            runs only the suite that pins the mutated rule).
//   stopOnFirstFailure  mutation detection needs one red check, not
//            a full census; signing checks are the expensive ones.

import { readFileSync } from "node:fs";
import * as reference from "./reference.mjs";
import { validateGoldenFixtures } from "./fixture-integrity.mjs";

function loadFixture(name) {
  return JSON.parse(readFileSync(new URL("../fixtures/" + name, import.meta.url), "utf8"));
}

export const fixtures = {
  rollout: loadFixture("rollout.json"),
  signing: loadFixture("signing.json"),
  goJson: loadFixture("go-json.json"),
};

export const goldenSuites = [
  "rollout-named",
  "rollout-boundary",
  "rollout-salt",
  "rollout-bulk",
  "signing",
  "go-json",
];

export function referenceImpl() {
  return {
    subject: "reference",
    bucket: reference.bucket,
    inBucket: reference.inBucket,
    bucketFromUint64: reference.bucketFromUint64,
    inBucketValue: reference.inBucketValue,
    updateSalt: reference.updateSalt,
    sign: reference.signRSASHA256Node,
    signAlt: reference.signRSASHA256WebCrypto,
    verify: reference.verifyRSASHA256Node,
    verifyAlt: reference.verifyRSASHA256WebCrypto,
    goJsonEncode: reference.goJsonEncode,
    exclusions: { bucketBoundary: null, goJsonCases: new Map() },
  };
}

// Decode the tagged fixture model for Go JSON values (see README).
export function decodeGoJsonValue(node) {
  if (node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(decodeGoJsonValue);
  switch (node.$type) {
    case "struct":
      return reference.goStruct(
        node.fields.map(([name, value, flag]) => ({
          name,
          value: decodeGoJsonValue(value),
          omitempty: flag === "omitempty",
        })),
      );
    case "nilSlice":
      return reference.NIL_SLICE;
    case "nilMap":
      return reference.NIL_MAP;
    case "nilBytes":
      return reference.NIL_BYTES;
    case "bytes":
      return reference.goBytes(node.bytes);
    case "map":
      return reference.goMap(
        node.entries.map(([key, value]) => [decodeGoJsonValue(key), decodeGoJsonValue(value)]),
      );
    case "int64Key":
    case "uint64Key":
      return BigInt(node.value);
    case "stringCodeUnits":
      return String.fromCharCode(...node.units);
    case "ptr":
      return reference.goPtr(decodeGoJsonValue(node.value));
    case "raw":
      return reference.goRaw(node.json);
    case "int64":
    case "uint64":
    case "durationNs":
      return BigInt(node.value);
    case "float":
      return Number(node.value);
    case "float32":
      return reference.goFloat32(Number(node.value));
    case "stringBytes":
      return reference.goStringFromBytes(node.bytes);
    default:
      throw new Error("unknown fixture $type: " + String(node.$type));
  }
}

class StopGolden extends Error {}

class Checker {
  constructor(stopOnFirstFailure) {
    this.total = 0;
    this.failures = [];
    this.excluded = [];
    this.stopOnFirstFailure = stopOnFirstFailure;
  }
  check(suite, id, condition, detail) {
    this.total++;
    if (!condition) {
      this.failures.push({ suite, id, detail });
      if (this.stopOnFirstFailure) throw new StopGolden();
    }
  }
  equal(suite, id, actual, expected) {
    this.check(
      suite,
      id,
      Object.is(actual, expected),
      "expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual),
    );
  }
  exclude(suite, id, reason) {
    this.excluded.push({ suite, id, reason });
  }
}

function checkBucketCase(checker, impl, suite, testCase) {
  const actual = impl.bucket(testCase.clientID, testCase.salt);
  // String() round-trips a double exactly, so string equality is bit
  // equality for every value except -0 (buckets are never -0).
  checker.equal(suite, testCase.id + ":bucket", String(actual), testCase.bucket);
  for (const [percentage, expected] of Object.entries(testCase.inBucket ?? {})) {
    checker.equal(
      suite,
      testCase.id + ":inBucket@" + percentage,
      impl.inBucket(testCase.clientID, testCase.salt, Number(percentage)),
      expected,
    );
  }
}

async function checkSigning(checker, impl) {
  const { keys, bodies } = fixtures.signing;
  for (const body of bodies ?? []) {
    const data =
      body.dataBase64 !== undefined
        ? Buffer.from(body.dataBase64, "base64")
        : Buffer.from(body.dataUtf8, "utf8");
    for (const key of keys ?? []) {
      const golden = body.signaturesByKeyId?.[key.keyId];
      const label = body.id + "@" + key.keyId;
      // Deterministic PKCS#1 v1.5: the subject must reproduce the
      // frozen signature byte for byte, from both PEM encodings, for
      // EACH key -- an implementation that ignores the key argument
      // and always uses one key fails the other key's vectors. The
      // reference subject additionally runs its second stack
      // (signAlt/verifyAlt); the port has one stack, so those checks
      // exist only where the subject declares them.
      checker.equal("signing", label + ":sign-pkcs1", await impl.sign(data, key.privatePkcs1Pem), golden);
      checker.equal("signing", label + ":sign-pkcs8", await impl.sign(data, key.privatePkcs8Pem), golden);
      if (impl.signAlt) {
        checker.equal(
          "signing", label + ":sign-alt",
          await impl.signAlt(data, key.privatePkcs8Pem), golden,
        );
      }
      checker.equal("signing", label + ":verify", await impl.verify(data, golden, key.publicSpkiPem), true);
      if (impl.verifyAlt) {
        checker.equal(
          "signing", label + ":verify-alt",
          await impl.verifyAlt(data, golden, key.publicSpkiPem), true,
        );
      }
      // One flipped byte must fail verification.
      const tampered = data.length === 0 ? Buffer.from([0]) : Buffer.from(data);
      if (data.length > 0) tampered[0] ^= 0x01;
      checker.equal("signing", label + ":tamper", await impl.verify(tampered, golden, key.publicSpkiPem), false);
      if (impl.verifyAlt) {
        checker.equal(
          "signing", label + ":tamper-alt",
          await impl.verifyAlt(tampered, golden, key.publicSpkiPem), false,
        );
      }
      // Cross-key negative: this key's signature must NOT verify under any
      // other key. This is what makes key selection (and the keyid label)
      // observable; a verify that ignores its key argument fails here.
      for (const other of keys ?? []) {
        if (other.keyId === key.keyId) continue;
        checker.equal(
          "signing", label + ":cross-key-" + other.keyId,
          await impl.verify(data, golden, other.publicSpkiPem), false,
        );
        if (impl.verifyAlt) {
          checker.equal(
            "signing", label + ":cross-key-" + other.keyId + "-alt",
            await impl.verifyAlt(data, golden, other.publicSpkiPem), false,
          );
        }
      }
    }
  }
}

export async function runGolden(impl, options = {}) {
  const suites = options.suites ? new Set(options.suites) : null;
  const wanted = (suite) => suites === null || suites.has(suite);
  const checker = new Checker(options.stopOnFirstFailure ?? false);
  const rollout = fixtures.rollout;
  try {
    // Fixture integrity first: a shrunk fixture (bulk/boundary/key/case
    // removed) is a red judge, not a smaller green one. The checks below use
    // ?? [] guards so a missing section reports integrity failures instead of
    // crashing before it can name what is gone.
    for (const error of validateGoldenFixtures(fixtures)) {
      checker.check("fixture-integrity", error, false, error);
    }

    if (wanted("rollout-named")) {
      for (const testCase of rollout.named ?? []) {
        checkBucketCase(checker, impl, "rollout-named", testCase);
      }
    }
    if (wanted("rollout-boundary")) {
      if (impl.bucketFromUint64 === null || impl.inBucketValue === null) {
        for (const testCase of rollout.uint64Boundaries ?? []) {
          checker.exclude(
            "rollout-boundary", testCase.id,
            impl.exclusions?.bucketBoundary ?? "subject has no bucketFromUint64",
          );
        }
      } else {
        for (const testCase of rollout.uint64Boundaries ?? []) {
          const value = impl.bucketFromUint64(BigInt(testCase.uint64));
          checker.equal("rollout-boundary", testCase.id + ":bucket", String(value), testCase.bucket);
          for (const [percentage, expected] of Object.entries(testCase.inBucket ?? {})) {
            checker.equal(
              "rollout-boundary",
              testCase.id + ":inBucket@" + percentage,
              impl.inBucketValue(value, Number(percentage)),
              expected,
            );
          }
        }
      }
    }
    if (wanted("rollout-salt")) {
      for (const testCase of rollout.updateSalts ?? []) {
        const salt = impl.updateSalt(
          testCase.appId,
          testCase.branchName,
          testCase.runtimeVersion,
          testCase.updateId,
        );
        checker.equal("rollout-salt", testCase.id + ":salt", salt, testCase.salt);
        checker.equal(
          "rollout-salt",
          testCase.id + ":bucket",
          String(impl.bucket(testCase.clientID, salt)),
          testCase.bucket,
        );
      }
    }
    if (wanted("rollout-bulk")) {
      const { percentages = [], salts = [], devices = [] } = rollout.bulk ?? {};
      for (const device of devices) {
        device.results.forEach((result, saltIndex) => {
          const salt = salts[saltIndex];
          const id = device.clientID + "@salt" + saltIndex;
          checker.equal(
            "rollout-bulk",
            id + ":bucket",
            String(impl.bucket(device.clientID, salt)),
            result.bucket,
          );
          let mask = 0;
          percentages.forEach((percentage, bit) => {
            if (impl.inBucket(device.clientID, salt, percentage)) mask |= 1 << bit;
          });
          checker.equal("rollout-bulk", id + ":mask", mask, result.mask);
        });
      }
    }

    if (wanted("signing")) {
      await checkSigning(checker, impl);
    }

    if (wanted("go-json")) {
      for (const testCase of fixtures.goJson.cases ?? []) {
        const exclusion = impl.exclusions?.goJsonCases?.get(testCase.id);
        if (exclusion) {
          checker.exclude("go-json", testCase.id, exclusion);
          continue;
        }
        const value = decodeGoJsonValue(testCase.value);
        if (testCase.expectedError) {
          let threw = false;
          try {
            impl.goJsonEncode(value, testCase.options ?? {});
          } catch {
            threw = true;
          }
          checker.check("go-json", testCase.id, threw, "expected an error, encoding succeeded");
        } else {
          let actual;
          try {
            actual = impl.goJsonEncode(value, testCase.options ?? {});
          } catch (error) {
            actual = "<threw: " + error.message + ">";
          }
          checker.equal("go-json", testCase.id, actual, testCase.expected);
        }
      }
    }
  } catch (error) {
    if (!(error instanceof StopGolden)) throw error;
  }

  return {
    subject: impl.subject ?? "unknown",
    total: checker.total,
    passed: checker.total - checker.failures.length,
    failures: checker.failures,
    excluded: checker.excluded,
  };
}
