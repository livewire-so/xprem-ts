// net/url subset: Parse and URL.String for the scheme / opaque /
// authority / path / query / fragment grammar, plus the three escape
// functions Go keeps distinct - QueryEscape (space to +), PathEscape
// (segment mode, space to %20), and URL.String re-encoding.
// encodeURIComponent matches none of them exactly (PORTING.md
// section 3). Host validation covers invalid characters, port syntax,
// and percent escapes; full IPv6 zone grammar is bracket balance plus
// escape validation.

import { PortError } from "../types/errors.ts";
import { quote } from "./strconv.ts";
import {
  assertNoLoneSurrogates,
  stringFromUtf8,
  utf8Bytes,
} from "./strings.ts";

// Go *url.Userinfo: decoded username and password, password null
// when no ':' was present (Go's Password() ok=false). String()
// re-encodes each part in userPassword mode.
export interface Userinfo {
  username: string;
  password: string | null;
}

export interface Url {
  scheme: string;
  opaque: string;
  user: Userinfo | null; // null when absent (Go *Userinfo nil)
  host: string; // percent-decoded reg-name, or bracketed IP literal
  path: string; // decoded
  rawPath: string; // encoded path hint, "" when it equals the default encoding
  rawQuery: string;
  forceQuery: boolean;
  fragment: string; // decoded
  rawFragment: string; // encoded fragment hint, "" when default encoding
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
  for (const b of utf8Bytes(s)) {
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
        throw new PortError(
          `invalid URL escape ${quote(s.slice(i, i + 3))}`,
        );
      }
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else if (ch === "+" && mode === "query") {
      bytes.push(0x20);
    } else {
      for (const b of utf8Bytes(ch)) bytes.push(b);
    }
  }
  return stringFromUtf8(new Uint8Array(bytes));
}

// url.QueryEscape: space becomes +, reserved characters are escaped.
export function queryEscape(s: string): string {
  return escape(s, "query");
}

// url.QueryUnescape: + becomes space.
export function queryUnescape(s: string): string {
  return unescape(s, "query");
}

// url.PathEscape: segment mode; space becomes %20 and / ; , ? escape.
export function pathEscape(s: string): string {
  return escape(s, "pathSegment");
}

// url.PathUnescape: + stays a literal plus.
export function pathUnescape(s: string): string {
  return unescape(s, "pathSegment");
}

// url.ParseQuery: parses a query string into values keyed by name,
// repeated keys collecting in order. Go returns the pairs that did
// parse alongside the first error (a semicolon separator error
// replaces an earlier escape error, matching Go's assignment), so
// the result is a pair rather than a throw: URL.Query discards the
// error and keeps the valid pairs, and a throw would lose them.
// Empty segments are skipped; a segment without '=' has value "".
export function parseQuery(query: string): {
  values: Map<string, string[]>;
  error: PortError | null;
} {
  assertNoLoneSurrogates(query);
  const values = new Map<string, string[]>();
  let error: PortError | null = null;
  let rest = query;
  while (rest !== "") {
    const amp = rest.indexOf("&");
    const segment = amp >= 0 ? rest.slice(0, amp) : rest;
    rest = amp >= 0 ? rest.slice(amp + 1) : "";
    if (segment.includes(";")) {
      error = new PortError("invalid semicolon separator in query");
      continue;
    }
    if (segment === "") continue;
    const eq = segment.indexOf("=");
    const rawKey = eq >= 0 ? segment.slice(0, eq) : segment;
    const rawValue = eq >= 0 ? segment.slice(eq + 1) : "";
    let key: string;
    let value: string;
    try {
      key = queryUnescape(rawKey);
      value = queryUnescape(rawValue);
    } catch (err) {
      if (error === null) {
        error =
          err instanceof PortError ? err : new PortError(String(err));
      }
      continue;
    }
    const existing = values.get(key);
    if (existing === undefined) values.set(key, [value]);
    else existing.push(value);
  }
  return { values, error };
}

