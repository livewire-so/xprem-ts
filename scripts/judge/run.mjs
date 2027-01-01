// Judge entry point: golden vectors against the ported TypeScript
// modules, the reference cross-check, and mutation self-verification.
//
//   node scripts/judge/run.mjs
//   bun  scripts/judge/run.mjs
//
// Exit 0 only when the port passes every golden check that has a port
// counterpart, the reference still passes every check (fixture drift
// guard), and every mutation of the ported subject is detected.
// Excluded checks (shapes with no port counterpart) are listed with
// their reasons and never counted as passes. Black-box differential
// runs are separate (scripts/judge/blackbox.mjs, live.mjs) because
// they need two live targets; property fuzzing and source-level
// mutation are fuzz.mjs / source-mutations.mjs.

import { referenceImpl, runGolden } from "./lib/golden.mjs";
import { runMutations } from "./lib/mutations.mjs";
import { portedImpl } from "./lib/ported.mjs";

let red = false;
for (const impl of [portedImpl(), referenceImpl()]) {
  const golden = await runGolden(impl);
  console.log(
    "golden[" + golden.subject + "]: " + golden.passed + "/" + golden.total +
      " checks passed" +
      (golden.failures.length ? " (" + golden.failures.length + " FAILED)" : "") +
      (golden.excluded.length ? " (" + golden.excluded.length + " excluded, no port counterpart)" : ""),
  );
  for (const failure of golden.failures.slice(0, 20)) {
    console.log("  FAIL [" + failure.suite + "] " + failure.id + ": " + failure.detail);
  }
  if (golden.failures.length > 20) {
    console.log("  ... and " + (golden.failures.length - 20) + " more failures");
  }
  // Exclusions are grouped by reason: the boundary vectors share one.
  const byReason = new Map();
  for (const excluded of golden.excluded) {
    const key = excluded.suite + ": " + excluded.reason;
    byReason.set(key, [...(byReason.get(key) ?? []), excluded.id]);
  }
  for (const [reason, ids] of byReason) {
    console.log("  EXCLUDED [" + reason + "] " + ids.join(", "));
  }
  if (golden.failures.length > 0) red = true;
}

const mutations = await runMutations();
let undetected = 0;
for (const result of mutations) {
  if (result.detected) {
    console.log(
      "mutation " + result.id + ": detected (first: [" +
        result.firstFailure.suite + "] " + result.firstFailure.id + ")",
    );
  } else {
    undetected++;
    console.log("mutation " + result.id + ": NOT DETECTED - judge is blind to: " + result.description);
  }
}
console.log(
  "mutations: " + (mutations.length - undetected) + "/" + mutations.length + " detected",
);

if (red || undetected > 0) {
  console.log("judge: RED");
  process.exit(1);
}
console.log("judge: GREEN");
