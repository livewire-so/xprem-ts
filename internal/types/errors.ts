// Shared error convention for the port (PORTING.md section 5, decision
// D-1). This module is dependency-free on purpose: every translated
// package imports the base type from here instead of importing another
// package just for it. There is exactly one PortError definition in the
// tree; shard-local copies and `.sentinel` properties are forbidden.
//
// Sentinel rule: a Go sentinel `ErrFoo` becomes an exported singleton
// instance of PortError (or a subclass) in the TS file mirroring the Go
// file that defines it, with `code` equal to the Go sentinel name
// verbatim:
//
//   export const errFoo = new PortError("foo failed", { code: "ErrFoo" });
//
// Identity is the check, never the code string and never the message:
// two same-named sentinels from different packages share a code and
// must not match each other, and a re-created error carrying the same
// code is not the sentinel. Use errorsIs(err, errFoo) /
// errorsAs(err, SomeErrorClass) for every check; direct
// `err.cause === sentinel`, outermost-only `instanceof`, and message
// substring checks are forbidden. There is no central sentinel
// registry file; the registry is the set of exported sentinels.
//
// Ad-hoc Go errors (`fmt.Errorf` without a sentinel, `errors.New` at
// the site) map to a fresh PortError with the default code "Error" and
// the exact Go message. Inventing a per-site code creates a checkable
// identity Go does not have. Wrapping (`fmt.Errorf("...: %w", err)`)
// maps to a fresh PortError whose message is the full wrapped text and
// whose causes carry the wrapped error(s), one branch per %w verb.
//
// Throwing a non-Error value is forbidden. `error.stack` text is not a
// contract and must not be parsed; `error.name` equals the class name.

export interface PortErrorOptions {
  code?: string;
  causes?: unknown[];
}

export class PortError extends Error {
  readonly code: string;
  readonly causes: unknown[];

  constructor(message: string, options?: PortErrorOptions) {
    super(message);
    this.name = new.target.name;
    this.code = options?.code ?? "Error";
    // Copy so later mutation of the caller's array cannot rewrite the
    // branch set of an error already thrown or shared as a sentinel.
    this.causes = options?.causes ? [...options.causes] : [];
    if (this.causes.length > 0) {
      // Standard `cause` mirrors causes[0] for tooling; the full tree
      // lives in `causes` and is what errorsIs/errorsAs walk.
      this.cause = this.causes[0];
    }
  }
}

// errorsIs mirrors Go errors.Is: identity match against the error
// itself or a branch of its cause tree, depth-first, node before
// branches, branches left to right. A Go Unwrap() error method maps to
// a single-entry causes array, so it is covered by the same walk. No
// MIT code at the pin defines a custom Is method; if upstream adds
// one, its port must extend this walk at the same position Go checks
// it (after identity, before unwrapping) rather than bypass it.
export function errorsIs(err: unknown, target: unknown): boolean {
  if (err === target) {
    return true;
  }
  if (err instanceof PortError) {
    for (const cause of err.causes) {
      if (errorsIs(cause, target)) {
        return true;
      }
    }
  } else if (err instanceof Error && err.cause !== undefined) {
    return errorsIs(err.cause, target);
  }
  return false;
}

// errorsAs mirrors Go errors.As: the first error in the tree
// (depth-first, node before branches, branches left to right)
// assignable to the target class, or null. Typed struct errors (a Go
// error struct with fields callers read) become PortError subclasses
// carrying those fields and are matched through here, so fields stay
// readable through a wrap.
export function errorsAs<T extends Error>(
  err: unknown,
  targetClass: new (...args: never[]) => T,
): T | null {
  if (err instanceof targetClass) {
    return err;
  }
  if (err instanceof PortError) {
    for (const cause of err.causes) {
      const found = errorsAs(cause, targetClass);
      if (found !== null) {
        return found;
      }
    }
  } else if (err instanceof Error && err.cause !== undefined) {
    return errorsAs(err.cause, targetClass);
  }
  return null;
}

// joinErrors mirrors Go errors.Join: a PortError whose causes are the
// non-nil branches and whose message joins theirs with "\n", or null
// when every branch is nil. Branch order is preserved, so errorsIs
// and errorsAs traverse joined siblings in Go's order.
export function joinErrors(...errs: unknown[]): PortError | null {
  const present = errs.filter((e) => e !== null && e !== undefined);
  if (present.length === 0) {
    return null;
  }
  const message = present
    .map((e) => (e instanceof Error ? e.message : String(e)))
    .join("\n");
  return new PortError(message, { causes: present });
}
