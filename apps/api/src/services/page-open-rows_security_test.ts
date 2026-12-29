import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { describe, expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";
import { openRowsByTable } from "./block-choices.js";
import { createPageMarkdown } from "./page-markdown.js";
import type { PageAnswer } from "./pages.js";
import type { QueryInput } from "./query.js";
import { ServiceError } from "./service-error.js";
import { DEFAULT_UI } from "./ui.js";

/*
 * The parts of a table's open rows in a Markdown export and `get_page`: they
 * come from governed queries alone, and a refusal, a mask or a cut read never
 * leaves a part, a count or a sum behind.
 */
const principal: Principal = {
  id: "reader",
  client_id: "client",
  kind: "person",
  via: "mcp",
  roles: ["viewer"],
  attributes: {},
};
const CATEGORY = "products.category";
const SUB = "products.sub_category";
const table = {
  rows: CATEGORY,
  dataset: "shop",
  breakdown: { by: SUB, kind: "one" },
  columns: [
    { metric: "net_sales", dataset: "shop" },
    { metric: "customers", dataset: "shop" },
  ],
};
const ROWS = [
  ["Footwear", 30, 12],
  ["Bags", 8, 5],
];
const PARTS = [
  ["Footwear", "Sneakers", 10, 6],
  ["Footwear", "Boots", 18, 9],
  ["Footwear", null, 2, 1],
  ["Bags", "Totes", 7, 5],
];
type Answered = {
  records: unknown[][];
  masked_fields?: { field: string; tag: string; mask: string }[];
  total_rows?: number;
};

async function read(
  search: Record<string, string | string[]>,
  {
    inputs = table,
    parts = () => ({ records: PARTS }),
    again = () => ({ records: ROWS }),
    as = principal,
    page = {},
    rows: first = ROWS,
  }: {
    inputs?: Record<string, unknown>;
    parts?: () => Answered;
    /** What the rows read a second time answer. */
    again?: () => Answered;
    as?: Principal;
    page?: Partial<PageAnswer>;
    rows?: unknown[][];
  } = {},
) {
  const asked: { as: Principal; input: QueryInput; requestId?: string }[] = [];
  let rows = 0;
  const metric = (name: string) => ({
    name,
    dataset: "shop",
    label: name,
    format: null,
    tags: [name === "net_sales" ? "rollup:sum" : "rollup:distinct"],
    values: { date: "orders.ordered_at" },
  });
  const dependencies = {
    ui: DEFAULT_UI,
    brand: DEFAULT_NUMBER_BRAND,
    now: () => new Date("2026-11-25T00:00:00Z"),
    queries: {
      weekStarts: "monday",
      queryDataset: (
        as: Principal,
        input: QueryInput,
        options?: { requestId?: string },
      ) => {
        asked.push({ as, input, ...options });
        const byPart = input.aql.includes(SUB);
        if (!byPart) rows += 1;
        const { records, ...rest } = byPart
          ? parts()
          : rows > 1
            ? again()
            : { records: first };
        const measures = ["net_sales", "customers"].filter((name) =>
          input.aql.includes(`${name}: `),
        );
        const keys = byPart ? 2 : 1;
        const fields = ["net_sales", "customers"];
        return Promise.resolve({
          result_id: byPart ? "parts" : "rows",
          request_id: "request",
          total_rows: records.length,
          next_cursor: null,
          columns: [],
          result: {
            fields: [
              "category",
              ...(byPart ? ["sub_category"] : []),
              ...measures,
            ],
            records: records.map((row) => [
              ...row.slice(0, keys),
              ...measures.map((name) => row[keys + fields.indexOf(name)]),
            ]),
          },
          has_more: false,
          timings: { steps: [], end_ms: 0 },
          sql_hash: "hash",
          link: null,
          warnings: [],
          ...rest,
        });
      },
      readQueryPage: () => Promise.reject(new Error("One page.")),
    },
    catalog: {
      getDataset: () =>
        Promise.resolve({
          name: "shop",
          label: "Shop",
          models: [],
          relationships: [],
          dimensions: [{ name: CATEGORY }, { name: SUB }],
          metrics: [],
        }),
      getMetric: (_as: Principal, { name }: { name: string }) =>
        Promise.resolve(metric(name.split(".").at(-1) ?? name)),
    },
    alerts: {},
    records: {},
  } as unknown as Parameters<typeof createPageMarkdown>[0];
  const answer = {
    days: { today: "2026-11-25", through: "2026-11-24" },
    path: "sales/overview",
    title: "Sales",
    family: null,
    subtitle: "Daily",
    kind: "dashboard",
    layout_definition: STANDARD_LAYOUT,
    filters: ["period", "compare"],
    exports: ["markdown"],
    csv: true,
    parameter: null,
    actions: [],
    record_types: [],
    filter_definitions: [
      { name: "period", kind: "period", default: "last_month" },
      { name: "compare", kind: "compare", default: "none" },
    ],
    sections: [{ blocks: [{ table: inputs }] }],
    ...page,
  } as unknown as PageAnswer;
  const text = await createPageMarkdown(dependencies)(
    as,
    answer,
    search,
    undefined,
    {
      requestId: "export-request",
      openRows: openRowsByTable(answer.sections, search),
    },
  );
  return { text, asked };
}
const OPEN = { "table.0.0.open": "Footwear" };
const partReads = (asked: { input: QueryInput }[]) =>
  asked.filter(({ input }) => input.aql.includes(SUB));

describe("the open rows of an export", () => {
  it("reads no part while every row is closed, and says how to open one", async () => {
    const { text, asked } = await read({});
    expect(partReads(asked)).toEqual([]);
    expect(text).toContain("| Footwear | 30 | 12 |");
    expect(text).not.toContain("Sneakers");
    expect(text).toContain(
      "Parts by `products.sub_category` are not shown. Open a row by its `products.category` with the filter `table.0.0.open`, or every row with `table.0.0.openall` as 1.",
    );
  });

  it("puts the parts under their row, says what they do not make up, and names the closed rows", async () => {
    const { text, asked } = await read(OPEN);
    expect(partReads(asked)).toHaveLength(1);
    const lines = text.split("\n").filter((line) => line.startsWith("| "));
    expect(lines).toEqual([
      "| Category | Sub category | net_sales | customers |",
      "| --- | --- | --- | --- |",
      "| Footwear |  | 30 | 12 |",
      "| Footwear | Boots | 18 | 9 |",
      "| Footwear | Sneakers | 10 | 6 |",
      "| Footwear | No value | 2 | 1 |",
      "| Bags |  | 8 | 5 |",
    ]);
    expect(text).toContain("are not shown for 1 of 2 rows.");
    expect(text).toContain(
      "> Footwear: Parts by `products.sub_category` overlap in customers",
    );
    expect(text).not.toContain("> Bags");
    expect(text).toContain(
      "CSV of every row's parts: /api/v1/query-results/parts.csv",
    );
  });

  it("reads the rows again before it says a difference, and says none after a publish", async () => {
    const every = { "table.0.0.openall": "1" };
    const { text, asked } = await read(every);
    expect(asked.filter(({ input }) => !input.aql.includes(SUB))).toHaveLength(
      2,
    );
    expect(text).toContain(
      "> Bags: Does not add up: the parts make 7 in net_sales, not 8.",
    );
    expect(text).not.toContain("are not shown");
    const moved = await read(every, {
      again: () => ({ records: [ROWS[0] ?? [], ["Bags", 7, 5]] }),
    });
    expect(moved.text).not.toContain("Does not add up");
    expect(moved.text).toContain("The data was published again");
  });

  it("says that an open row is not among the rows shown", async () => {
    const { text } = await read({ "table.0.0.open": ["Footwear", "Hats"] });
    expect(text).toContain("1 open row is not among the rows shown.");
  });

  it.each([
    ["a person", principal],
    [
      "the public demo",
      { ...principal, kind: "anonymous" as const, id: "anonymous" },
    ],
  ])("asks as %s, under the page's filters", async (_name, as) => {
    const { asked } = await read({ "table.0.0.openall": "1" }, { as });
    expect(partReads(asked)).toHaveLength(1);
    for (const query of asked) {
      expect(query.as).toBe(as);
      // The demo's queries carry the export's request, which its caps count by.
      if (as.kind === "anonymous")
        expect(query.requestId).toBe("export-request");
      // No key a caller sent is in a query: it only chooses what is drawn.
      expect(query.input.aql).not.toMatch(/Footwear|Bags/u);
      expect(query.input.input).toEqual(asked[0]?.input.input);
    }
  });

  it("shows a refusal in place of the parts, with no part, count or sum", async () => {
    const { text } = await read(OPEN, {
      parts: () => {
        throw new ServiceError(
          403,
          "masked_field_use",
          "products.sub_category is masked for you.",
        );
      },
    });
    expect(text).toContain(
      "> Parts by `products.sub_category` cannot be shown: products.sub_category is masked for you.",
    );
    expect(text).toContain("| Footwear | 30 | 12 |");
    expect(text).not.toMatch(/Sneakers|overlap|add up|parts\.csv/u);
  });

  it("places no part where the row's key is masked to a value rows share", async () => {
    const { text } = await read(OPEN, {
      parts: () => ({
        records: PARTS,
        masked_fields: [{ field: "category", tag: "private", mask: "last4" }],
      }),
    });
    expect(text).not.toMatch(/Sneakers|overlap|add up|parts\.csv/u);
    expect(text).toContain("| Footwear | 30 | 12 |");
  });

  it("keeps the parts under a hashed key, named by their hash", async () => {
    const { text } = await read(OPEN, {
      parts: () => ({
        records: [["Footwear", "9f86d081", 30, 12]],
        masked_fields: [
          { field: "sub_category", tag: "private", mask: "sha256" },
        ],
      }),
    });
    expect(text).toContain("| Footwear | 9f86d081 | 30 | 12 |");
  });

  it("shows no part of a read that was cut", async () => {
    const { text } = await read(OPEN, {
      parts: () => ({ records: PARTS, total_rows: 60_000 }),
    });
    expect(text).toContain(
      "> There are too many parts by `products.sub_category` to read at once.",
    );
    expect(text).not.toMatch(/Sneakers|overlap|add up|parts\.csv/u);
  });

  it.each([
    [{}, "in this period", "Narrow the period or a filter."],
    [{ period: false }, "across all dates", "Narrow a filter."],
  ])(
    "speaks of the dates the table covers with %j",
    async (own, when, narrow) => {
      const inputs = { ...table, ...own };
      const none = await read(OPEN, {
        inputs,
        rows: [["Footwear", null, null]],
        parts: () => ({ records: [] }),
      });
      expect(none.text).toContain(
        `No parts by \`products.sub_category\` ${when}.`,
      );
      const cut = await read(OPEN, {
        inputs,
        parts: () => ({ records: PARTS, total_rows: 60_000 }),
      });
      expect(cut.text).toContain(`to read at once. ${narrow}`);
      for (const { input } of [...none.asked, ...cut.asked])
        expect(JSON.stringify(input).includes("ordered_at")).toBe(
          when === "in this period",
        );
    },
  );

  it("tells the public demo only that the parts cannot be shown", async () => {
    const { text } = await read(OPEN, {
      as: { ...principal, kind: "anonymous" as const, id: "anonymous" },
      parts: () => {
        throw new ServiceError(
          403,
          "masked_field_use",
          "products.sub_category is masked by the tag private.",
        );
      },
    });
    expect(text).toContain(
      "> Parts by `products.sub_category` cannot be shown.\n",
    );
    expect(text).not.toMatch(/masked|private/u);
    expect(text).toContain("| Footwear | 30 | 12 |");
  });

  it("names a field that could not group the parts, but not to the public demo", async () => {
    const parts = () => ({
      records: [["Footwear", "Boots", 18, 9]],
      warnings: [
        {
          code: "breakdown_not_applied",
          metric: "net_sales",
          field: "products.sub_category",
        },
      ],
    });
    const own = await read(OPEN, { parts });
    expect(own.text).toContain("cannot group net_sales by");
    const { text } = await read(OPEN, {
      parts,
      as: { ...principal, kind: "anonymous" as const, id: "anonymous" },
    });
    expect(text).toContain(
      "> Parts by `products.sub_category` cannot be shown.\n",
    );
    expect(text).not.toContain("cannot group");
  });

  it.each([
    ["an outage", 503 as const, "unavailable" as const, principal],
    ["a rate limit", 429 as const, "rate_limited" as const, principal],
    [
      "an answer over its limit",
      400 as const,
      "answer_too_large" as const,
      principal,
    ],
    [
      "a cap of the public demo",
      400 as const,
      "demo_result_too_large" as const,
      { ...principal, kind: "anonymous" as const, id: "anonymous" },
    ],
  ])("ends the export on %s", async (_name, status, code, as) => {
    await expect(
      read(OPEN, {
        as,
        parts: () => {
          throw new ServiceError(status, code, "Try again.");
        },
      }),
    ).rejects.toMatchObject({ status, code });
  });

  it("reads no part for an open row the table does not show", async () => {
    const { text, asked } = await read({ "table.0.0.open": "Hats" });
    expect(partReads(asked)).toEqual([]);
    expect(text).toContain("1 open row is not among the rows shown.");
    expect(text).not.toContain("parts.csv");
  });

  it("shows the rows the screen shows, the largest first, where more are read than shown", async () => {
    const rows = Array.from({ length: 60 }, (_, index) => [
      `Row ${String(index)}`,
      index,
      1,
    ]);
    const { text, asked } = await read(
      { "table.0.0.open": "Row 59" },
      { rows, parts: () => ({ records: [["Row 59", "Part", 59, 1]] }) },
    );
    const lines = text.split("\n").filter((line) => line.startsWith("| Row"));
    expect(lines.slice(0, 3)).toEqual([
      "| Row 59 |  | 59 | 1 |",
      "| Row 59 | Part | 59 | 1 |",
      "| Row 58 |  | 58 | 1 |",
    ]);
    expect(partReads(asked)).toHaveLength(1);
    // With every row closed they are the same rows, and no query sorts by a
    // metric: a mask can allow a count and refuse a sort by it.
    const closed = await read({}, { rows });
    expect(
      closed.text.split("\n").filter((line) => line.startsWith("| Row"))[0],
    ).toBe("| Row 59 | 59 | 1 |");
    for (const { input } of [...asked, ...closed.asked])
      expect(input.aql).not.toContain("sorts");
    // A sort the page declares stays the warehouse's, over every row there is.
    const sorted = await read({}, { inputs: { ...table, sort: "customers" } });
    expect(sorted.asked[0]?.input.aql).toMatch(/sorts \{ \w+ desc \}/u);
  });

  it("shows the first 50 parts and says how many more there are", async () => {
    const { text } = await read(OPEN, {
      parts: () => ({
        records: Array.from({ length: 53 }, (_, index) => [
          "Footwear",
          `Part ${String(index)}`,
          index,
          1,
        ]),
      }),
    });
    expect(text.match(/^\| Footwear \| Part/gmu)).toHaveLength(50);
    expect(text).toMatch(/> Footwear: .*\b3\b/u);
  });

  it.each([
    ["a page without CSV", { page: { csv: false } }],
    ["a table without CSV", { inputs: { ...table, csv: false } }],
    [
      "the public demo",
      { as: { ...principal, kind: "anonymous" as const, id: "anonymous" } },
    ],
  ])("links no file of the parts on %s", async (_name, options) => {
    const { text } = await read(OPEN, options);
    expect(text).toContain("Sneakers");
    expect(text).not.toContain("query-results");
  });

  it("lets no value of the data write Markdown of its own", async () => {
    const name = "[x](https://evil.example)";
    const { text } = await read(
      { "table.0.0.open": name },
      {
        rows: [[name, 30, 12]],
        parts: () => ({
          records: [
            [name, "Boots", 20, 9],
            [name, name, 10, 6],
          ],
        }),
      },
    );
    const quoted = text.split("\n").filter((line) => line.startsWith("> "));
    expect(quoted.join("\n")).toContain("overlap in customers");
    expect(quoted.join("\n")).toContain("evil.example");
    expect(text).toContain("| \\[x\\](https://evil.example) |");
    expect(text).not.toContain(name);
  });

  it("writes the values it is filtered by as text", async () => {
    const value = "![x](//evil.example)\n\n# Heading";
    const inCurrency = (currency: string) =>
      read(
        { currency: value, country: [value] },
        {
          page: {
            filters: ["period", "compare", "currency", "country"],
            filter_definitions: [
              { name: "period", kind: "period", default: "last_month" },
              { name: "compare", kind: "compare", default: "none" },
              { name: "currency", kind: "currency", default: currency },
              { name: "country", kind: "dimension", dimension: CATEGORY },
            ],
          },
        },
      );
    // Only the page's own currency is written. A caller's other one is refused.
    await expect(inCurrency("EUR")).rejects.toMatchObject({
      code: "pages.filter_value_unknown",
      field: "filters.currency",
    });
    const { text } = await inCurrency(value);
    const written = "!\\[x\\](//evil.example) # Heading";
    expect(text).toContain(`Currency: ${written}.`);
    expect(text).toContain(`country: ${written}.`);
    expect(text).not.toContain("![x]");
  });

  it.each([
    ["# Heading", "> \\# Heading: "],
    ["- item", "> \\- item: "],
    ["1. item", "> 1\\. item: "],
    ["    code", "> code: "],
  ])("opens a quoted note with the row %s as text", async (name, opening) => {
    const { text } = await read(
      { "table.0.0.open": name },
      {
        rows: [[name, 30, 12]],
        parts: () => ({
          records: [
            [name, "Boots", 20, 9],
            [name, "Sandals", 10, 6],
          ],
        }),
      },
    );
    expect(text).toContain(opening);
  });
});
