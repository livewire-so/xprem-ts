import assert from "node:assert/strict";
import { test } from "node:test";
import {
  sortFunc,
  sortSearch,
  sortSearchStrings,
  sortSlice,
  sortSliceStable,
  sortStableFunc,
  sortStrings,
  sortedStrings,
} from "./sort.ts";

// Golden vectors produced by running Go sort.Strings / sort.Search.
test("sortStrings orders bytewise over UTF-8, astral after U+E000", () => {
  const x = ["b", "a", "\u{10000}", "\ue000", ""];
  sortStrings(x);
  assert.deepEqual(x, ["", "a", "b", "\ue000", "\u{10000}"]);
  assert.equal(sortSearchStrings(x, "b"), 2);
  assert.equal(sortSearchStrings(x, "c"), 3);
  assert.equal(sortSearchStrings(x, ""), 0);
  assert.deepEqual(sortedStrings(new Set(["b", "a"])), ["a", "b"]);
});

test("stable variants keep equal-key order", () => {
  const rows = [
    { k: 1, id: 0 },
    { k: 0, id: 1 },
    { k: 1, id: 2 },
    { k: 0, id: 3 },
  ];
  const byLess = [...rows];
  sortSliceStable(byLess, (a, b) => a.k < b.k);
  assert.deepEqual(byLess.map((r) => r.id), [1, 3, 0, 2]);
  const byCmp = [...rows];
  sortStableFunc(byCmp, (a, b) => a.k - b.k);
  assert.deepEqual(byCmp.map((r) => r.id), [1, 3, 0, 2]);
  const plain = [...rows];
  sortSlice(plain, (a, b) => a.k < b.k);
  assert.deepEqual(plain.map((r) => r.k), [0, 0, 1, 1]);
  const func = [3, 1, 2];
  sortFunc(func, (a, b) => a - b);
  assert.deepEqual(func, [1, 2, 3]);
});

test("sortSearch finds the first true index", () => {
  assert.equal(sortSearch(10, (i) => i >= 3), 3);
  assert.equal(sortSearch(10, () => false), 10);
  assert.equal(sortSearch(0, () => true), 0);
  assert.equal(sortSearch(5, () => true), 0);
});
