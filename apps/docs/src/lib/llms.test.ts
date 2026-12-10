import { describe, expect, it } from "vitest";
import {
  type DocsPage,
  llmsFull,
  llmsIndex,
  markdownCopy,
  markdownUrl,
  pageUrl,
} from "./llms";

const page = (id: string, body: string, mdx = false): DocsPage => ({
  id,
  title: id === "index" ? "Home" : `Title ${id}`,
  description: `About ${id}.`,
  body,
  mdx,
});

describe("the docs for agents", () => {
  it("puts each copy at the page's address with .md on the end", () => {
    expect(pageUrl("/docs", "index")).toBe("/docs/");
    expect(pageUrl("/docs", "guides/pages")).toBe("/docs/guides/pages/");
    expect(markdownUrl("/docs", "guides/pages")).toBe("/docs/guides/pages.md");
  });

  it("copies a Markdown page with its title and description", () => {
    expect(
      markdownCopy(
        page("quickstart", "## Install\n\nRun it.\n"),
        "/docs/quickstart/",
      ),
    ).toBe(
      "# Title quickstart\n\n> About quickstart.\n\n## Install\n\nRun it.\n",
    );
  });

  it("leaves MDX imports and components out of a copy", () => {
    const body =
      'import Home from "./Home.astro";\n\n<Home />\n\n## Tools\n\nOne server.\n';
    expect(markdownCopy(page("index", body, true), "/docs/")).toBe(
      "# Home\n\n> About index.\n\n## Tools\n\nOne server.\n",
    );
  });

  it("points to the rendered page when MDX computes its prose", () => {
    const body =
      "import { usd } from './costs';\n\nIt costs {usd(5)} a month.\n";
    expect(
      markdownCopy(
        page("cost", body, true),
        "https://metricsbook.io/docs/cost/",
      ),
    ).toContain(
      "This page computes its figures as it builds. Read it at https://metricsbook.io/docs/cost/",
    );
  });

  it("indexes every page by sidebar group and refuses a missing one", () => {
    const pages = new Map([
      ["index", page("index", "")],
      ["quickstart", page("quickstart", "")],
    ]);
    const sidebar = [
      {
        label: "Get started",
        items: [{ label: "Overview", slug: "index" }, "quickstart"],
      },
    ];
    const index = llmsIndex(sidebar, pages, "https://metricsbook.io", "/docs");
    expect(index).toContain(
      "## Get started\n\n- [Home](https://metricsbook.io/docs/index.md): About index.\n- [Title quickstart](https://metricsbook.io/docs/quickstart.md): About quickstart.\n",
    );
    expect(llmsFull(sidebar, pages, "", "/docs")).toContain(
      "<!-- /docs/quickstart/ -->\n# Title quickstart",
    );
    const nested = [
      {
        label: "Using",
        items: [
          { label: "One", items: ["index"] },
          { label: "Two", items: ["quickstart"] },
        ],
      },
    ];
    expect(llmsIndex(nested, pages, "", "/docs")).toContain(
      "## Using\n\n### One\n\n- [Home](/docs/index.md): About index.\n\n### Two\n\n- [Title quickstart](/docs/quickstart.md): About quickstart.\n",
    );
    expect(
      llmsFull(nested, pages, "", "/docs").indexOf("/docs/quickstart/"),
    ).toBeGreaterThan(llmsFull(nested, pages, "", "/docs").indexOf("/docs/"));
    expect(() =>
      llmsIndex([{ label: "X", items: ["gone"] }], pages, "", "/docs"),
    ).toThrow("gone");
  });
});
