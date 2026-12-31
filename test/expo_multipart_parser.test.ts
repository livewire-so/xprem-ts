import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  AppConfig, KeysConfig, keysModeEnvironment, resetAppsForTest, setAppsForTest,
} from "../config/apps.ts";
import { signRSASHA256 } from "../internal/crypto/crypto.ts";
import { base64StdEncode } from "../internal/gostd/encoding_base64.ts";
import { utf8Bytes } from "../internal/gostd/strings.ts";
import { PortError } from "../internal/types/errors.ts";
import {
  isMultipartPartWithName, parseMultipartMixedResponse, validateSignatureHeader,
} from "./expo_multipart_parser.ts";

test("quoted delimiter, preamble, repeated headers and disposition parameters", () => {
  const manifest = '{"note":"π --expo:42"}\r\n--expo:42suffix\r\n';
  const body = [
    "Ignore the preamble",
    "--expo:42 \t",
    'Content-Disposition: FORM-DATA; Name="manifest"; filename="one;two.json"',
    "content-type: application/json",
    "X-Trace: one",
    "x-TRACE: two",
    "\tcontinued",
    "",
    manifest,
    "--expo:42",
    "Content-Disposition: inline; name*=UTF-8''ext%65nsions",
    "Content-Disposition: ignored; name=second",
    "",
    "{}",
    "--expo:42--",
    "Ignore the epilogue",
  ].join("\r\n");
  const parts = parseMultipartMixedResponse('Multipart/Mixed; Boundary="expo:42"', utf8Bytes(body));
  assert.ok(parts);
  assert.equal(parts.length, 2);
  assert.deepEqual(parts[0], {
    body: utf8Bytes(manifest),
    headers: new Map([
      ["Content-Disposition", 'FORM-DATA; Name="manifest"; filename="one;two.json"'],
      ["Content-Type", "application/json"],
      ["X-Trace", "one, two continued"],
    ]),
    name: "manifest",
    disposition: "form-data",
    parameters: new Map([["name", "manifest"], ["filename", "one;two.json"]]),
  });
  assert.equal(isMultipartPartWithName(parts[0], "manifest"), true);
  assert.equal(isMultipartPartWithName(parts[0], "Manifest"), false);
  assert.deepEqual(parts[1], {
    body: utf8Bytes("{}"),
    headers: new Map([
      ["Content-Disposition", "inline; name*=UTF-8''ext%65nsions, ignored; name=second"],
    ]),
    name: "extensions",
    disposition: "inline",
    parameters: new Map([["name", "extensions"]]),
  });
});

test("Go nil parts and nil error, including an immediate closing delimiter", () => {
  for (const type of ["application/json", "multipart/mixed", "multipart/mixed; boundary=a"]) {
    assert.equal(parseMultipartMixedResponse(type, utf8Bytes("--a--")), null);
  }
});

test("LF-only multipart, empty body, missing or invalid disposition and quoted-printable", () => {
  const parts = parseMultipartMixedResponse("multipart/related; boundary=a", utf8Bytes(
    "--a\n\n\n--a\nContent-Disposition: inline; name\n" +
    "Content-Transfer-Encoding: Quoted-Printable\n\n=FF=00=\n=41\n--a--",
  ));
  assert.ok(parts);
  assert.equal(parts.length, 2);
  assert.equal(parts[0].body.length, 0);
  assert.equal(parts[0].parameters, null);
  assert.equal(parts[0].disposition, "");
  assert.equal(parts[1].name, "");
  assert.equal(parts[1].disposition, "inline");
  assert.equal(parts[1].parameters, null);
  assert.equal(parts[1].headers.has("Content-Transfer-Encoding"), false);
  assert.deepEqual(parts[1].body, new Uint8Array([255, 0, 65]));
});

test("malformed media types, headers and incomplete multipart fail", () => {
  const type = "multipart/mixed; boundary=a";
  for (const [header, body, message] of [
    ["multipart/mixed; boundary", "", "mime: invalid media parameter"],
    [type + "; boundary=b", "", "mime: duplicate parameter name"],
    ['multipart/mixed; boundary=""', "", "multipart: boundary is empty"],
    [type, "not a delimiter", "multipart: NextPart: EOF"],
    [type, "--a\r\ninvalid\r\n\r\n--a--", "malformed MIME header line: invalid"],
    [type, "--a\r\n\r\nincomplete", "unexpected EOF"],
  ]) {
    assert.throws(() => parseMultipartMixedResponse(header, utf8Bytes(body)),
      (err: unknown) => err instanceof PortError && err.message === message);
  }
});

test("verify the exact manifest bytes with the configured app's main SPKI key", async t => {
  const privateKey = readFileSync(new URL("./keys/private-key-test.pem", import.meta.url), "utf8");
  const publicKey = readFileSync(new URL("./keys/public-key-test.pem", import.meta.url), "utf8");
  const appId = "test-app-id";
  const app = (id: string, pem: string) => new AppConfig({
    id, keys: new KeysConfig({ mode: keysModeEnvironment, publicB64: base64StdEncode(utf8Bytes(pem)) }),
  });
  t.after(resetAppsForTest);
  setAppsForTest([app(appId, publicKey), app("bad-key", "invalid")]);

  const text = '{"note":"☀️"}\r\n';
  const sig = await signRSASHA256(utf8Bytes(text), privateKey);
  const header = `sig="${sig}", keyid="main"`;
  const parts = parseMultipartMixedResponse("multipart/mixed; boundary=a", utf8Bytes(
    `--a\r\nExpo-Signature: ${header}\r\n\r\n${text}\r\n--a--`,
  ));
  assert.ok(parts);
  const part = parts[0];
  assert.equal(await validateSignatureHeader(appId, part.headers.get("Expo-Signature") ?? "", part.body), true);
  assert.equal(await validateSignatureHeader(appId, sig + ",main", text), true);
  for (const invalid of [
    sig, header + ",extra", header.replace("main", "rotated"),
    header.replace(", ", ","), 'sig="!", keyid="main"', 'sig="AAAA", keyid="main"',
  ]) {
    assert.equal(await validateSignatureHeader(appId, invalid, text), false);
  }
  assert.equal(await validateSignatureHeader("missing", header, text), false);
  assert.equal(await validateSignatureHeader("bad-key", header, text), false);
  assert.equal(await validateSignatureHeader(appId, header, "\ud800"), false);
  const pending = validateSignatureHeader(appId, header, part.body);
  part.body[0] ^= 1;
  assert.equal(await pending, true);
  assert.equal(await validateSignatureHeader(appId, header, part.body), false);
});
