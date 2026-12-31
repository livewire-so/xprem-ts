// Package validation holds the input-validation rules for user-supplied
// dashboard values (resource names, display labels). Services call these before
// persisting so bad input fails fast with a caller-facing 400 instead of a deep
// store/bucket error, or, worse, a malformed row/key that only breaks later.

import { sprintf } from "../gostd/fmt.ts";
import { parseUrl, urlString } from "../gostd/net_url.ts";
import { atoi, strconvParseInt } from "../gostd/strconv.ts";
import {
  assertNoLoneSurrogates,
  byteLength,
  trimRight,
  trimSpace,
  trimSuffix,
} from "../gostd/strings.ts";
import { isControl } from "../gostd/unicode.ts";
import { errorsAs, PortError } from "../types/errors.ts";

// maxNameLen caps resource names used as storage-path segments. Kept equal to
// the bucket layer's maxSegmentLen so a name accepted here can never be
// rejected later when an update is written to the bucket.
const maxNameLen = 128;

// maxDisplayNameLen caps human-facing labels (app name, API key name). These
// are never path segments, so the limit is only about sane storage/UI bounds.
const maxDisplayNameLen = 255;

// maxPatternLen caps branch patterns, matching the VARCHAR(255) of
// api_key_branch_rules.pattern. Wider than maxNameLen so a rule can name a
// legacy branch that predates the maxNameLen cap.
const maxPatternLen = 255;

const maxGitUrlLen = 2048;

// ValidationError is a validation failure on user-supplied input. Handlers
// detect it with errorsAs and map it to HTTP 400, surfacing messageText to the
// caller, while unrecognized errors stay a 500.
export class ValidationError extends PortError {
  field = "";
  messageText = "";

  constructor({ field = "", messageText = "" }: { field?: string; messageText?: string } = {}) {
    super(field === "" ? messageText : sprintf("%s: %s", field, messageText));
    this.field = field;
    this.messageText = messageText;
  }
}

// isValidationError reports whether err is (or wraps) a ValidationError.
export function isValidationError(err: unknown): boolean {
  return errorsAs(err, ValidationError) !== null;
}

function fail(field: string, format: string, ...args: unknown[]): ValidationError {
  return new ValidationError({ field, messageText: sprintf(format, ...args) });
}

// A lone surrogate has no Go counterpart: a Go string holding invalid
// UTF-8 ranges as U+FFFD and would pass most checks here, but a JS
// string with an unpaired surrogate cannot be encoded as UTF-8 at all
// (section 3: rejected, never substituted). At this user-input
// boundary the rejection is a ValidationError, so handlers answer 400
// like every other bad value instead of a 500 from a TypeError
// escaping byteLength. Astral pairs are valid and pass.
function checkEncodable(field: string, value: string): void {
  try {
    assertNoLoneSurrogates(value);
  } catch {
    throw fail(field, "must be valid UTF-8");
  }
}

// errorf builds a ValidationError, e.g. to wrap a lower-level validator's
// message (config.validateKeys) so it still maps to a 400.
export function errorf(field: string, format: string, ...args: unknown[]): ValidationError {
  return fail(field, format, ...args);
}

// name validates a resource name used as a single storage-path segment and DB
// value (branch, channel, release channel).
//
// The rules are a mirror of internal/bucket.validateSegment, keep the two in
// sync. Rejects empties, path separators, "." / "..", null bytes, control
// characters, and anything over maxNameLen.
//
// It also rejects "*", the wildcard of the branch patterns API key access
// rules are written in (namePattern below), so no branch can be named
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
  namePatternInternal(field, value, maxNameLen);
}

// namePattern validates a branch pattern used in an API key's access rules: a
// branch name, or a name with "*" standing for any run of characters, empty
// included ("pr-*", "*-staging", "*"). Every other rule of name applies except
// the length cap (maxPatternLen), so a pattern without a wildcard is exactly a
// branch name and matches only that branch.
export function namePattern(field: string, value: string): void {
  namePatternInternal(field, value, maxPatternLen);
}

// namePatternInternal is name without the wildcard rule and with a caller-chosen
// length cap, which is all the two differ by.
function namePatternInternal(field: string, value: string, maxLen: number): void {
  checkEncodable(field, value);
  if (value === "") {
    throw fail(field, "must not be empty");
  }
  if (byteLength(value) > maxLen) {
    throw fail(field, "exceeds max length %d", maxLen);
  }
  if (value.includes("/") || value.includes("\\")) {
    throw fail(field, "must not contain path separators");
  }
  if (value === "." || value === "..") {
    throw fail(field, "%q is reserved", value);
  }
  for (const ch of value) {
    const codePoint = ch.codePointAt(0)!;
    if (codePoint === 0x00) {
      throw fail(field, "must not contain null bytes");
    }
    if (isControl(codePoint)) {
      throw fail(field, "must not contain control characters");
    }
  }
}

// displayName validates a human-facing label (app name, API key name). Looser
// than name, it is never a path segment, so spaces and unicode are allowed -
// but still non-empty (ignoring surrounding whitespace), bounded, and free of
// control characters (log / UI injection).
export function displayName(field: string, value: string): void {
  checkEncodable(field, value);
  if (trimSpace(value) === "") {
    throw fail(field, "must not be empty");
  }
  if (byteLength(value) > maxDisplayNameLen) {
    throw fail(field, "exceeds max length %d", maxDisplayNameLen);
  }
  for (const ch of value) {
    const codePoint = ch.codePointAt(0)!;
    if (codePoint === 0x00) {
      throw fail(field, "must not contain null bytes");
    }
    if (isControl(codePoint) && ch !== "\t") {
      throw fail(field, "must not contain control characters");
    }
  }
}

export function gitUrl(field: string, value: string): string {
  checkEncodable(field, value);
  value = trimSpace(value);
  if (value === "") {
    return "";
  }
  if (byteLength(value) > maxGitUrlLen) {
    throw fail(field, "exceeds max length %d", maxGitUrlLen);
  }
  for (const ch of value) {
    if (isControl(ch.codePointAt(0)!)) {
      throw fail(field, "must not contain control characters");
    }
  }

  let parsed;
  try {
    parsed = parseUrl(value);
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

  parsed.path = trimSuffix(trimRight(parsed.path, "/"), ".git");
  parsed.rawPath = "";
  if (parsed.path === "" || parsed.path === "/") {
    throw fail(field, "must include a repository path");
  }
  return urlString(parsed);
}

// rolloutPercentage parses a rollout percentage passed as a string (the
// rolloutPercentage query param on publish). The advertised rollout range is
// 1-99; 100 is also accepted and means a plain full-fleet publish, which
// callers treat as "no rollout".
export function rolloutPercentage(field: string, value: string): number {
  checkEncodable(field, value);
  let n: bigint;
  try {
    n = atoi(value);
  } catch {
    throw fail(field, "must be an integer between 1 and 99");
  }
  if (n < 1n || n > 100n) {
    throw fail(field, "must be an integer between 1 and 99");
  }
  return Number(n);
}

// numericId validates a positive integer id passed as a string (branch id, API
// key id). Guards the string→int64 conversion the repositories do so a malformed id
// fails with a 400 instead of a 500.
export function numericId(field: string, value: string): void {
  checkEncodable(field, value);
  if (value === "") {
    throw fail(field, "must not be empty");
  }
  let n: bigint;
  try {
    n = strconvParseInt(value, 10, 64);
  } catch {
    throw fail(field, "must be a numeric id");
  }
  if (n <= 0n) {
    throw fail(field, "must be a positive id");
  }
}
