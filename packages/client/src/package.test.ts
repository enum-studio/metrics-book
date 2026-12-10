import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

// The tarball npm publishes, packed the way release.yml packs it, then used
// from a folder outside the workspace: what a custom frontend installs.
const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const SHIPPED = [
  "LICENSE",
  "README.md",
  "dist/index.d.ts",
  "dist/index.js",
  "dist/openapi.json",
  "dist/refusal-codes.d.ts",
  "dist/refusal-codes.js",
  "dist/schema.d.ts",
  "package.json",
];

let outside: string;
let consumer: string;
let packed: { version: string; files: { path: string }[] };

beforeAll(() => {
  outside = mkdtempSync(join(tmpdir(), "mb-client-"));
  const stdout = execFileSync(
    "pnpm",
    ["pack", "--json", "--pack-destination", outside],
    { cwd: PACKAGE, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  // The prepack build may print before the JSON document.
  packed = JSON.parse(stdout.slice(stdout.indexOf("{")));
  consumer = join(outside, "consumer");
  const installed = join(consumer, "node_modules/@metrics-book/client");
  mkdirSync(installed, { recursive: true });
  const tarball = readdirSync(outside).find((name) => name.endsWith(".tgz"));
  if (tarball === undefined) throw new Error("pnpm pack wrote no tarball");
  execFileSync("tar", [
    "-xzf",
    join(outside, tarball),
    "-C",
    installed,
    "--strip-components",
    "1",
  ]);
  writeFileSync(join(consumer, "package.json"), '{"type": "module"}\n');
  // The one runtime dependency and its own, copied as npm would install them.
  const fetcher = realpathSync(join(PACKAGE, "node_modules/openapi-fetch"));
  for (const from of [
    fetcher,
    join(dirname(fetcher), "openapi-typescript-helpers"),
  ]) {
    cpSync(from, join(consumer, "node_modules", basename(from)), {
      recursive: true,
      dereference: true,
    });
  }
}, 120_000);

afterAll(() => {
  rmSync(outside, { recursive: true, force: true });
});

it("packs only the compiled client, its declarations, readme and licence", () => {
  expect(packed.files.map((file) => file.path).sort()).toEqual(SHIPPED);
});

it("publishes a manifest that points at dist and names no workspace", () => {
  const manifest = JSON.parse(
    readFileSync(
      join(consumer, "node_modules/@metrics-book/client/package.json"),
      "utf8",
    ),
  );
  const source = JSON.parse(
    readFileSync(join(PACKAGE, "package.json"), "utf8"),
  );
  expect(manifest.version).toBe(source.version);
  expect(manifest.exports).toEqual({
    ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
    "./openapi.json": "./dist/openapi.json",
  });
  expect(manifest.private).toBeUndefined();
  // A browser library: an engines range would refuse installs under
  // engine-strict or Yarn 1 on any other Node.
  expect(manifest.engines).toBeUndefined();
  expect(manifest.dependencies).toEqual({ "openapi-fetch": "0.17.0" });
  expect(manifest.publishConfig).toEqual({
    access: "public",
    provenance: true,
  });
  expect(manifest.repository).toEqual({
    type: "git",
    url: "git+https://github.com/enum-studio/metrics-book.git",
    directory: "packages/client",
  });
});

it("ships the API's OpenAPI document as an export, equal to the checked-in one", () => {
  const shipped = readFileSync(
    join(consumer, "node_modules/@metrics-book/client/dist/openapi.json"),
    "utf8",
  );
  expect(shipped).toBe(
    readFileSync(join(PACKAGE, "../../apps/api/openapi.json"), "utf8"),
  );
  // A generator reads it from node_modules by the package's own name.
  const probe = join(consumer, "document.mjs");
  writeFileSync(
    probe,
    [
      'import { createRequire } from "node:module";',
      'const document = createRequire(import.meta.url)("@metrics-book/client/openapi.json");',
      "console.log(document.openapi, Object.keys(document.paths).length > 100);",
    ].join("\n"),
  );
  expect(
    execFileSync(process.execPath, [probe], {
      cwd: consumer,
      encoding: "utf8",
    }).trim(),
  ).toBe("3.1.0 true");
});

it("reaches no file outside the package", () => {
  const root = join(consumer, "node_modules/@metrics-book/client/dist");
  for (const name of readdirSync(root)) {
    const text = readFileSync(join(root, name), "utf8");
    expect(text, name).not.toMatch(/\.\.\/|stack\/runner|resource_metadata/u);
    const imports = [...text.matchAll(/from\s+"([^"]+)"/gu)].map(
      (match) => match[1],
    );
    expect(
      imports.filter(
        (path) => path !== "openapi-fetch" && !path?.startsWith("./"),
      ),
      name,
    ).toEqual([]);
  }
});

it("imports createApi, ApiError and read from outside the workspace", () => {
  const probe = join(consumer, "probe.mjs");
  writeFileSync(
    probe,
    [
      'import { ApiError, createApi, read } from "@metrics-book/client";',
      'const api = createApi({ baseUrl: "https://metrics.example.com", token: () => "t" });',
      'if (typeof api.GET !== "function") throw new Error("no GET");',
      'if (typeof read !== "function") throw new Error("no read");',
      'if (!(new ApiError(404, "not_found", "x") instanceof Error)) throw new Error("no ApiError");',
      'console.log("imported");',
    ].join("\n"),
  );
  expect(
    execFileSync(process.execPath, [probe], {
      cwd: consumer,
      encoding: "utf8",
    }).trim(),
  ).toBe("imported");
});

it("type-checks a consumer against the shipped declarations alone", () => {
  writeFileSync(
    join(consumer, "consumer.ts"),
    [
      'import { createApi, read, type components } from "@metrics-book/client";',
      'const api = createApi({ baseUrl: "https://metrics.example.com", token: async () => "t" });',
      'export const me = read(api.GET("/api/v1/me"));',
      // Each expected error fails the check if the types fell back to any,
      // as they would if the declarations reached a file they do not ship.
      "// @ts-expect-error: only the contract's routes exist.",
      'export const nowhere = api.GET("/api/v1/nowhere");',
      'export const provider: components["schemas"]["WarehouseResourceProvider"] = "duckdb";',
      "// @ts-expect-error: the providers are a closed literal union.",
      'export const unknown: components["schemas"]["WarehouseResourceProvider"] = "nowhere";',
    ].join("\n"),
  );
  writeFileSync(
    join(consumer, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "es2024",
        lib: ["es2024", "dom"],
        module: "nodenext",
        moduleResolution: "nodenext",
        types: [],
        strict: true,
        noEmit: true,
        // Checks the shipped declarations too, as a consumer without
        // skipLibCheck does.
        skipLibCheck: false,
      },
      files: ["consumer.ts"],
    }),
  );
  const tsc = join(PACKAGE, "node_modules/typescript/bin/tsc");
  const checked = spawnSync(process.execPath, [tsc, "--project", consumer], {
    cwd: consumer,
    encoding: "utf8",
  });
  expect(checked.stdout + checked.stderr).toBe("");
  expect(checked.status).toBe(0);
}, 60_000);
