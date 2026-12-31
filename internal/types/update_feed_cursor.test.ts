// Port of internal/types/update_feed_cursor_test.go, same cases,
// plus the exact encoded bytes from the Go original.

import assert from "node:assert/strict";
import { test } from "node:test";
import { base64RawUrlEncode } from "../gostd/encoding_base64.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import { unix } from "../gostd/time.ts";
import { UpdateFeedItem } from "./types.ts";
import {
  decodeUpdateFeedCursor,
  encodeUpdateFeedCursor,
} from "./update_feed_cursor.ts";

function completeItem(): UpdateFeedItem {
  const item = new UpdateFeedItem({
    branchId: 7n,
    // time.Date(2026, 7, 30, 12, 0, 0, 0, time.UTC)
    feedCreatedAt: unix(1785412800n, 0n),
  });
  item.updateId = "1753876800000";
  return item;
}

test("update feed cursor round trip", () => {
  const encoded = encodeUpdateFeedCursor(completeItem());
  // Go: base64.RawURLEncoding of
  // {"createdAt":"2026-07-30T12:00:00Z","branchId":7,"updateId":1753876800000}
  assert.equal(
    encoded,
    "eyJjcmVhdGVkQXQiOiIyMDI2LTA3LTMwVDEyOjAwOjAwWiIsImJyYW5jaElkIjo3LCJ1cGRhdGVJZCI6MTc1Mzg3NjgwMDAwMH0",
  );
  const cursor = decodeUpdateFeedCursor(encoded);
  assert.notEqual(cursor, null);
  assert.equal(cursor?.branchId, 7n);
  assert.equal(cursor?.updateId, 1753876800000n);
  assert.equal(cursor?.createdAt, completeItem().feedCreatedAt);
});

test("decode update feed cursor rejects incomplete", () => {
  // An empty cursor is not an error: it means "first page".
  assert.equal(decodeUpdateFeedCursor(""), null);

  const cases: Record<string, string> = {
    "not base64": "not base64!!",
    "not json": base64RawUrlEncode(utf8Bytes("nope")),
    "empty object": base64RawUrlEncode(utf8Bytes("{}")),
    "missing ids": base64RawUrlEncode(
      utf8Bytes('{"createdAt":"2026-07-30T12:00:00Z"}'),
    ),
    "zero branch id": base64RawUrlEncode(utf8Bytes(
      '{"createdAt":"2026-07-30T12:00:00Z","branchId":0,"updateId":1}',
    )),
    "negative id": base64RawUrlEncode(utf8Bytes(
      '{"createdAt":"2026-07-30T12:00:00Z","branchId":1,"updateId":-3}',
    )),
    "missing createdAt": base64RawUrlEncode(
      utf8Bytes('{"branchId":1,"updateId":2}'),
    ),
  };
  for (const [name, raw] of Object.entries(cases)) {
    assert.throws(
      () => decodeUpdateFeedCursor(raw),
      Error,
      `expected a decode error rather than a cursor matching nothing: ${name}`,
    );
  }
});

test("encode update feed cursor refuses unaddressable row", () => {
  const nonNumeric = completeItem();
  nonNumeric.updateId = "not-a-number";
  assert.throws(
    () => encodeUpdateFeedCursor(nonNumeric),
    /cannot page past update not-a-number: its id is not numeric/,
  );

  const noBranch = completeItem();
  noBranch.branchId = 0n;
  assert.throws(
    () => encodeUpdateFeedCursor(noBranch),
    /cannot page past update 1753876800000: incomplete feed row/,
  );
});
