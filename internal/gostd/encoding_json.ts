// encoding/json boundary helpers plus the D-21 decode runtime
// (PORTING.md section 4): string quoting with HTML escaping,
// RawMessage compaction, whole-input unmarshal, struct field lookup,
// and the raw-token scan decoder that generated marshal/decode pairs
// call. Per-struct pairs are generated (stage4-freeze.md section 2);
// this file is the shared runtime they build on, implementing Go's
// decoder semantics once: syntax validation of the whole input before
// any mutation, duplicate-key merge, null no-op on non-pointer
// targets, case-insensitive field fallback, slice-backing reuse,
// int64/uint64 raw-token precision, and Go's syntax/type error
// messages with byte offsets.
//
// Generator contract (decode side). For a Go struct Foo in package
// pkg, the generated decoder is:
//
//   export function decodeFoo(bytes: Uint8Array, existing?: Foo): Foo {
//     return jsonDecode(bytes, (d) =>
//       d.readStruct(existing ?? new Foo(), "Foo", "pkg.Foo", [
//         { name: "bar", decode: (d, t) => { t.bar = d.readInt64(t.bar); } },
//         { name: "name", decode: (d, t) => { t.name = d.readString(t.name); } },
//         { name: "items", decode: (d, t) => {
//             t.items = d.readSlice(t.items, "[]pkg.Item", () => new Item(),
//               (d, cur) => d.readStruct(cur, "Item", "pkg.Item", itemFields));
//         } },
//       ]));
//   }
//
// Field specs are emitted in Go struct field order and contain only
// dominant fields: embedding flattening and promoted-field conflict
// resolution are the generator's job, as are omitempty and field
// order on the marshal side. Every reader consumes exactly one JSON
// value, applies Go's null rule for its target kind, records (does
// not throw) the first type error so decoding continues like Go, and
// returns the value to assign. jsonDecode throws the recorded error
// after the top-level value; syntax errors throw immediately from
// the JsonDecoder constructor, before any target is mutated.
// 64-bit Go int/uint fields use readInt64/readUint64 with goType
// "int"/"uint" (bigint); readInt/readUint are for bitSize <= 32.

import { PortError } from "../types/errors.ts";
import { equalFold, stringCompare, stringFromUtf8 } from "./strings.ts";
import { quote } from "./strconv.ts";

// Go encoding/json string encoding with HTML escaping on (the
// json.Marshal default): <, >, & become \u003c etc., U+2028/U+2029
// are escaped, control characters use \n \r \t or \u00XX, and DEL
// (0x7f) passes through literally, as in Go. Invalid UTF-8 becomes
// U+FFFD in Go; a JS string cannot hold invalid UTF-8, so the only
// input reaching that path is a lone surrogate - and JSON marshal is
// the one place PORTING.md section 3 permits Go's own substitution
// instead of a TypeError.
export function jsonQuote(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    const ch = s[i];
    switch (ch) {
      case '"': out += '\\"'; continue;
      case "\\": out += "\\\\"; continue;
      case "\n": out += "\\n"; continue;
      case "\r": out += "\\r"; continue;
      case "\t": out += "\\t"; continue;
      case "<": out += "\\u003c"; continue;
      case ">": out += "\\u003e"; continue;
      case "&": out += "\\u0026"; continue;
    }
    if (code < 0x20) {
      out += "\\u" + code.toString(16).padStart(4, "0");
    } else if (code === 0x2028) {
      out += "\\u2028";
    } else if (code === 0x2029) {
      out += "\\u2029";
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += ch + s[i + 1];
        i++;
      } else {
        out += "\\ufffd";
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += "\\ufffd";
    } else {
      out += ch;
    }
  }
  return out + '"';
}

// Go *json.SyntaxError: message plus the byte offset Go reports
// (1-based position of the offending byte; input length at EOF).
export class JsonSyntaxError extends PortError {
  readonly offset: number;

  constructor(message: string, offset: number) {
    super(message, { code: "SyntaxError" });
    this.offset = offset;
  }
}

// Go *json.UnmarshalTypeError. structName is the innermost enclosing
// struct ("" at top level), field the dotted JSON field path from
// the outermost struct ("" at top level); slice/map steps add no
// path segment, matching Go.
export class JsonUnmarshalTypeError extends PortError {
  readonly value: string;
  readonly goType: string;
  readonly structName: string;
  readonly field: string;
  readonly offset: number;

  constructor(
    value: string,
    goType: string,
    structName: string,
    field: string,
    offset: number,
  ) {
    super(
      structName !== "" || field !== ""
        ? `json: cannot unmarshal ${value} into Go struct field ${structName}.${field} of type ${goType}`
        : `json: cannot unmarshal ${value} into Go value of type ${goType}`,
      { code: "UnmarshalTypeError" },
    );
    this.value = value;
    this.goType = goType;
    this.structName = structName;
    this.field = field;
    this.offset = offset;
  }
}

// --- Syntax scanner (Go encoding/json scanner messages) ---

// Go quoteChar on a raw byte: printable ASCII as-is, bytes >= 0x80
// as the Latin-1 character of that byte (the scanner is byte-based,
// so a NBSP reports its first byte 0xC2 as 'Â'), other control bytes
// as '\xNN'.
function quoteCharByte(b: number): string {
  if (b === 0x27) return `'\\''`;
  if (b === 0x22) return `'\\"'`;
  if (b === 0x5c) return `'\\\\'`;
  if (b >= 0x20 && b < 0x7f) return `'${String.fromCharCode(b)}'`;
  if (b >= 0x80) return `'${String.fromCharCode(b)}'`;
  return `'\\x${b.toString(16).padStart(2, "0")}'`;
}

