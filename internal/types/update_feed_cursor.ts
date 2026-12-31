// Port of internal/types/update_feed_cursor.go.

import { base64RawUrlDecode, base64RawUrlEncode } from "../gostd/encoding_base64.ts";
import { errorf } from "../gostd/fmt.ts";
import { strconvParseInt } from "../gostd/strconv.ts";
import { utf8Bytes } from "../gostd/strings.ts";
import { timeIsZero, zeroTime } from "../gostd/time.ts";
import type { UpdateFeedItem } from "./types.ts";
import {
  decodeUpdateFeedCursor as decodeUpdateFeedCursorJson,
  marshalUpdateFeedCursor,
} from "./update_feed_cursor.marshal.ts";

// UpdateFeedCursor is the opaque keyset cursor of the update feed, encoded
// base64url over JSON; every surface paging the feed shares this codec.
export class UpdateFeedCursor {
  createdAt: bigint = zeroTime;
  branchId: bigint = 0n;
  updateId: bigint = 0n;

  constructor(init?: Partial<UpdateFeedCursor>) {
    Object.assign(this, init);
  }
}

// decodeUpdateFeedCursor rejects anything it cannot turn into a complete
// keyset. A partial cursor would decode into zero values, which the feed query
// happily compares against and answers with an empty page: silence reading as
// "no more updates" instead of "your cursor is broken".
// Returns null for the empty cursor (first page), Go's (nil, nil).
export function decodeUpdateFeedCursor(raw: string): UpdateFeedCursor | null {
  if (raw === "") {
    return null;
  }
  const decoded = base64RawUrlDecode(raw);
  const cursor = decodeUpdateFeedCursorJson(decoded);
  // Both ids are positive by construction: a branch id is a serial, an
  // update id a generated timestamp.
  if (timeIsZero(cursor.createdAt) || cursor.branchId <= 0n || cursor.updateId <= 0n) {
    throw errorf("incomplete update feed cursor");
  }
  return cursor;
}

// encodeUpdateFeedCursor builds the cursor of the page ending at item. It
// refuses to encode an item it cannot address, rather than emitting a cursor
// the decoder above would reject.
export function encodeUpdateFeedCursor(item: UpdateFeedItem): string {
  let updateId: bigint;
  try {
    updateId = strconvParseInt(item.updateId, 10, 64);
  } catch {
    throw errorf(
      "cannot page past update %s: its id is not numeric",
      item.updateId,
    );
  }
  if (timeIsZero(item.feedCreatedAt) || item.branchId <= 0n || updateId <= 0n) {
    throw errorf(
      "cannot page past update %s: incomplete feed row",
      item.updateId,
    );
  }
  const encoded = marshalUpdateFeedCursor(
    new UpdateFeedCursor({
      createdAt: item.feedCreatedAt,
      branchId: item.branchId,
      updateId,
    }),
  );
  return base64RawUrlEncode(utf8Bytes(encoded));
}
