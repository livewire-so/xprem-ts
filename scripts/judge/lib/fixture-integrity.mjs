// Fixture-integrity validation: a judge whose fixtures can silently shrink
// is a judge that can silently stop judging. Every fixture carries a version
// and a required set of case IDs with minimum cardinalities and dimensions;
// removing the bulk devices, a uint64 boundary, a signing key, a Go JSON
// case, or a black-box case must turn the harness red (or NOT RUN), never
// leave it green with less coverage.
//
// Adding coverage: add the case, then add its ID and fingerprint here in
// the same change.
// Removing coverage deliberately requires removing the ID here too, which is
// exactly the reviewable diff this module exists to force.

import { createHash } from "node:crypto";

export const FIXTURE_VERSIONS = {
  rollout: 2,
  signing: 2,
  goJson: 2,
  blackbox: 3,
};

export const REQUIRED_ROLLOUT_NAMED = [
  "empty-client-channel-salt",
  "empty-client-empty-salt",
  "uuid-client-channel-salt",
  "uuid-client-update-salt",
  "unicode-client",
  "unicode-salt",
  "whitespace-client-not-empty",
  "colon-in-client",
  "colon-in-salt-same-input",
  "empty-salt",
  "long-client",
  "long-salt",
  "client-equals-salt",
  "uppercase-client",
  "lowercase-client",
];

export const REQUIRED_UINT64_BOUNDARIES = [
  "uint64-zero",
  "uint64-one",
  "uint64-2pow53",
  "uint64-2pow53-plus-1-rounds-down",
  "just-below-half",
  "exactly-half",
  "above-half-rounds-to-half",
  "just-above-half",
  "near-max-representable",
  "near-max-rounds-to-one",
  "uint64-max",
];

export const REQUIRED_UPDATE_SALTS = [
  "update-salt-basic",
  "update-salt-colons-in-branch",
  "update-salt-id-above-2pow53",
  "update-salt-int64-max",
];

export const REQUIRED_SIGNING_KEYS = ["main", "secondary"];
export const REQUIRED_SIGNING_BODIES = [
  "manifest-body",
  "directive-body",
  "rollback-body",
  "empty-body",
  "unicode-body",
  "binary-body",
  "long-body",
];

export const REQUIRED_GO_JSON_CASES = [
  "struct-field-order",
  "omitempty-zero-values-dropped",
  "omitempty-nonempty-kept",
  "nil-vs-empty-collections",
  "bytes-base64",
  "html-escaping",
  "string-escapes",
  "string-backspace-formfeed",
  "line-separators-escaped",
  "unicode-raw",
  "string-lone-surrogates",
  "invalid-utf8-replaced",
  "invalid-utf8-truncated-multibyte",
  "invalid-utf8-overlong-and-surrogate",
  "string-bytes-bom-preserved",
  "string-bytes-genuine-replacement-raw",
  "map-string-keys-byte-order",
  "map-astral-keys-byte-order",
  "map-int-keys-string-order",
  "map-int64-keys-exact",
  "map-invalid-utf8-key",
  "integers-exact",
  "float64-format",
  "float32-format",
  "float-nan-error",
  "float-inf-error",
  "raw-message-compacted",
  "raw-message-nil",
  "raw-message-empty-error",
  "raw-message-invalid-error",
  "manifest-extra-omitempty",
  "directive-shapes",
  "encoder-newline",
  "escape-html-off",
  "nested-nulls-and-zeros",
  "empty-struct",
  "struct-vs-map-order-contrast",
];

export const REQUIRED_BLACKBOX_CASES = [
  "hc",
  "ready",
  "manifest-v1-ios",
  "manifest-v1-android",
  "manifest-v0-ios",
  "manifest-v1-no-client-id",
  "manifest-v1-expect-signature",
  "manifest-v1-expect-signature-secondary",
  "manifest-v1-unknown-signing-key",
  "manifest-runtime-mismatch",
  "manifest-runtime-mismatch-v0",
  "manifest-unknown-channel",
  "manifest-missing-channel",
  "manifest-missing-app-id",
  "manifest-invalid-protocol-version",
  "manifest-invalid-platform",
  "manifest-missing-runtime",
  "manifest-platform-runtime-query-fallback",
  "branch-lists",
  "branch-lists-all",
  "branch-lists-missing-channel",
  "branch-lists-invalid-platform",
  "unknown-route",
  "manifest-wrong-method",
  "manifest-channel-rollout-in-boundary",
  "manifest-channel-rollout-out-boundary",
  "manifest-channel-rollout-no-client-id",
  "manifest-surf-honoured",
  "manifest-surf-refused-token",
  "manifest-surf-refused-failed-update",
  "manifest-surf-blocked-channel",
  "branch-lists-surf-blocked-channel",
];

