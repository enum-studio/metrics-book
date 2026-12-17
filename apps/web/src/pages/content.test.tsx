import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { pageQuery, type Page } from "./data";
import { close, openAt, PAGE } from "./test-open";

// The renderer reads a drawn page with selectors of its own. When the
// page's markup moves and they do not, every PowerPoint comes out empty.
const CAPTURE = readFileSync(
  join(
    import.meta.dirname,
    "../../../../stack/runner/src/metrics_book_runner/page_powerpoint_capture.py",
  ),
  "utf8",
);
const selector = (name: string) => {
  const found = new RegExp(`^${name} = "(.+)"$`, "mu").exec(CAPTURE)?.[1];
  if (found === undefined) throw new Error(`The capture names no ${name}`);
  return found;
};
afterEach(close);

it("draws an exported page the way the PowerPoint capture reads it", async () => {
  const sections: Page["sections"] = [
    { title: "First", blocks: [{ prose: { text: "One" } }] },
    {
      title: "PDF only",
      blocks: [
        { custom: { script: "ahead", period: false, exports: ["pdf"] } },
        {
          kpi_tiles: {
            metrics: [{ dataset: "shop", metric: "sales" }],
            exports: ["pdf"],
          },
        },
      ],
    },
    {
      title: "Second",
      blocks: [
        { prose: { text: "Two" } },
        { table: { rows: "shop.name", columns: [], dates: "all" } },
      ],
    },
  ];
  await openAt("/pages/sales/overview?export=pptx", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      filter_definitions: [{ name: "period", kind: "period" }],
      exports: ["pdf", "pptx"],
      sections,
    });
  });
  expect(document.querySelector(selector("TITLE_SELECTOR"))?.textContent).toBe(
    PAGE.title,
  );
  expect(document.querySelector("[data-export-filters]")?.textContent).toMatch(
    /^All dates\b/u,
  );
  const read = [...document.querySelectorAll(selector("SECTION_SELECTOR"))].map(
    (section) => [
      section.querySelector(":scope > h2")?.textContent,
      section.querySelectorAll(selector("BLOCK_SELECTOR")).length,
    ],
  );
  expect(read).toEqual([
    ["First", 1],
    ["Second", 2],
  ]);
});

it("names a drawing's own days when only the PDF includes the dated KPI", async () => {
  const sections: Page["sections"] = [
    {
      blocks: [
        {
          kpi_tiles: {
            metrics: [{ dataset: "shop", metric: "sales" }],
            exports: ["pdf"],
          },
        },
        {
          custom: {
            script: "ahead",
            code: { text: "document.body.textContent = 'Next 30 days'" },
            datasets: [],
            period: false,
          },
        },
      ],
    },
  ];
  await openAt("/pages/sales/overview?export=pptx", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      filter_definitions: [{ name: "period", kind: "period" }],
      exports: ["pdf", "pptx"],
      sections,
    });
  });
  const dates = document.querySelector("[data-export-filters]")?.textContent;
  expect(dates).toMatch(/^Dates shown in the drawing\b/u);
  expect(dates).not.toMatch(/\d{4}-\d{2}-\d{2}/u);
});

it("keeps a header metric's period on a slide of all-date rows", async () => {
  await openAt("/pages/sales/overview?export=pptx", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      parameter: { name: "partner", dimension: "partners.id", value: "P-1" },
      header: {
        dataset: "shop",
        facts: [{ dataset: "shop", metric: "sales" }],
      },
      filter_definitions: [{ name: "period", kind: "period" }],
      exports: ["pptx"],
      sections: [
        {
          blocks: [{ table: { rows: "shop.name", columns: [], dates: "all" } }],
        },
      ],
    });
  });
  const dates = document.querySelector("[data-export-filters]")?.textContent;
  expect(dates).toMatch(/\d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}/u);
  expect(dates).not.toContain("All dates");
});
