// encoding/json boundary helpers plus the D-21 decode runtime
// (PORTING.md section 4): string quoting with HTML escaping,
// RawMessage compaction, whole-input unmarshal, struct field lookup,
// and the raw-token scan decoder that generated marshal/decode pairs
// call. Per-struct pairs are generated (interface-decisions.md section 2);
// this file is the shared runtime they build on, implementing Go's
// decoder semantics once: syntax validation of the whole input before
// any mutation, duplicate-key merge, null no-op on non-pointer
// targets, case-insensitive field fallback, slice-backing reuse
// (including capacity elements past the current length), int64/uint64
// raw-token precision, and Go's syntax/type error messages with byte
// offsets.
//
// Marshal side: jsonQuote, jsonCompactRaw, the map encoders, and
// the scalar/container primitives at the end of this file
// (jsonEncodeFloat, jsonEncodeBool, jsonCheckFixedArray,
// jsonEncodeBytes, jsonEncodeRaw, jsonEncodeTime,
// jsonEncodeQuoted, jsonEncodeIntKeyMap, jsonEncodeAny,
// jsonUnsupportedMarshal). Generated marshal<Name> functions compose
// them per field; do not hand-roll equivalents at call sites.
//
// Generator contract (decode side). For a Go struct Foo in package
// pkg, the generated decoder is:
//
//   export function decodeFoo(bytes: Uint8Array, existing?: Foo): Foo {
//     const target = existing ?? new Foo();
//     return jsonDecode(bytes, (d) =>
//       d.readStruct(target, "Foo", "pkg.Foo", [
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
// order on the marshal side.
//
// Reader protocol (explicit-stack machine): every reader registers a
// frame and returns an opaque placeholder; the decoder driver then
// processes frames iteratively, so nesting depth (Go allows 10000)
// never grows the JS call stack. Consequences the generator must
// honor:
//   - Each field/element/value callback calls exactly one reader.
//     Field callbacks assign the reader result to the field property
//     (t.x = d.readX(t.x)); element/value callbacks return the reader
//     result directly. Transforming the placeholder (arithmetic,
//     wrapping) is a contract error.
//   - The placeholder is installed in the target until the frame
//     completes; do not inspect the target mid-decode (hooks receive
//     their own existing value and raw token instead).
//   - The top-level target is created outside the jsonDecode
//     callback (as above), never inside it.
//   - Nested generated decoders reuse the same JsonDecoder instance;
//     creating a fresh jsonDecode for a nested value would lose
//     disallowUnknownFields and the field-path error context. The
//     option travels through JsonDecodeOptions /
//     JsonStreamDecoder.disallowUnknownFields(), and generated code
//     can read it back via d.disallowUnknownFields.
//
// Error model, as Go: syntax errors throw from the JsonDecoder
// constructor before any mutation. Type errors, unknown-field
// errors, unquoted ,string errors, and base64 errors are recorded
// (first one wins) and decoding continues; jsonDecode throws the
// recorded error after the top-level value. Quoted-content invalid
// use, custom UnmarshalJSON hook errors, and time.Time parse errors
// abort decoding immediately and supersede any recorded error; the
// partially mutated target keeps Go's state (allocated pointers stay
// allocated, completed fields/elements stay installed).
//
// Type mapping notes:
//   - 64-bit Go int/uint/int64/uint64 fields are bigint, read with
//     readInt64/readUint64 (goType "int"/"uint"/"int64"/"uint64").
//     readInt/readUint are number readers for bitSize 8/16/32 only
//     and reject larger bitSizes instead of losing precision.
//   - map[int64]V / map[uint64]V / map[int]V / map[uint]V keys are
//     bigint (readBigIntKeyMap); narrower integer keys are number
//     (readIntKeyMap). Signed keys accept a leading '+', unsigned
//     keys reject both signs, as Go's key parsing does.
//   - ,string applies only to string/bool/int/uint/float kinds and
//     to a single pointer to one of those (readQuotedPointer*). On
//     any other kind (slice, map, struct, time.Time, **T, ...) Go
//     ignores the tag; emit the plain reader for those.
//   - time.Time fields use readTime (bigint nanoseconds, gostd
//     time.ts); types with UnmarshalJSON use readCustom. A pointer
//     to either is readPointer around readTime/readCustom, so JSON
//     null clears without invoking the hook.
//   - Fixed arrays [N]T use readArray; chan/func/complex and other
//     kinds Go cannot unmarshal into use readUnsupported.
//   - Framing: jsonDecode is json.Unmarshal (whole input, trailing
//     data is a syntax error unless allowTrailingData is set);
//     JsonStreamDecoder is json.Decoder (one value per decode call,
//     trailing values remain, EOF on empty input).

import { PortError } from "../types/errors.ts";
import { base64StdEncode } from "./encoding_base64.ts";
import { equalFold, stringCompare, stringFromUtf8, utf8Bytes } from "./strings.ts";
import { quote } from "./strconv.ts";
import { formatRFC3339Nano, parseRFC3339Nano } from "./time.ts";
import { isPrint } from "./unicode.ts";