// Per-case request+assertion fingerprints (canonical-JSON SHA-256 of the
// raw, pre-substitution case). Replacing a case with a weaker one under
// the same ID -- e.g. manifest-v1-android swapped for the health check --
// changes its fingerprint and is rejected here, so coverage cannot be
// lost silently. Changing a case deliberately means updating its
// fingerprint in the same reviewed diff.
export const BLACKBOX_DEFAULTS_FINGERPRINT =
  "cfd839489255adea6769bb4bcd057517ce9132465ba6b222ab2607cf28fd73ba";
export const REQUIRED_BLACKBOX_CASE_FINGERPRINTS = {
  "hc": "4c1b2491e30062d408e97689da26c038e81bdbde4b01005d40f8241ed766ff14",
  "ready": "775536125943093b613faed2a088a1d500ec602a3103e7fdf7ebe7531e066290",
  "manifest-v1-ios": "387756f1f713bc01af185dfa03a88e99baf239d7e2533d58dab62d28cb602d78",
  "manifest-v1-android": "6effe7c9efef6bf4351e362993a6da01ffa6af9629c547fcb5bf9170a24ff9e9",
  "manifest-v0-ios": "3b3a30cc8941bb6bfa09a3c98577c0ebdbf342946b8f1ae6fbbb912dbcea38df",
  "manifest-v1-no-client-id": "e8fa513e1930e383aac48b3e7e21644ba4800e75facc8e190d76290d6f88922a",
  "manifest-v1-expect-signature": "07a3a38721da030bb175e92b046c69bef5c0d87b45687c9845d183bec53e7463",
  "manifest-v1-expect-signature-secondary": "4a57498388abced256bba7afd495a31adefb080ea2eb67f1c9e0c9279b4704b5",
  "manifest-v1-unknown-signing-key": "3f5aec627e292358528e2eaa49a4cc65bb2d82168812e2769254124168f1d762",
  "manifest-runtime-mismatch": "f18ca3368f695ca4351025335ba73766185f45b487613362fa91390861c01dd0",
  "manifest-runtime-mismatch-v0": "c29fcfdc56a421b39a38fdf61237603a52614cb636fe7df13e0184c50a29be76",
  "manifest-unknown-channel": "f812619e340d1e769ee911d8b706f007054273d11b64203ac4fa3075df9d0225",
  "manifest-missing-channel": "4e2640e64f4fc93a5929a0ce49ef37cf14dc943486e0333d8eaa6267449ab7b1",
  "manifest-missing-app-id": "f0345fbb74ca17bbc48e06597fa07066368ad2aa823ddd4b01e5eef9fcfdeb63",
  "manifest-invalid-protocol-version": "737d831c5281652dcbcf93cef0012649c1a81f8ef05d4fc064d4e0377e8a8923",
  "manifest-invalid-platform": "b1e3b19bd773c435c52fd6bd2a327293ebd746ae49b4ec47f1d7de6ce45e678a",
  "manifest-missing-runtime": "c327ae96158be6c5ee42f80f5ad0923ae675c10063b80c964289536cc52d45fa",
  "manifest-platform-runtime-query-fallback": "5ea9156b7413e8023cae9ec702bca0f07c00c5453344dbf4fb7194a426a2475b",
  "branch-lists": "da868a691cbe92abda2b47c0dd586cad48aef9eba2202e0d2aa105f243460a72",
  "branch-lists-all": "cd6c15f836cf1289412e606d072dff60162f5bc7525975394b3ca5cd62881f58",
  "branch-lists-missing-channel": "a874c849f09c6e7a9f67e03df51548b17120181baee62e410a4ca8d6995f1d7e",
  "branch-lists-invalid-platform": "7230fb9e99e9e7765deff398a6a012230f216fd2d665d146331735a857a4de6e",
  "unknown-route": "45a874a6bf3e60b71b49172cda8a3a4501dabcb8eb39a2be6554cd31fc67625b",
  "manifest-wrong-method": "06cdcf11207bcb4233713a35ca46a1d3552390622d53b0392a7068748696b07d",
  "manifest-channel-rollout-in-boundary": "ee328d31d9c185dad046871f50219e5919a273ef3baaaf83d17273dd1f1b03e0",
  "manifest-channel-rollout-out-boundary": "6ef67669607489486535bf8f2df437eac784aec00f08dd81d4bb05af7d6d0e47",
  "manifest-channel-rollout-no-client-id": "e059db9035692c3bd4a4f0aecb8b5e331af5ef242c5ca305f676c5bf0103a335",
  "manifest-surf-honoured": "4e5fbcb085b58b96ecb7bb0a40775b1ba2d6f2f0d22aa94f3ef867571d33cab5",
  "manifest-surf-refused-token": "865e7aeefca9a9030dc3818bc4717dbe6b2f818fa45a81ce01ab2733b1de02d5",
  "manifest-surf-refused-failed-update": "583e5ac84b01b9dacdc2ec2e1e6aee1dd6a6ecb6f41a0f67652fbad4c13ea75b",
  "manifest-surf-blocked-channel": "85a7a3817b961b027c45876db223078cb8b3274b32da37b0854b65ff21d58400",
  "branch-lists-surf-blocked-channel": "036e5c413e8991553ca0ac0e84c6e2b8b7047cab493b5304e38dfbf8c1071afa",
};

