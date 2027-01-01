// Prepare an upstream synchronization PR without any AI/human in the loop.
//
// Runs the read-only detector (upstream-diff.mjs) for the range
// last-synchronized..upstream-HEAD and, when new commits exist:
//   - writes the detector report to --report-out (committed on the sync
//     branch so reviewers see impact analysis without re-running anything);
//   - appends draft SYNC_LEDGER.tsv rows (decision "pending") for commits
//     not already recorded — a human replaces "pending" with
//     applied/skipped/rejected during classification, before merge;
//   - writes a PR body to --body-out (commit list, security/SQL/ee flags,
//     manual porting checklist).
// When nothing is new it writes nothing and reports changed=false.
//
// This script never moves the pin, the last-synchronized commit, or the
// upstream mirror branch: those move only when the sync PR merges
// (docs/porting/upstream-sync.md). The PR it feeds is a draft on purpose.
//
// Usage:
//   node scripts/porting/prepare-upstream-sync.mjs --to <ref>
//        [--from <sha>] [--report-out <file>] [--body-out <file>]
//        [--root <repo-root>]
// Exit code: 0 on success (changed or not), 1 on error. Machine-readable
// outputs go to stdout as key=value lines and to $GITHUB_OUTPUT when set.

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
function opt(name, fallback = null) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
}
const root = opt("--root", join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
const to = opt("--to", "origin/upstream");
const reportOut = opt("--report-out");
const bodyOut = opt("--body-out");

function pinFromUpstreamMd() {
  const text = readFileSync(join(root, "UPSTREAM.md"), "utf8");
  const m = text.match(/Last synchronized upstream commit:\s*`([0-9a-f]{40})`/);
  if (!m) throw new Error("UPSTREAM.md: last synchronized commit not found");
  return m[1];
}
const from = opt("--from", pinFromUpstreamMd());

const detector = join(dirname(fileURLToPath(import.meta.url)), "upstream-diff.mjs");
function detect(format) {
  const r = spawnSync(
    "node",
    [detector, "--root", root, "--from", from, "--to", to, "--format", format],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (r.status !== 0 && r.status !== 2) {
    throw new Error(`upstream-diff (${format}) failed: ${r.stderr?.trim() || r.stdout?.trim()}`);
  }
  return r.stdout;
}

const report = JSON.parse(detect("json"));
const changed = report.newCommits > 0;
const sqlFiles = report.files.filter(
  (f) => !f.ee && (f.path.endsWith(".sql") || f.path.includes("/migrations/")),
);
const outputs = {
  changed: String(changed),
  from: report.from,
  to: report.to,
  from_short: report.from.slice(0, 7),
  to_short: report.to.slice(0, 7),
  new_commits: String(report.newCommits),
  security_commits: String(report.securityCommits.length),
  changed_files: String(report.changedFiles),
  ee_changed_files: String(report.eeChangedFiles),
  sql_changed_files: String(sqlFiles.length),
};

if (changed) {
  if (reportOut) writeFileSync(resolve(root, reportOut), detect("md"));

  // Draft ledger rows, oldest first (detector lists newest first), skipping
  // commits already recorded under any decision.
  const ledgerPath = join(root, "SYNC_LEDGER.tsv");
  const ledger = existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8") : "";
  const recorded = new Set(
    ledger.split("\n").slice(1).map((l) => l.split("\t")[0]).filter(Boolean),
  );
  const draftRows = [...report.commits].reverse()
    .filter((c) => !recorded.has(c.sha))
    .map((c) => [
      c.sha,
      "pending",
      `draft: awaiting classification (auto-generated)${c.security ? "; security-flagged" : ""}`,
      "",
    ].join("\t"));
  if (draftRows.length) {
    appendFileSync(ledgerPath, (ledger.endsWith("\n") || !ledger ? "" : "\n") + draftRows.join("\n") + "\n");
  }

  if (bodyOut) {
    const L = [];
    L.push("Automated upstream check (no AI involved): new commits landed on");
    L.push("`mercuretechnologies/xprem` main since the last synchronized commit.");
    L.push("");
    L.push("> **Draft — do not merge as-is.** The pin, the last-synchronized");
    L.push("> commit, and the `upstream` mirror branch move only after the");
    L.push("> porting below is done and this PR is marked ready and approved.");
    L.push("");
    L.push(`- From (last synchronized): \`${report.from}\``);
    L.push(`- To (upstream HEAD): \`${report.to}\``);
    L.push(`- New commits: ${report.newCommits} (security-flagged: ${report.securityCommits.length})`);
    L.push(`- Changed files: ${report.changedFiles} (ee: ${report.eeChangedFiles}, must-apply candidates: ${report.mustApplyCandidates}, SQL/migration: ${sqlFiles.length})`);
    if (reportOut) L.push(`- Impact report: \`${reportOut}\` (committed on this branch)`);
    L.push("", "## Commits", "");
    for (const c of report.commits) {
      L.push(`- \`${c.sha.slice(0, 7)}\` ${c.date.slice(0, 10)} ${c.subject}${c.security ? " **[security-flagged]**" : ""}`);
    }
    if (sqlFiles.length) {
      L.push("", "## SQL / migration changes — stop condition", "");
      L.push("Schema, migrations, and SQL text stay identical to upstream");
      L.push("(UPSTREAM.md rule 6). Assess schema-compatibility level and");
      L.push("migration order before applying anything:", "");
      for (const f of sqlFiles) L.push(`- \`${f.path}\``);
    }
    if (report.eeChangedFiles > 0) {
      L.push("", "## ee/ changes — clean-room boundary", "");
      L.push("ee contents were not read (paths/statistics only in the report).");
      L.push("Default decision is excluded; check only whether MIT code newly");
      L.push("depends on an ee interface (fallback-review signal).");
    }
    L.push("", "## Manual porting checklist", "");
    L.push("- [ ] Classify every commit (protocol/schema/bucketing/signing/security = must apply; eoas/dashboard = selective; ee = excluded; refactor = may skip)");
    L.push("- [ ] Replace each `pending` row in `SYNC_LEDGER.tsv` with applied/skipped/rejected + reason (security commits say so explicitly)");
    L.push("- [ ] Translate affected functions, call sites, SQL, and tests — not whole modules");
    L.push("- [ ] Resolve every \"Manual review required\" item in the impact report");
    L.push("- [ ] Gates green: typecheck, ported tests, differential judge, golden vectors (protocol/security: three-way Go-old/Go-new/TS comparison)");
    L.push("- [ ] Update \"Last synchronized upstream commit\" in `UPSTREAM.md`; regenerate `MAPPING.tsv` if files moved");
    L.push("- [ ] After merge: fast-forward the `upstream` mirror branch to the new synchronized commit");
    L.push("- [ ] Note: PRs opened with `GITHUB_TOKEN` do not trigger CI. Push a commit (or close/reopen) to run checks before requesting review");
    L.push("");
    writeFileSync(resolve(root, bodyOut), L.join("\n"));
  }
}

const lines = Object.entries(outputs).map(([k, v]) => `${k}=${v}`);
process.stdout.write(lines.join("\n") + "\n");
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines.join("\n") + "\n");
