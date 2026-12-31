// Black-box differential runner: sends the same request sequence to two
// targets (A = Go original, B = TypeScript port, or any pair) and judges
// each case in three separately reported categories:
//
//   differential  A and B disagree (status, every non-volatile response
//                 header, multipart part sequence/header lists/body bytes).
//   protocol      A side violates the case's absolute expectation (status,
//                 required/forbidden headers with exact values or patterns,
//                 body shape, multipart framing, part names/count/header
//                 sequence, directive/update identity). Asserted on EACH
//                 side independently: both targets wrong the same way is
//                 still a failure, never a pass.
//   invariant     Signature rules: presence/absence, expected keyid,
//                 verification under the registry key for (appId, keyid),
//                 and the cross-key negative (the same signature must NOT
//                 verify under any other registered key for the app, which
//                 is what makes ignoring the requested key observable).
//
//   node scripts/judge/blackbox.mjs --a http://localhost:3000 --b http://localhost:3001 \
//       --key-registry keys.json
//   JUDGE_A_URL=... JUDGE_B_URL=... JUDGE_KEY_REGISTRY_JSON='[...]' \
//       node scripts/judge/blackbox.mjs
//
// Key registry JSON: [{"appId":"...","keyid":"main","publicKeyPem":"-----BEGIN..."}]
// (publicKeyPath is also accepted per entry). --public-key <file> remains as
// a shorthand registering that key as (case appId, "main") only; cases that
// require another keyid, or a cross-key check with no second key registered,
// are NOT RUN rather than silently unverified.
//
// Exit codes: 0 = identical and conforming, 1 = differences found,
// 2 = NOT RUN (targets, registry keys, or fixture integrity missing; never
// reported as a pass or a skip), 3 = a target was unreachable.
//
// Starting the servers is deliberately out of scope: CI boots the Go
// original (Go 1.26 + Postgres 16, see .github/workflows/push.yml) and the
// port against identically seeded fixture databases, then runs this.

import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { verifyRSASHA256Node } from "./lib/reference.mjs";
import {
  FROZEN_BLACKBOX_DEFAULTS,
  validateBlackboxCase,
  validateBlackboxFixture,
  validateFrozenBlackboxCases,
} from "./lib/fixture-integrity.mjs";

// Transport headers that legitimately differ between two HTTP stacks. Every
// other response header is compared, listed or not: an unexpected
// application header on one side is a differential difference.
const VOLATILE_HEADERS = new Set([
  "date",
  "content-length",
  "connection",
  "keep-alive",
  "transfer-encoding",
]);

function substitute(text, vars) {
  return text.replace(/\$\{([A-Z_]+)\}/g, (match, name) =>
    vars[name] !== undefined ? vars[name] : match,
  );
}

function substituteDeep(value, vars) {
  if (typeof value === "string") return substitute(value, vars);
  if (Array.isArray(value)) return value.map((item) => substituteDeep(item, vars));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, substituteDeep(item, vars)]),
    );
  }
  return value;
}

export function loadRawFixture(casesPath) {
  return JSON.parse(
    readFileSync(casesPath ?? new URL("./fixtures/blackbox-cases.json", import.meta.url), "utf8"),
  );
}

// Substitution overrides loadCases applies from the environment. The
// runner re-derives the same set so its execution-boundary check compares
// programmatic cases against the frozen fixture under exactly the
// substitutions the caller declared -- no more, no fewer.
export function substitutionOverridesFromEnv(env = process.env) {
  const overrides = {};
  for (const name of Object.keys(FROZEN_BLACKBOX_DEFAULTS)) {
    if (env["JUDGE_" + name]) overrides[name] = env["JUDGE_" + name];
  }
  return overrides;
}

export function loadCases(casesPath, env = process.env) {
  const raw = loadRawFixture(casesPath);
  const errors = validateBlackboxFixture(raw);
  if (errors.length) {
    throw new Error("blackbox fixture integrity:\n  " + errors.join("\n  "));
  }
  const vars = { ...raw.defaults, ...substitutionOverridesFromEnv(env) };
  return raw.cases.map((testCase) => substituteDeep(testCase, vars));
}

// ---------------------------------------------------------------------------
// Header normalization (complete list, deliberately minimal)
//
// The ONLY normalization is the multipart boundary parameter value inside
// the content-type header, and the boundary in the multipart framing
// itself (handled by parsing parts, never by rewriting body bytes).
// Whitespace is never collapsed -- inside a quoted string or anywhere else:
// branch="a  b" and branch="a b" are different headers, and a boundary
// string appearing inside a part body is body content, compared verbatim.

// HTTP optional whitespace is SP / HTAB only (RFC 9110 field-line OWS).
// String.prototype.trim() also strips NBSP and other Unicode spaces, which
// would make two observably different header values compare identical.
export function trimOws(value) {
  return value.replace(/^[ \t]+/, "").replace(/[ \t]+$/, "");
}

