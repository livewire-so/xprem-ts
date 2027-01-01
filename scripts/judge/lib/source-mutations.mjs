// Source-level mutation testing of the port itself.
//
// lib/mutations.mjs wraps the ported implementation and proves the
// golden fixtures pin each rule. This harness goes one level deeper:
// it copies a port source file, applies one textual mutation to the
// copy (separator, comparator, sort direction, cap, hash, ...),
// imports the mutated module, and requires the golden judge or the
// fuzz harness -- pointed at the mutated module -- to go red. A
// mutation that stays green is a blind spot in the judge, and the
// harness fails itself.
//
// The mutated copy lives in a temp directory; its relative imports
// are rewritten to the original files so only the mutated file
// differs. The repo tree is never modified. Each mutation's find
// string must occur exactly once in the current source: if the port
// changes under a mutation, the harness goes red and the mutation
// must be re-aimed, never silently dropped. An unmutated copy of
// each file is run through the same detection first (control), so a
// harness that is red by construction cannot pass.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runGolden } from "./golden.mjs";
import { portedImpl } from "./ported.mjs";
import { runFuzz } from "./fuzz.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// Detection runners. Each receives the imported (possibly mutated)
// module and returns { detected, detail }.
function goldenWith(overrides, suites) {
  return async (mutated) => {
    const base = portedImpl();
    const outcome = await runGolden(
      { ...base, ...overrides(mutated, base) },
      { suites, stopOnFirstFailure: true },
    );
    return {
      detected: outcome.failures.length > 0,
      detail: outcome.failures[0]
        ? "[" + outcome.failures[0].suite + "] " + outcome.failures[0].id
        : "no golden failure",
    };
  };
}

function fuzzWith(moduleKey, section, scale = 0.05) {
  return async (mutated) => {
    const outcome = await runFuzz({
      sections: [section],
      scale,
      modules: { [moduleKey]: mutated },
      stopOnFirstFailure: true,
    });
    return {
      detected: outcome.failures.length > 0,
      detail: outcome.failures[0]
        ? "[" + outcome.failures[0].section + " #" + outcome.failures[0].iteration +
          "] " + outcome.failures[0].detail
        : "no fuzz failure in " + outcome.total + " checks",
    };
  };
}