function invalidChar(
  bytes: Uint8Array,
  pos: number,
  context: string,
): JsonSyntaxError {
  // At EOF Go reports a space character and offset = input length
  // (literal/number/string-escape contexts only; structural EOF is
  // "unexpected end of JSON input").
  const b = pos < bytes.length ? bytes[pos] : 0x20;
  const offset = pos < bytes.length ? pos + 1 : bytes.length;
  return new JsonSyntaxError(
    `invalid character ${quoteCharByte(b)} ${context}`,
    offset,
  );
}

function unexpectedEnd(bytes: Uint8Array): JsonSyntaxError {
  return new JsonSyntaxError("unexpected end of JSON input", bytes.length);
}

function isWs(b: number): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d;
}

function skipWs(bytes: Uint8Array, pos: number): number {
  while (pos < bytes.length && isWs(bytes[pos])) pos++;
  return pos;
}

function isDigit(b: number): boolean {
  return b >= 0x30 && b <= 0x39;
}

// Validates a string token starting at bytes[start] === '"'; returns
// the index just past the closing quote.
function scanString(bytes: Uint8Array, start: number): number {
  let i = start + 1;
  for (;;) {
    if (i >= bytes.length) throw unexpectedEnd(bytes);
    const b = bytes[i];
    if (b === 0x22) return i + 1;
    if (b === 0x5c) {
      i++;
      if (i >= bytes.length) {
        throw invalidChar(bytes, i, "in string escape code");
      }
      const e = bytes[i];
      if (
        e === 0x22 || e === 0x5c || e === 0x2f || e === 0x62 ||
        e === 0x66 || e === 0x6e || e === 0x72 || e === 0x74
      ) {
        i++;
        continue;
      }
      if (e === 0x75) {
        for (let k = 1; k <= 4; k++) {
          const h = bytes[i + k];
          const hex =
            h !== undefined &&
            (isDigit(h) ||
              (h >= 0x61 && h <= 0x66) ||
              (h >= 0x41 && h <= 0x46));
          if (!hex) {
            throw invalidChar(
              bytes,
              i + k,
              "in \\u hexadecimal character escape",
            );
          }
        }
        i += 5;
        continue;
      }
      throw invalidChar(bytes, i, "in string escape code");
    }
    if (b < 0x20) throw invalidChar(bytes, i, "in string literal");
    i++;
  }
}

// Validates a number token; returns the index just past it. The
// token ends at the first byte that cannot continue it, and the
// enclosing context judges that byte (so 01 is 0 then an error on 1
// after the value, as in Go).
function scanNumber(bytes: Uint8Array, start: number): number {
  let i = start;
  if (bytes[i] === 0x2d) i++;
  if (i >= bytes.length || !isDigit(bytes[i])) {
    throw invalidChar(bytes, i, "in numeric literal");
  }
  if (bytes[i] === 0x30) {
    i++;
  } else {
    while (i < bytes.length && isDigit(bytes[i])) i++;
  }
  if (bytes[i] === 0x2e) {
    i++;
    if (i >= bytes.length || !isDigit(bytes[i])) {
      throw invalidChar(bytes, i, "after decimal point in numeric literal");
    }
    while (i < bytes.length && isDigit(bytes[i])) i++;
  }
  if (bytes[i] === 0x65 || bytes[i] === 0x45) {
    i++;
    if (bytes[i] === 0x2b || bytes[i] === 0x2d) i++;
    if (i >= bytes.length || !isDigit(bytes[i])) {
      throw invalidChar(bytes, i, "in exponent of numeric literal");
    }
    while (i < bytes.length && isDigit(bytes[i])) i++;
  }
  return i;
}

function scanLiteral(
  bytes: Uint8Array,
  start: number,
  word: string,
): number {
  for (let k = 1; k < word.length; k++) {
    if (bytes[start + k] !== word.charCodeAt(k)) {
      throw invalidChar(
        bytes,
        start + k,
        `in literal ${word} (expecting '${word[k]}')`,
      );
    }
  }
  return start + word.length;
}

const MAX_DEPTH = 10000;

