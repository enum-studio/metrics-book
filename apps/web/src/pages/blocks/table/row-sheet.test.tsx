import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { datasetQuery } from "../../../catalog/dataset/queries";
import { useDialogs } from "../../../shell/dialog-test";
import { pageQuery, shellQuery, type Shell } from "../../data";
import { pageFilters } from "../../filters";
import type { Unapplied } from "../../page-read";
import {
  close,
  openAt,
  OVER,
  PAGE,
  seedRead,
  SHELL,
  TODAY,
} from "../../test-open";
import { partNames } from "@metrics-book/charts/page-queries";
import { columnsOf, tableQuery, type TableAnswer } from "./data";

type Asked = {
  aql: string;
  dataset: string;
  input: { filters: { field: string; values: unknown[] }[] };
};
const served = vi.hoisted(() => ({
  paths: [] as string[],
  asked: [] as Asked[],
  grain: "auto",
  warnings: [] as unknown[],
  refused: false,
  empty: false,
}));
vi.mock("../../../api/client", async (importOriginal) => {
  type ClientModule = typeof import("../../../api/client");
  const original = await importOriginal<ClientModule>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        if (path === "/api/v1/me/recents")
          return new Response(null, { status: 204 });
        served.paths.push(path);
        if (path.startsWith("/api/v1/metrics/"))
          return Response.json({
            label: path.endsWith("orders") ? "Orders" : "Sales",
            format: "#,##0",
            tags: [],
            values: { date: "orders.ordered_on", grain: served.grain },
          });
        if (path.startsWith("/api/v1/datasets/")) return Response.json(SHOP);
        if (path !== "/api/v1/query")
          return new Response(null, { status: 404 });
        const asked = (await request.json()) as Asked;
        served.asked.push(asked);
        if (served.refused)
          return Response.json(
            {
              error: "masked_field_use",
              message: "You may not see this number.",
            },
            { status: 403 },
          );
        const series = asked.aql.includes("bucket");
        const fields = series
          ? ["bucket", "value"]
          : ["channel", /(sales|orders): /u.exec(asked.aql)?.[1] ?? "sales"];
        return Response.json({
          columns: fields.map((name) => ({ name, semantic_type: null })),
          result: {
            fields,
            records: served.empty
              ? []
              : series
                ? [
                    ["2026-11-02", 4],
                    ["2026-11-03", 6],
                    ["2026-11-04", 5],
                  ]
                : [
                    ["Web", 18],
                    ["Store", 12],
                  ],
          },
          result_id: "result",
          next_cursor: null,
          has_more: false,
          total_rows: 3,
          warnings: served.warnings,
        });
      },
    }),
  };
});
vi.mock("../../../charts/line", () => ({
  LineView: (props: { categories: string[]; dateGrain?: string }) => (
    <div
      data-line
      data-grain={props.dateGrain}
      data-points={props.categories.join("|")}
    />
  ),
}));
useDialogs();

const SHOP = {
  name: "shop",
  dimensions: [],
  metrics: [{ name: "sales" }, { name: "orders" }],
  truncated: false,
  models: [
    { name: "orders", fields: [{ name: "channel" }] },
    { name: "partners", fields: [{ name: "country" }] },
  ],
};
const WITH_CHANNEL: Shell = {
  ...SHELL,
  filters: [
    ...SHELL.filters,
    { name: "channel", kind: "dimension", dimension: "orders.channel" },
    { name: "region", kind: "dimension", dimension: "partners.region" },
  ],
};
const FILTERS = [...PAGE.filters, "channel", "region"];
const INPUTS = {
  rows: "partners.country",
  columns: [
    { metric: "sales", dataset: "shop" },
    { metric: "orders", dataset: "shop" },
  ],
};
const described = {
  label: null,
  format: null,
  tags: [],
  values: { date: "orders.ordered_on" },
  row: { own: true, listed: true },
};
const DESCRIPTORS = {
  "shop.sales": described,
  "shop.orders": described,
  "stock.orders": described,
};
const ANSWER: TableAnswer = {
  rows: [
    { "partners.country": "DK", sales: 30, orders: 3 },
    { "partners.country": "SE", sales: 20, orders: 2 },
  ],
  key: "partners.country",
  types: {},
  data: { columns: [], rows: [] },
  formats: {},
  csv: "/api/v1/query-results/result.csv",
  capped: false,
  behind: {
    dataset: "shop",
    dates: { shop: "orders.ordered_on" },
    groups: ["partners.country"],
    blank: [],
  },
};

