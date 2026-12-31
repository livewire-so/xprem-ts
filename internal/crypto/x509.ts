// X.509 self-signed certificate minting for exactly the one template
// shape in crypto.go (decision D-12, stage4-freeze.md section 11):
// serial from the SHA-256 prefix of the public-key PEM, subject =
// issuer = CN only, validity window, critical keyUsage
// (digitalSignature) and extKeyUsage (codeSigning) extensions, no
// basic constraints, no SKI/AKI. WebCrypto cannot mint certificates,
// so the TBSCertificate is DER-encoded here and signed
// RSASSA-PKCS1-v1_5 with SHA-256 via subtle.sign. No general ASN.1
// library: the parser below covers this template shape and
// Go-minted equivalents, for parsed-field comparison and
// cross-parse verification.
//
// Serial enforcement is stricter than the pinned Go x509, which
// accepts serial 0 and magnitudes over 20 octets: the port enforces
// positive and <= 20 octets (RFC 5280 section 4.1.2.2 conforming CA
// bound; pilot defect list). Recorded as a divergence for
// MAPPING.tsv at integration.

import { sha256 } from "../gostd/crypto_sha256.ts";
import { stringFromUtf8, utf8Bytes } from "../gostd/strings.ts";
import { PortError } from "../types/errors.ts";

export interface SelfSignedCertificateTemplate {
  serialNumber: bigint;
  commonName: string;
  // bigint nanoseconds since the Unix epoch (PORTING.md section 8).
  notBeforeNs: bigint;
  notAfterNs: bigint;
  publicKeySpkiDer: Uint8Array;
}

export interface CertificateExtension {
  oid: string;
  critical: boolean;
  value: Uint8Array;
}

export interface ParsedCertificate {
  version: number;
  serialNumber: bigint;
  signatureAlgorithmOid: string;
  issuerCommonName: string | null;
  subjectCommonName: string | null;
  notBeforeNs: bigint;
  notAfterNs: bigint;
  publicKeySpkiDer: Uint8Array;
  extensions: CertificateExtension[];
  rawTbsCertificate: Uint8Array;
  signature: Uint8Array;
}

// First 8 bytes of SHA-256 over the public-key PEM string,
// big-endian (app_service.go signingCertificate). The result can in
// principle be 0; createSelfSignedCertificate rejects that.
export function serialNumberFromPublicKeyPEM(publicKeyPEM: string): bigint {
  const hash = sha256(utf8Bytes(publicKeyPEM));
  let serial = 0n;
  for (let i = 0; i < 8; i++) {
    serial = (serial << 8n) | BigInt(hash[i]);
  }
  return serial;
}

// --- DER encoding ---

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function derLength(length: number): Uint8Array {
  if (length < 0x80) return new Uint8Array([length]);
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining >>= 8;
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag: number, content: Uint8Array): Uint8Array {
  return concatBytes([new Uint8Array([tag]), derLength(content.length), content]);
}

function derSequence(content: Uint8Array): Uint8Array {
  return derTlv(0x30, content);
}

function derSet(content: Uint8Array): Uint8Array {
  return derTlv(0x31, content);
}

function derOid(arcs: number[]): Uint8Array {
  const content: number[] = [arcs[0] * 40 + arcs[1]];
  for (const arc of arcs.slice(2)) {
    const encoded: number[] = [arc & 0x7f];
    let remaining = arc >> 7;
    while (remaining > 0) {
      encoded.unshift(0x80 | (remaining & 0x7f));
      remaining >>= 7;
    }
    content.push(...encoded);
  }
  return derTlv(0x06, new Uint8Array(content));
}

const oidSha256WithRsaEncryption = [1, 2, 840, 113549, 1, 1, 11];
const oidCommonName = [2, 5, 4, 3];
const oidKeyUsage = [2, 5, 29, 15];
const oidExtKeyUsage = [2, 5, 29, 37];
const oidCodeSigning = [1, 3, 6, 1, 5, 5, 7, 3, 3];