// Go encoding/json string encoding with HTML escaping on (the
// json.Marshal default): <, >, & become \u003c etc., U+2028/U+2029
// are escaped, control characters use \n \r \t \b \f or \u00XX, and DEL
// (0x7f) passes through literally, as in Go. Invalid UTF-8 becomes
// U+FFFD in Go; a JS string cannot hold invalid UTF-8, so the only
// input reaching that path is a lone surrogate - and JSON marshal is
// the one place PORTING.md section 3 permits Go's own substitution
// instead of a TypeError.
export function jsonQuote(s: string): string {
  if (typeof s !== "string") {
    throw new PortError(
      `json: unsupported value: ${String(s)} is not a string`,
    );
  }
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const code = s.codePointAt(i) as number;
    const ch = String.fromCodePoint(code);
    switch (ch) {
      case '"': out += '\\"'; continue;
      case "\\": out += "\\\\"; continue;
      case "\n": out += "\\n"; continue;
      case "\r": out += "\\r"; continue;
      case "\t": out += "\\t"; continue;
      case "\b": out += "\\b"; continue;
      case "\f": out += "\\f"; continue;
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
    } else if (code >= 0xd800 && code <= 0xdfff) {
      // Lone surrogate: Go's invalid-UTF-8 substitution (see above).
      // A valid pair arrives as one astral code point and falls
      // through to the literal branch, advancing past both units.
      out += "\\ufffd";
    } else {
      out += ch;
      if (code > 0xffff) i++;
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

// Go base64.CorruptInputError: the byte offset of the illegal input
// byte. Defined here because encoding/json surfaces it for []byte;
// encoding_base64.ts should adopt this class when that shard opens
// (it currently throws a plain PortError with the same message).
export class Base64CorruptInputError extends PortError {
  readonly offset: number;

  constructor(offset: number) {
    super(`illegal base64 data at input byte ${offset}`, {
      code: "CorruptInputError",
    });
    this.offset = offset;
  }
}

// Go io.EOF as json.Decoder.Decode reports it on empty input, and
// io.ErrUnexpectedEOF for a value truncated by end of input. These
// are sentinels: identity is the check (errorsIs), per errors.ts.
export const errJsonEOF = new PortError("EOF", { code: "EOF" });
export const errJsonUnexpectedEOF = new PortError("unexpected EOF", {
  code: "UnexpectedEOF",
});

// --- Syntax scanner (Go encoding/json scanner messages) ---

// Go quoteChar on a raw byte, which is strconv.QuoteRune of the
// byte as a Latin-1 rune: named escapes \a \b \f \n \r \t \v, \'
// and \\, printable runes literal (so byte 0xC2 reports 'Â' and
// 0xFF reports 'ÿ'), other bytes < 0x80 as '\xNN' and non-printable
// Latin-1 bytes (0x80-0xA0, 0xAD) as '\u00NN'. A double quote is
// NOT escaped: Go reports '"' plainly.
function quoteCharByte(b: number): string {
  switch (b) {
    case 0x07: return `'\\a'`;
    case 0x08: return `'\\b'`;
    case 0x09: return `'\\t'`;
    case 0x0a: return `'\\n'`;
    case 0x0b: return `'\\v'`;
    case 0x0c: return `'\\f'`;
    case 0x0d: return `'\\r'`;
    case 0x27: return `'\\''`;
    case 0x5c: return `'\\\\'`;
  }
  if (isPrint(b)) return `'${String.fromCharCode(b)}'`;
  if (b < 0x80) return `'\\x${b.toString(16).padStart(2, "0")}'`;
  return `'\\u${b.toString(16).padStart(4, "0")}'`;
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
// the index just past the closing quote. In stream mode (json.
// Decoder framing) EOF inside the token is io.ErrUnexpectedEOF
// instead of the whole-input scanner messages.
function scanString(bytes: Uint8Array, start: number, stream = false): number {
  let i = start + 1;
  for (;;) {
    if (i >= bytes.length) {
      if (stream) throw errJsonUnexpectedEOF;
      throw unexpectedEnd(bytes);
    }
    const b = bytes[i];
    if (b === 0x22) return i + 1;
    if (b === 0x5c) {
      i++;
      if (i >= bytes.length) {
        if (stream) throw errJsonUnexpectedEOF;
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
            if (stream && i + k >= bytes.length) throw errJsonUnexpectedEOF;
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
function scanNumber(bytes: Uint8Array, start: number, stream = false): number {
  let i = start;
  if (bytes[i] === 0x2d) i++;
  if (i >= bytes.length || !isDigit(bytes[i])) {
    if (stream && i >= bytes.length) throw errJsonUnexpectedEOF;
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
      if (stream && i >= bytes.length) throw errJsonUnexpectedEOF;
      throw invalidChar(bytes, i, "after decimal point in numeric literal");
    }
    while (i < bytes.length && isDigit(bytes[i])) i++;
  }
  if (bytes[i] === 0x65 || bytes[i] === 0x45) {
    i++;
    if (bytes[i] === 0x2b || bytes[i] === 0x2d) i++;
    if (i >= bytes.length || !isDigit(bytes[i])) {
      if (stream && i >= bytes.length) throw errJsonUnexpectedEOF;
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
  stream = false,
): number {
  const wordBytes = utf8Bytes(word);
  for (let k = 1; k < wordBytes.length; k++) {
    if (bytes[start + k] !== wordBytes[k]) {
      if (stream && start + k >= bytes.length) throw errJsonUnexpectedEOF;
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

// Syntax validation state machine shared by whole-input validation
// (json.Unmarshal checkValid: trailing data is an error) and stream
// framing (json.Decoder: validate one value, return its end offset,
// EOF mid-value is io.ErrUnexpectedEOF). Iterative (nesting up to
// 10000 must not overflow the JS stack), byte-based, Go messages
// and offsets. In stream mode the returned end excludes trailing
// whitespace; offsets in errors are absolute in the given bytes.
function scanJsonValue(
  bytes: Uint8Array,
  start: number,
  mode: "whole" | "stream" | "trailing",
): number {
  const stream = mode === "stream";
  const stack: number[] = []; // 0x5b '[' or 0x7b '{'
  let pos = skipWs(bytes, start);
  if (pos >= bytes.length) {
    if (stream) throw errJsonUnexpectedEOF;
    throw unexpectedEnd(bytes);
  }
  // States: value, valueOrEnd (first array element), keyOrEnd (first
  // object key), key (object key after comma), colon, afterValue.
  let state = "value";
  let valueEnd = pos;
  const eof = (): Error =>
    stream ? errJsonUnexpectedEOF : unexpectedEnd(bytes);
  for (;;) {
    pos = skipWs(bytes, pos);
    if (state === "value" || state === "valueOrEnd") {
      if (pos >= bytes.length) throw eof();
      const b = bytes[pos];
      if (state === "valueOrEnd" && b === 0x5d) {
        stack.pop();
        pos++;
        valueEnd = pos;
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
      if (b === 0x22) pos = scanString(bytes, pos, stream);
      else if (b === 0x2d || isDigit(b)) pos = scanNumber(bytes, pos, stream);
      else if (b === 0x74) pos = scanLiteral(bytes, pos, "true", stream);
      else if (b === 0x66) pos = scanLiteral(bytes, pos, "false", stream);
      else if (b === 0x6e) pos = scanLiteral(bytes, pos, "null", stream);
      else throw invalidChar(bytes, pos, "looking for beginning of value");
      valueEnd = pos;
      state = "afterValue";
      continue;
    }
    if (state === "keyOrEnd" || state === "key") {
      if (pos >= bytes.length) throw eof();
      const b = bytes[pos];
      if (state === "keyOrEnd" && b === 0x7d) {
        stack.pop();
        pos++;
        valueEnd = pos;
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
      pos = scanString(bytes, pos, stream);
      state = "colon";
      continue;
    }
    if (state === "colon") {
      if (pos >= bytes.length) throw eof();
      if (bytes[pos] !== 0x3a) {
        throw invalidChar(bytes, pos, "after object key");
      }
      pos++;
      state = "value";
      continue;
    }
    // afterValue
    if (stack.length === 0) {
      if (mode !== "whole") return valueEnd;
      if (pos >= bytes.length) return valueEnd;
      throw invalidChar(bytes, pos, "after top-level value");
    }
    if (pos >= bytes.length) throw eof();
    const top = stack[stack.length - 1];
    const b = bytes[pos];
    if (top === 0x5b) {
      if (b === 0x2c) {
        pos++;
        state = "value";
      } else if (b === 0x5d) {
        stack.pop();
        pos++;
        valueEnd = pos;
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
        valueEnd = pos;
      } else {
        throw invalidChar(bytes, pos, "after object key:value pair");
      }
    }
  }
}

function validateJson(bytes: Uint8Array): void {
  scanJsonValue(bytes, 0, "whole");
}

// --- Decode runtime ---

export interface JsonDecodeOptions {
  disallowUnknownFields?: boolean;
  // json.Unmarshal rejects trailing data; set this to decode the
  // first value and ignore the rest (json.Decoder framing without
  // the stream object). The consumed length is not reported; use
  // JsonStreamDecoder when it matters.
  allowTrailingData?: boolean;
}

export interface JsonField<T> {
  name: string;
  decode: (d: JsonDecoder, target: T) => void;
}

export type JsonKind =
  | "null"
  | "bool"
  | "number"
  | "string"
  | "array"
  | "object";

// Context handed to a custom UnmarshalJSON hook: where the value
// sits in the input and in the struct field path, so the hook can
// build Go-shaped errors without re-deriving it.
export interface JsonHookContext {
  // Byte offset of the value token start within the decoded input
  // (for JsonStreamDecoder: relative to the end of the previous
  // value, leading whitespace counted, like its type errors).
  offset: number;
  kind: JsonKind;
  goType: string;
  structName: string;
  fieldPath: string;
}

export type JsonUnmarshalHook<T> = (
  existing: T,
  raw: Uint8Array,
  ctx: JsonHookContext,
) => T;

// Decodes one top-level value: syntax-validates the whole input
// first (no mutation on syntax error), runs the generated reader,
// then throws the first recorded type/unknown-field/unquoted/base64
// error, if any. Abort errors (quoted-content invalid use, hook
// errors) throw immediately and supersede the recorded error. This
// is the entry point generated decoders call.
export function jsonDecode<T>(
  bytes: Uint8Array,
  decode: (d: JsonDecoder) => T,
  options?: JsonDecodeOptions,
): T {
  const d = new JsonDecoder(bytes, options);
  return d.decodeValue(decode);
}

// Slice backing capacity that JS arrays do not expose: when a slice
// shrinks, Go keeps the capacity elements and a later regrow merges
// into them (struct element fields survive). The hidden backing is
// the full element list at the largest length seen for that array
// object. Decoding an empty array or null discards capacity in Go
// (fresh empty / nil slice), so those paths do not record backing.
// A user-side slice()/spread copy is a new array with no recorded
// backing, matching a Go slice expression only in length.
const sliceBacking = new WeakMap<object, unknown[]>();
const bytesBacking = new WeakMap<Uint8Array, Uint8Array>();

// One reader frame on the explicit stack. The generator yields child
// frames and resumes with the child's value; current is the value to
// install into the target if decoding aborts while this frame is on
// the stack (Go's partial-mutation state).
interface Frame {
  gen: Generator<Frame, unknown, unknown>;
  placeholder: unknown;
  setter: ((value: unknown) => void) | null;
  current: unknown;
  // Struct frames carry error-context state, derived from the stack
  // on demand instead of push/pop bookkeeping.
  structName?: string;
  currentField?: string | null;
  // Struct/array frames always produce the existing object, so a
  // field callback that does not assign the placeholder is harmless.
  identityStable?: boolean;
}

function contractError(message: string): PortError {
  return new PortError(`json: decoder contract violation: ${message}`);
}

export class JsonDecoder {
  #bytes: Uint8Array;
  #pos = 0;
  #disallowUnknownFields: boolean;
  #allowTrailingData: boolean;
  #savedError: PortError | null = null;
  #finished = false;
  #registering = false;
  #pending: Frame | null = null;
  #failedPending: Frame | null = null;
  #driving = false;
  #stack: Frame[] = [];

  constructor(bytes: Uint8Array, options?: JsonDecodeOptions) {
    if (options?.allowTrailingData) {
      // Validate the first value with whole-input messages; the
      // trailing bytes are the caller's problem.
      scanJsonValue(bytes, 0, "trailing");
    } else {
      validateJson(bytes);
    }
    this.#bytes = bytes;
    this.#disallowUnknownFields = options?.disallowUnknownFields ?? false;
    this.#allowTrailingData = options?.allowTrailingData ?? false;
  }

  // Drives one top-level reader callback to completion and applies
  // finish() (trailing check + recorded error). jsonDecode and
  // JsonStreamDecoder are built on this; direct reader calls on the
  // decoder also drive themselves, so this is only needed for the
  // callback form.
  decodeValue<T>(decode: (d: JsonDecoder) => T): T {
    const invoked = this.#invoke(() => decode(this));
    let out: T;
    if (invoked.frame !== null) {
      if (invoked.result !== invoked.frame.placeholder) {
        throw contractError(
          "top-level callback must return the reader result directly",
        );
      }
      out = this.#drive(invoked.frame) as T;
    } else {
      out = invoked.result;
    }
    this.finish();
    return out;
  }

  // After the top-level value: trailing data is a syntax error
  // (unless allowTrailingData); then the first recorded decode
  // error (if any) is thrown. Direct JsonDecoder users must call
  // this; jsonDecode does it for them.
  finish(): void {
    if (this.#finished) return;
    this.#finished = true;
    if (!this.#allowTrailingData) {
      const pos = skipWs(this.#bytes, this.#pos);
      if (pos < this.#bytes.length) {
        throw invalidChar(this.#bytes, pos, "after top-level value");
      }
    }
    if (this.#savedError !== null) throw this.#savedError;
  }

  get disallowUnknownFields(): boolean {
    return this.#disallowUnknownFields;
  }

  setDisallowUnknownFields(value: boolean): void {
    this.#disallowUnknownFields = value;
  }

  // Byte offset of the next unconsumed token (whitespace skipped).
  get offset(): number {
    return skipWs(this.#bytes, this.#pos);
  }

  // Innermost enclosing struct name, "" outside any struct.
  get structName(): string {
    for (let i = this.#stack.length - 1; i >= 0; i--) {
      const name = this.#stack[i].structName;
      if (name !== undefined) return name;
    }
    return "";
  }

  // Dotted JSON field path from the outermost struct, "" at top
  // level. Slice/map steps add no segment, as Go.
  get fieldPath(): string {
    const parts: string[] = [];
    for (const frame of this.#stack) {
      if (frame.currentField) parts.push(frame.currentField);
    }
    return parts.join(".");
  }

  // The first recorded (non-aborting) decode error, if any.
  get savedError(): PortError | null {
    return this.#savedError;
  }

  // Records a non-aborting decode error (first one wins) and
  // continues, for generated/custom code that detects a Go-shaped
  // error outside the built-in readers.
  recordError(err: PortError): void {
    if (this.#savedError === null) this.#savedError = err;
  }

  recordTypeError(value: string, goType: string, offset?: number): void {
    this.recordError(
      new JsonUnmarshalTypeError(
        value,
        goType,
        this.structName,
        this.fieldPath,
        offset ?? this.offset,
      ),
    );
  }

  // Aborts decoding with err, superseding any recorded error, as a
  // custom UnmarshalJSON error does in Go.
  abort(err: PortError): never {
    throw err;
  }

  // Kind of the next value token, without consuming it. Generated
  // code may peek to choose a reader (e.g. a type switch on an
  // interface field); the chosen reader still consumes the token.
  peekKind(): JsonKind {
    this.#pos = skipWs(this.#bytes, this.#pos);
    const b = this.#bytes[this.#pos];
    if (b === 0x6e) return "null";
    if (b === 0x74 || b === 0x66) return "bool";
    if (b === 0x22) return "string";
    if (b === 0x5b) return "array";
    if (b === 0x7b) return "object";
    return "number";
  }

  // --- frame machine ---

  #register<T>(
    current: unknown,
    makeGen: (frame: Frame) => Generator<Frame, T, unknown>,
    identityStable = false,
  ): T {
    const placeholder = Object.freeze({});
    const frame: Frame = {
      gen: undefined as unknown as Generator<Frame, unknown, unknown>,
      placeholder,
      setter: null,
      current,
      identityStable,
    };
    frame.gen = makeGen(frame) as Generator<Frame, unknown, unknown>;
    if (this.#registering) {
      if (this.#pending !== null) {
        throw contractError(
          "callback called more than one reader for a single value",
        );
      }
      this.#pending = frame;
      return placeholder as T;
    }
    if (this.#driving) {
      throw contractError(
        "reader called outside a field/element/value callback during decode",
      );
    }
    return this.#drive(frame) as T;
  }

  // Invokes a generated callback in registration context: the one
  // reader it calls registers a child frame instead of consuming
  // input; a callback that calls no reader returns a plain value
  // (or consumed the value itself via skipValue).
  #invoke<T>(cb: () => T): { frame: Frame | null; result: T } {
    if (this.#registering) {
      throw contractError("nested reader callback registration");
    }
    this.#registering = true;
    this.#pending = null;
    try {
      const result = cb();
      return { frame: this.#pending, result };
    } catch (err) {
      // The callback may have installed the child's placeholder in
      // the target before failing; the struct frame uses this to
      // restore the child's current value instead of leaking it.
      this.#failedPending = this.#pending;
      throw err;
    } finally {
      this.#registering = false;
      this.#pending = null;
    }
  }

  #drive(root: Frame): unknown {
    this.#driving = true;
    const stack: Frame[] = [root];
    this.#stack = stack;
    let childResult: unknown;
    try {
      while (stack.length > 0) {
        const top = stack[stack.length - 1];
        const step = top.gen.next(childResult);
        childResult = undefined;
        if (step.done) {
          stack.pop();
          top.setter?.(step.value);
          childResult = step.value;
        } else {
          stack.push(step.value);
        }
      }
      return childResult;
    } catch (err) {
      // Abort: install each in-flight frame's current value,
      // innermost first, so the target holds Go's partial state
      // (allocated pointers, completed elements) instead of
      // placeholders. The abort error supersedes the recorded one.
      for (let i = stack.length - 1; i >= 0; i--) {
        try {
          stack[i].setter?.(stack[i].current);
        } catch {
          // A failing setter must not mask the abort error.
        }
      }
      throw err;
    } finally {
      this.#driving = false;
      this.#stack = [];
    }
  }

  // Finds where a field callback installed the placeholder and
  // returns the setter for the completed value.
  #fieldSetter<T extends object>(
    target: T,
    child: Frame,
    fieldName: string,
  ): ((value: unknown) => void) | null {
    for (const key of Object.getOwnPropertyNames(target)) {
      if ((target as Record<string, unknown>)[key] === child.placeholder) {
        return (value) => {
          (target as Record<string, unknown>)[key] = value;
        };
      }
    }
    if (child.identityStable) return null;
    throw contractError(
      `field callback for "${fieldName}" must assign the reader result ` +
        `to the field property (t.x = d.readX(t.x))`,
    );
  }

  // Consumes a scalar token (input already validated); returns its
  // raw text for numbers/literals.
  #consumeScalar(): string {
    const start = this.#pos;
    const kind = this.peekKind();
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

  // Skips one value of any shape, iteratively, without any checks
  // beyond the whole-input syntax validation already done. Used for
  // unknown fields and excess fixed-array elements, which Go skips
  // without type/unknown-field checks.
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
    const kind = this.peekKind();
    const start = this.#pos;
    if (kind === "object" || kind === "array") {
      this.skipValue();
      this.recordTypeError(kind, goType, start + 1);
    } else {
      this.#consumeScalar();
      this.recordTypeError(kind, goType, this.#pos);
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

  #readObjectKey(): string {
    this.#pos = skipWs(this.#bytes, this.#pos);
    const key = this.#readStringToken();
    this.#pos = skipWs(this.#bytes, this.#pos);
    this.#pos++; // :
    return key;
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
    return this.#register(existing, (frame) =>
      this.#structGen(frame, existing, structName, goType, fields), true);
  }

  *#structGen<T extends object>(
    frame: Frame,
    existing: T,
    structName: string,
    goType: string,
    fields: readonly JsonField<T>[],
  ): Generator<Frame, T, unknown> {
    frame.currentField = null;
    const kind = this.peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      return existing;
    }
    if (kind !== "object") return this.#mismatch(existing, goType);
    // Only an entered object contributes to the error context: a
    // mismatch on the struct value itself names the enclosing
    // struct, as Go.
    frame.structName = structName;
    this.#pos++; // {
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
          this.recordError(
            new PortError(`json: unknown field ${quote(key)}`),
          );
        }
        this.skipValue();
      } else {
        frame.currentField = field.name;
        let invoked: { frame: Frame | null; result: void };
        try {
          invoked = this.#invoke(() => field.decode(this, existing));
          if (invoked.frame !== null) {
            invoked.frame.setter = this.#fieldSetter(
              existing,
              invoked.frame,
              field.name,
            );
          }
        } catch (err) {
          const orphan = this.#failedPending;
          this.#failedPending = null;
          if (orphan !== null) {
            for (const key of Object.getOwnPropertyNames(existing)) {
              if ((existing as Record<string, unknown>)[key] ===
                orphan.placeholder) {
                (existing as Record<string, unknown>)[key] = orphan.current;
              }
            }
          }
          throw err;
        }
        if (invoked.frame !== null) {
          yield invoked.frame;
        }
        frame.currentField = null;
      }
      this.#pos = skipWs(this.#bytes, this.#pos);
      if (this.#bytes[this.#pos] === 0x2c) {
        this.#pos++;
        continue;
      }
      this.#pos++; // }
      return existing;
    }
  }

  readString(existing: string, goType = "string"): string {
    return this.#register(existing, () => this.#stringGen(existing, goType));
  }

  *#stringGen(
    existing: string,
    goType: string,
  ): Generator<Frame, string, unknown> {
    const kind = this.peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      return existing;
    }
    if (kind !== "string") return this.#mismatch(existing, goType);
    return this.#readStringToken();
  }

  readBool(existing: boolean, goType = "bool"): boolean {
    return this.#register(existing, () => this.#boolGen(existing, goType));
  }

  *#boolGen(
    existing: boolean,
    goType: string,
  ): Generator<Frame, boolean, unknown> {
    const kind = this.peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      return existing;
    }
    if (kind !== "bool") return this.#mismatch(existing, goType);
    return this.#consumeScalar() === "true";
  }

  // Integer conversion from the raw token: integer form only
  // (1.0/1e2 are type errors), range-checked by bitSize via BigInt.
  #intFromToken(
    existing: bigint,
    goType: string,
    bitSize: number,
    signed: boolean,
  ): bigint {
    const kind = this.peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      return existing;
    }
    if (kind !== "number") return this.#mismatch(existing, goType);
    const raw = this.#consumeScalar();
    const value = parseJsonIntToken(raw, bitSize, signed);
    if (value === null) {
      this.recordTypeError(`number ${raw}`, goType, this.#pos);
      return existing;
    }
    return value;
  }

  readInt(existing: number, goType: string, bitSize: number): number {
    assertNumberBitSize("readInt", bitSize);
    return this.#register(existing, () =>
      this.#intGen(existing, goType, bitSize, true));
  }

  readUint(existing: number, goType: string, bitSize: number): number {
    assertNumberBitSize("readUint", bitSize);
    return this.#register(existing, () =>
      this.#intGen(existing, goType, bitSize, false));
  }

  *#intGen(
    existing: number,
    goType: string,
    bitSize: number,
    signed: boolean,
  ): Generator<Frame, number, unknown> {
    return Number(
      this.#intFromToken(BigInt(existing), goType, bitSize, signed),
    );
  }

  readInt64(existing: bigint, goType = "int64"): bigint {
    return this.#register(existing, () =>
      this.#int64Gen(existing, goType, true));
  }

  readUint64(existing: bigint, goType = "uint64"): bigint {
    return this.#register(existing, () =>
      this.#int64Gen(existing, goType, false));
  }

  *#int64Gen(
    existing: bigint,
    goType: string,
    signed: boolean,
  ): Generator<Frame, bigint, unknown> {
    return this.#intFromToken(existing, goType, 64, signed);
  }

  readFloat(existing: number, goType: string, bitSize: 32 | 64): number {
    assertFloatBitSize(bitSize);
    return this.#register(existing, () =>
      this.#floatGen(existing, goType, bitSize));
  }

  *#floatGen(
    existing: number,
    goType: string,
    bitSize: 32 | 64,
  ): Generator<Frame, number, unknown> {
    const kind = this.peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      return existing;
    }
    if (kind !== "number") return this.#mismatch(existing, goType);
    const raw = this.#consumeScalar();
    let value = Number(raw);
    if (bitSize === 32) value = Math.fround(value);
    if (!Number.isFinite(value)) {
      this.recordTypeError(`number ${raw}`, goType, this.#pos);
      return existing;
    }
    return value;
  }

  // []byte (and named byte-slice types): base64 standard encoding
  // with padding from a string, or the array-of-uint8 form Go also
  // accepts ([104,105]), which decodes exactly like []uint8
  // including backing reuse and per-element type errors. "" and []
  // are empty non-nil (capacity discarded), null is nil. Invalid
  // base64 records a Base64CorruptInputError and keeps the existing
  // value; decoding continues.
  readBytes(
    existing: Uint8Array | null,
    goType = "[]uint8",
    elemGoType = "uint8",
  ): Uint8Array | null {
    return this.#register(existing, (frame) =>
      this.#bytesGen(frame, existing, goType, elemGoType));
  }

  *#bytesGen(
    frame: Frame,
    existing: Uint8Array | null,
    goType: string,
    elemGoType: string,
  ): Generator<Frame, Uint8Array | null, unknown> {
    const kind = this.peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      return null;
    }
    if (kind === "string") {
      const text = this.#readStringToken();
      try {
        const decoded = decodeBase64Std(text);
        bytesBacking.set(decoded, decoded);
        return decoded;
      } catch (err) {
        this.recordError(
          err instanceof PortError ? err : new PortError(String(err)),
        );
        return existing;
      }
    }
    if (kind !== "array") return this.#mismatch(existing, goType);
    this.#pos++; // [
    this.#pos = skipWs(this.#bytes, this.#pos);
    if (this.#bytes[this.#pos] === 0x5d) {
      this.#pos++;
      return new Uint8Array(0);
    }
    const backing = existing === null
      ? new Uint8Array(0)
      : (bytesBacking.get(existing) ?? existing.slice());
    // Growable full-capacity buffer; the result is a view of the
    // first count bytes and the buffer stays as hidden backing.
    let full = backing.slice();
    let count = 0;
    frame.current = full.subarray(0, 0);
    for (;;) {
      if (count >= full.length) {
        const grown = new Uint8Array(Math.max(count + 1, full.length * 2));
        grown.set(full);
        full = grown;
      }
      const current = count < backing.length ? backing[count] : 0;
      full[count] = Number(
        this.#intFromToken(BigInt(current), elemGoType, 8, false),
      );
      count++;
      frame.current = full.subarray(0, count);
      this.#pos = skipWs(this.#bytes, this.#pos);
      if (this.#bytes[this.#pos] === 0x2c) {
        this.#pos++;
        continue;
      }
      this.#pos++; // ]
      break;
    }
    const out = full.subarray(0, count);
    bytesBacking.set(out, full);
    return out;
  }

  // json.RawMessage: the exact bytes of the value token (internal
  // whitespace preserved), copied. Null yields the bytes "null",
  // as Go calls RawMessage's UnmarshalJSON with null.
  readRaw(existing: Uint8Array | null): Uint8Array {
    return this.#register(existing, () => this.#rawGen());
  }

  *#rawGen(): Generator<Frame, Uint8Array, unknown> {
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
    return this.#register(existing, () => this.#anyGen(existing));
  }

  *#anyGen(existing: unknown): Generator<Frame, unknown, unknown> {
    type AnyFrame =
      | { kind: "array"; out: unknown[] }
      | { kind: "object"; out: Record<string, unknown>; key: string };
    const stack: AnyFrame[] = [];
    let value: unknown;
    for (;;) {
      const kind = this.peekKind();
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
          this.recordTypeError(`number ${raw}`, "float64", this.#pos + 1);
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

  // Pointer target: null clears; otherwise the existing pointee is
  // reused (struct merge) or zero() allocated first, so a type
  // error or abort inside still leaves a non-nil pointer, as Go.
  readPointer<T>(
    existing: T | null,
    zero: () => T,
    decode: (d: JsonDecoder, current: T) => T,
  ): T | null {
    return this.#register(existing, (frame) =>
      this.#pointerGen(frame, existing, zero, decode));
  }

  *#pointerGen<T>(
    frame: Frame,
    existing: T | null,
    zero: () => T,
    decode: (d: JsonDecoder, current: T) => T,
  ): Generator<Frame, T | null, unknown> {
    if (this.peekKind() === "null") {
      this.#consumeScalar();
      frame.current = null;
      return null;
    }
    const current = existing ?? zero();
    frame.current = current;
    const invoked = this.#invoke(() => decode(this, current));
    if (invoked.frame !== null) {
      if (invoked.result !== invoked.frame.placeholder) {
        throw contractError(
          "pointer decode callback must return the reader result directly",
        );
      }
      invoked.frame.setter = (value) => {
        frame.current = value;
      };
      yield invoked.frame;
      return frame.current as T;
    }
    return invoked.result;
  }

  // Slice target: null is nil, [] is a fresh empty non-nil slice
  // with capacity discarded (as Go). A non-nil existing array is
  // mutated and returned as the same object (backing reuse):
  // element i decodes into the backing element i when present -
  // including capacity elements past the current length after an
  // earlier shrink - zero() beyond the backing; the length resets
  // to the new element count.
  readSlice<T>(
    existing: T[] | null,
    goType: string,
    zero: () => T,
    decodeElem: (d: JsonDecoder, current: T, index: number) => T,
  ): T[] | null {
    return this.#register(existing, (frame) =>
      this.#sliceGen(frame, existing, goType, zero, decodeElem));
  }

  *#sliceGen<T>(
    frame: Frame,
    existing: T[] | null,
    goType: string,
    zero: () => T,
    decodeElem: (d: JsonDecoder, current: T, index: number) => T,
  ): Generator<Frame, T[] | null, unknown> {
    const kind = this.peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      frame.current = null;
      return null;
    }
    if (kind !== "array") return this.#mismatch(existing, goType);
    this.#pos++; // [
    this.#pos = skipWs(this.#bytes, this.#pos);
    if (this.#bytes[this.#pos] === 0x5d) {
      this.#pos++;
      const empty: T[] = [];
      frame.current = empty;
      return empty;
    }
    const out: T[] = existing ?? [];
    const backing = captureBacking(existing);
    out.length = 0;
    frame.current = out;
    let index = 0;
    for (;;) {
      const current = index < backing.length ? backing[index] : zero();
      out.push(current);
      const invoked = this.#invoke(() => decodeElem(this, current, index));
      if (invoked.frame !== null) {
        if (invoked.result !== invoked.frame.placeholder) {
          throw contractError(
            "slice element callback must return the reader result directly",
          );
        }
        const slot = index;
        out[slot] = invoked.frame.placeholder as T;
        invoked.frame.setter = (value) => {
          out[slot] = value as T;
        };
        yield invoked.frame;
      } else {
        out[index] = invoked.result;
      }
      index++;
      this.#pos = skipWs(this.#bytes, this.#pos);
      if (this.#bytes[this.#pos] === 0x2c) {
        this.#pos++;
        continue;
      }
      this.#pos++; // ]
      break;
    }
    const newBacking = backing.slice();
    for (let i = 0; i < out.length; i++) newBacking[i] = out[i];
    sliceBacking.set(out, newBacking);
    return out;
  }

  // Fixed array [N]T target: null is a no-op (arrays are values in
  // Go), elements within N decode into the existing elements
  // (struct elements merge), the tail past the JSON length is
  // zeroed, and excess JSON elements are skipped with no type or
  // unknown-field checks, as Go. The existing array object is
  // mutated and returned; its length is forced to N.
  readArray<T>(
    existing: T[],
    length: number,
    goType: string,
    zero: () => T,
    decodeElem: (d: JsonDecoder, current: T, index: number) => T,
  ): T[] {
    if (!Number.isInteger(length) || length < 0) {
      throw contractError(`readArray length ${length} is not a valid [N]T size`);
    }
    return this.#register(existing, (frame) =>
      this.#arrayGen(frame, existing, length, goType, zero, decodeElem), true);
  }

  *#arrayGen<T>(
    frame: Frame,
    existing: T[],
    length: number,
    goType: string,
    zero: () => T,
    decodeElem: (d: JsonDecoder, current: T, index: number) => T,
  ): Generator<Frame, T[], unknown> {
    const kind = this.peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      return existing;
    }
    if (kind !== "array") return this.#mismatch(existing, goType);
    this.#pos++; // [
    // Normalize to [N]T shape before decoding so element slots and
    // the zeroed tail are well-defined even if the caller handed a
    // shorter array.
    const oldLength = existing.length;
    existing.length = length;
    for (let i = oldLength; i < length; i++) existing[i] = zero();
    frame.current = existing;
    this.#pos = skipWs(this.#bytes, this.#pos);
    let index = 0;
    if (this.#bytes[this.#pos] !== 0x5d) {
      for (;;) {
        if (index < length) {
          const current = existing[index];
          const invoked = this.#invoke(() =>
            decodeElem(this, current, index));
          if (invoked.frame !== null) {
            if (invoked.result !== invoked.frame.placeholder) {
              throw contractError(
                "array element callback must return the reader result directly",
              );
            }
            const slot = index;
            existing[slot] = invoked.frame.placeholder as T;
            invoked.frame.setter = (value) => {
              existing[slot] = value as T;
            };
            yield invoked.frame;
          } else {
            existing[index] = invoked.result;
          }
        } else {
          this.skipValue();
        }
        index++;
        this.#pos = skipWs(this.#bytes, this.#pos);
        if (this.#bytes[this.#pos] === 0x2c) {
          this.#pos++;
          continue;
        }
        break;
      }
    }
    this.#pos++; // ]
    for (let i = Math.min(index, length); i < length; i++) {
      existing[i] = zero();
    }
    return existing;
  }

  // Map target: null is nil, {} is empty non-nil (existing entries
  // survive {}). An existing map is mutated and returned
  // (unmentioned entries survive, duplicate map-valued keys merge
  // entries), but each value decodes into a FRESH zero(): Go map
  // values are not addressable, so a repeated key replaces the
  // entry wholesale instead of merging into it.
  readMap<V>(
    existing: Map<string, V> | null,
    goType: string,
    zero: () => V,
    decodeValue: (d: JsonDecoder, current: V, key: string) => V,
  ): Map<string, V> | null {
    return this.#register(existing, (frame) =>
      this.#mapGen(frame, existing, goType, zero, decodeValue, (key) => key));
  }

  // Map with narrow integer keys (int8..int32, uint8..uint32, byte,
  // rune): JSON object keys are strings Go parses as the key type;
  // signed keys accept a leading '+', unsigned reject both signs. A
  // parse failure records a type error (value "number <key>",
  // goType = key type, offset just past the key's opening quote)
  // and skips the entry.
  readIntKeyMap<V>(
    existing: Map<number, V> | null,
    goType: string,
    keyGoType: string,
    keyBitSize: number,
    signed: boolean,
    zero: () => V,
    decodeValue: (d: JsonDecoder, current: V, key: number) => V,
  ): Map<number, V> | null {
    assertNumberBitSize("readIntKeyMap", keyBitSize);
    return this.#register(existing, (frame) =>
      this.#mapGen(frame, existing, goType, zero, decodeValue, (key, off) => {
        const value = parseMapIntKey(key, keyBitSize, signed);
        if (value === null) {
          this.recordTypeError(`number ${key}`, keyGoType, off);
          return undefined;
        }
        return Number(value);
      }));
  }

  // Map with 64-bit integer keys (int, uint, int64, uint64): keys
  // are bigint so the full range survives. Same parse/error rules
  // as readIntKeyMap.
  readBigIntKeyMap<V>(
    existing: Map<bigint, V> | null,
    goType: string,
    keyGoType: string,
    signed: boolean,
    zero: () => V,
    decodeValue: (d: JsonDecoder, current: V, key: bigint) => V,
  ): Map<bigint, V> | null {
    return this.#register(existing, (frame) =>
      this.#mapGen(frame, existing, goType, zero, decodeValue, (key, off) => {
        const value = parseMapIntKey(key, 64, signed);
        if (value === null) {
          this.recordTypeError(`number ${key}`, keyGoType, off);
          return undefined;
        }
        return value;
      }));
  }

  *#mapGen<K, V>(
    frame: Frame,
    existing: Map<K, V> | null,
    goType: string,
    zero: () => V,
    decodeValue: (d: JsonDecoder, current: V, key: K) => V,
    parseKey: (key: string, keyEndOffset: number) => K | undefined,
  ): Generator<Frame, Map<K, V> | null, unknown> {
    const kind = this.peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      frame.current = null;
      return null;
    }
    if (kind !== "object") return this.#mismatch(existing, goType);
    this.#pos++; // {
    const out: Map<K, V> = existing ?? new Map<K, V>();
    frame.current = out;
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
        const invoked = this.#invoke(() => decodeValue(this, zero(), key));
        if (invoked.frame !== null) {
          if (invoked.result !== invoked.frame.placeholder) {
            throw contractError(
              "map value callback must return the reader result directly",
            );
          }
          invoked.frame.setter = (value) => {
            out.set(key, value as V);
          };
          yield invoked.frame;
        } else {
          out.set(key, invoked.result);
        }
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

  // time.Time target (bigint nanoseconds since the epoch, gostd
  // time.ts): null is a no-op (time.Time.UnmarshalJSON accepts
  // null), a non-string token aborts with Go's message, and a parse
  // failure aborts and supersedes any recorded error, as an
  // UnmarshalJSON error does. Pointer-to-time is readPointer around
  // this, so null clears without reaching here.
  readTime(existing: bigint): bigint {
    return this.#register(existing, () => this.#timeGen(existing));
  }

  *#timeGen(existing: bigint): Generator<Frame, bigint, unknown> {
    const kind = this.peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      return existing;
    }
    if (kind !== "string") {
      this.skipValue();
      throw new PortError(
        "Time.UnmarshalJSON: input is not a JSON string",
      );
    }
    const text = this.#readStringToken();
    try {
      return parseRFC3339Nano(text);
    } catch {
      throw new PortError(goTimeParseErrorMessage(text));
    }
  }

  // Custom UnmarshalJSON target: the hook receives the existing
  // value, a copy of the exact raw token bytes (null included -
  // Go calls the hook with "null" for a non-pointer target), and
  // the hook context; it returns the value to install (the mutated
  // existing or a replacement). A hook error aborts decoding and
  // supersedes any recorded error; a JsonUnmarshalTypeError with
  // empty struct/field gets the enclosing context filled in, as
  // Go's addErrorContext does (offset is left as the hook set it).
  // Pointer-to-custom is readPointer around this, so null clears
  // without invoking the hook and allocation precedes the call.
  readCustom<T>(
    existing: T,
    goType: string,
    unmarshal: JsonUnmarshalHook<T>,
  ): T {
    return this.#register(existing, (frame) =>
      this.#customGen(frame, existing, goType, unmarshal));
  }

  *#customGen<T>(
    frame: Frame,
    existing: T,
    goType: string,
    unmarshal: JsonUnmarshalHook<T>,
  ): Generator<Frame, T, unknown> {
    this.#pos = skipWs(this.#bytes, this.#pos);
    const start = this.#pos;
    const kind = this.peekKind();
    this.skipValue();
    const raw = this.#bytes.slice(start, this.#pos);
    const ctx: JsonHookContext = {
      offset: start,
      kind,
      goType,
      structName: this.structName,
      fieldPath: this.fieldPath,
    };
    frame.current = existing;
    try {
      return unmarshal(existing, raw, ctx);
    } catch (err) {
      if (
        err instanceof JsonUnmarshalTypeError &&
        err.structName === "" &&
        err.field === ""
      ) {
        throw new JsonUnmarshalTypeError(
          err.value,
          err.goType,
          ctx.structName,
          ctx.fieldPath,
          err.offset,
        );
      }
      throw err;
    }
  }

  // Kinds Go cannot unmarshal into (chan, func, complex, non-empty
  // interface, unsupported map key types, ...): null is a no-op,
  // any other value records a type error naming the kind and
  // decoding continues, exactly as Go's literalStore default case.
  readUnsupported<T>(existing: T, goType: string): T {
    return this.#register(existing, () =>
      this.#unsupportedGen(existing, goType));
  }

  *#unsupportedGen<T>(
    existing: T,
    goType: string,
  ): Generator<Frame, T, unknown> {
    if (this.peekKind() === "null") {
      this.#consumeScalar();
      return existing;
    }
    return this.#mismatch(existing, goType);
  }

  // ,string tag readers. The JSON value must be a string whose
  // content is the literal. JSON null and the content "null" are
  // no-ops on the non-pointer readers (the pointer readers clear).
  // An unquoted value records Go's invalid-use error (first-error
  // rules, decoding continues, no allocation for pointers).
  // Content that is a number/string literal of the wrong kind or
  // out of range records a type error and continues. Any other
  // content aborts decoding with the invalid-use error,
  // superseding any recorded error, as Go's literalStore does.
  #quotedContent<T>(
    existing: T,
    unquotedGoType: string,
  ): { content: string; endOffset: number } | { done: T } {
    const kind = this.peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      return { done: existing };
    }
    if (kind !== "string") {
      this.skipValue();
      this.recordError(
        new PortError(
          `json: invalid use of ,string struct tag, trying to unmarshal unquoted value into ${unquotedGoType}`,
        ),
      );
      return { done: existing };
    }
    const content = this.#readStringToken();
    return { content, endOffset: this.#pos };
  }

  #quotedInvalidUse(goType: string, content: string): never {
    throw new PortError(
      `json: invalid use of ,string struct tag, trying to unmarshal ${quote(content)} into ${goType}`,
    );
  }

  // If content is exactly a JSON string literal, returns its
  // decoded value; otherwise undefined.
  #quotedStringLiteral(content: string): string | undefined {
    const bytes = new TextEncoder().encode(content);
    if (bytes[0] !== 0x22) return undefined;
    try {
      if (scanString(bytes, 0) !== bytes.length) return undefined;
    } catch {
      return undefined;
    }
    return new JsonDecoder(bytes).readString("");
  }

  #convertQuotedInt(
    existing: bigint,
    goType: string,
    bitSize: number,
    signed: boolean,
    content: string,
    endOffset: number,
  ): bigint {
    const first = content[0];
    if (first !== undefined && ((first >= "0" && first <= "9") || first === "-")) {
      // Go parses with ParseInt/ParseUint base 10: a leading '+'
      // never reaches here (invalid use), unsigned rejects '-'.
      const pattern = signed ? /^-?\d+$/ : /^\d+$/;
      const value = pattern.test(content)
        ? parseJsonIntToken(content, bitSize, signed)
        : null;
      if (value === null) {
        this.recordTypeError(`number ${content}`, goType, endOffset);
        return existing;
      }
      return value;
    }
    if (this.#quotedStringLiteral(content) !== undefined) {
      this.recordTypeError("string", goType, endOffset);
      return existing;
    }
    return this.#quotedInvalidUse(goType, content);
  }

  #convertQuotedFloat(
    existing: number,
    goType: string,
    bitSize: 32 | 64,
    content: string,
    endOffset: number,
  ): number {
    const first = content[0];
    if (first !== undefined && ((first >= "0" && first <= "9") || first === "-")) {
      // Go parses with strconv.ParseFloat: hex floats, literal
      // underscores, and -inf/-Infinity are accepted; overflow is
      // a type error, underflow to zero/denormal is not.
      const value = parseGoFloat(content, bitSize);
      if (value === null) {
        this.recordTypeError(`number ${content}`, goType, endOffset);
        return existing;
      }
      return value;
    }
    if (this.#quotedStringLiteral(content) !== undefined) {
      this.recordTypeError("string", goType, endOffset);
      return existing;
    }
    return this.#quotedInvalidUse(goType, content);
  }

  #convertQuotedBool(
    existing: boolean,
    goType: string,
    content: string,
    endOffset: number,
  ): boolean {
    if (content === "true") return true;
    if (content === "false") return false;
    if (this.#quotedStringLiteral(content) !== undefined) {
      this.recordTypeError("string", goType, endOffset);
      return existing;
    }
    return this.#quotedInvalidUse(goType, content);
  }

  #convertQuotedString(
    existing: string,
    goType: string,
    content: string,
  ): string {
    const decoded = this.#quotedStringLiteral(content);
    if (decoded === undefined) {
      return this.#quotedInvalidUse(goType, content);
    }
    return decoded;
  }

  readQuotedInt(existing: number, goType: string, bitSize: number): number {
    assertNumberBitSize("readQuotedInt", bitSize);
    return this.#register(existing, () =>
      this.#quotedGen(existing, goType, (content, endOffset) =>
        Number(this.#convertQuotedInt(
          BigInt(existing), goType, bitSize, true, content, endOffset))));
  }

  readQuotedUint(existing: number, goType: string, bitSize: number): number {
    assertNumberBitSize("readQuotedUint", bitSize);
    return this.#register(existing, () =>
      this.#quotedGen(existing, goType, (content, endOffset) =>
        Number(this.#convertQuotedInt(
          BigInt(existing), goType, bitSize, false, content, endOffset))));
  }

  readQuotedInt64(existing: bigint, goType = "int64"): bigint {
    return this.#register(existing, () =>
      this.#quotedGen(existing, goType, (content, endOffset) =>
        this.#convertQuotedInt(existing, goType, 64, true, content, endOffset)));
  }

  readQuotedUint64(existing: bigint, goType = "uint64"): bigint {
    return this.#register(existing, () =>
      this.#quotedGen(existing, goType, (content, endOffset) =>
        this.#convertQuotedInt(existing, goType, 64, false, content, endOffset)));
  }

  readQuotedFloat(
    existing: number,
    goType: string,
    bitSize: 32 | 64,
  ): number {
    assertFloatBitSize(bitSize);
    return this.#register(existing, () =>
      this.#quotedGen(existing, goType, (content, endOffset) =>
        this.#convertQuotedFloat(existing, goType, bitSize, content, endOffset)));
  }

  readQuotedBool(existing: boolean, goType = "bool"): boolean {
    return this.#register(existing, () =>
      this.#quotedGen(existing, goType, (content, endOffset) =>
        this.#convertQuotedBool(existing, goType, content, endOffset)));
  }

  readQuotedString(existing: string, goType = "string"): string {
    return this.#register(existing, () =>
      this.#quotedGen(existing, goType, (content) =>
        this.#convertQuotedString(existing, goType, content)));
  }

  *#quotedGen<T>(
    existing: T,
    goType: string,
    convert: (content: string, endOffset: number) => T,
  ): Generator<Frame, T, unknown> {
    const got = this.#quotedContent(existing, goType);
    if ("done" in got) return got.done;
    if (got.content === "null") return existing;
    return convert(got.content, got.endOffset);
  }

  // ,string on *scalar: JSON null and the content "null" clear the
  // pointer. An unquoted value records the invalid-use error
  // against the pointer type and does not allocate. A string token
  // allocates (or reuses) the pointee before its content is
  // judged, so a content type error or invalid-use abort still
  // leaves a non-nil pointer, and content errors name the pointee
  // type, as Go.
  readQuotedPointerInt(
    existing: number | null,
    goType: string,
    bitSize: number,
    pointerGoType = `*${goType}`,
  ): number | null {
    assertNumberBitSize("readQuotedPointerInt", bitSize);
    return this.#register(existing, (frame) =>
      this.#quotedPointerGen(frame, existing, goType, pointerGoType, 0,
        (current, content, endOffset) =>
          Number(this.#convertQuotedInt(
            BigInt(current), goType, bitSize, true, content, endOffset))));
  }

  readQuotedPointerUint(
    existing: number | null,
    goType: string,
    bitSize: number,
    pointerGoType = `*${goType}`,
  ): number | null {
    assertNumberBitSize("readQuotedPointerUint", bitSize);
    return this.#register(existing, (frame) =>
      this.#quotedPointerGen(frame, existing, goType, pointerGoType, 0,
        (current, content, endOffset) =>
          Number(this.#convertQuotedInt(
            BigInt(current), goType, bitSize, false, content, endOffset))));
  }

  readQuotedPointerInt64(
    existing: bigint | null,
    goType = "int64",
    pointerGoType = `*${goType}`,
  ): bigint | null {
    return this.#register(existing, (frame) =>
      this.#quotedPointerGen(frame, existing, goType, pointerGoType, 0n,
        (current, content, endOffset) =>
          this.#convertQuotedInt(current, goType, 64, true, content, endOffset)));
  }

  readQuotedPointerUint64(
    existing: bigint | null,
    goType = "uint64",
    pointerGoType = `*${goType}`,
  ): bigint | null {
    return this.#register(existing, (frame) =>
      this.#quotedPointerGen(frame, existing, goType, pointerGoType, 0n,
        (current, content, endOffset) =>
          this.#convertQuotedInt(current, goType, 64, false, content, endOffset)));
  }

  readQuotedPointerFloat(
    existing: number | null,
    goType: string,
    bitSize: 32 | 64,
    pointerGoType = `*${goType}`,
  ): number | null {
    assertFloatBitSize(bitSize);
    return this.#register(existing, (frame) =>
      this.#quotedPointerGen(frame, existing, goType, pointerGoType, 0,
        (current, content, endOffset) =>
          this.#convertQuotedFloat(current, goType, bitSize, content, endOffset)));
  }

  readQuotedPointerBool(
    existing: boolean | null,
    goType = "bool",
    pointerGoType = `*${goType}`,
  ): boolean | null {
    return this.#register(existing, (frame) =>
      this.#quotedPointerGen(frame, existing, goType, pointerGoType, false,
        (current, content, endOffset) =>
          this.#convertQuotedBool(current, goType, content, endOffset)));
  }

  readQuotedPointerString(
    existing: string | null,
    goType = "string",
    pointerGoType = `*${goType}`,
  ): string | null {
    return this.#register(existing, (frame) =>
      this.#quotedPointerGen(frame, existing, goType, pointerGoType, "",
        (current, content) =>
          this.#convertQuotedString(current, goType, content)));
  }

  *#quotedPointerGen<T>(
    frame: Frame,
    existing: T | null,
    goType: string,
    pointerGoType: string,
    zero: T,
    convert: (current: T, content: string, endOffset: number) => T,
  ): Generator<Frame, T | null, unknown> {
    const kind = this.peekKind();
    if (kind === "null") {
      this.#consumeScalar();
      frame.current = null;
      return null;
    }
    if (kind !== "string") {
      this.skipValue();
      this.recordError(
        new PortError(
          `json: invalid use of ,string struct tag, trying to unmarshal unquoted value into ${pointerGoType}`,
        ),
      );
      return existing;
    }
    const content = this.#readStringToken();
    const endOffset = this.#pos;
    if (content === "null") {
      frame.current = null;
      return null;
    }
    const current = existing ?? zero;
    frame.current = current;
    const value = convert(current, content, endOffset);
    frame.current = value;
    return value;
  }
}

