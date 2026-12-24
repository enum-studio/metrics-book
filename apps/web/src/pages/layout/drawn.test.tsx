/**
 * What a project's layout adds to a page: columns, buttons placed one by one,
 * tiles per row, the two thirds width and classes of its own.
 */
import { afterEach, expect, it, vi } from "vitest";
import { pageQuery, type Page } from "../data";
import { STANDARD_LAYOUT } from "../test-layouts";
import { close, openAt, PAGE } from "../test-open";
import { placement } from "./placement";
import { perRowProps } from "../blocks/tiles-per-row";

afterEach(close);

type Definition = Page["layout_definition"];

/** The standard layout changed at every width. */
const layout = (
  change: (arrangement: Definition["widths"]["desktop"], width: string) => void,
) => {
  const definition = structuredClone(STANDARD_LAYOUT);
  for (const [width, arrangement] of Object.entries(definition.widths))
    change(arrangement, width);
  return definition;
};

const COLUMNS = layout((arrangement, width) => {
  arrangement.body.columns = [
    { name: "main", span: 4, sticky: false, class: [] },
    { name: "summary", span: 2, sticky: true, class: ["summary-panel"] },
  ];
  arrangement.body.stack = width === "desktop" ? [] : ["summary", "main"];
});

const prose = (text: string, more: object = {}) => ({
  prose: { text, ...more },
});

const page: Page = {
  ...PAGE,
  layout: "side",
  layout_definition: COLUMNS,
  class: ["wide-page"],
  sections: [
    { title: "Summary", in: "summary", blocks: [prose("Short")] },
    {
      title: "Trend",
      class: ["plain-section"],
      blocks: [prose("Long", { width: "two_thirds", class: ["quiet"] })],
    },
  ],
};

/** The page at one window width. */
async function open(served: Page, width = 1280) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: width < Number(/width < (\d+)px/u.exec(query)?.[1] ?? 0),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, served);
  });
}

const one = (selector: string) => {
  const found = document.querySelector<HTMLElement>(selector);
  if (found === null) throw new Error(`no ${selector}`);
  return found;
};
const titles = (column: string) =>
  [...one(`[data-mb-column="${column}"]`).querySelectorAll("h2")].map(
    (heading) => heading.textContent,
  );

it("stands each section in its column, the first where it names none", async () => {
  await open(page);
  expect(titles("main")).toEqual(["Trend"]);
  expect(titles("summary")).toEqual(["Summary"]);
  expect(one('[data-mb-column="main"]').style.gridColumn).toBe("span 4");
  expect(one('[data-mb-column="summary"]').className).toContain(
    "own-summary-panel",
  );
});

it("stacks the columns below 1024 in the layout's order", async () => {
  await open(page, 768);
  expect(
    [...document.querySelectorAll<HTMLElement>("[data-mb-column]")].map(
      (column) => column.dataset.mbColumn,
    ),
  ).toEqual(["summary", "main"]);
});

it("puts a page's, a section's and a block's class on what it draws", async () => {
  await open(page);
  expect(one("[data-mb-page]").className).toBe("own-wide-page");
  expect(one("section.own-plain-section h2").textContent).toBe("Trend");
  const block = one('[data-block="prose"].own-quiet');
  expect(block.dataset.width).toBe("two_thirds");
  expect(block.className).toContain("lg:col-span-4");
});

it("draws a button placed by its own name alone, and the rest together", async () => {
  await open({
    ...PAGE,
    exports: ["pdf"],
    layout_definition: layout((arrangement) => {
      for (const row of arrangement.top)
        if (row.start.includes("title")) row.start.push("actions.export");
      arrangement.settings.actions.class = ["quiet"];
    }),
  });
  const alone = one('[data-mb-action="export"]');
  expect(alone.className).toContain("own-quiet");
  expect(alone.querySelector("button")).not.toBeNull();
  const together = [
    ...document.querySelectorAll('[data-mb-part="actions"]'),
  ].filter((box) => box !== alone);
  expect(together).toHaveLength(1);
  expect(together[0]?.querySelector("[data-export-menu]")).toBeNull();
});

it("keeps Save mounted for the top bar where no row places it", () => {
  const definition = layout((arrangement) => {
    arrangement.top_bar = ["actions.save"];
    for (const row of arrangement.top)
      row.end = row.end.flatMap((part) =>
        part === "actions" ? ["actions.export" as const] : [part],
      );
  });
  const placed = placement(definition, "tablet");
  expect(placed.head.end).toContain("actions.save");
  // Save stands somewhere, so no grouped box draws it a second time.
  expect(placed.grouped.has("actions.save")).toBe(false);
});

it("puts the filters row's name and class on the bar from 640, where its wrapper is no box", async () => {
  const classed = layout((arrangement) => {
    for (const row of arrangement.top)
      if (row.row === "controls") row.class = ["tinted"];
  });
  await open({ ...PAGE, layout_definition: classed });
  expect(one('[data-mb-row="controls"]').tagName).toBe("FIELDSET");
  expect(one("fieldset").className).toContain("tinted");
  close();
  await open({ ...PAGE, layout_definition: classed }, 375);
  expect(one('[data-mb-row="controls"]').className).toContain("page-controls");
  expect(one('[data-mb-row="controls"]').className).toContain("tinted");
});

it("gives a classed block of tiles a row of its own, and the row its class", async () => {
  const tiles = (more: object = {}) => ({
    kpi_tiles: {
      metrics: [{ metric: "net_sales", dataset: "shop" }],
      ...more,
    },
  });
  await open({
    ...PAGE,
    sections: [
      {
        tiles: { per_row: 3 },
        blocks: [tiles(), tiles({ class: ["headline"] }), tiles()],
      },
    ],
  });
  const rows = [...document.querySelectorAll(".dashboard-metrics")];
  expect(rows.map((row) => row.classList.contains("own-headline"))).toEqual([
    false,
    true,
    false,
  ]);
  expect(rows.map((row) => row.getAttribute("data-per-row"))).toEqual([
    "3",
    "3",
    "3",
  ]);
  expect(
    document.querySelector('[data-block="kpi_tiles"].own-headline'),
  ).toBeNull();
});

it("says nothing of a row of four, and else where a tile would stand alone", () => {
  expect(perRowProps(4, 5)).toEqual({});
  const said = (perRow: number, count: number) => {
    const props = perRowProps(perRow, count);
    return [props["data-lead"], props["data-hero-double"]];
  };
  // Four in threes lead at three across, not where two stand in a row.
  expect(said(3, 4)).toEqual(["wide", undefined]);
  // Five stand three and two; in twos the last would be alone.
  expect(said(3, 5)).toEqual(["narrow", "wide"]);
  expect(said(6, 6)).toEqual([undefined, undefined]);
});