function derAlgorithmIdentifier(): Uint8Array {
  // Go emits NULL parameters for sha256WithRSAEncryption.
  return derSequence(
    concatBytes([derOid(oidSha256WithRsaEncryption), new Uint8Array([0x05, 0x00])]),
  );
}

function derSerial(serialNumber: bigint): Uint8Array {
  if (serialNumber <= 0n) {
    throw new PortError("x509: serial number must be positive");
  }
  const magnitude: number[] = [];
  let remaining = serialNumber;
  while (remaining > 0n) {
    magnitude.unshift(Number(remaining & 0xffn));
    remaining >>= 8n;
  }
  if (magnitude.length > 20) {
    throw new PortError("x509: serial number must be no more than 20 octets");
  }
  if ((magnitude[0] & 0x80) !== 0) magnitude.unshift(0);
  return derTlv(0x02, new Uint8Array(magnitude));
}

function derName(commonName: string): Uint8Array {
  if (commonName === "") return derSequence(new Uint8Array(0));
  // Go's asn1 marshaling of a pkix AttributeTypeAndValue string picks
  // PrintableString when every character is in its set, UTF8String
  // otherwise (CN=app encodes as 13 03 617070, not UTF8String).
  const printable = /^[A-Za-z0-9 '()+,\-./:=?]*$/.test(commonName);
  const attribute = derSequence(
    concatBytes([
      derOid(oidCommonName),
      derTlv(printable ? 0x13 : 0x0c, utf8Bytes(commonName)),
    ]),
  );
  return derSequence(derSet(attribute));
}

interface CivilDateTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

// Days-from-civil inverse (Howard Hinnant's algorithm), proleptic
// Gregorian, valid for negative day counts.
function civilFromDays(days: number): { year: number; month: number; day: number } {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) /
      365,
  );
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  return { year: month <= 2 ? y + 1 : y, month, day };
}

function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const mp = month > 2 ? month - 3 : month + 9;
  const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

const nsPerSecond = 1_000_000_000n;

function civilFromNs(ns: bigint): CivilDateTime {
  // Floor to the whole second containing the instant (Go marshals
  // whole seconds; for negative instants that is the second below).
  let seconds = ns / nsPerSecond;
  if (ns % nsPerSecond !== 0n && ns < 0n) seconds -= 1n;
  const days = Number(seconds / 86400n) - (seconds % 86400n < 0n ? 1 : 0);
  const secondOfDay = Number(seconds - BigInt(days) * 86400n);
  const { year, month, day } = civilFromDays(days);
  return {
    year,
    month,
    day,
    hour: Math.floor(secondOfDay / 3600),
    minute: Math.floor((secondOfDay % 3600) / 60),
    second: secondOfDay % 60,
  };
}