// --- shared conversion helpers ---

function assertNumberBitSize(reader: string, bitSize: number): void {
  if (bitSize !== 8 && bitSize !== 16 && bitSize !== 32) {
    throw contractError(
      `${reader} bitSize ${bitSize} is not a number-backed integer size ` +
        `(8/16/32); 64-bit Go int/uint/int64/uint64 are bigint and use ` +
        `the readInt64/readUint64/readBigIntKeyMap readers`,
    );
  }
}

function assertFloatBitSize(bitSize: number): void {
  if (bitSize !== 32 && bitSize !== 64) {
    throw contractError(`float bitSize ${bitSize} is not 32 or 64`);
  }
}

// Integer token/key value in range, or null. The caller has already
// established the digit shape it wants to accept.
function intInRange(
  value: bigint,
  bitSize: number,
  signed: boolean,
): bigint | null {
  const bits = BigInt(bitSize);
  const min = signed ? -(2n ** (bits - 1n)) : 0n;
  const max = signed ? 2n ** (bits - 1n) - 1n : 2n ** bits - 1n;
  return value < min || value > max ? null : value;
}

// JSON number token into an integer: integer form only, unsigned
// rejects any '-' (including -0), as Go.
function parseJsonIntToken(
  raw: string,
  bitSize: number,
  signed: boolean,
): bigint | null {
  if (!/^-?\d+$/.test(raw)) return null;
  if (!signed && raw.startsWith("-")) return null;
  return intInRange(BigInt(raw), bitSize, signed);
}

