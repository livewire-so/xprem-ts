// Judge entry point: golden vectors + mutation self-verification.
//
//   node scripts/judge/run.mjs
//   bun  scripts/judge/run.mjs
//
// Exit 0 only when the reference implementation passes every golden check
// AND every mutation is detected. Black-box differential runs are separate
// (scripts/judge/blackbox.mjs) because they need two live targets.

import { runGolden } from "./lib/golden.mjs";
import { runMutations } from "./lib/mutations.mjs";

const golden = await runGolden();
console.log(
  "golden: " + golden.passed + "/" + golden.total + " checks passed" +
    (golden.failures.length ? " (" + golden.failures.length + " FAILED)" : ""),
);
for (const failure of golden.failures.slice(0, 20)) {
  console.log("  FAIL [" + failure.suite + "] " + failure.id + ": " + failure.detail);
}
if (golden.failures.length > 20) {
  console.log("  ... and " + (golden.failures.length - 20) + " more failures");
}

const mutations = await runMutations();
let undetected = 0;
for (const result of mutations) {
  if (result.detected) {
    console.log(
      "mutation " + result.id + ": detected (" + result.failureCount +
        " golden failures, first: [" + result.firstFailure.suite + "] " +
        result.firstFailure.id + ")",
    );
  } else {
    undetected++;
    console.log("mutation " + result.id + ": NOT DETECTED - judge is blind to: " + result.description);
  }
}
console.log(
  "mutations: " + (mutations.length - undetected) + "/" + mutations.length + " detected",
);

if (golden.failures.length > 0 || undetected > 0) {
  console.log("judge: RED");
  process.exit(1);
}
console.log("judge: GREEN");
