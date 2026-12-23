import { describe, expect, it } from "vitest";
import {
  blockChoiceKeys,
  blockChoices,
  isBlockChoiceKey,
  offeredBlockChoices,
  pageFilters,
  withBlockChoices,
  withTableSplit,
} from "./page-filters.js";
import {
  columnsOf,
  orderTableRows,
  tableChange,
  tableColumnsQuery,
  tableComparison,
  TableJoinError,
  tableLostRows,
  tableRowUnion,
  unappliedTableSplit,
  tableQuery,
  tableSortColumn,
  tableTotalChanges,
  withTableChanges,
} from "./page-queries.js";

const sales = "sales";
const country = { rows: "orders.country", button: "Country", dataset: sales };
const customer = {
  rows: "orders.customer",
  label: "orders.customer_name",
  link: "customers/[customer]",
  dataset: sales,
};
const inputs = {
  rows: country.rows,
  dataset: sales,
  splits: [country, customer],
  columns: [
    {
      metric: "net_sales",
      dataset: sales,
      change: "percent",
      change_min: 100,
    },
    { metric: "return_rate", dataset: sales, change: "percent" },
    { metric: "ad_spend", dataset: "marketing" },
  ],
};
const sections = [
  { blocks: [{ prose: { text: "Read it." } }, { table: inputs }] },
  {
    blocks: [
      { table: inputs },
      { table: { rows: "orders.country" } },
      { trend: { metrics: [{ metric: "net_sales", dataset: sales }] } },
    ],
  },
];
const page = pageFilters(
  [],
  { period: "last_28_days" },
  { today: "2026-06-30", weekStarts: "monday", shown: ["period"] },
);

describe("the split a reader chose", () => {
  it("names each table that offers several by its first split, in page order", () => {
    expect(blockChoiceKeys(sections)).toEqual({
      "0.1": "table.orders.country.by",
      "1.0": "table.orders.country.2.by",
      "1.2": "trend.net_sales.grain",
    });
  });

  it("reads choices from an address and nothing else", () => {
    expect(
      blockChoices({
        "table.orders.country.by": "orders.customer",
        "table.orders.country.2.by": ["orders.customer"],
        "table.0.1.search": "ann",
        "table.orders.x.by": "drop table",
        "trend.net_sales.grain": "month",
        country: "DK",
      }),
    ).toEqual({
      "table.orders.country.by": "orders.customer",
      "table.orders.country.2.by": "orders.customer",
      "trend.net_sales.grain": "month",
    });
    expect(isBlockChoiceKey("table.0.1.search")).toBe(false);
  });

  it("puts the chosen split's own label, link and dataset on its table", () => {
    const [, second] =
      withBlockChoices(sections, {
        "table.orders.country.2.by": "orders.customer",
      }) ?? [];
    expect(second?.blocks[0]?.table).toEqual({
      ...inputs,
      rows: "orders.customer",
      label: "orders.customer_name",
      link: "customers/[customer]",
    });
    const back = withTableSplit(
      withTableSplit(inputs, "orders.customer"),
      "orders.country",
    );
    expect(back).toEqual(inputs);
  });

  it("gives the table the click filter of the split chosen, not the first's", () => {
    const first = { ...country, filter: "country" };
    const second = { ...customer, filter: "customer" };
    const table = { ...inputs, ...first, splits: [first, second] };
    expect(withTableSplit(table, customer.rows)).toMatchObject({
      rows: customer.rows,
      filter: "customer",
    });
    const plain = { ...inputs, ...first, splits: [first, customer] };
    expect(withTableSplit(plain, customer.rows)).not.toHaveProperty("filter");
    expect(
      withTableSplit(withTableSplit(table, customer.rows), country.rows),
    ).toEqual(table);
  });

  it("keeps the all-dates notice only on the split whose rows need it", () => {
    const all = { ...country, dates: "rows" as const };
    const table = { ...inputs, ...all, splits: [all, customer] };
    const selected = withTableSplit(table, customer.rows);
    expect(selected).not.toHaveProperty("dates");
    expect(withTableSplit(selected, country.rows).dates).toBe("rows");
  });

  it("stays on the first split for a value the table does not offer", () => {
    expect(withTableSplit(inputs, "orders.channel")).toBe(inputs);
    expect(
      offeredBlockChoices(
        sections,
        {
          "table.orders.country.by": "orders.channel",
          "table.orders.country.2.by": "orders.customer",
        },
        page,
      ),
    ).toEqual({ "table.orders.country.2.by": "orders.customer" });
  });

  it("groups by the split alone, even when its rows link to a page", () => {
    const schema = {
      models: [
        {
          name: "orders",
          fields: [
            { name: "id", primary_key: true },
            { name: "customer" },
            { name: "customer_name" },
          ],
        },
      ],
      dimensions: [],
    };
    const built = tableQuery(
      withTableSplit(inputs, "orders.customer"),
      schema,
      {
        entity: false,
        anonymous: false,
        date: null,
        range: page.range,
      },
    );
    expect(built?.key).toBe("orders.customer");
    expect(built?.aql).not.toContain("orders.id");
    expect(built?.aql).toContain("orders.customer_name");
  });
});

