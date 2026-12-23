import type { ValueNames } from "@metrics-book/charts";
import { partNames } from "@metrics-book/charts/page-queries";
import { notifyManager, QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../../../api/client";
import { pageQuery, type Page } from "../../data";
import { pageFilters } from "../../filters";
import {
  close,
  csvLink,
  openAt,
  PAGE,
  seedRead,
  SHELL,
  TODAY,
} from "../../test-open";
import { tableQuery } from "./data";
import { record } from "../records/fixtures";
import { recordsQuery } from "../records/data";
import { ACTION } from "../records/fixtures";
import { meQuery } from "../../../shell/theme";

const FILTERS = pageFilters(
  SHELL.filters,
  {},
  { today: TODAY, weekStarts: "monday" },
);
// A table block's inputs, as the page answer carries them: JSON values.
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Inputs = { [key: string]: Json };
const INPUTS: Inputs = {
  rows: "shop.name",
  columns: [
    { dimension: "shop.status" },
    { metric: "sales", dataset: "shop", bar: true },
    { record: "note", show: "latest" },
  ],
  search: true,
  segments: { "shop.status": ["watch", "healthy"], mine: "shop.owner" },
  page_size: 2,
  link: "sales/[partner]",
  actions: ["add_note"],
};
const ROWS = [
  ["Amber", "a", "watch", "viewer@example.test", 20],
  ["Birch", "b", "healthy", "other@example.test", 40],
  ["Cedar", "c", "watch", "Viewer", 10],
].map(([name, id, status, owner, sales]) => ({
  "shop.name": name,
  "shop.id": id,
  "shop.status": status,
  "shop.owner": owner,
  sales,
}));
afterEach(close);
const show = (
  csv = true,
  records = true,
  descriptions?: Page["descriptions"],
  inputs: Inputs = INPUTS,
) =>
  openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      csv,
      ...(descriptions && { descriptions }),
      sections: [{ blocks: [{ table: inputs }] }],
    });
    client.setQueryData(
      tableQuery(inputs, FILTERS, null, undefined, "person:viewer").queryKey,
      {
        rows: ROWS,
        key: "shop.id",
        types: {},
        data: { columns: [], rows: [] },
        formats: { sales: "€#,##0.00" },
        csv: "/api/v1/query-results/result.csv",
        capped: false,
      },
    );
    client.setQueryData(
      recordsQuery("note", ["a", "b"], "person:viewer").queryKey,
      {
        records: records
          ? [{ ...record("n", TODAY, "Call again"), key: "b" }]
          : [],
      },
    );
    client.setQueryData(recordsQuery("note", ["c"], "person:viewer").queryKey, {
      records: [],
    });
    client.setQueryData(recordsQuery("note", ["b"], "person:viewer").queryKey, {
      records: [{ ...record("n", TODAY, "Call again"), key: "b" }],
    });
    client.setQueryData(
      recordsQuery("note", ["a", "c"], "person:viewer").queryKey,
      {
        records: [],
      },
    );
  });
const button = (name: string) => {
  const found = [...document.querySelectorAll("button")].find(
    (each) => each.textContent === name,
  );
  if (!found) throw new Error(`Missing button ${name}`);
  return found;
};
const click = async (name: string) => {
  await act(async () => {
    button(name).click();
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
};
const search = async (text: string) => {
  const box = document.querySelector("[data-block=table] input[type=search]");
  if (!(box instanceof HTMLInputElement)) throw new Error("Missing search");
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
};
const titles = () =>
  [...document.querySelectorAll(".data-title")].map((each) => each.textContent);

it("keeps anonymous table rows and links without private notes, history or actions", async () => {
  const { client } = await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(meQuery.queryKey, {
      kind: "anonymous",
      id: "anonymous",
      name: "Public demo",
      email: "",
      may_admin: false,
      access_version: "v1",
      theme: "system",
    });
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      actions: [{ ...ACTION, name: "add_note" }],
      parameter: { name: "account", dimension: "shop.id", value: "b" },
      sections: [
        { blocks: [{ table: INPUTS }] },
        {
          title: "Notes and history",
          blocks: [{ records: { type: "note", history: true } }],
        },
      ],
    });
    const parameter = { name: "account", dimension: "shop.id", value: "b" };
    const data = {
      rows: ROWS,
      key: "shop.id",
      types: {},
      data: { columns: [], rows: [] },
      formats: {},
      csv: "/api/v1/query-results/public-result.csv",
      capped: false,
    };
    client.setQueryData(
      tableQuery(INPUTS, FILTERS, parameter, undefined, "anonymous").queryKey,
      data,
    );
    client.setQueryData(
      tableQuery(INPUTS, FILTERS, parameter, undefined, "person:viewer")
        .queryKey,
      {
        ...data,
        rows: [{ ...ROWS[0], "shop.name": "Private row" }],
        csv: "/api/v1/query-results/private-result.csv",
        capped: false,
      },
    );
    client.setQueryData(recordsQuery("note", ["b"], "person:viewer").queryKey, {
      records: [record("private", TODAY, "Private note")],
    });
  });
  expect(titles()).toEqual(["Birch", "Amber"]);
  expect(document.querySelector("a[href='/pages/sales/b']")).not.toBeNull();
  expect(csvLink()).toBe("/api/v1/query-results/public-result.csv");
  const body = document.querySelector("main");
  expect(body?.textContent).not.toMatch(
    /Private row|Private note|Notes and history|Actions|Record:note|Mine/,
  );
  expect(
    client.getQueryCache().findAll({ queryKey: ["pages", "records"] }),
  ).toHaveLength(1);
});

