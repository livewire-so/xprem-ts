import { test } from "node:test";
import assert from "node:assert/strict";
import { UpdateAssetMapping, ShapedAsset } from "../src/internal/types/types.ts";

test("TestUpdateAssetMappingScanValue", () => {
  const original = new UpdateAssetMapping({
    launchAsset: new ShapedAsset({ hash: "h", key: "k", fileExtension: ".hbc", contentType: "application/javascript" }),
    assets: [new ShapedAsset({ hash: "a", key: "b", fileExtension: ".png", contentType: "image/png" })],
  });
  const raw = original.value();

  const scanned = new UpdateAssetMapping();
  scanned.scan(raw);
  assert.deepStrictEqual(scanned, original);

  const empty = new UpdateAssetMapping();
  empty.scan(null);
  assert.deepStrictEqual(empty, new UpdateAssetMapping());
});
