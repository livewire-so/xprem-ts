// Port of internal/bucketmigration/history.go.

import { split, stringFromUtf8, trimSpace, utf8Bytes } from "../gostd/strings.ts";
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
    let applied: string[] | null = null;
    for (const line of split(stringFromUtf8(content), "\n")) {
      const trimmed = trimSpace(line);
      if (trimmed !== "") {
        if (applied === null) {
          applied = [];
        }
        applied.push(trimmed);
      }
    }
    return applied;
  }

  async record(id: string): Promise<void> {
    const applied = await this.applied();
    if (applied !== null && applied.includes(id)) {
      return;
    }
    await this.write([...(applied ?? []), id]);
  }

  async forget(id: string): Promise<void> {
    const applied = await this.applied();
    if (applied === null || !applied.includes(id)) {
      return;
    }
    await this.write(applied.filter((entry) => entry !== id));
  }

  private async write(ids: string[]): Promise<void> {
    let content = "";
    for (const id of ids) {
      content += id + "\n";
    }
    await this.objectStore.put(backgroundSignal(), historyKey, utf8Bytes(content));
  }
}

export function newHistory(objectStore: ObjectStore): History {
  return new History(objectStore);
}
