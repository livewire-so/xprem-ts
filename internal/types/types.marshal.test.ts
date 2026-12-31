// Golden vectors for the generated types.marshal.ts pairs, derived
// by running the Go originals (encoding/json over internal/types)
// and embedding the exact bytes. Regenerate expectations from Go,
// never from the TS output.

import assert from "node:assert/strict";
import { test } from "node:test";
import { utf8Bytes } from "../gostd/strings.ts";
import {
  Auth,
  BucketFile,
  BundlePatch,
  ChannelMapping,
  ExtraManifestData,
  ManifestAsset,
  PlatformMetadata,
  PublishGroupsPage,
  ShapedAsset,
  SourcemapIndex,
  Update,
  UpdateAssetMapping,
  UpdateFeedItem,
  UpdateFeedPage,
  UpdateItem,
  UpdateManifest,
  UpdateWithRollout,
  UpdatesPage,
  parsePlatform,
  platformAndroid,
  platformIos,
} from "./types.ts";
import {
  decodeUpdateItem,
  decodeUpdateManifest,
  decodeUpdatesPage,
  marshalAuth,
  marshalBucketFile,
  marshalBundlePatch,
  marshalChannelMapping,
  marshalExtraManifestData,
  marshalPublishGroupsPage,
  marshalSourcemapIndex,
  marshalUpdate,
  marshalUpdateAssetMapping,
  marshalUpdateFeedItem,
  marshalUpdateFeedPage,
  marshalUpdateItem,
  marshalUpdateManifest,
  marshalUpdateWithRollout,
} from "./types.marshal.ts";

test("parsePlatform accepts exactly ios/android", () => {
  assert.equal(parsePlatform("ios"), platformIos);
  assert.equal(parsePlatform("android"), platformAndroid);
  assert.throws(() => parsePlatform("web"), /invalid platform "web"/);
  assert.throws(() => parsePlatform(""), /invalid platform ""/);
});

test("UpdateItem marshal: omitempty nil pointers and empty message drop", () => {
  assert.equal(
    marshalUpdateItem(new UpdateItem({
      updateUUID: "u",
      updateId: "1",
      createdAt: "c",
      commitHash: "h",
      platform: platformIos,
    })),
    '{"updateUUID":"u","updateId":"1","createdAt":"c","commitHash":"h","platform":"ios"}',
  );
  // Non-nil pointers to zero values stay; HTML escaping is on.
  assert.equal(
    marshalUpdateItem(new UpdateItem({
      updateUUID: "u",
      updateId: "1",
      createdAt: "c",
      commitHash: "h",
      platform: platformAndroid,
      message: "m<>&",
      rolloutPercentage: 0n,
      controlUpdateId: "",
      publishGroup: "g",
    })),
    '{"updateUUID":"u","updateId":"1","createdAt":"c","commitHash":"h","platform":"android","message":"m\\u003c\\u003e\\u0026","rolloutPercentage":0,"controlUpdateId":"","publishGroup":"g"}',
  );
});

test("UpdateFeedItem marshal: embedded fields flatten, json:- fields drop", () => {
  const item = new UpdateFeedItem({
    branch: "main",
    runtimeVersion: "1.0",
    branchId: 7n,
    feedCreatedAt: 0n,
  });
  item.updateId = "42";
  assert.equal(
    marshalUpdateFeedItem(item),
    '{"updateUUID":"","updateId":"42","createdAt":"","commitHash":"","platform":"","branch":"main","runtimeVersion":"1.0"}',
  );
});

test("nil vs empty slices and pointer nextCursor", () => {
  assert.equal(marshalUpdateFeedPage(new UpdateFeedPage()), '{"items":null}');
  assert.equal(
    marshalUpdateFeedPage(new UpdateFeedPage({ items: [], nextCursor: "n" })),
    '{"items":[],"nextCursor":"n"}',
  );
  assert.equal(
    marshalPublishGroupsPage(new PublishGroupsPage()),
    '{"items":null,"nextCursor":null}',
  );
});

test("UpdateManifest marshal: RawMessage compaction, nil raw is null", () => {
  assert.equal(
    marshalUpdateManifest(new UpdateManifest({
      id: "i",
      createdAt: "c",
      runTimeVersion: "1",
      metadata: utf8Bytes(' { "a" : "<b>" } '),
      assets: [],
      launchAsset: new ManifestAsset({ hash: "h" }),
      extra: new ExtraManifestData({
        expoClient: utf8Bytes('{"name":"app"}'),
        branch: "main",
      }),
    })),
    '{"id":"i","createdAt":"c","runtimeVersion":"1","metadata":{"a":"\\u003cb\\u003e"},"assets":[],"launchAsset":{"hash":"h","key":"","fileExtension":"","contentType":"","url":""},"extra":{"expoClient":{"name":"app"},"branch":"main"}}',
  );
  assert.equal(
    marshalUpdateManifest(new UpdateManifest()),
    '{"id":"","createdAt":"","runtimeVersion":"","metadata":null,"assets":null,"launchAsset":{"hash":"","key":"","fileExtension":"","contentType":"","url":""},"extra":{"expoClient":null,"branch":""}}',
  );
  // Empty non-nil RawMessage is a marshal error, not null.
  assert.throws(
    () => marshalExtraManifestData(new ExtraManifestData({
      expoClient: new Uint8Array(0),
      branch: "main",
    })),
    /error calling MarshalJSON for type json\.RawMessage: unexpected end/,
  );
});