// Whole-input syntax validation, Go json.Unmarshal checkValid:
// iterative (nesting up to 10000 must not overflow the JS stack),
// byte-based, Go messages and offsets.
function validateJson(bytes: Uint8Array): void {
  // Frame kinds on the container stack.
  const stack: number[] = []; // 0x5b '[' or 0x7b '{'
  let pos = skipWs(bytes, 0);
  if (pos >= bytes.length) throw unexpectedEnd(bytes);
  // States: value, valueOrEnd (first array element), keyOrEnd (first
  // object key), key (object key after comma), colon, afterValue.
  let state = "value";
  for (;;) {
    pos = skipWs(bytes, pos);
    if (state === "value" || state === "valueOrEnd") {
      if (pos >= bytes.length) throw unexpectedEnd(bytes);
      const b = bytes[pos];
      if (state === "valueOrEnd" && b === 0x5d) {
        stack.pop();
        pos++;
        state = "afterValue";
        continue;
      }
      if (b === 0x7b || b === 0x5b) {
        if (stack.length >= MAX_DEPTH) {
          throw invalidChar(bytes, pos, "exceeded max depth");
        }
        stack.push(b);
        pos++;
        state = b === 0x7b ? "keyOrEnd" : "valueOrEnd";
        continue;
      }
      if (b === 0x22) pos = scanString(bytes, pos);
      else if (b === 0x2d || isDigit(b)) pos = scanNumber(bytes, pos);
      else if (b === 0x74) pos = scanLiteral(bytes, pos, "true");
      else if (b === 0x66) pos = scanLiteral(bytes, pos, "false");
      else if (b === 0x6e) pos = scanLiteral(bytes, pos, "null");
      else throw invalidChar(bytes, pos, "looking for beginning of value");
      state = "afterValue";
      continue;
    }
    if (state === "keyOrEnd" || state === "key") {
      if (pos >= bytes.length) throw unexpectedEnd(bytes);
      const b = bytes[pos];
      if (state === "keyOrEnd" && b === 0x7d) {
        stack.pop();
        pos++;
        state = "afterValue";
        continue;
      }
      if (b !== 0x22) {
        throw invalidChar(
          bytes,
          pos,
          "looking for beginning of object key string",
        );
      }
      pos = scanString(bytes, pos);
      state = "colon";
      continue;
    }
    if (state === "colon") {
      if (pos >= bytes.length) throw unexpectedEnd(bytes);
      if (bytes[pos] !== 0x3a) {
        throw invalidChar(bytes, pos, "after object key");
      }
      pos++;
      state = "value";
      continue;
    }
    // afterValue
    if (stack.length === 0) {
      if (pos >= bytes.length) return;
      throw invalidChar(bytes, pos, "after top-level value");
    }
    if (pos >= bytes.length) throw unexpectedEnd(bytes);
    const top = stack[stack.length - 1];
    const b = bytes[pos];
    if (top === 0x5b) {
      if (b === 0x2c) {
        pos++;
        state = "value";
      } else if (b === 0x5d) {
        stack.pop();
        pos++;
      } else {
        throw invalidChar(bytes, pos, "after array element");
      }
    } else {
      if (b === 0x2c) {
        pos++;
        state = "key";
      } else if (b === 0x7d) {
        stack.pop();
        pos++;
      } else {
        throw invalidChar(bytes, pos, "after object key:value pair");
      }
    }
  }
}

// --- Decode runtime ---

export interface JsonDecodeOptions {
  disallowUnknownFields?: boolean;
}

export interface JsonField<T> {
  name: string;
  decode: (d: JsonDecoder, target: T) => void;
}

// Decodes one top-level value: syntax-validates the whole input
// first (no mutation on syntax error), runs the generated reader,
// then throws the first recorded type/unknown-field/,string/base64
// error, if any. This is the entry point generated decoders call.
export function jsonDecode<T>(
  bytes: Uint8Array,
  decode: (d: JsonDecoder) => T,
  options?: JsonDecodeOptions,
): T {
  const d = new JsonDecoder(bytes, options);
  const out = decode(d);
  d.finish();
  return out;
}

type JsonKind = "null" | "bool" | "number" | "string" | "array" | "object";

export class JsonDecoder {
  #bytes: Uint8Array;
  #pos = 0;
  #disallowUnknownFields: boolean;
  #savedError: PortError | null = null;
  #structStack: string[] = [];
  #fieldPath: string[] = [];
  #finished = false;

  constructor(bytes: Uint8Array, options?: JsonDecodeOptions) {
    validateJson(bytes);
    this.#bytes = bytes;
    this.#disallowUnknownFields = options?.disallowUnknownFields ?? false;
  }

  // After the top-level value: trailing data is a syntax error;
  // then the first recorded decode error (if any) is thrown. Direct
  // JsonDecoder users must call this; jsonDecode does it for them.
  finish(): void {
    if (this.#finished) return;
    this.#finished = true;
    const pos = skipWs(this.#bytes, this.#pos);
    if (pos < this.#bytes.length) {
      throw invalidChar(this.#bytes, pos, "after top-level value");
    }
    if (this.#savedError !== null) throw this.#savedError;
  }

  #record(err: PortError): void {
    if (this.#savedError === null) this.#savedError = err;
  }

  #recordTypeError(value: string, goType: string, offset: number): void {
    this.#record(
      new JsonUnmarshalTypeError(
        value,
        goType,
        this.#structStack[this.#structStack.length - 1] ?? "",
        this.#fieldPath.join("."),
        offset,
      ),
    );
  }

  #peekKind(): JsonKind {
    this.#pos = skipWs(this.#bytes, this.#pos);
    const b = this.#bytes[this.#pos];
    if (b === 0x6e) return "null";
    if (b === 0x74 || b === 0x66) return "bool";
    if (b === 0x22) return "string";
    if (b === 0x5b) return "array";
    if (b === 0x7b) return "object";
    return "number";
  }

  // Consumes a scalar token (input already validated); returns its
  // raw text for numbers/literals.
  #consumeScalar(): string {
    const start = this.#pos;
    const kind = this.#peekKind();
    if (kind === "string") {
      this.#pos = scanString(this.#bytes, this.#pos);
    } else if (kind === "number") {
      this.#pos = scanNumber(this.#bytes, this.#pos);
    } else {
      // true / false / null
      while (
        this.#pos < this.#bytes.length &&
        this.#bytes[this.#pos] >= 0x61 &&
        this.#bytes[this.#pos] <= 0x7a
      ) {
        this.#pos++;
      }
    }
    return stringFromUtf8(this.#bytes.subarray(start, this.#pos));
  }

  // Skips one value of any shape, iteratively.
  skipValue(): void {
    this.#pos = skipWs(this.#bytes, this.#pos);
    const b = this.#bytes[this.#pos];
    if (b !== 0x5b && b !== 0x7b) {
      this.#consumeScalar();
      return;
    }
    let depth = 0;
    while (this.#pos < this.#bytes.length) {
      const c = this.#bytes[this.#pos];
      if (c === 0x22) {
        this.#pos = scanString(this.#bytes, this.#pos);
        continue;
      }
      if (c === 0x5b || c === 0x7b) depth++;
      if (c === 0x5d || c === 0x7d) {
        depth--;
        this.#pos++;
        if (depth === 0) return;
        continue;
      }
      this.#pos++;
    }
  }

  // Records a type error for the value at the cursor, consumes it,
  // and returns the existing target unchanged (Go keeps the
  // pre-populated value on a type mismatch). Offset is the scalar
  // token end, or composite start + 1, as Go reports.
  #mismatch<T>(existing: T, goType: string): T {
    const kind = this.#peekKind();
    const start = this.#pos;
    if (kind === "object" || kind === "array") {
      this.skipValue();
      this.#recordTypeError(kind, goType, start + 1);
    } else {
      this.#consumeScalar();
      this.#recordTypeError(kind, goType, this.#pos);
    }
    return existing;
  }

