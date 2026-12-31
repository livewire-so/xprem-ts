// Minimal ambient declarations for the test runner surface gostd tests
// use, so `tsc --noEmit` passes with no installed dependencies. Remove
// this file when @types/node joins the tree (it declares the same
// modules with the full surface).
// TODO(port): replace with @types/node once the dependency lands (D-20).

declare module "node:test" {
  export function test(
    name: string,
    fn: () => void | Promise<void>,
  ): void;
}

declare module "node:assert/strict" {
  interface AssertStrict {
    (value: unknown, message?: string): asserts value;
    equal(actual: unknown, expected: unknown, message?: string): void;
    notEqual(actual: unknown, expected: unknown, message?: string): void;
    deepEqual(actual: unknown, expected: unknown, message?: string): void;
    ok(value: unknown, message?: string): asserts value;
    match(value: string, regexp: RegExp, message?: string): void;
    throws(
      fn: () => unknown,
      error?:
        | RegExp
        | ((err: unknown) => boolean)
        | (abstract new (...args: never[]) => Error),
      message?: string,
    ): void;
  }
  const assert: AssertStrict;
  export default assert;
}

// TextEncoder is a platform global on Node, Bun, and edge runtimes;
// declared here so the lib set stays ES2022-only.
declare class TextEncoder {
  encode(input?: string): Uint8Array;
}
