import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { GITHUB, LINKS, REPOSITORY_PUBLIC, repositoryLink } from "./links";

const CONTENT = fileURLToPath(
  new URL("../../docs/src/content/docs/", import.meta.url),
);

/** The docs source file a /docs/ path is built from, or undefined if none. */
function page(path: string): string | undefined {
  const slug = path.replace(/^\/docs\//, "").replace(/\/(#.*)?$/, "");
  const candidates = slug
    ? [`${slug}.md`, `${slug}.mdx`, `${slug}/index.md`, `${slug}/index.mdx`]
    : ["index.md", "index.mdx"];
  return candidates.find((c) => existsSync(CONTENT + c));
}

describe("links", () => {
  it("points every docs link at a page the docs build has", () => {
    const docs = Object.values(LINKS).filter((l) => l.startsWith("/docs/"));
    expect(docs.length).toBeGreaterThan(0);
    for (const link of docs) expect(page(link), link).toBeDefined();
  });

  it("points every site page link at a page this build has", () => {
    const pages = new URL("./pages/", import.meta.url);
    const site = Object.values(LINKS).filter(
      (l) => l.startsWith("/") && !l.startsWith("/docs/"),
    );
    expect(site).toEqual([
      "/build/",
      "/build/project-format/",
      "/build/standards/",
      "/build/templates/",
      "/build/checks/",
      "/build/review/",
      "/read/",
      "/read/data-apps/",
      "/read/goals/",
      "/read/catalog/",
      "/read/guides/",
      "/ask/",
      "/ask/mcp/",
      "/ask/cli/",
      "/ask/api/",
      "/ask/frontend/",
      "/ask/syncs/",
      "/govern/",
      "/govern/access/",
      "/govern/audit/",
      "/govern/masking/",
      "/govern/server/",
      "/plan/",
      "/plan/budgets/",
      "/plan/notes/",
      "/integrations/",
      "/pricing/",
      "/manifesto/",
      "/privacy/",
      "/compare/",
      "/compare/power-bi/",
      "/compare/tableau/",
      "/compare/data-stack/",
      "/blog/",
      "/glossary/",
      "/news/",
    ]);
    // A page is x.astro, x/index.astro, the blog's front or a file in src/content.
    for (const link of site) {
      const slug = link.slice(1, -1);
      const files = [
        `${slug}.astro`,
        `${slug}/index.astro`,
        `${slug}/[...front].astro`,
        `../content/${slug}.mdx`,
      ];
      expect(
        files.some((file) => existsSync(new URL(file, pages))),
        link,
      ).toBe(true);
    }
  });

  it("links the repository only once it is public", () => {
    expect(repositoryLink(false)).toBeUndefined();
    expect(repositoryLink(true)).toBe(GITHUB);
    expect(repositoryLink()).toBe(repositoryLink(REPOSITORY_PUBLIC));
  });

  it("reaches the repository's address only through repositoryLink", () => {
    for (const folder of ["./components/", "./pages/"]) {
      const root = new URL(folder, import.meta.url);
      const files = readdirSync(root, { recursive: true, encoding: "utf8" });
      const sources = files.filter((f) => /\.(astro|ts)$/.test(f));
      expect(sources.length).toBeGreaterThan(0);
      for (const file of sources) {
        const source = readFileSync(new URL(file, root), "utf8");
        expect(source, file).not.toMatch(/LINKS\.github\b|\bGITHUB\b/);
        expect(source, file).not.toContain("enum-studio/metrics-book");
      }
    }
  });

  it("sends implementation enquiries to Enum Studio's contact page", () => {
    expect(LINKS.enumStudioContact).toBe("https://enumstudio.com/contact");
  });
});
