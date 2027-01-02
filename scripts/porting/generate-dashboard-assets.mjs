// Build-time dashboard asset embedding.
//
// Reads the built dashboard (apps/dashboard/dist) and generates
// internal/router/dashboard_assets.generated.ts: a base64url map of
// every dist file, statically imported by
// internal/router/dashboard_assets_embedded.ts so every entry point
// (Node, Bun, Workers, Vercel, Supabase Edge) serves the same
// dashboard bytes from the bundle instead of a filesystem path only
// Node/Bun could read. The generated file is gitignored and must
// never be committed: the dashboard build is the source of truth,
// and a committed copy would drift from it silently. Because the
// import is static, a missing generated file fails typecheck and
// boot closed instead of serving a dashboard-less deployment.
//
// Usage:
//   (cd apps/dashboard && npm ci && npm run build)
//   node scripts/porting/generate-dashboard-assets.mjs
//     [--dist <dir>] [--out <file>]
//     [--max-raw-bytes <n>] [--max-generated-gzip-bytes <n>]
//
// Fails when the dist is absent or has no index.html, when it
// contains a source map (maps keep original source paths, including
// excluded-tree paths, and roughly double the bundle), when an entry
// is a symlink (the embed must contain exactly the built bytes, not
// whatever a link points at), or when a size budget is exceeded.
// The budgets are the bundle-size gate: the raw dist budget bounds
// what every isolate carries decoded, the generated-gzip budget
// bounds what edge bundlers upload. Raising a budget is a reviewed
// change to this file, not a flag flip in CI.
//
// Encoding is base64url (with padding), not base64: the standard
// alphabet's "/" lets random blob text spell path-like fragments
// that artifact content scans flag. Decoding is the port's own
// base64UrlDecode (internal/gostd/encoding_base64.ts), identical on
// every runtime.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// Measured 2027-01-02: dist 1,156,221 raw bytes in 14 files,
// generated module 1,542,595 bytes, 634,982 gzipped. Budgets keep
// roughly 80% raw / 65% gzip headroom for dashboard growth while still
// catching an accidental source-map, duplicate-bundle, or
// unminified-build regression before it reaches an edge bundle.
export const MAX_RAW_BYTES = 2 * 1024 * 1024;
export const MAX_GENERATED_GZIP_BYTES = 1024 * 1024;

function parseArgs(argv) {
  const opts = {
    dist: join(root, "apps", "dashboard", "dist"),
    out: join(root, "internal", "router", "dashboard_assets.generated.ts"),
    maxRawBytes: MAX_RAW_BYTES,
    maxGeneratedGzipBytes: MAX_GENERATED_GZIP_BYTES,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`${arg} requires a value`);
    i++;
    if (arg === "--dist") opts.dist = resolve(value);
    else if (arg === "--out") opts.out = resolve(value);
    else if (arg === "--max-raw-bytes") opts.maxRawBytes = Number(value);
    else if (arg === "--max-generated-gzip-bytes") {
      opts.maxGeneratedGzipBytes = Number(value);
    } else throw new Error(`unknown argument: ${arg}`);
  }
  for (const key of ["maxRawBytes", "maxGeneratedGzipBytes"]) {
    if (!Number.isSafeInteger(opts[key]) || opts[key] <= 0) {
      throw new Error(`${key} must be a positive integer`);
    }
  }
  return opts;
}

function collect(dist) {
  const files = [];
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = relative(dist, full).split(sep).join("/");
      if (entry.isSymbolicLink()) {
        throw new Error(`dashboard dist contains a symlink: ${rel}`);
      }
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(rel);
      else throw new Error(`dashboard dist contains a non-file entry: ${rel}`);
    }
  };
  walk(dist);
  return files.sort();
}

export function generateDashboardAssets(opts) {
  const { dist, out, maxRawBytes, maxGeneratedGzipBytes } = opts;
  if (!existsSync(dist) || !statSync(dist).isDirectory()) {
    throw new Error(
      `dashboard dist not found at ${dist}; build it first: ` +
        "(cd apps/dashboard && npm ci && npm run build)",
    );
  }
  const paths = collect(dist);
  if (!paths.includes("index.html")) {
    throw new Error(
      `dashboard dist at ${dist} has no index.html; rebuild the dashboard: ` +
        "(cd apps/dashboard && npm ci && npm run build)",
    );
  }
  const maps = paths.filter((p) => p.endsWith(".map"));
  if (maps.length > 0) {
    throw new Error(
      `dashboard dist contains source maps (${maps.join(", ")}); ` +
        "the embedded bundle must not carry them",
    );
  }

  let rawBytes = 0;
  const lines = [];
  for (const rel of paths) {
    const bytes = readFileSync(join(dist, ...rel.split("/")));
    rawBytes += bytes.length;
    const encoded = bytes
      .toString("base64")
      .replaceAll("+", "-")
      .replaceAll("/", "_");
    lines.push(`  ${JSON.stringify(rel)}: ${JSON.stringify(encoded)},`);
  }
  if (rawBytes > maxRawBytes) {
    throw new Error(
      `dashboard dist is ${rawBytes} raw bytes, over the ${maxRawBytes}-byte ` +
        "budget (scripts/porting/generate-dashboard-assets.mjs MAX_RAW_BYTES)",
    );
  }

  const moduleText =
    "// Generated by scripts/porting/generate-dashboard-assets.mjs from\n" +
    "// apps/dashboard/dist. Do not edit and do not commit (gitignored):\n" +
    "// rebuild the dashboard and regenerate instead. Keys are dist-relative\n" +
    "// POSIX paths; values are base64url (padded) file bytes.\n" +
    "export const DASHBOARD_ASSETS_BASE64URL: Readonly<Record<string, string>> = {\n" +
    lines.join("\n") +
    "\n};\n";
  const generatedBytes = Buffer.byteLength(moduleText);
  const generatedGzipBytes = gzipSync(moduleText, { level: 9 }).length;
  if (generatedGzipBytes > maxGeneratedGzipBytes) {
    throw new Error(
      `generated dashboard module is ${generatedGzipBytes} gzipped bytes, over ` +
        `the ${maxGeneratedGzipBytes}-byte budget ` +
        "(scripts/porting/generate-dashboard-assets.mjs MAX_GENERATED_GZIP_BYTES)",
    );
  }

  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, moduleText);
  return {
    fileCount: paths.length,
    rawBytes,
    generatedBytes,
    generatedGzipBytes,
    out,
  };
}

const invokedAsScript =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsScript) {
  try {
    const result = generateDashboardAssets(parseArgs(process.argv.slice(2)));
    console.log(
      `dashboard assets embedded: ${result.fileCount} files, ` +
        `${result.rawBytes} raw bytes -> ${result.generatedBytes} generated ` +
        `bytes (${result.generatedGzipBytes} gzipped) at ` +
        relative(root, result.out),
    );
  } catch (err) {
    console.error(`generate-dashboard-assets: ${err.message}`);
    process.exit(1);
  }
}
