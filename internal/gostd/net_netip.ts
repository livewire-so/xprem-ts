// Go net/netip subset (PORTING.md sections 3 and 5): Addr and
// Prefix value types for the client-IP, rate-limit, and allowlist
// paths, including IPv6 zones. Error text is byte-identical to Go
// for the parse failures covered by the golden table; the zero
// Addr is invalid and formats as "invalid IP", as in Go.

import { PortError } from "../types/errors.ts";
import { quote } from "./strconv.ts";
import { stringCompare, utf8Bytes } from "./strings.ts";

type AddrKind = "invalid" | "4" | "6";

interface AddrInit {
  kind?: AddrKind;
  bytes?: Uint8Array;
  zone?: string;
}

class ParseFailure {
  readonly reason: string;
  readonly at?: string;
  constructor(reason: string, at?: string) {
    this.reason = reason;
    this.at = at;
  }
}

// Sequential field parse with Go's error precedence: leading-zero
// and >255 are reported as the digits are scanned (before any
// trailing garbage in the field), a non-digit where a field or a
// "." is expected is "unexpected character" at the whole remaining
// string, and a lone trailing "." after the fourth field is a
// missing-digit error rather than "too long".
function parseIPv4(s: string): Uint8Array {
  const out = new Uint8Array(4);
  let rest = s;
  for (let field = 0; field < 4; field++) {
    if (rest === "" || rest.startsWith(".")) {
      throw new ParseFailure(
        "IPv4 field must have at least one digit",
        rest === "" ? "." : rest,
      );
    }
    if (rest[0] < "0" || rest[0] > "9") {
      throw new ParseFailure("unexpected character", rest);
    }
    let value = 0;
    let digits = 0;
    while (digits < rest.length && rest[digits] >= "0" && rest[digits] <= "9") {
      if (digits === 1 && value === 0) {
        throw new ParseFailure("IPv4 field has octet with leading zero");
      }
      value = value * 10 + (rest.charCodeAt(digits) - 0x30);
      digits++;
      if (value > 255) {
        throw new ParseFailure("IPv4 field has value >255");
      }
    }
    out[field] = value;
    rest = rest.slice(digits);
    if (field < 3) {
      if (rest === "") throw new ParseFailure("IPv4 address too short");
      if (!rest.startsWith(".")) {
        throw new ParseFailure("unexpected character", rest);
      }
      rest = rest.slice(1);
    }
  }
  if (rest !== "") {
    if (rest === ".") {
      throw new ParseFailure("IPv4 field must have at least one digit", ".");
    }
    if (rest.startsWith(".")) {
      throw new ParseFailure("IPv4 address too long");
    }
    throw new ParseFailure("unexpected character", rest);
  }
  return out;
}

