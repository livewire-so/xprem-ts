import {
  base64RawUrlDecode, base64RawUrlEncode, formatGoTimeRFC3339Nano,
  goJsonField, goJsonQuote, goJsonUnmarshal, goParseInt64, goStringFromUtf8,
  goTimeIsZero, parseGoTimeRFC3339Nano, zeroGoTime,
} from "../../stubs/go_stdlib.ts";
import type { GoTime } from "../../stubs/go_stdlib.ts";
import { PortError } from "./errors.ts";
import type { UpdateFeedItem } from "./types.ts";

// UpdateFeedCursor is the opaque keyset cursor of the update feed, encoded
// base64url over JSON; every surface paging the feed shares this codec.
export class UpdateFeedCursor {
  createdAt: GoTime = zeroGoTime;
  branchId: bigint = 0n;
  updateId: bigint = 0n;

  constructor(init: Partial<UpdateFeedCursor> = {}) {
    Object.assign(this, init);
  }
}

export function marshalUpdateFeedCursor(cursor: UpdateFeedCursor): string {
  return `{"createdAt":${goJsonQuote(formatGoTimeRFC3339Nano(cursor.createdAt))},"branchId":${cursor.branchId},"updateId":${cursor.updateId}}`;
}

// DecodeUpdateFeedCursor rejects anything it cannot turn into a complete
// keyset. A partial cursor would decode into zero values, which the feed query
// happily compares against and answers with an empty page: silence reading as
// "no more updates" instead of "your cursor is broken".
export function decodeUpdateFeedCursor(raw: string): UpdateFeedCursor | null {
  if (raw === "") {
    return null;
  }
  const decoded = base64RawUrlDecode(raw);
  const parsed = goJsonUnmarshal(decoded);
  const cursor = new UpdateFeedCursor();
  if (parsed !== null) {
    if (typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new PortError("json: cannot unmarshal value into Go value of type types.UpdateFeedCursor");
    }
    // Keep raw number tokens so int64 values are never rounded by JSON.parse.
    const text = goStringFromUtf8(decoded);
    const fields: Record<string, unknown> = Object.create(null);
    const token = /"(?:[^"\\]|\\.)*"|[{}\[\],:]|[^\s{}\[\],:]+/g;
    const tokens = text.match(token) ?? [];
    let i = 1;
    while (i < tokens.length && tokens[i] !== "}") {
      const key = JSON.parse(tokens[i++]) as string;
      i++; // colon
      const start = i;
      if (tokens[i] === "{" || tokens[i] === "[") {
        let depth = 0;
        do {
          if (tokens[i] === "{" || tokens[i] === "[") depth++;
          if (tokens[i] === "}" || tokens[i] === "]") depth--;
          i++;
        } while (depth > 0);
      } else {
        i++;
      }
      const value = tokens.slice(start, i).join("");
      if (value !== "null" || !Object.prototype.hasOwnProperty.call(fields, key)) fields[key] = value;
      if (tokens[i] === ",") i++;
    }
    const createdAt = goJsonField(fields, "createdAt");
    if (typeof createdAt === "string" && createdAt !== "null") {
      const value: unknown = JSON.parse(createdAt);
      if (typeof value !== "string") throw new PortError("Time.UnmarshalJSON: input is not a JSON string");
      cursor.createdAt = parseGoTimeRFC3339Nano(value);
    }
    for (const field of ["branchId", "updateId"] as const) {
      const value = goJsonField(fields, field);
      if (typeof value === "string" && value !== "null") {
        if (!/^-?(?:0|[1-9][0-9]*)$/.test(value)) {
          throw new PortError(`json: cannot unmarshal value into Go struct field UpdateFeedCursor.${field} of type int64`);
        }
        cursor[field] = goParseInt64(value);
      }
    }
  }
  // Both ids are positive by construction: a branch id is a serial, an
  // update id a generated timestamp.
  if (goTimeIsZero(cursor.createdAt) || cursor.branchId <= 0n || cursor.updateId <= 0n) {
    throw new PortError("incomplete update feed cursor");
  }
  return cursor;
}

// EncodeUpdateFeedCursor builds the cursor of the page ending at item. It
// refuses to encode an item it cannot address, rather than emitting a cursor
// the decoder above would reject.
export function encodeUpdateFeedCursor(item: UpdateFeedItem): string {
  let updateId: bigint;
  try {
    updateId = goParseInt64(item.updateId);
  } catch {
    throw new PortError("cannot page past update " + item.updateId + ": its id is not numeric");
  }
  if (goTimeIsZero(item.feedCreatedAt) || item.branchId <= 0n || updateId <= 0n) {
    throw new PortError("cannot page past update " + item.updateId + ": incomplete feed row");
  }
  const encoded = marshalUpdateFeedCursor(new UpdateFeedCursor({
    createdAt: item.feedCreatedAt,
    branchId: item.branchId,
    updateId,
  }));
  return base64RawUrlEncode(new TextEncoder().encode(encoded));
}