it("pages rows, links by their key, scales bars, joins records by key and downloads the stored result", async () => {
  await show();
  expect(titles()).toEqual(["Birch", "Amber"]);
  expect(document.querySelector("a[href='/pages/sales/a']")).not.toBeNull();
  expect(
    document.querySelector("[data-bar] rect:last-child")?.getAttribute("width"),
  ).toBe("100%");
  expect(
    document.querySelector("[data-bar] rect:last-child")?.getAttribute("class"),
  ).toContain("fill-(--mb-accent)");
  expect(document.querySelector("progress")).toBeNull();
  expect(
    document
      .querySelectorAll("[data-bar] rect:last-child")[1]
      ?.getAttribute("width"),
  ).toBe("50%");
  expect(
    document
      .querySelector("a[href='/pages/sales/a']")
      ?.classList.contains("link"),
  ).toBe(true);
  // Each row is its title's link as a card: one stretched link, buttons lifted above it.
  const linked = document.querySelectorAll("tr.data-row.link-card");
  expect(linked.length).toBe(document.querySelectorAll(".data-row").length);
  expect(linked[0]?.querySelectorAll("a.link-card-target")).toHaveLength(1);
  expect(
    linked[0]?.querySelector("th.data-title a.link-card-target"),
  ).not.toBeNull();
  expect(document.querySelectorAll(".data-row")[0]?.textContent).toContain(
    "Call again",
  );
  expect(document.querySelectorAll(".data-row")[1]?.textContent).not.toContain(
    "Call again",
  );
  expect(csvLink()).toBe("/api/v1/query-results/result.csv");
  await click("Next");
  expect(titles()).toEqual(["Cedar"]);
});
it("links a key with a colon, a slash and a space to that entity's page", async () => {
  const key = "AE:12/3 b";
  const { router } = await openAt("/pages/sales/overview", (client) => {
    const inputs = { rows: "shop.id", link: "sales/[partner]" };
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      sections: [{ blocks: [{ table: inputs }] }],
    });
    client.setQueryData(
      tableQuery(inputs, FILTERS, null, undefined, "person:viewer").queryKey,
      {
        rows: [{ "shop.id": key }],
        key: "shop.id",
        types: {},
        data: { columns: [], rows: [] },
        formats: {},
        csv: "/api/v1/query-results/result.csv",
        capped: false,
      },
    );
  });
  const link = document.querySelector("a.link-card-target");
  expect(link?.getAttribute("href")).toBe("/pages/sales/AE%3A12%252F3%20b");
  // The address opens the path the api resolves to this key.
  await act(() => router.navigate({ href: link?.getAttribute("href") ?? "" }));
  expect(router.state.matches.at(-1)?.params).toMatchObject({
    _splat: "sales/AE:12%2F3 b",
  });
});
it("sorts any column, searches dimensions and counts segments before paging", async () => {
  await show();
  await click("Sales");
  expect(titles()).toEqual(["Cedar", "Amber"]);
  await click("Watch (2)");
  expect(titles()).toEqual(["Cedar", "Amber"]);
  await click("Mine (2)");
  expect(titles()).toEqual(["Cedar", "Amber"]);
  await search("Cedar");
  expect(titles()).toEqual(["Cedar"]);
});
it("turns CSV off at the page", async () => {
  await show(false);
  expect(titles()).toEqual(["Birch", "Amber"]);
  expect(document.querySelector("[data-download]")).toBeNull();
});