function parseIPv6(s: string): { bytes: Uint8Array; zone: string } {
  let zone = "";
  let rest = s;
  const pct = s.indexOf("%");
  if (pct >= 0) {
    zone = s.slice(pct + 1);
    rest = s.slice(0, pct);
    if (zone === "") {
      throw new ParseFailure("zone must be a non-empty string");
    }
    if (rest === "") throw new ParseFailure("missing IPv6 address");
  }
  const groups: number[] = [];
  let ellipsis = -1;
  if (rest.startsWith("::")) {
    ellipsis = 0;
    rest = rest.slice(2);
  }
  while (rest !== "") {
    if (groups.length >= 8) {
      throw new ParseFailure("trailing garbage after address", rest);
    }
    const fieldStart = rest;
    let digits = 0;
    while (
      digits < rest.length &&
      /[0-9a-fA-F]/.test(rest[digits])
    ) {
      digits++;
    }
    if (digits === 0) {
      throw new ParseFailure(
        "each colon-separated field must have at least one digit",
        rest,
      );
    }
    if (digits > 4) {
      throw new ParseFailure(
        "each group must have 4 or less digits",
        fieldStart,
      );
    }
    if (rest[digits] === ".") {
      // Embedded IPv4 replaces the final two groups.
      if (ellipsis < 0 && groups.length !== 6) {
        throw new ParseFailure(
          "embedded IPv4 address must replace the final 2 fields of the address",
          fieldStart,
        );
      }
      if (groups.length > 6) {
        throw new ParseFailure(
          "embedded IPv4 address must replace the final 2 fields of the address",
          fieldStart,
        );
      }
      const v4 = parseIPv4(fieldStart);
      groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      rest = "";
      break;
    }
    groups.push(parseInt(rest.slice(0, digits), 16));
    rest = rest.slice(digits);
    if (rest === "") break;
    if (rest.startsWith("::")) {
      if (ellipsis >= 0) {
        throw new ParseFailure("multiple :: in address", rest.slice(1));
      }
      ellipsis = groups.length;
      rest = rest.slice(2);
      continue;
    }
    if (rest.startsWith(":")) {
      if (rest.length === 1) {
        throw new ParseFailure(
          "colon must be followed by more characters",
          ":",
        );
      }
      rest = rest.slice(1);
      continue;
    }
    throw new ParseFailure("unexpected character", rest);
  }
  if (ellipsis < 0 && groups.length < 8) {
    throw new ParseFailure("address string too short");
  }
  if (ellipsis >= 0 && groups.length >= 8) {
    throw new ParseFailure(
      "the :: must expand to at least one field of zeros",
    );
  }
  const full =
    ellipsis < 0
      ? groups
      : [
          ...groups.slice(0, ellipsis),
          ...new Array<number>(8 - groups.length).fill(0),
          ...groups.slice(ellipsis),
        ];
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    bytes[i * 2] = full[i] >> 8;
    bytes[i * 2 + 1] = full[i] & 0xff;
  }
  return { bytes, zone };
}

export class Addr {
  private readonly kind: AddrKind;
  private readonly bytes: Uint8Array;
  private readonly zoneStr: string;

  // Invariant: invalid carries no bytes or zone, "4" carries
  // exactly 4 bytes and no zone, "6" exactly 16 bytes. Go's
  // unexported fields make other states unrepresentable; the
  // constructor enforces the same here.
  constructor(init?: AddrInit) {
    const kind = init?.kind ?? "invalid";
    if (kind === "invalid") {
      this.kind = kind;
      this.bytes = new Uint8Array(0);
      this.zoneStr = "";
      return;
    }
    const want = kind === "4" ? 4 : 16;
    if (!init?.bytes || init.bytes.length !== want) {
      throw new PortError(`Addr kind ${kind} requires exactly ${want} bytes`);
    }
    this.kind = kind;
    this.bytes = new Uint8Array(init.bytes);
    this.zoneStr = kind === "6" ? (init.zone ?? "") : "";
  }

  isValid(): boolean {
    return this.kind !== "invalid";
  }

  is4(): boolean {
    return this.kind === "4";
  }

  is6(): boolean {
    return this.kind === "6";
  }

  is4In6(): boolean {
    if (this.kind !== "6") return false;
    for (let i = 0; i < 10; i++) if (this.bytes[i] !== 0) return false;
    return this.bytes[10] === 0xff && this.bytes[11] === 0xff;
  }

  zone(): string {
    return this.zoneStr;
  }

  // WithZone: only IPv6 addresses carry a zone; others unchanged.
  withZone(zone: string): Addr {
    if (this.kind !== "6") return this;
    return new Addr({ kind: "6", bytes: this.bytes, zone });
  }

  // Unmap: ::ffff:a.b.c.d becomes a.b.c.d; anything else unchanged.
  unmap(): Addr {
    if (!this.is4In6()) return this;
    return new Addr({ kind: "4", bytes: this.bytes.subarray(12) });
  }

  as4(): Uint8Array {
    if (this.kind === "4") return new Uint8Array(this.bytes);
    if (this.is4In6()) return new Uint8Array(this.bytes.subarray(12));
    if (this.kind === "invalid") {
      throw new PortError("As4 called on IP zero value");
    }
    throw new PortError("As4 called on IPv6 address");
  }

  as16(): Uint8Array {
    if (this.kind === "6") return new Uint8Array(this.bytes);
    if (this.kind === "4") {
      const out = new Uint8Array(16);
      out[10] = 0xff;
      out[11] = 0xff;
      out.set(this.bytes, 12);
      return out;
    }
    return new Uint8Array(16);
  }