export const sourceMutations = [
  {
    id: "bucketing-salt-separator",
    file: "internal/rollout/bucketing.ts",
    description: 'hash input separator ":" -> "|"',
    find: 'utf8Bytes(clientId + ":" + salt)',
    replace: 'utf8Bytes(clientId + "|" + salt)',
    detect: goldenWith((m) => ({ bucket: m.bucket, inBucket: m.inBucket }), ["rollout-named"]),
  },
  {
    id: "bucketing-comparator",
    file: "internal/rollout/bucketing.ts",
    description: "inBucket < -> <= (threshold equality admitted)",
    find: "return bucket(clientId, salt) < percentage / 100;",
    replace: "return bucket(clientId, salt) <= percentage / 100;",
    detect: goldenWith((m) => ({ bucket: m.bucket, inBucket: m.inBucket }), ["rollout-named"]),
  },
  {
    id: "bucketing-empty-client",
    file: "internal/rollout/bucketing.ts",
    description: "empty clientId returns 0.0 instead of 1.0",
    find: "return 1.0;",
    replace: "return 0.0;",
    detect: goldenWith((m) => ({ bucket: m.bucket, inBucket: m.inBucket }), ["rollout-named"]),
  },
  {
    id: "bucketing-endianness",
    file: "internal/rollout/bucketing.ts",
    description: "hash word read little-endian instead of big-endian",
    find: "for (let i = 0; i < 8; i++) {",
    replace: "for (let i = 7; i >= 0; i--) {",
    detect: goldenWith((m) => ({ bucket: m.bucket, inBucket: m.inBucket }), ["rollout-named"]),
  },
  {
    id: "bucketing-update-salt-prefix",
    file: "internal/rollout/bucketing.ts",
    description: 'updateSalt prefix "update:" -> "upd:"',
    find: 'return "update:" + appId',
    replace: 'return "upd:" + appId',
    detect: goldenWith((m) => ({ updateSalt: m.updateSalt }), ["rollout-salt"]),
  },
  {
    id: "crypto-signing-hash",
    file: "internal/crypto/crypto.ts",
    description: "RSA signing hash SHA-256 -> SHA-384",
    find: 'const rsaImportAlgorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;',
    replace: 'const rsaImportAlgorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" } as const;',
    detect: goldenWith(
      (m) => ({ sign: (data, pem) => m.signRSASHA256(new Uint8Array(data), pem) }),
      ["signing"],
    ),
  },
  {
    id: "json-html-escape",
    file: "internal/gostd/encoding_json.ts",
    description: "jsonQuote stops escaping < as \\u003c",
    find: 'case "<": out += "\\\\u003c"; continue;',
    replace: 'case "<": out += ch; continue;',
    detect: fuzzWith("json", "json", 0.02),
  },
  {
    id: "json-float-threshold",
    file: "internal/gostd/encoding_json.ts",
    description: "float f/e threshold 1e21 -> 1e20",
    find: ": abs < 1e-6 || abs >= 1e21;",
    replace: ": abs < 1e-6 || abs >= 1e20;",
    detect: fuzzWith("json", "json", 0.02),
  },
  {
    id: "json-map-sort-direction",
    file: "internal/gostd/encoding_json.ts",
    description: "string map keys sort descending instead of ascending",
    find: "const sorted = [...entries].sort((a, b) => stringCompare(a[0], b[0]));",
    replace: "const sorted = [...entries].sort((a, b) => stringCompare(b[0], a[0]));",
    detect: fuzzWith("json", "json", 0.02),
  },
  {
    id: "json-bytes-nil",
    file: "internal/gostd/encoding_json.ts",
    description: "nil []byte encodes as empty string instead of null",
    find: "export function jsonEncodeBytes(\n  value: Uint8Array | null | undefined,\n): string {\n  if (value == null) return \"null\";",
    replace: "export function jsonEncodeBytes(\n  value: Uint8Array | null | undefined,\n): string {\n  if (value == null) return jsonQuote(\"\");",
    detect: fuzzWith("json", "json", 0.02),
  },
  {
    id: "header-dictionary-sort",
    file: "internal/services/header_dictionary.ts",
    description: "dictionary keys render in reverse sorted order",
    find: "const keys = [...this.membersInternal.keys()].sort(stringCompare);",
    replace: "const keys = [...this.membersInternal.keys()].sort((a, b) => stringCompare(b, a));",
    detect: fuzzWith("headerDictionary", "header", 0.05),
  },
  {
    id: "header-dictionary-escape",
    file: "internal/services/header_dictionary.ts",
    description: "structured-string escaping disabled",
    find: "if (rune === '\"' || rune === \"\\\\\") {",
    replace: "if (false) {",
    detect: fuzzWith("headerDictionary", "header", 0.05),
  },
  {
    id: "header-dictionary-bound",
    file: "internal/services/header_dictionary.ts",
    description: "member bound 512 -> 8192 (oversize members kept)",
    find: "export const maxHeaderDictionaryValue = 512;",
    replace: "export const maxHeaderDictionaryValue = 8192;",
    detect: fuzzWith("headerDictionary", "header", 0.02),
  },
  {
    id: "sfv-uppercase-key",
    file: "internal/handlers/manifest_handler.ts",
    description: "SFV keys accept uppercase (RFC 8941 keys are lowercase)",
    find: "if (first === undefined || !/[a-z*]/.test(first)) return null;",
    replace: "if (first === undefined || !/[A-Za-z*]/.test(first)) return null;",
    detect: fuzzWith("manifestHandler", "sfv", 0.02),
  },
  {
    id: "sfv-empty-keyid-fail-open",
    file: "internal/handlers/manifest_handler.ts",
    description: "empty keyid resolves to no signature instead of main",
    find: 'if (typeof keyid === "string" && keyid !== "") {',
    replace: 'if (typeof keyid === "string") {',
    detect: fuzzWith("manifestHandler", "sfv", 0.02),
  },
  {
    id: "failed-ids-cap",
    file: "internal/update/failed_ids.ts",
    description: "failed-id cap 5 -> 50",
    find: "export const maxFailedUpdateIds = 5;",
    replace: "export const maxFailedUpdateIds = 50;",
    detect: fuzzWith("failedIds", "failed-ids", 0.02),
  },
  {
    id: "failed-ids-uuid-case",
    file: "internal/update/failed_ids.ts",
    description: "parseUuid stops folding to canonical lowercase",
    find: "return s.slice(0, 36).toLowerCase();",
    replace: "return s.slice(0, 36);",
    detect: fuzzWith("failedIds", "failed-ids", 0.02),
  },
  {
    id: "branch-pattern-anchor-overlap",
    file: "internal/branch/pattern.ts",
    description: "pattern anchors may overlap (ab*ba matches aba)",
    find: "if (prefix.length + suffix.length > name.length) return false;",
    replace: "if (false) return false;",
    detect: fuzzWith("branchPattern", "pattern", 0.05),
  },
];

// Rewrite relative import/export specifiers to absolute file URLs of
// the original tree, so the mutated copy differs from the port in
// exactly the mutated lines.
function rewriteImports(source, originalPath) {
  const originalDir = dirname(originalPath);
  return source.replace(
    /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(\.{1,2}\/[^"']+)\2/g,
    (match, prefix, quote, specifier) => {
      const target = join(originalDir, specifier);
      return prefix + quote + pathToFileURL(target).href + quote;
    },
  );
}

async function importVariant(workDir, mutation, variant) {
  const originalPath = join(repoRoot, mutation.file);
  const source = readFileSync(originalPath, "utf8");
  let mutated = source;
  if (variant === "mutated") {
    const occurrences = source.split(mutation.find).length - 1;
    if (occurrences !== 1) {
      throw new Error(
        "mutation " + mutation.id + ": find string occurs " + occurrences +
          " times in " + mutation.file + " (expected exactly 1); re-aim the mutation",
      );
    }
    mutated = source.replace(mutation.find, mutation.replace);
    if (mutated === source) {
      throw new Error("mutation " + mutation.id + ": replacement is a no-op");
    }
  }
  const fileName = mutation.id + "-" + variant + ".ts";
  const variantPath = join(workDir, fileName);
  writeFileSync(variantPath, rewriteImports(mutated, originalPath));
  return import(pathToFileURL(variantPath).href);
}

export async function runSourceMutations() {
  const workDir = mkdtempSync(join(tmpdir(), "judge-source-mutations-"));
  const results = [];
  try {
    for (const mutation of sourceMutations) {
      // Control: the unmutated copy must stay green under the same
      // detection, or detection proves nothing.
      const controlModule = await importVariant(workDir, mutation, "control");
      const control = await mutation.detect(controlModule);
      const mutatedModule = await importVariant(workDir, mutation, "mutated");
      const outcome = await mutation.detect(mutatedModule);
      results.push({
        id: mutation.id,
        file: mutation.file,
        description: mutation.description,
        // Detected only counts when the control stayed green.
        detected: outcome.detected && !control.detected,
        controlDetected: control.detected,
        detail: outcome.detail,
        controlDetail: control.detail,
      });
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
  return results;
}
