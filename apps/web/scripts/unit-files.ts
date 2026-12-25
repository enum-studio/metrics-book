import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The files of the Vitest `unit` project, as vite.config.ts names them. */
const UNIT = [
  "src/**/*.test.{ts,tsx}",
  "src/**/*_security_test.{ts,tsx}",
  "scripts/**/*.test.ts",
];

/**
 * Whether a test's source opens a browser: it imports Playwright's test package, or
 * a helper that opens one for it, whose name ends in `-browser`.
 */
export function opensBrowser(source: string): boolean {
  return /^import\b[^;]*?from\s+["'](?:@playwright\/test|\.{1,2}\/[^"']*-browser)["']/m.test(
    source,
  );
}

/**
 * The unit tests in two halves: those that open a browser, and the rest. The
 * release checks on GitHub run the rest, where no browser is installed, and a
 * test server runs the browser half before a release.
 */
export function unitFiles(root: string): {
  browser: string[];
  plain: string[];
} {
  const browser: string[] = [];
  const plain: string[] = [];
  const files = globSync(UNIT, { cwd: root })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !/\.stack\.test\.tsx?$/.test(file))
    .sort();
  for (const file of files) {
    const source = readFileSync(join(root, file), "utf8");
    (opensBrowser(source) ? browser : plain).push(file);
  }
  return { browser, plain };
}
