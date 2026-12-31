// Port of internal/bucket/keys_test.go, plus validateUpdateUUID and
// resolveKeyPrefix warning-once cases.

import assert from "node:assert/strict";
import test from "node:test";

import {
  initConfigDefaults,
  resetConfigForTest,
} from "../../config/config.ts";
import {
  blobObjectKey,
  bsDiffBranchPrefix,
  bsDiffObjectKey,
  maxSegmentLen,
  reservedBranchName,
  resolveKeyPrefix,
  sourcemapObjectKey,
  validateBlobHash,
  validateRelativePath,
  validateSegment,
  validateUpdateUUID,
  validateUploadFile,
} from "./keys.ts";

const testBlobHash = "LPJNul-wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ";

test("validateSegment", () => {
  for (const value of ["main", "release-1.0", "17", "a".repeat(maxSegmentLen)]) {
    assert.doesNotThrow(() => validateSegment("branch", value), value);
  }
  const invalid: Record<string, string> = {
    empty: "",
    dot: ".",
    dotdot: "..",
    "nested traversal": "../etc",
    slash: "a/b",
    backslash: "a\\b",
    "null byte": "a\0b",
    "control char": "a\nb",
    oversized: "a".repeat(maxSegmentLen + 1),
  };
  for (const [name, value] of Object.entries(invalid)) {
    assert.throws(
      () => validateSegment("branch", value),
      /invalid branch/,
      name,
    );
  }
  // Go measures bytes: 65 two-byte runes exceed the 128-byte cap.
  assert.throws(() => validateSegment("branch", "é".repeat(65)), /exceeds max length/);
  assert.doesNotThrow(() => validateSegment("branch", "é".repeat(64)));
  assert.throws(
    () => validateSegment("branch", ""),
    /invalid branch: must not be empty/,
  );
  // "cas" is a reserved branch name, not an invalid segment.
  assert.doesNotThrow(() => validateSegment("branch", "cas"));
});

test("validateRelativePath", () => {
  assert.doesNotThrow(() => validateRelativePath("assetPath", "assets/image.png"));
  for (const value of [
    "",
    "/etc/passwd",
    "../../../etc/passwd",
    "assets/../../etc",
    "assets\\..\\..\\etc",
  ]) {
    assert.throws(
      () => validateRelativePath("assetPath", value),
      /invalid assetPath/,
      value,
    );
  }
  assert.throws(
    () => validateRelativePath("assetPath", ""),
    /invalid assetPath: must not be empty/,
  );
});

test("validateBlobHash", () => {
  assert.doesNotThrow(() => validateBlobHash(testBlobHash));
  assert.throws(() => validateBlobHash(""));
  assert.throws(() => validateBlobHash("short"));
  assert.throws(() => validateBlobHash(testBlobHash + "x"));
  assert.throws(() =>
    validateBlobHash("LPJNul+wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ"),
  );
  assert.throws(() =>
    validateBlobHash("LPJNul/wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ"),
  );
  // Same digest as testBlobHash, non-canonical spelling (trailing bits set).
  assert.throws(() =>
    validateBlobHash("LPJNul-wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCR"),
  );
});

test("validateUploadFile", () => {
  assert.doesNotThrow(() => validateUploadFile("assets/icon.png", testBlobHash));
  assert.throws(() => validateUploadFile("", testBlobHash));
  assert.throws(() => validateUploadFile("../etc/passwd", testBlobHash));
  assert.throws(() => validateUploadFile("metadata.json", "short"));
});

test("object keys", () => {
  assert.equal(blobObjectKey("app-1", testBlobHash), "app-1/cas/" + testBlobHash);
  assert.equal(bsDiffBranchPrefix("app-1", "main"), "app-1/bsdiff/main/");
  assert.equal(
    bsDiffObjectKey(
      "app-1",
      "main",
      "6f2b1c4e-1b3a-4b4e-9c1d-0a1b2c3d4e5f",
      "0b9a8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d",
    ),
    "app-1/bsdiff/main/6f2b1c4e-1b3a-4b4e-9c1d-0a1b2c3d4e5f/0b9a8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d",
  );
  assert.equal(reservedBranchName("cas"), true);
  assert.equal(reservedBranchName("bsdiff"), true);
  assert.equal(reservedBranchName("sourcemaps"), false);
  assert.equal(
    sourcemapObjectKey("app-1", testBlobHash),
    "sourcemaps/app-1/" + testBlobHash + ".map",
  );
});

test("validateUpdateUUID accepts only the canonical lowercase spelling", () => {
  assert.doesNotThrow(() =>
    validateUpdateUUID("targetUpdateUUID", "6f2b1c4e-1b3a-4b4e-9c1d-0a1b2c3d4e5f"),
  );
  for (const value of [
    "6F2B1C4E-1B3A-4B4E-9C1D-0A1B2C3D4E5F",
    "{6f2b1c4e-1b3a-4b4e-9c1d-0a1b2c3d4e5f}",
    "urn:uuid:6f2b1c4e-1b3a-4b4e-9c1d-0a1b2c3d4e5f",
    "6f2b1c4e1b3a4b4e9c1d0a1b2c3d4e5f",
    "../etc",
    "",
  ]) {
    assert.throws(
      () => validateUpdateUUID("targetUpdateUUID", value),
      /must be a canonical lowercase UUID/,
      value,
    );
  }
});

test("resolveKeyPrefix", () => {
  const env = new Map<string, string>();
  const logs: string[] = [];
  resetConfigForTest();
  initConfigDefaults((key) => env.get(key) ?? "", {
    logger: {
      printf: (format, ...args) => {
        logs.push(format + " " + args.join(" "));
      },
      fatalf: (format) => {
        throw new Error(format);
      },
    },
  });
  try {
    env.set("S3_KEY_PREFIX", "");
    for (const [value, want] of [
      ["", ""],
      ["myapp", "myapp/"],
      ["myapp/", "myapp/"],
      ["a/b", "a/b/"],
    ] as const) {
      env.set("BUCKET_KEY_PREFIX", value);
      assert.equal(resolveKeyPrefix(), want, value);
    }

    env.set("BUCKET_KEY_PREFIX", "");
    env.set("S3_KEY_PREFIX", "legacy");
    assert.equal(resolveKeyPrefix(), "legacy/");
    assert.equal(resolveKeyPrefix(), "legacy/");
    assert.equal(
      logs.filter((line) => line.includes("S3_KEY_PREFIX is deprecated")).length,
      1,
      "the deprecation warning logs once",
    );
    env.set("BUCKET_KEY_PREFIX", "new");
    assert.equal(resolveKeyPrefix(), "new/");

    for (const unsafe of ["../etc", "/etc", "myapp/../other", "a\\b"]) {
      env.set("BUCKET_KEY_PREFIX", unsafe);
      assert.throws(() => resolveKeyPrefix(), /bucket key prefix/, unsafe);
    }
  } finally {
    resetConfigForTest();
  }
});