export function normalizeHeaderValue(name, value) {
  const trimmed = trimOws(value);
  if (name === "content-type") {
    return trimmed.replace(
      /(;\s*boundary=)("[^"]*"|[^;\s]+)/i,
      "$1<normalized>",
    );
  }
  return trimmed;
}

// Raw response headers as an ordered [name, value] list, duplicates kept.
// fetch/Headers merge repeated fields into one comma-joined value, which
// would make "two x-d4 fields" indistinguishable from "one x-d4: a, b";
// the live runner therefore speaks raw HTTP (fetchTarget below) and every
// comparison works on this list. Header name casing and order are the only
// allowed normalization (PORTING.md); values and multiplicity are exact.
export function rawHeaderList(response) {
  if (Array.isArray(response.rawHeaders)) return response.rawHeaders;
  const list = [];
  const headers = response.headers;
  if (headers && typeof headers.entries === "function") {
    for (const [name, value] of headers.entries()) list.push([name, value]);
    if (typeof headers.getSetCookie === "function") {
      const cookies = headers.getSetCookie();
      if (cookies.length) {
        const at = list.findIndex(([name]) => name.toLowerCase() === "set-cookie");
        if (at >= 0) list.splice(at, 1);
        for (const cookie of cookies) list.push(["set-cookie", cookie]);
      }
    }
  }
  return list;
}

// name (lowercase) -> ordered list of exact values, volatile transport
// headers excluded, multipart boundary parameter normalized.
function responseHeaderMap(response) {
  const map = new Map();
  for (const [name, value] of rawHeaderList(response)) {
    const lower = name.toLowerCase();
    if (VOLATILE_HEADERS.has(lower)) continue;
    if (!map.has(lower)) map.set(lower, []);
    map.get(lower).push(normalizeHeaderValue(lower, value));
  }
  return map;
}

function headerValues(response, name) {
  const lower = name.toLowerCase();
  return rawHeaderList(response)
    .filter(([headerName]) => headerName.toLowerCase() === lower)
    .map(([, value]) => value);
}

// ---------------------------------------------------------------------------
// Strict multipart parsing
//
// Go's mime/multipart writer emits exactly:
//   --boundary CRLF (header CRLF)* CRLF body CRLF --boundary ... -- CRLF
// Anything else -- LF-only framing, a preamble, a truncated or missing
// closing delimiter, an epilogue, folded headers -- is a protocol failure,
// not something to normalize away. Part headers are preserved as an ordered
// list with duplicates (the Go handler emits two content-type lines with
// different cases and values; collapsing them would hide a real difference).

export function parseMultipartStrict(body, contentType) {
  const errors = [];
  const match = /(?:^|;)\s*boundary=("[^"]*"|[^;\s]+)/i.exec(contentType ?? "");
  if (!match) {
    return { parts: null, errors: ["content-type carries no multipart boundary"] };
  }
  const boundary = match[1].replace(/^"|"$/g, "");
  const open = Buffer.from("--" + boundary + "\r\n");
  const closeOnly = Buffer.from("--" + boundary + "--\r\n");
  if (body.equals(closeOnly)) {
    return { parts: [], errors };
  }
  if (!body.subarray(0, open.length).equals(open)) {
    errors.push(
      "multipart framing: body does not start with --boundary CRLF " +
        "(preamble, LF-only framing, or wrong boundary)",
    );
    return { parts: null, errors };
  }
  const parts = [];
  let cursor = open.length;
  for (;;) {
    const headerEnd = body.indexOf("\r\n\r\n", cursor);
    if (headerEnd < 0) {
      errors.push("multipart framing: part header block is not terminated by CRLF CRLF");
      return { parts: null, errors };
    }
    const headerBlock = body.subarray(cursor, headerEnd).toString("utf8");
    const headers = [];
    if (headerBlock.length) {
      for (const line of headerBlock.split("\r\n")) {
        if (line.includes("\n") || line.includes("\r")) {
          errors.push("multipart framing: bare LF/CR inside part headers");
          return { parts: null, errors };
        }
        const colon = line.indexOf(":");
        if (colon <= 0 || /^[ \t]/.test(line)) {
          errors.push("multipart framing: malformed or folded part header line " + JSON.stringify(line));
          return { parts: null, errors };
        }
        // Name case and the raw value (including spacing after the colon)
        // are preserved exactly; duplicates stay separate entries.
        headers.push({ name: line.slice(0, colon), value: line.slice(colon + 1) });
      }
    }
    const bodyStart = headerEnd + 4;
    const delimiter = Buffer.from("\r\n--" + boundary);
    const next = body.indexOf(delimiter, bodyStart);
    if (next < 0) {
      errors.push("multipart framing: closing delimiter missing (truncated body)");
      return { parts: null, errors };
    }
    const partBody = Buffer.from(body.subarray(bodyStart, next));
    const disposition = trimOws(headers.find(
      (header) => header.name.toLowerCase() === "content-disposition",
    )?.value ?? "");
    const nameMatch = /^form-data; name="([^"]*)"$/.exec(disposition);
    parts.push({
      name: nameMatch ? nameMatch[1] : null,
      disposition,
      headers,
      body: partBody,
    });
    const after = next + delimiter.length;
    if (body.subarray(after, after + 4).equals(Buffer.from("--\r\n"))) {
      if (after + 4 !== body.length) {
        errors.push("multipart framing: epilogue bytes after the closing delimiter");
      }
      break;
    }
    if (body.subarray(after, after + 2).equals(Buffer.from("\r\n"))) {
      cursor = after + 2;
      continue;
    }
    errors.push(
      "multipart framing: delimiter is not followed by CRLF or --CRLF " +
        "(truncated closing delimiter)",
    );
    return { parts: null, errors };
  }
  return { parts, errors };
}