afterEach(() => {
  close();
  Object.assign(served, {
    paths: [],
    asked: [],
    grain: "auto",
    warnings: [],
    refused: false,
    empty: false,
  });
});

const settle = () =>
  act(async () => {
    for (let turn = 0; turn < 12; turn += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
  });
/** The page on last month and one region, its first row's menu open, and one item chosen. */
const choose = async (
  label: string,
  answer = ANSWER,
  {
    inputs = INPUTS,
    parameter,
    unapplied,
  }: {
    inputs?: Record<string, unknown>;
    /** The entity of the page, where it is one. */
    parameter?: { name: string; dimension: string; value: string };
    unapplied?: readonly Unapplied[];
  } = {},
) => {
  const path = parameter === undefined ? PAGE.path : "sales/[partner]";
  const at = parameter === undefined ? path : `sales/${parameter.value}`;
  const search = { period: "last_month", region: "North" } as const;
  await openAt(
    `/pages/${at}?${new URLSearchParams(search).toString()}`,
    (client) => {
      client.setQueryData(shellQuery.queryKey, WITH_CHANNEL);
      client.setQueryData(pageQuery(at).queryKey, {
        ...PAGE,
        path,
        ...(parameter !== undefined && { parameter }),
        days: OVER,
        filters: FILTERS,
        metric_descriptors: { viewer: "person:viewer", items: DESCRIPTORS },
        sections: [{ blocks: [{ table: inputs }] }],
      } as never);
      client.setQueryData(datasetQuery("shop").queryKey, SHOP as never);
      const part =
        unapplied &&
        seedRead(client, {
          filters: search,
          unapplied,
        });
      client.setQueryData(
        tableQuery(
          inputs,
          pageFilters(WITH_CHANNEL.filters, search, {
            today: TODAY,
            weekStarts: "monday",
            shown: FILTERS,
            through: OVER.through,
          }),
          parameter ?? null,
          undefined,
          "person:viewer",
          DESCRIPTORS,
          part?.("0.0", partNames.table),
        ).queryKey,
        answer,
      );
      for (const key of [
        ["pages", "trend"],
        ["pages", "table"],
        ["catalog", "metric"],
      ])
        client.setQueryDefaults(key, { enabled: true });
    },
  );
  const row = document.querySelector("[data-block=table] tbody tr.data-row");
  act(() => {
    row?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  });
  act(() => {
    row?.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
    );
  });
  act(() => {
    [...document.querySelectorAll<HTMLElement>("[role=menuitem]")]
      .find((each) => each.textContent === label)
      ?.click();
  });
  // The sheet's own code comes with the first press.
  await vi.waitFor(async () => {
    await settle();
    expect(document.querySelector("[data-row-sheet]")).not.toBeNull();
  });
  await settle();
};
const sheet = () =>
  document.querySelector<HTMLElement>("[data-row-sheet]") ?? document.body;
/** What each query is held to, by field. */
const held = () =>
  served.asked.map(({ input }) =>
    Object.fromEntries(
      input.filters.map(({ field, values }) => [field, values]),
    ),
  );