export const MIN_BULK_DEVICES = 2000;
export const BULK_PERCENTAGES = [1, 10, 30, 50, 90, 99];
export const MIN_BULK_SALTS = 2;

function checkIds(errors, label, items, requiredIds, minCount) {
  const list = Array.isArray(items) ? items : [];
  if (!Array.isArray(items)) errors.push(label + ": missing or not an array");
  if (list.length < minCount) {
    errors.push(label + ": cardinality " + list.length + " below minimum " + minCount);
  }
  const seen = new Set();
  for (const item of list) {
    const id = item?.id ?? item?.keyId ?? item?.clientID;
    if (typeof id !== "string" || id === "") {
      errors.push(label + ": entry without an id");
      continue;
    }
    if (seen.has(id)) errors.push(label + ": duplicate id " + JSON.stringify(id));
    seen.add(id);
  }
  for (const id of requiredIds) {
    if (!seen.has(id)) errors.push(label + ": required case " + JSON.stringify(id) + " is missing");
  }
  return seen;
}

function checkVersion(errors, label, fixture, expected) {
  if (!fixture || typeof fixture !== "object") {
    errors.push(label + ": fixture missing");
    return false;
  }
  if (fixture.version !== expected) {
    errors.push(
      label + ": version " + JSON.stringify(fixture.version) +
        " does not match required version " + expected,
    );
  }
  return true;
}

export function validateRolloutFixture(rollout) {
  const errors = [];
  if (!checkVersion(errors, "rollout", rollout, FIXTURE_VERSIONS.rollout)) return errors;
  checkIds(errors, "rollout.named", rollout.named, REQUIRED_ROLLOUT_NAMED, REQUIRED_ROLLOUT_NAMED.length);
  checkIds(
    errors, "rollout.uint64Boundaries", rollout.uint64Boundaries,
    REQUIRED_UINT64_BOUNDARIES, REQUIRED_UINT64_BOUNDARIES.length,
  );
  checkIds(
    errors, "rollout.updateSalts", rollout.updateSalts,
    REQUIRED_UPDATE_SALTS, REQUIRED_UPDATE_SALTS.length,
  );
  for (const testCase of rollout.updateSalts ?? []) {
    // The update component of the salt is a decimal int64 row id in the real
    // system (strconv.FormatInt(row.ID, 10)), never a UUID. Pin the shape so
    // the fixture cannot drift back to a UUID example.
    if (!/^\d+$/.test(String(testCase.updateId))) {
      errors.push(
        "rollout.updateSalts " + testCase.id + ": updateId " +
          JSON.stringify(testCase.updateId) + " is not a decimal int64 row id",
      );
    }
    if (typeof testCase.salt !== "string" || !testCase.salt.endsWith(":" + testCase.updateId)) {
      errors.push("rollout.updateSalts " + testCase.id + ": salt does not end with the decimal update id");
    }
  }
  const bulk = rollout.bulk ?? {};
  if (JSON.stringify(bulk.percentages) !== JSON.stringify(BULK_PERCENTAGES)) {
    errors.push(
      "rollout.bulk.percentages " + JSON.stringify(bulk.percentages) +
        " does not match required " + JSON.stringify(BULK_PERCENTAGES),
    );
  }
  const salts = Array.isArray(bulk.salts) ? bulk.salts : [];
  if (salts.length < MIN_BULK_SALTS) {
    errors.push("rollout.bulk.salts: cardinality " + salts.length + " below minimum " + MIN_BULK_SALTS);
  }
  if (new Set(salts).size !== salts.length) errors.push("rollout.bulk.salts: duplicate salt");
  for (const salt of salts) {
    if (salt.startsWith("update:") && !/:\d+$/.test(salt)) {
      errors.push("rollout.bulk.salts: update salt " + JSON.stringify(salt) + " does not end with a decimal row id");
    }
  }
  const devices = Array.isArray(bulk.devices) ? bulk.devices : [];
  if (devices.length < MIN_BULK_DEVICES) {
    errors.push(
      "rollout.bulk.devices: cardinality " + devices.length +
        " below minimum " + MIN_BULK_DEVICES,
    );
  }
  const clientIDs = new Set();
  for (const device of devices) {
    if (clientIDs.has(device.clientID)) {
      errors.push("rollout.bulk.devices: duplicate clientID " + JSON.stringify(device.clientID));
    }
    clientIDs.add(device.clientID);
    if (!Array.isArray(device.results) || device.results.length !== salts.length) {
      errors.push(
        "rollout.bulk.devices " + device.clientID + ": results dimension " +
          (device.results?.length ?? "missing") + " != salts " + salts.length,
      );
      continue;
    }
    for (const result of device.results) {
      if (!Number.isInteger(result.mask) || result.mask < 0 || result.mask >= 1 << BULK_PERCENTAGES.length) {
        errors.push("rollout.bulk.devices " + device.clientID + ": mask out of range " + result.mask);
      }
      if (!Number.isFinite(Number(result.bucket))) {
        errors.push("rollout.bulk.devices " + device.clientID + ": bucket does not parse");
      }
    }
  }
  return errors;
}