it("formats currency cells and aligns the metric header and values", async () => {
  const { client } = await show();
  await act(async () => {
    client.setQueryData(
      tableQuery(INPUTS, FILTERS, null, undefined, "person:viewer").queryKey,
      {
        rows: [
          { ...ROWS[0], sales: "87.7954" },
          { ...ROWS[1], sales: "0.0040" },
        ],
        key: "shop.id",
        types: {},
        data: { columns: [], rows: [] },
        formats: { sales: "€#,##0.00" },
        csv: "/api/v1/query-results/result.csv",
        capped: false,
      },
    );
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
  expect(document.querySelectorAll(".data-row")[0]?.textContent).toContain(
    "€87.80",
  );
  expect(document.querySelectorAll(".data-row")[1]?.textContent).toContain(
    "€0.00",
  );
  // A column with bars starts on the left, so the bars line up.
  expect(
    document.querySelector("th[aria-sort=descending]")?.className,
  ).not.toContain("mb-table-num");
  expect(
    document.querySelector("select[aria-label='Sort rows']")?.closest("label")
      ?.className,
  ).toContain("whitespace-nowrap");
});

it("shows a conditional format's label as a chip in its section's kit status", async () => {
  const { client } = await show();
  await act(async () => {
    client.setQueryData(
      tableQuery(INPUTS, FILTERS, null, undefined, "person:viewer").queryKey,
      {
        rows: [
          { ...ROWS[0], sales: "2" },
          { ...ROWS[1], sales: "0" },
        ],
        key: "shop.id",
        data: { columns: [], rows: [] },
        formats: {
          sales: '[>=2][status:worse]"At risk";[>=1]"Watch";"Healthy"',
        },
        types: {},
        csv: "/api/v1/query-results/result.csv",
        capped: false,
      },
    );
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
  const rows = document.querySelectorAll(".data-row");
  expect(rows[0]?.textContent).toContain("At risk");
  expect(rows[1]?.textContent).toContain("Healthy");
  expect(rows[0]?.querySelector("[data-status=worse]")?.className).toBe(
    "mb-status",
  );
  expect(rows[1]?.querySelector("[data-status]")).toBeNull();
});

it("reverses the default metric order with the phone direction control", async () => {
  await show();
  await click("Descending");
  expect(titles()).toEqual(["Cedar", "Amber"]);
  await click("Ascending");
  expect(titles()).toEqual(["Birch", "Amber"]);
});

it("scales fractional bars to the column maximum", async () => {
  const { client } = await show();
  await act(async () => {
    client.setQueryData(
      tableQuery(INPUTS, FILTERS, null, undefined, "person:viewer").queryKey,
      {
        rows: [
          { ...ROWS[0], sales: "0.0040" },
          { ...ROWS[1], sales: "0.0020" },
        ],
        key: "shop.id",
        types: {},
        data: { columns: [], rows: [] },
        formats: { sales: "€#,##0.00" },
        csv: "/api/v1/query-results/result.csv",
        capped: false,
      },
    );
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
  expect(
    [...document.querySelectorAll("[data-bar] rect:last-child")].map((fill) =>
      fill.getAttribute("width"),
    ),
  ).toEqual(["100%", "50%"]);
});

it("breaks equal metric values by key and retains missing segment values only in All", async () => {
  const { client } = await show();
  await act(async () => {
    client.setQueryData(
      tableQuery(INPUTS, FILTERS, null, undefined, "person:viewer").queryKey,
      {
        rows: [
          { ...ROWS[2], sales: 40, "shop.status": null },
          { ...ROWS[1], sales: 40 },
          { ...ROWS[0], sales: 40, "shop.status": "" },
        ],
        key: "shop.id",
        types: {},
        data: { columns: [], rows: [] },
        formats: { sales: "€#,##0.00" },
        csv: "/api/v1/query-results/result.csv",
        capped: false,
      },
    );
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
  expect(titles()).toEqual(["Amber", "Birch"]);
  expect(button("All (3)")).toBeDefined();
  expect(button("Watch (0)")).toBeDefined();
  expect(button("Healthy (1)")).toBeDefined();
  await click("Healthy (1)");
  expect(titles()).toEqual(["Birch"]);
  await click("All (3)");
  await click("Next");
  expect(titles()).toEqual(["Cedar"]);
});

/** Opens a page of the given table blocks, each answering `answer(inputs)`. */
const showTables = (
  tables: readonly Inputs[],
  answer: (
    inputs: Readonly<Record<string, unknown>>,
  ) => ReturnType<typeof answerOf>,
  names: ValueNames = {},
  descriptions?: Page["descriptions"],
  metrics?: Page["metric_descriptors"],
) =>
  openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      ...(metrics && { metric_descriptors: metrics }),
      value_names: names,
      ...(descriptions && { descriptions }),
      sections: [{ blocks: tables.map((table) => ({ table })) }],
    });
    for (const table of tables)
      client.setQueryData(
        tableQuery(
          table,
          FILTERS,
          null,
          undefined,
          "person:viewer",
          metrics?.items,
        ).queryKey,
        answer(table),
      );
  });
const PLAIN: Inputs = {
  rows: "shop.name",
  columns: [{ metric: "sales", dataset: "shop" }],
};
const answerOf = (rows: Record<string, unknown>[], types = {}) => ({
  rows,
  key: "shop.name",
  types,
  data: { columns: [], rows: [] },
  formats: { sales: "#,##0" },
  csv: "/api/v1/query-results/result.csv",
  capped: false,
});
const cells = (row: number) =>
  [
    ...(document
      .querySelectorAll(".data-row")
      [row]?.querySelectorAll("th, td") ?? []),
  ].map((each) => each.textContent);

it("orders a table by its first column in the project's order, unless it sorts by another", async () => {
  const byName = { ...PLAIN, sort: "shop.name" };
  const bySales = { ...PLAIN, sort: "sales" };
  await showTables(
    [byName, bySales],
    () =>
      answerOf([
        { "shop.name": "Aspen", sales: 1 },
        { "shop.name": "Birch", sales: 3 },
        { "shop.name": "Cedar", sales: 2 },
        { "shop.name": "Alder", sales: 0 },
      ]),
    { "shop.name": { order: ["Cedar", "Birch"], tones: { Birch: "bad" } } },
  );
  // A state is marked wherever its row stands.
  expect(
    [...document.querySelectorAll(".value-tone")].map((each) => [
      each.textContent,
      each.getAttribute("data-tone"),
    ]),
  ).toEqual([
    ["Birch", "bad"],
    ["Birch", "bad"],
  ]);
  const first = (row: number) => cells(row)[0];
  expect([0, 1, 2, 3].map(first)).toEqual(["Cedar", "Birch", "Alder", "Aspen"]);
  expect([4, 5, 6, 7].map(first)).toEqual(["Birch", "Cedar", "Aspen", "Alder"]);
});

it("marks a state in a column after the first, and no value that is none", async () => {
  await showTables(
    [
      {
        rows: "shop.name",
        columns: [
          { dimension: "shop.status" },
          { metric: "sales", dataset: "shop" },
        ],
      },
    ],
    () =>
      answerOf([
        { "shop.name": "Aspen", "shop.status": "at_risk", sales: 3 },
        { "shop.name": "Birch", "shop.status": "new", sales: 2 },
      ]),
    { "shop.status": { tones: { at_risk: "bad" } } },
  );
  expect(cells(0)[1]).toBe("At Risk");
  expect(
    [...document.querySelectorAll(".value-tone")].map((each) => [
      each.textContent,
      each.getAttribute("data-tone"),
    ]),
  ).toEqual([["At Risk", "bad"]]);
});

it("draws text and date metrics as text instead of failing the page", async () => {
  const inputs: Inputs = {
    rows: "shop.name",
    columns: [
      { metric: "latest_status", dataset: "shop" },
      { metric: "latest_order_date", dataset: "shop", bar: true },
      { metric: "sales", dataset: "shop" },
    ],
  };
  await showTables([inputs], () => ({
    ...answerOf(
      [
        {
          "shop.name": "Amber",
          latest_status: "Active",
          latest_order_date: "2027-03-31T00:00:00.000Z",
          sales: "1200",
        },
      ],
      { latest_order_date: "date" },
    ),
    formats: { latest_status: "#,##0", sales: "#,##0" },
  }));
  expect(cells(0)).toEqual(["Amber", "Active", "2027-03-31", "1,200"]);
  expect(document.querySelector("[data-bar]")).toBeNull();
});

it("writes a month's first day as the trend's axis does, and keeps the stored value in the row's key", async () => {
  const inputs: Inputs = {
    rows: "shop.cohort_month",
    columns: [{ metric: "sales", dataset: "shop" }],
  };
  await showTables([inputs], () => ({
    ...answerOf(
      [
        { "shop.cohort_month": "2026-01-01", sales: "10" },
        { "shop.cohort_month": "2026-02-01", sales: "20" },
      ],
      { "shop.cohort_month": "date" },
    ),
    key: "shop.cohort_month",
    formats: { sales: "#,##0" },
  }));
  // The table opens on its metric, highest first.
  expect(cells(0)).toEqual(["Feb 2026", "20"]);
  expect(cells(1)).toEqual(["Jan 2026", "10"]);
});

it("writes a date that is a fact about the row as a whole date, a month's first day too", async () => {
  await showTables(
    [
      {
        rows: "shop.store",
        columns: [
          { dimension: "shop.opened_on", dataset: "shop" },
          { metric: "sales", dataset: "shop" },
        ],
      },
    ],
    () => ({
      ...answerOf(
        [
          {
            "shop.store": "North",
            "shop.opened_on": "2026-06-01",
            sales: "20",
          },
          {
            "shop.store": "South",
            "shop.opened_on": "2026-07-01",
            sales: "10",
          },
          {
            "shop.store": "West",
            "shop.opened_on": "2023-10-26",
            sales: "5",
          },
        ],
        { "shop.store": "text", "shop.opened_on": "date" },
      ),
      key: "shop.store",
      formats: { sales: "#,##0" },
    }),
  );
  expect(cells(0)).toEqual(["North", "1 Jun 2026", "20"]);
  expect(cells(1)).toEqual(["South", "1 Jul 2026", "10"]);
  // Longer than the ten characters of a stored day.
  expect(cells(2)).toEqual(["West", "26 Oct 2023", "5"]);
});

it("writes a metric that is a date as it writes a field that is one, a month's first day too", async () => {
  await showTables(
    [
      {
        rows: "shop.store",
        columns: [
          { dimension: "shop.opened_on", dataset: "shop" },
          { metric: "latest_order_date", dataset: "shop" },
        ],
      },
    ],
    () => ({
      ...answerOf(
        [
          {
            "shop.store": "North",
            "shop.opened_on": "2026-05-22",
            latest_order_date: "2026-12-01",
          },
          {
            "shop.store": "South",
            "shop.opened_on": "2026-05-09",
            latest_order_date: "2026-11-01",
          },
        ],
        {
          "shop.store": "text",
          "shop.opened_on": "date",
          latest_order_date: "date",
        },
      ),
      key: "shop.store",
    }),
  );
  const rows = [cells(0), cells(1)];
  expect(rows).toContainEqual(["North", "22 May 2026", "1 Dec 2026"]);
  expect(rows).toContainEqual(["South", "9 May 2026", "1 Nov 2026"]);
});

it("starts the bars and their amounts on one line, the total's amount included", async () => {
  await showTables(
    [
      {
        rows: "shop.name",
        columns: [
          { metric: "sales", dataset: "shop", bar: true },
          { metric: "cost", dataset: "shop" },
        ],
        totals: true,
      },
    ],
    () => ({
      ...answerOf([
        { "shop.name": "Amber", sales: 1030, cost: 1 },
        { "shop.name": "Birch", sales: 997, cost: 2 },
      ]),
      totals: { sales: "2027", cost: 3 },
      formats: { sales: "#,##0", cost: "#,##0" },
    }),
  );
  const bars = [...document.querySelectorAll("[data-bar]")];
  expect(bars).toHaveLength(2);
  for (const bar of bars) {
    expect(bar.parentElement?.className).not.toContain("justify-end");
    expect(bar.closest("td")?.className).not.toContain("mb-table-num");
  }
  const [barred, plain] = document.querySelectorAll("tr.table-total td");
  // The total has no bar, but leaves its room so the amounts line up.
  expect(barred?.textContent).toBe("2,027");
  expect(barred?.querySelector("[aria-hidden]")?.getAttribute("class")).toBe(
    bars[0]?.getAttribute("class"),
  );
  expect(plain?.className).toContain("mb-table-num");
});

it("ends with the total of every metric column, which a search does not change", async () => {
  const table: Inputs = {
    rows: "shop.name",
    columns: [
      { metric: "sales", dataset: "shop" },
      { metric: "cost", dataset: "costs" },
      { metric: "latest_order_date", dataset: "costs" },
    ],
    sort: "cost",
    search: true,
    totals: true,
  };
  await showTables([table], () => ({
    ...answerOf([
      { "shop.name": "Amber", sales: 20, cost: 1, latest_order_date: null },
      { "shop.name": "Birch", sales: 40, cost: null, latest_order_date: null },
      { "shop.name": "Cedar", sales: 10, cost: 3, latest_order_date: null },
    ]),
    totals: { sales: "1234", cost: 4, latest_order_date: null },
    formats: { sales: "#,##0", cost: "#,##0", latest_order_date: null },
    csv: null as unknown as string,
  }));
  // Sorted by a column of the joined dataset; the row without a match is last.
  expect(titles().slice(0, 3)).toEqual(["Cedar", "Amber", "Birch"]);
  const total = () =>
    [
      ...(document
        .querySelector("tr.table-total")
        ?.querySelectorAll("th, td") ?? []),
    ].map((each) => each.textContent);
  expect(total()).toEqual(["Total", "1,234", "4", ""]);
  expect(
    document.querySelector("tbody")?.lastElementChild?.className,
  ).toContain("table-total");
  // One file for the joined rows, written here: no stored result to link.
  expect(csvLink()).toBeUndefined();
  expect(
    document.querySelector("button[data-download]")?.getAttribute("aria-label"),
  ).toBe("Download");
});

it("heads a total of the shown rows with their count, and says why when there is none", async () => {
  const table: Inputs = {
    rows: "shop.name",
    columns: [{ metric: "sales", dataset: "shop" }],
    totals: "rows",
  };
  const rows = [
    { "shop.name": "Amber", sales: 20 },
    { "shop.name": "Birch", sales: 40 },
  ];
  const base = {
    ...answerOf(rows),
    formats: { sales: "#,##0" },
    csv: null as unknown as string,
  };
  const total = () =>
    [
      ...(document
        .querySelector("tr.table-total")
        ?.querySelectorAll("th, td") ?? []),
    ].map((each) => each.textContent);
  await showTables([table], () => ({
    ...base,
    totals: { sales: "60" },
    totalsOf: 2,
  }));
  expect(total()).toEqual(["Total of 2 rows", "60"]);
  expect(document.querySelector("[data-table-total-missing]")).toBeNull();
  close();
  const missing =
    "No total: it covers at most 1,000 rows, and this table has more. Narrow the period or a filter.";
  await showTables([table], () => ({
    ...base,
    totalsOf: 2,
    totalsMissing: missing,
  }));
  expect(document.querySelector("tr.table-total")).toBeNull();
  expect(
    document.querySelector("[data-table-total-missing]")?.textContent,
  ).toBe(missing);
});

it("marks a withheld column's empty cells, and never sorts by it", async () => {
  const table: Inputs = {
    rows: "shop.name",
    columns: [
      { metric: "cost", dataset: "shop" },
      { metric: "sales", dataset: "shop" },
    ],
    sort: "cost",
  };
  const rows = [
    { "shop.name": "Amber", sales: 20 },
    { "shop.name": "Birch", sales: 40 },
  ];
  await showTables([table], () => ({
    ...answerOf(rows),
    dataset: "shop",
    withheld: [
      {
        dataset: "shop",
        name: "cost",
        error: {
          status: 403,
          code: "masked_field_use",
          message: "Masked.",
          value: "supplier_terms",
        },
      },
    ],
  }));
  const title = "Hidden: you can't unmask supplier_terms";
  const marks = [...document.querySelectorAll("[data-masked-value]")];
  expect(marks.map((mark) => mark.getAttribute("title"))).toEqual([
    title,
    title,
  ]);
  expect(marks[0]?.getAttribute("data-masked-value")).toBe("supplier_terms");
  // The first metric the reader has decides the order, not the named one.
  expect(titles()).toEqual(["Birch", "Amber"]);
  expect(
    [...document.querySelectorAll("thead button")].map(
      (each) => each.textContent,
    ),
  ).toEqual(["Name", "Sales"]);
});

it("opens on the declared sort and direction, and keeps each table's sort its own", async () => {
  const rows = [
    { "shop.name": "Amber", sales: 20 },
    { "shop.name": "Birch", sales: 40 },
    { "shop.name": "Cedar", sales: 10 },
  ];
  const lowest = { ...PLAIN, sort: "sales", direction: "asc" };
  const byName = { ...PLAIN, sort: "shop.name" };
  const { router } = await showTables([PLAIN, lowest, byName], () =>
    answerOf(rows),
  );
  const tables = () =>
    [...document.querySelectorAll("[data-block=table]")].map((block) =>
      [...block.querySelectorAll(".data-title")].map(
        (each) => each.textContent,
      ),
    );
  expect(tables()).toEqual([
    ["Birch", "Amber", "Cedar"],
    ["Cedar", "Amber", "Birch"],
    ["Amber", "Birch", "Cedar"],
  ]);
  // Sorting the first table by name leaves the other two as they were.
  await act(async () => {
    document
      .querySelector("[data-block=table] th button")
      ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
  expect(tables()).toEqual([
    ["Amber", "Birch", "Cedar"],
    ["Cedar", "Amber", "Birch"],
    ["Amber", "Birch", "Cedar"],
  ]);
  expect(router.state.location.search).toMatchObject({
    "table.0.0.sort": "shop.name",
  });
});

it("encodes a linked row's key once, and links no key that would open another page", async () => {
  const keys = ["org:1 $& b", "p-1/usage", "../../settings", "..", "a\\b"];
  await showTables(
    [{ ...PLAIN, rows: "shop.id", link: "sales/[partner]" }],
    () => ({
      ...answerOf(keys.map((key) => ({ "shop.id": key, sales: 5 }))),
      key: "shop.id",
    }),
  );
  const links = [...document.querySelectorAll("[data-block=table] tbody a")];
  expect(
    links.map((link) => decodeURIComponent(link.getAttribute("href") ?? "")),
  ).toEqual([
    "/pages/sales/..%2F..%2Fsettings",
    "/pages/sales/org:1 $& b",
    "/pages/sales/p-1%2Fusage",
  ]);
  expect(document.querySelectorAll("[data-block=table] tbody tr")).toHaveLength(
    keys.length,
  );
});

it("sorts by the row key when the declared sort names it, even with a label", async () => {
  const labelled = {
    ...PLAIN,
    rows: "shop.id",
    label: "shop.trading_name",
    sort: "shop.id",
    direction: "asc",
  };
  await showTables([labelled], () => ({
    ...answerOf([
      { "shop.id": "p-2", "shop.trading_name": "Amber", sales: 5 },
      { "shop.id": "p-1", "shop.trading_name": "Zest", sales: 9 },
    ]),
    key: "shop.id",
  }));
  expect(titles()).toEqual(["Zest", "Amber"]);
});

it("shows the declared label in the first column while the key links the row", async () => {
  const inputs = {
    ...PLAIN,
    rows: "shop.id",
    label: "shop.trading_name",
    link: "sales/[partner]",
    search: true,
  };
  await showTables([inputs], () => ({
    ...answerOf([
      { "shop.id": "p-1", "shop.trading_name": "Zest Foods", sales: 5 },
      { "shop.id": "p-2", "shop.trading_name": "", sales: 9 },
    ]),
    key: "shop.id",
  }));
  expect(titles()).toEqual(["p-2", "Zest Foods"]);
  expect(
    document.querySelector("a[href='/pages/sales/p-1']")?.textContent,
  ).toBe("Zest Foods");
  expect(document.querySelector("th button")?.textContent).toBe("Trading name");
});

const OPENS = {
  dimension: "partners.trading_name",
  link: "sales/[partner]",
  key: "partners.partner",
};
const contracts = [
  {
    "shop.id": "c-1",
    "partners.trading_name": "Zest Foods",
    "partners.partner": "p-1",
    sales: 5,
  },
  {
    "shop.id": "c-2",
    "partners.trading_name": "Nobody yet",
    "partners.partner": null,
    sales: 9,
  },
  {
    "shop.id": "c-3",
    "partners.trading_name": "",
    "partners.partner": "p-3",
    sales: 2,
  },
];
const opened = () =>
  [...document.querySelectorAll("[data-block=table] tbody a")].map((link) => [
    link.textContent,
    link.getAttribute("href"),
  ]);

it("opens the page of what a column names, by the key beside it", async () => {
  await showTables(
    [{ ...PLAIN, rows: "shop.id", columns: [OPENS, "sales"] }],
    () => ({
      ...answerOf(contracts),
      key: "shop.id",
    }),
  );
  // A row without a key, or without a name to press, opens nothing.
  expect(opened()).toEqual([["Zest Foods", "/pages/sales/p-1"]]);
  // The row itself opens nothing, so it is no card.
  expect(document.querySelector("tr.link-card")).toBeNull();
});

const REGION = { name: "region", dimension: "late_orders.region", value: "n" };
it.each<[string, typeof REGION | null, Inputs]>([
  [
    "a row names",
    null,
    {
      link: "customers/[customer]",
      columns: [{ metric: "total", dataset: "shop" }],
    },
  ],
  // On a page of one region the rows are records, so only the column's link
  // says they are customers: by its own key each order would be a row.
  [
    "a column names, on an entity page",
    REGION,
    {
      columns: [
        { dimension: "late_orders.customer_id", link: "customers/[customer]" },
        { metric: "total", dataset: "shop" },
      ],
    },
  ],
])(
  "opens the customer %s, never the order that is the primary key",
  async (_name, parameter, inputs) => {
    const table: Inputs = { rows: "late_orders.customer_id", ...inputs };
    // The answer comes through the table's own query, which picks the key.
    const answers = vi.fn((request: Request) =>
      Promise.resolve(
        Response.json(
          request.url.includes("/datasets/")
            ? {
                models: [
                  {
                    name: "late_orders",
                    fields: [
                      { name: "order_id", primary_key: true },
                      { name: "customer_id" },
                    ],
                  },
                ],
                dimensions: [],
                metrics: [],
              }
            : request.url.includes("/catalog/tree")
              ? { datasets: [{ name: "shop" }] }
              : {
                  result_id: "late",
                  columns: [],
                  result: {
                    fields: ["customer_id", "total"],
                    records: [["c-7", 3]],
                  },
                  next_cursor: null,
                },
        ),
      ),
    );
    // The client keeps the fetch and the address it was made with, so each call
    // is given this test's.
    const { GET, POST } = api;
    const answered = (call: unknown) =>
      ((path: string, init?: object) =>
        (call as (path: string, init: object) => unknown)(path, {
          baseUrl: location.origin,
          ...init,
          fetch: answers,
        })) as never;
    const calls = [
      vi.spyOn(api, "GET").mockImplementation(answered(GET)),
      vi.spyOn(api, "POST").mockImplementation(answered(POST)),
    ];
    const read = await new QueryClient()
      .query(tableQuery(table, FILTERS, parameter, undefined, "person:viewer"))
      .finally(() => {
        for (const call of calls) call.mockRestore();
      });
    expect(read.key).toBe("late_orders.customer_id");
    await showTables([table], () => ({
      ...answerOf(read.rows),
      key: read.key,
    }));
    expect(opened()).toEqual([["c-7", "/pages/customers/c-7"]]);
  },
);

it("keeps a row's own link beside a column's", async () => {
  await showTables(
    [
      {
        ...PLAIN,
        rows: "shop.id",
        link: "contracts/[id]",
        columns: [OPENS, "sales"],
      },
    ],
    () => ({ ...answerOf(contracts.slice(0, 1)), key: "shop.id" }),
  );
  expect(opened()).toEqual([
    ["c-1", "/pages/contracts/c-1"],
    ["Zest Foods", "/pages/sales/p-1"],
  ]);
});

it("opens nothing from a column whose key came masked", async () => {
  await showTables(
    [{ ...PLAIN, rows: "shop.id", columns: [OPENS, "sales"] }],
    () => {
      const answer = answerOf(contracts);
      return { ...answer, key: "shop.id", masked: ["partners.partner"] };
    },
  );
  expect(document.body.textContent).toContain("Zest Foods");
  expect(opened()).toEqual([]);
});

it.each([
  ["a row's own page by its key", undefined, contracts.length],
  ["nothing from a row whose key came masked", ["shop.id"], 0],
])("opens %s", async (_name, masked, links) => {
  await showTables(
    [{ ...PLAIN, rows: "shop.id", link: "sales/[id]", columns: ["sales"] }],
    () => ({
      ...answerOf(contracts),
      key: "shop.id",
      ...(masked && { masked }),
    }),
  );
  expect(document.body.textContent).toContain("c-1");
  expect(opened()).toHaveLength(links);
});

it("names stored values, and sorts, counts, links and searches by the stored ones too", async () => {
  await showTables(
    [
      {
        rows: "shop.kind",
        columns: [
          { dimension: "shop.status" },
          { metric: "sales", dataset: "shop" },
        ],
        link: "sales/[partner]",
        segments: { "shop.status": ["pay_per_use"] },
        search: true,
        order: "shop.kind",
        direction: "ascending",
      },
    ],
    () => ({
      ...answerOf([
        { "shop.kind": "gift_card", "shop.status": "pay_per_use", sales: 5 },
        { "shop.kind": "beach_club", "shop.status": "Paid up", sales: 9 },
      ]),
      key: "shop.kind",
    }),
    { "shop.kind": { names: { beach_club: "Spa & beach" } } },
  );
  // In the stored order: beach_club, then gift_card.
  expect(titles()).toEqual(["Spa & beach", "Gift Card"]);
  expect(
    document.querySelector("a[href='/pages/sales/gift_card']")?.textContent,
  ).toBe("Gift Card");
  expect(cells(0)).toContain("Paid up");
  expect(cells(1)).toContain("Pay per Use");
  expect(button("Pay per Use (1)")).toBeDefined();
  for (const words of ["beach_club", "spa &"]) {
    await search(words);
    expect(titles()).toEqual(["Spa & beach"]);
  }
});

it("stays a table whatever its rows hold, and wraps the columns of notes and long text", async () => {
  const long = "Makes outerwear and knitwear for cold coasts and long winters.";
  const wrapped = async (inputs: Inputs, status = "watch") => {
    await openAt("/pages/sales/overview", (client) => {
      client.setQueryData(pageQuery(PAGE.path).queryKey, {
        ...PAGE,
        actions: [ACTION],
        sections: [{ blocks: [{ table: inputs }] }],
      });
      client.setQueryData(
        tableQuery(inputs, FILTERS, null, undefined, "person:viewer").queryKey,
        {
          rows: ROWS.map((row, index) => ({
            ...row,
            // One long text anywhere in the answer, on the page shown or not.
            "shop.status": index === 2 ? status : "watch",
          })),
          key: "shop.id",
          types: {},
          data: { columns: [], rows: [] },
          formats: {},
          csv: "/api/v1/query-results/result.csv",
          capped: false,
        },
      );
      // The notes of any two rows on the page. Unseeded, the browser asks for
      // them, and the failed answer replaces the table when it arrives first.
      for (const keys of [
        ["a", "b"],
        ["a", "c"],
        ["b", "c"],
      ])
        client.setQueryData(
          recordsQuery("note", keys, "person:viewer").queryKey,
          { records: [] },
        );
    });
    expect(document.querySelector(".data-table")).toBeNull();
    const found = [
      ...document.querySelectorAll(".data-matrix thead .data-long"),
    ].map((cell) => cell.textContent);
    close();
    return found;
  };
  const figures: Inputs = {
    rows: "shop.name",
    columns: [
      { dimension: "shop.status" },
      { metric: "sales", dataset: "shop" },
    ],
    page_size: 2,
  };
  expect(await wrapped(figures)).toEqual([]);
  expect(await wrapped(figures, long)).toEqual(["Status"]);
  expect(await wrapped({ ...figures, actions: ["add_note"] })).toEqual([]);
  const noted = (show: string): Inputs => ({
    ...figures,
    columns: [{ record: "note", show }],
  });
  expect(await wrapped(noted("count"))).toEqual([]);
  expect(await wrapped(noted("latest"))).toEqual(["Note"]);
});

it("heads a column with the metric's short name and says the full one behind it", async () => {
  const { router } = await showTables(
    [
      {
        rows: "shop.name",
        // The page catalog writes a short name as the column's label.
        columns: [
          {
            metric: "sales",
            dataset: "shop",
            label: "Turnover",
            bar: true,
          },
        ],
        sort: "sales",
      },
    ],
    () => ({
      ...answerOf([{ "shop.name": "Amber", sales: 20 }]),
      formats: { sales: "#,##0" },
    }),
  );
  const heading = [...document.querySelectorAll("thead th button")].at(-1);
  expect(heading?.textContent).toBe("Turnover");
  expect(heading?.getAttribute("title")).toBe("Sales.");
  expect(document.querySelector("[data-bar]")?.getAttribute("aria-label")).toBe(
    "Turnover: 20",
  );
  // The address keeps the metric's key, so a link survives a new short name.
  await click("Turnover");
  expect(router.state.location.search).toMatchObject({
    "table.0.0.sort": "sales",
  });
});

it("draws two columns of one metric apart, and sorts by the limited one's label", async () => {
  const measure = "sales | where(shop.status == 'watch')";
  const table: Inputs = {
    rows: "shop.name",
    columns: [
      { metric: "sales", dataset: "shop" },
      {
        metric: "sales",
        dataset: "shop",
        label: "Sales to watch",
        bar: true,
        where: [{ field: "shop.status", label: "Status", values: ["watch"] }],
      },
    ],
    sort: "Sales to watch",
    totals: true,
  };
  const { router } = await showTables([table], () => ({
    ...answerOf([
      { "shop.name": "Amber", sales: 20, [measure]: 1 },
      { "shop.name": "Birch", sales: 40, [measure]: 5 },
      { "shop.name": "Cedar", sales: 30, [measure]: 9 },
    ]),
    totals: { sales: "90", [measure]: "15" },
    formats: { sales: "#,##0", [measure]: "#,##0" },
  }));
  const cells = () =>
    [...document.querySelectorAll("tbody tr")].map((row) =>
      [...row.querySelectorAll("th, td")].map((each) => each.textContent),
    );
  expect(cells()).toEqual([
    ["Cedar", "30", "9"],
    ["Birch", "40", "5"],
    ["Amber", "20", "1"],
    ["Total", "90", "15"],
  ]);
  const headings = [...document.querySelectorAll("thead th")];
  expect(headings.map((each) => each.textContent)).toEqual([
    "Name",
    "Sales",
    "Sales to watch",
  ]);
  expect(headings.map((each) => each.getAttribute("aria-sort"))).toEqual([
    null,
    null,
    "descending",
  ]);
  // The heading says what the column measures.
  expect(
    headings.map((each) => each.querySelector("button")?.title ?? ""),
  ).toEqual(["", "", "Sales, filtered to Status: Watch."]);
  expect(document.querySelector("[data-bar]")?.getAttribute("aria-label")).toBe(
    "Sales to watch: 9",
  );
  await click("Sales to watch");
  expect(cells()[0]).toEqual(["Amber", "20", "1"]);
  expect(router.state.location.search).toMatchObject({
    "table.0.0.sort": "Sales to watch",
  });
  await click("Sales");
  expect(cells()[0]).toEqual(["Amber", "20", "1"]);
  expect(cells()[1]).toEqual(["Cedar", "30", "9"]);
});

it("describes the date scope of empty rows", async () => {
  await showTables(
    [
      { ...PLAIN, dates: "all" },
      { ...PLAIN, dates: "rows" },
      { ...PLAIN, period: false },
      PLAIN,
    ],
    () => answerOf([]),
  );
  expect(
    [...document.querySelectorAll("[data-empty-state]")].map(
      (state) => state.textContent,
    ),
  ).toEqual([
    "Nothing to show",
    "Nothing to show",
    "Nothing to show",
    "Nothing in this period",
  ]);
});

it("does not blame the period where none of a table's datasets has a date", async () => {
  const lines = () =>
    [...document.querySelectorAll("[data-empty-state]")].map(
      (state) => state.textContent,
    );
  for (const [dates, line] of [
    [{ shop: null }, "Nothing to show"],
    [{ shop: "shop.day" }, "Nothing in this period"],
    [{ shop: null, stock: "stock.day" }, "Nothing in this period"],
  ] as const) {
    await showTables([PLAIN], () => ({
      ...answerOf([]),
      behind: { dataset: "shop", dates, groups: [] },
    }));
    expect(lines()).toEqual([line]);
    close();
  }
});

it("says which dates a table covers, and opens on a period its page no longer offers", async () => {
  // mb build marks the table and takes the period out of the page's filters.
  for (const [dates, words] of [
    ["all", "All dates"],
    ["rows", "Rows from all dates"],
  ] as const) {
    const inputs: Inputs = { ...INPUTS, columns: [], segments: {}, dates };
    const page = {
      ...PAGE,
      filters: [],
      exports: ["pdf" as const],
      sections: [{ blocks: [{ table: inputs }] }],
    };
    for (const address of [
      "?period=last_7_days&compare=prior_year",
      "?export=pdf",
    ]) {
      await openAt(`/pages/sales/overview${address}`, (client) => {
        client.setQueryData(pageQuery(PAGE.path).queryKey, page);
        // The answer sits under the default period's key: the address's own
        // period is never read.
        client.setQueryData(
          tableQuery(inputs, FILTERS, null, undefined, "person:viewer")
            .queryKey,
          {
            rows: ROWS,
            key: "shop.id",
            types: {},
            data: { columns: [], rows: [] },
            formats: {},
            csv: "/api/v1/query-results/result.csv",
            capped: false,
          },
        );
      });
      expect(document.querySelector("[data-table-dates]")?.textContent).toBe(
        words,
      );
      const rows =
        address === "?export=pdf"
          ? [...document.querySelectorAll(".print-table tbody tr")].map(
              (row) => row.firstElementChild?.textContent,
            )
          : titles();
      expect(rows).toEqual(["Cedar", "Birch"]);
      // The line the PowerPoint export prints under its title.
      expect(
        document.querySelector("[data-export-filters]")?.textContent,
      ).toMatch(dates === "all" ? /^All dates;/u : /^Month to date: /u);
      close();
    }
  }
});

it("heads a column that has no name of its own with the metric's label, as a tile does", async () => {
  await showTables(
    [PLAIN],
    () => answerOf([{ "shop.name": "Amber", sales: 20 }]),
    {},
    undefined,
    {
      viewer: "person:viewer",
      items: {
        "shop.sales": {
          label: "Total net sales excl VAT DKK",
          format: "#,##0",
          tags: [],
          values: null,
        },
      },
    },
  );
  const heading = [...document.querySelectorAll("thead th button")].at(-1);
  expect(heading?.textContent).toBe("Total net sales excl VAT DKK");
});

it("says what a heading means without reading anything, and the heading still sorts", async () => {
  await show(true, true, {
    viewer: "person:viewer",
    metrics: { "shop.sales": { label: "Net sales", text: "After returns." } },
    dimensions: { "shop.name": { label: "Shop", text: "One per shop." } },
  });
  const heading = (index: number) =>
    [...document.querySelectorAll("thead th")][index];
  // Status has no description: nothing to open.
  expect(
    [0, 1, 2].map(
      (index) =>
        heading(index)?.querySelector(".data-heading .explained-name")
          ?.textContent,
    ),
  ).toEqual(["Shop", undefined, "Sales"]);
  const asked = vi.spyOn(globalThis, "fetch");
  const sort = heading(2)?.querySelector("button");
  expect(sort?.getAttribute("aria-description")).toBe(
    "Net sales: After returns.",
  );
  await act(async () => {
    sort?.click();
    await Promise.resolve();
  });
  expect(heading(2)?.getAttribute("aria-sort")).not.toBeNull();
  expect(asked).not.toHaveBeenCalled();
  asked.mockRestore();
});

it("heads the first column with the dimension's governed label, else the field's name in words", async () => {
  const inputs: Inputs = {
    ...PLAIN,
    rows: "shop.id",
    label: "shop.market_name",
    columns: [{ dimension: "channel" }, { dimension: "status" }],
  };
  const show = (
    dimensions: Record<string, { label: string | null; text: string }>,
  ) =>
    showTables(
      [inputs],
      () => ({
        ...answerOf([
          {
            "shop.id": "p-1",
            "shop.market_name": "UAE",
            "shop.channel": "Web",
            "shop.status": "Open",
          },
        ]),
        key: "shop.id",
      }),
      {},
      { viewer: "person:viewer", metrics: {}, dimensions },
    );
  const heads = () =>
    [...document.querySelectorAll("thead th")].map((each) =>
      each.textContent.trim(),
    );
  await show({
    "shop.market_name": { label: "Heard from", text: "Where it began." },
    "shop.channel": { label: "Sold through", text: "The channel." },
  });
  // The label where the model gives one; the name in words where it does not.
  expect(heads()).toEqual(["Heard from", "Sold through", "Status"]);
  document.body.replaceChildren();
  await show({});
  expect(heads()).toEqual(["Market name", "Channel", "Status"]);
});

it("explains the field the first column shows, and names a field as the catalog does, not as the page", async () => {
  const inputs: Inputs = {
    ...PLAIN,
    rows: "shop.id",
    label: "shop.trading_name",
    columns: [
      { dimension: "status", label: "How it goes" },
      { metric: "sales", dataset: "shop" },
    ],
  };
  await showTables(
    [inputs],
    () => ({
      ...answerOf([{ "shop.id": "p-1", "shop.trading_name": "Zest" }]),
      key: "shop.id",
    }),
    {},
    {
      viewer: "person:viewer",
      metrics: {},
      dimensions: {
        "shop.id": { label: "Shop key", text: "A surrogate key." },
        "shop.trading_name": { label: null, text: "The name over the door." },
        "shop.status": { label: null, text: "Open or closed." },
      },
    },
  );
  expect(
    [...document.querySelectorAll("thead th button:not(.data-sort)")].map(
      (each) => each.getAttribute("aria-description"),
    ),
  ).toEqual([
    "Trading name: The name over the door.",
    "Status: Open or closed.",
    null,
  ]);
});

it("keeps another viewer's descriptions off the page", async () => {
  await show(true, true, {
    viewer: "person:other",
    metrics: { "shop.sales": { label: "Net sales", text: "After returns." } },
    dimensions: {},
  });
  expect(document.querySelector(".explained-name")).toBeNull();
});

it("names the row whose value is empty", async () => {
  await showTables([PLAIN], () =>
    answerOf([
      { "shop.name": "Amber", sales: 20 },
      { "shop.name": null, sales: 1 },
    ]),
  );
  expect(titles()).toEqual(["Amber", "No value"]);
});

it("says a short name's full one in the box once, with what the metric means", async () => {
  await showTables(
    [
      {
        rows: "shop.name",
        columns: [{ metric: "sales", dataset: "shop", label: "Turnover" }],
      },
    ],
    () => answerOf([{ "shop.name": "Amber", sales: 20 }]),
    {},
    {
      viewer: "person:viewer",
      metrics: {
        "shop.sales": { label: "Total net sales", text: "After returns." },
      },
      dimensions: {},
    },
  );
  const heading = [
    ...document.querySelectorAll("thead th button:not(.data-sort)"),
  ].at(-1);
  expect(heading?.textContent).toBe("Turnover");
  expect(heading?.getAttribute("title")).toBeNull();
  expect(heading?.getAttribute("aria-description")).toBe(
    "Total net sales: After returns.",
  );
});

it("draws a row's name as something to read when its value has a description", async () => {
  await showTables(
    [{ ...PLAIN, rows: "shop.id", label: "shop.trading_name" }],
    () => ({
      ...answerOf([
        { "shop.id": "p-1", "shop.trading_name": "Amber", sales: 20 },
        { "shop.id": "p-2", "shop.trading_name": "Birch", sales: 40 },
      ]),
      key: "shop.id",
    }),
    {
      "shop.trading_name": {
        descriptions: { Amber: "The first shop we opened." },
      },
    },
  );
  const described = [...document.querySelectorAll(".data-title .explained")];
  expect(described.map((each) => each.textContent)).toEqual(["Amber"]);
});

it("keeps a collapsed table behind View table on screen and in full in print", async () => {
  await show(true, true, undefined, { ...INPUTS, screen: "collapsed" });
  const toggle = button("View table");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(toggle.className).toContain("print:hidden");
  // Named by the block's heading, beginning with the words it shows.
  expect(toggle.getAttribute("aria-label")).toMatch(/^View table: ./u);
  const panel = document.getElementById(
    toggle.getAttribute("aria-controls") ?? "",
  );
  // Closed on screen, but still in the document and shown by the browser's print.
  expect(panel?.className).toContain("hidden");
  expect(panel?.className).toContain("print:block");
  expect(panel?.querySelector("table")).not.toBeNull();
  await click("View table");
  expect(button("Hide table").getAttribute("aria-expanded")).toBe("true");
  expect(panel?.className ?? "").not.toMatch(/(^| )hidden( |$)/u);
});

it("shows a table without screen: collapsed as it always did", async () => {
  await show();
  expect(
    [...document.querySelectorAll("button")].some(
      (each) => each.textContent === "View table",
    ),
  ).toBe(false);
});

/** A table of two metrics, of which visits do not follow the country filter. */
const showUnfollowed = () => {
  const inputs: Inputs = {
    rows: "shop.name",
    columns: [
      { metric: "sales", dataset: "shop" },
      { metric: "visits", dataset: "shop" },
    ],
  };
  return openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      sections: [{ blocks: [{ table: inputs }] }],
    });
    const part = seedRead(client, {
      unapplied: [
        {
          block: "0.0",
          dataset: "shop",
          metric: "visits",
          field: "shop.country",
          kind: "filter",
          filter: "country",
        },
      ],
    });
    client.setQueryData(
      tableQuery(
        inputs,
        FILTERS,
        null,
        undefined,
        "person:viewer",
        undefined,
        part("0.0", partNames.table),
      ).queryKey,
      {
        rows: ROWS.map((row) => ({ ...row, visits: 90 })),
        key: "shop.id",
        types: {},
        data: { columns: [], rows: [] },
        formats: {},
        csv: null,
        capped: false,
      },
    );
  });
};
const UNFOLLOWED = "Visits is not filtered by Country.";

it("marks the heading of the one column whose metric does not follow a filter", async () => {
  await showUnfollowed();
  const headings = [
    ...document.querySelectorAll("[data-block=table] th[scope=col]"),
  ];
  expect(
    headings.map((heading) =>
      heading.querySelector("[data-reach] button")?.getAttribute("aria-label"),
    ),
  ).toEqual([undefined, undefined, UNFOLLOWED]);
  // Its columns say it, so the block has no mark of its own.
  expect(document.querySelectorAll("[data-reach]")).toHaveLength(1);
});

it("marks the same value on each card of a phone, and says it once to a screen reader", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(width < 640px)",
  }));
  await showUnfollowed();
  const cards = [
    ...document.querySelectorAll<HTMLButtonElement>(
      ".data-card-label [data-reach] button",
    ),
  ];
  expect(cards.map((mark) => mark.getAttribute("aria-label"))).toEqual(
    ROWS.map(() => UNFOLLOWED),
  );
  // A card's labels repeat its headings, out of a screen reader's way.
  for (const mark of cards) {
    expect(mark.closest("[aria-hidden=true]")).not.toBeNull();
    expect(mark.tabIndex).toBe(-1);
  }
  expect(
    [...document.querySelectorAll("thead .data-heading-text .sr-only")].map(
      (each) => each.textContent,
    ),
  ).toEqual([`. ${UNFOLLOWED}`]);
});
