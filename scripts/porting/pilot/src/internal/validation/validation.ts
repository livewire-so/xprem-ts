// Package validation holds the input-validation rules for user-supplied
// dashboard values (resource names, display labels). Services call these before
// persisting so bad input fails fast with a caller-facing 400 instead of a deep
// store/bucket error, or, worse, a malformed row/key that only breaks later.
import { goAtoi, goByteLength, goIsControl, goParseInt64, goSprintf, goTrimRight, goTrimSpace, goTrimSuffix, goUrlString, parseGoUrl } from "../../stubs/go_stdlib.ts";
import { errorsAs, PortError } from "../types/errors.ts";

// maxNameLen caps resource names used as storage-path segments. Kept equal to
// the bucket layer's maxSegmentLen so a name accepted here can never be
// rejected later when an update is written to the bucket.
const maxNameLen = 128n;

// maxDisplayNameLen caps human-facing labels (app name, API key name). These
// are never path segments, so the limit is only about sane storage/UI bounds.
const maxDisplayNameLen = 255n;

// maxPatternLen caps branch patterns, matching the VARCHAR(255) of
// api_key_branch_rules.pattern. Wider than maxNameLen so a rule can name a
// legacy branch that predates the maxNameLen cap.
const maxPatternLen = 255n;

const maxGitURLLen = 2048n;

// Error is a validation failure on user-supplied input. Handlers detect it with
// errors.As and map it to HTTP 400. Go's raw Message is named messageText
// because Error.message carries the full Error() text.
export class ValidationError extends PortError {
  field: string;
  message: string;
  readonly messageText: string;

  constructor(values: Partial<{ field: string; message: string }> = {}) {
    const field = values.field ?? "";
    const message = values.message ?? "";
    super(field === "" ? message : goSprintf("%s: %s", field, message));
    this.field = field;
    this.message = field === "" ? message : goSprintf("%s: %s", field, message);
    this.messageText = message;
  }
}

// IsValidationError reports whether err is (or wraps) a validation Error.
export function isValidationError(err: unknown): boolean {
  return errorsAs(err, ValidationError) !== null;
}

function fail(field: string, format: string, ...args: unknown[]): ValidationError {
  return new ValidationError({ field, message: goSprintf(format, ...args) });
}

// Errorf builds a validation Error, e.g. to wrap a lower-level validator's
// message (config.ValidateKeys) so it still maps to a 400.
export function errorf(field: string, format: string, ...args: unknown[]): ValidationError {
  return fail(field, format, ...args);
}

// Name validates a resource name used as a single storage-path segment and DB
// value (branch, channel, release channel).
//
// The rules are a mirror of internal/bucket.validateSegment, keep the two in
// sync. Rejects empties, path separators, "." / "..", null bytes, control
// characters, and anything over maxNameLen.
//
// It also rejects "*", the wildcard of the branch patterns API key access
// rules are written in (NamePattern below), so no branch can be named
// something a rule already means.
//
// The rejection is not limited to creation: several callers validate a name
// they are only reading, so a deployment already holding a branch named with
// "*" answers 400 on the dashboard and CLI routes that name it. Devices are
// unaffected, the update protocol goes through bucket.validateSegment, which
// still accepts it.
export function name(field: string, value: string): void {
  if (value.includes("*")) {
    throw fail(field, "must not contain %q, which is reserved as the wildcard of API key access rules", "*");
  }
  namePattern(field, value, maxNameLen);
}

