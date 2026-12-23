import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

// The tarball npm would publish, used from a folder outside the workspace: what
// an app in another repository installs.
const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
let outside: string;
let installed: string;
let files: string[];

beforeAll(() => {
  outside = mkdtempSync(join(tmpdir(), "mb-app-"));
  const stdout = execFileSync(
    "pnpm",
    ["pack", "--json", "--pack-destination", outside],
    { cwd: PACKAGE, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  // The prepack build may print before the JSON document.
  const packed = JSON.parse(stdout.slice(stdout.indexOf("{"))) as {
    filename: string;
    files: { path: string }[];
  };
  files = packed.files.map(({ path }) => path).sort();
  installed = join(outside, "node_modules/@metrics-book/app");
  mkdirSync(installed, { recursive: true });
  execFileSync("tar", [
    "-xzf",
    join(outside, packed.filename.split("/").at(-1) ?? ""),
    "-C",
    installed,
    "--strip-components",
    "1",
  ]);
  cpSync(
    realpathSync(join(PACKAGE, "node_modules/jose")),
    join(outside, "node_modules/jose"),
    { recursive: true, dereference: true },
  );
  writeFileSync(join(outside, "package.json"), '{"type": "module"}\n');
}, 120_000);
afterAll(() => {
  rmSync(outside, { recursive: true, force: true });
});

it("packs the two entries, their types and the vectors, and nothing else", () => {
  expect(files).toEqual([
    "LICENSE",
    "README.md",
    "dist/browser.d.ts",
    "dist/browser.js",
    "dist/server.d.ts",
    "dist/server.js",
    "package.json",
    "vectors.json",
  ]);
});

it("gives the page's entry no dependency, so any bundler or none can serve it", () => {
  expect(readFileSync(join(installed, "dist/browser.js"), "utf8")).not.toMatch(
    /^\s*import\b/mu,
  );
});

it("runs and types for an app outside this repository", () => {
  writeFileSync(
    join(outside, "app.ts"),
    [
      'import { connect, type MetricsBook } from "@metrics-book/app/browser";',
      'import { metricsBook, need, type Person, Refused } from "@metrics-book/app/server";',
      'import vectors from "@metrics-book/app/vectors.json" with { type: "json" };',
      "const { person } = metricsBook({ stack: vectors.stack, origin: vectors.origin });",
      "export const open = (): MetricsBook => connect({ stack: vectors.stack });",
      "export async function ask(request: Request): Promise<Person> {",
      '  const who = await person(request); need(who, "see_orders"); return who;',
      "}",
      "const error: unknown = await ask(new Request(vectors.origin)).catch((cause: unknown) => cause);",
      "console.log(error instanceof Refused && error.status);",
    ].join("\n"),
  );
  execFileSync(
    join(PACKAGE, "node_modules/.bin/tsc"),
    [
      ...["--noEmit", "--strict", "--target", "es2024", "--module", "nodenext"],
      ...["--lib", "es2024,dom,dom.iterable", "app.ts"],
    ],
    { cwd: outside, stdio: "inherit" },
  );
  expect(
    execFileSync(process.execPath, ["app.ts"], {
      cwd: outside,
      encoding: "utf8",
    }).trim(),
  ).toBe("401");
});
