// D-21 deterministic marshal/decode generator (stage4-freeze.md
// section 2, PORTING.md sections 1 and 4).
//
// Input: MIT Go source struct declarations with json tags and
// embedding, plus the frozen type table below (int/int64/uint64 and
// time.Duration -> bigint, time.Time -> bigint nanoseconds,
// json.RawMessage and []byte -> Uint8Array | null, pointers/slices/
// maps -> T | null, ,string honored for scalar kinds). Output: one
// *.marshal.ts beside the declaring .go file with marshal<Name> /
// decode<Name> pairs and exported <name>JsonFields field specs that
// nested generated decoders compose (never a nested jsonDecode).
// Decoding calls the gostd decode runtime so the section-4 decoder
// semantics live once, in internal/gostd/encoding_json.ts.
//
// Usage:
//   node scripts/porting/generate-marshal.mjs [--check] [file.go ...]
// With no files, the registered targets below are regenerated.
// --check exits 1 listing files whose committed output differs,
// and when a struct file that declares or is referenced for a
// generated pair is missing from the registered targets.
// Hand-editing generated output is forbidden; fix this generator or
// the type table and regenerate everywhere.
//
// Unsupported shapes fail loudly instead of emitting a guess:
// anonymous struct/interface field types, embedded pointers to
// structs without a json name (the TS class shape has no nullable
// base class to flatten promoted fields through, and a nil embedded
// pointer's promoted fields are omitted by Go - a recorded
// limitation, not silently approximated), embedded structs from
// another package (flattening needs the declaring package's field
// set), embedded types from outside the module (struct vs interface
// cannot be told apart, and Go flattens one but names the other),
// generic types, defined types over time.Time (Go marshals the
// empty struct {}, which the TS shape cannot represent), and any
// type with a custom MarshalJSON/UnmarshalJSON/MarshalText/
// UnmarshalText method, including alias spellings of the
// signature (type Bytes = []byte, type Err = error), because the
// generated pair would silently diverge from Go. Defined types
// otherwise follow Go: a defined type over json.RawMessage is a
// []byte (base64), a defined type over a struct gets its own
// generated pair from the underlying fields, and an alias is the
// identical type. ,omitzero is supported with Go IsZero
// semantics (empty-but-non-nil slices/maps are kept), except
// where encoding/json would call a custom IsZero method the
// generated check cannot reproduce: a field whose type (or, for
// *P, whose pointee) has one, an interface field, and an
// external type whose shape cannot be verified.

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const MARSHAL_TARGETS = [
  "internal/types/types.go",
  "internal/types/update_feed_cursor.go",
  "config/apps.go",
  "internal/mcptools/get_apps.go",
  "internal/mcptools/get_branches.go",
  "internal/mcptools/get_certificate.go",
  "internal/mcptools/get_channels.go",
  "internal/mcptools/get_server_config.go",
  "internal/mcptools/get_update_patches.go",
  "internal/mcptools/get_update_rollout.go",
  "internal/mcptools/get_updates.go",
  "internal/mcptools/manage_branches.go",
  "internal/mcptools/manage_channels.go",
  "internal/mcptools/publish_updates.go",
  "internal/mcptools/register.go",
  "internal/mcptools/whoami.go",
];

// --- Renaming (PORTING.md section 1 acronym table) ---

const CAMELIZED_ACRONYMS = new Set([
  "ID", "URL", "UUID", "IP", "DB", "HTTP", "JSON", "API", "SQL", "TLS", "MCP",
]);
const KEPT_ACRONYMS = new Set(["RSA", "PEM", "SHA256", "TTL"]);

// Split an all-caps run that is exactly a sequence of known
// acronyms (RSASHA256 -> RSA, SHA256; JSONAPI -> JSON, API). Runs
// that do not segment fully stay one token (AWSSM -> Awssm).
function segmentAcronyms(token) {
  const known = [...KEPT_ACRONYMS, ...CAMELIZED_ACRONYMS]
    .sort((a, b) => b.length - a.length);
  const parts = [];
  let rest = token;
  while (rest.length > 0) {
    const hit = known.find((k) => rest.startsWith(k));
    if (!hit) return [token];
    parts.push(hit);
    rest = rest.slice(hit.length);
  }
  return parts.length > 1 ? parts : [token];
}

function tokenizeName(name) {
  const tokens = [];
  let i = 0;
  while (i < name.length) {
    if (/[A-Z]/.test(name[i])) {
      let j = i;
      while (j < name.length && /[A-Z0-9]/.test(name[j])) j++;
      // Plural acronym: IDs/URLs/UUIDs keep the whole run as the
      // acronym and the trailing s as its own token (ids, userIds,
      // uuids), instead of giving the last capital to a phantom
      // word. The s must stand alone (end, capital, or digit next).
      if (
        j - i > 1 && name[j] === "s" &&
        (j + 1 >= name.length || /[A-Z0-9]/.test(name[j + 1]))
      ) {
        tokens.push(...segmentAcronyms(name.slice(i, j)), "s");
        i = j + 1;
        continue;
      }
      // An acronym run followed by a lowercase letter gives its last
      // capital to the next word (URLValue -> URL, Value), unless
      // the run is a single capital starting a word (Value).
      if (j - i > 1 && j < name.length && /[a-z]/.test(name[j])) j--;
      tokens.push(...segmentAcronyms(name.slice(i, j)));
      i = j;
    } else {
      let j = i;
      while (j < name.length && /[a-z0-9]/.test(name[j])) j++;
      if (j === i) j++; // stray character; keep moving
      tokens.push(name.slice(i, j));
      i = j;
    }
  }
  return tokens;
}

// Mechanical camelCase for fields, functions, and constants.
export function renameIdent(name) {
  const tokens = tokenizeName(name);
  return tokens
    .map((token, index) => {
      if (index === 0) return token.toLowerCase();
      if (token === "UUID" && index === tokens.length - 1) return "UUID";
      if (KEPT_ACRONYMS.has(token)) return token;
      if (/^[A-Z][A-Z0-9]+$/.test(token)) {
        // Table acronyms and unlisted acronym runs alike camelize
        // inside a name (UserID -> userId, KeysModeAWSSM ->
        // keysModeAwssm).
        return token[0] + token.slice(1).toLowerCase();
      }
      return token;
    })
    .join("");
}

// --- Go source parsing ---

// Blank out comments, preserving strings, rune literals, raw
// strings (struct tags), and newlines, so offsets stay meaningful.
function stripComments(src) {
  const out = src.split("");
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      i++;
      while (i < src.length && src[i] !== c) {
        if (c !== "`" && src[i] === "\\") i++;
        i++;
      }
      i++;
    } else if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") out[i++] = " ";
    } else if (c === "/" && src[i + 1] === "*") {
      out[i] = out[i + 1] = " ";
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] !== "\n") out[i] = " ";
        i++;
      }
      if (i < src.length) {
        out[i] = out[i + 1] = " ";
        i += 2;
      }
    } else {
      i++;
    }
  }
  return out.join("");
}

function parseImports(src) {
  const imports = new Map(); // local alias -> import path
  const dotImports = [];
  const add = (text) => {
    const m = /^(?:(\w+|\.|_)\s+)?"([^"]+)"$/.exec(text.trim());
    if (!m) return;
    const path = m[2];
    if (m[1] === ".") {
      dotImports.push(path);
      return;
    }
    if (m[1] === "_") return;
    const alias = m[1] ?? path.split("/").pop();
    imports.set(alias, path);
  };
  for (const block of src.matchAll(/\bimport\s*\(([^)]*)\)/g)) {
    for (const line of block[1].split("\n")) {
      if (line.trim()) add(line);
    }
  }
  for (const m of src.matchAll(/\bimport\s+((?:[\w.]+\s+)?"[^"]+")/g)) {
    add(m[1]);
  }
  return { imports, dotImports };
}

// Brace depth before each offset, ignoring strings/runes/raw
// strings, so top-level declarations can be told apart from
// function-local ones (a grouped type inside a function body is
// not a package type and must not be collected).
function braceDepths(src) {
  const depths = new Int32Array(src.length + 1);
  let depth = 0;
  let i = 0;
  while (i < src.length) {
    depths[i] = depth;
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      i++;
      while (i < src.length && src[i] !== c) {
        depths[i] = depth;
        if (c !== "`" && src[i] === "\\") {
          i++;
          if (i < src.length) depths[i] = depth;
        }
        i++;
      }
      if (i < src.length) depths[i] = depth;
      i++;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") depth--;
    i++;
  }
  depths[src.length] = depth;
  return depths;
}

