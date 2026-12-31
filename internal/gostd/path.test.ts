import assert from "node:assert/strict";
import { test } from "node:test";
import {
  pathBase,
  pathClean,
  pathDir,
  pathExt,
  pathIsAbs,
  pathJoin,
  pathSplit,
} from "./path.ts";

// Golden vectors produced by running Go path functions.
test("path Clean/Base/Dir/Ext/IsAbs golden table", () => {
  const cases: Array<[string, string, string, string, string, boolean]> = [
    ["", ".", ".", ".", "", false],
    [".", ".", ".", ".", ".", false],
    ["/", "/", "/", "/", "", true],
    ["a/b", "a/b", "b", "a", "", false],
    ["a/b/", "a/b", "b", "a/b", "", false],
    ["a//b", "a/b", "b", "a", "", false],
    ["a/./b", "a/b", "b", "a", "", false],
    ["a/../b", "b", "b", ".", "", false],
    ["../a", "../a", "a", "..", "", false],
    ["a/../../b", "../b", "b", "..", "", false],
    ["//a//b//", "/a/b", "b", "/a/b", "", true],
    ["a/b.txt", "a/b.txt", "b.txt", "a", ".txt", false],
    [".hidden", ".hidden", ".hidden", ".", ".hidden", false],
  ];
  for (const [input, clean, base, dir, ext, isAbs] of cases) {
    assert.equal(pathClean(input), clean, `Clean(${input})`);
    assert.equal(pathBase(input), base, `Base(${input})`);
    assert.equal(pathDir(input), dir, `Dir(${input})`);
    assert.equal(pathExt(input), ext, `Ext(${input})`);
    assert.equal(pathIsAbs(input), isAbs, `IsAbs(${input})`);
  }
});

test("path Join and Split", () => {
  assert.equal(pathJoin("a", "b"), "a/b");
  assert.equal(pathJoin("a/", "/b"), "a/b");
  assert.equal(pathJoin("", ""), "");
  assert.equal(pathJoin("a", ".."), ".");
  assert.deepEqual(pathSplit("a/b"), ["a/", "b"]);
  assert.deepEqual(pathSplit("a"), ["", "a"]);
  assert.deepEqual(pathSplit("/a"), ["/", "a"]);
});