it("draws the row's line with the page's filters and comparison, and the row's value added", async () => {
  await choose("Show over time");
  expect(sheet().querySelector("h2")?.textContent).toBe("DK");
  expect(sheet().querySelector("[data-line]")?.getAttribute("data-grain")).toBe(
    "day",
  );
  // The period and the one it is compared with, and both as the page holds them.
  expect(served.asked).toHaveLength(2);
  expect(served.asked[0]?.aql).toContain("2026-10-01");
  for (const each of held())
    expect(each).toEqual({
      "partners.region": ["North"],
      "partners.country": ["DK"],
    });
  expect(sheet().querySelector("[data-download], [data-add-note]")).toBeNull();
  // The reader's own route: no page read is asked for what its file does not declare.
  expect(served.paths.filter((path) => path.includes("/pages/"))).toEqual([]);
});

it("reads another of the table's metrics when its button is pressed", async () => {
  await choose("Show over time");
  served.asked.length = 0;
  await act(async () => {
    [...sheet().querySelectorAll<HTMLElement>("[role=tab]")]
      .find((each) => each.textContent === "Orders")
      ?.click();
    await Promise.resolve();
  });
  await settle();
  expect(served.asked).toHaveLength(2);
  expect(served.asked.every(({ aql }) => aql.includes("orders"))).toBe(true);
});

it("reads a metric kept by month no finer than that", async () => {
  served.grain = "month";
  await choose("Show over time");
  expect(sheet().querySelector("[data-line]")?.getAttribute("data-grain")).toBe(
    "month",
  );
});

it("lists the row's parts by a dimension the page names, and refuses one that does not split the metric", async () => {
  await choose("Split by channel");
  const cells = [...sheet().querySelectorAll("tbody tr")].map(
    (row) => row.querySelector("th")?.textContent,
  );
  expect(cells).toEqual(["Web", "Store"]);
  expect(served.asked[0]?.aql).toContain("orders.channel");
  for (const each of held())
    expect(each).toEqual({
      "partners.region": ["North"],
      "partners.country": ["DK"],
    });
  close();
  served.warnings = [
    {
      code: "breakdown_not_applied",
      metric: "sales",
      field: "orders.channel",
      suggestion: "",
    },
  ];
  await choose("Split by channel");
  expect(sheet().querySelector("[data-refusal]")?.textContent).toBe(
    "The table cannot group sales by orders.channel.",
  );
  expect(sheet().querySelector("tbody")).toBeNull();
});

it("says a refusal and an empty answer in the blocks' own words", async () => {
  served.refused = true;
  await choose("Show over time");
  expect(sheet().textContent).toContain("You may not see this number.");
  close();
  served.refused = false;
  served.empty = true;
  await choose("Split by channel");
  expect(sheet().querySelector("[data-empty-state]")?.textContent).toContain(
    "No data for these filters",
  );
});

const tabs = () =>
  [...sheet().querySelectorAll("[role=tab]")].map((each) => each.textContent);

it("offers no number that is withheld from the reader", async () => {
  await choose("Show over time", {
    ...ANSWER,
    dataset: "shop",
    withheld: [
      {
        dataset: "shop",
        name: "orders",
        error: { status: 403, code: "masked_field_use", message: "Masked" },
      },
    ],
  });
  expect(tabs()).toEqual([]);
  expect(sheet().textContent).not.toContain("Orders");
});

it("offers no number that is the same in every row", async () => {
  const entry = { block: "0.0", dataset: "shop", metric: "orders" };
  await choose("Show over time", ANSWER, {
    unapplied: [{ ...entry, field: "partners.country", kind: "rows" }],
  });
  expect(tabs()).toEqual([]);
  expect(sheet().textContent).not.toContain("Orders");
});

it.each(["Show over time", "Split by channel"])(
  "keeps what the metric does not follow beside its name (%s)",
  async (item) => {
    await choose(item, ANSWER, {
      unapplied: [
        {
          block: "0.0",
          dataset: "shop",
          metric: "sales",
          field: "partners.region",
          kind: "filter",
          filter: "region",
        },
      ],
    });
    expect(
      sheet().querySelector("[data-reach] button")?.getAttribute("aria-label"),
    ).toBe("Sales is not filtered by Region.");
  },
);