// Map integer key: signed accepts a leading '+', unsigned rejects
// both signs (Go parses keys with ParseInt/ParseUint base 10, and
// ParseUint rejects '+').
function parseMapIntKey(
  key: string,
  bitSize: number,
  signed: boolean,
): bigint | null {
  const pattern = signed ? /^[+-]?\d+$/ : /^\d+$/;
  if (!pattern.test(key)) return null;
  return intInRange(BigInt(key), bitSize, signed);
}

// Backing elements for a slice decode: current elements, extended
// with recorded capacity elements past the current length.
function captureBacking<T>(existing: T[] | null): T[] {
  if (existing === null) return [];
  const backing = existing.slice() as unknown[];
  const stored = sliceBacking.get(existing);
  if (stored !== undefined && stored.length > backing.length) {
    for (let i = backing.length; i < stored.length; i++) {
      backing.push(stored[i]);
    }
  }
  return backing as T[];
}

// strconv.ParseFloat grammar as encoding/json's ,string path uses
// it: decimal and hex floats, literal underscores between digits
// (and after the 0x prefix), inf/infinity words. Returns null on
// syntax error or overflow; underflow to zero/denormal succeeds.
// The caller gates on the first character, so a leading '+' or
// "inf" never reaches here from ,string content.
function parseGoFloat(content: string, bitSize: 32 | 64): number | null {
  let s = content;
  let sign = 1;
  if (s.startsWith("-")) {
    sign = -1;
    s = s.slice(1);
  } else if (s.startsWith("+")) {
    s = s.slice(1);
  }
  const lower = s.toLowerCase();
  if (lower === "inf" || lower === "infinity") return sign * Infinity;
  if (/^0[xX]/.test(s)) return parseGoHexFloat(s.slice(2), sign, bitSize);
  const digits = String.raw`\d(?:_?\d)*`;
  const decimal = new RegExp(
    `^(?:${digits}(?:\\.(?:${digits})?)?|\\.${digits})` +
      `(?:[eE][+-]?${digits})?$`,
  );
  if (!decimal.test(s)) return null;
  const value = Number((sign < 0 ? "-" : "") + s.replaceAll("_", ""));
  if (!Number.isFinite(value)) return null; // overflow
  if (bitSize === 32) {
    const rounded = Math.fround(value);
    return Number.isFinite(rounded) ? rounded : null;
  }
  return value;
}