  // Decodes a string token at the cursor (validated): escapes,
  // \u surrogate pairs (lone surrogates become U+FFFD, as Go),
  // invalid UTF-8 bytes become one U+FFFD per byte.
  #readStringToken(): string {
    const bytes = this.#bytes;
    let i = this.#pos + 1;
    let out = "";
    let segmentStart = i;
    const flush = (end: number): void => {
      if (end > segmentStart) {
        out += stringFromUtf8(bytes.subarray(segmentStart, end));
      }
    };
    for (;;) {
      const b = bytes[i];
      if (b === 0x22) {
        flush(i);
        this.#pos = i + 1;
        return out;
      }
      if (b !== 0x5c) {
        i++;
        continue;
      }
      flush(i);
      const e = bytes[i + 1];
      i += 2;
      switch (e) {
        case 0x22: out += '"'; break;
        case 0x5c: out += "\\"; break;
        case 0x2f: out += "/"; break;
        case 0x62: out += "\b"; break;
        case 0x66: out += "\f"; break;
        case 0x6e: out += "\n"; break;
        case 0x72: out += "\r"; break;
        case 0x74: out += "\t"; break;
        case 0x75: {
          const unit = parseInt(
            stringFromUtf8(bytes.subarray(i, i + 4)),
            16,
          );
          i += 4;
          if (unit >= 0xd800 && unit <= 0xdbff) {
            // Pair only with an immediately following \uDC00-\uDFFF.
            if (bytes[i] === 0x5c && bytes[i + 1] === 0x75) {
              const low = parseInt(
                stringFromUtf8(bytes.subarray(i + 2, i + 6)),
                16,
              );
              if (low >= 0xdc00 && low <= 0xdfff) {
                out += String.fromCodePoint(
                  0x10000 + ((unit - 0xd800) << 10) + (low - 0xdc00),
                );
                i += 6;
                break;
              }
            }
            out += "�";
          } else if (unit >= 0xdc00 && unit <= 0xdfff) {
            out += "�";
          } else {
            out += String.fromCharCode(unit);
          }
          break;
        }
      }
      segmentStart = i;
    }
  }

  // Struct target: sequential key processing (duplicates merge into
  // the same target), exact name match wins over EqualFold match
  // against another field, absent fields keep existing values, null
  // is a no-op. Unknown keys are skipped, or recorded as
  // `json: unknown field "x"` under disallowUnknownFields.
  readStruct<T extends object>(
    existing: T,
    structName: string,
    goType: string,
    fields: readonly JsonField<T>[],
  ): T {
    const kind = this.#peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      return existing;
    }
    if (kind !== "object") return this.#mismatch(existing, goType);
    this.#pos++; // {
    this.#structStack.push(structName);
    try {
      this.#pos = skipWs(this.#bytes, this.#pos);
      if (this.#bytes[this.#pos] === 0x7d) {
        this.#pos++;
        return existing;
      }
      for (;;) {
        this.#pos = skipWs(this.#bytes, this.#pos);
        const key = this.#readStringToken();
        this.#pos = skipWs(this.#bytes, this.#pos);
        this.#pos++; // :
        let field = fields.find((f) => f.name === key);
        if (field === undefined) {
          field = fields.find((f) => equalFold(f.name, key));
        }
        if (field === undefined) {
          if (this.#disallowUnknownFields) {
            this.#record(new PortError(`json: unknown field ${quote(key)}`));
          }
          this.skipValue();
        } else {
          this.#fieldPath.push(field.name);
          try {
            field.decode(this, existing);
          } finally {
            this.#fieldPath.pop();
          }
        }
        this.#pos = skipWs(this.#bytes, this.#pos);
        if (this.#bytes[this.#pos] === 0x2c) {
          this.#pos++;
          continue;
        }
        this.#pos++; // }
        return existing;
      }
    } finally {
      this.#structStack.pop();
    }
  }

  readString(existing: string, goType = "string"): string {
    const kind = this.#peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      return existing;
    }
    if (kind !== "string") return this.#mismatch(existing, goType);
    return this.#readStringToken();
  }

  readBool(existing: boolean, goType = "bool"): boolean {
    const kind = this.#peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      return existing;
    }
    if (kind !== "bool") return this.#mismatch(existing, goType);
    return this.#consumeScalar() === "true";
  }

  // Integer conversion from the raw token: integer form only
  // (1.0/1e2 are type errors), range-checked by bitSize via BigInt.
  #readIntBig(
    existing: bigint,
    goType: string,
    bitSize: number,
    signed: boolean,
  ): bigint {
    const kind = this.#peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      return existing;
    }
    if (kind !== "number") return this.#mismatch(existing, goType);
    const raw = this.#consumeScalar();
    if (!/^-?\d+$/.test(raw)) {
      this.#recordTypeError(`number ${raw}`, goType, this.#pos);
      return existing;
    }
    const value = BigInt(raw);
    const bits = BigInt(bitSize);
    const min = signed ? -(2n ** (bits - 1n)) : 0n;
    const max = signed ? 2n ** (bits - 1n) - 1n : 2n ** bits - 1n;
    if (value < min || value > max) {
      this.#recordTypeError(`number ${raw}`, goType, this.#pos);
      return existing;
    }
    return value;
  }

  readInt(existing: number, goType: string, bitSize: number): number {
    return Number(this.#readIntBig(BigInt(existing), goType, bitSize, true));
  }

  readUint(existing: number, goType: string, bitSize: number): number {
    return Number(this.#readIntBig(BigInt(existing), goType, bitSize, false));
  }

  readInt64(existing: bigint, goType = "int64"): bigint {
    return this.#readIntBig(existing, goType, 64, true);
  }

  readUint64(existing: bigint, goType = "uint64"): bigint {
    return this.#readIntBig(existing, goType, 64, false);
  }

  readFloat(existing: number, goType: string, bitSize: 32 | 64): number {
    const kind = this.#peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      return existing;
    }
    if (kind !== "number") return this.#mismatch(existing, goType);
    const raw = this.#consumeScalar();
    let value = Number(raw);
    if (bitSize === 32) value = Math.fround(value);
    if (!Number.isFinite(value)) {
      this.#recordTypeError(`number ${raw}`, goType, this.#pos);
      return existing;
    }
    return value;
  }

  // []byte: base64 standard encoding with padding; "" is an empty
  // non-nil slice, null is nil. Invalid base64 records Go's
  // CorruptInputError message and keeps the existing value.
  readBytes(
    existing: Uint8Array | null,
    goType = "[]uint8",
  ): Uint8Array | null {
    const kind = this.#peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      return null;
    }
    if (kind !== "string") return this.#mismatch(existing, goType);
    const text = this.#readStringToken();
    try {
      return decodeBase64Std(text);
    } catch (err) {
      this.#record(
        err instanceof PortError ? err : new PortError(String(err)),
      );
      return existing;
    }
  }

  // json.RawMessage: the exact bytes of the value token (internal
  // whitespace preserved), copied. Null yields the bytes "null",
  // as Go calls RawMessage's UnmarshalJSON with null.
  readRaw(_existing: Uint8Array | null): Uint8Array {
    this.#pos = skipWs(this.#bytes, this.#pos);
    const start = this.#pos;
    this.skipValue();
    return this.#bytes.slice(start, this.#pos);
  }

  // interface{}: null clears, numbers are float64 (overflow records
  // a float64 type error and yields null for that element), arrays
  // and objects are fresh; duplicate object keys last-win including
  // null. Iterative so deep nesting cannot overflow the JS stack.
  readAny(existing: unknown): unknown {
    type Frame =
      | { kind: "array"; out: unknown[] }
      | { kind: "object"; out: Record<string, unknown>; key: string };
    const stack: Frame[] = [];
    let value: unknown;
    for (;;) {
      const kind = this.#peekKind();
      if (kind === "array") {
        this.#pos++;
        this.#pos = skipWs(this.#bytes, this.#pos);
        if (this.#bytes[this.#pos] === 0x5d) {
          this.#pos++;
          value = [];
        } else {
          stack.push({ kind: "array", out: [] });
          continue;
        }
      } else if (kind === "object") {
        this.#pos++;
        this.#pos = skipWs(this.#bytes, this.#pos);
        if (this.#bytes[this.#pos] === 0x7d) {
          this.#pos++;
          value = {};
        } else {
          const key = this.#readObjectKey();
          stack.push({ kind: "object", out: {}, key });
          continue;
        }
      } else if (kind === "null") {
        this.#consumeScalar();
        value = null;
      } else if (kind === "bool") {
        value = this.#consumeScalar() === "true";
      } else if (kind === "string") {
        value = this.#readStringToken();
      } else {
        const raw = this.#consumeScalar();
        const num = Number(raw);
        if (!Number.isFinite(num)) {
          // Go's interface{} literal path reports the offset one
          // byte past the number token.
          this.#recordTypeError(`number ${raw}`, "float64", this.#pos + 1);
          // At the top of this read Go keeps the existing value;
          // nested inside an any-container the element is nil.
          if (stack.length === 0) return existing;
          value = null;
        } else {
          value = num;
        }
      }
      // Deliver the completed value to enclosing containers.
      for (;;) {
        if (stack.length === 0) return value;
        const top = stack[stack.length - 1];
        if (top.kind === "array") {
          top.out.push(value);
        } else {
          Object.defineProperty(top.out, top.key, {
            value,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        this.#pos = skipWs(this.#bytes, this.#pos);
        const b = this.#bytes[this.#pos];
        if (b === 0x2c) {
          this.#pos++;
          if (top.kind === "object") {
            top.key = this.#readObjectKey();
          }
          break; // read next element/member value
        }
        this.#pos++; // ] or }
        stack.pop();
        value = top.out;
      }
    }
  }

  #readObjectKey(): string {
    this.#pos = skipWs(this.#bytes, this.#pos);
    const key = this.#readStringToken();
    this.#pos = skipWs(this.#bytes, this.#pos);
    this.#pos++; // :
    return key;
  }

  // Pointer target: null clears; otherwise the existing pointee is
  // reused (struct merge) or zero() allocated first, so a type
  // error inside still leaves a non-nil pointer, as Go.
  readPointer<T>(
    existing: T | null,
    zero: () => T,
    decode: (d: JsonDecoder, current: T) => T,
  ): T | null {
    if (this.#peekKind() === "null") {
      this.#consumeScalar();
      return null;
    }
    return decode(this, existing ?? zero());
  }

  // Slice target: null is nil, [] is empty non-nil. A non-nil
  // existing array is mutated and returned as the same object
  // (backing reuse): element i decodes into existing[i] when
  // present (struct/map elements merge, a null scalar element keeps
  // its old value), zero() beyond the old length; the length resets
  // to the new element count.
  readSlice<T>(
    existing: T[] | null,
    goType: string,
    zero: () => T,
    decodeElem: (d: JsonDecoder, current: T, index: number) => T,
  ): T[] | null {
    const kind = this.#peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      return null;
    }
    if (kind !== "array") return this.#mismatch(existing, goType);
    this.#pos++; // [
    const out: T[] = existing ?? [];
    const old = existing === null ? [] : existing.slice();
    out.length = 0;
    this.#pos = skipWs(this.#bytes, this.#pos);
    if (this.#bytes[this.#pos] === 0x5d) {
      this.#pos++;
      return out;
    }
    let index = 0;
    for (;;) {
      const current = index < old.length ? old[index] : zero();
      out.push(decodeElem(this, current, index));
      index++;
      this.#pos = skipWs(this.#bytes, this.#pos);
      if (this.#bytes[this.#pos] === 0x2c) {
        this.#pos++;
        continue;
      }
      this.#pos++; // ]
      return out;
    }
  }

  // Map target: null is nil, {} is empty non-nil. An existing map
  // is mutated and returned (unmentioned entries survive, duplicate
  // map-valued keys merge entries), but each value decodes into a
  // FRESH zero(): Go map values are not addressable, so a repeated
  // key replaces the entry wholesale instead of merging into it.
  readMap<V>(
    existing: Map<string, V> | null,
    goType: string,
    zero: () => V,
    decodeValue: (d: JsonDecoder, current: V, key: string) => V,
  ): Map<string, V> | null {
    return this.#readMapImpl(
      existing,
      goType,
      zero,
      decodeValue,
      (key) => key,
    );
  }

  // Map with integer keys: JSON object keys are strings that Go
  // parses as the key type; a parse failure records a type error
  // (value "number <key>", goType = key type) and skips the entry.
  readIntKeyMap<V>(
    existing: Map<number, V> | null,
    goType: string,
    keyGoType: string,
    keyBitSize: number,
    zero: () => V,
    decodeValue: (d: JsonDecoder, current: V, key: number) => V,
  ): Map<number, V> | null {
    return this.#readMapImpl(
      existing,
      goType,
      zero,
      decodeValue,
      (key, keyEndOffset) => {
        if (!/^-?\d+$/.test(key)) {
          this.#recordTypeError(`number ${key}`, keyGoType, keyEndOffset);
          return undefined;
        }
        const value = BigInt(key);
        const bits = BigInt(keyBitSize);
        const signed = !keyGoType.startsWith("uint");
        const min = signed ? -(2n ** (bits - 1n)) : 0n;
        const max = signed ? 2n ** (bits - 1n) - 1n : 2n ** bits - 1n;
        if (value < min || value > max) {
          this.#recordTypeError(`number ${key}`, keyGoType, keyEndOffset);
          return undefined;
        }
        return Number(value);
      },
    );
  }

  #readMapImpl<K, V>(
    existing: Map<K, V> | null,
    goType: string,
    zero: () => V,
    decodeValue: (d: JsonDecoder, current: V, key: K) => V,
    parseKey: (key: string, keyEndOffset: number) => K | undefined,
  ): Map<K, V> | null {
    const kind = this.#peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      return null;
    }
    if (kind !== "object") return this.#mismatch(existing, goType);
    this.#pos++; // {
    const out: Map<K, V> = existing ?? new Map<K, V>();
    this.#pos = skipWs(this.#bytes, this.#pos);
    if (this.#bytes[this.#pos] === 0x7d) {
      this.#pos++;
      return out;
    }
    for (;;) {
      this.#pos = skipWs(this.#bytes, this.#pos);
      const rawKeyStart = this.#pos;
      const rawKey = this.#readStringToken();
      // Go reports an int-key parse error at the offset just past
      // the key's opening quote.
      const keyEndOffset = rawKeyStart + 1;
      this.#pos = skipWs(this.#bytes, this.#pos);
      this.#pos++; // :
      const key = parseKey(rawKey, keyEndOffset);
      if (key === undefined) {
        this.skipValue();
      } else {
        out.set(key, decodeValue(this, zero(), key));
      }
      this.#pos = skipWs(this.#bytes, this.#pos);
      if (this.#bytes[this.#pos] === 0x2c) {
        this.#pos++;
        continue;
      }
      this.#pos++; // }
      return out;
    }
  }

  // ,string tag: the JSON value must be a string whose content is
  // the literal. Null is a no-op; an unquoted value and content
  // that is not a literal of the target kind record Go's
  // invalid-use error; content that is a number/string literal of
  // the wrong kind or out of range records a type error.
  #readQuotedContent<T>(
    existing: T,
    goType: string,
  ): { content: string; endOffset: number } | { done: T } {
    const kind = this.#peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      return { done: existing };
    }
    if (kind !== "string") {
      this.skipValue();
      this.#record(
        new PortError(
          `json: invalid use of ,string struct tag, trying to unmarshal unquoted value into ${goType}`,
        ),
      );
      return { done: existing };
    }
    const content = this.#readStringToken();
    return { content, endOffset: this.#pos };
  }

  #quotedInvalidUse<T>(existing: T, goType: string, content: string): T {
    this.#record(
      new PortError(
        `json: invalid use of ,string struct tag, trying to unmarshal ${quote(content)} into ${goType}`,
      ),
    );
    return existing;
  }

  // If content is exactly a JSON string literal, returns its decoded
  // value; otherwise undefined.
  #quotedStringLiteral(content: string): string | undefined {
    const bytes = new TextEncoder().encode(content);
    if (bytes[0] !== 0x22) return undefined;
    try {
      if (scanString(bytes, 0) !== bytes.length) return undefined;
    } catch {
      return undefined;
    }
    const sub = new JsonDecoder(bytes);
    return sub.readString("");
  }

  #readQuotedIntBig(
    existing: bigint,
    goType: string,
    bitSize: number,
    signed: boolean,
  ): bigint {
    const got = this.#readQuotedContent(existing, goType);
    if ("done" in got) return got.done;
    const { content, endOffset } = got;
    const first = content[0];
    if (first !== undefined && (isDigit(first.charCodeAt(0)) || first === "-")) {
      if (!/^-?\d+$/.test(content)) {
        this.#recordTypeError(`number ${content}`, goType, endOffset);
        return existing;
      }
      const value = BigInt(content);
      const bits = BigInt(bitSize);
      const min = signed ? -(2n ** (bits - 1n)) : 0n;
      const max = signed ? 2n ** (bits - 1n) - 1n : 2n ** bits - 1n;
      if (value < min || value > max) {
        this.#recordTypeError(`number ${content}`, goType, endOffset);
        return existing;
      }
      return value;
    }
    if (this.#quotedStringLiteral(content) !== undefined) {
      this.#recordTypeError("string", goType, endOffset);
      return existing;
    }
    return this.#quotedInvalidUse(existing, goType, content);
  }

  readQuotedInt(existing: number, goType: string, bitSize: number): number {
    return Number(
      this.#readQuotedIntBig(BigInt(existing), goType, bitSize, true),
    );
  }

  readQuotedUint(existing: number, goType: string, bitSize: number): number {
    return Number(
      this.#readQuotedIntBig(BigInt(existing), goType, bitSize, false),
    );
  }

  readQuotedInt64(existing: bigint, goType = "int64"): bigint {
    return this.#readQuotedIntBig(existing, goType, 64, true);
  }

  readQuotedUint64(existing: bigint, goType = "uint64"): bigint {
    return this.#readQuotedIntBig(existing, goType, 64, false);
  }

  readQuotedFloat(
    existing: number,
    goType: string,
    bitSize: 32 | 64,
  ): number {
    const got = this.#readQuotedContent(existing, goType);
    if ("done" in got) return got.done;
    const { content, endOffset } = got;
    const first = content[0];
    if (first !== undefined && (isDigit(first.charCodeAt(0)) || first === "-")) {
      if (!/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(content)) {
        this.#recordTypeError(`number ${content}`, goType, endOffset);
        return existing;
      }
      let value = Number(content);
      if (bitSize === 32) value = Math.fround(value);
      if (!Number.isFinite(value)) {
        this.#recordTypeError(`number ${content}`, goType, endOffset);
        return existing;
      }
      return value;
    }
    if (this.#quotedStringLiteral(content) !== undefined) {
      this.#recordTypeError("string", goType, endOffset);
      return existing;
    }
    return this.#quotedInvalidUse(existing, goType, content);
  }

  readQuotedBool(existing: boolean, goType = "bool"): boolean {
    const got = this.#readQuotedContent(existing, goType);
    if ("done" in got) return got.done;
    const { content, endOffset } = got;
    if (content === "true") return true;
    if (content === "false") return false;
    if (this.#quotedStringLiteral(content) !== undefined) {
      this.#recordTypeError("string", goType, endOffset);
      return existing;
    }
    return this.#quotedInvalidUse(existing, goType, content);
  }

  readQuotedString(existing: string, goType = "string"): string {
    const got = this.#readQuotedContent(existing, goType);
    if ("done" in got) return got.done;
    const decoded = this.#quotedStringLiteral(got.content);
    if (decoded === undefined) {
      return this.#quotedInvalidUse(existing, goType, got.content);
    }
    return decoded;
  }
}

