// Golden vectors for the generated apps.marshal.ts pairs, derived
// by running the Go originals (encoding/json over config).

import assert from "node:assert/strict";
import { test } from "node:test";
import { utf8Bytes } from "../internal/gostd/strings.ts";
import {
  AppConfig,
  AppDescriptor,
  KeysConfig,
  SigningKey,
  keysModeEnvironment,
  keysModeLocal,
} from "./apps.ts";
import {
  decodeAppConfig,
  marshalAppConfig,
  marshalAppDescriptor,
} from "./apps.marshal.ts";

test("AppConfig marshal: omitempty, Duration createTime count", () => {
  assert.equal(
    marshalAppConfig(new AppConfig({
      id: "app",
      keys: new KeysConfig({ mode: keysModeLocal, publicPath: "pub.pem" }),
      createdAt: 123n,
    })),
    '{"id":"app","keys":{"mode":"local","publicPath":"pub.pem"},"createTime":123}',
  );
  assert.equal(
    marshalAppDescriptor(new AppDescriptor({ id: "app" })),
    '{"id":"app"}',
  );
});

test("AppConfig marshal: signing-keys map sorts keys, bigint exact", () => {
  assert.equal(
    marshalAppConfig(new AppConfig({
      id: "app",
      additionalSigningKeys: new Map([
        ["k2", new SigningKey({
          keys: new KeysConfig({
            mode: keysModeEnvironment,
            publicB64: "AA==",
          }),
          createdAt: 9007199254740993n,
        })],
        ["k10", new SigningKey()],
      ]),
    })),
    '{"id":"app","keys":{"mode":""},"additionalSigningKeys":{"k10":{"keys":{"mode":""},"createdAt":0},"k2":{"keys":{"mode":"environment","publicB64":"AA=="},"createdAt":9007199254740993}}}',
  );
});

test("AppConfig decode: createTime and nested map values are bigint", () => {
  const app = decodeAppConfig(utf8Bytes(
    '{"id":"a","createTime":9007199254740993,"additionalSigningKeys":{"k":{"createdAt":5}}}',
  ));
  assert.equal(app.id, "a");
  assert.equal(app.createdAt, 9007199254740993n);
  assert.equal(app.additionalSigningKeys?.get("k")?.createdAt, 5n);
  // Nil map stays nil (distinct from empty) for omitempty.
  assert.equal(decodeAppConfig(utf8Bytes('{"id":"a"}')).additionalSigningKeys, null);
});
