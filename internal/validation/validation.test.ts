import assert from "node:assert/strict";
import { test } from "node:test";
import { joinErrors, PortError } from "../types/errors.ts";
import {
  displayName,
  errorf,
  gitUrl,
  isValidationError,
  name,
  namePattern,
  numericId,
  rolloutPercentage,
  ValidationError,
} from "./validation.ts";

const maxNameLen = 128;
const maxDisplayNameLen = 255;
const maxPatternLen = 255;
const maxGitUrlLen = 2048;

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail("expected throw");
}

test("TestName_AcceptsValid", () => {
  for (const v of ["staging", "branch-1", "feature_x", "1.0.0", "prod.eu", "a".repeat(maxNameLen)]) {
    name("branchName", v);
  }
});

test("TestName_Rejects", async (t) => {
  const cases: Record<string, string> = {
    empty: "",
    "too long": "a".repeat(maxNameLen + 1),
    // Reserved as the wildcard of API key access rules, so a branch can
    // never be named something a rule pattern already means.
    wildcard: "pr-*",
    "bare wildcard": "*",
    slash: "feature/x",
    backslash: "feature\\x",
    dot: ".",
    dotdot: "..",
    "control char": "bad\u0001name",
    "null byte": "bad\u0000name",
    newline: "bad\nname",
    tab: "bad\tname",
    "carriage return": "bad\rname",
  };
  for (const [caseName, value] of Object.entries(cases)) {
    await t.test(caseName, () => {
      const err = thrown(() => name("branchName", value));
      // Must be a ValidationError so handlers map it to 400.
      assert.ok(isValidationError(err));
      assert.ok(err instanceof ValidationError);
      assert.ok(err.message.includes("branchName"));
      assert.equal(err.field, "branchName");
    });
  }
});

test("TestNamePattern_AcceptsWildcards", () => {
  // Everything name accepts, plus the wildcard forms and the wider length
  // cap that lets a rule name a legacy branch longer than maxNameLen.
  for (const v of ["staging", "*", "pr-*", "*-eu", "pr-*-eu", "a*b*c", "a".repeat(maxPatternLen)]) {
    namePattern("pattern", v);
  }
});

test("TestNamePattern_RejectsWhatNameRejects", async (t) => {
  const cases: Record<string, string> = {
    empty: "",
    "too long": "a".repeat(maxPatternLen + 1),
    slash: "feature/*",
    dotdot: "..",
    "control char": "bad\nname",
  };
  for (const [caseName, value] of Object.entries(cases)) {
    await t.test(caseName, () => {
      assert.ok(isValidationError(thrown(() => namePattern("pattern", value))));
    });
  }
});

test("TestDisplayName_AcceptsValid", () => {
  for (const v of ["Production", "My App", "Café EU", "app (staging)", "tabbed\tname"]) {
    displayName("name", v);
  }
});

test("TestDisplayName_Rejects", async (t) => {
  const cases: Record<string, string> = {
    empty: "",
    "whitespace only": "   ",
    "too long": "a".repeat(maxDisplayNameLen + 1),
    "control char": "bad\u0001name",
    "null byte": "bad\u0000name",
    newline: "line\nbreak",
  };
  for (const [caseName, value] of Object.entries(cases)) {
    await t.test(caseName, () => {
      assert.ok(isValidationError(thrown(() => displayName("name", value))));
    });
  }
});

test("TestGitURL_NormalizesRepositoryURLs", async (t) => {
  const cases: Record<string, { input: string; want: string }> = {
    github: { input: "https://github.com/acme/mobile", want: "https://github.com/acme/mobile" },
    "trailing slash": { input: "https://gitlab.com/acme/mobile/", want: "https://gitlab.com/acme/mobile" },
    "git suffix": { input: "https://bitbucket.org/acme/mobile.git", want: "https://bitbucket.org/acme/mobile" },
    "self hosted": { input: "http://git.internal:8080/team/mobile", want: "http://git.internal:8080/team/mobile" },
    "clear setting": { input: "   ", want: "" },
    // Go url.Parse drops a trailing "#" (empty fragment), and GitURL only
    // rejects a non-empty fragment; verified against the Go original.
    "empty fragment": { input: "https://github.com/acme/mobile#", want: "https://github.com/acme/mobile" },
    "uppercase scheme": { input: "HTTPS://github.com/acme/mobile", want: "https://github.com/acme/mobile" },
  };
  for (const [caseName, tc] of Object.entries(cases)) {
    await t.test(caseName, () => {
      assert.equal(gitUrl("gitUrl", tc.input), tc.want);
    });
  }
});

