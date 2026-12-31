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
// --check exits 1 listing files whose committed output differs.
// Hand-editing generated output is forbidden; fix this generator or
// the type table and regenerate everywhere.
//
// Unsupported shapes fail loudly instead of emitting a guess:
// anonymous struct/interface field types, embedded pointers to
// structs without a json name (the TS class shape has no nullable
// base), embedded structs from another package (flattening needs
// the declaring package's field set), type aliases to structs, and
// generic types.

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const TARGETS = [
  "internal/types/types.go",
  "internal/types/update_feed_cursor.go",
  "config/apps.go",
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
  const add = (text) => {
    const m = /^(?:(\w+|\.|_)\s+)?"([^"]+)"$/.exec(text.trim());
    if (!m) return;
    const path = m[2];
    const alias = m[1] ?? path.split("/").pop();
    if (alias !== "." && alias !== "_") imports.set(alias, path);
  };
  const block = /\bimport\s*\(([^)]*)\)/.exec(src);
  if (block) {
    for (const line of block[1].split("\n")) {
      if (line.trim()) add(line);
    }
  }
  for (const m of src.matchAll(/\bimport\s+((?:\w+\s+)?"[^"]+")/g)) {
    add(m[1]);
  }
  return imports;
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
    if (/^(chan|<-chan|func|<-)\b/.test(rest) || rest.startsWith("<-")) {
      // Consume the remainder as one unsupported type.
      const goType = rest.trim();
      pos = text.length;
      return { kind: "unsupported", goType };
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
    let rest = line;
    let tag = null;
    const tagMatch = /`([^`]*)`\s*$/.exec(rest);
    if (tagMatch) {
      tag = tagMatch[1];
      rest = rest.slice(0, tagMatch.index).trim();
    }
    // Semicolon-separated fields on one line (rare, gofmt splits
    // them, but a fixture may not).
    for (const part of rest.split(";").map((s) => s.trim()).filter(Boolean)) {
      fields.push(parseStructField(part, tag, where));
    }
  }
  return fields;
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

function jsonTag(tag) {
  if (!tag) return null;
  const m = /(?:^|\s)json:"([^"]*)"/.exec(tag);
  if (!m) return null;
  const [name, ...options] = m[1].split(",");
  return { name, options: new Set(options) };
}

// Parse one Go file into {pkg, imports, decls} where decls maps a
// type name to {name, ast, alias, file}. Only type declarations are
// read; everything else is the hand port's business.
export function parseGoFile(src, file) {
  const clean = stripComments(src);
  const pkgMatch = /^\s*package\s+(\w+)/m.exec(clean);
  if (!pkgMatch) throw new Error(`generate-marshal: ${file}: no package clause`);
  const decls = new Map();
  const addDecl = (name, exprText, alias) => {
    const ast = parseTypeExpr(exprText.trim(), `${file} type ${name}`);
    decls.set(name, { name, ast, alias, file });
  };
  // Grouped: type ( Name Expr \n ... )
  for (const m of clean.matchAll(/\btype\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = matchParen(clean, open);
    const body = clean.slice(open + 1, close);
    for (const line of logicalLines(body)) {
      const dm = /^([A-Za-z_][A-Za-z0-9_]*)\s*(=)?\s*([\s\S]+)$/.exec(line);
      if (dm) addDecl(dm[1], dm[3], dm[2] === "=");
    }
  }
  // Single: type Name Expr (Expr may be a struct/interface block).
  for (const m of clean.matchAll(/(?:^|\n)type\s+([A-Za-z_][A-Za-z0-9_]*)\s*(=)?[ \t]*/g)) {
    const start = m.index + m[0].length;
    const exprText = readTypeDeclExpr(clean, start);
    addDecl(m[1], exprText, m[2] === "=");
  }
  return { pkg: pkgMatch[1], imports: parseImports(clean), decls };
}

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
  const files = new Map(); // file path -> parsed file
  for (const entry of readdirSync(dir).sort()) {
    if (!entry.endsWith(".go") || entry.endsWith("_test.go")) continue;
    const file = join(dir, entry);
    const parsed = parseGoFile(readFileSync(file, "utf8"), file);
    if (parsed.pkg !== pkgName) continue;
    files.set(file, parsed);
    for (const [name, decl] of parsed.decls) decls.set(name, decl);
  }
  const ctx = { dir, pkg: pkgName, decls, files };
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

function goTypeOf(ast, ctx) {
  switch (ast.kind) {
    case "named":
      return ast.pkg ? `${ast.pkg}.${ast.name}` : isBuiltin(ast.name)
        ? ast.name
        : `${ctx.pkg}.${ast.name}`;
    case "ptr": return `*${goTypeOf(ast.elem, ctx)}`;
    case "slice": return `[]${goTypeOf(ast.elem, ctx)}`;
    case "array": return `[${ast.len}]${goTypeOf(ast.elem, ctx)}`;
    case "map": return `map[${goTypeOf(ast.key, ctx)}]${goTypeOf(ast.value, ctx)}`;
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
  const { ctx, fromParsed } = env;
  const goType = goTypeOf(ast, ctx);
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
    case "map":
      return {
        form: "map", goType,
        key: classify(ast.key, env, seen),
        value: classify(ast.value, env, seen),
      };
    case "interface":
      return ast.empty
        ? { form: "any", goType: "interface {}" }
        : { form: "unsupported", goType };
    case "unsupported":
      return { form: "unsupported", goType: ast.goType };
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

function isByteElem(ast, env) {
  if (ast.kind !== "named") return false;
  if (!ast.pkg && (ast.name === "byte" || ast.name === "uint8")) return true;
  const resolved = resolveDecl(ast, env);
  return resolved !== null && resolved.decl.ast.kind === "named" &&
    !resolved.decl.ast.pkg &&
    (resolved.decl.ast.name === "byte" || resolved.decl.ast.name === "uint8");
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
  // The package name is whatever its files declare; probe with the
  // alias first, then any package found in the directory.
  let pkgCtx = loadPackage(dir, ast.pkg);
  if (!pkgCtx.decls.has(ast.name)) {
    for (const entry of readdirSync(dir).sort()) {
      if (!entry.endsWith(".go") || entry.endsWith("_test.go")) continue;
      const parsed = parseGoFile(readFileSync(join(dir, entry), "utf8"), entry);
      pkgCtx = loadPackage(dir, parsed.pkg);
      break;
    }
  }
  const decl = pkgCtx.decls.get(ast.name);
  return decl ? { decl, ctx: pkgCtx } : null;
}

function classifyNamed(ast, env, seen, goType) {
  const { ctx } = env;
  if (ast.pkg === "time" && ast.name === "Time") {
    return { form: "time", goType: "time.Time" };
  }
  if (ast.pkg === "time" && ast.name === "Duration") {
    return { form: "bigint", goType: "time.Duration", signed: true };
  }
  if (ast.pkg === "json" && ast.name === "RawMessage") {
    return { form: "raw", goType: "json.RawMessage" };
  }
  if (!ast.pkg) {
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
    if (ast.name === "complex64" || ast.name === "complex128" ||
        ast.name === "error") {
      return { form: "unsupported", goType };
    }
  }
  const resolved = resolveDecl(ast, env);
  if (!resolved) {
    // External named type outside the frozen table (io.ReadCloser
    // and friends): an interface-shaped value the generator cannot
    // encode. Marshal of nil is null, non-nil is unsupported;
    // decode is readUnsupported. Recorded divergence: Go would
    // marshal the dynamic type.
    return { form: "unsupported", goType };
  }
  const { decl, ctx: declCtx } = resolved;
  const key = `${declCtx.dir}:${decl.name}`;
  if (seen.has(key)) {
    throw new Error(`generate-marshal: recursive named type ${goType} without a struct`);
  }
  const namedGoType = `${declCtx.pkg}.${decl.name}`;
  if (decl.ast.kind === "struct") {
    if (decl.alias) {
      throw new Error(`generate-marshal: alias to struct ${namedGoType} is not supported`);
    }
    return {
      form: "struct", goType: namedGoType,
      name: decl.name, pkg: declCtx.pkg, decl, declCtx,
    };
  }
  const innerEnv = {
    ...env,
    ctx: declCtx,
    fromParsed: declCtx.files.get(decl.file) ?? env.fromParsed,
  };
  const inner = classify(decl.ast, innerEnv, new Set([...seen, key]));
  // The named type keeps its own name in Go errors, whatever the
  // underlying form encodes as.
  return { ...inner, goType: namedGoType };
}

// --- Field flattening (embedding + dominant-field resolution) ---

function isExported(name) {
  return /^[A-Z]/.test(name) || /^[^\x00-\x7F]/.test(name) && name === name.toUpperCase();
}

// Collect JSON field candidates of a struct declaration, following
// embedded structs depth-first. Each candidate: {jsonName, tagged,
// depth, indexPath, prop, type (classified), quoted (,string),
// goFieldName}. Dominance is resolved by the caller.
function collectFields(decl, env, depth, indexPath, out) {
  const fields = decl.ast.fields;
  fields.forEach((field, fieldIndex) => {
    const path = [...indexPath, fieldIndex];
    const tag = jsonTag(field.tag);
    if (tag && tag.name === "-") return;
    if (field.embedded) {
      const type = classify(field.type, env);
      const baseName = field.type.kind === "named"
        ? field.type.name
        : field.type.kind === "ptr" && field.type.elem.kind === "named"
          ? field.type.elem.name
          : null;
      if (type.form === "struct" && !(tag && tag.name !== "")) {
        if (type.declCtx.dir !== env.ctx.dir) {
          throw new Error(
            `generate-marshal: ${decl.name} embeds ${type.goType} from another package; flattening across packages is not supported`,
          );
        }
        const innerEnv = {
          ...env,
          fromParsed: type.declCtx.files.get(type.decl.file) ?? env.fromParsed,
        };
        collectFields(type.decl, innerEnv, depth + 1, path, out);
        return;
      }
      if (field.type.kind === "ptr" && type.form === "ptr" &&
          type.elem.form === "struct" && !(tag && tag.name !== "")) {
        throw new Error(
          `generate-marshal: ${decl.name} embeds *${baseName}; embedded pointers need a json name (no nullable base class)`,
        );
      }
      // Embedded non-struct (or tagged embedded struct): a named
      // field under the type name. Unexported embedded non-struct
      // types are ignored by encoding/json.
      if (!baseName) {
        throw new Error(`generate-marshal: ${decl.name}: unsupported embedded type`);
      }
      if (!isExported(baseName) && !(tag && tag.name !== "")) return;
      out.push({
        jsonName: tag && tag.name !== "" ? tag.name : baseName,
        tagged: Boolean(tag && tag.name !== ""),
        depth, indexPath: path, prop: renameIdent(baseName),
        type, quoted: Boolean(tag && tag.options.has("string")),
        omitempty: Boolean(tag && tag.options.has("omitempty")),
        goFieldName: baseName,
      });
      return;
    }
    for (const name of field.names) {
      if (!isExported(name)) continue;
      out.push({
        jsonName: tag && tag.name !== "" ? tag.name : name,
        tagged: Boolean(tag && tag.name !== ""),
        depth, indexPath: path, prop: renameIdent(name),
        type: classify(field.type, env),
        quoted: Boolean(tag && tag.options.has("string")),
        omitempty: Boolean(tag && tag.options.has("omitempty")),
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
  structRef(type) {
    const declFile = type.decl.file;
    const tsFile = declFile.replace(/\.go$/, ".ts");
    const marshalFile = declFile.replace(/\.go$/, ".marshal.ts");
    if (resolve(marshalFile) !== resolve(this.outFile)) {
      this.importFrom(relImport(this.outFile, tsFile), type.name);
      this.importFrom(
        relImport(this.outFile, marshalFile),
        `marshal${type.name}`,
      );
      this.importFrom(
        relImport(this.outFile, marshalFile),
        `${renameIdent(type.name)}JsonFields`,
      );
    } else {
      // Same output file: the class still comes from the .ts file.
      this.importFrom(relImport(this.outFile, tsFile), type.name);
    }
    return {
      className: type.name,
      marshal: `marshal${type.name}`,
      fields: `${renameIdent(type.name)}JsonFields`,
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
  // field is omitted. Structs and time.Time are never empty.
  emptyCond(type, expr) {
    switch (type.form) {
      case "string": return `${expr} === ""`;
      case "bool": return `!${expr}`;
      case "bigint": return `${expr} === 0n`;
      case "number": case "float": return `${expr} === 0`;
      case "ptr": case "any": case "unsupported":
        return `${expr} === null`;
      case "slice": case "bytes": case "raw":
        return `${expr} === null || ${expr}.length === 0`;
      case "map":
        return `${expr} === null || ${expr}.size === 0`;
      case "array": return type.len === 0 ? "true" : "false";
      default: return "false"; // struct, time
    }
  }

  marshalExpr(type, expr, depth = 0) {
    const v = `v${depth}`;
    switch (type.form) {
      case "string":
        return `${this.gostd("jsonQuote")}(${expr})`;
      case "bool":
        return `(${expr} ? "true" : "false")`;
      case "bigint":
        return `${expr}.toString()`;
      case "number":
        return `String(${expr})`;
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
        return `(${expr} === null ? "null" : ${this.marshalExpr(type.elem, expr, depth)})`;
      case "slice":
        return `(${expr} === null ? "null" : "[" + ${expr}.map((${v}) => ${this.marshalExpr(type.elem, v, depth + 1)}).join(",") + "]")`;
      case "array":
        return `"[" + ${expr}.map((${v}) => ${this.marshalExpr(type.elem, v, depth + 1)}).join(",") + "]"`;
      case "map": {
        const key = type.key;
        if (key.form === "string") {
          return `(${expr} === null ? "null" : ${this.gostd("jsonEncodeStringMap")}([...${expr}].map(([k${depth}, ${v}]) => [k${depth}, ${this.marshalExpr(type.value, v, depth + 1)}] as const)))`;
        }
        if (key.form === "bigint" || key.form === "number") {
          return `(${expr} === null ? "null" : ${this.gostd("jsonEncodeIntKeyMap")}([...${expr}].map(([k${depth}, ${v}]) => [k${depth}, ${this.marshalExpr(type.value, v, depth + 1)}] as const)))`;
        }
        return `(${expr} === null ? "null" : ${this.gostd("jsonUnsupportedMarshal")}(${JSON.stringify(type.goType)}))`;
      }
      case "any":
        return `${this.gostd("jsonEncodeAny")}(${expr})`;
      case "unsupported":
        return `(${expr} === null ? "null" : ${this.gostd("jsonUnsupportedMarshal")}(${JSON.stringify(type.goType)}))`;
      default:
        throw new Error(`generate-marshal: cannot marshal form ${type.form}`);
    }
  }

  // ,string literal for a scalar value (before outer quoting).
  quotedLiteral(type, expr) {
    switch (type.form) {
      case "string": return `${this.gostd("jsonQuote")}(${expr})`;
      case "bool": return `${expr} ? "true" : "false"`;
      case "bigint": return `${expr}.toString()`;
      case "number": return `String(${expr})`;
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
          ? `(${expr} === null ? "null" : ${quoted})`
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
  const structs = [...parsed.decls.values()]
    .filter((decl) => decl.ast.kind === "struct" && !decl.alias);
  const body = [];
  for (const decl of structs) {
    const candidates = [];
    collectFields(decl, env, 0, [], candidates);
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
    body.push(`export function marshal${decl.name}(value: ${decl.name}): string {`);
    body.push(`  const parts: string[] = [];`);
    for (const field of fields) {
      const expr = emitter.marshalFieldExpr(field, `value.${field.prop}`);
      const push = `parts.push(${JSON.stringify(JSON.stringify(field.jsonName) + ":")} + ${expr});`;
      const tag = field.omitempty;
      if (tag) {
        body.push(`  if (!(${emitter.emptyCond(field.type, `value.${field.prop}`)})) {`);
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

function main(argv) {
  const check = argv.includes("--check");
  const files = argv.filter((a) => a !== "--check");
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const root = findRepoRoot(scriptDir);
  const targets = files.length
    ? files.map((f) => resolve(f))
    : TARGETS.map((f) => join(root, f));
  let failed = false;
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
