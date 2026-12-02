import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { configuredBase, docsBase } from "./base.mjs";

const SRC = fileURLToPath(new URL(".", import.meta.url));

function sources(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    if (statSync(path).isDirectory())
      return name === "content" ? [] : sources(path);
    return /\.(astro|ts|mjs)$/.test(name) && !name.endsWith(".test.ts")
      ? [path]
      : [];
  });
}

describe("the docs' base path", () => {
  it("is /docs, or MB_DOCS_BASE for a released version", () => {
    expect(configuredBase({})).toBe("/docs");
    expect(docsBase({})).toBe("/docs");
    expect(docsBase({ MB_DOCS_BASE: "/docs/0.1/" })).toBe("/docs/0.1");
  });

  it("ignores a BASE_URL environment variable, which Vitest sets to /", () => {
    expect(process.env.BASE_URL).toBe("/");
    expect(docsBase({ BASE_URL: "/" })).toBe("/docs");
    expect(docsBase()).toBe(
      process.env.MB_DOCS_BASE?.replace(/\/+$/, "") ?? "/docs",
    );
  });

  it("is never read from import.meta.env.BASE_URL, which that variable overrides", () => {
    const readers = sources(SRC).filter((path) =>
      readFileSync(path, "utf8").includes("import.meta.env.BASE_URL"),
    );
    expect(readers).toEqual([]);
  });
});
