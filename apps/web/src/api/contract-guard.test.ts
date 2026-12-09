import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Every call the app may make outside src/api/client.ts, with why. */
export const ALLOWED: Readonly<Record<string, string>> = {
  "shell/brand.ts":
    "reads the project's brand files under /brand/, which are static files and no part of the contract",
};

const CALL =
  /\bfetch\s*\(|\bXMLHttpRequest\b|\bEventSource\b|new\s+WebSocket\b/u;
const EXEMPT = /(\.test\.tsx?|_test\.tsx?|\.fixture\.ts|test-[\w-]+\.tsx?)$/u;

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(dir, entry.name))
      : /\.tsx?$/u.test(entry.name)
        ? [join(dir, entry.name)]
        : [],
  );
}

/** Source files that reach the network without the typed client. */
export function offenders(root: string): string[] {
  return files(root)
    .map((file) => relative(root, file))
    .filter(
      (name) =>
        name !== "api/client.ts" &&
        !EXEMPT.test(name) &&
        !(name in ALLOWED) &&
        CALL.test(readFileSync(join(root, name), "utf8")),
    );
}

it("calls the network only through src/api/client.ts, apart from the named allow list", () => {
  expect(offenders(SRC)).toEqual([]);
});

it("keeps every allow list entry a live file with a reason", () => {
  for (const [name, reason] of Object.entries(ALLOWED)) {
    expect(reason.length).toBeGreaterThan(10);
    expect(readFileSync(join(SRC, name), "utf8")).toMatch(CALL);
  }
});