// Go base64.StdEncoding.DecodeString as encoding/json applies it to
// []byte: \r and \n ignored, padding required, and a truncated
// final quantum reports the offset where that quantum starts
// ("aGk" -> byte 0), unlike a generic streaming decoder.
function decodeBase64Std(text: string): Uint8Array {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const values = new Map([...alphabet].map((c, i) => [c, i]));
  const input = new TextEncoder().encode(text);
  const out: number[] = [];
  let quantumStart = 0;
  let group: number[] = [];
  let padding = 0;
  let finished = false;
  for (let i = 0; i < input.length; i++) {
    const b = input[i];
    if (b === 0x0d || b === 0x0a) continue;
    if (group.length === 0 && padding === 0) quantumStart = i;
    if (finished) {
      throw new PortError(`illegal base64 data at input byte ${i}`);
    }
    const ch = String.fromCharCode(b);
    if (ch === "=") {
      padding++;
      if (group.length + padding > 4 || padding > 2) {
        throw new PortError(`illegal base64 data at input byte ${i}`);
      }
      if (group.length + padding === 4) {
        finished = true;
      }
      continue;
    }
    if (padding > 0) {
      throw new PortError(`illegal base64 data at input byte ${i}`);
    }
    const value = values.get(ch);
    if (value === undefined) {
      throw new PortError(`illegal base64 data at input byte ${i}`);
    }
    group.push(value);
    if (group.length === 4) {
      out.push(
        (group[0] << 2) | (group[1] >> 4),
        ((group[1] & 0x0f) << 4) | (group[2] >> 2),
        ((group[2] & 0x03) << 6) | group[3],
      );
      group = [];
    }
  }
  if (group.length + padding !== 0) {
    // Final partial quantum: 2 data + "==" or 3 data + "=".
    if (group.length === 2 && padding === 2) {
      out.push((group[0] << 2) | (group[1] >> 4));
    } else if (group.length === 3 && padding === 1) {
      out.push(
        (group[0] << 2) | (group[1] >> 4),
        ((group[1] & 0x0f) << 4) | (group[2] >> 2),
      );
    } else {
      throw new PortError(
        `illegal base64 data at input byte ${quantumStart}`,
      );
    }
  }
  return new Uint8Array(out);
}