function nsFromCivil(civil: CivilDateTime): bigint {
  const days = daysFromCivil(civil.year, civil.month, civil.day);
  const seconds =
    BigInt(days) * 86400n +
    BigInt(civil.hour * 3600 + civil.minute * 60 + civil.second);
  return seconds * nsPerSecond;
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

function derTime(ns: bigint): Uint8Array {
  const civil = civilFromNs(ns);
  const rest =
    pad(civil.month, 2) +
    pad(civil.day, 2) +
    pad(civil.hour, 2) +
    pad(civil.minute, 2) +
    pad(civil.second, 2) +
    "Z";
  // Go x509: UTCTime for years in [1950, 2049], GeneralizedTime else.
  if (civil.year >= 1950 && civil.year <= 2049) {
    return derTlv(0x17, utf8Bytes(pad(civil.year % 100, 2) + rest));
  }
  return derTlv(0x18, utf8Bytes(pad(civil.year, 4) + rest));
}

function derExtension(oid: number[], value: Uint8Array): Uint8Array {
  return derSequence(
    concatBytes([
      derOid(oid),
      derTlv(0x01, new Uint8Array([0xff])), // critical TRUE
      derTlv(0x04, value),
    ]),
  );
}

function derExtensions(): Uint8Array {
  // keyUsage: BIT STRING with only digitalSignature (bit 0) set,
  // exactly Go's asn1.Marshal of BitString{Bytes:{0x80}, BitLength:1}.
  const keyUsageValue = new Uint8Array([0x03, 0x02, 0x07, 0x80]);
  const extKeyUsageValue = derSequence(derOid(oidCodeSigning));
  const extensions = derSequence(
    concatBytes([
      derExtension(oidKeyUsage, keyUsageValue),
      derExtension(oidExtKeyUsage, extKeyUsageValue),
    ]),
  );
  // [3] EXPLICIT
  return derTlv(0xa3, extensions);
}

export async function createSelfSignedCertificate(
  template: SelfSignedCertificateTemplate,
  privateKey: CryptoKey,
): Promise<Uint8Array> {
  const name = derName(template.commonName);
  const tbs = derSequence(
    concatBytes([
      derTlv(0xa0, derTlv(0x02, new Uint8Array([2]))), // [0] EXPLICIT v3
      derSerial(template.serialNumber),
      derAlgorithmIdentifier(),
      name,
      derSequence(
        concatBytes([derTime(template.notBeforeNs), derTime(template.notAfterNs)]),
      ),
      name,
      template.publicKeySpkiDer,
      derExtensions(),
    ]),
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "RSASSA-PKCS1-v1_5" },
      privateKey,
      tbs as BufferSource,
    ),
  );
  return derSequence(
    concatBytes([
      tbs,
      derAlgorithmIdentifier(),
      derTlv(0x03, concatBytes([new Uint8Array([0]), signature])),
    ]),
  );
}

// --- DER parsing (template shape and Go-minted equivalents) ---

interface DerNode {
  tag: number;
  content: Uint8Array;
  raw: Uint8Array;
  children: DerNode[] | null;
}

function malformed(detail: string): PortError {
  return new PortError(`x509: malformed certificate: ${detail}`);
}

function readNode(bytes: Uint8Array, offset: number): { node: DerNode; next: number } {
  if (offset + 2 > bytes.length) throw malformed("truncated element");
  const tag = bytes[offset];
  if ((tag & 0x1f) === 0x1f) throw malformed("multi-byte tags are not supported");
  let cursor = offset + 1;
  const firstLength = bytes[cursor++];
  let length: number;
  if (firstLength < 0x80) {
    length = firstLength;
  } else {
    const lengthBytes = firstLength & 0x7f;
    if (lengthBytes === 0) throw malformed("indefinite length is not DER");
    if (lengthBytes > 4) throw malformed("length uses too many octets");
    if (cursor + lengthBytes > bytes.length) throw malformed("truncated length");
    if (bytes[cursor] === 0) throw malformed("non-minimal length encoding");
    length = 0;
    for (let i = 0; i < lengthBytes; i++) {
      length = length * 256 + bytes[cursor++];
    }
    if (length < 0x80) throw malformed("non-minimal length encoding");
  }
  if (cursor + length > bytes.length) throw malformed("truncated element content");
  const content = bytes.subarray(cursor, cursor + length);
  const raw = bytes.subarray(offset, cursor + length);
  const constructed = (tag & 0x20) !== 0;
  let children: DerNode[] | null = null;
  if (constructed) {
    children = [];
    let childOffset = 0;
    while (childOffset < content.length) {
      const { node, next } = readNode(content, childOffset);
      children.push(node);
      childOffset = next;
    }
  }
  return { node: { tag, content, raw, children }, next: cursor + length };
}

function expectChildren(node: DerNode, tag: number, what: string): DerNode[] {
  if (node.tag !== tag || node.children === null) {
    throw malformed(`expected ${what}`);
  }
  return node.children;
}

