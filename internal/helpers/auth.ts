// Divergence note (sibling dependencies): gostd/path_filepath.ts and
// types/types.ts are sibling shards that have not landed in this
// worktree, so this file and its test cannot load yet. The assumed
// signatures are kept as-is - base(path)/separator from path_filepath,
// Auth { token: string | null, sessionSecret: string | null } from
// types - and loading evidence is deferred to the integration stage,
// where any signature drift is reconciled there, not guessed here.
import { filepathBase as base, filepathSeparator as separator } from "../gostd/path_filepath.ts";
import { stringFromUtf8, trimSpace, utf8Bytes } from "../gostd/strings.ts";
import type { Auth } from "../types/types.ts";

// getAuth mirrors Go GetAuth. The Go (string, error) of GetBearerToken
// always returns a nil error, so getBearerToken returns just the string.
// Header reads go through the web Headers API (case-insensitive, like Go's
// canonical Header.Get); repeated headers combine with ", " where Go's Get
// returns the first value — a recorded divergence.
export function getAuth(request: Request): Auth {
  const bearerToken = getBearerToken(request);
  if (bearerToken !== "") {
    return { token: bearerToken, sessionSecret: null };
  }
  const sessionSecret = request.headers.get("expo-session") ?? "";
  if (sessionSecret !== "") {
    return { token: null, sessionSecret };
  }
  return { token: null, sessionSecret: null };
}

export function getExpoAuth(request: Request): Auth {
  const token = request.headers.get("X-Expo-Access-Token") ?? "";
  if (token !== "") {
    return { token, sessionSecret: null };
  }
  return { token: null, sessionSecret: null };
}

export function getBearerToken(request: Request): string {
  const bearerToken = request.headers.get("Authorization") ?? "";
  if (bearerToken === "") {
    return "";
  }
  // strings.Split semantics, preserved exactly: "xBearer y" yields "y",
  // "Bearer Bearer y" yields "" (three parts), "Bearer " yields "".
  const tokens = bearerToken.split("Bearer ");
  if (tokens.length !== 2) {
    return "";
  }
  return tokens[1];
}

export function maskSecret(value: string): string {
  // Go len/slicing are byte operations; a slice splitting a multi-byte
  // rune yields invalid UTF-8 in Go, rendered here as U+FFFD per byte.
  const bytes = utf8Bytes(value);
  if (bytes.length < 5) {
    return "***";
  }
  return "***" + stringFromUtf8(bytes.slice(0, 5));
}

export function maskKeyPath(path: string): string {
  const trimmed = trimSpace(path);
  if (trimmed === "") {
    return "";
  }
  const fileName = base(trimmed);
  if (fileName === "." || fileName === separator) {
    return ".../[Configured File]";
  }
  return ".../" + fileName;
}
