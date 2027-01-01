// Property/fuzz entry point for the ported pure functions.
//
//   node scripts/judge/fuzz.mjs [--seed N] [--scale F] [--section NAME]...
//   bun  scripts/judge/fuzz.mjs
//
// Deterministic: the default seed and scale are what CI runs, so a
// red run reproduces locally with no arguments. A different seed is
// an adversarial exploration run; a failure there is a real failure
// (report the seed). Unknown options are NOT RUN (exit 2), never a
// green run with no sections executed.

import { fuzzSections, runFuzz } from "./lib/fuzz.mjs";

function parseArgs(argv) {
  const options = { sections: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--seed" && i + 1 < argv.length) {
      options.seed = Number(argv[++i]);
    } else if (arg === "--scale" && i + 1 < argv.length) {
      options.scale = Number(argv[++i]);
    } else if (arg === "--section" && i + 1 < argv.length) {
      options.sections.push(argv[++i]);
    } else {
      return null;
    }
  }
  if (options.seed !== undefined &&
      (!Number.isInteger(options.seed) || options.seed < 0)) return null;
  if (options.scale !== undefined &&
      (!Number.isFinite(options.scale) || options.scale <= 0)) return null;
  if (options.sections.some((section) => !fuzzSections.includes(section))) return null;
  if (options.sections.length === 0) delete options.sections;
  return options;
}

const options = parseArgs(process.argv.slice(2));
if (options === null) {
  console.log("fuzz: NOT RUN - usage: fuzz.mjs [--seed N] [--scale F] [--section NAME]...");
  console.log("sections: " + fuzzSections.join(", "));
  process.exit(2);
}

const result = await runFuzz(options);
for (const [section, count] of Object.entries(result.perSection)) {
  console.log("fuzz[" + section + "]: " + count + " checks");
}
console.log(
  "fuzz: " + result.passed + "/" + result.total + " checks passed" +
    " (seed " + result.seed + ", scale " + result.scale + ")",
);
for (const failure of result.failures.slice(0, 20)) {
  console.log(
    "  FAIL [" + failure.section + " #" + failure.iteration + "] " + failure.detail +
      (failure.input ? " input=" + failure.input : ""),
  );
}
if (result.failures.length > 20) {
  console.log("  ... and " + (result.failures.length - 20) + " more failures");
}
if (result.failures.length > 0) {
  console.log("fuzz: RED (reproduce: --seed " + result.seed + " --scale " + result.scale + ")");
  process.exit(1);
}
console.log("fuzz: GREEN");