function parseOid(content: Uint8Array): string {
  if (content.length === 0) throw malformed("empty OID");
  const arcs: number[] = [Math.floor(content[0] / 40), content[0] % 40];
  if (arcs[0] > 2) {
    arcs[1] += (arcs[0] - 2) * 40;
    arcs[0] = 2;
  }
  let value = 0;
  let inArc = false;
  for (let i = 1; i < content.length; i++) {
    value = value * 128 + (content[i] & 0x7f);
    inArc = true;
    if ((content[i] & 0x80) === 0) {
      arcs.push(value);
      value = 0;
      inArc = false;
    }
  }
  if (inArc) throw malformed("truncated OID arc");
  return arcs.join(".");
}

function parseSerial(node: DerNode): bigint {
  if (node.tag !== 0x02 || node.content.length === 0) {
    throw malformed("expected serial INTEGER");
  }
  if ((node.content[0] & 0x80) !== 0) {
    throw malformed("negative serial number");
  }
  let serial = 0n;
  for (const byte of node.content) {
    serial = (serial << 8n) | BigInt(byte);
  }
  return serial;
}

function decodeDirectoryString(node: DerNode): string {
  switch (node.tag) {
    case 0x0c: // UTF8String
      return stringFromUtf8(node.content);
    case 0x13: // PrintableString
    case 0x16: // IA5String
    case 0x14: // T61String (read as Latin-1 bytes; Go maps its table)
      return [...node.content].map((b) => String.fromCharCode(b)).join("");
    case 0x1e: { // BMPString, UTF-16BE
      let out = "";
      for (let i = 0; i + 1 < node.content.length; i += 2) {
        out += String.fromCharCode((node.content[i] << 8) | node.content[i + 1]);
      }
      return out;
    }
    default:
      throw malformed("unsupported directory string type");
  }
}

function parseNameCommonName(node: DerNode): string | null {
  const rdns = expectChildren(node, 0x30, "Name SEQUENCE");
  for (const rdn of rdns) {
    const attributes = expectChildren(rdn, 0x31, "RDN SET");
    for (const attribute of attributes) {
      const parts = expectChildren(attribute, 0x30, "AttributeTypeAndValue SEQUENCE");
      if (parts.length !== 2 || parts[0].tag !== 0x06) {
        throw malformed("malformed AttributeTypeAndValue");
      }
      if (parseOid(parts[0].content) === "2.5.4.3") {
        return decodeDirectoryString(parts[1]);
      }
    }
  }
  return null;
}

function parseTime(node: DerNode): bigint {
  const text = [...node.content].map((b) => String.fromCharCode(b)).join("");
  let year: number;
  let rest: string;
  if (node.tag === 0x17) {
    // UTCTime YYMMDDHHMMSSZ (fraction/offset forms rejected: Go
    // CreateCertificate only emits the Z form, and ParseCertificate
    // offsets are out of this template's shape).
    if (!/^\d{12}Z$/.test(text)) throw malformed("unsupported UTCTime form");
    const yy = Number(text.slice(0, 2));
    year = yy >= 50 ? 1900 + yy : 2000 + yy;
    rest = text.slice(2, 12);
  } else if (node.tag === 0x18) {
    if (!/^\d{14}Z$/.test(text)) throw malformed("unsupported GeneralizedTime form");
    year = Number(text.slice(0, 4));
    rest = text.slice(4, 14);
  } else {
    throw malformed("expected UTCTime or GeneralizedTime");
  }
  return nsFromCivil({
    year,
    month: Number(rest.slice(0, 2)),
    day: Number(rest.slice(2, 4)),
    hour: Number(rest.slice(4, 6)),
    minute: Number(rest.slice(6, 8)),
    second: Number(rest.slice(8, 10)),
  });
}

