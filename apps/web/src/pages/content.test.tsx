import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { tableQuery } from "./blocks/table/data";
import { pageQuery, type Page } from "./data";
import { pageFilters } from "./filters";
import { close, openAt, PAGE, SHELL, TODAY } from "./test-open";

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

it.each([true, false])(
  "labels the slide by its header metric (dated: %s), ignoring the PDF-only KPI",
  async (follows_period) => {
    await openAt("/pages/sales/overview?export=pptx", (client) => {
      client.setQueryData(pageQuery(PAGE.path).queryKey, {
        ...PAGE,
        parameter: { name: "partner", dimension: "partners.id", value: "P-1" },
        header: {
          dataset: "shop",
          facts: [{ dataset: "shop", metric: "sales", follows_period }],
        },
        filter_definitions: [{ name: "period", kind: "period" }],
        exports: ["pdf", "pptx"],
        sections: [
          {
            blocks: [
              {
                kpi_tiles: {
                  metrics: [{ dataset: "shop", metric: "orders" }],
                  exports: ["pdf"],
                },
              },
            ],
          },
          {
            blocks: [
              { table: { rows: "shop.name", columns: [], dates: "all" } },
            ],
          },
        ],
      });
    });
    const dates = document.querySelector("[data-export-filters]")?.textContent;
    if (follows_period) {
      // The period as the filter bar words it: "1 – 24 Nov 2026".
      expect(dates).toMatch(/\d{1,2}\s–\s\d{1,2} \p{L}+ \d{4}/u);
      expect(dates).not.toContain("All dates");
    } else {
      expect(dates).toMatch(/^All dates\b/u);
      expect(dates).not.toMatch(/\d{4}-\d{2}-\d{2}/u);
    }
  },
);

it.each([true, false])(
  "offers a drawing without a file of its own its picture, and a guide's blocks none (CSV: %s)",
  async (csv) => {
    await openAt("/pages/sales/overview", (client) => {
      // A drawing asks for its data itself; it names no dataset here.
      client.setQueryDefaults(["pages", "custom-data"], { enabled: true });
      client.setQueryData(pageQuery(PAGE.path).queryKey, {
        ...PAGE,
        csv,
        exports: ["png"],
        sections: [
          {
            blocks: [
              { prose: { text: "Read it." } },
              {
                custom: {
                  script: "drawn",
                  code: { text: "document.body.textContent = 'Drawn'" },
                  datasets: [],
                },
              },
              { naming: {} },
            ],
          },
        ],
      });
    });
    const menus = (block: string) =>
      document.querySelectorAll(`[data-block-id="${block}"] [data-download]`);
    // The drawing's own code and data load after the page.
    await vi.waitFor(() => {
      expect(menus("0.1")).toHaveLength(1);
    });
    // A guide's blocks read as its text: none is a picture of its own.
    expect(menus("0.0")).toHaveLength(0);
    expect(menus("0.2")).toHaveLength(0);
    act(() => {
      menus("0.1").forEach((menu) => {
        (menu as HTMLButtonElement).click();
      });
    });
    expect(
      [...document.querySelectorAll("[role=group] .opt-row")].map(
        (item) => item.textContent,
      ),
    ).toEqual(["Download image"]);
  },
);

it.each([
  ["a guide's own period on a page without filters", "equation", [], true],
  [
    "the page's period where it has a filter bar",
    "equation",
    ["period"],
    false,
  ],
  ["a bridge's own period on any page", "bridge", ["period"], true],
])("names %s in an export", async (_, kind, filters, own) => {
  await openAt("/pages/sales/overview?export=pptx", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      kind: "guide",
      filters,
      filter_definitions: filters.map((name) => ({
        name,
        kind: "period" as const,
      })),
      exports: ["pdf", "pptx"],
      sections: [
        {
          blocks: [
            { prose: { text: "How it adds up" } },
            { [kind]: { metric: { dataset: "shop", metric: "sales" } } },
          ],
        },
      ],
    });
  });
  const dates = document.querySelector("[data-export-filters]")?.textContent;
  expect(dates?.startsWith("Last 90 days against last year")).toBe(own);
});

