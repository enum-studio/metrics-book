import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { datasetQuery } from "../../../catalog/dataset/queries";
import { pageQuery, shellQuery, type Page, type Shell } from "../../data";
import { pageFilters, type FilterSearch } from "../../filters";
import { close, openAt, PAGE, SHELL, TODAY } from "../../test-open";
import { tableQuery, type TableAnswer } from "./data";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Inputs = { [key: string]: Json };
const SHOP: Shell = {
  ...SHELL,
  filters: [
    ...SHELL.filters,
    { name: "channel", kind: "dimension", dimension: "orders.channel" },
    { name: "stock_site", kind: "dimension", dimension: "stock.site" },
  ],
};
const FILTERS = [...PAGE.filters, "channel", "stock_site"];
const INPUTS: Inputs = {
  rows: "partners.country",
  columns: [
    { metric: "sales", dataset: "shop" },
    { metric: "orders", dataset: "shop" },
    { metric: "units_held", dataset: "stock" },
  ],
};
const ANSWER: TableAnswer = {
  rows: [
    { "partners.country": "DK", sales: 30, orders: 3, units_held: 9 },
    { "partners.country": "SE", sales: 20, orders: 2, units_held: null },
    { "partners.country": "", sales: 10, orders: 1, units_held: 4 },
  ],
  key: "partners.country",
  types: {},
  data: { columns: [], rows: [] },
  formats: {},
  csv: "/api/v1/query-results/result.csv",
  capped: false,
  behind: {
    dataset: "shop",
    dates: { shop: "orders.ordered_on", stock: null },
    groups: ["partners.country"],
    blank: [],
  },
};

afterEach(() => {
  close();
  vi.unstubAllGlobals();
});

const filtersFor = (search: FilterSearch) =>
  pageFilters(SHOP.filters, search, {
    today: TODAY,
    weekStarts: "monday",
    shown: FILTERS,
  });

/** The page with one table, its rows' dataset known once it is asked for. */
const show = ({
  search = {},
  inputs = INPUTS,
  answer = ANSWER,
  page = {},
}: {
  search?: FilterSearch;
  inputs?: Inputs;
  answer?: TableAnswer;
  page?: Partial<Page>;
} = {}) =>
  openAt(
    `/pages/sales/overview?${new URLSearchParams(
      Object.entries(search).map(([name, value]) => [name, String(value)]),
    ).toString()}`,
    (client) => {
      client.setQueryData(shellQuery.queryKey, SHOP);
      client.setQueryData(pageQuery(PAGE.path).queryKey, {
        ...PAGE,
        filters: FILTERS,
        sections: [{ blocks: [{ table: inputs }] }],
        ...page,
      });
      client.setQueryData(datasetQuery("shop").queryKey, {
        dimensions: [],
        models: [
          {
            name: "orders",
            fields: [{ name: "channel" }, { name: "ordered_on" }],
          },
          { name: "partners", fields: [{ name: "country" }] },
        ],
      } as never);
      client.setQueryData(
        tableQuery(inputs, filtersFor(search), null, undefined, "person:viewer")
          .queryKey,
        answer,
      );
    },
  );

const rows = () => [
  ...document.querySelectorAll<HTMLTableRowElement>(
    "[data-block=table] tbody tr.data-row",
  ),
];
const row = (at: number) => {
  const found = rows()[at];
  if (found === undefined) throw new Error(`no row ${String(at)}`);
  return found;
};
/** A right click as a browser tells it; false when the page took it for its own menu. */
const rightClick = (on: Element, at = { clientX: 20, clientY: 20 }) => {
  let browsers = true;
  act(() => {
    on.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 2,
        pointerType: "mouse",
        ...at,
      }),
    );
  });
  act(() => {
    browsers = on.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, ...at }),
    );
  });
  return browsers;
};
const items = () =>
  [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].map(
    (each) => each.textContent,
  );
const choose = async (label: string) => {
  await act(async () => {
    [...document.querySelectorAll<HTMLElement>("[role=menuitem]")]
      .find((each) => each.textContent === label)
      ?.click();
    await Promise.resolve();
  });
};