// net/url.Parse. Scheme is lowercased; a rootless remainder after a
// scheme is opaque; control characters, invalid escapes, invalid host
// characters, and invalid ports are errors, as in Go.
export function parseUrl(raw: string): Url {
  assertNoLoneSurrogates(raw);
  for (const ch of raw) {
    const cp = ch.codePointAt(0) as number;
    if (cp < 0x20 || cp === 0x7f) {
      throw new PortError(
        `parse ${quote(raw)}: net/url: invalid control character in URL`,
      );
    }
  }
  let rest = raw;
  let fragment = "";
  let rawFragment = "";
  const hashIndex = rest.indexOf("#");
  if (hashIndex >= 0) {
    const rawFrag = rest.slice(hashIndex + 1);
    try {
      fragment = unescape(rawFrag, "fragment");
    } catch (err) {
      throw wrapParseError(raw, err);
    }
    // Go setFragment: RawFragment keeps the encoded form only when
    // it differs from the default encoding of the decoded fragment.
    rawFragment = escape(fragment, "fragment") !== rawFrag ? rawFrag : "";
    rest = rest.slice(0, hashIndex);
  }
  // Go getScheme: a scheme is [a-zA-Z][a-zA-Z0-9+.-]* followed by
  // ':' before any '/', '?', or '#'. Anything else is not a scheme,
  // and a colon in the first segment of a relative reference is
  // then an error (it would be misread as a scheme).
  let scheme = "";
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(rest);
  if (rest.startsWith(":")) {
    throw new PortError(`parse ${quote(raw)}: missing protocol scheme`);
  }
  if (schemeMatch !== null) {
    scheme = schemeMatch[0].slice(0, -1).toLowerCase();
    rest = rest.slice(schemeMatch[0].length);
  } else if (!rest.startsWith("/")) {
    const firstSegment = rest.split(/[/?]/, 1)[0];
    const colon = firstSegment.indexOf(":");
    if (colon >= 0) {
      const segment = firstSegment.slice(0, colon);
      throw new PortError(
        `parse ${quote(raw)}: first path segment in URL cannot ` +
          `contain colon ${quote(segment)}`,
      );
    }
  }
  let forceQuery = false;
  let rawQuery = "";
  const queryIndex = rest.indexOf("?");
  if (queryIndex >= 0) {
    rawQuery = rest.slice(queryIndex + 1);
    forceQuery = rawQuery === "";
    rest = rest.slice(0, queryIndex);
  }
  const url: Url = {
    scheme,
    opaque: "",
    user: null,
    host: "",
    path: "",
    rawPath: "",
    rawQuery,
    forceQuery,
    fragment,
    rawFragment,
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
      const rawUserinfo = authority.slice(0, atIndex);
      host = authority.slice(atIndex + 1);
      try {
        const colon = rawUserinfo.indexOf(":");
        url.user = {
          username: unescape(
            colon >= 0 ? rawUserinfo.slice(0, colon) : rawUserinfo,
            "userPassword",
          ),
          password:
            colon >= 0
              ? unescape(rawUserinfo.slice(colon + 1), "userPassword")
              : null,
        };
      } catch (err) {
        throw wrapParseError(raw, err);
      }
    }
    if (/[\s<>"^`{|}]/.test(host)) {
      throw new PortError(
        `parse ${quote(raw)}: invalid character in host name`,
      );
    }
    // validOptionalPort: a trailing :port must be all digits (or empty).
    let portColon = -1;
    if (host.startsWith("[")) {
      const close = host.indexOf("]");
      if (close < 0) {
        throw new PortError(`parse ${quote(raw)}: missing ']' in host`);
      }
      if (host[close + 1] === ":") portColon = close + 1;
      else if (close + 1 < host.length) {
        throw new PortError(
          `parse ${quote(raw)}: invalid character in host name`,
        );
      }
    } else {
      portColon = host.lastIndexOf(":");
    }
    if (portColon >= 0 && !/^[0-9]*$/.test(host.slice(portColon + 1))) {
      throw new PortError(
        `parse ${quote(raw)}: invalid port ${quote(host.slice(portColon))} after host`,
      );
    }
    // Go parseHost percent-decodes a reg-name host (ho%73t ->
    // host); a decoded structural character is an invalid host
    // character, not a separator. A bracketed IP literal keeps its
    // zone escape encoded (%25eth0), as Go's Host does.
    if (host.startsWith("[")) {
      try {
        unescape(host, "host"); // validate percent escapes (zone ids)
      } catch (err) {
        throw wrapParseError(raw, err);
      }
      url.host = host;
    } else {
      const colon = portColon >= 0 ? portColon : host.length;
      let decodedName: string;
      try {
        decodedName = unescape(host.slice(0, colon), "host");
      } catch (err) {
        throw wrapParseError(raw, err);
      }
      if (/[\s<>"^`{|}\/\?#@\[\]\\]/.test(decodedName)) {
        throw new PortError(
          `parse ${quote(raw)}: invalid character in host name`,
        );
      }
      url.host = decodedName + host.slice(colon);
    }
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

function wrapParseError(raw: string, err: unknown): PortError {
  if (err instanceof PortError) {
    return new PortError(`parse ${quote(raw)}: ${err.message}`, {
      causes: [err],
    });
  }
  return new PortError(`parse ${quote(raw)}: ${String(err)}`);
}

// URL.String re-encoding: opaque verbatim, authority when scheme/host/
// userinfo is present, path via its raw hint when that hint still
// decodes to the path (Go's EscapedPath rule), query and fragment
// re-encoded in their own modes.
export function urlString(url: Url): string {
  let out = "";
  if (url.scheme !== "") out += url.scheme + ":";
  if (url.opaque !== "") {
    out += url.opaque;
  } else {
    if (url.scheme !== "" || url.host !== "" || url.user !== null) {
      if (url.host !== "" || url.path !== "" || url.user !== null) {
        out += "//";
      }
      if (url.user !== null) {
        out += escape(url.user.username, "userPassword");
        if (url.user.password !== null) {
          out += ":" + escape(url.user.password, "userPassword");
        }
        out += "@";
      }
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
  if (url.fragment !== "") {
    const frag =
      url.rawFragment !== "" &&
      unescape(url.rawFragment, "fragment") === url.fragment
        ? url.rawFragment
        : escape(url.fragment, "fragment");
    out += "#" + frag;
  }
  return out;
}

// urlHostname is url.URL.Hostname: the host without its port, IPv6
// brackets stripped.
export function urlHostname(host: string): string {
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return end === -1 ? host : host.slice(1, end);
  }
  const colon = host.lastIndexOf(":");
  if (colon !== -1 && /^\d*$/.test(host.slice(colon + 1))) {
    return host.slice(0, colon);
  }
  return host;
}
