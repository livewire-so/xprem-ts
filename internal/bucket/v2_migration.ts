// Port of internal/bucket/v2_migration.go.

import { configLogger, getenv } from "../../config/config.ts";
import { errorf } from "../gostd/fmt.ts";
import { filepathJoin } from "../gostd/path_filepath.ts";
import { atoi } from "../gostd/strconv.ts";
import type { Store } from "../objectstore/store.ts";
import { PortError } from "../types/errors.ts";
import {
  bucketMigrationFs,
  ErrGroup,
  requireObjectStore,
  type Bucket,
  type MigrationFs,
} from "./bucket.ts";
import { validateSegment } from "./keys.ts";

// ErrAppIdCollidesWithV1Branch refuses a re-path that would nest a v1
// branch named like the app under itself.
export const errAppIdCollidesWithV1Branch = new PortError(
  "app id collides with a v1 branch of the same name; rename that branch in the bucket, then reboot to retry the migration",
  { code: "ErrAppIdCollidesWithV1Branch" },
);

export const migrationHistoryKey = ".migrationhistory";

// migrationConcurrency is how many objects moveRootKeysUnder moves in
// parallel, tunable with BUCKET_MIGRATION_CONCURRENCY.
export function migrationConcurrency(): number {
  const v = getenv("BUCKET_MIGRATION_CONCURRENCY");
  if (v !== "") {
    let parsed: bigint | null = null;
    try {
      parsed = atoi(v);
    } catch {
      parsed = null;
    }
    if (parsed !== null && parsed > 0n) {
      return parsed > BigInt(Number.MAX_SAFE_INTEGER)
        ? Number.MAX_SAFE_INTEGER
        : Number(parsed);
    }
    configLogger().printf(
      "⚠️ Ignoring invalid BUCKET_MIGRATION_CONCURRENCY=%q, using the default",
      v,
    );
  }
  return 16;
}

export class moveProgress {
  moved = 0n;

  tick(): void {
    this.moved += 1n;
    if (this.moved % 500n === 0n) {
      configLogger().printf(
        "🚚 [BUCKET] v1 re-path progress: %d objects moved...",
        this.moved,
      );
    }
  }
}

// MoveRootEntriesUnder re-paths the v1 layout ({branch}/{rv}/{updateId}/…)
// under {appId}/. The move is idempotent, so an interrupted run converges on
// retry. It is a Bucket method in Go; TS class grouping keeps it a
// standalone function taking the bucket (declaration-order divergence).
export async function moveRootEntriesUnder(
  bucket: Bucket,
  ctx: AbortSignal,
  appId: string,
): Promise<void> {
  // The appId becomes a directory/prefix segment: validate it here
  // (hardening; Go relies on the caller) so "../x" or "a/b" can
  // never re-path entries outside the bucket root.
  validateSegment("appId", appId);
  if (bucket.localRoot !== "") {
    await moveLocalRootEntriesUnder(bucket.localRoot, appId);
    return;
  }
  await moveRootKeysUnder(ctx, requireObjectStore(bucket), appId);
}

function requireMigrationFs(): MigrationFs {
  const fs = bucketMigrationFs();
  if (fs === null) {
    // Fail closed: skipping the re-path silently would serve the v1
    // layout as if it were migrated.
    throw new PortError(
      "bucket: local v2 migration requires a filesystem, but none is available on this runtime",
    );
  }
  return fs;
}

// moveLocalRootEntriesUnder renames each directory shaped like a v1 branch
// into {root}/{appId}/.
export async function moveLocalRootEntriesUnder(
  root: string,
  appId: string,
): Promise<void> {
  validateSegment("appId", appId);
  const fs = requireMigrationFs();
  let entries: Array<{ name: string; isDir: boolean }>;
  try {
    entries = await fs.readDir(root);
  } catch (err) {
    if (fs.isNotExist(err)) {
      return;
    }
    throw errorf("read %s: %w", root, err);
  }
  // A v1 branch named like the app has its marker one level higher than a
  // v2 {appId}/ directory.
  if (await looksLikeV1Branch(fs, root, appId)) {
    throw errorf("%w: %q", errAppIdCollidesWithV1Branch, appId);
  }
  const toMove: string[] = [];
  for (const entry of entries) {
    const name = entry.name;
    if (name === appId || name === migrationHistoryKey || !entry.isDir) {
      continue;
    }
    if (await looksLikeV1Branch(fs, root, name)) {
      toMove.push(name);
    }
  }
  if (toMove.length === 0) {
    return;
  }
  const targetDir = filepathJoin(root, appId);
  try {
    await fs.mkdirAll(targetDir);
  } catch (err) {
    throw errorf("mkdir %s: %w", targetDir, err);
  }
  for (const name of toMove) {
    try {
      await fs.rename(filepathJoin(root, name), filepathJoin(targetDir, name));
    } catch (err) {
      throw errorf("move %s: %w", name, err);
    }
  }
}