function parseGoHexFloat(
  s: string,
  sign: number,
  bitSize: 32 | 64,
): number | null {
  const pIndex = s.search(/[pP]/);
  if (pIndex < 0) return null; // hex float requires a p exponent
  const mantissa = s.slice(0, pIndex);
  const exponentText = s.slice(pIndex + 1);
  if (!/^[+-]?\d(?:_?\d)*$/.test(exponentText)) return null;
  const dotIndex = mantissa.indexOf(".");
  const intPart = dotIndex < 0 ? mantissa : mantissa.slice(0, dotIndex);
  const fracPart = dotIndex < 0 ? "" : mantissa.slice(dotIndex + 1);
  const hexDigits = /^[0-9a-fA-F](?:_?[0-9a-fA-F])*$/;
  // One underscore may follow the 0x prefix; none may touch the dot.
  const intOk = intPart === "" ||
    hexDigits.test(intPart.replace(/^_/, ""));
  const fracOk = fracPart === "" || hexDigits.test(fracPart);
  if (!intOk || !fracOk) return null;
  const intDigits = intPart.replaceAll("_", "");
  const fracDigits = fracPart.replaceAll("_", "");
  if (intDigits === "" && fracDigits === "") return null;
  const mantissaValue = BigInt("0x" + intDigits + fracDigits);
  if (mantissaValue === 0n) return sign * 0;
  const exponent = BigInt(exponentText.replaceAll("_", "")) -
    BigInt(4 * fracDigits.length);
  const bitLength = mantissaValue.toString(2).length;
  const msbExponent = exponent + BigInt(bitLength - 1);
  const maxExponent = bitSize === 32 ? 127n : 1023n;
  if (msbExponent > maxExponent + 1n) return null; // overflow
  if (msbExponent < -1200n) return sign * 0; // underflow
  const value = bigintPow2ToFloat(
    mantissaValue,
    Number(exponent),
    bitSize === 32 ? 24 : 53,
  );
  return value === null ? null : sign * value;
}