const facts = {
  net_sales: { tags: ["unit:money", "rollup:sum"], format: "#,##0" },
  return_rate: { tags: ["unit:rate", "rollup:ratio"], format: "0.0%" },
  average_order_value: { tags: ["unit:money", "rollup:average"], format: null },
};
const factsOf = ({ name }: { name: string }) =>
  facts[name as keyof typeof facts];

describe("a change on the comparison period", () => {
  it("stands right after its metric, and only when the page compares", () => {
    expect(columnsOf(inputs).map(({ name }) => name)).toEqual([
      "orders.country",
      "net_sales",
      "change:net_sales",
      "return_rate",
      "change:return_rate",
      "ad_spend",
    ]);
    expect(columnsOf(inputs, false).map(({ kind }) => kind)).not.toContain(
      "change",
    );
    expect(tableSortColumn(columnsOf(inputs), "net_sales.change")?.name).toBe(
      "change:net_sales",
    );
  });

  it("says a share for an amount and points for a rate", () => {
    const percent = { as: "percent" } as const;
    expect(tableChange(percent, 120, "100", facts.net_sales)).toBeCloseTo(0.2);
    expect(tableChange(percent, 0.35, 0.42, facts.return_rate)).toBeCloseTo(
      -0.07,
    );
    expect(tableChange({ as: "number" }, 120, 100, facts.net_sales)).toBe(20);
  });

  it("shows no percent on too little, on nothing, or where a side has no value", () => {
    const percent = { as: "percent", min: 100 } as const;
    expect(tableChange(percent, -100, -200, facts.net_sales)).toBeNull();
    expect(tableChange(percent, 50, 99, facts.net_sales)).toBeNull();
    expect(tableChange(percent, 50, 100, facts.net_sales)).toBe(-0.5);
    expect(tableChange({ as: "percent" }, 50, 0, facts.net_sales)).toBeNull();
    // A reported null amount has no known difference from 50.
    expect(tableChange({ as: "number" }, 50, null, facts.net_sales)).toBeNull();
    expect(
      tableChange({ as: "number" }, 50, null, facts.average_order_value),
    ).toBeNull();
    expect(
      tableChange({ as: "number" }, null, null, facts.net_sales),
    ).toBeNull();
  });

  it("reads the comparison period of the changing metrics alone", () => {
    const read = tableComparison(inputs, sales, "orders.country", () => true);
    expect(read).toEqual([
      {
        dataset: sales,
        metrics: ["net_sales", "return_rate"],
        dated: "net_sales",
        changing: ["net_sales", "return_rate"],
        beside: [],
      },
    ]);
    expect(
      tableComparison(
        withTableSplit(inputs, "orders.customer"),
        sales,
        "orders.customer",
        () => true,
      )[0]?.beside,
    ).toEqual(["orders.customer_name"]);
    expect(
      tableComparison(inputs, sales, "orders.country", () => false),
    ).toEqual([]);
    expect(
      tableColumnsQuery("orders.customer", ["net_sales"], {
        anonymous: false,
        date: "orders.ordered_on",
        range: { start: "2026-05-01", end: "2026-05-31" },
        beside: ["orders.customer_name"],
      }).aql,
    ).toContain(
      "dimensions { customer: orders.customer, customer_name: orders.customer_name } measures { net_sales: net_sales }",
    );
  });

  it("asks the dataset that decides the rows for the groups only it lost", () => {
    const spend = {
      ...inputs,
      columns: [
        { metric: "net_sales", dataset: sales },
        { metric: "ad_spend", dataset: "marketing", change: "number" },
      ],
    };
    expect(
      tableComparison(spend, sales, "orders.country", () => true).map(
        ({ dataset, metrics, changing }) => [dataset, metrics, changing],
      ),
    ).toEqual([
      [sales, ["net_sales"], []],
      ["marketing", ["ad_spend"], ["ad_spend"]],
    ]);
  });

  const before = {
    dataset: sales,
    metrics: ["net_sales", "return_rate"],
    rows: [
      { "orders.country": "DK", net_sales: 100, return_rate: 0.1 },
      { "orders.country": "SE", net_sales: 300, return_rate: 0.2 },
    ],
    cut: false,
  };
  const now = [
    { "orders.country": "DK", net_sales: 150, return_rate: 0.1 },
    { "orders.country": "NO", net_sales: 40, return_rate: 0.3 },
  ];
  const key = "orders.country";

  it("keeps a group that only the comparison period has, at zero", () => {
    const lost = tableLostRows(inputs, key, { rows: now, cut: false }, before);
    expect(lost).toEqual([{ "orders.country": "SE" }]);
    const rows = withTableChanges(
      columnsOf(inputs),
      key,
      sales,
      [...now, ...lost],
      [before],
      factsOf,
    );
    expect(
      rows.map((row) => [
        row[key],
        row.net_sales,
        row["change:net_sales"],
        row["change:return_rate"],
      ]),
    ).toEqual([
      ["DK", 150, 0.5, 0],
      ["NO", 40, null, null],
      ["SE", 0, -1, null],
    ]);
  });

  it("works a change out from the complete days, and shows the number with today", () => {
    // SE sold nothing on the complete days; its only sale is today's.
    const rows = withTableChanges(
      columnsOf(inputs),
      key,
      sales,
      [...now, { [key]: "SE", net_sales: 5, return_rate: 0 }],
      [
        {
          ...before,
          whole: {
            rows: [{ [key]: "DK", net_sales: 120, return_rate: 0.1 }],
            cut: false,
          },
        },
      ],
      factsOf,
    );
    expect(
      rows
        .filter((row) => row[key] !== "NO")
        .map((row) => [row[key], row.net_sales, row["change:net_sales"]]),
    ).toEqual([
      ["DK", 150, expect.closeTo(0.2) as unknown],
      ["SE", 5, -1],
    ]);
  });

  it("accepts equal grouped amounts and refuses a confirmed unrelated metric", () => {
    const repeated = { code: "repeated_total", field: "net_sales" };
    expect(unappliedTableSplit(inputs, [repeated])).toBeUndefined();
    expect(
      unappliedTableSplit(inputs, [
        repeated,
        { code: "breakdown_not_applied", metric: "net_sales", field: key },
      ]),
    ).toContain(key);
  });

  it("caps the anonymous union of two complete periods", () => {
    const period = (name: string) =>
      Array.from({ length: 1500 }, (_, i) => ({ [key]: name + String(i) }));
    const union = tableRowUnion(
      inputs,
      key,
      period("now"),
      { ...before, rows: period("then") },
      2001,
      true,
    );
    expect(union.capped).toBe(true);
    expect(union.rows).toHaveLength(2000);
    expect(union.rows.at(-1)?.[key]).toBe("then499");
  });

  it("keeps reported nulls distinct from a missing group in either period", () => {
    const columns = columnsOf(inputs);
    const rows = withTableChanges(
      columns,
      key,
      sales,
      [
        { [key]: "DK", net_sales: null },
        { [key]: "SE", net_sales: 200 },
      ],
      [
        {
          ...before,
          rows: [before.rows[0]!, { [key]: "SE", net_sales: null }],
        },
      ],
      factsOf,
    );
    expect(rows.map((row) => [row.net_sales, row["change:net_sales"]])).toEqual(
      [
        [null, null],
        [200, null],
      ],
    );
    expect(
      tableTotalChanges(
        columns,
        { net_sales: null },
        { net_sales: 100 },
        factsOf,
      )["change:net_sales"],
    ).toBeNull();
  });

  it("keeps observed comparison groups and leaves unseen values unknown after a cut", () => {
    const cut = { ...before, cut: true };
    expect(tableLostRows(inputs, key, { rows: now, cut: false }, cut)).toEqual([
      { [key]: "SE" },
    ]);
    expect(
      tableLostRows(inputs, key, { rows: now, cut: true }, before),
    ).toEqual([]);
    const [, norway] = withTableChanges(
      [
        {
          ...columnsOf(inputs)[2]!,
          change: { of: columnsOf(inputs)[1]!, as: "number" },
        },
      ],
      key,
      sales,
      now,
      [cut],
      factsOf,
    );
    expect(norway?.["change:net_sales"]).toBeNull();
  });

  it("refuses to place a change where a key has several rows", () => {
    expect(() =>
      withTableChanges(
        columnsOf(inputs),
        key,
        sales,
        [...now, ...now],
        [before],
        factsOf,
      ),
    ).toThrow(TableJoinError);
  });

  it("works the total's change out from the totals, never from the rows", () => {
    expect(
      tableTotalChanges(
        columnsOf(inputs),
        { net_sales: 500, return_rate: 0.15, ad_spend: 9 },
        { net_sales: 400, return_rate: 0.1 },
        factsOf,
      ),
    ).toEqual({
      "change:net_sales": 0.25,
      "change:return_rate": expect.closeTo(0.05) as number,
    });
  });

  it("keeps a group with no change under the others, whichever way it sorts", () => {
    const rows = [
      { k: "a", by: null },
      { k: "b", by: -0.5 },
      { k: "c", by: 2 },
    ];
    const order = (descending: boolean) =>
      orderTableRows(rows, (row) => row.by, {
        key: "k",
        descending,
      }).map(({ k }) => k);
    expect(order(true)).toEqual(["c", "b", "a"]);
    expect(order(false)).toEqual(["b", "c", "a"]);
  });
});
