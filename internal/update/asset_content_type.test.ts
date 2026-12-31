// Port of internal/update/asset_content_type_test.go, plus the
// builtin-table and host-database golden rows.

import assert from "node:assert/strict";
import test from "node:test";

import { assetContentType } from "./asset_content_type.ts";

// The manifest and the asset route once computed this apart and had drifted into
// exactly each other's answers: the bundle was announced with no type at all, and
// every image and font was announced as JavaScript.
test("assetContentType", () => {
  const cases: Array<{
    name: string;
    ext: string;
    isLaunchAsset: boolean;
    want: string;
  }> = [
    { name: "the launch asset is the JS bundle", ext: "", isLaunchAsset: true, want: "application/javascript" },
    { name: "the launch asset ignores any extension it carries", ext: "bundle", isLaunchAsset: true, want: "application/javascript" },
    { name: "png", ext: "png", isLaunchAsset: false, want: "image/png" },
    { name: "ttf", ext: "ttf", isLaunchAsset: false, want: "font/ttf" },
    { name: "otf", ext: "otf", isLaunchAsset: false, want: "font/otf" },
    // The two call sites spell the extension differently; neither may lose.
    { name: "a leading dot is tolerated", ext: ".png", isLaunchAsset: false, want: "image/png" },
    { name: "case is folded", ext: "PNG", isLaunchAsset: false, want: "image/png" },
    { name: "woff2", ext: "woff2", isLaunchAsset: false, want: "font/woff2" },
    { name: "js", ext: "js", isLaunchAsset: false, want: "text/javascript; charset=utf-8" },
    { name: "json", ext: "json", isLaunchAsset: false, want: "application/json" },
    { name: "svg", ext: "svg", isLaunchAsset: false, want: "image/svg+xml" },
    { name: "mp4", ext: "mp4", isLaunchAsset: false, want: "video/mp4" },
    { name: "webm keeps Go's builtin audio type", ext: "webm", isLaunchAsset: false, want: "audio/webm" },
    // An empty type would go on the wire as an empty Content-Type header.
    { name: "an unknown extension still names something", ext: "wat", isLaunchAsset: false, want: "application/octet-stream" },
    { name: "no extension still names something", ext: "", isLaunchAsset: false, want: "application/octet-stream" },
    { name: "a bare dot still names something", ext: ".", isLaunchAsset: false, want: "application/octet-stream" },
    { name: "a double dot is not an extension", ext: "..png", isLaunchAsset: false, want: "application/octet-stream" },
  ];
  for (const tc of cases) {
    assert.equal(assetContentType(tc.ext, tc.isLaunchAsset), tc.want, tc.name);
  }
});