it("offers what the row can do, each split and filter the page names, and nothing else", async () => {
  await show();
  expect(rightClick(row(0))).toBe(false);
  expect(
    document.querySelector("[role=menu]")?.getAttribute("aria-label"),
  ).toBe("Actions for DK");
  // No page to open and no parts of its own; `stock.site` is not in the rows' dataset.
  expect(items()).toEqual([
    "Split by channel",
    "Show over time",
    "Show the rows behind Sales",
    "Filter the page to DK",
  ]);
});

it("lists the rows behind the number under the pointer, or the first that has some", async () => {
  await show();
  rightClick(row(0).children[2] as Element);
  expect(items()).toContain("Show the rows behind Orders");
  // Empty for this row: the table's first number with rows stands in.
  rightClick(row(1).children[3] as Element);
  expect(items()).toContain("Show the rows behind Sales");
});

it("gives a row without a value of its own its rows alone, and a masked one nothing", async () => {
  await show();
  rightClick(row(2));
  expect(items()).toEqual(["Show the rows behind Sales"]);
  close();
  await show({ answer: { ...ANSWER, masked: ["partners.country"] } });
  expect(rightClick(row(0))).toBe(true);
  expect(items()).toEqual([]);
});

it("filters the page by the bar's own value, and takes it off again", async () => {
  const { router } = await show({ search: { period: "last_month" } });
  rightClick(row(1));
  await choose("Filter the page to SE");
  expect(router.state.location.search).toEqual({
    period: "last_month",
    country: ["SE"],
  });
  close();
  const held = await show({ search: { country: "DK" } });
  rightClick(row(0));
  expect(items()).toContain("Remove this filter");
  await choose("Remove this filter");
  expect(held.router.state.location.search).not.toHaveProperty("country");
});

it("opens the row's page over its link, and its own parts in place", async () => {
  const { router } = await show({
    inputs: {
      ...INPUTS,
      link: "sales/[partner]",
      breakdown: { by: "partners.city", kind: "one" },
    },
  });
  const link = row(0).querySelector("a");
  if (link === null) throw new Error("no link");
  // The row's own link covers the whole row, so the menu wins on it.
  expect(rightClick(link)).toBe(false);
  expect(items().slice(0, 2)).toEqual(["Open DK", "Split by city"]);
  await choose("Split by city");
  expect(JSON.stringify(router.state.location.search)).toContain("DK");
  rightClick(row(0));
  expect(items()).toContain("Close the split by city");
  await choose("Open DK");
  expect(router.state.location.pathname).toBe("/pages/sales/DK");
});

it("leaves the browser its menu on another link, in a field, on selected text and with menu: false", async () => {
  await show();
  const cell = row(0).children[1] as Element;
  const link = document.createElement("a");
  link.href = "/elsewhere";
  const field = document.createElement("input");
  cell.append(link, field);
  expect(rightClick(link)).toBe(true);
  expect(rightClick(field)).toBe(true);
  vi.spyOn(window, "getSelection").mockReturnValue({
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => ({
      getClientRects: () => [{ left: 0, right: 50, top: 0, bottom: 50 }],
    }),
  } as unknown as Selection);
  expect(rightClick(cell)).toBe(true);
  // Beside the selection it is the row's again.
  expect(rightClick(cell, { clientX: 90, clientY: 90 })).toBe(false);
  vi.restoreAllMocks();
  close();
  await show({ inputs: { ...INPUTS, menu: false } });
  expect(rightClick(row(0))).toBe(true);
});

it("opens from the keyboard at the row's own stop, and from a button on a phone", async () => {
  await show();
  const number = row(0).querySelector("button") ?? row(0);
  act(() => {
    number.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "F10",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(items()).toContain("Show over time");
  close();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(width < 640px)",
  }));
  await show();
  const button = row(0).querySelector<HTMLElement>(
    'button[aria-label="Actions for DK"]',
  );
  act(() => button?.click());
  expect(items()).toContain("Filter the page to DK");
});
