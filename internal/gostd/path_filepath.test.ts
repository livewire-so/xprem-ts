import assert from "node:assert/strict";
import { test } from "node:test";
import {
  filepathBase,
  filepathClean,
  filepathDir,
  filepathFromSlash,
  filepathIsAbs,
  filepathIsLocal,
  filepathJoin,
  filepathRel,
  filepathSplit,
  filepathToSlash,
  filepathVolumeName,
} from "./path_filepath.ts";

// Golden vectors produced by running Go path/filepath on POSIX.
test("filepath Clean/Base/Dir/IsAbs golden table", () => {
  const cases: Array<[string, string, string, string, boolean]> = [
    ["", ".", ".", ".", false],
    [".", ".", ".", ".", false],
    ["/", "/", "/", "/", true],
    ["a/b", "a/b", "b", "a", false],
    ["a/b/", "a/b", "b", "a/b", false],
    ["a//b", "a/b", "b", "a", false],
    ["a/./b", "a/b", "b", "a", false],
    ["a/../b", "b", "b", ".", false],
    ["../a", "../a", "a", "..", false],
    ["a/../../b", "../b", "b", "..", false],
    ["//a//b//", "/a/b", "b", "/a/b", true],
  ];
  for (const [input, clean, base, dir, isAbs] of cases) {
    assert.equal(filepathClean(input), clean, `Clean(${input})`);
    assert.equal(filepathBase(input), base, `Base(${input})`);
    assert.equal(filepathDir(input), dir, `Dir(${input})`);
    assert.equal(filepathIsAbs(input), isAbs, `IsAbs(${input})`);
    assert.equal(filepathVolumeName(input), "");
  }
});

test("filepath Join/Split/Rel and slash conversion", () => {
  assert.equal(filepathJoin("a", "b"), "a/b");
  assert.equal(filepathJoin("/a", "b"), "/a/b");
  assert.equal(filepathJoin("a", "/b"), "a/b");
  assert.equal(filepathJoin("a", "", "b"), "a/b");
  assert.deepEqual(filepathSplit("a/b"), ["a/", "b"]);
  assert.equal(filepathRel("a/b", "a/c"), "../c");
  assert.equal(filepathRel("a/b", "a/b"), ".");
  assert.equal(filepathRel(".", "a"), "a");
  assert.throws(() => filepathRel("/a", "b"), {
    message: "Rel: can't make b relative to /a",
  });
  assert.throws(() => filepathRel("a", "/b"), {
    message: "Rel: can't make /b relative to a",
  });
  // POSIX: backslash is an ordinary character, not a separator.
  assert.equal(filepathToSlash("a\\b"), "a\\b");
  assert.equal(filepathFromSlash("a/b"), "a/b");
});

test("filepath IsLocal traversal predicate", () => {
  const cases: Array<[string, boolean]> = [
    ["", false],
    [".", true],
    ["a", true],
    ["a/b", true],
    ["../a", false],
    ["/a", false],
    ["a/../b", true],
    ["a/..", true],
    ["..", false],
    ["a/./b", true],
    ["./a", true],
    ["a/../..", false],
  ];
  for (const [input, expected] of cases) {
    assert.equal(filepathIsLocal(input), expected, `IsLocal(${input})`);
  }
});