// Correctly rounded (nearest, ties to even) m * 2^e at the given
// significand precision, including subnormals; null on overflow.
function bigintPow2ToFloat(
  m: bigint,
  e: number,
  precision: 24 | 53,
): number | null {
  const maxExponent = precision === 53 ? 1023 : 127;
  const minNormalExponent = precision === 53 ? -1022 : -126;
  const quantumExponent = minNormalExponent - (precision - 1);
  const bitLength = m.toString(2).length;
  const shift = Math.max(bitLength - precision, quantumExponent - e);
  let n: bigint;
  if (shift <= 0) {
    n = m << BigInt(-shift);
  } else {
    const s = BigInt(shift);
    n = m >> s;
    const remainder = m - (n << s);
    const half = 1n << (s - 1n);
    if (remainder > half || (remainder === half && (n & 1n) === 1n)) n++;
  }
  let exponent = e + shift;
  if (n >= 2n ** BigInt(precision)) {
    n >>= 1n;
    exponent++;
  }
  if (exponent + n.toString(2).length - 1 > maxExponent) return null;
  const value = Number(n) * 2 ** exponent;
  return precision === 24 ? Math.fround(value) : value;
}

// Go time.Time.UnmarshalJSON parse error message for the RFC3339
// layout. Range failures use Go's "X out of range" form; layout
// mismatches use `cannot parse "<rest>" as "<piece>"` with the
// first failing layout piece.
function goTimeParseErrorMessage(text: string): string {
  const layout = "2006-01-02T15:04:05Z07:00";
  const range = (what: string): string =>
    `parsing time ${quote(text)}: ${what} out of range`;
  const full =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:[.,]\d+)?(Z|[+-]\d{2}:\d{2})$/
      .exec(text);
  if (full !== null) {
    const [, y, mo, d, h, mi, sec, zone] = full;
    const year = Number(y);
    const month = Number(mo);
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    if (month < 1 || month > 12) return range("month");
    if (Number(d) < 1 || Number(d) > daysInMonth[month - 1]) {
      return range("day");
    }
    if (Number(h) > 23) return range("hour");
    if (Number(mi) > 59) return range("minute");
    if (Number(sec) > 59) return range("second");
    if (zone !== "Z" &&
      (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4, 6)) > 59)) {
      return range("timezone offset");
    }
  }
  const pieces: Array<[RegExp, string]> = [
    [/^\d{4}/, "2006"],
    [/^-/, "-"],
    [/^\d{2}/, "01"],
    [/^-/, "-"],
    [/^\d{2}/, "02"],
    [/^T/, "T"],
    [/^\d{2}/, "15"],
    [/^:/, ":"],
    [/^\d{2}/, "04"],
    [/^:/, ":"],
    [/^\d{2}/, "05"],
  ];
  let rest = text;
  for (const [pattern, piece] of pieces) {
    const match = pattern.exec(rest);
    if (match === null) {
      return `parsing time ${quote(text)} as ${quote(layout)}: ` +
        `cannot parse ${quote(rest)} as ${quote(piece)}`;
    }
    rest = rest.slice(match[0].length);
  }
  const frac = /^[.,]\d+/.exec(rest);
  if (frac !== null) rest = rest.slice(frac[0].length);
  const zone = /^(Z|[+-]\d{2}:\d{2})/.exec(rest);
  if (zone === null) {
    return `parsing time ${quote(text)} as ${quote(layout)}: ` +
      `cannot parse ${quote(rest)} as "Z07:00"`;
  }
  rest = rest.slice(zone[0].length);
  if (rest !== "") {
    return `parsing time ${quote(text)}: extra text: ${quote(rest)}`;
  }
  return `parsing time ${quote(text)} as ${quote(layout)}: cannot parse`;
}

// Go base64.StdEncoding.DecodeString as encoding/json applies it to
// []byte: \r and \n ignored anywhere, padding required and final.
// Error offsets follow Go's decodeQuantum: an illegal byte reports
// its own offset, a truncated final quantum reports
// inputLength - dataCharsInQuantum, a lone first padding byte at
// EOF reports the input length, and a non-padding byte where the
// second padding byte belongs reports one byte before itself.
function decodeBase64Std(text: string): Uint8Array {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const values = new Map([...utf8Bytes(alphabet)].map((b, i) => [b, i]));
  const input = new TextEncoder().encode(text);
  const out: number[] = [];
  let data: number[] = [];
  let padPending = false; // 2 data + first "=", awaiting second
  let finished = false; // padded final quantum closed the input
  for (let i = 0; i < input.length; i++) {
    const b = input[i];
    if (b === 0x0d || b === 0x0a) continue;
    if (finished) throw new Base64CorruptInputError(i);
    if (padPending) {
      if (b === 0x3d) {
        out.push((data[0] << 2) | (data[1] >> 4));
        data = [];
        padPending = false;
        finished = true;
        continue;
      }
      throw new Base64CorruptInputError(i - 1);
    }
    if (b === 0x3d) {
      if (data.length === 2) {
        padPending = true;
        continue;
      }
      if (data.length === 3) {
        out.push(
          (data[0] << 2) | (data[1] >> 4),
          ((data[1] & 0x0f) << 4) | (data[2] >> 2),
        );
        data = [];
        finished = true;
        continue;
      }
      throw new Base64CorruptInputError(i);
    }
    const value = values.get(b);
    if (value === undefined) throw new Base64CorruptInputError(i);
    data.push(value);
    if (data.length === 4) {
      out.push(
        (data[0] << 2) | (data[1] >> 4),
        ((data[1] & 0x0f) << 4) | (data[2] >> 2),
        ((data[2] & 0x03) << 6) | data[3],
      );
      data = [];
    }
  }
  if (padPending) throw new Base64CorruptInputError(input.length);
  if (data.length > 0) {
    throw new Base64CorruptInputError(input.length - data.length);
  }
  return new Uint8Array(out);
}