it("holds an entity's page to its entity as well", async () => {
  const parameter = {
    name: "partner",
    dimension: "partners.partner_id",
    value: "P7",
  };
  for (const item of ["Show over time", "Split by channel"]) {
    await choose(item, ANSWER, { parameter });
    expect(served.asked.length).toBeGreaterThan(0);
    for (const each of held())
      expect(each).toEqual({
        "partners.region": ["North"],
        "partners.country": ["DK"],
        "partners.partner_id": ["P7"],
      });
    close();
    served.asked.length = 0;
  }
});

it("counts only what the column counts", async () => {
  const [sales, orders] = INPUTS.columns;
  const web = {
    ...sales,
    label: "Web sales",
    where: [{ field: "orders.channel", label: "Channel", values: ["web"] }],
  };
  const inputs = { ...INPUTS, columns: [web, orders] };
  // The first column of it is the row's own.
  const id = columnsOf(inputs)[1]?.name ?? "";
  await choose(
    "Show over time",
    {
      ...ANSWER,
      rows: ANSWER.rows.map(({ sales: value, ...row }) => ({
        ...row,
        [id]: value,
      })),
    },
    { inputs },
  );
  expect(tabs()).toEqual(["Web sales", "Orders"]);
  expect(served.asked).toHaveLength(2);
  for (const { aql } of served.asked)
    expect(aql).toContain("orders.channel == 'web'");
});

it.each([
  ["without a period", { period: false }],
  // Its first metric has no date, so the table read this one over every date too.
  ["whose dates the build found to be all", { dates: "all" }],
])(
  "reads every date for a table %s, and says no period for its parts",
  async (_, every) => {
    const undated = { ...ANSWER.behind, dates: { shop: null } };
    const inputs = { ...INPUTS, ...every };
    const answer = { ...ANSWER, behind: undated } as TableAnswer;
    await choose("Split by channel", answer, { inputs });
    expect(served.asked).toHaveLength(1);
    expect(served.asked[0]?.aql).not.toContain("ordered_on");
    expect(sheet().textContent).toContain("All dates");
    expect(sheet().textContent).not.toMatch(/20\d\d/u);
    close();
    // No change beside it, and still no parts that each repeat the whole.
    served.warnings = [
      {
        code: "breakdown_not_applied",
        metric: "sales",
        field: "orders.channel",
        suggestion: "",
      },
    ];
    await choose("Split by channel", answer, { inputs });
    expect(sheet().querySelector("[data-refusal]")).not.toBeNull();
  },
);

it("names each number by what finds its rows, where two rows share a value", async () => {
  const stock = { metric: "orders", dataset: "stock" };
  const of = (channel: string, sales: number) => ({
    "partners.country": "DK",
    "orders.channel": channel,
    sales,
    orders: 3,
  });
  await choose(
    "Show over time",
    {
      ...ANSWER,
      rows: [of("Web", 30), of("Store", 20)],
      behind: {
        dataset: "shop",
        dates: { shop: "orders.ordered_on", stock: "orders.ordered_on" },
        groups: ["partners.country", "orders.channel"],
        blank: [],
      },
    },
    { inputs: { ...INPUTS, columns: [INPUTS.columns[0], stock] } },
  );
  expect(sheet().querySelector("h2")?.textContent).toBe("DK, Web");
  expect(held()[0]).toMatchObject({
    "partners.country": ["DK"],
    "orders.channel": ["Web"],
  });
  // Another dataset's number is joined on the first value alone: both rows show it.
  served.asked.length = 0;
  await act(async () => {
    [...sheet().querySelectorAll<HTMLElement>("[role=tab]")].at(-1)?.click();
    await Promise.resolve();
  });
  await settle();
  expect(sheet().querySelector("h2")?.textContent).toBe("DK");
  expect(held()[0]).not.toHaveProperty(["orders.channel"]);
});