  private v4Bytes(): Uint8Array | null {
    if (this.kind === "4") return this.bytes;
    if (this.is4In6()) return this.bytes.subarray(12);
    return null;
  }

  // Only 0.0.0.0 and :: are unspecified; ::ffff:0.0.0.0 is a
  // distinct 4-in-6 address and is not, even though the other
  // predicates read through the mapping.
  isUnspecified(): boolean {
    return this.isValid() && this.bytes.every((b) => b === 0);
  }

  isLoopback(): boolean {
    const v4 = this.v4Bytes();
    if (v4) return v4[0] === 127;
    if (this.kind !== "6") return false;
    return (
      this.bytes.every((b, i) => (i === 15 ? b === 1 : b === 0))
    );
  }

  isPrivate(): boolean {
    const v4 = this.v4Bytes();
    if (v4) {
      return (
        v4[0] === 10 ||
        (v4[0] === 172 && (v4[1] & 0xf0) === 16) ||
        (v4[0] === 192 && v4[1] === 168)
      );
    }
    if (this.kind !== "6") return false;
    return (this.bytes[0] & 0xfe) === 0xfc;
  }

  isMulticast(): boolean {
    const v4 = this.v4Bytes();
    if (v4) return (v4[0] & 0xf0) === 0xe0;
    if (this.kind !== "6") return false;
    return this.bytes[0] === 0xff;
  }

  isLinkLocalUnicast(): boolean {
    const v4 = this.v4Bytes();
    if (v4) return v4[0] === 169 && v4[1] === 254;
    if (this.kind !== "6") return false;
    return this.bytes[0] === 0xfe && (this.bytes[1] & 0xc0) === 0x80;
  }

  isLinkLocalMulticast(): boolean {
    const v4 = this.v4Bytes();
    if (v4) return v4[0] === 224 && v4[1] === 0 && v4[2] === 0;
    if (this.kind !== "6") return false;
    return this.bytes[0] === 0xff && (this.bytes[1] & 0x0f) === 0x02;
  }

  isGlobalUnicast(): boolean {
    if (!this.isValid()) return false;
    const v4 = this.v4Bytes();
    // Broadcast and the zero address, read through a 4-in-6
    // mapping as Go does (::ffff:0.0.0.0 is not global unicast
    // even though it is not unspecified either).
    if (v4 && (v4.every((b) => b === 0xff) || v4.every((b) => b === 0))) {
      return false;
    }
    return (
      !this.isUnspecified() &&
      !this.isLoopback() &&
      !this.isMulticast() &&
      !this.isLinkLocalUnicast() &&
      !this.isLinkLocalMulticast()
    );
  }

  // Compare: invalid < IPv4 < IPv6, then address bytes, then zone.
  compare(other: Addr): number {
    const rank = (a: Addr) => (a.kind === "invalid" ? 0 : a.kind === "4" ? 1 : 2);
    if (rank(this) !== rank(other)) return rank(this) < rank(other) ? -1 : 1;
    if (this.kind !== "invalid") {
      for (let i = 0; i < this.bytes.length; i++) {
        if (this.bytes[i] !== other.bytes[i]) {
          return this.bytes[i] < other.bytes[i] ? -1 : 1;
        }
      }
    }
    return stringCompare(this.zoneStr, other.zoneStr);
  }

  less(other: Addr): boolean {
    return this.compare(other) < 0;
  }

  toString(): string {
    return this.string();
  }

