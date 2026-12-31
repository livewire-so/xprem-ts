import assert from "node:assert/strict";
import { test } from "node:test";

import { errorf } from "../gostd/fmt.ts";
import { errorsAs, errorsIs } from "../types/errors.ts";
import {
  ErrBranchHasActiveChannels,
  ErrBranchInActiveRollout,
  ErrBranchProtected,
  ErrChannelHasActiveRollout,
  ErrResourceAlreadyExists,
  ErrResourceNotFound,
  errNotSupportedInStatelessMode,
  errPublishBlockedByActiveRollout,
  errRolloutSupersededByNewerUpdate,
  errSigningKeysChanged,
  errWouldLeaveNoAdmin,
} from "./errors.ts";

test("sentinels carry Go messages, codes, and identity", () => {
  const cases: Array<[Error & { code: string }, string, string]> = [
    [
      errNotSupportedInStatelessMode,
      "ErrNotSupportedInStatelessMode",
      "operation not supported in stateless mode",
    ],
    [
      errSigningKeysChanged,
      "ErrSigningKeysChanged",
      "signing keys changed or only one active key remains",
    ],
    [
      errPublishBlockedByActiveRollout,
      "ErrPublishBlockedByActiveRollout",
      "update cannot become visible: a progressive rollout is active on its branch and runtime version",
    ],
    [
      errRolloutSupersededByNewerUpdate,
      "ErrRolloutSupersededByNewerUpdate",
      "rollout activation refused: another update was published on this branch during the upload",
    ],
    [
      errWouldLeaveNoAdmin,
      "ErrWouldLeaveNoAdmin",
      "operation refused: it would leave the dashboard without any admin account",
    ],
  ];
  for (const [sentinel, code, message] of cases) {
    assert.equal(sentinel.code, code);
    assert.equal(sentinel.message, message);
    assert.equal(errorsIs(errorf("wrap: %w", sentinel), sentinel), true);
    // Identity, not code: a re-created error with the same code and
    // message is not the sentinel.
    const recreated = Object.assign(new Error(message), { code });
    assert.equal(errorsIs(recreated, sentinel), false);
  }
});

test("typed errors format Go messages with %q quoting", () => {
  assert.equal(
    new ErrBranchHasActiveChannels({
      branchName: "main",
      channelNames: ["prod", "beta"],
    }).message,
    'cannot delete branch "main" because the following channels are still pointed to it: [prod, beta]. Please unbind or delete these channels first.',
  );
  assert.equal(
    new ErrBranchHasActiveChannels({ branchName: 'a"b', channelNames: null })
      .message,
    'cannot delete branch "a\\"b" because the following channels are still pointed to it: []. Please unbind or delete these channels first.',
  );
  assert.equal(
    new ErrBranchInActiveRollout({
      branchName: "main",
      channelNames: ["prod"],
    }).message,
    'cannot delete branch "main" because it is serving an active rollout on the following channels: [prod]. Promote or revert these rollouts first.',
  );
  assert.equal(
    new ErrBranchProtected({ branchName: "main" }).message,
    'cannot delete branch "main" because it is protected. Remove its protection first.',
  );
  assert.equal(
    new ErrChannelHasActiveRollout({ channelName: "prod" }).message,
    'cannot change the branch mapping of channel "prod" while it has an active rollout. Promote or revert the rollout first.',
  );
  assert.equal(
    new ErrResourceAlreadyExists({ resource: "app", identifier: "x" })
      .message,
    'cannot create app: a resource with identifier "x" already exists.',
  );
  assert.equal(
    new ErrResourceNotFound({ resource: "user", identifier: "a@b.c" })
      .message,
    'user with identifier "a@b.c" not found.',
  );
});

test("typed error fields stay readable through a wrap", () => {
  const err = new ErrResourceNotFound({ resource: "branch", identifier: "x" });
  const found = errorsAs(errorf("outer: %w", err), ErrResourceNotFound);
  assert.equal(found, err);
  assert.equal(found?.resource, "branch");
  assert.equal(errorsAs(err, ErrResourceAlreadyExists), null);
});
