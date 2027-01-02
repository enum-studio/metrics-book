import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { datasetQuery } from "../../../catalog/dataset/queries";
import {
  pageQuery,
  shellQuery,
  type Page,
  type PageMetricDescriptor,
  type Shell,
} from "../../data";
import { pageFilters, type FilterSearch } from "../../filters";
import { close, openAt, PAGE, SHELL, TODAY } from "../../test-open";
import { columnsOf, tableQuery, type TableAnswer } from "./data";
import { rowsNumbers, type RowsAsked } from "./row-menu";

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

const metric = (
  date: string | null,
  row: PageMetricDescriptor["row"] | null = { own: true, listed: true },
): PageMetricDescriptor => ({
  label: null,
  format: null,
  tags: [],
  values: date === null ? null : { date },
  ...(row != null && { row }),
});
const ORDERED = "orders.ordered_on";
const DESCRIPTORS = {
  "shop.sales": metric(ORDERED),
  "shop.orders": metric(ORDERED),
  "stock.units_held": metric(null),
};
/** What the page reads of the rows' dataset, once a reader comes to a row. */
const SHOP_DATASET: unknown = {
  dimensions: [],
  models: [
    { name: "orders", fields: [{ name: "channel" }, { name: "ordered_on" }] },
    { name: "partners", fields: [{ name: "country" }, { name: "city" }] },
  ],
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
  descriptors = DESCRIPTORS,
  dataset = SHOP_DATASET,
}: {
  search?: FilterSearch;
  inputs?: Inputs;
  answer?: TableAnswer;
  page?: Partial<Page>;
  descriptors?: Record<string, PageMetricDescriptor>;
  /** Null for one nobody has read yet. */
  dataset?: unknown;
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
        metric_descriptors: { viewer: "person:viewer", items: descriptors },
        sections: [{ blocks: [{ table: inputs }] }],
        ...page,
      });
      if (dataset !== null)
        client.setQueryData(datasetQuery("shop").queryKey, dataset as never);
      client.setQueryData(
        tableQuery(
          inputs,
          filtersFor(search),
          null,
          undefined,
          "person:viewer",
          descriptors,
        ).queryKey,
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

it("leads on from no number that is not the row's own, or that the page cannot tell of", async () => {
  // A share of a total is 100% of itself on a page filtered to the row.
  await show({
    descriptors: {
      ...DESCRIPTORS,
      "shop.sales": metric(ORDERED, { own: false, listed: false }),
      "shop.orders": metric(ORDERED, null),
    },
  });
  rightClick(row(0));
  // Of the one the api lists no rows, and of the other it could not tell.
  expect(items()).toEqual([
    "Show the rows behind Units held",
    "Filter the page to DK",
  ]);
  close();
  // One the page is told nothing of has its rows, which say what they cannot do.
  await show({ descriptors: {} });
  rightClick(row(0));
  expect(items()).toEqual([
    "Show the rows behind Sales",
    "Filter the page to DK",
  ]);
});

/** The numbers of this answer's rows as a table asks for them. */
const numbers = (asked: Partial<RowsAsked> = {}) => {
  const reach = vi.fn<RowsAsked["reach"]>(() => []);
  const of = rowsNumbers({
    answer: ANSWER,
    columns: columnsOf(INPUTS),
    nameOf: ({ name }) => name,
    shown: () => true,
    reach,
    behind: () => null,
    descriptors: DESCRIPTORS,
    called: () => "",
    undated: false,
    ...asked,
  });
  return {
    reach,
    names: () =>
      ANSWER.rows.map((each) => of(each).metrics.map(({ id }) => id)),
  };
};

it("reads no metric in the sheet on another date than the table's", () => {
  const descriptors = {
    ...DESCRIPTORS,
    "shop.orders": metric("orders.paid_on"),
  };
  expect(numbers().names()[0]).toEqual(["sales", "orders", "units_held"]);
  // The table read both on the first one's date; the sheet would not.
  expect(numbers({ descriptors }).names()[0]).toEqual(["sales", "units_held"]);
  // A table of every date reads none on a date, and nor does its split.
  expect(numbers({ descriptors, undated: true }).names()[0]).toContain(
    "orders",
  );
});

it.each<Inputs>([{ period: false }, { dates: "all" }])(
  "offers no line for a table that reads every date (%j)",
  async (every) => {
    await show({ inputs: { ...INPUTS, ...every } });
    rightClick(row(0));
    // The line would be of the page's period, and the row's number is not.
    expect(items()).toEqual([
      "Split by channel",
      "Show the rows behind Sales",
      "Filter the page to DK",
    ]);
  },
);

it("names the whole row where two of them share its first value", async () => {
  const sold = (country: string, channel: string, sales: number) => ({
    "partners.country": country,
    "orders.channel": channel,
    sales,
  });
  await show({
    answer: {
      ...ANSWER,
      rows: [sold("DK", "Web", 30), sold("DK", "Store", 20)],
      behind: {
        dataset: "shop",
        dates: { shop: ORDERED },
        groups: ["partners.country", "orders.channel"],
        blank: [],
      },
    },
  });
  for (const [at, name] of ["DK, Web", "DK, Store"].entries()) {
    rightClick(row(at));
    expect(
      document.querySelector("[role=menu]")?.getAttribute("aria-label"),
    ).toBe(`Actions for ${name}`);
    // The page's filter holds the first value alone, and says so.
    expect(items()).toContain("Filter the page to DK");
  }
});

it("reads no table again for what its menus learn late", () => {
  const key = (descriptors: Record<string, PageMetricDescriptor>) =>
    JSON.stringify(
      tableQuery(
        INPUTS,
        filtersFor({}),
        null,
        undefined,
        "person:viewer",
        descriptors,
      ).queryKey,
    );
  const unread = { ...metric(ORDERED, null), row_unread: true as const };
  expect(key({ "shop.sales": metric(ORDERED) })).toBe(
    key({ "shop.sales": unread }),
  );
  expect(key({ "shop.sales": metric("orders.paid_on") })).not.toBe(
    key({ "shop.sales": unread }),
  );
  // The page's answer is not put back after a reload, which asks again.
  const keep = pageQuery(PAGE.path).meta?.["keep"] as (
    page: unknown,
  ) => boolean;
  const answer = (one: PageMetricDescriptor) => ({
    metric_descriptors: { items: { "shop.sales": one } },
  });
  expect(keep(answer(unread))).toBe(false);
  expect(keep(answer(metric(ORDERED, null)))).toBe(true);
});

it("leaves out a number that is the same in every row, asked once for each column", () => {
  const reach = vi.fn<RowsAsked["reach"]>(({ name }) =>
    name === "orders"
      ? [{ block: "0.0", dataset: "shop", metric: name, kind: "rows" }]
      : [],
  );
  expect(numbers({ reach }).names().slice(0, 2)).toEqual([
    ["sales", "units_held"],
    ["sales", "units_held"],
  ]);
  expect(reach).toHaveBeenCalledTimes(3);
});

it("has no menu on a masked row, with parts of its own or without", async () => {
  await show({
    inputs: { ...INPUTS, breakdown: { by: "partners.city", kind: "one" } },
    answer: { ...ANSWER, masked: ["partners.country"] },
  });
  expect(row(0).querySelector("[aria-expanded]")).not.toBeNull();
  expect(rightClick(row(0))).toBe(true);
  expect(items()).toEqual([]);
});

it("is headed by what the row's cell shows, and filters by what it holds", async () => {
  const month = (day: string, sales: number) => ({
    "orders.month": day,
    sales,
  });
  await show({
    inputs: {
      rows: "orders.month",
      columns: [{ metric: "sales", dataset: "shop" }],
    },
    answer: {
      ...ANSWER,
      rows: [month("2026-10-01", 30), month("2026-09-01", 20)],
      key: "orders.month",
      types: { "orders.month": "date" },
      behind: {
        dataset: "shop",
        dates: { shop: ORDERED },
        groups: ["orders.month"],
        blank: [],
      },
    },
  });
  const shown = row(0).querySelector("th")?.textContent ?? "";
  expect(shown).toBe("Oct 2026");
  rightClick(row(0));
  expect(
    document.querySelector("[role=menu]")?.getAttribute("aria-label"),
  ).toBe(`Actions for ${shown}`);
});

/** A finger set down on a row, as a phone tells it. */
const hold = () => {
  act(() => {
    row(0).dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        pointerType: "touch",
        clientX: 20,
        clientY: 20,
      }),
    );
  });
};
const wait = (ms: number) =>
  act(() => new Promise((resolve) => setTimeout(resolve, ms)));

it("splits by what came while the finger was held", async () => {
  const { client } = await show({ dataset: null });
  hold();
  await wait(100);
  act(() => {
    client.setQueryData(datasetQuery("shop").queryKey, SHOP_DATASET as never);
  });
  await wait(450);
  expect(items()[0]).toBe("Split by channel");
});

it("puts the splits that come later last, under the items that stand", async () => {
  const { client } = await show({ dataset: null });
  hold();
  await wait(550);
  const before = items();
  expect(before).toEqual([
    "Show over time",
    "Show the rows behind Sales",
    "Filter the page to DK",
  ]);
  act(() => {
    client.setQueryData(datasetQuery("shop").queryKey, SHOP_DATASET as never);
  });
  await wait(20);
  expect(items()).toEqual([...before, "Split by channel"]);
});
