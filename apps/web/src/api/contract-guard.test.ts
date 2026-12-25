import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
/** @metrics-book/client, the one transport: openapi-fetch's fetch, typed by the contract. */
const CLIENT = join(SRC, "../../../packages/client/src");

/** Every call the app may make outside @metrics-book/client, with why. */
export const ALLOWED: Readonly<Record<string, string>> = {
  "boot.ts":
    "replays, byte for byte, a page read @metrics-book/client sent before, so it can start before the client's script arrives; the page then checks it is the read it asks for (pages/early-read.ts)",
  "pages/blocks/table/live-ask.ts":
    "asks a declared app itself, at the origin its file names, for what a page shows live from it; the api calls no app, and the app's answer is no part of the contract. It sends no cookie, follows no redirect and reads a bounded answer (docs/security/agents.md, rule 4)",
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
export function offenders(
  root: string,
  allowed: Readonly<Record<string, string>> = ALLOWED,
): string[] {
  return files(root)
    .map((file) => relative(root, file))
    .filter(
      (name) =>
        !EXEMPT.test(name) &&
        !(name in allowed) &&
        CALL.test(readFileSync(join(root, name), "utf8")),
    );
}

it("calls the network only through @metrics-book/client, apart from the named allow list", () => {
  expect(offenders(SRC)).toEqual([]);
});

it("keeps the client package to openapi-fetch's own fetch, with no call of its own", () => {
  expect(files(CLIENT).length).toBeGreaterThan(0);
  expect(offenders(CLIENT, {})).toEqual([]);
});

it("refuses a planted call, in src/api/client.ts too", () => {
  const root = mkdtempSync(join(tmpdir(), "mb-contract-guard-"));
  try {
    mkdirSync(join(root, "api"));
    writeFileSync(join(root, "api/client.ts"), 'await fetch("/api/v1/x");\n');
    writeFileSync(join(root, "planted.tsx"), "new EventSource('/api/v1/x');\n");
    writeFileSync(join(root, "planted.test.ts"), 'await fetch("/x");\n');
    expect(offenders(root).sort()).toEqual(["api/client.ts", "planted.tsx"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps every allow list entry a live file with a reason", () => {
  for (const [name, reason] of Object.entries(ALLOWED)) {
    expect(reason.length).toBeGreaterThan(10);
    expect(readFileSync(join(SRC, name), "utf8")).toMatch(CALL);
  }
});
