// Self-test for the black-box runner using throwaway local servers that
// mimic the Go handlers' wire behaviour (status, headers, multipart
// framing, part header sequence, signatures from the fixture test keys).
//
// Beyond identical-targets-pass, this proves the judge goes red for:
//   - both targets wrong the same way (absolute protocol assertions),
//   - missing required headers / zero parts / unsigned signed cases,
//   - multipart framing abuse (LF-only, truncated closing delimiter,
//     collapsed duplicate part headers, extra part headers),
//   - unexpected response headers and quoted-whitespace differences
//     (no normalization beyond the boundary parameter),
//   - key selection ignored (secondary request signed by the main key),
//     wrong keyid labels, and missing registry keys (NOT RUN),
//   - fixture shrinkage (bulk/boundary/case removal rejected).
//
//   node scripts/judge/blackbox-selftest.mjs
//   bun  scripts/judge/blackbox-selftest.mjs

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { compareResponses, loadCases, runBlackbox } from "./blackbox.mjs";
import { fixtures } from "./lib/golden.mjs";
import { signRSASHA256Node } from "./lib/reference.mjs";
import {
  validateBlackboxFixture,
  validateGoldenFixtures,
} from "./lib/fixture-integrity.mjs";

const APP_ID = "00000000-0000-4000-8000-000000000001";
const keyById = Object.fromEntries(fixtures.signing.keys.map((key) => [key.keyId, key]));
const registry = fixtures.signing.keys.map((key) => ({
  appId: APP_ID,
  keyid: key.keyId,
  publicKeyPem: key.publicSpkiPem,
}));