export function validateSigningFixture(signing) {
  const errors = [];
  if (!checkVersion(errors, "signing", signing, FIXTURE_VERSIONS.signing)) return errors;
  checkIds(errors, "signing.keys", signing.keys, REQUIRED_SIGNING_KEYS, REQUIRED_SIGNING_KEYS.length);
  checkIds(
    errors, "signing.bodies", signing.bodies,
    REQUIRED_SIGNING_BODIES, REQUIRED_SIGNING_BODIES.length,
  );
  const keyIds = (signing.keys ?? []).map((key) => key.keyId);
  const publicKeys = new Set();
  for (const key of signing.keys ?? []) {
    for (const field of ["privatePkcs1Pem", "privatePkcs8Pem", "publicSpkiPem"]) {
      if (typeof key[field] !== "string" || !key[field].includes("-----BEGIN ")) {
        errors.push("signing.keys " + key.keyId + ": " + field + " missing or not a PEM");
      }
    }
    if (publicKeys.has(key.publicSpkiPem)) {
      errors.push("signing.keys: key " + key.keyId + " duplicates another key's public key");
    }
    publicKeys.add(key.publicSpkiPem);
  }
  for (const body of signing.bodies ?? []) {
    for (const keyId of keyIds) {
      const signature = body.signaturesByKeyId?.[keyId];
      if (typeof signature !== "string" || signature.length < 100) {
        errors.push("signing.bodies " + body.id + ": no golden signature for key " + keyId);
      }
    }
    const signatures = keyIds.map((keyId) => body.signaturesByKeyId?.[keyId]);
    if (new Set(signatures).size !== signatures.length) {
      errors.push("signing.bodies " + body.id + ": golden signatures are not distinct per key");
    }
  }
  return errors;
}

export function validateGoJsonFixture(goJson) {
  const errors = [];
  if (!checkVersion(errors, "go-json", goJson, FIXTURE_VERSIONS.goJson)) return errors;
  checkIds(errors, "go-json.cases", goJson.cases, REQUIRED_GO_JSON_CASES, REQUIRED_GO_JSON_CASES.length);
  for (const testCase of goJson.cases ?? []) {
    const hasExpected = typeof testCase.expected === "string";
    const hasError = testCase.expectedError === true;
    if (hasExpected === hasError) {
      errors.push(
        "go-json.cases " + testCase.id + ": exactly one of expected / expectedError must be set",
      );
    }
  }
  return errors;
}

