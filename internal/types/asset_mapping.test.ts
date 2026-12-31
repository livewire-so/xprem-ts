// Port of internal/types/asset_mapping_test.go, same cases.

import assert from "node:assert/strict";
import { test } from "node:test";
import { stringFromUtf8 } from "../gostd/strings.ts";
import { ShapedAsset, UpdateAssetMapping } from "./types.ts";

test("UpdateAssetMapping scan/value round trip", () => {
  const original = new UpdateAssetMapping({
    launchAsset: new ShapedAsset({
      hash: "h",
      key: "k",
      fileExtension: ".hbc",
      contentType: "application/javascript",
    }),
    assets: [new ShapedAsset({
      hash: "a",
      key: "b",
      fileExtension: ".png",
      contentType: "image/png",
    })],
  });
  const raw = original.value();
  assert.equal(
    stringFromUtf8(raw),
    '{"launchAsset":{"hash":"h","key":"k","fileExtension":".hbc","contentType":"application/javascript"},"assets":[{"hash":"a","key":"b","fileExtension":".png","contentType":"image/png"}]}',
  );

  const scanned = new UpdateAssetMapping();
  scanned.scan(raw);
  assert.deepEqual(scanned, original);

  const empty = new UpdateAssetMapping();
  empty.scan(null);
  assert.deepEqual(empty, new UpdateAssetMapping());

  // String source scans too; other types name the Go type.
  const fromString = new UpdateAssetMapping();
  fromString.scan(stringFromUtf8(raw));
  assert.deepEqual(fromString, original);
  assert.throws(
    () => empty.scan(42),
    /cannot scan int into UpdateAssetMapping/,
  );
});
