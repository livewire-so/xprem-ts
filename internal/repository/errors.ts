// Port of internal/repository/errors.go. Sentinels are singleton
// PortError instances with code = the Go sentinel name (PORTING.md
// section 5); identity via errorsIs is the check, never the code.
// Typed struct errors are PortError subclasses carrying the Go fields;
// the message is computed at construction (Go recomputes it in
// Error() on every call, so mutating a field after construction is
// the one observable difference).

import { sprintf } from "../gostd/fmt.ts";
import { PortError } from "../types/errors.ts";

// Go runtime panics the repository code can reach (nil dereference,
// negative index/slice bound, negative make cap) surface as thrown
// PortErrors carrying Go's exact panic text, at the same program
// point Go panics: callers must not move the check earlier than the
// dereference/index it stands for, or an error Go returns first
// would be masked by the panic.
export function nilPointerPanic(): PortError {
  return new PortError(
    "runtime error: invalid memory address or nil pointer dereference",
  );
}

export function indexPanic(index: bigint): PortError {
  return new PortError(`runtime error: index out of range [${index}]`);
}

export function sliceBoundsPanic(high: bigint): PortError {
  return new PortError(
    `runtime error: slice bounds out of range [:${high}]`,
  );
}

export function makeSliceCapPanic(): PortError {
  return new PortError("runtime error: makeslice: cap out of range");
}

export const errNotSupportedInStatelessMode = new PortError(
  "operation not supported in stateless mode",
  { code: "ErrNotSupportedInStatelessMode" },
);

export const errSigningKeysChanged = new PortError(
  "signing keys changed or only one active key remains",
  { code: "ErrSigningKeysChanged" },
);

// ErrPublishBlockedByActiveRollout and ErrRolloutSupersededByNewerUpdate are the
// two refusal reasons of the conditional MarkUpdateAsChecked stamp.
export const errPublishBlockedByActiveRollout = new PortError(
  "update cannot become visible: a progressive rollout is active on its branch and runtime version",
  { code: "ErrPublishBlockedByActiveRollout" },
);
export const errRolloutSupersededByNewerUpdate = new PortError(
  "rollout activation refused: another update was published on this branch during the upload",
  { code: "ErrRolloutSupersededByNewerUpdate" },
);

// ErrWouldLeaveNoAdmin is returned by the guarded user delete/demote paths
// when the target is the last remaining admin.
export const errWouldLeaveNoAdmin = new PortError(
  "operation refused: it would leave the dashboard without any admin account",
  { code: "ErrWouldLeaveNoAdmin" },
);

export class ErrBranchHasActiveChannels extends PortError {
  branchName = "";
  channelNames: string[] | null = null;

  constructor(init?: Partial<ErrBranchHasActiveChannels>) {
    const branchName = init?.branchName ?? "";
    const channelNames = init?.channelNames ?? null;
    const channelsList = (channelNames ?? []).join(", ");
    super(
      sprintf(
        "cannot delete branch %q because the following channels are still pointed to it: [%s]. Please unbind or delete these channels first.",
        branchName,
        channelsList,
      ),
      { code: "ErrBranchHasActiveChannels" },
    );
    this.branchName = branchName;
    this.channelNames = channelNames;
  }
}

export class ErrBranchInActiveRollout extends PortError {
  branchName = "";
  channelNames: string[] | null = null;

  constructor(init?: Partial<ErrBranchInActiveRollout>) {
    const branchName = init?.branchName ?? "";
    const channelNames = init?.channelNames ?? null;
    const channelsList = (channelNames ?? []).join(", ");
    super(
      sprintf(
        "cannot delete branch %q because it is serving an active rollout on the following channels: [%s]. Promote or revert these rollouts first.",
        branchName,
        channelsList,
      ),
      { code: "ErrBranchInActiveRollout" },
    );
    this.branchName = branchName;
    this.channelNames = channelNames;
  }
}

// ErrBranchProtected refuses a delete; protection has no effect on what an API
// key may publish.
export class ErrBranchProtected extends PortError {
  branchName = "";

  constructor(init?: Partial<ErrBranchProtected>) {
    const branchName = init?.branchName ?? "";
    super(
      sprintf(
        "cannot delete branch %q because it is protected. Remove its protection first.",
        branchName,
      ),
      { code: "ErrBranchProtected" },
    );
    this.branchName = branchName;
  }
}

export class ErrChannelHasActiveRollout extends PortError {
  channelName = "";

  constructor(init?: Partial<ErrChannelHasActiveRollout>) {
    const channelName = init?.channelName ?? "";
    super(
      sprintf(
        "cannot change the branch mapping of channel %q while it has an active rollout. Promote or revert the rollout first.",
        channelName,
      ),
      { code: "ErrChannelHasActiveRollout" },
    );
    this.channelName = channelName;
  }
}

export class ErrResourceAlreadyExists extends PortError {
  resource = "";
  identifier = "";

  constructor(init?: Partial<ErrResourceAlreadyExists>) {
    const resource = init?.resource ?? "";
    const identifier = init?.identifier ?? "";
    super(
      sprintf(
        "cannot create %s: a resource with identifier %q already exists.",
        resource,
        identifier,
      ),
      { code: "ErrResourceAlreadyExists" },
    );
    this.resource = resource;
    this.identifier = identifier;
  }
}

export class ErrResourceNotFound extends PortError {
  resource = "";
  identifier = "";

  constructor(init?: Partial<ErrResourceNotFound>) {
    const resource = init?.resource ?? "";
    const identifier = init?.identifier ?? "";
    super(sprintf("%s with identifier %q not found.", resource, identifier), {
      code: "ErrResourceNotFound",
    });
    this.resource = resource;
    this.identifier = identifier;
  }
}