// Absolute-expectation shape for one black-box case (after substitution or
// before: the shape checks do not depend on substituted values).
export function validateBlackboxCase(testCase) {
  const errors = [];
  const label = "blackbox case " + JSON.stringify(testCase?.id ?? "<no id>");
  if (!testCase || typeof testCase !== "object") return [label + ": not an object"];
  if (!testCase.request?.path || !testCase.request?.method) {
    errors.push(label + ": request.method/path missing");
  }
  if (!Number.isInteger(testCase.expectStatus)) {
    errors.push(label + ": expectStatus missing (every case needs an absolute status)");
  }
  const expect = testCase.expect;
  if (!expect || typeof expect !== "object") {
    errors.push(label + ": expect block missing (absolute expectations are mandatory)");
    return errors;
  }
  if (expect.status !== testCase.expectStatus) {
    errors.push(label + ": expect.status disagrees with expectStatus");
  }
  const headers = expect.headers ?? {};
  if (Object.keys(headers).length === 0) {
    errors.push(label + ": expect.headers is empty (required headers must be asserted per side)");
  }
  for (const [name, assertion] of Object.entries(headers)) {
    const ok = typeof assertion === "string" ||
      (assertion && typeof assertion === "object" &&
        (typeof assertion.pattern === "string" || typeof assertion.exact === "string"));
    if (!ok) errors.push(label + ": header " + name + " assertion has no exact/pattern value");
    if (assertion?.pattern) {
      try {
        new RegExp(assertion.pattern);
      } catch {
        errors.push(label + ": header " + name + " pattern does not compile");
      }
    }
  }
  if (!Array.isArray(expect.forbiddenHeaders)) {
    errors.push(label + ": expect.forbiddenHeaders missing");
  }
  const body = expect.body;
  if (!body || typeof body !== "object" || typeof body.kind !== "string") {
    errors.push(label + ": expect.body.kind missing");
    return errors;
  }
  if (body.kind === "exact" && typeof body.text !== "string") {
    errors.push(label + ": exact body needs text");
  }
  if (body.kind === "multipart") {
    if (!Array.isArray(body.parts) || body.parts.length === 0) {
      errors.push(label + ": multipart body must require at least one named part");
    }
    for (const part of body.parts ?? []) {
      if (!part.name) errors.push(label + ": multipart part without a required name");
      if (!Array.isArray(part.headers) || part.headers.length === 0) {
        errors.push(label + ": part " + part.name + " has no required header list");
      }
      if (!part.signature || typeof part.signature.required !== "boolean") {
        errors.push(label + ": part " + part.name + " signature requirement missing");
      } else if (part.signature.required && !part.signature.keyid) {
        errors.push(label + ": part " + part.name + " requires a signature but names no keyid");
      }
      if (!part.json || typeof part.json !== "object") {
        errors.push(label + ": part " + part.name + " has no JSON shape expectation");
      }
    }
  }
  if (body.kind === "json" && (!body.json || typeof body.json !== "object")) {
    errors.push(label + ": json body has no shape expectation");
  }
  if (testCase.bodyNormalizations?.length) {
    errors.push(label + ": bodyNormalizations are not allowed in the frozen fixture");
  }
  return errors;
}