function makeServer(options = {}) {
  const {
    branch = "main",
    omitSfv = false,
    zeroParts = false,
    lfFraming = false,
    truncatedClosing = false,
    extraPartHeader = false,
    collapseDuplicatePartHeader = false,
    extraResponseHeader = false,
    ignoreSigningKey = false,
    wrongKeyidLabel = false,
    omitSignature = false,
    manifestStatus = 200,
  } = options;
  const manifestBody = JSON.stringify({
    id: "11111111-2222-4333-8444-555555555555",
    createdAt: "2026-01-01T00:00:00.000Z",
    runtimeVersion: "1.0.0",
    metadata: {},
    assets: [],
    launchAsset: { hash: "abc", key: "bundle", contentType: "application/javascript" },
    extra: { expoClient: { name: "app" }, branch },
  });
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    const textError = (status, message, extraHeaders = {}) => {
      res.writeHead(status, {
        "content-type": "text/plain; charset=utf-8",
        "x-content-type-options": "nosniff",
        ...extraHeaders,
      });
      res.end(message + "\n");
    };
    if (url.pathname === "/hc" || url.pathname === "/ready") {
      res.writeHead(200, { "content-length": "0" });
      res.end();
      return;
    }
    if (url.pathname === "/branch_lists") {
      if (!req.headers["expo-channel-name"]) return textError(400, "No channel name provided");
      if (req.headers["expo-platform"] === "blackberry") {
        return textError(400, 'Invalid platform. Expected "ios" or "android".');
      }
      res.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "private, max-age=0",
      });
      res.end(JSON.stringify({
        branches: [{ name: "qa", lastUpdateAt: "2026-01-01T00:00:00.000Z" }],
        total: 1,
      }));
      return;
    }
    if (url.pathname === "/manifest") {
      const csp = {
        "content-security-policy": "sandbox; default-src 'none'",
        "x-content-type-options": "nosniff",
      };
      if (req.method !== "GET") {
        res.writeHead(405, { "content-length": "0" });
        res.end();
        return;
      }
      if (!req.headers["expo-app-id"]) return textError(400, "No app id provided", csp);
      if (!req.headers["expo-channel-name"]) return textError(400, "No channel name provided", csp);
      const protocol = req.headers["expo-protocol-version"];
      if (protocol !== "0" && protocol !== "1") return textError(400, "Invalid protocol version", csp);
      const platform = req.headers["expo-platform"] ?? url.searchParams.get("platform");
      if (platform !== "ios" && platform !== "android") return textError(400, "Invalid platform", csp);
      const runtime = req.headers["expo-runtime-version"] ?? url.searchParams.get("runtimeVersion");
      if (!runtime) return textError(400, "No runtime version provided", csp);
      const expectSignature = req.headers["expo-expect-signature"] ?? "";
      const requestedKeyid = /keyid="([^"]*)"/.exec(expectSignature)?.[1] ?? null;
      if (requestedKeyid && !keyById[requestedKeyid]) {
        return textError(406, "unknown or retired signing key", csp);
      }
      if (req.headers["expo-channel-name"] === "no-such-channel") {
        return textError(404, "No branch mapping found", csp);
      }
      const isDirective = runtime !== "1.0.0";
      if (isDirective && protocol === "0") {
        // Live Go behavior (verified 2026-12-31): http.Error sets
        // Content-Type before WriteHeader(204); the body is suppressed,
        // the explicitly set header is kept.
        res.writeHead(204, { ...csp, "content-type": "text/plain; charset=utf-8" });
        res.end();
        return;
      }
      const partName = isDirective ? "directive" : "manifest";
      const partBody = isDirective ? '{"type":"noUpdateAvailable"}' : manifestBody;
      const boundary = "----judge" + randomBytes(12).toString("hex");
      const eol = lfFraming ? "\n" : "\r\n";
      const partHeaders = [
        'Content-Disposition: form-data; name="' + partName + '"',
        "Content-Type: application/json",
      ];
      if (!collapseDuplicatePartHeader) {
        partHeaders.push("content-type: application/json; charset=utf-8");
      }
      if (extraPartHeader) partHeaders.push("x-unexpected-part-header: 1");
      if (requestedKeyid && !omitSignature) {
        const signingKey = ignoreSigningKey ? keyById.main : keyById[requestedKeyid];
        const signature = signRSASHA256Node(
          Buffer.from(partBody, "utf8"),
          signingKey.privatePkcs1Pem,
        );
        const label = wrongKeyidLabel
          ? (requestedKeyid === "main" ? "secondary" : "main")
          : requestedKeyid;
        partHeaders.push('expo-signature: sig="' + signature + '", keyid="' + label + '"');
      }
      let body;
      if (zeroParts) {
        body = "--" + boundary + "--" + eol;
      } else {
        body =
          "--" + boundary + eol + partHeaders.join(eol) + eol + eol +
          partBody + eol + "--" + boundary + (truncatedClosing ? "" : "--" + eol);
      }
      const headers = {
        ...csp,
        "content-type": "multipart/mixed; boundary=" + boundary,
        "cache-control": "private, max-age=0",
        "expo-protocol-version": protocol,
      };
      if (!omitSfv) headers["expo-sfv-version"] = "0";
      if (!isDirective) headers["expo-manifest-filters"] = 'branch="' + branch + '"';
      if (extraResponseHeader) headers["x-unexpected-app-header"] = "1";
      res.writeHead(manifestStatus, headers);
      res.end(body);
      return;
    }
    textError(404, "404 page not found");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, url: "http://127.0.0.1:" + server.address().port }),
    );
  });
}

let failures = 0;
let checks = 0;
function expect(label, condition, detail = "") {
  checks++;
  console.log((condition ? "  ok   " : "  FAIL ") + label + (detail ? " - " + detail : ""));
  if (!condition) failures++;
}

const cases = loadCases();
const servers = [];
async function spawn(options) {
  const instance = await makeServer(options);
  servers.push(instance.server);
  return instance;
}
const run = (a, b, extra = {}) =>
  runBlackbox({ aUrl: a.url, bUrl: b.url, cases, keyRegistry: registry, ...extra });
const categories = (outcome) => outcome.summary?.diffCounts ?? {};

