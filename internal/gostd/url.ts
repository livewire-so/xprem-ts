// net/url subset: Parse and URL.String for the scheme / opaque /
// authority / path / query / fragment grammar, plus the three escape
// functions Go keeps distinct - QueryEscape (space to +), PathEscape
// (segment mode, space to %20), and URL.String re-encoding.
// encodeURIComponent matches none of them exactly (PORTING.md
// section 3). Host validation covers invalid characters, port syntax,
// and percent escapes; full IPv6 zone grammar is bracket balance plus
// escape validation.

import { GoStdError } from "./errors.ts";
import { goQuote } from "./strconv.ts";
import {
  assertNoLoneSurrogates,
  goStringFromUtf8,
  goUtf8Bytes,
} from "./strings.ts";

export interface GoUrl {
  scheme: string;
  opaque: string;
  user: string | null; // raw userinfo, null when absent (Go *Userinfo nil)
  host: string;
  path: string; // decoded
  rawPath: string; // encoded path hint, "" when it equals the default encoding
  rawQuery: string;
  forceQuery: boolean;
  fragment: string; // decoded
}

type EscapeMode =
  | "path"
  | "pathSegment"
  | "host"
  | "query"
  | "fragment"
  | "userPassword";

function shouldEscape(byte: number, mode: EscapeMode): boolean {
  const ch = String.fromCharCode(byte);
  if (
    (byte >= 0x41 && byte <= 0x5a) || // A-Z
    (byte >= 0x61 && byte <= 0x7a) || // a-z
    (byte >= 0x30 && byte <= 0x39) // 0-9
  ) {
    return false;
  }
  if ("-_.~".includes(ch)) return false; // unreserved
  if (mode === "query") return true;
  if (mode === "host") {
    // Sub-delims stay literal in a reg-name host; ':' '[' ']' are
    // structural and likewise not escaped by URL.String.
    return !"!$&'()*+,;=:[]".includes(ch);
  }
  // Sub-delims and the path punctuation Go leaves literal.
  if ("!$&'()*+,;=:@/".includes(ch)) {
    switch (mode) {
      case "path":
        return false;
      case "pathSegment":
        return ch === "/" || ch === ";" || ch === ",";
      case "userPassword":
        return ch === "@" || ch === "/" || ch === ":";
      case "fragment":
        return false;
    }
  }
  if (ch === "?") {
    // '?' is literal only in a fragment.
    return mode !== "fragment";
  }
  return true;
}

function escape(s: string, mode: EscapeMode): string {
  assertNoLoneSurrogates(s);
  let out = "";
  for (const b of goUtf8Bytes(s)) {
    if (mode === "query" && b === 0x20) {
      out += "+";
    } else if (!shouldEscape(b, mode)) {
      out += String.fromCharCode(b);
    } else {
      out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
    }
  }
  return out;
}

function unescape(s: string, mode: EscapeMode): string {
  const bytes: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "%") {
      const hex = s.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
        throw new GoStdError(
          `invalid URL escape ${goQuote(s.slice(i, i + 3))}`,
        );
      }
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else if (ch === "+" && mode === "query") {
      bytes.push(0x20);
    } else {
      for (const b of goUtf8Bytes(ch)) bytes.push(b);
    }
  }
  return goStringFromUtf8(new Uint8Array(bytes));
}

// url.QueryEscape: space becomes +, reserved characters are escaped.
export function urlQueryEscape(s: string): string {
  return escape(s, "query");
}

// url.QueryUnescape: + becomes space.
export function urlQueryUnescape(s: string): string {
  return unescape(s, "query");
}

// url.PathEscape: segment mode; space becomes %20 and / ; , ? escape.
export function urlPathEscape(s: string): string {
  return escape(s, "pathSegment");
}

// url.PathUnescape: + stays a literal plus.
export function urlPathUnescape(s: string): string {
  return unescape(s, "pathSegment");
}

