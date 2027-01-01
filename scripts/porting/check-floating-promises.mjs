// Floating/misused promise gate (PORTING.md section 6, stage 12).
//
// Section 6: every promise is awaited, returned, or explicitly
// handed to a supervised background mechanism with error handling;
// an async function must not be passed where a void callback is
// expected (its rejection would have no observer). Both need type
// information, so this gate uses the pinned TypeScript compiler API
// (already a devDependency for `tsc --noEmit`) instead of adding an
// ESLint stack as a new dependency (section 12: new dependencies
// need a gap-inventory entry). The semantics mirror
// @typescript-eslint/no-floating-promises and
// no-misused-promises, narrowed to the forms that are unambiguous:
//
//   floating  an expression statement whose type is promise-like
//             (thenable), unless it is an assignment (the promise
//             is stored for a later observer), a `void` expression
//             (the explicit supervised-background acknowledgement;
//             the supervision itself is reviewed, as with
//             typescript-eslint's ignoreVoid default), or a chain
//             ending in .catch(...) / .then(onOk, onErr) (rejection
//             already handled). Logical/conditional/comma statement
//             expressions are checked leaf by leaf.
//   misused   a call argument whose type returns a promise passed
//             to a parameter typed as a void-returning function
//             (every signature of the parameter type returns
//             void/undefined). Parameters that also accept a
//             promise-returning function do not fire.
//
// Scope: production files in tsconfig.json (mirrored, entry,
// platform). Test files are out of scope: node:test's test()
// returns a promise the runner supervises, and test bodies are not
// shipped behavior. ee/ and apps/ are not in tsconfig and never
// read.
//
// Usage: node scripts/porting/check-floating-promises.mjs
//          [--root <repo-root>]
// Requires node_modules/typescript (npm ci) in this repository.

import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
let ts;
try {
  ts = require("typescript");
} catch {
  console.error(
    "check-floating-promises: typescript not installed; run npm ci first",
  );
  process.exit(2);
}

const args = process.argv.slice(2);
const rootIdx = args.indexOf("--root");
const root = rootIdx >= 0 && rootIdx + 1 < args.length
  ? args[rootIdx + 1]
  : join(dirname(fileURLToPath(import.meta.url)), "..", "..");

const configPath = join(root, "tsconfig.json");
const config = ts.readConfigFile(configPath, ts.sys.readFile);
if (config.error) {
  console.error(
    `check-floating-promises: cannot read ${configPath}: ` +
      ts.flattenDiagnosticMessageText(config.error.messageText, " "),
  );
  process.exit(2);
}
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
const program = ts.createProgram(parsed.fileNames, parsed.options);
const checker = program.getTypeChecker();

function isPromiseLike(type) {
  if (type.isUnion()) return type.types.some(isPromiseLike);
  const then = type.getProperty("then");
  if (!then) return false;
  const decl = then.valueDeclaration ?? then.declarations?.[0];
  if (!decl) return false;
  return checker.getTypeOfSymbolAtLocation(then, decl)
    .getCallSignatures().length > 0;
}

function returnsPromise(type) {
  if (type.isUnion()) return type.types.some(returnsPromise);
  return type.getCallSignatures()
    .some((sig) => isPromiseLike(sig.getReturnType()));
}

// True only when every callable shape of the parameter type returns
// void/undefined, i.e. a promise returned by the argument would
// have no observer. A union with a promise-accepting constituent
// is not void-only.
function expectsVoidFunction(type) {
  if (type.isUnion()) return type.types.every(expectsVoidFunction);
  const sigs = type.getCallSignatures();
  return sigs.length > 0 && sigs.every((sig) => {
    const ret = sig.getReturnType();
    return (ret.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined)) !== 0;
  });
}

const ASSIGNMENT_OPS = new Set([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.BarEqualsToken,
  ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken,
]);

function unwrap(expr) {
  while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
  return expr;
}

// Leaf expressions of a statement that could each produce the
// statement's promise: a && b, a || b, a ?? b, a ? b : c, (a, b).
function statementLeaves(expr, out = []) {
  expr = unwrap(expr);
  if (ts.isBinaryExpression(expr) &&
      (expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
       expr.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
       expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
       expr.operatorToken.kind === ts.SyntaxKind.CommaToken)) {
    statementLeaves(expr.left, out);
    statementLeaves(expr.right, out);
  } else if (ts.isConditionalExpression(expr)) {
    statementLeaves(expr.whenTrue, out);
    statementLeaves(expr.whenFalse, out);
  } else {
    out.push(expr);
  }
  return out;
}

function rejectionHandled(expr) {
  if (!ts.isCallExpression(expr)) return false;
  const callee = unwrap(expr.expression);
  if (!ts.isPropertyAccessExpression(callee)) return false;
  if (callee.name.text === "catch") return true;
  return callee.name.text === "then" && expr.arguments.length >= 2;
}

const failures = [];
let checkedFiles = 0;
for (const sf of program.getSourceFiles()) {
  if (sf.isDeclarationFile) continue;
  const rel = relative(root, sf.fileName);
  if (rel.startsWith("..") || rel.startsWith("node_modules/")) continue;
  if (/\.test\.tsx?$/.test(rel) || /(^|\/)test_helpers\.ts$/.test(rel)) continue;
  if (rel.split("/").includes("ee")) continue;
  checkedFiles++;
  const report = (node, kind, detail) => {
    const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart());
    failures.push(`${rel}:${line + 1}:${character + 1} ${kind}: ${detail}`);
  };
  const visit = (node) => {
    if (ts.isExpressionStatement(node)) {
      const expr = unwrap(node.expression);
      if (!ts.isVoidExpression(expr)) {
        for (const leaf of statementLeaves(expr)) {
          if (ts.isVoidExpression(leaf)) continue;
          if (ts.isBinaryExpression(leaf) &&
              ASSIGNMENT_OPS.has(leaf.operatorToken.kind)) continue;
          if (rejectionHandled(leaf)) continue;
          if (isPromiseLike(checker.getTypeAtLocation(leaf))) {
            report(leaf, "floating promise",
              "await it, return it, store it, handle its rejection, " +
              "or hand it to a supervised mechanism with void");
          }
        }
      }
    }
    if (ts.isCallExpression(node)) {
      const sig = checker.getResolvedSignature(node);
      if (sig && sig.parameters.length > 0) {
        node.arguments.forEach((arg, i) => {
          const param = sig.parameters[Math.min(i, sig.parameters.length - 1)];
          const paramType = checker.getTypeOfSymbolAtLocation(param, node);
          if (expectsVoidFunction(paramType) &&
              returnsPromise(checker.getTypeAtLocation(arg))) {
            report(arg, "misused promise",
              "async function passed where a void callback is " +
              "expected; its rejection would be unobserved");
          }
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

if (failures.length) {
  console.error(`floating-promise gate failed (${failures.length}):`);
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log(
  `floating-promise gate passed (${checkedFiles} production files, ` +
    "floating=0, misused=0)",
);