test("Update marshal: Duration is the raw nanosecond count", () => {
  assert.equal(
    marshalUpdate(new Update({
      appId: "a",
      branch: "b",
      runtimeVersion: "1",
      updateId: "2",
      createdAt: 1500000000n,
    })),
    '{"appId":"a","branch":"b","runtimeVersion":"1","updateId":"2","createdAt":1500000000}',
  );
  assert.equal(
    marshalUpdateWithRollout(new UpdateWithRollout({
      appId: "a",
      createdAt: 5n,
      rolloutPercentage: 25n,
      control: new Update({ appId: "a", updateId: "9" }),
    })),
    '{"appId":"a","branch":"","runtimeVersion":"","updateId":"","createdAt":5,"rolloutPercentage":25,"control":{"appId":"a","branch":"","runtimeVersion":"","updateId":"9","createdAt":0}}',
  );
});

test("pointer fields without omitempty marshal as null", () => {
  assert.equal(
    marshalChannelMapping(new ChannelMapping({
      releaseChannelName: "prod",
      releaseChannelId: "1",
    })),
    '{"releaseChannelName":"prod","releaseChannelId":"1","branchName":null,"branchId":null,"createdAt":null}',
  );
});

test("bigint fields keep exact digits past 2^53", () => {
  assert.equal(
    marshalBundlePatch(new BundlePatch({
      targetUpdateId: "1",
      status: "stored",
      patchSize: 9007199254740993n,
    })),
    '{"targetUpdateId":"1","targetUpdateUUID":"","sourceUpdateId":"","sourceUpdateUUID":"","sourceCommitHash":"","sourceCreatedAt":"","status":"stored","patchSize":9007199254740993,"attempts":0,"updatedAt":""}',
  );
  assert.equal(
    marshalSourcemapIndex(new SourcemapIndex({
      hash: "h",
      status: "stored",
      attempts: 2n,
      updatedAt: "t",
    })),
    '{"hash":"h","status":"stored","attempts":2,"updatedAt":"t"}',
  );
});

test("Auth and BucketFile marshal under Go field names (no tags)", () => {
  assert.equal(marshalAuth(new Auth()), '{"Token":null,"SessionSecret":null}');
  assert.equal(
    marshalAuth(new Auth({ token: "tok" })),
    '{"Token":"tok","SessionSecret":null}',
  );
  // The helpers/auth shape: plain objects are assignable to Auth.
  const plain: Auth = { token: "tok", sessionSecret: null };
  assert.equal(marshalAuth(plain), '{"Token":"tok","SessionSecret":null}');
  // An undefined credential is unset: it must not overwrite the
  // null default, in the constructor or a plain object.
  assert.equal(
    marshalAuth(new Auth({ token: undefined, sessionSecret: "s" })),
    '{"Token":null,"SessionSecret":"s"}',
  );
  const plainUndef = { token: undefined, sessionSecret: null } as unknown as Auth;
  assert.equal(marshalAuth(plainUndef), '{"Token":null,"SessionSecret":null}');
  assert.equal(
    marshalBucketFile(new BucketFile()),
    '{"Reader":null,"CreatedAt":"0001-01-01T00:00:00Z"}',
  );
});

test("UpdateAssetMapping marshal matches the Go Value bytes", () => {
  assert.equal(
    marshalUpdateAssetMapping(new UpdateAssetMapping({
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
    })),
    '{"launchAsset":{"hash":"h","key":"k","fileExtension":".hbc","contentType":"application/javascript"},"assets":[{"hash":"a","key":"b","fileExtension":".png","contentType":"image/png"}]}',
  );
});

test("decode: case-insensitive fallback, exact wins, null is a no-op", () => {
  const item = decodeUpdateItem(utf8Bytes(
    '{"updateId":"1","UPDATEID":"2","message":null,"rolloutPercentage":null}',
  ));
  // Exact key first, then the folded duplicate overwrites (Go order).
  assert.equal(item.updateId, "2");
  assert.equal(item.message, "");
  assert.equal(item.rolloutPercentage, null);
});

test("decode: slice backing reuse merges struct elements", () => {
  const page = decodeUpdatesPage(utf8Bytes(
    '{"items":[{"updateId":"1","message":"m"},{"updateId":"2"}]}',
  ));
  assert.equal(page.items?.[0].message, "m");
  assert.equal(page.items?.[1].message, "");
  decodeUpdatesPage(utf8Bytes('{"items":[{"updateId":"3"}]}'), page);
  assert.equal(page.items?.length, 1);
  assert.equal(page.items?.[0].updateId, "3");
  // The refilled element reuses the backing struct: message survives.
  assert.equal(page.items?.[0].message, "m");
});

test("decode: RawMessage keeps exact bytes, null becomes the bytes null", () => {
  const manifest = decodeUpdateManifest(utf8Bytes(
    '{"metadata":{"x":1},"extra":{"expoClient":null,"branch":"b"}}',
  ));
  assert.deepEqual(manifest.metadata, utf8Bytes('{"x":1}'));
  assert.deepEqual(manifest.extra.expoClient, utf8Bytes("null"));
  assert.equal(manifest.extra.branch, "b");
});

test("PlatformMetadata zero value: nil assets", () => {
  assert.equal(new PlatformMetadata().assets, null);
  const page = new UpdatesPage();
  assert.equal(page.items, null);
  assert.equal(page.nextCursor, null);
});