// Compacts a json.RawMessage the way Go's marshal does: insignificant
// whitespace removed, HTML escaping applied to literal <, >, & and
// U+2028/U+2029 inside strings, while existing escape sequences,
// number literals (1.0, 1e2), and duplicate keys survive unchanged.
// An empty RawMessage and invalid JSON are marshal errors in Go, not
// null and not passthrough; a nil RawMessage is the caller's null.
// The invalid-JSON error carries Go's scanner message and offset.
export function jsonCompactRaw(raw: Uint8Array): string {
  if (raw.length === 0) {
    throw new PortError(
      "json: error calling MarshalJSON for type json.RawMessage: unexpected end of JSON input",
    );
  }
  try {
    validateJson(raw);
  } catch (err) {
    if (err instanceof JsonSyntaxError) {
      throw new PortError(
        `json: error calling MarshalJSON for type json.RawMessage: ${err.message}`,
        { causes: [err] },
      );
    }
    throw err;
  }
  const text = stringFromUtf8(raw);
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === '"') {
      // Copy the string token lexically: escape sequences pass through
      // byte-identical, literal HTML-escapable characters are escaped.
      out += ch;
      i++;
      while (i < text.length) {
        const c = text[i];
        if (c === "\\") {
          out += text.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (c === '"') {
          out += c;
          i++;
          break;
        }
        if (c === "<") out += "\\u003c";
        else if (c === ">") out += "\\u003e";
        else if (c === "&") out += "\\u0026";
        else if (c === "\u2028") out += "\\u2028";
        else if (c === "\u2029") out += "\\u2029";
        else out += c;
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

// Parses JSON with json.Unmarshal bounds into an interface{}-shaped
// value (numbers as float64, as Go): whole input only, Go scanner
// syntax messages/offsets, float64 overflow is a type error. Struct
// targets use jsonDecode with generated field specs instead.
export function jsonUnmarshal(bytes: Uint8Array): unknown {
  return jsonDecode(bytes, (d) => d.readAny(null));
}

// Struct field lookup for a decoded object: an exact tag/name match
// wins; otherwise Go falls back to an EqualFold match. Returns
// undefined when neither exists (the field keeps its zero value).
// Note this is a lookup helper for already-parsed objects; generated
// struct decoders use JsonDecoder.readStruct, whose sequential key
// processing also reproduces duplicate-key merge.
export function jsonField(
  obj: Record<string, unknown>,
  tag: string,
): unknown {
  if (Object.prototype.hasOwnProperty.call(obj, tag)) {
    return obj[tag];
  }
  // Go's fallback is strings.EqualFold (simple case folding), not
  // lowercasing: a Kelvin-sign key matches a "k" tag.
  for (const key of Object.keys(obj)) {
    if (equalFold(key, tag)) {
      return obj[key];
    }
  }
  return undefined;
}

// Go map[string]... marshal: keys sorted bytewise, values already
// encoded by the caller. Integer-like keys would be reordered by a JS
// object, so the encoder takes entries explicitly (PORTING.md
// section 4).
export function jsonEncodeStringMap(
  entries: ReadonlyArray<readonly [string, string]>,
): string {
  const sorted = [...entries].sort((a, b) => stringCompare(a[0], b[0]));
  const parts = sorted.map(([k, v]) => `${jsonQuote(k)}:${v}`);
  return "{" + parts.join(",") + "}";
}