// json.Decoder framing over a complete byte buffer: each decode()
// consumes exactly one value, trailing values remain for the next
// call, empty input is errJsonEOF, a value truncated by EOF is
// errJsonUnexpectedEOF, and syntax errors carry absolute stream
// offsets while type errors keep offsets relative to the end of
// the previous value (leading whitespace counted), as Go. A syntax error does not advance the stream (the next decode
// reports it again) and does not mutate the target; a type or abort
// error leaves partial mutation and the stream advances past the
// value. Incremental/streaming input is out of scope: the buffer is
// the whole stream.
export class JsonStreamDecoder {
  #bytes: Uint8Array;
  #pos = 0;
  #inputOffset = 0;
  #disallowUnknownFields: boolean;

  constructor(bytes: Uint8Array, options?: JsonDecodeOptions) {
    this.#bytes = bytes;
    this.#disallowUnknownFields = options?.disallowUnknownFields ?? false;
  }

  // Go Decoder.DisallowUnknownFields: applies to subsequent decode
  // calls, including nested structs.
  disallowUnknownFields(): void {
    this.#disallowUnknownFields = true;
  }

  // Go Decoder.More: whether another value/element follows.
  more(): boolean {
    const pos = skipWs(this.#bytes, this.#pos);
    return pos < this.#bytes.length &&
      this.#bytes[pos] !== 0x5d &&
      this.#bytes[pos] !== 0x7d;
  }

  // Go Decoder.InputOffset: bytes consumed through the end of the
  // last decoded value (trailing whitespace not included).
  inputOffset(): number {
    return this.#inputOffset;
  }

  decode<T>(reader: (d: JsonDecoder) => T): T {
    const start = skipWs(this.#bytes, this.#pos);
    if (start >= this.#bytes.length) throw errJsonEOF;
    const end = scanJsonValue(this.#bytes, start, "stream");
    const sliceStart = this.#pos;
    this.#pos = end;
    this.#inputOffset = end;
    // The slice starts right after the previous value, so type
    // error offsets count the whitespace before this value, as Go's
    // Decoder reports them.
    const d = new JsonDecoder(this.#bytes.subarray(sliceStart, end), {
      disallowUnknownFields: this.#disallowUnknownFields,
    });
    return d.decodeValue(reader);
  }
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
  const seen = new Set<string>();
  for (const [k, v] of entries) {
    if (typeof k !== "string" || typeof v !== "string") {
      throw new PortError(
        "json: unsupported value: map entry is not a string key and encoded value",
      );
    }
    // A Go map cannot hold a key twice; duplicate rendered keys
    // (direct entries, or 1 and 1n in an integer-key map) have no
    // Go counterpart and must not emit duplicate JSON keys.
    if (seen.has(k)) {
      throw new PortError(
        `json: unsupported value: duplicate map key ${JSON.stringify(k)}`,
      );
    }
    seen.add(k);
  }
  const sorted = [...entries].sort((a, b) => stringCompare(a[0], b[0]));
  const parts = sorted.map(([k, v]) => `${jsonQuote(k)}:${v}`);
  return "{" + parts.join(",") + "}";
}

// --- Marshal primitives (generated marshal<Name> composition) ---

// Go float marshal: shortest round-trip decimal, 'f' form for
// 1e-6 <= |x| < 1e21, 'e' form outside it with a cleaned exponent
// (e-9, not e-09; the sign stays, e+21). NaN and +-Inf are marshal
// errors, never null. bitSize 32 rounds through float32 first and
// prints the shortest float32 round-trip (0.1, not the float64
// expansion of the widened value); a finite float64 that overflows
// float32 is Go's +Inf/-Inf unsupported-value error, never invalid
// JSON. The notation thresholds compare in float32 for bitSize 32
// (Go: float32(abs) < 1e-6), so float32(1e-6) prints 0.000001 even
// though its widened float64 value is slightly below 1e-6.
//
// Shortest-digit selection follows Go's Ryu: among the shortest
// decimals that round-trip, the closest to the exact binary value
// wins. An exact distance tie is not plain round-to-even: it is
// decided by the candidates' margins to the rounding interval
// (the midpoints to the neighbouring binary-grid values). When
// the mantissa is a power of two above the smallest normal, the
// grid gap below is half the gap above, so the interval is
// asymmetric and the lower candidate sits closer to the lower
// bound; Go takes the candidate farther from the bounds, the
// upper one (float32 2^-12 = 0.000244140625, candidates
// 0.00024414062/63 at equal distance 5e-12, lower bound only
// 2^-37 below the value against 2^-36 above, prints
// 0.00024414063). With a symmetric interval the margins tie too
// and the even last digit wins (-1.31640625 -> -1.3164062). JS
// toExponential picks the larger digit on a tie, so the
// neighbours of its candidate are checked with exact BigInt
// distance and margin arithmetic.
export function jsonEncodeFloat(value: number, bitSize: 32 | 64): string {
  if (typeof value !== "number" || Number.isNaN(value)) {
    throw new PortError("json: unsupported value: NaN");
  }
  const v = bitSize === 32 ? Math.fround(value) : value;
  if (!Number.isFinite(v)) {
    throw new PortError(
      `json: unsupported value: ${v > 0 ? "+Inf" : "-Inf"}`,
    );
  }
  if (v === 0) return Object.is(v, -0) ? "-0" : "0";
  const abs = Math.abs(v);
  const useExp = bitSize === 32
    ? Math.fround(abs) < Math.fround(1e-6) ||
      Math.fround(abs) >= Math.fround(1e21)
    : abs < 1e-6 || abs >= 1e21;
  const { digits, exp10 } = shortestDecimal(abs, bitSize);
  const sign = v < 0 ? "-" : "";
  if (useExp) {
    const mantissa = digits.length === 1
      ? digits
      : `${digits[0]}.${digits.slice(1)}`;
    const e = exp10 - 1;
    return `${sign}${mantissa}e${e < 0 ? "-" : "+"}${Math.abs(e)}`;
  }
  if (exp10 <= 0) return `${sign}0.${"0".repeat(-exp10)}${digits}`;
  if (exp10 >= digits.length) {
    return sign + digits + "0".repeat(exp10 - digits.length);
  }
  return `${sign}${digits.slice(0, exp10)}.${digits.slice(exp10)}`;
}

// Shortest decimal digits for a positive finite abs (already
// float32-rounded for bitSize 32): value = 0.digits * 10^exp10,
// digits[0] != 0, no trailing zeros.
function shortestDecimal(
  abs: number,
  bitSize: 32 | 64,
): { digits: string; exp10: number } {
  const maxPrec = bitSize === 32 ? 9 : 17;
  const roundTrips = (d: bigint, scale: number): boolean => {
    const parsed = Number(`${d}e${scale}`);
    return (bitSize === 32 ? Math.fround(parsed) : parsed) === abs;
  };
  for (let prec = 1; prec <= maxPrec; prec++) {
    const candidate = abs.toExponential(prec - 1);
    const [mantissa, expPart] = candidate.split("e");
    const center = BigInt(mantissa.replace(".", ""));
    const scale = Number(expPart) - prec + 1;
    let best: bigint | null = null;
    let bestDist: bigint | null = null;
    let bestMargin: bigint | null = null;
    for (const d of [center - 1n, center, center + 1n]) {
      if (d <= 0n || !roundTrips(d, scale)) continue;
      const dist = decimalDistance(abs, d, scale);
      if (best === null || dist < bestDist!) {
        best = d;
        bestDist = dist;
        bestMargin = null;
        continue;
      }
      if (dist !== bestDist) continue;
      // Exact distance tie: the candidate with the larger margin
      // to the nearer rounding-interval bound wins (see the
      // jsonEncodeFloat comment); equal margins go to even.
      const margin = decimalMargin(abs, bitSize, d, scale);
      bestMargin ??= decimalMargin(abs, bitSize, best, scale);
      if (
        margin > bestMargin ||
        (margin === bestMargin && d % 2n === 0n && best % 2n !== 0n)
      ) {
        best = d;
        bestMargin = margin;
      }
    }
    if (best !== null) {
      let digits = best.toString();
      let exp10 = scale + digits.length;
      while (digits.startsWith("0")) {
        digits = digits.slice(1);
        exp10--;
      }
      digits = digits.replace(/0+$/, "");
      return { digits, exp10 };
    }
  }
  // 9 (float32) / 17 (float64) digits always round-trip.
  throw new PortError("json: unsupported value: float formatting failed");
}

// Exact |d * 10^scale - abs| as a BigInt, scaled by a common
// positive factor (only comparisons between same-scale candidates
// are made, so the factor cancels).
function decimalDistance(abs: number, d: bigint, scale: number): bigint {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, abs);
  const bits = view.getBigUint64(0);
  const expBits = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & ((1n << 52n) - 1n);
  const mantissa = expBits === 0 ? fraction : fraction | (1n << 52n);
  const binExp = expBits === 0 ? -1074 : expBits - 1075;
  const decShift = Math.max(-scale, 0);
  const binShift = Math.max(-binExp, 0);
  const decimal = d * 10n ** BigInt(scale + decShift) *
    2n ** BigInt(binShift);
  const binary = mantissa * 2n ** BigInt(binExp + binShift) *
    10n ** BigInt(decShift);
  return decimal > binary ? decimal - binary : binary - decimal;
}

// Exact margin of a decimal candidate inside the rounding
// interval of abs at the given bit size: the smaller of its
// distances to the two interval bounds (midpoints to the
// neighbouring grid values), as a BigInt scaled by a common
// positive factor. The lower bound is half as far when abs is a
// power of two above the smallest normal, because the grid gap
// below it is half the gap above; subnormals and the smallest
// normal have equal gaps on both sides.
function decimalMargin(
  abs: number,
  bitSize: 32 | 64,
  d: bigint,
  scale: number,
): bigint {
  const view = new DataView(new ArrayBuffer(8));
  let mantissa: bigint;
  let binExp: number;
  let lowerHalf: boolean;
  if (bitSize === 32) {
    view.setFloat32(0, abs);
    const bits = view.getUint32(0);
    const expField = (bits >> 23) & 0xff;
    const fraction = bits & 0x7fffff;
    mantissa = BigInt(expField === 0 ? fraction : fraction | 0x800000);
    binExp = expField === 0 ? -149 : expField - 150;
    lowerHalf = expField > 1 && fraction === 0;
  } else {
    view.setFloat64(0, abs);
    const bits = view.getBigUint64(0);
    const expField = Number((bits >> 52n) & 0x7ffn);
    const fraction = bits & ((1n << 52n) - 1n);
    mantissa = expField === 0 ? fraction : fraction | (1n << 52n);
    binExp = expField === 0 ? -1074 : expField - 1075;
    lowerHalf = expField > 1 && fraction === 0n;
  }
  const decShift = Math.max(-scale, 0);
  const binShift = Math.max(2 - binExp, 0);
  const decFactor = 10n ** BigInt(decShift);
  const candidate = d * 10n ** BigInt(scale + decShift) *
    2n ** BigInt(binShift);
  const value = mantissa * 2n ** BigInt(binExp + binShift) * decFactor;
  const lowerOffset = 2n ** BigInt(binExp - (lowerHalf ? 2 : 1) + binShift) *
    decFactor;
  const upperOffset = 2n ** BigInt(binExp - 1 + binShift) * decFactor;
  const toLower = candidate - (value - lowerOffset);
  const toUpper = value + upperOffset - candidate;
  return toLower < toUpper ? toLower : toUpper;
}

// Marshal boundary checks for integer fields. A TS value outside
// the Go type's range (or a non-integer in a narrow-int field, or
// a number where a bigint field belongs) has no Go counterpart;
// emitting it would produce JSON Go could never produce, so it is
// an unsupported-value error naming the Go type. Generated marshal
// functions call these instead of String()/toString() directly.
export function jsonEncodeInt64(value: bigint, goType = "int64"): string {
  if (
    typeof value !== "bigint" ||
    value < -9223372036854775808n || value > 9223372036854775807n
  ) {
    throw new PortError(
      `json: unsupported value: ${String(value)} out of range for ${goType}`,
    );
  }
  return value.toString();
}

export function jsonEncodeUint64(value: bigint, goType = "uint64"): string {
  if (
    typeof value !== "bigint" || value < 0n ||
    value > 18446744073709551615n
  ) {
    throw new PortError(
      `json: unsupported value: ${String(value)} out of range for ${goType}`,
    );
  }
  return value.toString();
}

export function jsonEncodeInt(
  value: number,
  goType: string,
  bitSize: number,
  signed: boolean,
): string {
  const min = signed ? -(2 ** (bitSize - 1)) : 0;
  const max = signed ? 2 ** (bitSize - 1) - 1 : 2 ** bitSize - 1;
  if (
    typeof value !== "number" || !Number.isInteger(value) ||
    value < min || value > max
  ) {
    throw new PortError(
      `json: unsupported value: ${String(value)} out of range for ${goType}`,
    );
  }
  return String(value);
}

// Bool marshal with the same boundary check as the integer
// encoders: a truthy non-bool (1, "true", an object) has no Go
// bool counterpart and must not silently encode as true.
export function jsonEncodeBool(value: boolean, goType = "bool"): string {
  if (typeof value !== "boolean") {
    throw new PortError(
      `json: unsupported value: ${String(value)} is not a ${goType} value`,
    );
  }
  return value ? "true" : "false";
}

// Fixed-array boundary check: a Go [N]T field holds exactly N
// elements, so a TS array of another length (or a non-array) has
// no Go counterpart. Returns the value for element encoding and
// zero checks in generated code.
export function jsonCheckFixedArray<T>(
  value: readonly T[],
  length: number,
  goType: string,
): readonly T[] {
  if (!Array.isArray(value) || value.length !== length) {
    throw new PortError(
      `json: unsupported value: ${String(value)} is not a ${goType} value`,
    );
  }
  return value;
}

// []byte marshal: standard base64 with padding, quoted; nil is
// null, empty non-nil is "". undefined is treated as nil: a plain
// object built against a generated shape may leave a nullable
// field unset, which is the TS spelling of Go's nil here.
export function jsonEncodeBytes(
  value: Uint8Array | null | undefined,
): string {
  if (value == null) return "null";
  if (!(value instanceof Uint8Array)) {
    throw new PortError("json: unsupported value: not a []byte value");
  }
  return jsonQuote(base64StdEncode(value));
}

// json.RawMessage marshal: nil is null; non-nil compacts (and an
// empty or invalid RawMessage is a marshal error, jsonCompactRaw).
// undefined is nil, as jsonEncodeBytes.
export function jsonEncodeRaw(
  value: Uint8Array | null | undefined,
): string {
  if (value == null) return "null";
  if (!(value instanceof Uint8Array)) {
    throw new PortError(
      "json: unsupported value: not a json.RawMessage value",
    );
  }
  return jsonCompactRaw(value);
}

// time.Time marshal: quoted RFC3339Nano. A year outside [0, 9999]
// is Go's MarshalJSON error, wrapped the way encoding/json wraps
// it. A non-bigint has no time.Time counterpart and is a
// PortError boundary check, never a raw TypeError from the
// formatter.
export function jsonEncodeTime(unixNanos: bigint): string {
  if (typeof unixNanos !== "bigint") {
    throw new PortError(
      `json: unsupported value: ${String(unixNanos)} is not a time.Time value`,
    );
  }
  try {
    return jsonQuote(formatRFC3339Nano(unixNanos));
  } catch (err) {
    if (err instanceof PortError) {
      throw new PortError(
        `json: error calling MarshalJSON for type time.Time: ${err.message}`,
        { causes: [err] },
      );
    }
    throw err;
  }
}

// The ,string tag on the marshal side: the already-encoded literal
// (number, bool, or quoted string) is itself quoted as a string.
export function jsonEncodeQuoted(literal: string): string {
  return jsonQuote(literal);
}

// Go map with integer keys: keys render as decimal strings and sort
// by that string bytewise ("-1", "10", "2"), not numerically.
// Values arrive already encoded, as jsonEncodeStringMap. When the
// generator supplies the key type, keys are range/integer checked
// against it (a JS Map can hold keys Go's map type cannot); without
// it, keys must still fit the int64/uint64 union.
export function jsonEncodeIntKeyMap(
  entries: ReadonlyArray<readonly [bigint | number, string]>,
  keyGoType?: string,
  bitSize?: number,
  signed?: boolean,
): string {
  const rendered = entries.map(([k, v]) => {
    if (keyGoType !== undefined && bitSize !== undefined) {
      if (bitSize === 64) {
        return [
          signed
            ? jsonEncodeInt64(k as bigint, keyGoType)
            : jsonEncodeUint64(k as bigint, keyGoType),
          v,
        ] as const;
      }
      return [
        jsonEncodeInt(k as number, keyGoType, bitSize, signed ?? true),
        v,
      ] as const;
    }
    if (typeof k === "bigint") {
      if (k < -9223372036854775808n || k > 18446744073709551615n) {
        throw new PortError(
          `json: unsupported value: ${k} out of range for integer map key`,
        );
      }
      return [k.toString(), v] as const;
    }
    if (typeof k === "number" && Number.isInteger(k)) {
      // BigInt() renders integer-valued doubles in full decimal;
      // String() would switch to exponent form past 1e21.
      const asBig = BigInt(k);
      if (asBig < -9223372036854775808n || asBig > 18446744073709551615n) {
        throw new PortError(
          `json: unsupported value: ${k} out of range for integer map key`,
        );
      }
      return [asBig.toString(), v] as const;
    }
    throw new PortError(
      `json: unsupported value: ${String(k)} is not an integer map key`,
    );
  });
  return jsonEncodeStringMap(rendered);
}

// Marshal of a kind Go cannot encode (chan, func, complex, a
// non-nil non-empty interface value, an unsupported map key type):
// encoding/json reports the unsupported type. A nil interface
// marshals as null before reaching here; generated code checks.
export function jsonUnsupportedMarshal(goType: string): never {
  throw new PortError(`json: unsupported type: ${goType}`);
}

// interface{} marshal for the shapes a decoded-then-re-encoded
// value can hold, plus the hand-built equivalents: null, bool,
// string, float64 number, bigint (a Go integer in an interface,
// range-checked against the int64/uint64 union), []byte (base64),
// other typed arrays (Go numeric slices), arrays, string-keyed
// maps/objects and integer-keyed maps (keys render decimal and
// sort by that string, as Go integer map keys), all with
// bytewise-sorted keys.
//
// Recorded divergences (no exact Go counterpart in the TS shape):
//   - undefined is an unsupported type, not null: only an explicit
//     null is a nil interface.
//   - A class instance is unsupported: Go would marshal the
//     struct's fields, but the generated marshal<Name> pair owns
//     that encoding, so an any field holding a struct must be
//     encoded by its pair, not here.
//   - Map keys must be uniformly string or uniformly integer;
//     mixed keys, float/bool/object keys are unsupported types
//     (Go map key types are single and float/bool keys are
//     unsupported there too).
//   - Symbol-keyed and non-enumerable object properties are
//     ignored (Object.keys), and function/symbol values report
//     their JS typeof as the unsupported type.
export function jsonEncodeAny(value: unknown): string {
  return encodeAny(value, new Set());
}

function encodeAny(value: unknown, seen: Set<object>): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return jsonQuote(value);
    case "number":
      return jsonEncodeFloat(value, 64);
    case "bigint":
      if (
        value < -9223372036854775808n ||
        value > 18446744073709551615n
      ) {
        throw new PortError(
          `json: unsupported value: ${value} out of range for integer in interface {}`,
        );
      }
      return value.toString();
    case "object":
      break;
    default:
      return jsonUnsupportedMarshal(typeof value);
  }
  if (value instanceof Uint8Array) return jsonEncodeBytes(value);
  if (seen.has(value)) {
    throw new PortError(
      "json: unsupported value: encountered a cycle via interface{}",
    );
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return "[" + value.map((v) => encodeAny(v, seen)).join(",") + "]";
    }
    if (ArrayBuffer.isView(value)) {
      if (value instanceof DataView) {
        return jsonUnsupportedMarshal("interface {}");
      }
      const items: string[] = [];
      if (value instanceof Float32Array) {
        // A Go []float32: elements print with float32 shortest
        // digits (0.1), not the float64 expansion of the widened
        // value (0.10000000149011612).
        for (const item of value) items.push(jsonEncodeFloat(item, 32));
        return "[" + items.join(",") + "]";
      }
      for (const item of value as unknown as Iterable<number | bigint>) {
        items.push(encodeAny(item, seen));
      }
      return "[" + items.join(",") + "]";
    }
    if (value instanceof Map) {
      const stringEntries: Array<readonly [string, string]> = [];
      const intEntries: Array<readonly [bigint | number, string]> = [];
      let keyKind: "string" | "int" | null = null;
      for (const [k, v] of value) {
        if (typeof k === "string") {
          if (keyKind === "int") {
            return jsonUnsupportedMarshal("map[interface {}]interface {}");
          }
          keyKind = "string";
          stringEntries.push([k, encodeAny(v, seen)]);
        } else if (
          typeof k === "bigint" ||
          (typeof k === "number" && Number.isInteger(k))
        ) {
          if (keyKind === "string") {
            return jsonUnsupportedMarshal("map[interface {}]interface {}");
          }
          keyKind = "int";
          intEntries.push([k, encodeAny(v, seen)]);
        } else if (typeof k === "number") {
          return jsonUnsupportedMarshal("map[float64]interface {}");
        } else if (typeof k === "boolean") {
          return jsonUnsupportedMarshal("map[bool]interface {}");
        } else {
          return jsonUnsupportedMarshal("map[interface {}]interface {}");
        }
      }
      return keyKind === "int"
        ? jsonEncodeIntKeyMap(intEntries)
        : jsonEncodeStringMap(stringEntries);
    }
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return jsonUnsupportedMarshal("interface {}");
    }
    const record = value as Record<string, unknown>;
    return jsonEncodeStringMap(
      Object.keys(record).map(
        (k) => [k, encodeAny(record[k], seen)] as const,
      ),
    );
  } finally {
    seen.delete(value);
  }
}
