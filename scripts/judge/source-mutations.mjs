// Source-level mutation entry point: mutate copies of port source
// files and require the judge/fuzz harness to go red on each one,
// with an unmutated-copy control staying green.
//
//   node scripts/judge/source-mutations.mjs
//   bun  scripts/judge/source-mutations.mjs
//
// Exit 0 only when every mutation is detected and every control is
// green. A mutation whose find string no longer occurs exactly once
// is a harness failure (exit 1), never a silent skip.

import { runSourceMutations } from "./lib/source-mutations.mjs";

let results;
try {
  results = await runSourceMutations();
} catch (error) {
  console.log("source-mutations: RED - " + error.message);
  process.exit(1);
}

const brief = (text) => (text.length > 200 ? text.slice(0, 200) + "..." : text);

let undetected = 0;
for (const result of results) {
  if (result.detected) {
    console.log(
      "source-mutation " + result.id + " (" + result.file + "): detected (" +
        brief(result.detail) + ")",
    );
  } else {
    undetected++;
    console.log(
      "source-mutation " + result.id + " (" + result.file + "): NOT DETECTED - " +
        result.description + " [" + brief(result.detail) + "]" +
        (result.controlDetected
          ? " (control also red: " + brief(result.controlDetail) + ")"
          : ""),
    );
  }
}
console.log(
  "source-mutations: " + (results.length - undetected) + "/" + results.length + " detected",
);
if (undetected > 0) {
  console.log("source-mutations: RED");
  process.exit(1);
}
console.log("source-mutations: GREEN");