function partHeaderValues(part, name) {
  return part.headers
    .filter((header) => header.name.toLowerCase() === name)
    .map((header) => trimOws(header.value));
}

// Canonical base64: standard alphabet, length a multiple of 4, padding
// only at the end, and re-encoding the decoded bytes reproduces the input
// byte for byte. Node's decoder silently tolerates extraneous characters
// ("???" + sig still verifies), so syntax is judged before cryptography.
export function isCanonicalBase64(value) {
  return typeof value === "string" && value.length > 0 && value.length % 4 === 0 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(value) &&
    Buffer.from(value, "base64").toString("base64") === value;
}

function parseSignatureHeader(value) {
  if (!value) return null;
  const match = /^sig="([^"]+)", keyid="([^"]*)"$/.exec(trimOws(value));
  if (!match) return { malformed: true, raw: value };
  return { sig: match[1], keyid: match[2] };
}

// ---------------------------------------------------------------------------
// Absolute (protocol) assertions, per side

function jsonType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function lookupPath(object, path) {
  let current = object;
  for (const segment of path.split(".")) {
    if (current === null || typeof current !== "object" || !(segment in current)) {
      return { found: false, value: undefined };
    }
    current = current[segment];
  }
  return { found: true, value: current };
}

function assertJsonShape(diffs, side, label, value, shape) {
  const fail = (message) => diffs.push({ category: "protocol", message: side + " " + label + ": " + message });
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail("body is not a JSON object");
    return;
  }
  for (const key of shape.requiredKeys ?? []) {
    if (!(key in value)) fail("missing required key " + JSON.stringify(key));
  }
  if (shape.exactKeys) {
    const actual = Object.keys(value).sort();
    const expected = [...shape.exactKeys].sort();
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      fail("keys " + JSON.stringify(actual) + " != expected " + JSON.stringify(expected));
    }
  }
  for (const [path, assertion] of Object.entries(shape.fields ?? {})) {
    const { found, value: field } = lookupPath(value, path);
    if (!found) {
      fail("missing field " + path);
      continue;
    }
    if (assertion.exact !== undefined && field !== assertion.exact) {
      fail("field " + path + " = " + JSON.stringify(field) + ", expected " + JSON.stringify(assertion.exact));
    }
    if (assertion.pattern && (typeof field !== "string" || !new RegExp(assertion.pattern).test(field))) {
      fail("field " + path + " = " + JSON.stringify(field) + " does not match " + assertion.pattern);
    }
    if (assertion.type) {
      const actualType = jsonType(field);
      const ok = assertion.type === "number"
        ? actualType === "number" || actualType === "integer"
        : actualType === assertion.type;
      if (!ok) fail("field " + path + " type " + actualType + " != " + assertion.type);
    }
  }
  for (const [field, itemShape] of Object.entries(shape.itemShape ?? {})) {
    const items = value[field];
    if (!Array.isArray(items)) continue;
    items.forEach((item, index) => {
      for (const [key, assertion] of Object.entries(itemShape)) {
        if (item === null || typeof item !== "object" || !(key in item)) {
          fail(field + "[" + index + "] missing " + key);
        } else if (assertion.type && jsonType(item[key]) !== assertion.type) {
          fail(field + "[" + index + "]." + key + " type " + jsonType(item[key]) + " != " + assertion.type);
        }
      }
    });
  }
  for (const [field, length] of Object.entries(shape.arrayLengths ?? {})) {
    const items = value[field];
    if (!Array.isArray(items) || items.length !== length) {
      fail(field + " length " + (Array.isArray(items) ? items.length : "not-an-array") +
        " != expected " + length);
    }
  }
  if (shape.arrayLengthAtMostField) {
    const [arrayField, limitField] = shape.arrayLengthAtMostField;
    if (Array.isArray(value[arrayField]) && typeof value[limitField] === "number" &&
        value[arrayField].length > value[limitField]) {
      fail(arrayField + " length " + value[arrayField].length + " exceeds " + limitField + " " + value[limitField]);
    }
  }
}