// Type expression parser. AST kinds: named {pkg, name}, ptr, slice,
// array {len}, map {key, value}, struct {fields}, interface
// {empty}, unsupported {goType}.
function parseTypeExpr(text, where) {
  let pos = 0;
  const fail = (msg) => {
    throw new Error(`generate-marshal: ${where}: ${msg} in type ${JSON.stringify(text)}`);
  };
  const skipWs = () => {
    while (pos < text.length && /\s/.test(text[pos])) pos++;
  };
  const ident = () => {
    skipWs();
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(pos));
    if (!m) fail("expected identifier");
    pos += m[0].length;
    return m[0];
  };
  const parse = () => {
    skipWs();
    const rest = text.slice(pos);
    if (rest.startsWith("*")) {
      pos++;
      return { kind: "ptr", elem: parse() };
    }
    if (rest.startsWith("[]")) {
      pos += 2;
      return { kind: "slice", elem: parse() };
    }
    const arr = /^\[(\d+)\]/.exec(rest);
    if (arr) {
      pos += arr[0].length;
      return { kind: "array", len: Number(arr[1]), elem: parse() };
    }
    if (/^map\s*\[/.test(rest)) {
      pos += rest.indexOf("[") + 1;
      const key = parse();
      skipWs();
      if (text[pos] !== "]") fail("expected ] in map type");
      pos++;
      return { kind: "map", key, value: parse() };
    }
    if (/^struct\s*\{/.test(rest)) {
      const open = pos + rest.indexOf("{");
      const close = matchBrace(text, open);
      if (close < 0) fail("unbalanced struct type");
      const body = text.slice(open + 1, close);
      pos = close + 1;
      return { kind: "struct", fields: parseStructFields(body, where) };
    }
    if (/^interface\s*\{/.test(rest)) {
      const open = pos + rest.indexOf("{");
      const close = matchBrace(text, open);
      if (close < 0) fail("unbalanced interface type");
      const body = text.slice(open + 1, close).trim();
      pos = close + 1;
      return { kind: "interface", empty: body === "" };
    }
    if (/^(chan|<-chan|func|<-)/.test(rest)) {
      // Consume the remainder as one unsupported type. chan/func
      // kinds are never empty for omitempty and always error on
      // marshal, even when nil (Go isEmptyValue has no chan/func
      // case and the encoder is chosen by type).
      const goType = rest.trim();
      pos = text.length;
      return { kind: "unsupported", goType, unsupportedKind: "chanfunc" };
    }
    if (rest.startsWith("(")) {
      pos++;
      const inner = parse();
      skipWs();
      if (text[pos] !== ")") fail("expected )");
      pos++;
      return inner;
    }
    const first = ident();
    skipWs();
    if (text[pos] === ".") {
      pos++;
      const name = ident();
      return { kind: "named", pkg: first, name };
    }
    if (text[pos] === "[") fail("generic types are not supported");
    return { kind: "named", pkg: null, name: first };
  };
  const ast = parse();
  skipWs();
  if (pos < text.length) fail("trailing text");
  return ast;
}

function matchBrace(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      i++;
      while (i < text.length && text[i] !== c) {
        if (c !== "`" && text[i] === "\\") i++;
        i++;
      }
    } else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Struct field list: each entry {names: [...], embedded, type, tag}.
// names is empty for an embedded field.
function parseStructFields(body, where) {
  const fields = [];
  // Split into logical lines: a field ends at a newline with all
  // brackets balanced.
  const lines = [];
  let current = "";
  let depth = 0;
  for (const line of body.split("\n")) {
    current += (current ? "\n" : "") + line;
    for (const c of line) {
      if (c === "{" || c === "[" || c === "(") depth++;
      else if (c === "}" || c === "]" || c === ")") depth--;
    }
    if (depth <= 0) {
      depth = 0;
      if (current.trim()) lines.push(current.trim());
      current = "";
    }
  }
  if (current.trim()) lines.push(current.trim());
  for (const line of lines) {
    // Semicolon-separated fields on one line (rare, gofmt splits
    // them, but a fixture may not): each part carries its own tag;
    // a tag belongs only to the field declaration before it.
    for (const part of splitTopLevelSemicolons(line)) {
      let rest = part.trim();
      if (!rest) continue;
      let tag = null;
      const tagMatch = /`([^`]*)`\s*$/.exec(rest);
      if (tagMatch) {
        tag = tagMatch[1];
        rest = rest.slice(0, tagMatch.index).trim();
      }
      fields.push(parseStructField(rest, tag, where));
    }
  }
  return fields;
}

// Split on semicolons at bracket depth 0, outside string/rune/raw
// literals (a struct tag may itself contain a semicolon).
function splitTopLevelSemicolons(text) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      i++;
      while (i < text.length && text[i] !== c) {
        if (c !== "`" && text[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (c === "{" || c === "[" || c === "(") depth++;
    else if (c === "}" || c === "]" || c === ")") depth--;
    else if (c === ";" && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function parseStructField(text, tag, where) {
  // Named: "A, B Type" / "A Type". Embedded: "Type" / "*pkg.Type".
  const m = /^([A-Za-z_][A-Za-z0-9_]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_]*)*)\s+([\s\S]+)$/.exec(text);
  if (m && !/^(map|chan|func|struct|interface)\b/.test(m[2].trim()) || (m && m[1].includes(","))) {
    return {
      names: m[1].split(",").map((s) => s.trim()),
      embedded: false,
      type: parseTypeExpr(m[2].trim(), where),
      tag,
    };
  }
  if (m && /^[A-Za-z_][A-Za-z0-9_]*$/.test(m[1]) && /^(map|chan|func|struct|interface)\b/.test(m[2].trim())) {
    return {
      names: [m[1]],
      embedded: false,
      type: parseTypeExpr(m[2].trim(), where),
      tag,
    };
  }
  return { names: [], embedded: true, type: parseTypeExpr(text, where), tag };
}

// strconv.Unquote for a struct-tag value: Go escapes are
// interpreted before the json tag is split, so json:"a\x3cb" is
// the name a<b and json:"x\x2comitempty" carries the omitempty
// option. \x and octal escapes are bytes (a UTF-8 sequence split
// across them decodes as one rune; an invalid byte becomes
// U+FFFD, which isValidTagName then rejects, as Go's rune scan
// rejects the invalid byte). An invalid escape is a malformed
// tag: null, which StructTag.Get reports as "".
function unquoteGoString(quoted) {
  const bytes = [];
  const encoder = new TextEncoder();
  const pushRune = (cp) => {
    for (const b of encoder.encode(String.fromCodePoint(cp))) bytes.push(b);
  };
  const hex = (text) => (/^[0-9a-fA-F]+$/.test(text)
    ? parseInt(text, 16)
    : null);
  let i = 1;
  const end = quoted.length - 1;
  while (i < end) {
    const c = quoted[i];
    if (c !== "\\") {
      if (c === '"' || c === "\n") return null;
      const cp = quoted.codePointAt(i);
      pushRune(cp);
      i += cp > 0xffff ? 2 : 1;
      continue;
    }
    const esc = quoted[i + 1];
    const simple = {
      a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11,
      "\\": 92, '"': 34,
    }[esc];
    if (simple !== undefined) {
      bytes.push(simple);
      i += 2;
    } else if (esc === "x") {
      const v = hex(quoted.slice(i + 2, i + 4));
      if (v === null || i + 4 > end) return null;
      bytes.push(v);
      i += 4;
    } else if (esc >= "0" && esc <= "7") {
      const text = quoted.slice(i + 1, i + 4);
      if (!/^[0-7]{3}$/.test(text)) return null;
      const v = parseInt(text, 8);
      if (v > 255) return null;
      bytes.push(v);
      i += 4;
    } else if (esc === "u" || esc === "U") {
      const width = esc === "u" ? 4 : 8;
      const v = hex(quoted.slice(i + 2, i + 2 + width));
      if (v === null || i + 2 + width > end || v > 0x10ffff) return null;
      pushRune(v >= 0xd800 && v <= 0xdfff ? 0xfffd : v);
      i += 2 + width;
    } else {
      return null;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

// reflect.StructTag.Get: a malformed tag yields "" (no json tag),
// and a json:"..." inside another key's value is not a json tag.
function structTagValue(tag, key) {
  let rest = tag;
  while (rest !== "") {
    let i = 0;
    while (i < rest.length && rest[i] === " ") i++;
    rest = rest.slice(i);
    if (rest === "") break;
    i = 0;
    while (
      i < rest.length && rest[i] > " " && rest[i] !== ":" &&
      rest[i] !== '"' && rest[i] !== "\x7f"
    ) i++;
    if (i === 0 || i + 1 >= rest.length || rest[i] !== ":" ||
        rest[i + 1] !== '"') break;
    const name = rest.slice(0, i);
    rest = rest.slice(i + 1);
    i = 1;
    while (i < rest.length && rest[i] !== '"') {
      if (rest[i] === "\\") i++;
      i++;
    }
    if (i >= rest.length) break;
    const quoted = rest.slice(0, i + 1);
    rest = rest.slice(i + 1);
    if (key === name) {
      return unquoteGoString(quoted);
    }
  }
  return null;
}

// Go isValidTag: a name with other characters is discarded and the
// field name is used instead (options still apply).
function isValidTagName(name) {
  for (const c of name) {
    if ("!#$%&()*+-./:;<=>?@[]^_{|}~ ".includes(c)) continue;
    if (/[\p{L}\p{N}]/u.test(c)) continue;
    return false;
  }
  return true;
}

function jsonTag(tag) {
  if (!tag) return null;
  const value = structTagValue(tag, "json");
  if (value === null || value === "") return null;
  // Only the exact tag "-" skips the field; "-," and "-,omitempty"
  // name the field "-" literally.
  if (value === "-") return { name: "-", options: new Set(), skip: true };
  const [rawName, ...options] = value.split(",");
  const name = isValidTagName(rawName) ? rawName : "";
  return { name, options: new Set(options), skip: false };
}

// Whether a build constraint definitely excludes the file from a
// normal build because it requires the ignore tag (the
// //go:build ignore generator-script convention). Evaluated
// three-valued with ignore=false and every other tag unknown:
// only an expression false under all other-tag assignments
// counts, so //go:build linux || ignore still builds on linux
// and //go:build !ignore is not excluded. Constraints count only
// in the leading comment block, separated from the package
// clause by a blank line, as the go tool requires.
export function hasBuildIgnore(src) {
  const lines = src.split("\n");
  const pkgIndex = lines.findIndex((l) => /^\s*package\s+\w+/.test(l));
  if (pkgIndex < 0) return false;
  const leading = lines.slice(0, pkgIndex);
  const goBuild = [];
  const plusBuild = [];
  let constraintIndex = -1;
  leading.forEach((line, index) => {
    const go = /^\s*\/\/go:build\s+(.+?)\s*$/.exec(line);
    const plus = /^\s*\/\/\s*\+build\s+(.+?)\s*$/.exec(line);
    if (go) {
      goBuild.push(go[1]);
      constraintIndex = index;
    } else if (plus) {
      plusBuild.push(plus[1]);
      constraintIndex = index;
    }
  });
  if (constraintIndex < 0) return false;
  if (!leading.slice(constraintIndex + 1).some((l) => l.trim() === "")) {
    return false;
  }
  const tagValue = (tag) => (tag === "ignore" ? false : null);
  const not = (v) => (v === null ? null : !v);
  const and = (a, b) =>
    a === false || b === false ? false : a === true && b === true ? true : null;
  const or = (a, b) =>
    a === true || b === true ? true : a === false && b === false ? false : null;
  if (goBuild.length) {
    // Multiple //go:build lines are invalid Go; AND them anyway.
    let overall = true;
    for (const expr of goBuild) {
      const tokens = expr.match(/&&|\|\||!|\(|\)|[A-Za-z0-9_.]+/g) ?? [];
      let pos = 0;
      const parseOr = () => {
        let v = parseAnd();
        while (tokens[pos] === "||") {
          pos++;
          v = or(v, parseAnd());
        }
        return v;
      };
      const parseAnd = () => {
        let v = parseUnary();
        while (tokens[pos] === "&&") {
          pos++;
          v = and(v, parseUnary());
        }
        return v;
      };
      const parseUnary = () => {
        if (tokens[pos] === "!") {
          pos++;
          return not(parseUnary());
        }
        if (tokens[pos] === "(") {
          pos++;
          const v = parseOr();
          if (tokens[pos] === ")") pos++;
          return v;
        }
        return tagValue(tokens[pos++]);
      };
      overall = and(overall, parseOr());
    }
    return overall === false;
  }
  // // +build: lines AND, space-separated groups OR, commas AND.
  let overall = true;
  for (const line of plusBuild) {
    let lineValue = false;
    for (const group of line.split(/\s+/)) {
      let groupValue = true;
      for (const term of group.split(",")) {
        const v = term.startsWith("!")
          ? not(tagValue(term.slice(1)))
          : tagValue(term);
        groupValue = and(groupValue, v);
      }
      lineValue = or(lineValue, groupValue);
    }
    overall = and(overall, lineValue);
  }
  return overall === false;
}

// Parse one Go file into {pkg, imports, dotImports, decls, methods}
// where decls maps a type name to {name, ast, alias, file} and
// methods maps a receiver type name to a Map of method name to
// file. Only top-level type and method declarations are read;
// function-local types are not package types. Duplicate type or
// method declarations are explicit errors: they can only arise
// from build-tag/GOOS file variants the generator does not
// evaluate, and silently keeping one would misgenerate.
export function parseGoFile(src, file) {
  const clean = stripComments(src);
  const pkgMatch = /^\s*package\s+(\w+)/m.exec(clean);
  if (!pkgMatch) throw new Error(`generate-marshal: ${file}: no package clause`);
  const depths = braceDepths(clean);
  const decls = new Map();
  const addDecl = (name, exprText, alias) => {
    if (decls.has(name)) {
      throw new Error(
        `generate-marshal: ${file}: duplicate type declaration ${name}`,
      );
    }
    const expr = exprText.trim();
    if (/^\[/.test(expr) && !/^\[\d+\]/.test(expr) && !/^\[\]/.test(expr)) {
      throw new Error(
        `generate-marshal: ${file} type ${name}: generic types are not supported`,
      );
    }
    const ast = parseTypeExpr(expr, `${file} type ${name}`);
    decls.set(name, { name, ast, alias, file });
  };
  // Grouped: type ( Name Expr \n ... ), top level only.
  for (const m of clean.matchAll(/(?:^|\n)[ \t]*type[ \t]*\(/g)) {
    if (depths[m.index + m[0].indexOf("type")] !== 0) continue;
    const open = m.index + m[0].length - 1;
    const close = matchParen(clean, open);
    const body = clean.slice(open + 1, close);
    for (const line of logicalLines(body)) {
      const dm = /^([A-Za-z_][A-Za-z0-9_]*)\s*(=)?\s*([\s\S]+)$/.exec(line);
      if (dm) addDecl(dm[1], dm[3], dm[2] === "=");
    }
  }
  // Single: type Name Expr (Expr may be a struct/interface block),
  // top level only.
  for (const m of clean.matchAll(
    /(?:^|\n)[ \t]*type[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*(=)?[ \t]*/g,
  )) {
    if (depths[m.index + m[0].indexOf("type")] !== 0) continue;
    const start = m.index + m[0].length;
    const exprText = readTypeDeclExpr(clean, start);
    addDecl(m[1], exprText, m[2] === "=");
  }
  const methods = new Map();
  const methodRe =
    /(?:^|\n)[ \t]*func[ \t]*\([ \t]*(?:[A-Za-z_][A-Za-z0-9_]*[ \t]+)?\*?[ \t]*([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?[ \t]*\)[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*\(/g;
  for (const m of clean.matchAll(methodRe)) {
    if (depths[m.index + m[0].indexOf("func")] !== 0) continue;
    const [, receiver, method] = m;
    if (!methods.has(receiver)) methods.set(receiver, new Map());
    const byName = methods.get(receiver);
    if (byName.has(method)) {
      throw new Error(
        `generate-marshal: ${file}: duplicate method declaration ${receiver}.${method}`,
      );
    }
    byName.set(method, { file, signature: clean.slice(m.index + m[0].length - 1, m.index + m[0].length + 1000) });
  }
  const { imports, dotImports } = parseImports(clean);
  return { pkg: pkgMatch[1], imports, dotImports, decls, methods };
}

// Canonical form of a named type for signature comparison: an
// alias is the identical type, so type Bytes = []byte and
// type Err = error in a MarshalJSON signature implement
// encoding/json.Marshaler exactly as []byte/error do, while a
// defined type Bytes []byte does not. Alias chains are followed
// across packages; unresolved external names stay distinct.
function canonicalNamedType(pkg, name, env, seen = new Set()) {
  if (!env) return pkg ? `${pkg}.${name}` : name === "byte" ? "uint8" : name;
  const resolved = resolveDecl({ kind: "named", pkg, name }, env);
  if (resolved) {
    const { decl, ctx: declCtx } = resolved;
    const key = `${declCtx.dir}:${decl.name}`;
    if (seen.has(key)) return `${declCtx.pkg}.${decl.name}`;
    if (decl.alias) {
      return canonicalTypeAst(
        decl.ast, declEnv(env, decl, declCtx), new Set([...seen, key]),
      );
    }
    return `${declCtx.pkg}.${decl.name}`;
  }
  if (pkg) return `${packageNameOf(env, pkg)}.${name}`;
  return name === "byte" ? "uint8" : name;
}

function canonicalTypeAst(ast, env, seen = new Set()) {
  switch (ast.kind) {
    case "named":
      return canonicalNamedType(ast.pkg, ast.name, env, seen);
    case "slice":
      return `[]${canonicalTypeAst(ast.elem, env, seen)}`;
    case "array":
      return `[${ast.len}]${canonicalTypeAst(ast.elem, env, seen)}`;
    case "ptr":
      return `*${canonicalTypeAst(ast.elem, env, seen)}`;
    case "map":
      return `map[${canonicalTypeAst(ast.key, env, seen)}]${canonicalTypeAst(ast.value, env, seen)}`;
    default:
      return ast.kind;
  }
}

function canonicalTypeText(text, env) {
  let rest = text.trim();
  if (rest.startsWith("(") && matchParen(rest, 0) === rest.length - 1) {
    rest = rest.slice(1, -1).trim();
  }
  if (rest.startsWith("[]")) {
    return `[]${canonicalTypeText(rest.slice(2), env)}`;
  }
  if (rest.startsWith("*")) {
    return `*${canonicalTypeText(rest.slice(1), env)}`;
  }
  const named = /^([A-Za-z_][A-Za-z0-9_]*)(?:\.([A-Za-z_][A-Za-z0-9_]*))?$/.exec(rest);
  if (named) {
    return named[2]
      ? canonicalNamedType(named[1], named[2], env)
      : canonicalNamedType(null, named[1], env);
  }
  return rest.replace(/\s+/g, " ");
}

function splitTopLevelCommas(text) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      i++;
      while (i < text.length && text[i] !== c) {
        if (c !== "`" && text[i] === "\\") i++;
        i++;
      }
      continue;
    }
    if (c === "{" || c === "[" || c === "(") depth++;
    else if (c === "}" || c === "]" || c === ")") depth--;
    else if (c === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

// One parameter/result entry ("data Bytes", "[]byte", "err Err")
// to its canonical type. A leading name is stripped unless it is
// a type keyword (chan []byte is a channel type, not a name).
function signatureEntryType(entry, env) {
  const text = entry.trim();
  const m = /^([A-Za-z_][A-Za-z0-9_]*)\s+([\s\S]+)$/.exec(text);
  if (m && !/^(map|chan|func|struct|interface)$/.test(m[1])) {
    return canonicalTypeText(m[2], env);
  }
  return canonicalTypeText(text, env);
}

function parseMethodSignature(sig, env) {
  if (!sig.startsWith("(")) return null;
  const close = matchParen(sig, 0);
  if (close < 0) return null;
  const paramsText = sig.slice(1, close).trim();
  const params = paramsText
    ? splitTopLevelCommas(paramsText).map((e) => signatureEntryType(e, env))
    : [];
  const rest = sig.slice(close + 1).trim();
  let results;
  if (rest.startsWith("(")) {
    const resultsClose = matchParen(rest, 0);
    if (resultsClose < 0) return null;
    const resultsText = rest.slice(1, resultsClose).trim();
    results = resultsText
      ? splitTopLevelCommas(resultsText).map((e) => signatureEntryType(e, env))
      : [];
  } else {
    const m = /^(\[\]\s*[A-Za-z_][A-Za-z0-9_.]*|[A-Za-z_][A-Za-z0-9_.]*)/.exec(rest);
    results = m ? [canonicalTypeText(m[1], env)] : [];
  }
  return { params, results };
}

// Whether a recorded method has the exact encoding/json interface
// signature (a same-named method with another signature does not
// implement the interface and does not affect encoding). Alias
// spellings of []byte/error/bool count; a method declared on an
// alias receiver is a method of the aliased type.
function hasJsonMethod(methods, receiver, method, env, ctx) {
  let entry = methods?.get(receiver)?.get(method);
  if (!entry && ctx) {
    for (const decl of ctx.decls.values()) {
      if (!decl.alias || decl.ast.kind !== "named" || decl.ast.pkg) continue;
      let target = decl.ast.name;
      const seen = new Set([decl.name]);
      while (ctx.decls.get(target)?.alias &&
             ctx.decls.get(target).ast.kind === "named" &&
             !ctx.decls.get(target).ast.pkg &&
             !seen.has(target)) {
        seen.add(target);
        target = ctx.decls.get(target).ast.name;
      }
      if (target === receiver) {
        entry = methods?.get(decl.name)?.get(method);
        if (entry) break;
      }
    }
  }
  if (!entry) return false;
  const methodEnv = env && ctx
    ? { ...env, ctx, fromParsed: ctx.files.get(entry.file) ?? env.fromParsed }
    : env;
  const parsed = parseMethodSignature(entry.signature, methodEnv);
  if (!parsed) return false;
  const expected = {
    MarshalJSON: { params: [], results: ["[]uint8", "error"] },
    MarshalText: { params: [], results: ["[]uint8", "error"] },
    UnmarshalJSON: { params: ["[]uint8"], results: ["error"] },
    UnmarshalText: { params: ["[]uint8"], results: ["error"] },
    IsZero: { params: [], results: ["bool"] },
  }[method];
  if (!expected) return false;
  return JSON.stringify(parsed) === JSON.stringify(expected);
}

const JSON_METHODS = [
  "MarshalJSON", "UnmarshalJSON", "MarshalText", "UnmarshalText",
];

function matchParen(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      i++;
      while (i < text.length && text[i] !== c) {
        if (c !== "`" && text[i] === "\\") i++;
        i++;
      }
    } else if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function logicalLines(body) {
  const lines = [];
  let current = "";
  let depth = 0;
  for (const line of body.split("\n")) {
    current += (current ? "\n" : "") + line;
    for (const c of line) {
      if (c === "{" || c === "[" || c === "(") depth++;
      else if (c === "}" || c === "]" || c === ")") depth--;
    }
    if (depth <= 0) {
      depth = 0;
      if (current.trim()) lines.push(current.trim());
      current = "";
    }
  }
  if (current.trim()) lines.push(current.trim());
  return lines;
}

function readTypeDeclExpr(src, start) {
  let depth = 0;
  let i = start;
  while (i < src.length) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") {
      i++;
      while (i < src.length && src[i] !== c) {
        if (c !== "`" && src[i] === "\\") i++;
        i++;
      }
      i++;
      continue;
    }
    if (c === "{" || c === "[" || c === "(") depth++;
    else if (c === "}" || c === "]" || c === ")") depth--;
    else if (c === "\n" && depth <= 0) break;
    i++;
  }
  return src.slice(start, i);
}

// --- Package context ---

function findRepoRoot(fromDir) {
  let dir = fromDir;
  for (;;) {
    if (existsSync(join(dir, "go.mod"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`generate-marshal: no go.mod above ${fromDir}`);
    }
    dir = parent;
  }
}

const packageCache = new Map();

// Load every non-test .go file of the package in dir (same package
// name as the target file; _test.go and other-package files are not
// part of the production type set).
function loadPackage(dir, pkgName) {
  const key = `${dir}:${pkgName}`;
  if (packageCache.has(key)) return packageCache.get(key);
  const decls = new Map();
  const methods = new Map();
  const files = new Map(); // file path -> parsed file
  for (const entry of readdirSync(dir).sort()) {
    if (!entry.endsWith(".go") || entry.endsWith("_test.go")) continue;
    const file = join(dir, entry);
    const src = readFileSync(file, "utf8");
    // A //go:build ignore file (generator script, often package
    // main in the same directory) is not part of the package
    // build: its types and methods must not pollute or duplicate
    // the package type set.
    if (hasBuildIgnore(src)) continue;
    const parsed = parseGoFile(src, file);
    if (parsed.pkg !== pkgName) continue;
    files.set(file, parsed);
    for (const [name, decl] of parsed.decls) {
      if (decls.has(name)) {
        throw new Error(
          `generate-marshal: duplicate type declaration ${pkgName}.${name} in ${decls.get(name).file} and ${file} (build-tag/GOOS variants are not evaluated)`,
        );
      }
      decls.set(name, decl);
    }
    for (const [receiver, byName] of parsed.methods) {
      if (!methods.has(receiver)) methods.set(receiver, new Map());
      for (const [method, entry2] of byName) {
        if (methods.get(receiver).has(method)) {
          throw new Error(
            `generate-marshal: duplicate method declaration ${pkgName}.${receiver}.${method} in ${methods.get(receiver).get(method).file} and ${file} (build-tag/GOOS variants are not evaluated)`,
          );
        }
        methods.get(receiver).set(method, entry2);
      }
    }
  }
  const ctx = { dir, pkg: pkgName, decls, files, methods };
  packageCache.set(key, ctx);
  return ctx;
}

function moduleName(root) {
  const m = /^module\s+(\S+)/m.exec(readFileSync(join(root, "go.mod"), "utf8"));
  return m ? m[1] : "";
}

// Resolve an imported package alias used in `fromFile` to its
// directory inside this module, or null for stdlib/external.
function importedPackageDir(root, module, fromParsed, alias) {
  const path = fromParsed.imports.get(alias);
  if (!path) return null;
  if (path === module) return root;
  if (path.startsWith(module + "/")) {
    return join(root, ...path.slice(module.length + 1).split("/"));
  }
  return null;
}

// --- Frozen type table / classification ---
//
// A classified type: {form, goType, ...} with form one of string,
// bool, bigint (int/uint/int64/uint64/Duration), number (narrow
// ints), float, bytes, raw, time, struct {name, pkg, declFile,
// decl}, slice {elem}, array {len, elem}, map {key, value}, ptr
// {elem}, any, unsupported. goType is the reflect type string Go's
// errors name.

const BIGINT_KINDS = new Map([
  ["int", "int"], ["uint", "uint"], ["int64", "int64"],
  ["uint64", "uint64"], ["uintptr", "uintptr"],
]);
const NUMBER_KINDS = new Map([
  ["int8", [8, true]], ["int16", [16, true]], ["int32", [32, true]],
  ["rune", [32, true]], ["uint8", [8, false]], ["byte", [8, false]],
  ["uint16", [16, false]], ["uint32", [32, false]],
]);

// Reflect type string for error messages. A qualified name's
// package is resolved through the importing file's import table:
// the alias is not the package name (t "time" is time.Time, and
// example.com/time is not the stdlib time package). For external
// packages the last path segment is the best available guess at
// the package name (a version suffix segment is skipped).
function packageNameOf(env, alias) {
  const path = env.fromParsed.imports.get(alias);
  if (!path) return alias;
  const parts = path.split("/");
  let base = parts[parts.length - 1];
  if (/^v\d+$/.test(base) && parts.length > 1) base = parts[parts.length - 2];
  return base;
}

function goTypeOf(ast, env) {
  switch (ast.kind) {
    case "named":
      return ast.pkg
        ? `${packageNameOf(env, ast.pkg)}.${ast.name}`
        : isBuiltin(ast.name) && !env.ctx.decls.has(ast.name)
          ? ast.name
          : `${env.ctx.pkg}.${ast.name}`;
    case "ptr": return `*${goTypeOf(ast.elem, env)}`;
    case "slice": return `[]${goTypeOf(ast.elem, env)}`;
    case "array": return `[${ast.len}]${goTypeOf(ast.elem, env)}`;
    case "map": return `map[${goTypeOf(ast.key, env)}]${goTypeOf(ast.value, env)}`;
    case "interface": return ast.empty ? "interface {}" : "interface { ... }";
    case "unsupported": return ast.goType;
    case "struct": return "struct { ... }";
    default: return ast.kind;
  }
}

function isBuiltin(name) {
  return BIGINT_KINDS.has(name) || NUMBER_KINDS.has(name) ||
    ["string", "bool", "float32", "float64", "complex64", "complex128",
     "any", "error"].includes(name);
}

function classify(ast, env, seen = new Set()) {
  const goType = goTypeOf(ast, env);
  switch (ast.kind) {
    case "ptr":
      return { form: "ptr", goType, elem: classify(ast.elem, env, seen) };
    case "slice": {
      const elem = classify(ast.elem, env, seen);
      if (isByteElem(ast.elem, env)) {
        return { form: "bytes", goType, elemGoType: elem.goType };
      }
      return { form: "slice", goType, elem };
    }
    case "array":
      return { form: "array", goType, len: ast.len, elem: classify(ast.elem, env, seen) };
    case "map": {
      const key = classify(ast.key, env, seen);
      if (key.form === "time") {
        // Go supports time.Time map keys through TextMarshaler;
        // emitting the unsupported-key error would be wrong.
        throw new Error(
          `generate-marshal: map key type ${key.goType} (TextMarshaler key) is not supported`,
        );
      }
      return {
        form: "map", goType, key,
        value: classify(ast.value, env, seen),
      };
    }
    case "interface":
      return ast.empty
        ? { form: "any", goType: "interface {}" }
        : { form: "unsupported", goType, unsupportedKind: "interface" };
    case "unsupported":
      return {
        form: "unsupported", goType: ast.goType,
        unsupportedKind: ast.unsupportedKind ?? "chanfunc",
      };
    case "struct":
      throw new Error(
        "generate-marshal: anonymous struct field types are not supported; name the struct",
      );
    case "named":
      return classifyNamed(ast, env, seen, goType);
    default:
      throw new Error(`generate-marshal: unknown type kind ${ast.kind}`);
  }
}

function isByteElem(ast, env, seen = new Set()) {
  if (ast.kind !== "named") return false;
  if (!ast.pkg && !env.ctx.decls.has(ast.name)) {
    return ast.name === "byte" || ast.name === "uint8";
  }
  const resolved = resolveDecl(ast, env);
  if (!resolved || resolved.decl.alias === undefined) return false;
  const key = `${resolved.ctx.dir}:${resolved.decl.name}`;
  if (seen.has(key)) return false;
  const declEnv = {
    ...env, ctx: resolved.ctx,
    fromParsed: resolved.ctx.files.get(resolved.decl.file) ?? env.fromParsed,
  };
  return isByteElem(resolved.decl.ast, declEnv, new Set([...seen, key]));
}

// Find the declaration a named type refers to: {decl, ctx} in its
// own package, or null for builtins and unresolved externals.
function resolveDecl(ast, env) {
  if (!ast.pkg) {
    const decl = env.ctx.decls.get(ast.name);
    return decl ? { decl, ctx: env.ctx } : null;
  }
  const dir = importedPackageDir(env.root, env.module, env.fromParsed, ast.pkg);
  if (!dir || !existsSync(dir)) return null;
  // Never read ee-licensed sources: an ee type is unresolved here
  // and classifyNamed reports it explicitly.
  const relDir = relative(env.root, dir).split(sep).join("/");
  if (relDir === "ee" || relDir.startsWith("ee/") || relDir.includes("/ee/")) {
    return null;
  }
  // The package name is whatever its files declare; probe with the
  // alias first, then every package found in the directory
  // (build-ignored files declare no package types).
  let pkgCtx = loadPackage(dir, ast.pkg);
  if (!pkgCtx.decls.has(ast.name)) {
    const probed = new Set([ast.pkg]);
    for (const entry of readdirSync(dir).sort()) {
      if (!entry.endsWith(".go") || entry.endsWith("_test.go")) continue;
      const src = readFileSync(join(dir, entry), "utf8");
      if (hasBuildIgnore(src)) continue;
      const parsed = parseGoFile(src, entry);
      if (probed.has(parsed.pkg)) continue;
      probed.add(parsed.pkg);
      pkgCtx = loadPackage(dir, parsed.pkg);
      if (pkgCtx.decls.has(ast.name)) break;
    }
  }
  const decl = pkgCtx.decls.get(ast.name);
  return decl ? { decl, ctx: pkgCtx } : null;
}

function declEnv(env, decl, declCtx) {
  return {
    ...env, ctx: declCtx,
    fromParsed: declCtx.files.get(decl.file) ?? env.fromParsed,
  };
}

// Classify a declared type. An alias is the identical type. A
// defined type keeps its own name in Go errors and does not
// inherit methods: over json.RawMessage it is a plain []byte
// (base64), over a struct it is a distinct struct type with its
// own generated pair, over time.Time it is an empty struct Go
// marshals as {} - which the TS shape cannot represent, so that
// one is an explicit error instead of a silent approximation.
function classifyDecl(decl, declCtx, env, seen) {
  const key = `${declCtx.dir}:${decl.name}`;
  if (seen.has(key)) {
    throw new Error(
      `generate-marshal: recursive named type ${declCtx.pkg}.${decl.name} without a struct`,
    );
  }
  const innerEnv = declEnv(env, decl, declCtx);
  const nextSeen = new Set([...seen, key]);
  if (decl.ast.kind === "struct") {
    if (decl.alias) {
      throw new Error(
        `generate-marshal: alias to anonymous struct ${declCtx.pkg}.${decl.name} is not supported`,
      );
    }
    return {
      form: "struct", goType: `${declCtx.pkg}.${decl.name}`,
      name: decl.name, pkg: declCtx.pkg, decl, declCtx,
    };
  }
  const inner = classify(decl.ast, innerEnv, nextSeen);
  if (decl.alias) return inner;
  const goType = `${declCtx.pkg}.${decl.name}`;
  if (inner.form === "time") {
    throw new Error(
      `generate-marshal: defined type ${goType} over time.Time is not supported (Go marshals it as {}); use time.Time or a hand-written pair`,
    );
  }
  if (inner.form === "raw") {
    return { form: "bytes", goType, elemGoType: "uint8" };
  }
  if (inner.form === "struct") {
    return {
      ...inner, goType, name: decl.name, pkg: declCtx.pkg,
      definedDecl: decl, definedCtx: declCtx,
    };
  }
  return { ...inner, goType };
}

function classifyNamed(ast, env, seen, goType) {
  if (ast.pkg) {
    const path = env.fromParsed.imports.get(ast.pkg);
    if (!path) {
      throw new Error(
        `generate-marshal: undefined package alias ${ast.pkg} in type ${ast.pkg}.${ast.name} (not in the file's imports)`,
      );
    }
    // Stdlib identity comes from the import path, never the alias:
    // t "time" is time.Time; example.com/time.Time is not.
    if (path === "time" && ast.name === "Time") {
      return { form: "time", goType: "time.Time" };
    }
    if (path === "time" && ast.name === "Duration") {
      return { form: "bigint", goType: "time.Duration", signed: true };
    }
    if (path === "encoding/json" && ast.name === "RawMessage") {
      return { form: "raw", goType: "json.RawMessage" };
    }
    const resolved = resolveDecl(ast, env);
    if (resolved) return classifyDecl(resolved.decl, resolved.ctx, env, seen);
    if (path === env.module || path.startsWith(env.module + "/")) {
      throw new Error(
        `generate-marshal: type ${ast.pkg}.${ast.name} not found in module package ${path} (build-tagged or function-local declaration?)`,
      );
    }
    // External named type outside the frozen table (io.ReadCloser
    // and friends): the generator cannot encode it. Marshal of nil
    // is null, non-nil is unsupported; decode is readUnsupported.
    // Recorded divergence: Go would marshal the dynamic/field
    // shape. Embedded external types are rejected in collectFields
    // because Go flattens structs but names interfaces.
    return { form: "unsupported", goType, unsupportedKind: "external" };
  }
  // A package-level declaration shadows a builtin of the same name.
  const decl = env.ctx.decls.get(ast.name);
  if (decl) return classifyDecl(decl, env.ctx, env, seen);
  if (ast.name === "string") return { form: "string", goType };
  if (ast.name === "bool") return { form: "bool", goType };
  if (BIGINT_KINDS.has(ast.name)) {
    return {
      form: "bigint", goType,
      signed: !ast.name.startsWith("uint") && ast.name !== "uintptr",
    };
  }
  if (NUMBER_KINDS.has(ast.name)) {
    const [bits, signed] = NUMBER_KINDS.get(ast.name);
    return { form: "number", goType, bits, signed };
  }
  if (ast.name === "float32" || ast.name === "float64") {
    return { form: "float", goType, bits: ast.name === "float32" ? 32 : 64 };
  }
  if (ast.name === "any") return { form: "any", goType: "interface {}" };
  if (ast.name === "complex64" || ast.name === "complex128") {
    return { form: "unsupported", goType, unsupportedKind: "complex" };
  }
  if (ast.name === "error") {
    return { form: "unsupported", goType, unsupportedKind: "interface" };
  }
  throw new Error(
    `generate-marshal: undefined type ${ast.name} in package ${env.ctx.pkg}` +
      (env.fromParsed.dotImports.length
        ? ` (dot imports ${env.fromParsed.dotImports.join(", ")} are not resolved)`
        : " (function-local or build-tagged declaration?)"),
  );
}

// Reject custom encoding/json methods on a type used in a field:
// the generated pair encodes the underlying shape, which would
// silently diverge from Go. Methods on a defined type's underlying
// named type are not inherited and are not checked; composite
// element/key/value types are. An alias is the identical type, so
// its target's methods do apply.
function checkCustomMethods(ast, env, where, seen = new Set()) {
  switch (ast.kind) {
    case "ptr": case "slice": case "array":
      checkCustomMethods(ast.elem, env, where, seen);
      return;
    case "map":
      checkCustomMethods(ast.key, env, where, seen);
      checkCustomMethods(ast.value, env, where, seen);
      return;
    case "named": {
      if (ast.pkg) {
        const path = env.fromParsed.imports.get(ast.pkg);
        if (path === "time" || path === "encoding/json") return;
      }
      const resolved = resolveDecl(ast, env);
      if (!resolved) return;
      const { decl, ctx: declCtx } = resolved;
      for (const method of JSON_METHODS) {
        if (hasJsonMethod(declCtx.methods, decl.name, method, env, declCtx)) {
          throw new Error(
            `generate-marshal: ${where}: ${declCtx.pkg}.${decl.name} has a custom ${method} method; the generated pair would diverge from Go encoding/json - hand-write the pair`,
          );
        }
      }
      const key = `${declCtx.dir}:${decl.name}`;
      if (seen.has(key)) return;
      const nextSeen = new Set([...seen, key]);
      if (decl.alias) {
        checkCustomMethods(decl.ast, declEnv(env, decl, declCtx), where, nextSeen);
      } else if (
        decl.ast.kind === "ptr" || decl.ast.kind === "slice" ||
        decl.ast.kind === "array" || decl.ast.kind === "map"
      ) {
        checkCustomMethods(decl.ast, declEnv(env, decl, declCtx), where, nextSeen);
      }
      return;
    }
    default:
      return;
  }
}

// A custom IsZero() bool method changes ,omitzero semantics:
// encoding/json calls it on the field value, while the generated
// zero check follows reflect IsZero, so reject instead of
// diverging. That covers a pointer field *P (the method set of
// *P includes both value- and pointer-receiver IsZero methods
// of P, and *time.Time), an interface field (any, a named or
// defined interface, error: the dynamic value may implement
// IsZero), and an external named/pointer type whose IsZero and
// interface shape cannot be verified. time.Time itself is
// handled by its zeroTime comparison. A defined type's
// underlying methods are not inherited, and **P / *interface
// have no IsZero in their method set, so those stay nil checks.
function checkIsZeroMethod(ast, env, where, seen = new Set()) {
  const interfaceError = () => new Error(
    `generate-marshal: ${where}: ,omitzero on an interface field is not supported (the dynamic value may implement IsZero() bool); the generated zero check would diverge from Go`,
  );
  const customError = (goType) => new Error(
    `generate-marshal: ${where}: ${goType} has a custom IsZero method; ,omitzero generation would diverge from Go`,
  );
  const externalError = (goType) => new Error(
    `generate-marshal: ${where}: cannot verify the IsZero/interface shape of external type ${goType}; ,omitzero generation would diverge from Go`,
  );
  if (ast.kind === "interface") throw interfaceError();
  if (ast.kind === "ptr") {
    const elem = ast.elem;
    if (elem.kind !== "named") return;
    if (elem.pkg) {
      const path = env.fromParsed.imports.get(elem.pkg);
      if (!path) return; // classify reports the undefined alias
      if (path === "time" && elem.name === "Time") {
        throw customError("time.Time");
      }
      if (
        (path === "time" && elem.name === "Duration") ||
        (path === "encoding/json" && elem.name === "RawMessage")
      ) return;
    }
    const resolved = resolveDecl(elem, env);
    if (!resolved) {
      if (!elem.pkg) return; // builtin or undefined: classify decides
      throw externalError(goTypeOf(elem, env));
    }
    const { decl, ctx: declCtx } = resolved;
    const key = `ptr:${declCtx.dir}:${decl.name}`;
    if (seen.has(key)) return;
    if (decl.alias) {
      checkIsZeroMethod(
        { kind: "ptr", elem: decl.ast },
        declEnv(env, decl, declCtx), where, new Set([...seen, key]),
      );
      return;
    }
    if (hasJsonMethod(declCtx.methods, decl.name, "IsZero", env, declCtx)) {
      throw customError(`${declCtx.pkg}.${decl.name}`);
    }
    return;
  }
  if (ast.kind !== "named") return;
  if (ast.pkg) {
    const path = env.fromParsed.imports.get(ast.pkg);
    if (!path) return;
    if (
      (path === "time" && (ast.name === "Time" || ast.name === "Duration")) ||
      (path === "encoding/json" && ast.name === "RawMessage")
    ) return;
  }
  const resolved = resolveDecl(ast, env);
  if (!resolved) {
    if (!ast.pkg && (ast.name === "any" || ast.name === "error")) {
      throw interfaceError();
    }
    if (!ast.pkg) return; // builtin or undefined: classify decides
    throw externalError(goTypeOf(ast, env));
  }
  const { decl, ctx: declCtx } = resolved;
  const key = `${declCtx.dir}:${decl.name}`;
  if (seen.has(key)) return;
  if (decl.alias) {
    checkIsZeroMethod(
      decl.ast, declEnv(env, decl, declCtx), where,
      new Set([...seen, key]),
    );
    return;
  }
  if (hasJsonMethod(declCtx.methods, decl.name, "IsZero", env, declCtx)) {
    throw customError(`${declCtx.pkg}.${decl.name}`);
  }
  if (decl.ast.kind === "interface") throw interfaceError();
}

// The underlying struct declaration of a declared type, following
// defined/alias chains, or null when it is not a struct type.
// Used to decide generation targets without classifying (a defined
// type over time.Time only errors when actually used).
function underlyingStructDecl(decl, declCtx, env, seen = new Set()) {
  const key = `${declCtx.dir}:${decl.name}`;
  if (seen.has(key)) return null;
  if (decl.ast.kind === "struct") {
    return decl.alias ? null : { decl, ctx: declCtx };
  }
  if (decl.ast.kind !== "named") return null;
  const innerEnv = declEnv(env, decl, declCtx);
  const resolved = resolveDecl(decl.ast, innerEnv);
  if (!resolved) return null;
  return underlyingStructDecl(
    resolved.decl, resolved.ctx, env, new Set([...seen, key]),
  );
}

// --- Field flattening (embedding + dominant-field resolution) ---

function isExported(name) {
  return /^[A-Z]/.test(name) || /^[^\x00-\x7F]/.test(name) && name === name.toUpperCase();
}

// Collect JSON field candidates of a struct declaration, following
// embedded structs depth-first. Each candidate: {jsonName, tagged,
// depth, indexPath, prop, type (classified), quoted (,string),
// omitempty, omitzero, goFieldName}. Dominance is resolved by the
// caller. zeroOut collects every field that counts toward the
// struct's IsZero value (including json:"-" and unexported fields,
// which Go's reflect IsZero still sees), as {prop, type}.
function collectFields(decl, env, depth, indexPath, out, zeroOut, stack = [], suppressed = false) {
  const stackKey = `${env.ctx.dir}:${decl.name}`;
  if (stack.includes(stackKey)) {
    throw new Error(
      `generate-marshal: embedded struct cycle through ${decl.name}`,
    );
  }
  const nextStack = [...stack, stackKey];
  const fields = decl.ast.fields;
  fields.forEach((field, fieldIndex) => {
    const path = [...indexPath, fieldIndex];
    const tag = jsonTag(field.tag);
    const where = `${decl.name} field ${field.names[0] ?? ""}`.trim();
    if (field.embedded) {
      const baseName = field.type.kind === "named"
        ? field.type.name
        : field.type.kind === "ptr" && field.type.elem.kind === "named"
          ? field.type.elem.name
          : null;
      if (!baseName) {
        throw new Error(`generate-marshal: ${decl.name}: unsupported embedded type`);
      }
      if (!suppressed && !tag?.skip) {
        checkCustomMethods(field.type, env, `${decl.name} embedded ${baseName}`);
      }
      if (!suppressed && tag?.options.has("omitzero")) {
        checkIsZeroMethod(field.type, env, `${decl.name} embedded ${baseName}`);
      }
      const type = classify(field.type, env);
      const taggedName = tag && tag.name !== "" ? tag.name : null;
      if (type.form === "struct" && !taggedName && !tag?.skip) {
        const flattenCtx = type.definedCtx ?? type.declCtx;
        if (flattenCtx.dir !== env.ctx.dir) {
          throw new Error(
            `generate-marshal: ${decl.name} embeds ${type.goType} from another package; flattening across packages is not supported`,
          );
        }
        const innerEnv = declEnv(env, type.decl, type.declCtx);
        collectFields(type.decl, innerEnv, depth + 1, path, out, zeroOut, nextStack);
        return;
      }
      if (tag?.skip && type.form === "struct") {
        // No JSON field, but the embedded value still counts
        // toward IsZero through its own fields.
        const innerEnv = declEnv(env, type.decl, type.declCtx);
        collectFields(type.decl, innerEnv, depth + 1, path, [], zeroOut, nextStack, true);
        return;
      }
      if (
        field.type.kind === "ptr" && type.form === "ptr" &&
        type.elem.form === "struct" && !taggedName && !tag?.skip
      ) {
        throw new Error(
          `generate-marshal: ${decl.name} embeds *${baseName}; embedded pointers need a json name (no nullable base class)`,
        );
      }
      zeroOut.push({ prop: renameIdent(baseName), type });
      if (tag?.skip) return;
      // Embedded non-struct (or tagged embedded struct): a named
      // field under the type name. An unexported embedded
      // non-struct type is ignored by encoding/json even when it
      // carries a json tag name.
      if (!isExported(baseName) && type.form !== "struct") return;
      if (type.form === "unsupported" && type.unsupportedKind === "external") {
        throw new Error(
          `generate-marshal: ${decl.name} embeds ${type.goType} from outside the module; struct vs interface cannot be told apart (Go flattens one, names the other) - give it a recorded hand-written pair`,
        );
      }
      out.push({
        jsonName: taggedName ?? baseName,
        tagged: Boolean(taggedName),
        depth, indexPath: path, prop: renameIdent(baseName),
        type, quoted: Boolean(tag?.options.has("string")),
        omitempty: Boolean(tag?.options.has("omitempty")),
        omitzero: Boolean(tag?.options.has("omitzero")),
        goFieldName: baseName,
      });
      return;
    }
    if (!suppressed && !tag?.skip) {
      checkCustomMethods(field.type, env, where);
    }
    if (!suppressed && tag?.options.has("omitzero")) {
      checkIsZeroMethod(field.type, env, where);
    }
    const type = classify(field.type, env);
    for (const name of field.names) {
      zeroOut.push({ prop: renameIdent(name), type });
      if (tag?.skip) continue;
      if (!isExported(name)) continue;
      out.push({
        jsonName: tag && tag.name !== "" ? tag.name : name,
        tagged: Boolean(tag && tag.name !== ""),
        depth, indexPath: path, prop: renameIdent(name),
        type, quoted: Boolean(tag?.options.has("string")),
        omitempty: Boolean(tag?.options.has("omitempty")),
        omitzero: Boolean(tag?.options.has("omitzero")),
        goFieldName: name,
      });
    }
  });
}

// Go's dominantField rule: shallowest depth wins; a tie at the
// shallowest depth is won by a single tagged field, otherwise the
// name is annihilated. Marshal order is index-path order.
function dominantFields(candidates, structName) {
  const byName = new Map();
  for (const c of candidates) {
    if (!byName.has(c.jsonName)) byName.set(c.jsonName, []);
    byName.get(c.jsonName).push(c);
  }
  const kept = [];
  for (const group of byName.values()) {
    const minDepth = Math.min(...group.map((c) => c.depth));
    const shallow = group.filter((c) => c.depth === minDepth);
    if (shallow.length === 1) {
      kept.push(shallow[0]);
    } else {
      const tagged = shallow.filter((c) => c.tagged);
      if (tagged.length === 1) kept.push(tagged[0]);
      // else annihilated: no field carries this name.
    }
  }
  kept.sort((a, b) => {
    const len = Math.max(a.indexPath.length, b.indexPath.length);
    for (let i = 0; i < len; i++) {
      const d = (a.indexPath[i] ?? -1) - (b.indexPath[i] ?? -1);
      if (d !== 0) return d;
    }
    return 0;
  });
  // TS property collisions: two kept fields sharing one property
  // cannot both be addressed (a recorded rename is needed), and a
  // kept promoted field shadowed by an own field of the same
  // property would read the wrong slot.
  const props = new Map();
  for (const c of kept) {
    if (props.has(c.prop)) {
      throw new Error(
        `generate-marshal: ${structName}: fields ${props.get(c.prop)} and ${c.goFieldName} both rename to ${c.prop}; recorded rename needed`,
      );
    }
    props.set(c.prop, c.goFieldName);
  }
  for (const c of candidates) {
    if (!kept.includes(c) && c.depth === 0 && props.has(c.prop)) {
      const winner = kept.find((k) => k.prop === c.prop);
      if (winner.depth > 0) {
        throw new Error(
          `generate-marshal: ${structName}: own field ${c.goFieldName} shadows promoted ${winner.goFieldName} as ${c.prop}`,
        );
      }
    }
  }
  return kept;
}

// --- Emission ---

class Emitter {
  constructor(env, outFile) {
    this.env = env;
    this.outFile = outFile;
    this.imports = new Map(); // path -> Map(name -> typeOnly)
  }

  importFrom(path, name, typeOnly = false) {
    if (!this.imports.has(path)) this.imports.set(path, new Map());
    const names = this.imports.get(path);
    if (!names.has(name) || (names.get(name) && !typeOnly)) {
      names.set(name, typeOnly);
    }
    return name;
  }

  gostd(name, typeOnly = false) {
    const target = join(this.env.root, "internal", "gostd", "encoding_json.ts");
    return this.importFrom(relImport(this.outFile, target), name, typeOnly);
  }

  gostdTime(name) {
    const target = join(this.env.root, "internal", "gostd", "time.ts");
    return this.importFrom(relImport(this.outFile, target), name);
  }

  // Class + generated helpers of a struct type, imported from the
  // files beside its declaration when they are not this output.
  // A defined struct type's pair lives beside the defined type's
  // declaration, not the underlying struct's.
  structRef(type) {
    const declFile = (type.definedDecl ?? type.decl).file;
    const tsFile = declFile.replace(/\.go$/, ".ts");
    const marshalFile = declFile.replace(/\.go$/, ".marshal.ts");
    this.importFrom(relImport(this.outFile, tsFile), type.name);
    if (resolve(marshalFile) !== resolve(this.outFile)) {
      this.importFrom(
        relImport(this.outFile, marshalFile),
        `marshal${type.name}`,
      );
      this.importFrom(
        relImport(this.outFile, marshalFile),
        `${renameIdent(type.name)}JsonFields`,
      );
    }
    return {
      className: type.name,
      marshal: `marshal${type.name}`,
      fields: `${renameIdent(type.name)}JsonFields`,
      isZero: `isZero${type.name}`,
    };
  }

  zeroExpr(type) {
    switch (type.form) {
      case "string": return '""';
      case "bool": return "false";
      case "bigint": return "0n";
      case "number": case "float": return "0";
      case "time": return this.gostdTime("zeroTime");
      case "struct": return `new ${this.structRef(type).className}()`;
      case "array":
        return `Array.from({ length: ${type.len} }, () => ${this.zeroExpr(type.elem)})`;
      default: return "null"; // ptr, slice, map, bytes, raw, any, unsupported
    }
  }

  // omitempty emptiness condition (Go isEmptyValue): true when the
  // field is omitted. Structs and time.Time are never empty;
  // chan/func are never empty either (isEmptyValue has no case for
  // them, so even a nil chan reaches the unsupported encoder);
  // complex zero is empty (its TS representation is null).
  // Nullable forms treat undefined as nil.
  emptyCond(type, expr) {
    switch (type.form) {
      case "string": return `${expr} === ""`;
      case "bool": return `${expr} === false`;
      case "bigint": return `${expr} === 0n`;
      case "number": case "float": return `${expr} === 0`;
      case "ptr": case "any":
        return `${expr} == null`;
      case "unsupported":
        return type.unsupportedKind === "chanfunc"
          ? "false"
          : `${expr} == null`;
      case "slice": case "bytes": case "raw":
        return `${expr} == null || ${expr}.length === 0`;
      case "map":
        return `${expr} == null || ${expr}.size === 0`;
      case "array":
        return type.len === 0
          ? `${this.gostd("jsonCheckFixedArray")}(${expr}, 0, ${JSON.stringify(type.goType)}).length === 0`
          : "false";
      default: return "false"; // struct, time
    }
  }

  // omitzero condition (Go IsZero): true when the field is
  // omitted. Unlike omitempty, an empty-but-non-nil slice/map is
  // not zero, and a zero struct/time.Time is. Struct zero is the
  // generated isZero<Name> check over the struct's fields.
  zeroCond(type, expr, depth = 0) {
    switch (type.form) {
      case "string": return `${expr} === ""`;
      case "bool": return `${expr} === false`;
      case "bigint": return `${expr} === 0n`;
      case "number": case "float": return `${expr} === 0`;
      case "time": return `${expr} === ${this.gostdTime("zeroTime")}`;
      case "struct": {
        const ref = this.structRef(type);
        const declFile = (type.definedDecl ?? type.decl).file;
        const marshalFile = declFile.replace(/\.go$/, ".marshal.ts");
        if (resolve(marshalFile) !== resolve(this.outFile)) {
          this.importFrom(relImport(this.outFile, marshalFile), ref.isZero);
        }
        return `${ref.isZero}(${expr})`;
      }
      case "array": {
        const v = `z${depth}`;
        const checked = `${this.gostd("jsonCheckFixedArray")}(${expr}, ${type.len}, ${JSON.stringify(type.goType)})`;
        if (type.len === 0) return `${checked}.length === 0`;
        return `${checked}.every((${v}) => ${this.zeroCond(type.elem, v, depth + 1)})`;
      }
      default:
        // ptr, slice, map, bytes, raw, any, unsupported: nil only.
        return `${expr} == null`;
    }
  }

  // Bool encoding goes through the gostd boundary check: a
  // truthy non-bool must not silently encode as true.
  boolExpr(type, expr) {
    return type.goType === "bool"
      ? `${this.gostd("jsonEncodeBool")}(${expr})`
      : `${this.gostd("jsonEncodeBool")}(${expr}, ${JSON.stringify(type.goType)})`;
  }

  marshalExpr(type, expr, depth = 0) {
    const v = `v${depth}`;
    switch (type.form) {
      case "string":
        return `${this.gostd("jsonQuote")}(${expr})`;
      case "bool":
        return this.boolExpr(type, expr);
      case "bigint": {
        const fn = type.signed ? "jsonEncodeInt64" : "jsonEncodeUint64";
        const def = type.signed ? "int64" : "uint64";
        return type.goType === def
          ? `${this.gostd(fn)}(${expr})`
          : `${this.gostd(fn)}(${expr}, ${JSON.stringify(type.goType)})`;
      }
      case "number":
        return `${this.gostd("jsonEncodeInt")}(${expr}, ${JSON.stringify(type.goType)}, ${type.bits}, ${type.signed})`;
      case "float":
        return `${this.gostd("jsonEncodeFloat")}(${expr}, ${type.bits})`;
      case "bytes":
        return `${this.gostd("jsonEncodeBytes")}(${expr})`;
      case "raw":
        return `${this.gostd("jsonEncodeRaw")}(${expr})`;
      case "time":
        return `${this.gostd("jsonEncodeTime")}(${expr})`;
      case "struct":
        return `${this.structRef(type).marshal}(${expr})`;
      case "ptr":
        return `(${expr} == null ? "null" : ${this.marshalExpr(type.elem, expr, depth)})`;
      case "slice":
        return `(${expr} == null ? "null" : "[" + ${expr}.map((${v}) => ${this.marshalExpr(type.elem, v, depth + 1)}).join(",") + "]")`;
      case "array":
        return `"[" + ${this.gostd("jsonCheckFixedArray")}(${expr}, ${type.len}, ${JSON.stringify(type.goType)}).map((${v}) => ${this.marshalExpr(type.elem, v, depth + 1)}).join(",") + "]"`;
      case "map": {
        const key = type.key;
        if (key.form === "string") {
          return `(${expr} == null ? "null" : ${this.gostd("jsonEncodeStringMap")}([...${expr}].map(([k${depth}, ${v}]) => [k${depth}, ${this.marshalExpr(type.value, v, depth + 1)}] as const)))`;
        }
        if (key.form === "bigint" || key.form === "number") {
          const bits = key.form === "bigint" ? 64 : key.bits;
          return `(${expr} == null ? "null" : ${this.gostd("jsonEncodeIntKeyMap")}([...${expr}].map(([k${depth}, ${v}]) => [k${depth}, ${this.marshalExpr(type.value, v, depth + 1)}] as const), ${JSON.stringify(key.goType)}, ${bits}, ${key.signed}))`;
        }
        // Unsupported key type: Go chooses the encoder by type, so
        // even a nil map errors (omitempty/omitzero omission is
        // decided before this expression runs).
        return `${this.gostd("jsonUnsupportedMarshal")}(${JSON.stringify(type.goType)})`;
      }
      case "any":
        return `${this.gostd("jsonEncodeAny")}(${expr})`;
      case "unsupported":
        // chan/func/complex error even when nil/zero; an interface
        // (or unresolved external) nil is null.
        if (
          type.unsupportedKind === "chanfunc" ||
          type.unsupportedKind === "complex"
        ) {
          return `${this.gostd("jsonUnsupportedMarshal")}(${JSON.stringify(type.goType)})`;
        }
        return `(${expr} == null ? "null" : ${this.gostd("jsonUnsupportedMarshal")}(${JSON.stringify(type.goType)}))`;
      default:
        throw new Error(`generate-marshal: cannot marshal form ${type.form}`);
    }
  }

  // ,string literal for a scalar value (before outer quoting).
  quotedLiteral(type, expr) {
    switch (type.form) {
      case "string": return `${this.gostd("jsonQuote")}(${expr})`;
      case "bool": return this.boolExpr(type, expr);
      case "bigint": {
        const fn = type.signed ? "jsonEncodeInt64" : "jsonEncodeUint64";
        const def = type.signed ? "int64" : "uint64";
        return type.goType === def
          ? `${this.gostd(fn)}(${expr})`
          : `${this.gostd(fn)}(${expr}, ${JSON.stringify(type.goType)})`;
      }
      case "number":
        return `${this.gostd("jsonEncodeInt")}(${expr}, ${JSON.stringify(type.goType)}, ${type.bits}, ${type.signed})`;
      case "float": return `${this.gostd("jsonEncodeFloat")}(${expr}, ${type.bits})`;
      default: return null;
    }
  }

  marshalFieldExpr(field, expr) {
    const type = field.type;
    if (field.quoted) {
      const scalar = type.form === "ptr" ? type.elem : type;
      const literal = this.quotedLiteral(scalar, expr);
      if (literal !== null) {
        const quoted = `${this.gostd("jsonEncodeQuoted")}(${literal})`;
        return type.form === "ptr"
          ? `(${expr} == null ? "null" : ${quoted})`
          : quoted;
      }
      // ,string on a non-scalar kind is ignored by Go.
    }
    return this.marshalExpr(type, expr);
  }

  decodeExpr(type, cur, depth = 0) {
    const c = `cur${depth}`;
    switch (type.form) {
      case "string":
        return type.goType === "string"
          ? `d.readString(${cur})`
          : `d.readString(${cur}, ${JSON.stringify(type.goType)})`;
      case "bool":
        return type.goType === "bool"
          ? `d.readBool(${cur})`
          : `d.readBool(${cur}, ${JSON.stringify(type.goType)})`;
      case "bigint": {
        const reader = type.signed ? "readInt64" : "readUint64";
        const def = type.signed ? "int64" : "uint64";
        return type.goType === def
          ? `d.${reader}(${cur})`
          : `d.${reader}(${cur}, ${JSON.stringify(type.goType)})`;
      }
      case "number": {
        const reader = type.signed ? "readInt" : "readUint";
        return `d.${reader}(${cur}, ${JSON.stringify(type.goType)}, ${type.bits})`;
      }
      case "float":
        return `d.readFloat(${cur}, ${JSON.stringify(type.goType)}, ${type.bits})`;
      case "bytes":
        return `d.readBytes(${cur}, ${JSON.stringify(type.goType)}, ${JSON.stringify(type.elemGoType)})`;
      case "raw":
        return `d.readRaw(${cur})`;
      case "time":
        return `d.readTime(${cur})`;
      case "struct": {
        const ref = this.structRef(type);
        return `d.readStruct(${cur}, ${JSON.stringify(type.name)}, ${JSON.stringify(type.goType)}, ${ref.fields})`;
      }
      case "ptr":
        return `d.readPointer(${cur}, () => ${this.zeroExpr(type.elem)}, (d, ${c}) => ${this.decodeExpr(type.elem, c, depth + 1)})`;
      case "slice":
        return `d.readSlice(${cur}, ${JSON.stringify(type.goType)}, () => ${this.zeroExpr(type.elem)}, (d, ${c}) => ${this.decodeExpr(type.elem, c, depth + 1)})`;
      case "array":
        return `d.readArray(${cur}, ${type.len}, ${JSON.stringify(type.goType)}, () => ${this.zeroExpr(type.elem)}, (d, ${c}) => ${this.decodeExpr(type.elem, c, depth + 1)})`;
      case "map": {
        const key = type.key;
        const value = `(d, ${c}) => ${this.decodeExpr(type.value, c, depth + 1)}`;
        const zero = `() => ${this.zeroExpr(type.value)}`;
        if (key.form === "string") {
          return `d.readMap(${cur}, ${JSON.stringify(type.goType)}, ${zero}, ${value})`;
        }
        if (key.form === "number") {
          return `d.readIntKeyMap(${cur}, ${JSON.stringify(type.goType)}, ${JSON.stringify(key.goType)}, ${key.bits}, ${key.signed}, ${zero}, ${value})`;
        }
        if (key.form === "bigint") {
          return `d.readBigIntKeyMap(${cur}, ${JSON.stringify(type.goType)}, ${JSON.stringify(key.goType)}, ${key.signed}, ${zero}, ${value})`;
        }
        return `d.readUnsupported(${cur}, ${JSON.stringify(type.goType)})`;
      }
      case "any":
        return `d.readAny(${cur})`;
      case "unsupported":
        return `d.readUnsupported(${cur}, ${JSON.stringify(type.goType)})`;
      default:
        throw new Error(`generate-marshal: cannot decode form ${type.form}`);
    }
  }

  decodeFieldExpr(field, cur) {
    const type = field.type;
    if (!field.quoted) return this.decodeExpr(type, cur);
    const ptr = type.form === "ptr";
    const scalar = ptr ? type.elem : type;
    const goType = JSON.stringify(scalar.goType);
    const ptrGoType = JSON.stringify(type.goType);
    switch (scalar.form) {
      case "string":
        return ptr
          ? `d.readQuotedPointerString(${cur}, ${goType}, ${ptrGoType})`
          : `d.readQuotedString(${cur}, ${goType})`;
      case "bool":
        return ptr
          ? `d.readQuotedPointerBool(${cur}, ${goType}, ${ptrGoType})`
          : `d.readQuotedBool(${cur}, ${goType})`;
      case "bigint": {
        const base = scalar.signed ? "Int64" : "Uint64";
        return ptr
          ? `d.readQuotedPointer${base}(${cur}, ${goType}, ${ptrGoType})`
          : `d.readQuoted${base}(${cur}, ${goType})`;
      }
      case "number": {
        const base = scalar.signed ? "Int" : "Uint";
        return ptr
          ? `d.readQuotedPointer${base}(${cur}, ${goType}, ${scalar.bits}, ${ptrGoType})`
          : `d.readQuoted${base}(${cur}, ${goType}, ${scalar.bits})`;
      }
      case "float":
        return ptr
          ? `d.readQuotedPointerFloat(${cur}, ${goType}, ${scalar.bits}, ${ptrGoType})`
          : `d.readQuotedFloat(${cur}, ${goType}, ${scalar.bits})`;
      default:
        // ,string on a non-scalar kind is ignored by Go.
        return this.decodeExpr(type, cur);
    }
  }
}

function relImport(fromFile, toFile) {
  let rel = relative(dirname(resolve(fromFile)), resolve(toFile))
    .split(sep).join("/");
  if (!rel.startsWith(".")) rel = "./" + rel;
  return rel;
}

// Go encoding/json string quoting for a field name, applied at
// generation time: field names are HTML-escaped like string values
// (json:"a<b" marshals as "a\u003cb").
function goJsonQuote(text) {
  let out = '"';
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\b") out += "\\b";
    else if (ch === "\f") out += "\\f";
    else if (ch === "<") out += "\\u003c";
    else if (ch === ">") out += "\\u003e";
    else if (ch === "&") out += "\\u0026";
    else if (code < 0x20) out += "\\u" + code.toString(16).padStart(4, "0");
    else if (code === 0x2028) out += "\\u2028";
    else if (code === 0x2029) out += "\\u2029";
    else out += ch;
  }
  return out + '"';
}

// Whether a classified field type contains an unsupported shape
// whose generated encoding diverges from Go's dynamic encoding.
function hasUnsupported(type) {
  switch (type.form) {
    case "unsupported": return true;
    case "ptr": case "slice": case "array": return hasUnsupported(type.elem);
    case "map":
      return !["string", "bigint", "number"].includes(type.key.form) ||
        hasUnsupported(type.value);
    default: return false;
  }
}

// Generate the *.marshal.ts content for one Go file.
export function generateForFile(goFile) {
  const absGo = resolve(goFile);
  const root = findRepoRoot(dirname(absGo));
  const module = moduleName(root);
  const parsed = parseGoFile(readFileSync(absGo, "utf8"), absGo);
  const ctx = loadPackage(dirname(absGo), parsed.pkg);
  const env = { root, module, ctx, fromParsed: parsed };
  const outFile = absGo.replace(/\.go$/, ".marshal.ts");
  const emitter = new Emitter(env, outFile);
  // Generation targets: struct declarations and defined types over
  // structs (their own pair, from the underlying fields), in
  // declaration order. Aliases need no pair of their own.
  const targets = [];
  for (const decl of parsed.decls.values()) {
    if (decl.alias) continue;
    const underlying = underlyingStructDecl(decl, ctx, env);
    if (underlying) targets.push({ decl, underlying });
  }
  const body = [];
  for (const { decl, underlying } of targets) {
    for (const method of JSON_METHODS) {
      if (hasJsonMethod(ctx.methods, decl.name, method, env, ctx)) {
        throw new Error(
          `generate-marshal: ${parsed.pkg}.${decl.name} has a custom ${method} method; the generated pair would diverge from Go encoding/json - hand-write the pair`,
        );
      }
    }
    const candidates = [];
    const zeroEntries = [];
    const fieldEnv = declEnv(env, underlying.decl, underlying.ctx);
    collectFields(
      underlying.decl, fieldEnv, 0, [], candidates, zeroEntries,
    );
    const fields = dominantFields(candidates, decl.name);
    const jsonField = emitter.gostd("JsonField", true);
    emitter.gostd("jsonDecode");
    emitter.importFrom(relImport(outFile, absGo.replace(/\.go$/, ".ts")), decl.name);
    const fieldsName = `${renameIdent(decl.name)}JsonFields`;
    body.push(
      `export const ${fieldsName}: readonly ${jsonField}<${decl.name}>[] = [`,
    );
    for (const field of fields) {
      const expr = emitter.decodeFieldExpr(field, `t.${field.prop}`);
      body.push(
        `  {`,
        `    name: ${JSON.stringify(field.jsonName)},`,
        `    decode: (d, t) => {`,
        `      t.${field.prop} = ${expr};`,
        `    },`,
        `  },`,
      );
    }
    body.push(`];`, ``);
    // isZero<Name>: Go IsZero over the struct's fields, for
    // ,omitzero on fields of this type. Entries whose property is
    // claimed by conflicting fields (annihilated promotions) are
    // dropped: the TS class has no slot for them.
    const zeroByProp = new Map();
    for (const entry of zeroEntries) {
      const prev = zeroByProp.get(entry.prop);
      if (prev === undefined) zeroByProp.set(entry.prop, entry.type);
      else if (prev !== null && prev.goType !== entry.type.goType) {
        zeroByProp.set(entry.prop, null);
      }
    }
    const zeroConds = [...zeroByProp.entries()]
      .filter(([, type]) => type !== null)
      .map(([prop, type]) => emitter.zeroCond(type, `value.${prop}`));
    body.push(
      `export function isZero${decl.name}(value: ${decl.name}): boolean {`,
      `  if (value == null) return true;`,
      `  return ${zeroConds.length ? zeroConds.join(" && ") : "true"};`,
      `}`,
      ``,
    );
    const divergent = fields.filter((f) => hasUnsupported(f.type));
    for (const field of divergent) {
      body.push(
        `// Divergence: ${field.goFieldName} (${field.type.goType}) has no generated`,
        `// encoding; nil marshals as null and a non-nil value is an`,
        `// unsupported-type error, where Go would encode the dynamic value.`,
      );
    }
    body.push(`export function marshal${decl.name}(value: ${decl.name}): string {`);
    body.push(`  const parts: string[] = [];`);
    for (const field of fields) {
      const expr = emitter.marshalFieldExpr(field, `value.${field.prop}`);
      const push = `parts.push(${JSON.stringify(goJsonQuote(field.jsonName) + ":")} + ${expr});`;
      const guards = [];
      if (field.omitempty) {
        guards.push(`!(${emitter.emptyCond(field.type, `value.${field.prop}`)})`);
      }
      if (field.omitzero) {
        guards.push(`!(${emitter.zeroCond(field.type, `value.${field.prop}`)})`);
      }
      if (guards.length) {
        body.push(`  if (${guards.join(" && ")}) {`);
        body.push(`    ${push}`);
        body.push(`  }`);
      } else {
        body.push(`  ${push}`);
      }
    }
    body.push(`  return "{" + parts.join(",") + "}";`);
    body.push(`}`, ``);
    body.push(
      `export function decode${decl.name}(`,
      `  bytes: Uint8Array,`,
      `  existing?: ${decl.name},`,
      `): ${decl.name} {`,
      `  const target = existing ?? new ${decl.name}();`,
      `  return jsonDecode(bytes, (d) =>`,
      `    d.readStruct(target, ${JSON.stringify(decl.name)}, ${JSON.stringify(`${parsed.pkg}.${decl.name}`)}, ${fieldsName}));`,
      `}`,
      ``,
    );
  }
  const relGo = relative(root, absGo).split(sep).join("/");
  const header = [
    `// Code generated by scripts/porting/generate-marshal.mjs from`,
    `// ${relGo}. DO NOT EDIT.`,
    ``,
  ];
  const importLines = [];
  for (const path of [...emitter.imports.keys()].sort()) {
    const names = emitter.imports.get(path);
    const parts = [...names.keys()].sort().map((name) =>
      names.get(name) ? `type ${name}` : name);
    importLines.push(`import { ${parts.join(", ")} } from ${JSON.stringify(path)};`);
  }
  if (importLines.length) importLines.push(``);
  return [...header, ...importLines, ...body].join("\n");
}

// Registered-target completeness. Two ways a struct pair can
// silently not exist:
//   1. A non-test .go file in a registered package directory
//      declares a struct, a defined type over a struct (Derived),
//      or an alias to an anonymous struct, but is not registered.
//      An alias to a named struct needs no pair of its own; the
//      pair lives beside the aliased (or defined) declaration,
//      so that file is the one reported when unregistered.
//      //go:build ignore files are not part of the package and
//      never count.
//   2. A registered struct's fields (dominant fields plus the
//      IsZero entries generated code addresses) reference a
//      struct type from another package, directly, through an
//      alias, or as a defined type over a struct, whose
//      declaring file is not registered: the generated code
//      imports marshal<Name> from a pair that does not exist.
//      References are followed transitively through referenced
//      structs. Map keys are not followed: generated code never
//      imports a pair for a key type.
// Returns the unregistered files; --check (and target-list
// generation) fail listing them.
export function findUnregisteredStructFiles(targetFiles) {
  const registered = new Set(targetFiles.map((f) => resolve(f)));
  const unregistered = new Set();
  const add = (file) => {
    if (!registered.has(resolve(file))) unregistered.add(resolve(file));
  };
  const dirs = [...new Set(targetFiles.map((f) => dirname(resolve(f))))];
  for (const dir of dirs) {
    const root = findRepoRoot(dir);
    const module = moduleName(root);
    for (const entry of readdirSync(dir).sort()) {
      if (!entry.endsWith(".go") || entry.endsWith("_test.go")) continue;
      const file = join(dir, entry);
      const src = readFileSync(file, "utf8");
      if (hasBuildIgnore(src)) continue;
      const parsed = parseGoFile(src, file);
      const ctx = loadPackage(dir, parsed.pkg);
      const env = { root, module, ctx, fromParsed: parsed };
      for (const decl of parsed.decls.values()) {
        if (decl.alias) {
          if (decl.ast.kind === "struct") {
            add(file);
            continue;
          }
          if (underlyingStructDecl(decl, ctx, env)) {
            const type = classify(
              { kind: "named", pkg: null, name: decl.name }, env,
            );
            if (type.form === "struct") {
              add((type.definedDecl ?? type.decl).file);
            }
          }
          continue;
        }
        if (underlyingStructDecl(decl, ctx, env)) add(file);
      }
    }
  }
  const visited = new Set();
  const queue = [];
  const walkType = (type) => {
    switch (type.form) {
      case "struct": {
        add((type.definedDecl ?? type.decl).file);
        const key = `${(type.definedCtx ?? type.declCtx).dir}:${type.name}`;
        if (!visited.has(key)) {
          visited.add(key);
          queue.push(type);
        }
        return;
      }
      case "ptr": case "slice": case "array":
        walkType(type.elem);
        return;
      case "map":
        walkType(type.value);
        return;
      default:
        return;
    }
  };
  const walkStructFields = (decl, declCtx, env) => {
    const candidates = [];
    const zeroEntries = [];
    collectFields(decl, declEnv(env, decl, declCtx), 0, [], candidates, zeroEntries);
    for (const field of dominantFields(candidates, decl.name)) {
      walkType(field.type);
    }
    for (const entry of zeroEntries) walkType(entry.type);
  };
  for (const targetFile of targetFiles) {
    const absGo = resolve(targetFile);
    const root = findRepoRoot(dirname(absGo));
    const module = moduleName(root);
    const parsed = parseGoFile(readFileSync(absGo, "utf8"), absGo);
    const ctx = loadPackage(dirname(absGo), parsed.pkg);
    const env = { root, module, ctx, fromParsed: parsed };
    for (const decl of parsed.decls.values()) {
      if (decl.alias) continue;
      const underlying = underlyingStructDecl(decl, ctx, env);
      if (underlying) walkStructFields(underlying.decl, underlying.ctx, env);
    }
  }
  while (queue.length) {
    const type = queue.shift();
    const root = findRepoRoot(dirname(type.decl.file));
    const env = {
      root, module: moduleName(root), ctx: type.declCtx,
      fromParsed: type.declCtx.files.get(type.decl.file),
    };
    walkStructFields(type.decl, type.declCtx, env);
  }
  return [...unregistered].sort();
}

function main(argv) {
  const check = argv.includes("--check");
  const files = argv.filter((a) => a !== "--check");
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const root = findRepoRoot(scriptDir);
  const targets = files.length
    ? files.map((f) => resolve(f))
    : MARSHAL_TARGETS.map((f) => join(root, f));
  let failed = false;
  if (check || !files.length) {
    for (const file of findUnregisteredStructFiles(targets)) {
      console.error(
        `generate-marshal: ${relative(root, file)} declares or is referenced for structs but is not registered in MARSHAL_TARGETS`,
      );
      failed = true;
    }
    if (failed) process.exit(1);
  }
  for (const goFile of targets) {
    const generated = generateForFile(goFile);
    const outFile = goFile.replace(/\.go$/, ".marshal.ts");
    if (check) {
      const current = existsSync(outFile) ? readFileSync(outFile, "utf8") : null;
      if (current !== generated) {
        console.error(`generate-marshal: ${relative(root, outFile)} is out of date; regenerate`);
        failed = true;
      }
    } else {
      writeFileSync(outFile, generated);
      console.log(`generate-marshal: wrote ${relative(root, outFile)}`);
    }
  }
  if (failed) process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
