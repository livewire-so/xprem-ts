// Port of 20260422_v2_scope_data_under_appid_test.go. The Go test runs
// up() against a real local bucket and asserts the re-pathed file
// exists; the bucket port (including moveRootEntriesUnder) is another
// shard, so here up() runs against a recording fake bucket and the
// assertions cover the env gate, the appId passed through, and error
// wrapping. The filesystem re-path itself is judged by the bucket
// package's v2 migration tests.

import assert from "node:assert/strict";
import { test } from "node:test";
import { initConfigDefaults, resetConfigForTest } from "../../../config/config.ts";
import { PortError, errorsIs } from "../../types/errors.ts";
import type { Bucket } from "../../bucketmigration/migration.ts";
import { up } from "./20260422_v2_scope_data_under_appid.ts";

function setupEnv(values: Record<string, string>): void {
  resetConfigForTest();
  initConfigDefaults((key) => values[key] ?? "");
}

function recordingBucket(moveError: Error | null = null): Bucket & { moved: string[] } {
  const moved: string[] = [];
  return {
    moved,
    objectStore: {
      async get() {
        return null;
      },
      async put() {},
    },
    async moveRootEntriesUnder(_signal: AbortSignal, appId: string): Promise<void> {
      moved.push(appId);
      if (moveError !== null) throw moveError;
    },
  };
}

// Without EXPO_APP_ID there is no v1 install to migrate from, typically
// a fresh v2 deploy: the data must stay where it is.
test("up skips when EXPO_APP_ID unset", async () => {
  setupEnv({ EXPO_APP_ID: "" });
  const bucket = recordingBucket();
  await up(bucket);
  assert.deepEqual(bucket.moved, []);
});

test("up runs on single-app flat env", async () => {
  setupEnv({ EXPO_APP_ID: "app-1" });
  const bucket = recordingBucket();
  await up(bucket);
  assert.deepEqual(bucket.moved, ["app-1"]);
});

test("up wraps move failures", async () => {
  setupEnv({ EXPO_APP_ID: "app-1" });
  const boom = new PortError("disk full");
  const bucket = recordingBucket(boom);
  await assert.rejects(up(bucket), (err: unknown) => {
    assert.ok(err instanceof PortError);
    assert.equal(err.message, "bucket re-path: disk full");
    assert.ok(errorsIs(err, boom));
    return true;
  });
});