function assertSignature(diffs, side, label, headerValue, partBody, expectation, registry) {
  const fail = (message) =>
    diffs.push({ category: "invariant", message: side + " " + label + ": " + message });
  if (!expectation.required) {
    if (headerValue !== null && headerValue !== undefined) {
      fail("unexpected expo-signature on an unsigned part: " + JSON.stringify(headerValue));
    }
    return;
  }
  if (!headerValue) {
    fail("expo-signature is required (keyid " + JSON.stringify(expectation.keyid) + ") but absent");
    return;
  }
  const parsed = parseSignatureHeader(headerValue);
  if (!parsed || parsed.malformed) {
    fail("expo-signature is malformed: " + JSON.stringify(headerValue));
    return;
  }
  if (parsed.keyid !== expectation.keyid) {
    fail(
      "expo-signature keyid " + JSON.stringify(parsed.keyid) +
        " != expected " + JSON.stringify(expectation.keyid),
    );
  }
  if (!isCanonicalBase64(parsed.sig)) {
    fail("expo-signature sig is not canonical base64: " + JSON.stringify(parsed.sig.slice(0, 80)));
    return;
  }
  const entry = registry.get(expectation.appId + "\n" + expectation.keyid);
  if (!entry) {
    // runBlackbox pre-checks this and reports NOT RUN; reaching here means a
    // programmatic caller bypassed the pre-check, which is still a failure,
    // never a silent pass.
    fail("no registry key for (appId, keyid) to verify against");
    return;
  }
  let verifies = false;
  try {
    verifies = verifyRSASHA256Node(partBody, parsed.sig, entry.publicKeyPem);
  } catch {
    verifies = false;
  }
  if (!verifies) {
    fail("signature does not verify under the registry key for keyid " + JSON.stringify(expectation.keyid));
  }
  if (expectation.crossKeyCheck) {
    for (const other of registry.values()) {
      if (other.appId !== expectation.appId || other.keyid === expectation.keyid) continue;
      let crossVerifies = false;
      try {
        crossVerifies = verifyRSASHA256Node(partBody, parsed.sig, other.publicKeyPem);
      } catch {
        crossVerifies = false;
      }
      if (crossVerifies) {
        fail(
          "signature labelled keyid " + JSON.stringify(expectation.keyid) +
            " also verifies under keyid " + JSON.stringify(other.keyid) +
            " (key selection ignored or keys not distinct)",
        );
      }
    }
  }
}

