// Port of internal/bucketmigration/history.go.
//
// Go strings are byte strings: Applied returns each history line with
// its bytes intact, invalid UTF-8 included, and Record/Forget rewrite
// the file preserving the other lines byte for byte. The ledger is
// therefore kept as raw byte lines here and only decoded at the
// applied() boundary, where stringFromUtf8 substitutes U+FFFD per
// invalid byte exactly as Go ranging over the string would; the
// substitution never reaches the stored file, so a corrupt or foreign
// line survives record/forget rewrites unchanged instead of being
// normalized into replacement characters.

import { stringFromUtf8, utf8Bytes } from "../gostd/strings.ts";
import { isSpace } from "../gostd/unicode.ts";
import { backgroundSignal, type ObjectStore } from "./migration.ts";

const historyKey = ".migrationhistory";

// History is the ledger of applied migrations, one id per line at the
// root of the bucket.
export class History {
  objectStore: ObjectStore;

  constructor(objectStore: ObjectStore) {
    this.objectStore = objectStore;
  }

  // applied returns the recorded ids, or null when no history object
  // exists or it holds no ids (Go's nil slice).
  async applied(): Promise<string[] | null> {
    const lines = await this.readLines();
    if (lines === null || lines.length === 0) {
      return null;
    }
    return lines.map((line) => stringFromUtf8(line));
  }

  async record(id: string): Promise<void> {
    const lines = (await this.readLines()) ?? [];
    const idBytes = utf8Bytes(id);
    if (lines.some((line) => bytesEqual(line, idBytes))) {
      return;
    }
    await this.write([...lines, idBytes]);
  }

  async forget(id: string): Promise<void> {
    const lines = await this.readLines();
    if (lines === null) {
      return;
    }
    const idBytes = utf8Bytes(id);
    const kept = lines.filter((line) => !bytesEqual(line, idBytes));
    if (kept.length === lines.length) {
      return;
    }
    await this.write(kept);
  }

  // readLines returns the trimmed, non-empty history lines as raw
  // bytes, or null when no history object exists.
  private async readLines(): Promise<Uint8Array[] | null> {
    const file = await this.objectStore.get(backgroundSignal(), historyKey);
    if (file === null) {
      return null;
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for await (const chunk of file.reader) {
        chunks.push(chunk);
        total += chunk.length;
      }
    } finally {
      // Go defers Reader.Close and discards its error.
      try {
        await file.reader.close();
      } catch {
        // Discarded, as in Go.
      }
    }
    const content = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      content.set(chunk, offset);
      offset += chunk.length;
    }
    const lines: Uint8Array[] = [];
    let start = 0;
    for (let i = 0; i <= content.length; i++) {
      if (i === content.length || content[i] === 0x0a) {
        const trimmed = trimSpaceBytes(content.subarray(start, i));
        if (trimmed.length > 0) {
          lines.push(new Uint8Array(trimmed));
        }
        start = i + 1;
      }
    }
    return lines;
  }

  private async write(lines: Uint8Array[]): Promise<void> {
    let total = 0;
    for (const line of lines) {
      total += line.length + 1;
    }
    const content = new Uint8Array(total);
    let offset = 0;
    for (const line of lines) {
      content.set(line, offset);
      offset += line.length;
      content[offset] = 0x0a;
      offset++;
    }
    await this.objectStore.put(backgroundSignal(), historyKey, content);
  }
}

export function newHistory(objectStore: ObjectStore): History {
  return new History(objectStore);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

// trimSpaceBytes is strings.TrimSpace over raw bytes: unicode.IsSpace
// runes are trimmed from both ends, and an invalid UTF-8 byte decodes
// as RuneError of size 1 (not a space), so it stops the trim and is
// preserved, as in Go.
function trimSpaceBytes(bytes: Uint8Array): Uint8Array {
  let start = 0;
  let end = bytes.length;
  while (start < end) {
    const rune = decodeRune(bytes, start, end);
    if (!isSpace(rune.codePoint)) {
      break;
    }
    start += rune.size;
  }
  while (end > start) {
    const rune = decodeLastRune(bytes, start, end);
    if (!isSpace(rune.codePoint)) {
      break;
    }
    end -= rune.size;
  }
  return bytes.subarray(start, end);
}

const runeError = 0xfffd;

// decodeRune is utf8.DecodeRune: an invalid encoding yields
// (RuneError, 1). The validity rules match stringFromUtf8.
function decodeRune(
  bytes: Uint8Array,
  offset: number,
  end: number,
): { codePoint: number; size: number } {
  const b0 = bytes[offset];
  if (b0 < 0x80) {
    return { codePoint: b0, size: 1 };
  }
  let size = 0;
  let codePoint = 0;
  let min = 0;
  if (b0 >= 0xc2 && b0 <= 0xdf) {
    size = 2;
    codePoint = b0 & 0x1f;
    min = 0x80;
  } else if (b0 >= 0xe0 && b0 <= 0xef) {
    size = 3;
    codePoint = b0 & 0x0f;
    min = 0x800;
  } else if (b0 >= 0xf0 && b0 <= 0xf4) {
    size = 4;
    codePoint = b0 & 0x07;
    min = 0x10000;
  }
  if (size === 0 || offset + size > end) {
    return { codePoint: runeError, size: 1 };
  }
  for (let j = 1; j < size; j++) {
    const b = bytes[offset + j];
    if (b < 0x80 || b > 0xbf) {
      return { codePoint: runeError, size: 1 };
    }
    codePoint = (codePoint << 6) | (b & 0x3f);
  }
  if (
    codePoint < min ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    return { codePoint: runeError, size: 1 };
  }
  return { codePoint, size };
}

// decodeLastRune is utf8.DecodeLastRune over bytes[start:end]: it
// scans back over continuation bytes (at most 3) for a lead byte whose
// decoding ends exactly at end; anything else is (RuneError, 1).
function decodeLastRune(
  bytes: Uint8Array,
  start: number,
  end: number,
): { codePoint: number; size: number } {
  const last = bytes[end - 1];
  if (last < 0x80) {
    return { codePoint: last, size: 1 };
  }
  for (let back = 1; back <= 3 && end - back > start; back++) {
    const lead = end - back - 1;
    if (bytes[lead] < 0x80 || bytes[lead] > 0xbf) {
      const rune = decodeRune(bytes, lead, end);
      if (lead + rune.size === end) {
        return rune;
      }
      break;
    }
  }
  return { codePoint: runeError, size: 1 };
}
