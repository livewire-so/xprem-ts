import { test } from "node:test";
import assert from "node:assert/strict";
import { base64RawUrlEncode, goTimeEqual, goUtf8Bytes, parseGoTimeRFC3339Nano } from "../src/stubs/go_stdlib.ts";
import { encodeUpdateFeedCursor, decodeUpdateFeedCursor } from "../src/internal/types/update_feed_cursor.ts";
import { UpdateFeedItem } from "../src/internal/types/types.ts";

function completeItem(): UpdateFeedItem {
  const item = new UpdateFeedItem({ branchId: 7n, feedCreatedAt: parseGoTimeRFC3339Nano("2026-07-30T12:00:00Z") });
  item.updateId = "1753876800000";
  return item;
}

test("TestUpdateFeedCursorRoundTrip", () => {
  const encoded = encodeUpdateFeedCursor(completeItem());
  const cursor = decodeUpdateFeedCursor(encoded);
  assert.ok(cursor !== null, "cursor did not round-trip");
  assert.ok(cursor.branchId === 7n && cursor.updateId === 1753876800000n && goTimeEqual(cursor.createdAt, completeItem().feedCreatedAt), `cursor did not round-trip: ${JSON.stringify(cursor, (_key, value: unknown) => typeof value === "bigint" ? value.toString() : value)}`);
});

test("TestDecodeUpdateFeedCursorRejectsIncomplete", async (t) => {
  // An empty cursor is not an error: it means "first page".
  const cursor = decodeUpdateFeedCursor("");
  assert.equal(cursor, null, "an empty cursor must read as no cursor");

  const cases: Record<string, string> = {
    "not base64": "not base64!!",
    "not json": base64RawUrlEncode(goUtf8Bytes("nope")),
    "empty object": base64RawUrlEncode(goUtf8Bytes(`{}`)),
    "missing ids": base64RawUrlEncode(goUtf8Bytes(`{"createdAt":"2026-07-30T12:00:00Z"}`)),
    "zero branch id": base64RawUrlEncode(goUtf8Bytes(`{"createdAt":"2026-07-30T12:00:00Z","branchId":0,"updateId":1}`)),
    "negative id": base64RawUrlEncode(goUtf8Bytes(`{"createdAt":"2026-07-30T12:00:00Z","branchId":1,"updateId":-3}`)),
    "missing createdAt": base64RawUrlEncode(goUtf8Bytes(`{"branchId":1,"updateId":2}`)),
  };
  for (const [name, raw] of Object.entries(cases)) {
    await t.test(name, () => {
      assert.throws(() => decodeUpdateFeedCursor(raw), "expected a decode error rather than a cursor matching nothing");
    });
  }
});

test("TestEncodeUpdateFeedCursorRefusesUnaddressableRow", () => {
  const nonNumeric = completeItem();
  nonNumeric.updateId = "not-a-number";
  assert.throws(() => encodeUpdateFeedCursor(nonNumeric), "expected a refusal rather than a cursor the decoder would reject");

  const noBranch = completeItem();
  noBranch.branchId = 0n;
  assert.throws(() => encodeUpdateFeedCursor(noBranch), "expected a refusal for a row with no branch id");
});