function assertAbsolute(diffs, side, testCase, response, registry) {
  const expect = testCase.expect;
  const fail = (message) =>
    diffs.push({ category: "protocol", message: side + ": " + message });
  if (response.status !== expect.status) {
    fail("status " + response.status + " != expected " + expect.status);
  }
  for (const [name, assertion] of Object.entries(expect.headers ?? {})) {
    const values = headerValues(response, name);
    if (values.length === 0) {
      fail("required header " + name + " is absent");
      continue;
    }
    if (values.length > 1) {
      fail("required header " + name + " appears " + values.length +
        " times: " + JSON.stringify(values));
      continue;
    }
    const value = values[0];
    const exact = typeof assertion === "string" ? assertion : assertion.exact;
    if (exact !== undefined && trimOws(value) !== exact) {
      fail("header " + name + " = " + JSON.stringify(trimOws(value)) + ", expected " + JSON.stringify(exact));
    }
    if (assertion.pattern && !new RegExp(assertion.pattern).test(trimOws(value))) {
      fail("header " + name + " = " + JSON.stringify(trimOws(value)) + " does not match " + assertion.pattern);
    }
  }
  for (const name of expect.forbiddenHeaders ?? []) {
    const values = headerValues(response, name);
    if (values.length) {
      fail("forbidden header " + name + " present: " + JSON.stringify(values));
    }
  }

  const body = expect.body;
  if (body.kind === "empty") {
    if (response.body.length !== 0) {
      fail("body must be empty, got " + response.body.length + " bytes: " +
        JSON.stringify(response.body.toString("utf8").slice(0, 200)));
    }
    return null;
  }
  if (body.kind === "exact") {
    if (response.body.toString("utf8") !== body.text) {
      fail("body = " + JSON.stringify(response.body.toString("utf8").slice(0, 200)) +
        ", expected " + JSON.stringify(body.text));
    }
    return null;
  }
  if (body.kind === "json") {
    let parsed;
    try {
      parsed = JSON.parse(response.body.toString("utf8"));
    } catch {
      fail("body is not valid JSON: " + JSON.stringify(response.body.toString("utf8").slice(0, 200)));
      return null;
    }
    if (parsed === null) fail("body is JSON null, expected a JSON object");
    else assertJsonShape(diffs, side, "body", parsed, body.json);
    return null;
  }
  if (body.kind === "multipart") {
    const { parts, errors } = parseMultipartStrict(
      response.body, headerValues(response, "content-type")[0] ?? "",
    );
    for (const error of errors) fail(error);
    if (!parts) return null;
    if (parts.length !== body.parts.length) {
      fail("multipart part count " + parts.length + " != expected " + body.parts.length +
        " (names: " + parts.map((part) => part.name).join(",") + ")");
    }
    body.parts.forEach((expectedPart, index) => {
      const part = parts[index];
      if (!part) return;
      const label = "part[" + index + "]";
      if (part.name !== expectedPart.name) {
        fail(label + " name " + JSON.stringify(part.name) +
          " != expected " + JSON.stringify(expectedPart.name));
      }
      // Exact ordered header sequence, duplicates included. The signature
      // header, when required, is the final line (Go sorts part header
      // keys; expo-signature sorts after the content-* lines).
      const expectedHeaders = expectedPart.headers.map(([name, value]) => ({ name, value }));
      if (expectedPart.signature.required) {
        expectedHeaders.push({ name: "expo-signature", signature: true });
      }
      const actualSequence = part.headers.map((header) => header.name);
      const expectedSequence = expectedHeaders.map((header) => header.name);
      if (JSON.stringify(actualSequence) !== JSON.stringify(expectedSequence)) {
        fail(label + " header sequence " + JSON.stringify(actualSequence) +
          " != expected " + JSON.stringify(expectedSequence));
      } else {
        expectedHeaders.forEach((expectedHeader, headerIndex) => {
          if (expectedHeader.signature) return;
          const actualValue = part.headers[headerIndex].value;
          if (actualValue !== " " + expectedHeader.value) {
            fail(label + " header " + expectedHeader.name + " raw value " +
              JSON.stringify(actualValue) + " != expected " + JSON.stringify(" " + expectedHeader.value));
          }
        });
      }
      // Parse failure and a successfully parsed JSON null are different
      // defects and both fail: null is never a valid manifest/directive.
      let parsed;
      let parseOk = true;
      try {
        parsed = JSON.parse(part.body.toString("utf8"));
      } catch {
        parseOk = false;
        fail(label + " body is not valid JSON: " +
          JSON.stringify(part.body.toString("utf8").slice(0, 200)));
      }
      if (parseOk) {
        if (parsed === null) {
          fail(label + " body is JSON null, expected a JSON object");
        } else {
          assertJsonShape(diffs, side, label, parsed, expectedPart.json);
        }
      }
      const signatureValues = partHeaderValues(part, "expo-signature");
      if (signatureValues.length > 1) {
        diffs.push({
          category: "invariant",
          message: side + " " + label + ": duplicate expo-signature headers",
        });
      }
      assertSignature(
        diffs, side, label, signatureValues[0] ?? null, part.body,
        expectedPart.signature, registry,
      );
    });
    return parts;
  }
  fail("unknown expect.body.kind " + JSON.stringify(body.kind));
  return null;
}

// ---------------------------------------------------------------------------
// Differential comparison

function applyNormalizations(text, normalizations) {
  let result = text;
  for (const rule of normalizations ?? []) {
    result = result.replace(new RegExp(rule.pattern, rule.flags ?? "g"), rule.replace);
  }
  return result;
}