function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort()
      .map((key) => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

export function blackboxCaseFingerprint(testCase) {
  return createHash("sha256").update(canonicalJson(testCase)).digest("hex");
}

export function validateBlackboxFixture(raw) {
  const errors = [];
  if (!checkVersion(errors, "blackbox", raw, FIXTURE_VERSIONS.blackbox)) return errors;
  for (const name of ["APP_ID", "CHANNEL", "RUNTIME", "CLIENT_ID", "BRANCH", "MAIN_KEY_ID", "SECONDARY_KEY_ID"]) {
    if (typeof raw.defaults?.[name] !== "string" || raw.defaults[name] === "") {
      errors.push("blackbox.defaults." + name + " missing");
    }
  }
  if (blackboxCaseFingerprint(raw.defaults ?? null) !== BLACKBOX_DEFAULTS_FINGERPRINT) {
    errors.push("blackbox.defaults: fingerprint mismatch (seed identity changed)");
  }
  checkIds(errors, "blackbox.cases", raw.cases, REQUIRED_BLACKBOX_CASES, REQUIRED_BLACKBOX_CASES.length);
  // Order is part of the contract: the sequence runs in file order, and a
  // reordered fixture is a different sequence even with identical cases.
  const idsInOrder = (raw.cases ?? []).map((testCase) => testCase?.id);
  for (let i = 0; i < REQUIRED_BLACKBOX_CASES.length; i++) {
    if (idsInOrder[i] !== REQUIRED_BLACKBOX_CASES[i]) {
      errors.push(
        "blackbox.cases: order changed at index " + i + ": " +
          JSON.stringify(idsInOrder[i] ?? null) + " != frozen " +
          JSON.stringify(REQUIRED_BLACKBOX_CASES[i]),
      );
      break;
    }
  }
  for (const testCase of raw.cases ?? []) {
    errors.push(...validateBlackboxCase(testCase));
    const pinned = REQUIRED_BLACKBOX_CASE_FINGERPRINTS[testCase?.id];
    if (pinned && blackboxCaseFingerprint(testCase) !== pinned) {
      errors.push(
        "blackbox case " + JSON.stringify(testCase.id) +
          ": fingerprint mismatch (request or assertions changed under a required ID)",
      );
    }
  }
  return errors;
}

// The frozen substitution defaults, pinned by value (not only by the
// fingerprint above): the execution-boundary check below re-derives the
// expected programmatic cases from the raw fixture, and the derivation
// needs the values themselves. validateBlackboxFixture's fingerprint
// check keeps this table and the fixture file from drifting apart.
export const FROZEN_BLACKBOX_DEFAULTS = {
  APP_ID: "00000000-0000-4000-8000-000000000001",
  BRANCH: "main",
  CHANNEL: "production",
  CLIENT_ID: "9d2f0c4a-5b6e-47a1-8c3d-2e4f6a8b0c1d",
  MAIN_KEY_ID: "main",
  RUNTIME: "1.0.0",
  SECONDARY_KEY_ID: "secondary",
};

function substituteFrozen(text, vars) {
  return text.replace(/\$\{([A-Z_]+)\}/g, (match, name) =>
    vars[name] !== undefined ? vars[name] : match);
}

function substituteFrozenDeep(value, vars) {
  if (typeof value === "string") return substituteFrozen(value, vars);
  if (Array.isArray(value)) return value.map((item) => substituteFrozenDeep(item, vars));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, substituteFrozenDeep(item, vars)]),
    );
  }
  return value;
}

// Execution-boundary contract for programmatic runBlackbox inputs: the
// cases a caller hands the runner must be exactly the frozen fixture
// sequence -- same IDs in the same order, and each case's canonical
// fingerprint equal to the frozen case after ${VAR} substitution with
// the frozen defaults (plus any caller-declared substitution overrides,
// which are themselves pinned by the fingerprint of the result).
// Validating the raw file alone is not enough: a caller that replaced
// every case with a health check under the original IDs once passed
// 24/24 through the exported runner. Intentional mutations (negative
// controls) must go through the runner's explicit test-only option,
// never through this path.
export function validateFrozenBlackboxCases(cases, rawFixture, substitutionOverrides = {}) {
  const errors = [];
  if (!Array.isArray(cases)) return ["blackbox cases: not an array"];
  const vars = { ...FROZEN_BLACKBOX_DEFAULTS };
  for (const [name, value] of Object.entries(substitutionOverrides ?? {})) {
    if (!(name in FROZEN_BLACKBOX_DEFAULTS)) {
      errors.push("blackbox substitution override " + JSON.stringify(name) +
        " is not a frozen default name");
    } else if (typeof value !== "string" || value === "") {
      errors.push("blackbox substitution override " + JSON.stringify(name) +
        " must be a non-empty string");
    } else {
      vars[name] = value;
    }
  }
  const frozen = rawFixture?.cases;
  if (!Array.isArray(frozen)) return [...errors, "frozen blackbox fixture: cases missing"];
  if (cases.length !== frozen.length) {
    errors.push("blackbox cases: cardinality " + cases.length +
      " != frozen sequence length " + frozen.length);
  }
  const count = Math.min(cases.length, frozen.length);
  for (let i = 0; i < count; i++) {
    const expected = substituteFrozenDeep(frozen[i], vars);
    if (cases[i]?.id !== expected.id) {
      errors.push("blackbox cases[" + i + "]: id " + JSON.stringify(cases[i]?.id ?? null) +
        " != frozen id " + JSON.stringify(expected.id) + " (order is pinned)");
      continue;
    }
    if (blackboxCaseFingerprint(cases[i]) !== blackboxCaseFingerprint(expected)) {
      errors.push("blackbox case " + JSON.stringify(expected.id) +
        ": request/assertion fingerprint differs from the frozen case" +
        " (programmatic substitution of a weaker case is rejected;" +
        " intentional mutations need the explicit test-only path)");
    }
  }
  return errors;
}

export function validateGoldenFixtures({ rollout, signing, goJson }) {
  return [
    ...validateRolloutFixture(rollout),
    ...validateSigningFixture(signing),
    ...validateGoJsonFixture(goJson),
  ];
}
