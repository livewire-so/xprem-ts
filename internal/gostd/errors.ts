// Go stdlib emulation home (PORTING.md D-20, frozen at stage 4).
//
// This module is deliberately dependency-free: it does not import
// internal/types/errors.ts, so the stdlib layer can never form an import
// cycle with the packages that consume it. GoStdError mirrors the frozen
// PortError shape (PORTING.md section 5) - readonly `code`, `causes`
// carrying every wrapped branch, and the standard `cause` mirroring
// causes[0] - so tree-walking helpers (errorsIs/errorsAs) traverse gostd
// errors exactly like ported package errors. Message text is byte-identical
// to the Go stdlib error it stands for; `code` is a diagnostic label only
// and is never a matching key.

export class GoStdError extends Error {
  readonly code: string;
  readonly causes: unknown[];

  constructor(message: string, code = "Error", causes: unknown[] = []) {
    super(message);
    this.name = "GoStdError";
    this.code = code;
    this.causes = causes;
    if (causes.length > 0) {
      this.cause = causes[0];
    }
  }
}