  string(): string {
    if (this.kind === "invalid") return "invalid IP";
    if (this.kind === "4") return [...this.bytes].join(".");
    let out: string;
    if (this.is4In6()) {
      out = "::ffff:" + [...this.bytes.subarray(12)].join(".");
    } else {
      const groups: number[] = [];
      for (let i = 0; i < 8; i++) {
        groups.push((this.bytes[i * 2] << 8) | this.bytes[i * 2 + 1]);
      }
      // Longest run of >= 2 zero groups compresses to "::".
      let bestStart = -1;
      let bestLen = 0;
      for (let i = 0; i < 8;) {
        if (groups[i] !== 0) {
          i++;
          continue;
        }
        let j = i;
        while (j < 8 && groups[j] === 0) j++;
        if (j - i > bestLen) {
          bestStart = i;
          bestLen = j - i;
        }
        i = j;
      }
      if (bestLen < 2) bestStart = -1;
      const parts: string[] = [];
      for (let i = 0; i < 8;) {
        if (i === bestStart) {
          parts.push("");
          if (i === 0) parts.push("");
          i += bestLen;
          if (i >= 8) parts.push("");
          continue;
        }
        parts.push(groups[i].toString(16));
        i++;
      }
      out = parts.join(":");
    }
    if (this.zoneStr !== "") out += "%" + this.zoneStr;
    return out;
  }

  // MarshalText: invalid Addr marshals to empty, as in Go.
  marshalText(): Uint8Array {
    if (!this.isValid()) return new Uint8Array(0);
    return utf8Bytes(this.string());
  }
}

function addrParseError(s: string, failure: ParseFailure): PortError {
  const at = failure.at !== undefined ? ` (at ${quote(failure.at)})` : "";
  return new PortError(`ParseAddr(${quote(s)}): ${failure.reason}${at}`);
}

// netip.ParseAddr.
export function parseAddr(s: string): Addr {
  try {
    // Go dispatch: the first of ".", ":", "%" decides the form, so
    // "1.2.3.4:80" is a malformed IPv4 address and "abc%zone" is
    // a missing IPv6 address, not the other way around.
    for (const c of s) {
      if (c === ".") return new Addr({ kind: "4", bytes: parseIPv4(s) });
      if (c === ":") {
        const { bytes, zone } = parseIPv6(s);
        return new Addr({ kind: "6", bytes, zone });
      }
      if (c === "%") throw new ParseFailure("missing IPv6 address");
    }
    throw new ParseFailure("unable to parse IP");
  } catch (err) {
    if (err instanceof ParseFailure) throw addrParseError(s, err);
    throw err;
  }
}

// netip.MustParseAddr: panics in Go with the parse error text.
export function mustParseAddr(s: string): Addr {
  return parseAddr(s);
}

// Go takes [4]byte/[16]byte arrays; the length is a runtime
// check here and a wrong length is an error, not a truncation.
export function addrFrom4(bytes: Uint8Array): Addr {
  if (bytes.length !== 4) {
    throw new PortError("AddrFrom4 requires exactly 4 bytes");
  }
  return new Addr({ kind: "4", bytes });
}

export function addrFrom16(bytes: Uint8Array): Addr {
  if (bytes.length !== 16) {
    throw new PortError("AddrFrom16 requires exactly 16 bytes");
  }
  return new Addr({ kind: "6", bytes });
}

// netip.AddrFromSlice: ok=false (null here) unless 4 or 16 bytes.
export function addrFromSlice(bytes: Uint8Array): Addr | null {
  if (bytes.length === 4) return addrFrom4(bytes);
  if (bytes.length === 16) return addrFrom16(bytes);
  return null;
}

interface PrefixInit {
  addr?: Addr;
  bits?: number;
}

export class Prefix {
  private readonly addrValue: Addr;
  private readonly bitsValue: number;

  // Invariant: either the zero Prefix (invalid addr, bits -1) or
  // a valid zoneless addr with 0 <= bits <= address length, as
  // PrefixFrom produces. Anything else normalizes to zero.
  constructor(init?: PrefixInit) {
    const addr = init?.addr ?? new Addr();
    const bits = init?.bits ?? -1;
    const max = addr.is4() ? 32 : 128;
    if (!addr.isValid() || !Number.isInteger(bits) || bits < 0 || bits > max) {
      this.addrValue = new Addr();
      this.bitsValue = -1;
      return;
    }
    this.addrValue = addr.withZone("");
    this.bitsValue = bits;
  }

  isValid(): boolean {
    return this.addrValue.isValid() && this.bitsValue >= 0;
  }

  addr(): Addr {
    return this.addrValue;
  }

  bits(): number {
    return this.bitsValue;
  }

  private maxBits(): number {
    return this.addrValue.is4() ? 32 : 128;
  }