export function compareResponses(testCase, a, b, registry = new Map()) {
  const diffs = [];
  const differential = (message) => diffs.push({ category: "differential", message });

  if (a.status !== b.status) {
    differential("status differs: A=" + a.status + " B=" + b.status);
  }
  const headersA = responseHeaderMap(a);
  const headersB = responseHeaderMap(b);
  for (const name of new Set([...headersA.keys(), ...headersB.keys()])) {
    if (JSON.stringify(headersA.get(name) ?? null) !== JSON.stringify(headersB.get(name) ?? null)) {
      differential(
        "header " + name + " differs: A=" + JSON.stringify(headersA.get(name) ?? null) +
          " B=" + JSON.stringify(headersB.get(name) ?? null),
      );
    }
  }

  const partsA = assertAbsolute(diffs, "A", testCase, a, registry);
  const partsB = assertAbsolute(diffs, "B", testCase, b, registry);

  if (testCase.expect.body.kind === "multipart") {
    if (partsA && partsB) {
      if (partsA.length !== partsB.length) {
        differential("multipart part count differs: A=" + partsA.length + " B=" + partsB.length);
      }
      const verifyOnly = testCase.signatureMode === "verify-only";
      for (let i = 0; i < Math.min(partsA.length, partsB.length); i++) {
        const partA = partsA[i];
        const partB = partsB[i];
        const label = "part[" + i + "](" + partA.name + ")";
        if (partA.name !== partB.name) {
          differential(label + " name differs: B=" + JSON.stringify(partB.name));
        }
        // Ordered header lists, duplicates and raw values included. The
        // signature line is compared byte-for-byte too (deterministic
        // PKCS#1 v1.5), unless the case explicitly opts into verify-only.
        const listA = partA.headers.filter(
          (header) => !(verifyOnly && header.name.toLowerCase() === "expo-signature"),
        );
        const listB = partB.headers.filter(
          (header) => !(verifyOnly && header.name.toLowerCase() === "expo-signature"),
        );
        if (JSON.stringify(listA) !== JSON.stringify(listB)) {
          differential(
            label + " header list differs:\n    A=" + JSON.stringify(listA) +
              "\n    B=" + JSON.stringify(listB),
          );
        }
        const textA = applyNormalizations(partA.body.toString("utf8"), testCase.bodyNormalizations);
        const textB = applyNormalizations(partB.body.toString("utf8"), testCase.bodyNormalizations);
        if (testCase.bodyNormalizations?.length ? textA !== textB : !partA.body.equals(partB.body)) {
          differential(label + " body differs:\n    A=" + textA.slice(0, 400) +
            "\n    B=" + textB.slice(0, 400));
        }
      }
    }
  } else {
    const textA = applyNormalizations(a.body.toString("utf8"), testCase.bodyNormalizations);
    const textB = applyNormalizations(b.body.toString("utf8"), testCase.bodyNormalizations);
    if (testCase.bodyNormalizations?.length ? textA !== textB : !a.body.equals(b.body)) {
      differential("body differs:\n    A=" + textA.slice(0, 400) +
        "\n    B=" + textB.slice(0, 400));
    }
  }
  return diffs;
}

// ---------------------------------------------------------------------------
// Key registry

export function buildKeyRegistry(entries = [], { publicKeyPem = null, cases = [] } = {}) {
  const registry = new Map();
  for (const entry of entries) {
    const pem = entry.publicKeyPem ??
      (entry.publicKeyPath ? readFileSync(entry.publicKeyPath, "utf8") : null);
    if (!entry.appId || !entry.keyid || !pem) {
      throw new Error("key registry entry needs appId, keyid, and publicKeyPem/publicKeyPath");
    }
    if (registry.has(entry.appId + "\n" + entry.keyid)) {
      throw new Error(
        "key registry has duplicate entries for (appId=" + entry.appId +
          ", keyid=" + entry.keyid + ")",
      );
    }
    registry.set(entry.appId + "\n" + entry.keyid, {
      appId: entry.appId,
      keyid: entry.keyid,
      publicKeyPem: pem,
    });
  }
  if (publicKeyPem) {
    // Legacy shorthand: the single key is the app's "main" key. It does not
    // stand in for any other keyid.
    const appIds = new Set();
    for (const testCase of cases) {
      for (const part of testCase.expect?.body?.parts ?? []) {
        if (part.signature?.appId) appIds.add(part.signature.appId);
      }
    }
    for (const appId of appIds) {
      if (!registry.has(appId + "\nmain")) {
        registry.set(appId + "\nmain", { appId, keyid: "main", publicKeyPem });
      }
    }
  }
  return registry;
}

function registryGaps(cases, registry) {
  const gaps = [];
  for (const testCase of cases) {
    for (const part of testCase.expect?.body?.parts ?? []) {
      const signature = part.signature;
      if (!signature?.required) continue;
      if (!registry.has(signature.appId + "\n" + signature.keyid)) {
        gaps.push(
          testCase.id + ": no registry key for (appId=" + signature.appId +
            ", keyid=" + signature.keyid + ")",
        );
      } else if (signature.crossKeyCheck) {
        const others = [...registry.values()].filter(
          (entry) => entry.appId === signature.appId && entry.keyid !== signature.keyid,
        );
        if (others.length === 0) {
          gaps.push(
            testCase.id + ": cross-key check needs a second registered key for appId=" +
              signature.appId,
          );
        }
      }
    }
  }
  return gaps;
}

