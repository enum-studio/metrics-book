/** Each part is drawn in the row, the group and the order its layout names. */
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { pageQuery, type Page } from "../data";
import { STANDARD_LAYOUT } from "../test-layouts";
import { close, openAt, PAGE } from "../test-open";
import { viewsQuery } from "../views";

afterEach(close);

type Row = Page["layout_definition"]["widths"]["desktop"]["top"][number];
type Part = Row["start"][number];

const row = (
  name: string,
  start: Part[],
  middle: Part[] = [],
  end: Part[] = [],
): Row => ({
  row: name,
  sticky: false,
  scroll: "wrap",
  class: [],
  start,
  middle,
  end,
});

const FULL: Page = {
  ...PAGE,
  exports: ["pdf"],
  family: {
    title: "Profit",
    tabs: [
      { path: PAGE.path, tab: "Overview" },
      { path: `${PAGE.path}/by-market`, tab: "By market" },
    ],
  },
  data_freshness: {
    complete: true,
    transformed_at: null,
    inputs: [
      {
        node_id: "dlt_source:shop.orders",
        label: "Orders",
        loaded_at: "2026-11-24T10:00:00Z",
        source_updated_at: "2026-11-24T09:30:00Z",
        behind: false,
      },
    ],
  },
  sections: [{ title: "Trend", blocks: [{ prose: { text: "One" } }] }],
};

/** The full page with these rows at the desktop's width, or the core's. */
async function open(rows?: Row[]) {
  const layout_definition = structuredClone(STANDARD_LAYOUT);
  if (rows !== undefined) layout_definition.widths.desktop.top = rows;
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...FULL,
      layout_definition,
    });
    client.setQueryData(viewsQuery(PAGE.path).queryKey, {
      views: [
        {
          id: "1",
          name: "Last month",
          page_path: PAGE.path,
          search_params: { period: "last_month" },
          created_at: "2026-11-20T10:00:00Z",
        },
      ],
    });
  });
}

const found = (selector: string) => {
  const element = document.querySelector(selector);
  if (element === null) throw new Error(`no ${selector}`);
  return element;
};
/** The parts directly or indirectly in an element, in document order. */
const partsIn = (selector: string) =>
  [...found(selector).querySelectorAll("[data-mb-part]")].map((each) =>
    each.getAttribute("data-mb-part"),
  );
const count = (part: string) =>
  document.querySelectorAll(`[data-mb-part="${part}"]`).length;

it("marks the page, its rows and each part once, with no box of a group on a core layout", async () => {
  await open();
  expect(document.querySelectorAll("[data-mb-page]")).toHaveLength(1);
  for (const part of [
    "title",
    "tabs",
    "filters",
    "views",
    "freshness",
    "actions",
    "questions",
    "sections",
  ])
    expect([part, count(part)]).toEqual([part, 1]);
  expect(partsIn('fieldset[data-mb-part="filters"]')).toEqual([
    "views",
    "freshness",
    "actions",
  ]);
  expect(partsIn('header[data-mb-row="heading"]')).toEqual(["title", "tabs"]);
  expect(document.querySelector("[data-mb-group]")).toBeNull();
  expect(
    found('[data-mb-part="freshness"]').hasAttribute("data-mb-sealed"),
  ).toBe(true);
  expect(document.querySelector(".chip[data-mb-sealed]")).toBeNull();
});

it("draws freshness and the saved views in the title's row, in the order written", async () => {
  await open([
    row("controls", ["filters"], [], ["actions"]),
    row("heading", ["title", "tabs"], [], ["freshness", "views"]),
  ]);
  expect(partsIn('[data-mb-row="heading"]')).toEqual([
    "title",
    "tabs",
    "freshness",
    "views",
  ]);
  expect(partsIn('[data-mb-row="heading"] > [data-mb-group="end"]')).toEqual([
    "freshness",
    "views",
  ]);
  expect(partsIn('fieldset[data-mb-part="filters"]')).toEqual(["actions"]);
});

it("boxes the middle group, after the end it stands between", async () => {
  await open([
    row("heading", ["title"], ["tabs"], ["actions"]),
    row("controls", ["filters"], ["freshness"], ["views"]),
  ]);
  const boxes = [...found('header[data-mb-row="heading"]').children].map(
    (each) => each.getAttribute("data-mb-group"),
  );
  expect(boxes).toEqual(["start", "end", "middle"]);
  expect(partsIn('header > [data-mb-group="middle"]')).toEqual(["tabs"]);
  expect(partsIn('fieldset > [data-mb-group="middle"]')).toEqual(["freshness"]);
  expect(partsIn("fieldset [data-filter-end]")).toEqual(["views"]);
});

it("draws a row without the filters and the title as a row of its own", async () => {
  await open([
    row("heading", ["title"], [], ["actions"]),
    row("tools", ["views"], ["tabs"], ["freshness"]),
    row("controls", ["filters"]),
  ]);
  expect(partsIn('.page-row[data-mb-row="tools"]')).toEqual([
    "views",
    "freshness",
    "tabs",
  ]);
  expect(found('[data-mb-row="tools"]').previousElementSibling?.tagName).toBe(
    "HEADER",
  );
  for (const part of ["views", "freshness", "tabs"])
    expect([part, count(part)]).toEqual([part, 1]);
});

it("follows the order of a group in the filters' row", async () => {
  await open([
    row("controls", ["views", "filters"], [], ["actions", "freshness"]),
    row("heading", ["title", "tabs"]),
  ]);
  expect(partsIn("fieldset")).toEqual(["views", "actions", "freshness"]);
  const views = found('[data-mb-part="views"]');
  expect(
    views.compareDocumentPosition(found(".chip")) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).not.toBe(0);
});

it("keeps the blocks, the tabs and the filters as the window crosses a width", async () => {
  let wide = 1280;
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: wide < Number(/width < (\d+)px/u.exec(query)?.[1] ?? 0),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  await open();
  const kept = () =>
    ["sections", "tabs", "filters", "title"].map((part) =>
      found(`[data-mb-part="${part}"]`),
    );
  const first = kept();
  for (const width of [768, 1280]) {
    wide = width;
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    kept().forEach((each, at) => {
      expect(each).toBe(first[at]);
    });
  }
});
