// Pilot stub for the PORTING.md section 5 error convention. Throwaway:
// this is the dependency-free module the rulebook names
// (internal/types/errors.ts), reduced to what the D1 pilot exercises.
// Stub cost is recorded separately in docs/porting/pilot/ledger-d1.tsv.

export class PortError extends Error {
  readonly code: string;
  readonly causes: unknown[];

  constructor(message: string, options?: { code?: string; causes?: unknown[] }) {
    super(message);
    this.name = new.target.name;
    this.code = options?.code ?? "";
    this.causes = options?.causes ?? [];
    if (this.causes.length > 0) {
      this.cause = this.causes[0];
    }
  }
}

// errorsIs mirrors Go errors.Is: identity match against the error itself or
// any branch of its cause tree, depth-first, node before branches.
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

// errorsAs mirrors Go errors.As: first error in the tree (depth-first, node
// before branches) assignable to the target class, or null.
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

// joinErrors mirrors Go errors.Join for the pilot: a PortError whose causes
// are the non-nil branches and whose message joins theirs with "\n".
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