// net/url.Parse. Scheme is lowercased; a rootless remainder after a
// scheme is opaque; control characters, invalid escapes, invalid host
// characters, and invalid ports are errors, as in Go.
export function parseGoUrl(raw: string): GoUrl {
  assertNoLoneSurrogates(raw);
  for (const ch of raw) {
    const cp = ch.codePointAt(0) as number;
    if (cp < 0x20 || cp === 0x7f) {
      throw new GoStdError(
        `parse ${goQuote(raw)}: net/url: invalid control character in URL`,
      );
    }
  }
  let rest = raw;
  let fragment = "";
  const hashIndex = rest.indexOf("#");
  if (hashIndex >= 0) {
    try {
      fragment = unescape(rest.slice(hashIndex + 1), "fragment");
    } catch (err) {
      throw wrapParseError(raw, err);
    }
    rest = rest.slice(0, hashIndex);
  }
  let scheme = "";
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(rest);
  if (rest.startsWith(":")) {
    throw new GoStdError(`parse ${goQuote(raw)}: missing protocol scheme`);
  }
  if (schemeMatch !== null) {
    scheme = schemeMatch[0].slice(0, -1).toLowerCase();
    rest = rest.slice(schemeMatch[0].length);
  }
  let forceQuery = false;
  let rawQuery = "";
  const queryIndex = rest.indexOf("?");
  if (queryIndex >= 0) {
    rawQuery = rest.slice(queryIndex + 1);
    forceQuery = rawQuery === "";
    rest = rest.slice(0, queryIndex);
  }
  const url: GoUrl = {
    scheme,
    opaque: "",
    user: null,
    host: "",
    path: "",
    rawPath: "",
    rawQuery,
    forceQuery,
    fragment,
  };
  if (!rest.startsWith("/")) {
    if (scheme !== "") {
      url.opaque = rest;
      return url;
    }
    // Relative path. A colon in the first segment would have been read
    // as a scheme above, matching Go.
    try {
      url.path = unescape(rest, "path");
    } catch (err) {
      throw wrapParseError(raw, err);
    }
    const encoded = escape(url.path, "path");
    url.rawPath = encoded !== rest ? rest : "";
    return url;
  }
  if (rest.startsWith("//")) {
    const authorityEnd = rest.indexOf("/", 2);
    const authority =
      authorityEnd >= 0 ? rest.slice(2, authorityEnd) : rest.slice(2);
    rest = authorityEnd >= 0 ? rest.slice(authorityEnd) : "";
    const atIndex = authority.lastIndexOf("@");
    let host = authority;
    if (atIndex >= 0) {
      url.user = authority.slice(0, atIndex);
      host = authority.slice(atIndex + 1);
      try {
        unescape(url.user, "userPassword"); // validate userinfo escapes
      } catch (err) {
        throw wrapParseError(raw, err);
      }
    }
    if (/[\s<>"^`{|}]/.test(host)) {
      throw new GoStdError(
        `parse ${goQuote(raw)}: invalid character in host name`,
      );
    }
    // validOptionalPort: a trailing :port must be all digits (or empty).
    let portColon = -1;
    if (host.startsWith("[")) {
      const close = host.indexOf("]");
      if (close < 0) {
        throw new GoStdError(`parse ${goQuote(raw)}: missing ']' in host`);
      }
      if (host[close + 1] === ":") portColon = close + 1;
      else if (close + 1 < host.length) {
        throw new GoStdError(
          `parse ${goQuote(raw)}: invalid character in host name`,
        );
      }
    } else {
      portColon = host.lastIndexOf(":");
    }
    if (portColon >= 0 && !/^[0-9]*$/.test(host.slice(portColon + 1))) {
      throw new GoStdError(
        `parse ${goQuote(raw)}: invalid port ${goQuote(host.slice(portColon))} after host`,
      );
    }
    try {
      unescape(host, "host"); // validate percent escapes (zone ids)
    } catch (err) {
      throw wrapParseError(raw, err);
    }
    url.host = host;
  }
  try {
    url.path = unescape(rest, "path");
  } catch (err) {
    throw wrapParseError(raw, err);
  }
  const encoded = escape(url.path, "path");
  url.rawPath = encoded !== rest ? rest : "";
  return url;
}

function wrapParseError(raw: string, err: unknown): GoStdError {
  if (err instanceof GoStdError) {
    return new GoStdError(`parse ${goQuote(raw)}: ${err.message}`, "Error", [
      err,
    ]);
  }
  return new GoStdError(`parse ${goQuote(raw)}: ${String(err)}`);
}

// URL.String re-encoding: opaque verbatim, authority when scheme/host/
// userinfo is present, path via its raw hint when that hint still
// decodes to the path (Go's EscapedPath rule), query and fragment
// re-encoded in their own modes.
export function goUrlString(url: GoUrl): string {
  let out = "";
  if (url.scheme !== "") out += url.scheme + ":";
  if (url.opaque !== "") {
    out += url.opaque;
  } else {
    if (url.scheme !== "" || url.host !== "" || url.user !== null) {
      if (url.host !== "" || url.path !== "" || url.user !== null) {
        out += "//";
      }
      if (url.user !== null) out += url.user + "@";
      out += url.host;
    }
    let path: string;
    if (url.rawPath !== "" && unescape(url.rawPath, "path") === url.path) {
      path = url.rawPath;
    } else {
      path = escape(url.path, "path");
    }
    if (path !== "" && !path.startsWith("/") && url.host !== "") out += "/";
    out += path;
  }
  if (url.forceQuery || url.rawQuery !== "") out += "?" + url.rawQuery;
  if (url.fragment !== "") out += "#" + escape(url.fragment, "fragment");
  return out;
}
