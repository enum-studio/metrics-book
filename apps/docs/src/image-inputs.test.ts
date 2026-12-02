// The API image builds a deployment's docs from apps/docs and only the files
// of apps/site that its docs stage copies (apps/api/Dockerfile) and its ignore
// file lets through (apps/api/Dockerfile.dockerignore). A docs file that comes
// to import one more site file breaks the image, and a merge to main then
// cannot deploy. This follows every relative import from the docs a deployment
// builds into apps/site, transitively, and holds each file to both lists.
// The public build's own parts (the site's header, footer and theme) are left
// out: only apps/site's build reaches them, and it has the whole tree.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { themeComponents } from "./light-by-default.mjs";

const DOCS = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = resolve(DOCS, "../..");
const CONFIG = join(DOCS, "astro.config.mjs");
const SOURCE = /\.(?:astro|ts|mjs|js|mdx|md)$/;
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g;

/** The components the config registers for the public build alone. */
function publicOnly(): Set<string> {
  const config = readFileSync(CONFIG, "utf8");
  const named = [
    ...config.matchAll(/"\.\/(src\/components\/Public\w+\.astro)"/g),
  ].map((m) => m[1]);
  const theme = Object.values(themeComponents(true)).map((path) =>
    path.replace(/^\.\//, ""),
  );
  return new Set([...named, ...theme].map((path) => join(DOCS, path)));
}

function files(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return files(path);
    return SOURCE.test(entry.name) && !entry.name.includes(".test.")
      ? [path]
      : [];
  });
}

function resolveImport(from: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = resolve(dirname(from), specifier.split("?")[0] ?? "");
  return [
    base,
    `${base}.ts`,
    `${base}.mjs`,
    `${base}.astro`,
    join(base, "index.ts"),
  ].find((path) => existsSync(path) && statSync(path).isFile());
}

/** Every apps/site file a deployment's docs build reads, by repository path. */
function siteFilesReached(): string[] {
  const skip = publicOnly();
  const queue = [
    CONFIG,
    ...files(join(DOCS, "src")).filter((path) => !skip.has(path)),
  ];
  const seen = new Set<string>(queue);
  const site = new Set<string>();
  for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
    if (!SOURCE.test(path)) continue;
    for (const match of readFileSync(path, "utf8").matchAll(IMPORT)) {
      const target = resolveImport(path, match[1]);
      if (target === undefined || seen.has(target)) continue;
      seen.add(target);
      queue.push(target);
      if (!target.startsWith(DOCS)) site.add(relative(REPO, target));
    }
  }
  return [...site].sort();
}

/** The sources the Dockerfile's docs stage copies. */
function docsStageCopies(): string[] {
  const dockerfile = readFileSync(join(REPO, "apps/api/Dockerfile"), "utf8");
  const stage = dockerfile
    .split(/^FROM\s/m)
    .find((part) => /\sAS docs\s*$/.test(part.split("\n")[0] ?? ""));
  if (stage === undefined)
    throw new Error("apps/api/Dockerfile has no docs stage");
  return stage
    .split("\n")
    .filter((line) => line.startsWith("COPY ") && !line.includes("--from"))
    .flatMap((line) => line.split(/\s+/).slice(1, -1));
}

/** The paths the ignore file lets into the build context. */
function contextAdmits(): string[] {
  return readFileSync(join(REPO, "apps/api/Dockerfile.dockerignore"), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("!"))
    .map((line) => line.slice(1));
}

function covered(path: string, by: string[]): boolean {
  return by.some((entry) => {
    const prefix = entry.replace(/\/$/, "");
    return path === prefix || path.startsWith(`${prefix}/`);
  });
}

describe("the API image's docs stage", () => {
  const reached = siteFilesReached();

  it("reaches the site's files a deployment's docs import", () => {
    // Sanity: the walk finds the files the docs are known to use.
    expect(reached).toContain("apps/site/src/links.ts");
    expect(reached).toContain("apps/site/src/lib/sources.ts");
  });

  it("copies every one of them", () => {
    const copies = docsStageCopies();
    expect(reached.filter((path) => !covered(path, copies))).toEqual([]);
  });

  it("lets every one of them into the build context", () => {
    const admits = contextAdmits();
    expect(reached.filter((path) => !covered(path, admits))).toEqual([]);
  });
});
