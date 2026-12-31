// Port of internal/update/failed_ids_test.go, plus the google/uuid
// Parse form table.

import assert from "node:assert/strict";
import test from "node:test";

import {
  maxFailedUpdateIdsRaw,
  parseFailedUpdateIds,
  parseUuid,
} from "./failed_ids.ts";

const validUuid = "9f1c1d2e-0000-4000-8000-000000000001";

// The count cap stops at five VALID entries, so filler never trips it: only the
// input cap keeps a header of nothing but invalid entries from being walked in
// full. A valid id placed past the boundary must not be reached.
test("parseFailedUpdateIds bounds the input", () => {
  const raw = "not-a-uuid,".repeat(maxFailedUpdateIdsRaw) + validUuid;
  assert.equal(parseFailedUpdateIds(raw), null);
  assert.deepEqual(parseFailedUpdateIds(`"${validUuid}"`), [validUuid]);
});

test("parseFailedUpdateIds deduplicates, drops invalid, and caps at five", () => {
  assert.equal(parseFailedUpdateIds(""), null);
  assert.equal(parseFailedUpdateIds("garbage, also-garbage"), null);
  assert.deepEqual(
    parseFailedUpdateIds(`"${validUuid}", "${validUuid}", garbage`),
    [validUuid],
  );
  const ids = [1, 2, 3, 4, 5, 6].map(
    (n) => `"9f1c1d2e-0000-4000-8000-00000000000${n}"`,
  );
  assert.equal(parseFailedUpdateIds(ids.join(", "))?.length, 5);
  // Uppercase and braced spellings canonicalize and dedupe together.
  assert.deepEqual(
    parseFailedUpdateIds(
      `"${validUuid.toUpperCase()}", "{${validUuid}}"`,
    ),
    [validUuid],
  );
});

test("parseUuid matches google/uuid.Parse forms", () => {
  const accepted: Array<[string, string]> = [
    [validUuid, validUuid],
    [validUuid.toUpperCase(), validUuid],
    [`{${validUuid}}`, validUuid],
    [`urn:uuid:${validUuid}`, validUuid],
    [`URN:UUID:${validUuid}`, validUuid],
    ["9f1c1d2e000040008000000000000001", validUuid],
    // The 38-char form strips the first character and ignores the
    // last, as Go implements the braced form.
    [` ${validUuid} `, validUuid],
    [`x${validUuid}y`, validUuid],
    [
      "00000000-0000-0000-0000-000000000000",
      "00000000-0000-0000-0000-000000000000",
    ],
  ];
  for (const [input, want] of accepted) {
    assert.equal(parseUuid(input), want, input);
  }
  for (const input of [
    "9f1c1d2e-0000-4000-8000-00000000001",
    "9f1c1d2e_0000_4000_8000_000000000001",
    "urn:uuidx9f1c1d2e-0000-4000-8000-000000000001",
    "9f1c1d2e-0000-4000-8000-00000000000g",
    "",
    // Byte-length forms with a multi-byte character: "é" + UUID is
    // 38 BYTES, satisfying the braced-form length in Go, where the
    // first byte strip leaves a broken sequence. Character slicing
    // would wrongly accept it as the canonical UUID.
    `é${validUuid}`,
    `${validUuid}é`,
    `urn:uuid:é${validUuid.slice(1)}`,
  ]) {
    assert.equal(parseUuid(input), null, input);
  }
});

test("parseFailedUpdateIds bounds by bytes, not characters", () => {
  // 170 three-byte runes (510 bytes) + "," puts the UUID past the
  // 512-byte bound even though the header is only ~207 characters.
  const filler = "가".repeat(170);
  assert.equal(parseFailedUpdateIds(`${filler},"${validUuid}"`), null);
  // A UUID fully inside the byte bound survives multi-byte filler
  // after it.
  assert.deepEqual(
    parseFailedUpdateIds(`"${validUuid}",${"가".repeat(200)}`),
    [validUuid],
  );
  // A lone surrogate drops the header instead of throwing.
  assert.equal(parseFailedUpdateIds(`"\ud800${validUuid}"`), null);
});