// Run-over-run fingerprint of one response: status, every non-volatile
// header (name -> ordered values, boundary parameter normalized), and the
// body with ONLY the multipart framing normalized away (parts are hashed
// by name, ordered header list and verbatim body bytes). A boundary string
// appearing inside a part body is body content and changes the fingerprint;
// a header changing between cycles changes it too.
export function responseFingerprint(response) {
  const hash = createHash("sha256");
  hash.update("status:" + response.status + "\n");
  const headers = responseHeaderMap(response);
  for (const name of [...headers.keys()].sort()) {
    hash.update("header:" + name + ":" + JSON.stringify(headers.get(name)) + "\n");
  }
  const contentType = headerValues(response, "content-type")[0] ?? "";
  const { parts, errors } = contentType.toLowerCase().includes("multipart/")
    ? parseMultipartStrict(response.body, contentType)
    : { parts: null, errors: [] };
  if (parts && errors.length === 0) {
    for (const part of parts) {
      hash.update("part:" + JSON.stringify(part.name) + ":" +
        JSON.stringify(part.headers) + ":" + part.body.length + "\n");
      hash.update(part.body);
      hash.update("\n");
    }
  } else {
    hash.update("body:" + response.body.length + "\n");
    hash.update(response.body);
  }
  return hash.digest("hex");
}

// Raw HTTP(S) request: node:http exposes response.rawHeaders (ordered,
// duplicates preserved), which fetch merges away. Redirects are never
// followed; the judge compares the response the target actually sent.
function fetchTarget(baseUrl, testCase, timeoutMs) {
  const url = new URL(testCase.request.path, baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
  const headers = { ...(testCase.request.headers ?? {}) };
  let body;
  if (testCase.request.bodyJson !== undefined) {
    body = Buffer.from(JSON.stringify(testCase.request.bodyJson), "utf8");
    if (!Object.keys(headers).some((name) => name.toLowerCase() === "content-type")) {
      headers["content-type"] = "application/json";
    }
  } else if (testCase.request.body !== undefined) {
    body = Buffer.from(testCase.request.body, "utf8");
  }
  if (body) headers["content-length"] = String(body.length);
  const requestFn = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    let settled = false;
    let deadline;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      fn(value);
    };
    const req = requestFn(url, {
      method: testCase.request.method ?? "GET",
      headers,
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const rawHeaders = [];
        for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
          rawHeaders.push([res.rawHeaders[i], res.rawHeaders[i + 1]]);
        }
        settle(resolve, {
          status: res.statusCode,
          rawHeaders,
          headers: {
            get: (name) => headerValues({ rawHeaders }, name)[0] ?? null,
          },
          body: Buffer.concat(chunks),
        });
      });
      res.on("error", (error) => settle(reject, error));
    });
    // Absolute deadline for the whole request/response exchange. A socket
    // inactivity timeout (req.setTimeout) is not enough: a response that
    // trickles one byte at a time keeps resetting it and can hold the
    // judge far past the configured bound.
    deadline = setTimeout(() => {
      req.destroy(new Error(
        "request exceeded absolute deadline of " + timeoutMs + "ms"));
    }, timeoutMs);
    req.on("error", (error) => settle(reject, error));
    if (body) req.write(body);
    req.end();
  });
}