  isSingleIP(): boolean {
    return this.isValid() && this.bitsValue === this.maxBits();
  }

  masked(): Prefix {
    if (!this.isValid()) return new Prefix();
    const bytes = this.addrValue.is4()
      ? this.addrValue.as4()
      : this.addrValue.as16();
    for (let i = 0; i < bytes.length; i++) {
      const bitPos = i * 8;
      if (bitPos >= this.bitsValue) bytes[i] = 0;
      else if (bitPos + 8 > this.bitsValue) {
        bytes[i] &= 0xff << (bitPos + 8 - this.bitsValue);
      }
    }
    const addr = this.addrValue.is4() ? addrFrom4(bytes) : addrFrom16(bytes);
    return new Prefix({ addr, bits: this.bitsValue });
  }

  contains(addr: Addr): boolean {
    if (!this.isValid() || !addr.isValid()) return false;
    if (addr.zone() !== "") return false;
    if (this.addrValue.is4() !== addr.is4()) return false;
    if (!addr.is4() && !addr.is6()) return false;
    const prefixBytes = this.masked().addrValue.is4()
      ? this.masked().addrValue.as4()
      : this.masked().addrValue.as16();
    const addrBytes = addr.is4() ? addr.as4() : addr.as16();
    for (let i = 0; i < prefixBytes.length; i++) {
      const bitPos = i * 8;
      if (bitPos >= this.bitsValue) break;
      if (bitPos + 8 <= this.bitsValue) {
        if (prefixBytes[i] !== addrBytes[i]) return false;
      } else {
        const mask = 0xff << (bitPos + 8 - this.bitsValue);
        if ((prefixBytes[i] & mask) !== (addrBytes[i] & mask)) return false;
      }
    }
    return true;
  }

  overlaps(other: Prefix): boolean {
    if (!this.isValid() || !other.isValid()) return false;
    if (this.addrValue.is4() !== other.addrValue.is4()) return false;
    const n = Math.min(this.bitsValue, other.bitsValue);
    const a = new Prefix({ addr: this.addrValue, bits: n }).masked();
    const b = new Prefix({ addr: other.addrValue, bits: n }).masked();
    return a.addrValue.compare(b.addrValue) === 0;
  }

  toString(): string {
    return this.string();
  }

  string(): string {
    if (!this.isValid()) return "invalid Prefix";
    return `${this.addrValue.string()}/${this.bitsValue}`;
  }
}

// netip.PrefixFrom: invalid if addr is invalid or bits out of
// range; the zone is dropped.
export function prefixFrom(addr: Addr, bits: number): Prefix {
  return new Prefix({ addr, bits });
}

// netip.ParsePrefix.
export function parsePrefix(s: string): Prefix {
  const slash = s.lastIndexOf("/");
  if (slash < 0) {
    throw new PortError(`netip.ParsePrefix(${quote(s)}): no '/'`);
  }
  const addrPart = s.slice(0, slash);
  const bitsPart = s.slice(slash + 1);
  // Go order: address first, then the zone check, then bits
  // syntax, then bits range. A bad address or a zone is reported
  // even when the bits are also malformed.
  let addr: Addr;
  try {
    addr = parseAddr(addrPart);
  } catch (err) {
    if (err instanceof PortError) {
      throw new PortError(`netip.ParsePrefix(${quote(s)}): ${err.message}`);
    }
    throw err;
  }
  if (addr.zone() !== "") {
    throw new PortError(
      `netip.ParsePrefix(${quote(s)}): IPv6 zones cannot be present in a prefix`,
    );
  }
  if (!/^(0|[1-9][0-9]*)$/.test(bitsPart)) {
    throw new PortError(
      `netip.ParsePrefix(${quote(s)}): bad bits after slash: ${quote(bitsPart)}`,
    );
  }
  const bits = Number(bitsPart);
  const max = addr.is4() ? 32 : 128;
  if (bits > max) {
    throw new PortError(
      `netip.ParsePrefix(${quote(s)}): prefix length out of range`,
    );
  }
  return new Prefix({ addr, bits });
}

export function mustParsePrefix(s: string): Prefix {
  return parsePrefix(s);
}
