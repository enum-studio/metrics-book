import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { sidebarSlugs } from "./sidebar.mjs";

const docsRoot = new URL("./content/docs/", import.meta.url);

it("makes project conventions discoverable from the sidebar", () => {
  expect(sidebarSlugs()).toContain("guides/conventions");
  expect(existsSync(new URL("guides/conventions.md", docsRoot))).toBe(true);
});

it("resolves the conventions guide's internal documentation links", () => {
  const page = readFileSync(new URL("guides/conventions.md", docsRoot), "utf8");
  const links = [...page.matchAll(/\]\((\/docs\/[^)]+)\)/g)];
  expect(links.length).toBeGreaterThan(0);
  for (const [, href] of links) {
    const slug = href
      .split("#")[0]
      .replace(/^\/docs\//, "")
      .replace(/\/$/, "");
    expect(
      [".md", ".mdx", "/index.md"].some((suffix) =>
        existsSync(new URL(`${slug}${suffix}`, docsRoot)),
      ),
      href,
    ).toBe(true);
  }
});