it.each([
  ["", true],
  ["?export=pdf", false],
])("lists a guide's sections at %s only on screen", async (search, listed) => {
  await openAt(`/pages/sales/overview${search}`, (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      kind: "guide",
      exports: ["pdf"],
      sections: [
        { title: "One", blocks: [{ prose: { text: "First" } }] },
        { title: "Two", blocks: [{ prose: { text: "Second" } }] },
      ],
    });
  });
  expect(document.body.textContent).toContain("Second");
  expect(document.querySelector("[data-on-this-page]") !== null).toBe(listed);
});

it("reads a guide's 90 days up to the last complete day its export was asked on", async () => {
  let queries: QueryClient | undefined;
  const metric = { dataset: "shop", metric: "sales" };
  await openAt("/pages/sales/overview?export=pptx", (client) => {
    queries = client;
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      kind: "guide",
      filters: [],
      filter_definitions: [],
      exports: ["pdf", "pptx"],
      reference_date: "2026-03-11",
      days: { today: "2026-03-11", through: "2026-03-10" },
      sections: [{ blocks: [{ bridge: { metric } }, { drivers: { metric } }] }],
    });
  });
  const asked = queries
    ?.getQueryCache()
    .findAll({ queryKey: ["guide"] })
    .map(({ queryKey }) => queryKey);
  const ranges = {
    range: { start: "2025-12-11", end: "2026-03-10" },
    comparison: { start: "2024-12-11", end: "2025-03-10" },
  };
  expect(asked).toEqual([
    ["guide", "bridge", metric, ranges],
    ["guide", "drivers", metric, ranges],
  ]);
  expect(document.querySelector("[data-export-filters]")?.textContent).toMatch(
    /^Last 90 days against last year/u,
  );
});

it.each([
  ["bridge", true],
  ["equation", false],
])(
  "names a page's filter above a picture of its %s only where it holds",
  async (kind, whole) => {
    await openAt("/pages/sales/overview?export=pptx&country=DK", (client) => {
      client.setQueryData(pageQuery(PAGE.path).queryKey, {
        ...PAGE,
        filters: ["period", "country"],
        exports: ["pdf", "pptx"],
        sections: [
          {
            blocks: [
              { [kind]: { metric: { dataset: "shop", metric: "sales" } } },
            ],
          },
        ],
      });
    });
    const words = document.querySelector("[data-export-filters]")?.textContent;
    expect(words?.includes("Page filters not applied")).toBe(whole);
    expect(words?.includes("Country: DK")).toBe(!whole);
  },
);

it.each([
  ["", "Nothing in this period"],
  ["&country=DK", "No data for these filters"],
])("says in a file why a block is empty (%s)", async (search, line) => {
  const table = {
    rows: "shop.name",
    columns: [{ metric: "sales", dataset: "shop", label: "Sales" }],
  };
  await openAt(`/pages/sales/overview?export=pptx${search}`, (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      exports: ["pdf", "pptx"],
      sections: [{ blocks: [{ table }] }],
    });
    const filters = pageFilters(
      SHELL.filters,
      search === "" ? {} : { country: "DK" },
      { today: TODAY, weekStarts: "monday" },
    );
    client.setQueryData(
      tableQuery(table, filters, null, undefined, "person:viewer").queryKey,
      {
        rows: [],
        key: "shop.name",
        types: {},
        data: { columns: [], rows: [] },
        formats: {},
        csv: "/api/v1/query-results/result.csv",
        capped: false,
      },
    );
  });
  const empty = document.querySelector("[data-empty-state]");
  expect(empty?.textContent).toBe(line);
  expect(empty?.querySelector("button")).toBeNull();
});