export function parseCertificate(der: Uint8Array): ParsedCertificate {
  const { node: certificate, next } = readNode(der, 0);
  if (next !== der.length) throw malformed("trailing data after certificate");
  const parts = expectChildren(certificate, 0x30, "Certificate SEQUENCE");
  if (parts.length !== 3) throw malformed("certificate must have three elements");
  const [tbs, algorithm, signatureBits] = parts;

  const algorithmParts = expectChildren(algorithm, 0x30, "AlgorithmIdentifier SEQUENCE");
  if (algorithmParts.length === 0 || algorithmParts[0].tag !== 0x06) {
    throw malformed("missing signature algorithm OID");
  }
  const signatureAlgorithmOid = parseOid(algorithmParts[0].content);

  if (signatureBits.tag !== 0x03 || signatureBits.content.length === 0) {
    throw malformed("expected signature BIT STRING");
  }
  if (signatureBits.content[0] !== 0) {
    throw malformed("signature BIT STRING has unused bits");
  }
  const signature = signatureBits.content.subarray(1);

  const fields = expectChildren(tbs, 0x30, "TBSCertificate SEQUENCE");
  let index = 0;
  let version = 1;
  if (fields.length > 0 && fields[0].tag === 0xa0) {
    const versionChildren = fields[0].children;
    if (
      versionChildren === null ||
      versionChildren.length !== 1 ||
      versionChildren[0].tag !== 0x02 ||
      versionChildren[0].content.length !== 1
    ) {
      throw malformed("malformed version");
    }
    version = versionChildren[0].content[0] + 1;
    index = 1;
  }
  // serial, signature, issuer, validity, subject, spki, then optional
  // [1]/[2] unique identifiers and [3] extensions.
  if (fields.length < index + 6) throw malformed("TBSCertificate has too few fields");
  const serialNumber = parseSerial(fields[index]);
  const issuerCommonName = parseNameCommonName(fields[index + 2]);
  const validity = expectChildren(fields[index + 3], 0x30, "validity SEQUENCE");
  if (validity.length !== 2) throw malformed("validity must have two times");
  const notBeforeNs = parseTime(validity[0]);
  const notAfterNs = parseTime(validity[1]);
  const subjectCommonName = parseNameCommonName(fields[index + 4]);
  const publicKeySpkiDer = fields[index + 5].raw;

  const extensions: CertificateExtension[] = [];
  for (let i = index + 6; i < fields.length; i++) {
    if (fields[i].tag !== 0xa3) continue;
    const wrapper = fields[i].children;
    if (wrapper === null || wrapper.length !== 1) {
      throw malformed("malformed extensions wrapper");
    }
    const extensionNodes = expectChildren(wrapper[0], 0x30, "extensions SEQUENCE");
    for (const extensionNode of extensionNodes) {
      const extParts = expectChildren(extensionNode, 0x30, "Extension SEQUENCE");
      if (extParts.length < 2 || extParts[0].tag !== 0x06) {
        throw malformed("malformed extension");
      }
      let critical = false;
      let valueNode: DerNode;
      if (extParts.length === 3) {
        if (extParts[1].tag !== 0x01 || extParts[1].content.length !== 1) {
          throw malformed("malformed extension critical flag");
        }
        critical = extParts[1].content[0] !== 0;
        valueNode = extParts[2];
      } else if (extParts.length === 2) {
        valueNode = extParts[1];
      } else {
        throw malformed("malformed extension");
      }
      if (valueNode.tag !== 0x04) throw malformed("extension value must be OCTET STRING");
      extensions.push({
        oid: parseOid(extParts[0].content),
        critical,
        value: valueNode.content,
      });
    }
  }

  return {
    version,
    serialNumber,
    signatureAlgorithmOid,
    issuerCommonName,
    subjectCommonName,
    notBeforeNs,
    notAfterNs,
    publicKeySpkiDer,
    extensions,
    rawTbsCertificate: tbs.raw,
    signature,
  };
}