// looksLikeV1Branch reports whether {root}/{name} holds a .check or
// update-metadata.json at {rv}/{updateId}/.
export async function looksLikeV1Branch(
  fs: MigrationFs,
  root: string,
  name: string,
): Promise<boolean> {
  const branchDir = filepathJoin(root, name);
  let runtimeVersions: Array<{ name: string; isDir: boolean }>;
  try {
    runtimeVersions = await fs.readDir(branchDir);
  } catch {
    return false;
  }
  for (const runtimeVersion of runtimeVersions) {
    if (!runtimeVersion.isDir) {
      continue;
    }
    let updates: Array<{ name: string; isDir: boolean }>;
    try {
      updates = await fs.readDir(filepathJoin(branchDir, runtimeVersion.name));
    } catch {
      continue;
    }
    for (const update of updates) {
      if (!update.isDir) {
        continue;
      }
      const updateDir = filepathJoin(branchDir, runtimeVersion.name, update.name);
      for (const marker of [".check", "update-metadata.json"]) {
        try {
          await fs.stat(filepathJoin(updateDir, marker));
          return true;
        } catch {
          // Not this marker.
        }
      }
    }
  }
  return false;
}

// moveRootKeysUnder moves the keys of every confirmed v1 update, each copied
// then deleted, markers last so an interrupted run still finds them on retry.
export async function moveRootKeysUnder(
  ctx: AbortSignal,
  objectStore: Store,
  appId: string,
): Promise<void> {
  validateSegment("appId", appId);
  const appPrefix = appId + "/";

  let nested: string[];
  try {
    nested = (await objectStore.list(ctx, appPrefix)) ?? [];
  } catch (err) {
    throw errorf("list objects: %w", err);
  }
  for (const key of nested) {
    if (v1BranchTripleFromMarker(key)[1]) {
      throw errorf("%w: %q", errAppIdCollidesWithV1Branch, appId);
    }
  }

  let keys: string[];
  try {
    keys = (await objectStore.list(ctx, "")) ?? [];
  } catch (err) {
    throw errorf("list objects: %w", err);
  }
  const confirmed = new Set<string>();
  for (const key of keys) {
    if (key.startsWith(appPrefix)) {
      continue;
    }
    const [triple, ok] = v1BranchTripleFromMarker(key);
    if (ok) {
      confirmed.add(triple);
    }
  }
  if (confirmed.size === 0) {
    return;
  }

  const progress = new moveProgress();
  const move = async (moveCtx: AbortSignal, key: string): Promise<void> => {
    await objectStore.copy(moveCtx, key, appPrefix + key);
    try {
      await objectStore.delete(moveCtx, key);
    } catch (err) {
      throw errorf("delete %s after copy: %w", key, err);
    }
    progress.tick();
  };

  const markers: string[] = [];
  const group = new ErrGroup(ctx);
  group.setLimit(migrationConcurrency());
  for (const key of keys) {
    if (
      key.startsWith(appPrefix) ||
      key === migrationHistoryKey ||
      !inConfirmedTriple(key, confirmed)
    ) {
      continue;
    }
    if (v1BranchTripleFromMarker(key)[1]) {
      markers.push(key);
      continue;
    }
    await group.go(async (groupCtx) => {
      await move(groupCtx, key);
    });
  }
  await group.wait();

  const markerGroup = new ErrGroup(ctx);
  markerGroup.setLimit(migrationConcurrency());
  for (const key of markers) {
    await markerGroup.go(async (groupCtx) => {
      await move(groupCtx, key);
    });
  }
  await markerGroup.wait();
}

// v1BranchTripleFromMarker returns the {branch}/{rv}/{updateId} of a key
// that is a v1 marker file at exactly that depth. The same marker one level
// deeper belongs to a v2 branch of another app.
export function v1BranchTripleFromMarker(key: string): [string, boolean] {
  const parts = key.split("/");
  if (parts.length !== 4) {
    return ["", false];
  }
  if (parts[0] === "" || parts[1] === "" || parts[2] === "") {
    return ["", false];
  }
  if (parts[3] !== ".check" && parts[3] !== "update-metadata.json") {
    return ["", false];
  }
  return [parts[0] + "/" + parts[1] + "/" + parts[2], true];
}

// inConfirmedTriple accepts any depth under the triple: nested v1 assets
// move along with their branch.
export function inConfirmedTriple(key: string, confirmed: Set<string>): boolean {
  const parts = splitN(key, "/", 4);
  if (parts.length < 4) {
    return false;
  }
  if (parts[0] === "" || parts[1] === "" || parts[2] === "") {
    return false;
  }
  return confirmed.has(parts[0] + "/" + parts[1] + "/" + parts[2]);
}

function splitN(value: string, separator: string, n: number): string[] {
  const parts: string[] = [];
  let rest = value;
  while (parts.length < n - 1) {
    const index = rest.indexOf(separator);
    if (index === -1) {
      break;
    }
    parts.push(rest.slice(0, index));
    rest = rest.slice(index + separator.length);
  }
  parts.push(rest);
  return parts;
}
