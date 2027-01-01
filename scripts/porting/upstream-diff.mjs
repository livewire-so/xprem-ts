// Upstream diff detector for the Go -> TypeScript port.
//
// Compares the pinned / last-synchronized upstream commit against a newer
// upstream ref (default: origin/upstream) and reports, deterministically:
//   - new upstream commits, with security-relevant subjects flagged;
//   - changed files mapped through MAPPING.tsv to TS counterparts + status;
//   - impact expansion: changed Go functions (hunk context + declarations),
//     TS call sites referencing those symbols, sibling/referencing tests,
//     and SQL/migration/generated-code neighbours;
//   - a first-pass classification per UPSTREAM.md synchronization rules;
//   - manual-review items for anything the script cannot decide.
//
// Clean-room boundary: ee/ paths are reported by path and diff statistics
// only. This script never requests patch content for an ee path (the patch
// pass excludes every ee segment via pathspec), never reads ee files from
// the working tree, and flags ee changes with a boundary warning.
//
// Usage:
//   node scripts/porting/upstream-diff.mjs [--from <sha>] [--to <ref>]
//        [--format md|json] [--out <file>] [--root <repo-root>]
//        [--max-callers <n>]  cap the TS reference list shown per symbol
//                             (default 20; the total and a truncation
//                             marker are always shown, and truncated,
//                             generic, unknown-acronym, or zero-reference
//                             symbols are flagged for manual review)
//
// Defaults: --from is "Last synchronized upstream commit" in UPSTREAM.md,
// --to is origin/upstream (falling back to the local upstream branch).
// Exit code: 0 when there is nothing to synchronize, 2 when changes exist
// (so CI canaries can fail loudly), 1 on error. The script is read-only:
// it never fetches, commits, or edits ledgers.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
function opt(name, fallback = null) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
}
const root = opt("--root", join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
const format = opt("--format", "md");
const outPath = opt("--out");

function git(argv, { allowFail = false } = {}) {
  try {
    return execFileSync("git", argv, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    if (allowFail) return "";
    throw new Error(`git ${argv.join(" ")} failed: ${err.stderr?.toString().trim() || err.message}`);
  }
}
const isEe = (p) => p.split("/").includes("ee");

// --- resolve range -----------------------------------------------------------
function pinFromUpstreamMd() {
  const text = readFileSync(join(root, "UPSTREAM.md"), "utf8");
  const m = text.match(/Last synchronized upstream commit:\s*`([0-9a-f]{40})`/);
  if (!m) throw new Error("UPSTREAM.md: last synchronized commit not found");
  return m[1];
}
const from = opt("--from", pinFromUpstreamMd());
let to = opt("--to");
if (!to) {
  to = git(["rev-parse", "--verify", "--quiet", "origin/upstream"], { allowFail: true }).trim()
    ? "origin/upstream"
    : "upstream";
}
const fromSha = git(["rev-parse", "--verify", `${from}^{commit}`]).trim();
const toSha = git(["rev-parse", "--verify", `${to}^{commit}`]).trim();

// --- mapping -----------------------------------------------------------------
const mapping = new Map(); // go_path -> row
{
  const lines = readFileSync(join(root, "MAPPING.tsv"), "utf8").trimEnd().split("\n");
  const header = lines[0].split("\t");
  for (const line of lines.slice(1)) {
    const cells = line.split("\t");
    const row = Object.fromEntries(header.map((h, i) => [h, cells[i] ?? ""]));
    // ts-only (port-only) rows have no upstream path; they never match a
    // changed upstream file and must not shadow each other under "".
    if (row.go_path) mapping.set(row.go_path, row);
  }
}

// --- commits -----------------------------------------------------------------
const SECURITY_RE =
  /\b(security|cve-\d|vulnerab\w*|auth\w*|token|signing|signature|secret|password|credential|permission|access control|xss|csrf|injection|ssrf|timing attack|constant[- ]time)\b/i;
const commits = git(["log", "--reverse", "--format=%H%x09%cI%x09%s", `${fromSha}..${toSha}`])
  .split("\n").filter(Boolean)
  .map((line) => {
    const [sha, date, ...rest] = line.split("\t");
    const subject = rest.join("\t");
    return { sha, date, subject, security: SECURITY_RE.test(subject) };
  });

// --- changed files (name-status + numstat: metadata only, ee-safe) -----------
const nameStatus = git(["diff", "--name-status", "-M", `${fromSha}..${toSha}`])
  .split("\n").filter(Boolean)
  .map((line) => {
    const parts = line.split("\t");
    const code = parts[0];
    if (code.startsWith("R") || code.startsWith("C")) {
      return { code: code[0], score: code.slice(1), oldPath: parts[1], path: parts[2] };
    }
    return { code, oldPath: null, path: parts[1] };
  });
const numstat = new Map();
for (const line of git(["diff", "--numstat", "-M", `${fromSha}..${toSha}`]).split("\n").filter(Boolean)) {
  const [added, deleted, ...rest] = line.split("\t");
  // Rename rows look like "old => new" or "dir/{old => new}/file".
  let path = rest.join("\t");
  const brace = path.match(/^(.*)\{(.*) => (.*)\}(.*)$/);
  if (brace) path = `${brace[1]}${brace[3]}${brace[4]}`.replace("//", "/");
  else if (path.includes(" => ")) path = path.split(" => ")[1];
  numstat.set(path, { added, deleted });
}

// --- changed functions (patch pass, ee paths excluded by pathspec) -----------
const functionsByFile = new Map(); // path -> Set(symbol)
if (nameStatus.some((f) => !isEe(f.path) && f.path.endsWith(".go"))) {
  const patch = git([
    "diff", "-M", "--unified=0", `${fromSha}..${toSha}`, "--",
    "*.go", ":(exclude)ee/**", ":(exclude)**/ee/**",
  ]);
  let current = null;
  // path -> Map(symbol -> receiver type name or null). The receiver is
  // kept because a method lifted out of its class gains a receiver-type
  // prefix in TS (PORTING.md section 1 collision form (d)).
  const add = (sym, receiver = null) => {
    if (!current || !sym) return;
    if (!functionsByFile.has(current)) functionsByFile.set(current, new Map());
    const bySymbol = functionsByFile.get(current);
    if (!bySymbol.has(sym) || (receiver && !bySymbol.get(sym))) {
      bySymbol.set(sym, receiver);
    }
  };
  const FUNC_RE =
    /func\s+(?:\(\s*\w*\s*\*?([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\s*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++ b/")) { current = line.slice(6); continue; }
    if (line.startsWith("+++ /dev/null")) { current = null; continue; }
    const hunk = line.match(/^@@[^@]*@@\s*(.*)$/);
    if (hunk) {
      const ctx = hunk[1].match(FUNC_RE);
      if (ctx) add(ctx[2], ctx[1] ?? null);
      continue;
    }
    if (/^[+-]/.test(line) && !/^[+-]{3}/.test(line)) {
      const decl = line.slice(1).match(new RegExp(`^${FUNC_RE.source}`));
      if (decl) add(decl[2], decl[1] ?? null);
    }
  }
}

// --- TS tree index for caller / test expansion (ee never read) ---------------
const tsFiles = git(["ls-files", "--cached", "--others", "--exclude-standard"])
  .split("\n").filter((p) => p && /\.(ts|tsx)$/.test(p) && !isEe(p));
const tsContent = new Map();
for (const p of tsFiles) {
  try { tsContent.set(p, readFileSync(join(root, p), "utf8")); } catch { /* deleted in tree */ }
}
const MAX_CALLERS = Math.max(1, Number.parseInt(opt("--max-callers", "20"), 10) || 20);

// --- Go symbol -> TS name variants (PORTING.md section 1) --------------------
// The mechanical rename lowercases the leading word/acronym run and
// camelizes acronyms everywhere in the name via a closed table
// (UserID -> userId, URLValue -> urlValue, GetDBURL -> getDbUrl,
// HTTPClient -> httpClient, ID -> id). Searching only for the Go name
// and its first-letter-lowercased form silently misses every one of
// those call sites, so caller expansion derives the full variant set:
// the Go name itself (types keep PascalCase), the mechanical camelCase
// form, its collision-resolution forms (Internal suffix, receiver-type
// prefix for lifted methods), and -- for acronyms outside the closed
// table, which PORTING.md requires to be recorded renames -- both
// plausible spellings plus a manual-review flag.
const CAMELIZED_ACRONYMS = {
  ID: "Id", URL: "Url", UUID: "Uuid", IP: "Ip", DB: "Db", HTTP: "Http",
  JSON: "Json", API: "Api", SQL: "Sql", TLS: "Tls", MCP: "Mcp",
};
// Algorithm/format acronyms stay uppercase inside a name (signRSASHA256,
// parseRSAPrivateKeyPEM, immutableCacheTTLSeconds); leading, they
// lowercase as one word like any leading run (PEMBlock -> pemBlock).
const KEEP_UPPER_ACRONYMS = new Set(["RSA", "PEM", "SHA256", "TTL"]);
const KNOWN_ACRONYMS = [...Object.keys(CAMELIZED_ACRONYMS), ...KEEP_UPPER_ACRONYMS]
  .sort((a, b) => b.length - a.length);

function splitAcronymRun(run) {
  const tokens = [];
  let rest = run;
  let unknown = false;
  while (rest) {
    const hit = KNOWN_ACRONYMS.find((a) => rest.startsWith(a));
    if (hit) { tokens.push(hit); rest = rest.slice(hit.length); continue; }
    let i = 1;
    while (i < rest.length && !KNOWN_ACRONYMS.some((a) => rest.startsWith(a, i))) i++;
    tokens.push(rest.slice(0, i));
    unknown = true;
    rest = rest.slice(i);
  }
  return { tokens, unknown };
}

function tokenizeSymbol(symbol) {
  const raw = symbol.match(
    /[A-Z]+(?=[A-Z][a-z])|[A-Z][a-z0-9]*|[a-z][a-z0-9]*|[A-Z]+[0-9]*|[0-9]+/g,
  ) ?? [symbol];
  // Merge consecutive single uppercase letters (and trailing digits)
  // into one acronym run: GetDBURL tokenizes as Get D B U R L, and the
  // run DBURL must split via the table into DB + URL.
  const merged = [];
  for (const t of raw) {
    const prev = merged[merged.length - 1];
    const runPart = /^[A-Z]$/.test(t) || /^[0-9]+$/.test(t);
    if (prev?.run && runPart) { prev.text += t; continue; }
    merged.push({ text: t, run: /^[A-Z]$/.test(t) || /^[A-Z][A-Z0-9]+$/.test(t) });
  }
  const tokens = [];
  let unknown = false;
  for (const part of merged) {
    if (part.run && part.text.length >= 2) {
      const split = splitAcronymRun(part.text);
      tokens.push(...split.tokens);
      unknown ||= split.unknown;
    } else {
      tokens.push(part.text);
    }
  }
  return { tokens, unknown };
}

function mechanicalName(tokens, { titleUnknown = false } = {}) {
  return tokens.map((t, i) => {
    if (i === 0) return t.toLowerCase();
    // Recorded exception: a final UUID stays UUID (convertSHA256HashToUUID,
    // toPgUUID); non-final UUID follows the table.
    if (t === "UUID" && i === tokens.length - 1) return "UUID";
    if (CAMELIZED_ACRONYMS[t]) return CAMELIZED_ACRONYMS[t];
    if (KEEP_UPPER_ACRONYMS.has(t)) return t;
    if (/^[A-Z][A-Z0-9]+$/.test(t)) {
      return titleUnknown ? t[0] + t.slice(1).toLowerCase() : t;
    }
    return t;
  }).join("");
}

function tsVariants(symbol, receiver = null) {
  const variants = new Set([symbol, symbol[0].toLowerCase() + symbol.slice(1)]);
  let unknown = false;
  let mechanical;
  if (symbol.includes("_")) {
    // SCREAMING_SNAKE constants and snake_case names: MAX_RETRIES ->
    // maxRetries. The verbatim and fully-lowercased forms stay in the set.
    const parts = symbol.split("_").filter(Boolean);
    mechanical = parts.map((part, i) => {
      const { tokens, unknown: u } = tokenizeSymbol(part);
      unknown ||= u;
      const name = mechanicalName(tokens);
      return i === 0 ? name : name[0].toUpperCase() + name.slice(1);
    }).join("");
    variants.add(symbol.toLowerCase());
  } else {
    const { tokens, unknown: u } = tokenizeSymbol(symbol);
    unknown = u;
    mechanical = mechanicalName(tokens);
    if (unknown) variants.add(mechanicalName(tokens, { titleUnknown: true }));
    // Single-letter leading token (OAuth -> oAuth / oauth): search both.
    if (tokens.length > 1 && tokens[0].length === 1) {
      variants.add(tokens[0].toLowerCase() + tokens[1].toLowerCase() +
        mechanicalName(["x", ...tokens.slice(2)]).slice(1));
    }
  }
  variants.add(mechanical);
  // Collision form (a)/(b): the unexported/field side gains Internal.
  variants.add(`${mechanical}Internal`);
  if (receiver) {
    // Collision form (d): a lifted method gains its receiver-type prefix
    // (Cache.Config -> cacheConfig).
    const recv = mechanicalName(tokenizeSymbol(receiver).tokens);
    variants.add(recv + mechanical[0].toUpperCase() + mechanical.slice(1));
  }
  return { variants: [...variants], mechanical, unknown };
}

// Names whose TS form is too generic for reference search to mean
// anything (id, name, close, ...): expansion is capped like any other
// symbol, but the result is always flagged low-precision/manual.
const GENERIC_TS_NAMES = new Set([
  "id", "ip", "db", "name", "type", "error", "string", "value", "result",
  "data", "config", "options", "close", "open", "read", "write", "get",
  "set", "add", "remove", "update", "delete", "create", "list", "parse",
  "format", "valid", "check", "run", "start", "stop", "init", "main",
  "test", "handle", "handler",
]);

function referencesOf(symbol, receiver = null) {
  const { variants, mechanical, unknown } = tsVariants(symbol, receiver);
  const patterns = variants.map((v) => new RegExp(`\\b${v}\\b`));
  const hits = [];
  for (const [path, content] of tsContent) {
    if (patterns.some((re) => re.test(content))) hits.push(path);
  }
  hits.sort();
  return {
    variants, mechanical, unknown,
    generic: mechanical.length <= 2 || GENERIC_TS_NAMES.has(mechanical),
    hits,
  };
}

// --- classification (UPSTREAM.md rules, first pass only) ---------------------
const MUST_PATH_RE =
  /(^|\/)(crypto|keyStore|bucket|bucketmigration|bucketmigrations|signing|auth|oauth)(\/|$)|manifest|protocol|rollout|migrations?\//i;
function classify(path) {
  if (isEe(path)) return "excluded (ee)";
  if (/\.sql$/.test(path) || /(^|\/)migrations?\//.test(path)) return "must-apply candidate (schema/SQL)";
  if (MUST_PATH_RE.test(path) || SECURITY_RE.test(path)) return "must-apply candidate (protocol/signing/security)";
  if (/(^|\/)dashboard(\/|$)|(^|\/)apps\//.test(path)) return "selective (dashboard/eoas)";
  if (/\.(md|yml|yaml|json|toml)$/.test(path) && !/config/.test(path)) return "manual (docs/config)";
  return "manual (classify per commit)";
}

// --- assemble per-file impact -------------------------------------------------
const manual = [];
const files = nameStatus.map((f) => {
  const row = mapping.get(f.oldPath ?? f.path) ?? mapping.get(f.path) ?? null;
  const stats = numstat.get(f.path) ?? { added: "?", deleted: "?" };
  const entry = {
    ...f, ...stats,
    ee: isEe(f.path) || (f.oldPath ? isEe(f.oldPath) : false),
    tsPath: row?.ts_path || null,
    status: row?.status || "unmapped",
    license: row?.license || null,
    divergence: row?.divergence || "",
    classification: classify(f.path),
    functions: [], callers: {}, callerInfo: {}, tests: [], sqlNeighbours: [],
  };
  if (entry.ee) return entry; // path + statistics only, by design

  if (!row) manual.push(`${f.path}: no MAPPING.tsv row (new/renamed file?) — fingerprint-anchor check required before adding a row`);
  if (f.code === "R") manual.push(`${f.oldPath} -> ${f.path}: rename — verify mapping row moves with it, do not orphan the TS counterpart`);
  if (f.code === "D" && row?.ts_path) manual.push(`${f.path}: deleted upstream but TS counterpart ${row.ts_path} exists — decide removal vs divergence`);
  if (entry.divergence) manual.push(`${f.path}: recorded divergence ("${entry.divergence.slice(0, 80)}…") — re-check the intentional difference still holds`);
  if (row?.status === "generated") manual.push(`${f.path}: generated counterpart ${row.ts_path} — regenerate, never hand-edit`);
  if (/\.sql$/.test(f.path)) {
    manual.push(`${f.path}: SQL/schema change — stop condition per UPSTREAM.md rule 6; assess schema-compatibility and migration order before applying`);
    entry.sqlNeighbours = [...mapping.keys()].filter(
      (p) => p !== f.path && (/\.sql$/.test(p) || p.includes("/pgdb/")) &&
        p.split("/").slice(0, 3).join("/") === f.path.split("/").slice(0, 3).join("/"),
    ).sort();
  }
  const fullHitsBySymbol = {};
  if (f.path.endsWith(".go") && !f.path.endsWith("_test.go")) {
    const bySymbol = functionsByFile.get(f.path) ?? new Map();
    entry.functions = [...bySymbol.keys()].sort();
    if (entry.functions.length === 0 && f.code === "M") {
      manual.push(`${f.path}: no changed function detected (package-level/types/constants?) — manual impact review`);
    }
    for (const sym of entry.functions) {
      const ref = referencesOf(sym, bySymbol.get(sym));
      const external = ref.hits.filter((p) => p !== entry.tsPath);
      const inCounterpart = entry.tsPath ? ref.hits.includes(entry.tsPath) : false;
      fullHitsBySymbol[sym] = external;
      // False-positive control: the shown list is capped, but the total,
      // the truncation, and every reason the expansion may be imprecise
      // are recorded -- never silently dropped.
      const shown = external.slice(0, MAX_CALLERS);
      const reasons = [];
      if (external.length > MAX_CALLERS) {
        reasons.push(`truncated: ${external.length} TS references, showing first ${MAX_CALLERS}`);
        manual.push(`${f.path}: symbol ${sym} has ${external.length} TS references (>${MAX_CALLERS}) — caller list truncated to ${MAX_CALLERS}, review manually`);
      }
      if (ref.generic) {
        reasons.push(`generic TS name "${ref.mechanical}": reference list is low-precision`);
        manual.push(`${f.path}: symbol ${sym} maps to generic TS name "${ref.mechanical}" — caller expansion is low-precision, review manually`);
      }
      if (ref.unknown) {
        reasons.push("acronym outside the PORTING.md section 1 table: searched spelling variants, verify the recorded rename");
        manual.push(`${f.path}: symbol ${sym} contains an acronym outside the PORTING.md section 1 table — searched variants ${ref.variants.join(", ")}; verify the recorded rename manually`);
      }
      if (external.length === 0 && !inCounterpart) {
        reasons.push("no TS references found for any searched variant");
        manual.push(`${f.path}: symbol ${sym}: no TS references found (searched variants ${ref.variants.join(", ")}) — renamed, removed, or not yet ported; manual impact review`);
      }
      entry.callers[sym] = shown;
      entry.callerInfo[sym] = {
        variants: ref.variants,
        mechanical: ref.mechanical,
        total: external.length,
        shown: shown.length,
        truncated: external.length > MAX_CALLERS,
        generic: ref.generic,
        unknownAcronym: ref.unknown,
        counterpartOnly: external.length === 0 && inCounterpart,
        manual: reasons.length > 0,
        reasons,
      };
    }
  }
  // Tests: sibling test counterpart + any TS test referencing changed
  // symbols. Test discovery uses the full (untruncated) hit list so the
  // caller-list cap cannot silently drop related tests.
  const testSet = new Set();
  if (entry.tsPath) {
    // Consolidated test rows point ts_path at the suite itself.
    if (/\.test\.tsx?$/.test(entry.tsPath) && tsContent.has(entry.tsPath)) {
      testSet.add(entry.tsPath);
    }
    const sibling = entry.tsPath.replace(/\.ts$/, ".test.ts");
    if (tsContent.has(sibling)) testSet.add(sibling);
  }
  for (const hits of Object.values(fullHitsBySymbol)) {
    for (const p of hits) if (/\.test\.tsx?$/.test(p)) testSet.add(p);
  }
  entry.tests = [...testSet].sort();
  return entry;
});

const eeFiles = files.filter((f) => f.ee);
const mitFiles = files.filter((f) => !f.ee);
if (eeFiles.length > 0) {
  manual.push("ee/ changes present: contents were not read. Check only whether MIT code newly depends on an ee interface (fallback-review signal); otherwise record as excluded in SYNC_LEDGER.tsv");
}
const securityCommits = commits.filter((c) => c.security);
const mustApply = mitFiles.filter((f) => f.classification.startsWith("must-apply"));

const report = {
  from: fromSha, to: toSha, toRef: to,
  newCommits: commits.length,
  securityCommits: securityCommits.map((c) => c.sha),
  changedFiles: files.length,
  eeChangedFiles: eeFiles.length,
  mustApplyCandidates: mustApply.length,
  commits, files, manualReview: manual,
};

// --- render -------------------------------------------------------------------
function renderMd() {
  const L = [];
  L.push(`# Upstream diff: ${fromSha.slice(0, 7)}..${toSha.slice(0, 7)} (${to})`, "");
  L.push(`- From (last synchronized): \`${fromSha}\``);
  L.push(`- To (${to}): \`${toSha}\``);
  L.push(`- New commits: ${commits.length} (security-flagged: ${securityCommits.length})`);
  L.push(`- Changed files: ${files.length} (ee: ${eeFiles.length}, non-ee: ${mitFiles.length}, must-apply candidates: ${mustApply.length})`, "");
  if (commits.length === 0) {
    L.push("No upstream changes since the pin. Nothing to synchronize.", "");
    return L.join("\n");
  }
  L.push("## Commits", "");
  for (const c of commits) L.push(`- \`${c.sha.slice(0, 7)}\` ${c.date.slice(0, 10)} ${c.subject}${c.security ? " **[security-flagged]**" : ""}`);
  L.push("", "## Changed files (non-ee)", "");
  L.push("| change | upstream path | +/− | TS counterpart | status | classification |", "|---|---|---|---|---|---|");
  for (const f of mitFiles) {
    const shown = f.oldPath ? `${f.oldPath} → ${f.path}` : f.path;
    L.push(`| ${f.code} | \`${shown}\` | ${f.added}/${f.deleted} | ${f.tsPath ? `\`${f.tsPath}\`` : "—"} | ${f.status} | ${f.classification} |`);
  }
  L.push("", "## Impact expansion", "");
  let anyImpact = false;
  for (const f of mitFiles) {
    if (!f.functions.length && !f.tests.length && !f.sqlNeighbours.length) continue;
    anyImpact = true;
    L.push(`### \`${f.path}\``);
    if (f.functions.length) L.push(`- Changed functions: ${f.functions.map((s) => `\`${s}\``).join(", ")}`);
    for (const [sym, hits] of Object.entries(f.callers)) {
      const info = f.callerInfo[sym];
      const flag = info?.manual ? " **[manual review]**" : "";
      if (hits.length) {
        const truncation = info?.truncated
          ? `, … (+${info.total - info.shown} more, total ${info.total} — truncated)`
          : "";
        L.push(`- TS references to \`${sym}\` (as \`${info.mechanical}\`): ${hits.map((p) => `\`${p}\``).join(", ")}${truncation}${flag}`);
      } else if (info?.counterpartOnly) {
        L.push(`- TS references to \`${sym}\` (as \`${info.mechanical}\`): only in the TS counterpart${flag}`);
      } else if (info) {
        L.push(`- TS references to \`${sym}\`: none found (searched variants ${info.variants.map((v) => `\`${v}\``).join(", ")})${flag}`);
      }
    }
    if (f.tests.length) L.push(`- Related tests: ${f.tests.map((p) => `\`${p}\``).join(", ")}`);
    if (f.sqlNeighbours.length) L.push(`- SQL/generated neighbours: ${f.sqlNeighbours.map((p) => `\`${p}\``).join(", ")}`);
    L.push("");
  }
  if (!anyImpact) L.push("(no function/test/SQL expansion detected — see manual review)", "");
  if (eeFiles.length) {
    L.push("## ee/ changes — clean-room boundary", "");
    L.push("> WARNING: ee source is commercial-licensed. Only paths and diff statistics are shown; contents were not read and must not be given to implementers, reviewers, or search indexes. Record as excluded unless MIT code newly depends on an ee interface (fallback-review signal).", "");
    L.push("| change | ee path | +/− |", "|---|---|---|");
    for (const f of eeFiles) L.push(`| ${f.code} | \`${f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}\` | ${f.added}/${f.deleted} |`);
    L.push("");
  }
  L.push("## Manual review required", "");
  if (manual.length) for (const m of manual) L.push(`- ${m}`);
  else L.push("- (none)");
  L.push("");
  return L.join("\n");
}

const rendered = format === "json" ? JSON.stringify(report, null, 2) + "\n" : renderMd();
if (outPath) writeFileSync(outPath, rendered);
else process.stdout.write(rendered);
process.exit(commits.length === 0 && files.length === 0 ? 0 : 2);
