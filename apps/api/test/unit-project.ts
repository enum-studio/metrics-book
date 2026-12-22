import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  createSourceFile,
  forEachChild,
  isAsExpression,
  isCallExpression,
  isElementAccessExpression,
  isExportDeclaration,
  isIdentifier,
  isImportDeclaration,
  isImportSpecifier,
  isNamespaceImport,
  isNonNullExpression,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isSatisfiesExpression,
  isStringLiteral,
  isStringLiteralLike,
  type Node,
  preProcessFile,
  resolveModuleName,
  ScriptTarget,
  SyntaxKind,
  sys,
} from "typescript";

// Check local dependencies too, so a helper cannot silently turn a unit into a
// database test. External database drivers are refused before module loading.
const BLOCKED =
  /_security_test\.|\/src\/db\/|\/test\/(database|worker-database|global-setup)\./i;
const BARE = new Set([
  "vitest",
  "typescript",
  "zod",
  "pg-connection-string",
  "@metrics-book/charts",
  "@metrics-book/charts/drawn-refs",
  "@metrics-book/charts/block-view",
  "@metrics-book/charts/page-filters",
  "@metrics-book/charts/page-queries",
  "@metrics-book/charts/profit-and-loss",
  "@metrics-book/charts/table-breakdown",
  "@metrics-book/charts/waterfall",
  "node:fs",
  "node:async_hooks",
  "node:crypto",
  "node:os",
  "node:path",
  "node:perf_hooks",
]);
const LOADERS = new Set(
  "createRequire importActual importMock getBuiltinModule Function eval Worker require binding dlopen Reflect constructor".split(
    " ",
  ),
);
const MOCKS = new Set("mock doMock".split(" "));
const VITEST = new Set("vi vitest".split(" "));
const EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".json"]);
function unwrap(node: Node): Node {
  while (
    isParenthesizedExpression(node) ||
    isAsExpression(node) ||
    isNonNullExpression(node) ||
    isSatisfiesExpression(node)
  )
    node = node.expression;
  return node;
}
export function assertUnitImports(files: string[], seen = new Set<string>()) {
  for (const file of files) {
    const path = resolve(file);
    if (BLOCKED.test(path)) throw new Error(`Not a unit dependency: ${path}`);
    if (seen.has(path)) continue;
    seen.add(path);
    const text = readFileSync(path, "utf8");
    const erased: Node[] = [];
    function inspect(node: Node): void {
      if (
        (isImportDeclaration(node) &&
          node.importClause?.phaseModifier === SyntaxKind.TypeKeyword) ||
        (isExportDeclaration(node) && node.isTypeOnly)
      ) {
        erased.push(node);
        return;
      }
      if (isIdentifier(node) && LOADERS.has(node.text))
        throw new Error(`Not a unit dependency: ${path} uses ${node.text}`);
      if (isIdentifier(node) && VITEST.has(node.text)) {
        let receiver: Node = node;
        while (isParenthesizedExpression(receiver.parent))
          receiver = receiver.parent;
        if (
          !(isImportSpecifier(node.parent) && !node.parent.propertyName) &&
          !(
            isPropertyAccessExpression(receiver.parent) &&
            receiver.parent.expression === receiver
          )
        )
          throw new Error(`Not a unit dependency: ${path} aliases Vitest`);
      }
      if (
        isImportDeclaration(node) &&
        isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text === "vitest" &&
        node.importClause?.namedBindings &&
        isNamespaceImport(node.importClause.namedBindings)
      )
        throw new Error(
          `Not a unit dependency: ${path} imports a Vitest namespace`,
        );
      if (
        (isStringLiteralLike(node) &&
          (LOADERS.has(node.text) || MOCKS.has(node.text))) ||
        (isElementAccessExpression(node) &&
          ["process", "globalThis", "global", "self"].includes(
            unwrap(node.expression).getText(),
          )) ||
        (isPropertyAccessExpression(node) &&
          VITEST.has(unwrap(node.expression).getText()) &&
          MOCKS.has(node.name.text))
      )
        throw new Error(
          `Not a unit dependency: ${path} uses a restricted module loader`,
        );
      if (isCallExpression(node)) {
        const target = unwrap(node.expression);
        const argument = node.arguments[0];
        if (
          target.kind === SyntaxKind.ImportKeyword &&
          (node.arguments.length !== 1 ||
            !argument ||
            !isStringLiteral(argument))
        )
          throw new Error(
            `Not a unit dependency: ${path} uses a non-literal module load`,
          );
      }
      forEachChild(node, inspect);
    }
    inspect(createSourceFile(path, text, ScriptTarget.Latest, true));
    const imports = preProcessFile(text, true, true);
    for (const { fileName, pos, end } of imports.importedFiles) {
      if (erased.some((node) => node.pos <= pos && end <= node.end)) continue;
      if (!fileName.startsWith(".")) {
        if (!BARE.has(fileName))
          throw new Error(`Not a unit dependency: ${fileName}`);
        continue;
      }
      if (BLOCKED.test(resolve(dirname(path), fileName)))
        throw new Error(`Not a unit dependency: ${fileName}`);
      const resolution = resolveModuleName(fileName, path, {}, sys);
      const resolved = resolution.resolvedModule;
      if (!resolved) throw new Error(`Unresolved unit dependency: ${fileName}`);
      // Declarations and unchecked runtime files cannot prove the import graph.
      if (!EXTENSIONS.has(resolved.extension))
        throw new Error(`Not a unit dependency: ${fileName}`);
      if (resolved.resolvedFileName.endsWith(".json")) continue;
      assertUnitImports([resolved.resolvedFileName], seen);
    }
  }
}