try {
  const a = await spawn();
  const b = await spawn();

  const identical = await run(a, b);
  expect(
    "identical targets pass all " + cases.length + " cases (absolute + differential + signature)",
    identical.status === "pass",
    JSON.stringify(identical.summary) +
      (identical.status !== "pass"
        ? " " + JSON.stringify(identical.results.filter((r) => r.status !== "pass")).slice(0, 600)
        : ""),
  );

  const changed = await spawn({ branch: "other" });
  const differing = await run(a, changed);
  expect(
    "changed manifest body/branch is a differential diff",
    differing.status === "diff" && categories(differing).differential > 0,
    JSON.stringify(differing.summary),
  );

  // Both sides wrong the same way: differential comparison alone would pass
  // these; the absolute protocol assertions must not.
  for (const [label, options] of [
    ["both omit expo-sfv-version", { omitSfv: true }],
    ["both return zero multipart parts", { zeroParts: true }],
    ["both use LF-only multipart framing", { lfFraming: true }],
    ["both truncate the closing delimiter", { truncatedClosing: true }],
    ["both collapse the duplicate part content-type", { collapseDuplicatePartHeader: true }],
    ["both add an unexpected part header", { extraPartHeader: true }],
    ["both answer manifest with HTTP 500", { manifestStatus: 500 }],
  ]) {
    const x = await spawn(options);
    const y = await spawn(options);
    const outcome = await run(x, y);
    expect(
      label + " -> protocol diff (not a pass)",
      outcome.status === "diff" && categories(outcome).protocol > 0,
      JSON.stringify(outcome.summary),
    );
  }

  for (const [label, options] of [
    ["both ignore the requested signing key", { ignoreSigningKey: true }],
    ["both label signatures with the wrong keyid", { wrongKeyidLabel: true }],
    ["both omit the required signature", { omitSignature: true }],
  ]) {
    const x = await spawn(options);
    const y = await spawn(options);
    const outcome = await run(x, y);
    expect(
      label + " -> invariant diff (not a pass)",
      outcome.status === "diff" && categories(outcome).invariant > 0,
      JSON.stringify(outcome.summary),
    );
  }

  const extraHeader = await spawn({ extraResponseHeader: true });
  const extraOutcome = await run(a, extraHeader);
  expect(
    "unexpected application response header on one side is a differential diff",
    extraOutcome.status === "diff" && categories(extraOutcome).differential > 0,
    JSON.stringify(extraOutcome.summary),
  );

  const missing = await runBlackbox({ aUrl: a.url, bUrl: null, cases, keyRegistry: registry });
  expect("missing target is NOT RUN", missing.status === "not-run", missing.reason);

  const mainOnlyRegistry = registry.filter((entry) => entry.keyid === "main");
  const noSecondary = await run(a, b, { keyRegistry: mainOnlyRegistry });
  expect(
    "registry without the secondary key is NOT RUN (cross-key unverifiable)",
    noSecondary.status === "not-run",
    noSecondary.reason,
  );

  const unreachable = await runBlackbox({
    aUrl: a.url,
    bUrl: "http://127.0.0.1:1",
    cases: cases.slice(0, 2),
    keyRegistry: registry,
    timeoutMs: 2000,
    // Explicit partial run for the unreachable probe only; the CLI always
    // requires the complete fixture.
    requireCompleteCases: false,
  });
  expect(
    "unreachable target is distinct from diff/pass",
    unreachable.status === "unreachable",
    JSON.stringify(unreachable.summary),
  );

  // Unit-level normalization probes: quoted whitespace and boundary strings
  // inside bodies must not be normalized away.
  const manifestCase = cases.find((testCase) => testCase.id === "manifest-v1-ios");
  const fakeResponse = (headers, body) => ({
    status: 200,
    headers: new Headers(headers),
    body: Buffer.from(body, "utf8"),
  });
  const multipartBody = (boundary, partBody) =>
    "--" + boundary + "\r\n" +
    'Content-Disposition: form-data; name="manifest"\r\n' +
    "Content-Type: application/json\r\n" +
    "content-type: application/json; charset=utf-8\r\n\r\n" +
    partBody + "\r\n--" + boundary + "--\r\n";
  const manifestJson = JSON.stringify({
    id: "11111111-2222-4333-8444-555555555555",
    createdAt: "2026-01-01T00:00:00.000Z",
    runtimeVersion: "1.0.0",
    metadata: {},
    assets: [],
    launchAsset: { hash: "abc", key: "bundle", contentType: "application/javascript" },
    extra: { branch: "main" },
  });
  const baseHeaders = {
    "content-type": "multipart/mixed; boundary=AAA",
    "cache-control": "private, max-age=0",
    "expo-protocol-version": "1",
    "expo-sfv-version": "0",
    "content-security-policy": "sandbox; default-src 'none'",
    "x-content-type-options": "nosniff",
    "expo-manifest-filters": 'branch="main"',
  };
  const registryMap = new Map(
    registry.map((entry) => [entry.appId + "\n" + entry.keyid, entry]),
  );
  const quoted = compareResponses(
    manifestCase,
    fakeResponse({ ...baseHeaders, "expo-manifest-filters": 'branch="a  b"' },
      multipartBody("AAA", manifestJson)),
    fakeResponse({ ...baseHeaders, "expo-manifest-filters": 'branch="a b"' },
      multipartBody("AAA", manifestJson)),
    registryMap,
  );
  expect(
    "quoted header whitespace is not collapsed (branch=\"a  b\" != branch=\"a b\")",
    quoted.some((diff) => diff.category === "differential" && diff.message.includes("expo-manifest-filters")),
    JSON.stringify(quoted),
  );
  const boundaryInBody = compareResponses(
    manifestCase,
    fakeResponse(baseHeaders, multipartBody("AAA", manifestJson.replace('"main"', '"AAA"'))),
    fakeResponse(
      { ...baseHeaders, "content-type": "multipart/mixed; boundary=BBB" },
      multipartBody("BBB", manifestJson.replace('"main"', '"BBB"')),
    ),
    registryMap,
  );
  expect(
    "boundary substitution is limited to framing/content-type, never body bytes",
    boundaryInBody.some((diff) => diff.category === "differential" && diff.message.includes("body differs")),
    JSON.stringify(boundaryInBody),
  );

  // Fixture shrinkage must be rejected, not silently judged with less.
  const shrunkRollout = structuredClone(fixtures.rollout);
  shrunkRollout.bulk.devices = shrunkRollout.bulk.devices.slice(0, 10);
  const shrunkBoundary = structuredClone(fixtures.rollout);
  shrunkBoundary.uint64Boundaries = shrunkBoundary.uint64Boundaries.slice(1);
  const shrunkSigning = structuredClone(fixtures.signing);
  shrunkSigning.keys = shrunkSigning.keys.slice(0, 1);
  const shrunkGoJson = structuredClone(fixtures.goJson);
  shrunkGoJson.cases = shrunkGoJson.cases.filter((c) => c.id !== "raw-message-empty-error");
  for (const [label, mutated] of [
    ["bulk devices removed", { ...fixtures, rollout: shrunkRollout }],
    ["uint64 boundary removed", { ...fixtures, rollout: shrunkBoundary }],
    ["secondary signing key removed", { ...fixtures, signing: shrunkSigning }],
    ["go-json case removed", { ...fixtures, goJson: shrunkGoJson }],
  ]) {
    const errors = validateGoldenFixtures(mutated);
    expect("fixture shrink rejected: " + label, errors.length > 0, errors[0] ?? "");
  }
  const blackboxRaw = JSON.parse(
    readFileSync(new URL("./fixtures/blackbox-cases.json", import.meta.url), "utf8"),
  );
  const shrunkBlackbox = structuredClone(blackboxRaw);
  shrunkBlackbox.cases = shrunkBlackbox.cases.filter(
    (c) => c.id !== "manifest-v1-expect-signature-secondary",
  );
  const blackboxErrors = validateBlackboxFixture(shrunkBlackbox);
  expect(
    "fixture shrink rejected: blackbox secondary-signature case removed",
    blackboxErrors.length > 0,
    blackboxErrors[0] ?? "",
  );
  const noExpect = structuredClone(blackboxRaw);
  delete noExpect.cases[2].expect;
  delete noExpect.cases[2].expectStatus;
  expect(
    "case without absolute expectations rejected",
    validateBlackboxFixture(noExpect).length > 0,
  );
} finally {
  for (const server of servers) server.close();
}

console.log(
  "blackbox-selftest: " + (checks - failures) + "/" + checks + " checks passed",
);
console.log(failures ? "blackbox-selftest: RED" : "blackbox-selftest: GREEN");
process.exit(failures ? 1 : 0);