test("TestGitURL_RejectsUnsafeOrNonWebURLs", async (t) => {
  const cases: Record<string, string> = {
    "ssh remote": "git@github.com:acme/mobile.git",
    "file URL": "file:///tmp/mobile",
    "missing host": "https:///acme/mobile",
    "missing repo": "https://github.com",
    credentials: "https://user:token@github.com/acme/mobile",
    query: "https://github.com/acme/mobile?token=secret",
    fragment: "https://github.com/acme/mobile#readme",
    "control char": "https://github.com/acme/mobile\nother",
    "over max length": "https://github.com/acme/" + "a".repeat(maxGitUrlLen),
    "force query": "https://github.com/acme/mobile?",
    "only git suffix": "https://github.com/.git",
  };
  for (const [caseName, value] of Object.entries(cases)) {
    await t.test(caseName, () => {
      const err = thrown(() => gitUrl("gitUrl", value));
      assert.ok(isValidationError(err));
      assert.ok(err instanceof Error && err.message.includes("gitUrl"));
    });
  }
});

test("TestNumericID", async (t) => {
  for (const v of ["1", "42", "9223372036854775807"]) {
    numericId("apiKeyId", v);
  }
  const cases: Record<string, string> = {
    empty: "",
    "non-numeric": "branch-2-id",
    zero: "0",
    negative: "-5",
    float: "1.5",
    overflow: "99999999999999999999999",
  };
  for (const [caseName, v] of Object.entries(cases)) {
    await t.test(caseName, () => {
      assert.ok(isValidationError(thrown(() => numericId("apiKeyId", v))));
    });
  }
});

test("TestRolloutPercentage", async (t) => {
  for (const v of ["1", "50", "99", "100"]) {
    assert.ok(rolloutPercentage("rolloutPercentage", v) > 0);
  }
  const cases: Record<string, string> = {
    empty: "",
    zero: "0",
    negative: "-5",
    "over 100": "101",
    "non-numeric": "abc",
    float: "20.5",
  };
  for (const [caseName, v] of Object.entries(cases)) {
    await t.test(caseName, () => {
      const err = thrown(() => rolloutPercentage("rolloutPercentage", v));
      assert.ok(isValidationError(err));
      assert.ok(err instanceof Error && err.message.includes("rolloutPercentage"));
    });
  }
});

test("TestError_IsDetectableAcrossWrapping", () => {
  // errorsAs must see through wrapping so a service that wraps a
  // validation error still maps to 400.
  const base = errorf("keysConfig", "mode is required");
  const wrapped = joinErrors(new PortError("context"), base);
  assert.ok(isValidationError(wrapped));
  assert.equal(base.field, "keysConfig");
  assert.equal(base.message, "keysConfig: mode is required");
  assert.equal(base.messageText, "mode is required");
  assert.ok(!isValidationError(new PortError("plain")));
  assert.ok(!isValidationError(null));
});

test("byte length caps, not code units", () => {
  // U+00E9 is 2 UTF-8 bytes: 64 of them hit maxNameLen exactly.
  name("branchName", "é".repeat(64));
  assert.ok(isValidationError(thrown(() => name("branchName", "é".repeat(65)))));
});

test("errorf formats with %q", () => {
  const err = errorf("field", "must not contain %q", "*");
  assert.equal(err.message, 'field: must not contain "*"');
  assert.equal(errorf("", "plain").message, "plain");
});

test("lone surrogates are ValidationErrors (400), never TypeErrors (500)", () => {
  // A lone surrogate cannot be encoded as UTF-8 and has no Go
  // counterpart; every entry point maps it to the caller-facing
  // validation shape. Astral pairs are valid input.
  for (const bad of ["\ud800", "ok\udc00", "\udfff"]) {
    for (const fn of [
      () => name("branchName", bad),
      () => namePattern("pattern", bad),
      () => displayName("name", bad),
      () => gitUrl("gitUrl", `https://github.com/acme/${bad}`),
      () => rolloutPercentage("rolloutPercentage", bad),
      () => numericId("apiKeyId", bad),
    ]) {
      const err = thrown(fn);
      assert.ok(isValidationError(err), String(err));
      assert.ok(err instanceof ValidationError);
      assert.equal(err.messageText, "must be valid UTF-8");
    }
  }
  name("branchName", "𝄞-branch");
  displayName("name", "𝄞 App");
});