export async function runBlackbox({
  aUrl,
  bUrl,
  cases,
  keyRegistry = [],
  publicKeyPem = null,
  timeoutMs = 10000,
  // Execution-boundary fixture contract (default): `cases` must be the
  // frozen fixture sequence exactly -- IDs in frozen order, each case's
  // request/assertion fingerprint equal to the frozen case under the
  // declared substitutions. Shape+ID checks alone let a caller replace
  // every case with a health check under the original IDs and pass.
  // testOnlyMutatedCases is the explicit escape for negative controls
  // that intentionally break expectations; it is never set by the CLI or
  // by a judging run, and shape validation still applies.
  testOnlyMutatedCases = false,
  substitutionOverrides = null,
}) {
  if (!aUrl || !bUrl) {
    return {
      status: "not-run",
      reason: "both targets are required (--a/--b or JUDGE_A_URL/JUDGE_B_URL); " +
        "got A=" + (aUrl ?? "<missing>") + " B=" + (bUrl ?? "<missing>"),
      results: [],
    };
  }
  {
    const errors = (cases ?? []).flatMap((testCase) => validateBlackboxCase(testCase));
    if (!testOnlyMutatedCases) {
      errors.push(...validateFrozenBlackboxCases(
        cases, loadRawFixture(),
        substitutionOverrides ?? substitutionOverridesFromEnv()));
    }
    if (errors.length) {
      return {
        status: "not-run",
        reason: "case fixture integrity: " + errors.join("; "),
        results: [],
      };
    }
  }
  const registry = keyRegistry instanceof Map
    ? keyRegistry
    : buildKeyRegistry(keyRegistry, { publicKeyPem, cases });
  const gaps = registryGaps(cases, registry);
  if (gaps.length) {
    return {
      status: "not-run",
      reason: "signature verification cannot run: " + gaps.join("; "),
      results: [],
    };
  }
  const results = [];
  for (const testCase of cases) {
    let responseA;
    let responseB;
    try {
      responseA = await fetchTarget(aUrl, testCase, timeoutMs);
    } catch (error) {
      results.push({ id: testCase.id, status: "unreachable", side: "A", error: String(error.cause ?? error), diffs: [] });
      continue;
    }
    try {
      responseB = await fetchTarget(bUrl, testCase, timeoutMs);
    } catch (error) {
      results.push({ id: testCase.id, status: "unreachable", side: "B", error: String(error.cause ?? error), diffs: [] });
      continue;
    }
    const diffs = compareResponses(testCase, responseA, responseB, registry);
    const diffCounts = { differential: 0, protocol: 0, invariant: 0 };
    for (const diff of diffs) diffCounts[diff.category]++;
    results.push({
      id: testCase.id,
      status: diffs.length ? "diff" : "pass",
      httpStatus: [responseA.status, responseB.status],
      // Response fingerprints per side (status + headers + framing-
      // normalized body): the live judge compares these across repeated
      // runs to require identical results, not just identical verdicts.
      fingerprint: [responseFingerprint(responseA), responseFingerprint(responseB)],
      diffs,
      diffCounts,
    });
  }
  const unreachable = results.filter((r) => r.status === "unreachable").length;
  const diffCases = results.filter((r) => r.status === "diff").length;
  const diffCounts = { differential: 0, protocol: 0, invariant: 0 };
  for (const result of results) {
    for (const category of Object.keys(diffCounts)) {
      diffCounts[category] += result.diffCounts?.[category] ?? 0;
    }
  }
  return {
    status: unreachable ? "unreachable" : diffCases ? "diff" : "pass",
    results,
    summary: {
      total: results.length,
      pass: results.filter((r) => r.status === "pass").length,
      diff: diffCases,
      unreachable,
      diffCounts,
    },
  };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      args[argv[i].slice(2)] = argv[i + 1];
      i++;
    }
  }
  return args;
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const aUrl = args.a ?? process.env.JUDGE_A_URL;
  const bUrl = args.b ?? process.env.JUDGE_B_URL;
  const publicKeyPem = args["public-key"]
    ? readFileSync(args["public-key"], "utf8")
    : process.env.JUDGE_PUBLIC_KEY_PEM ?? null;
  let keyRegistry = [];
  if (args["key-registry"]) {
    const parsed = JSON.parse(readFileSync(args["key-registry"], "utf8"));
    keyRegistry = Array.isArray(parsed) ? parsed : parsed.entries ?? [];
  } else if (process.env.JUDGE_KEY_REGISTRY_JSON) {
    const parsed = JSON.parse(process.env.JUDGE_KEY_REGISTRY_JSON);
    keyRegistry = Array.isArray(parsed) ? parsed : parsed.entries ?? [];
  }
  let cases;
  try {
    cases = loadCases(args.cases);
  } catch (error) {
    console.log("blackbox: NOT RUN - " + error.message);
    process.exit(2);
  }
  const outcome = await runBlackbox({
    aUrl,
    bUrl,
    cases,
    keyRegistry,
    publicKeyPem,
    timeoutMs: args.timeout ? Number(args.timeout) : 10000,
  });
  if (outcome.status === "not-run") {
    console.log("blackbox: NOT RUN - " + outcome.reason);
    console.log("blackbox: " + cases.length + " cases were not executed; this is not a pass.");
    process.exit(2);
  }
  for (const result of outcome.results) {
    if (result.status === "pass") {
      console.log("  PASS " + result.id + " (HTTP " + result.httpStatus[0] + ")");
    } else if (result.status === "unreachable") {
      console.log("  UNREACHABLE " + result.id + " side " + result.side + ": " + result.error);
    } else {
      console.log("  DIFF " + result.id + " (HTTP A=" + result.httpStatus[0] +
        " B=" + result.httpStatus[1] + ") [" +
        Object.entries(result.diffCounts)
          .filter(([, count]) => count > 0)
          .map(([category, count]) => category + "=" + count)
          .join(" ") + "]");
      for (const diff of result.diffs) {
        console.log("    [" + diff.category + "] " + diff.message);
      }
    }
  }
  console.log(
    "blackbox: " + outcome.summary.pass + "/" + outcome.summary.total + " identical, " +
      outcome.summary.diff + " differing, " + outcome.summary.unreachable + " unreachable; " +
      "diffs by category: differential=" + outcome.summary.diffCounts.differential +
      " protocol=" + outcome.summary.diffCounts.protocol +
      " invariant=" + outcome.summary.diffCounts.invariant,
  );
  process.exit(outcome.status === "pass" ? 0 : outcome.status === "diff" ? 1 : 3);
}
