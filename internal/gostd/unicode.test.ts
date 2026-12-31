import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isControl,
  isDigit,
  isGraphic,
  isLetter,
  isPrint,
  isSpace,
} from "./unicode.ts";

test("IsSpace is the exact Go set", () => {
  for (const cp of [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x3000]) {
    assert.equal(isSpace(cp), true, `U+${cp.toString(16)}`);
  }
  for (const cp of [0x200b, 0xfeff, 0x61]) {
    assert.equal(isSpace(cp), false, `U+${cp.toString(16)}`);
  }
});

test("IsControl is category Cc only", () => {
  assert.equal(isControl(0x00), true);
  assert.equal(isControl(0x1f), true);
  assert.equal(isControl(0x7f), true);
  assert.equal(isControl(0x9f), true);
  assert.equal(isControl(0xa0), false);
  assert.equal(isControl(0x200b), false); // Cf, not Cc
});

test("IsPrint follows Go categories plus ASCII space", () => {
  assert.equal(isPrint(0x20), true);
  assert.equal(isPrint(0xa0), false); // NBSP is Zs, not print
  assert.equal(isPrint(0x3000), false);
  assert.equal(isPrint(0x0301), true); // combining mark (M)
  assert.equal(isPrint(0x200b), false); // Cf
  assert.equal(isPrint(0x1f600), true); // So
  assert.equal(isPrint(0x07), false);
  assert.equal(isGraphic(0xa0), true); // graphic includes Zs
  assert.equal(isGraphic(0x200b), false);
});

test("IsLetter / IsDigit (Nd only)", () => {
  assert.equal(isLetter(0x61), true);
  assert.equal(isLetter(0xac00), true);
  assert.equal(isLetter(0x35), false);
  assert.equal(isDigit(0x35), true);
  assert.equal(isDigit(0x0663), true); // Arabic-Indic digit three, Nd
  assert.equal(isDigit(0x00b2), false); // superscript two is No
  assert.equal(isDigit(0xd800), false); // not a rune
});