// NamePattern validates a branch pattern used in an API key's access rules: a
// branch name, or a name with "*" standing for any run of characters, empty
// included ("pr-*", "*-staging", "*"). Every other rule of Name applies except
// the length cap (maxPatternLen), so a pattern without a wildcard is exactly a
// branch name and matches only that branch.
export function namePattern(field: string, value: string): void;
export function namePattern(field: string, value: string, maxLen: bigint): void;
// namePattern is Name without the wildcard rule and with a caller-chosen
// length cap, which is all the two differ by.
export function namePattern(field: string, value: string, maxLen: bigint = maxPatternLen): void {
  if (value === "") {
    throw fail(field, "must not be empty");
  }
  if (BigInt(goByteLength(value)) > maxLen) {
    throw fail(field, "exceeds max length %d", maxLen);
  }
  if (value.includes("/") || value.includes("\\")) {
    throw fail(field, "must not contain path separators");
  }
  if (value === "." || value === "..") {
    throw fail(field, "%q is reserved", value);
  }
  for (const r of value) {
    const cp = r.codePointAt(0) as number;
    if (cp === 0x00) {
      throw fail(field, "must not contain null bytes");
    }
    if (goIsControl(cp)) {
      throw fail(field, "must not contain control characters");
    }
  }
}

// DisplayName validates a human-facing label (app name, API key name). Looser
// than Name, it is never a path segment, so spaces and unicode are allowed -
// but still non-empty (ignoring surrounding whitespace), bounded, and free of
// control characters (log / UI injection).
export function displayName(field: string, value: string): void {
  if (goTrimSpace(value) === "") {
    throw fail(field, "must not be empty");
  }
  if (BigInt(goByteLength(value)) > maxDisplayNameLen) {
    throw fail(field, "exceeds max length %d", maxDisplayNameLen);
  }
  for (const r of value) {
    const cp = r.codePointAt(0) as number;
    if (cp === 0x00) {
      throw fail(field, "must not contain null bytes");
    }
    if (goIsControl(cp) && r !== "\t") {
      throw fail(field, "must not contain control characters");
    }
  }
}

export function gitUrl(field: string, value: string): string {
  value = goTrimSpace(value);
  if (value === "") {
    return "";
  }
  if (BigInt(goByteLength(value)) > maxGitURLLen) {
    throw fail(field, "exceeds max length %d", maxGitURLLen);
  }
  for (const r of value) {
    if (goIsControl(r.codePointAt(0) as number)) {
      throw fail(field, "must not contain control characters");
    }
  }

  let parsed;
  try {
    parsed = parseGoUrl(value);
  } catch {
    throw fail(field, "must be a valid HTTP(S) repository URL");
  }
  if (parsed.scheme === "" || parsed.host === "" || parsed.opaque !== "") {
    throw fail(field, "must be a valid HTTP(S) repository URL");
  }
  if (parsed.scheme !== "https" && parsed.scheme !== "http") {
    throw fail(field, "must use http or https");
  }
  if (parsed.user !== null) {
    throw fail(field, "must not contain credentials");
  }
  if (parsed.rawQuery !== "" || parsed.forceQuery || parsed.fragment !== "") {
    throw fail(field, "must not contain a query string or fragment");
  }

  parsed.path = goTrimSuffix(goTrimRight(parsed.path, "/"), ".git");
  parsed.rawPath = "";
  if (parsed.path === "" || parsed.path === "/") {
    throw fail(field, "must include a repository path");
  }
  return goUrlString(parsed);
}

// RolloutPercentage parses a rollout percentage passed as a string (the
// rolloutPercentage query param on publish). The advertised rollout range is
// 1-99; 100 is also accepted and means a plain full-fleet publish, which
// callers treat as "no rollout".
export function rolloutPercentage(field: string, value: string): bigint {
  let n: bigint;
  try {
    n = goAtoi(value);
  } catch {
    throw fail(field, "must be an integer between 1 and 99");
  }
  if (n < 1n || n > 100n) {
    throw fail(field, "must be an integer between 1 and 99");
  }
  return n;
}

// NumericID validates a positive integer id passed as a string (branch id, API
// key id). Guards the string→int64 conversion the repositories do so a malformed id
// fails with a 400 instead of a 500.
export function numericId(field: string, value: string): void {
  if (value === "") {
    throw fail(field, "must not be empty");
  }
  let n: bigint;
  try {
    n = goParseInt64(value);
  } catch {
    throw fail(field, "must be a numeric id");
  }
  if (n <= 0n) {
    throw fail(field, "must be a positive id");
  }
}
