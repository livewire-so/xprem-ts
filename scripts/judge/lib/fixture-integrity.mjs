// Fixture-integrity validation: a judge whose fixtures can silently shrink
// is a judge that can silently stop judging. Every fixture carries a version
// and a required set of case IDs with minimum cardinalities and dimensions;
// removing the bulk devices, a uint64 boundary, a signing key, a Go JSON
// case, or a black-box case must turn the harness red (or NOT RUN), never
// leave it green with less coverage.
//
// Adding coverage: add the case, then add its ID here in the same change.
// Removing coverage deliberately requires removing the ID here too, which is
// exactly the reviewable diff this module exists to force.

export const FIXTURE_VERSIONS = {
  rollout: 2,
  signing: 2,
  goJson: 2,
  blackbox: 2,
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
];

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

export function validateBlackboxFixture(raw) {
  const errors = [];
  if (!checkVersion(errors, "blackbox", raw, FIXTURE_VERSIONS.blackbox)) return errors;
  for (const name of ["APP_ID", "CHANNEL", "RUNTIME", "CLIENT_ID", "BRANCH", "MAIN_KEY_ID", "SECONDARY_KEY_ID"]) {
    if (typeof raw.defaults?.[name] !== "string" || raw.defaults[name] === "") {
      errors.push("blackbox.defaults." + name + " missing");
    }
  }
  checkIds(errors, "blackbox.cases", raw.cases, REQUIRED_BLACKBOX_CASES, REQUIRED_BLACKBOX_CASES.length);
  for (const testCase of raw.cases ?? []) errors.push(...validateBlackboxCase(testCase));
  return errors;
}

export function validateGoldenFixtures({ rollout, signing, goJson }) {
  return [
    ...validateRolloutFixture(rollout),
    ...validateSigningFixture(signing),
    ...validateGoJsonFixture(goJson),
  ];
}
