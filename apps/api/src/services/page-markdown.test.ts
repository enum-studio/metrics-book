import { expect, it } from "vitest";
import { markdownTable, renderPageMarkdown } from "./page-markdown.js";

it("writes headings, every block answer and each metric definition once", () => {
  const markdown = renderPageMarkdown(
    { title: "Sales", subtitle: "Daily view" },
    "Period: November. Country: DK.",
    [
      {
        title: "Overview",
        blocks: [
          markdownTable(
            ["Metric", "Value", "Change"],
            [["Net sales", "123.45", "2%"]],
          ),
          markdownTable(["Period", "Net sales"], [["2026-11", "123.45"]]),
          "First 1 of 20 rows. CSV: /api/v1/query-results/result/csv",
          "There are 3 orders.",
          "- Sales alert: 123.45",
          "- Note: Call partner",
          "Written **prose**.",
          "Net sales means sales after returns.",
          "Custom block: partner_card. [Open page](</pages/sales>)",
        ],
      },
    ],
    new Map([
      [
        "sales.net_sales",
        { key: "NET_SALES", definition: "Sales after returns." },
      ],
    ]),
  );
  expect(markdown).toContain("# Sales\n\nDaily view");
  expect(markdown).toContain("## Overview");
  expect(markdown).toContain("| Net sales | 123.45 | 2% |");
  expect(markdown).toContain("Written **prose**.");
  expect(markdown).toContain(
    "## Metrics on this page\n\n- NET_SALES (`sales.net_sales`): Sales after returns.",
  );
  expect(markdown.match(/NET_SALES/g)).toHaveLength(1);
});

it("escapes table cells without changing decimal strings", () => {
  expect(markdownTable(["Name", "Amount"], [["A|B\nC", "123.4500"]])).toBe(
    "| Name | Amount |\n| --- | --- |\n| A\\|B C | 123.4500 |",
  );
});

import { ANONYMOUS_TABLE_ROWS } from "@metrics-book/charts/page-queries";
import { DEFAULT_UI } from "./ui.js";
import { createPageMarkdown } from "./page-markdown.js";
import { metricAnswer } from "./catalog-shapes.js";
import type { PageAnswer } from "./pages.js";
import type { CatalogBlock } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { QueryInput, QueryAnswer } from "./query.js";
import type { RecordAnswer } from "./records.js";
import type { MetricEdges } from "./catalog.js";

const principal: Principal = {
  id: "reader",
  client_id: "client",
  kind: "person",
  via: "mcp",
  roles: ["viewer"],
  attributes: {},
};
const ref = { dataset: "sales", metric: "net_sales" };
const stamp = { git_sha: "abc", synced_at: "2026-11-01T00:00:00Z" };
const detail = metricAnswer.parse({
  id: "metric:sales.net_sales",
  name: "net_sales",
  label: "Net sales",
  dataset: "sales",
  summary: "Sales.",
  definition: "Sales after returns.",
  when_to_use: "Read revenue.",
  formula: "Gross less returns",
  aql: null,
  format: "0.00",
  owner: null,
  tags: [],
  related_terms: [],
  reports: [],
  lineage_summary: { marts: [], root_columns: [], truncated: false },
  freshness: null,
  from_template: false,
  catalog: stamp,
  built_from: { anchors: [], truncated: false },
  used_by: { anchors: [], truncated: false },
  mentions: { anchors: [], truncated: false },
  mentioned_by: { anchors: [], truncated: false },
  values: {
    date: "orders.date",
    periods: ["30d"],
    period: "30d",
    compare: "none",
    grain: "month",
    breakdowns: {},
    breakdown: "none",
  },
  documentation: { "Why it matters": "Keep the business running." },
  where_it_sits: {
    parent: null,
    siblings: [],
    children: [
      { dataset: "sales", metric: "gross_sales", sign: 1 },
      { dataset: "sales", metric: "returns", sign: -1 },
    ],
  },
});
const page: PageAnswer = {
  path: "sales/overview",
  title: "Sales",
  family: null,
  subtitle: "Daily",
  kind: "dashboard",
  filters: ["period", "compare", "country"],
  exports: ["markdown"],
  csv: true,
  parameter: {
    name: "partner",
    dimension: "partners.partner_id",
    value: "P-1",
  },
  actions: [],
  record_types: [],
  filter_definitions: [
    { name: "period", kind: "period", default: "last_month" },
    { name: "compare", kind: "compare", default: "prior_period" },
    { name: "country", kind: "dimension", dimension: "partners.country" },
  ],
  sections: [{ title: "Details", blocks: [] }],
};
const visibleTerm = (metric: string, sign: 1 | -1 = 1) => ({
  visible: true as const,
  dataset: "sales",
  metric,
  label: metric.replaceAll("_", " "),
  date: "orders.date",
  sign,
});
/** net_sales = gross_sales - returns, = orders * order_value, and sessions influence it. */
function edgesOf(name: string): MetricEdges {
  const metric = name.split(".").at(-1) ?? name;
  return {
    dataset: "sales",
    metric,
    label: metric === "net_sales" ? "Net sales" : metric,
    date: "orders.date",
    edges:
      metric === "net_sales"
        ? [
            {
              operator: "sum",
              children: [
                visibleTerm("gross_sales"),
                visibleTerm("returns", -1),
                { visible: false },
              ],
            },
            {
              operator: "product",
              children: [visibleTerm("orders"), visibleTerm("order_value")],
            },
            {
              operator: "influences",
              children: [visibleTerm("sessions"), { visible: false }],
            },
          ]
        : metric === "kept_sales"
          ? [
              {
                operator: "sum",
                children: [
                  visibleTerm("returns", -1),
                  visibleTerm("gross_sales"),
                ],
              },
            ]
          : [],
  };
}
function reader(statementNames: string[] = ["Acme Ltd"]) {
  const reads: { principal: Principal; input: QueryInput }[] = [];
  const dependencies: Parameters<typeof createPageMarkdown>[0] = {
    ui: DEFAULT_UI,
    now: () => new Date("2026-11-25T00:00:00Z"),
    queries: {
      weekStarts: "monday",
      queryDataset: (as, input) => {
        reads.push({ principal: as, input });
        const dimensions = input.aql.includes("dimensions");
        const answer: QueryAnswer = {
          result_id: "result",
          request_id: "request",
          total_rows: 3,
          next_cursor: null,
          columns: [],
          result: {
            fields: dimensions ? ["period", "net_sales"] : ["value"],
            records: dimensions ? [["2026-10", "123.4500"]] : [["123.4500"]],
          },
          has_more: false,
          timings: { steps: [], end_ms: 0 },
          sql_hash: "hash",
          link: null,
          link_target: { kind: "dataset", key: { name: "sales" } },
          warnings: [],
        };
        if (input.aql.includes("scenario_by")) {
          answer.next_cursor = "page-2";
          answer.result = {
            fields: ["scenario_by", "value_0"],
            records: [
              ["2026-10-01", "100.0000"],
              ["2026-10-02", "50.0000"],
            ],
          };
        }
        if (input.aql.includes("entity_name")) {
          answer.total_rows = statementNames.length;
          answer.result = {
            fields: ["entity_name"],
            records: statementNames.map((name) => [name]),
          };
        }
        return Promise.resolve(answer);
      },
      readQueryPage: (as, id, input) => {
        reads.push({
          principal: as,
          input: { dataset: id, aql: `page ${String(input.cursor)}` },
        });
        return Promise.resolve({
          result_id: id,
          total_rows: 3,
          next_cursor: null,
          columns: [],
          result: {
            fields: ["scenario_by", "value_0"],
            records: [["2026-10-03", null]],
          },
        });
      },
    },
    catalog: {
      getDataset: () =>
        Promise.resolve({
          id: "dataset:sales",
          name: "sales",
          label: "Sales",
          description: null,
          tags: [],
          labels: [],
          models: [],
          relationships: [],
          dimensions: [
            {
              id: "dimension:orders.date",
              name: "orders.date",
              kind: "dimension",
              summary: "",
              aliases: [],
              from_template: false,
            },
          ],
          metrics: [],
          marts: [],
          truncated: false,
          from_template: false,
          catalog: stamp,
        }),
      getMetric: (_as, { name }) =>
        Promise.resolve({ ...detail, name: name.split(".").at(-1) ?? name }),
      metricEdges: (_as, { name }) => Promise.resolve(edgesOf(name)),
      catalogTree: () =>
        Promise.resolve({
          bridge: null,
          domains: [
            {
              name: "sales",
              metrics: [
                {
                  name: "net_sales",
                  dataset: "sales",
                  label: "Net sales",
                  tier: "north_star",
                  summary: "Sales after returns.",
                },
              ],
            },
          ],
          datasets: [],
          terms: [],
          truncated: false,
          catalog: stamp,
        }),
      getTerm: () =>
        Promise.resolve({
          id: "term:cohort",
          name: "cohort",
          kind: "term",
          label: "Cohort",
          summary: "A group.",
          definition: "A group starting together.",
          aliases: [],
          labels: [],
          related_metrics: [],
          from_template: false,
          catalog: stamp,
        }),
    },
    alerts: {
      evaluate: () =>
        Promise.resolve([
          {
            rule: "sales_down",
            when: { below: 200 },
            format: "0.00",
            severity: "warning",
            metric: ref,
            period: { start: "2026-10-01", end: "2026-11-01" },
            groups: [
              {
                by: {},
                value: "123.4500",
                compared: null,
                change: null,
                triggered: true,
              },
            ],
          },
        ]),
    },
    records: {
      listByKeys: () =>
        Promise.resolve({
          records: [
            {
              id: "note",
              key: "P-1",
              fields: { text: "Call partner" },
              author: "reader",
              version: 1,
              hidden: false,
              metric: null,
              from: null,
              to: null,
              attach_grain: null,
              narrow: {},
              created_at: "2026-11-01",
              updated_at: "2026-11-02",
            },
          ],
        }),
    },
  };
  return { reads, markdown: createPageMarkdown(dependencies), dependencies };
}

it.each([
  [
    DEFAULT_UI,
    "Custom block: partner_card. [Open page](</pages/sales/overview>)",
  ],
  [
    {
      ...DEFAULT_UI,
      sections: { off: ["pages" as const] },
      links: { page: "https://app.example.com/p/{path}" },
    },
    "Custom block: partner_card. [Open page](<https://app.example.com/p/sales/overview>)",
  ],
  [
    { ...DEFAULT_UI, sections: { off: ["pages" as const] } },
    "Custom block: partner_card.",
  ],
])(
  "links a custom block to the page the project serves (%#)",
  async (ui, expected) => {
    const { dependencies } = reader();
    const text = await createPageMarkdown({ ...dependencies, ui })(
      principal,
      { ...page, sections: [{ blocks: [{ partner_card: {} }] }] },
      { country: ["DK"] },
    );
    expect(text).toContain(expected);
    if (expected.endsWith("partner_card."))
      expect(text).not.toContain("Open page");
  },
);

it("writes the page link as an angle-bracket destination a ) cannot close", async () => {
  const { dependencies } = reader();
  const text = await createPageMarkdown({ ...dependencies, ui: DEFAULT_UI })(
    principal,
    {
      ...page,
      path: "sales/a)[Reset](https://evil.example",
      sections: [{ blocks: [{ partner_card: {} }] }],
    },
    { country: ["DK"] },
  );
  expect(text).toContain(
    "[Open page](</pages/sales/a)%5BReset%5D(https%3A//evil.example>)",
  );
});

it.each([
  ["kpi_tiles", { metrics: [ref] }, "| net_sales | 123.4500 | 0% |"],
  ["trend", { metrics: [ref], grain: "month" }, "| 2026-10 | 123.4500 |"],
  [
    "table",
    { rows: "orders.date", columns: [ref] },
    "First 1 of 3 rows. CSV: /api/v1/query-results/result.csv",
  ],
  ["notice", { metric: ref, text: "Sales: {value}." }, "Sales: 123.4500."],
  ["alerts", { rules: ["sales_down"] }, "- sales_down: 123.4500"],
  ["records", { type: "partner_note" }, "text: Call partner"],
  ["prose", { text: "As **written**." }, "As **written**."],
  ["metric_card", { metric: ref }, "Keep the business running."],
  ["equation", { metric: ref }, "gross_sales - returns = net_sales"],
  ["equation", { metric: ref }, "| returns | 123.4500 | 0.0% |"],
  [
    "bridge",
    { metric: ref },
    "- Not visible to you\n- (=) Net sales: 123.4500",
  ],
  ["drivers", { metric: ref }, "Net sales is flat."],
  ["areas", {}, "Net sales"],
  ["metrics", { area: "sales" }, "Sales after returns."],
  ["metric_list", {}, "Net sales"],
  ["naming", {}, "Kind, subject, qualifier, VAT basis, currency"],
  ["glossary", {}, "Glossary"],
  ["partner_card", {}, "Custom block: partner_card."],
] satisfies [
  string,
  PageAnswer["sections"][number]["blocks"][number][string],
  string,
][])("renders %s from a fixed answer", async (kind, inputs, expected) => {
  const { markdown, reads } = reader();
  const text = await markdown(
    principal,
    { ...page, sections: [{ blocks: [{ [kind]: inputs }] }] },
    { country: ["DK"] },
  );
  expect(text).toContain(expected);
  expect(text).toContain("2026-10-01 to 2026-10-31");
  if (
    ["kpi_tiles", "trend", "table", "notice", "equation", "bridge"].includes(
      kind,
    )
  )
    expect(reads.length).toBeGreaterThan(0);
  for (const read of reads) {
    expect(read.principal).toBe(principal);
    expect(read.input.input?.filters).toEqual([
      { field: "partners.country", operator: "is", values: ["DK"] },
      { field: "partners.partner_id", operator: "is", values: ["P-1"] },
    ]);
  }
});

it("lists a repeated metric only once across blocks", async () => {
  const { markdown } = reader();
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [
          { kpi_tiles: { metrics: [ref, ref] } },
          { metric_card: { metric: ref } },
        ],
      },
    ],
  });
  expect(text.match(/- net_sales \(`/g)).toHaveLength(1);
  expect(text.match(/## Metrics on this page/g)).toHaveLength(1);
});

it("does not read or describe blocks that omit Markdown", async () => {
  const { markdown, reads } = reader();
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [
          { kpi_tiles: { metrics: [ref], exports: ["pdf"] } },
          { prose: { text: "Hidden prose", exports: [] } },
          { prose: { text: "Shown prose", exports: ["markdown"] } },
        ],
      },
    ],
  });
  expect(reads).toEqual([]);
  expect(text).not.toContain("net_sales");
  expect(text).not.toContain("Hidden prose");
  expect(text).toContain("Shown prose");
});

it("writes a statement's declared entity label and resolved period under the caller's scope", async () => {
  const { markdown, reads } = reader();
  const output = await markdown(
    principal,
    {
      ...page,
      sections: [
        {
          blocks: [{ statement: { label: "partners.name", dataset: "sales" } }],
        },
      ],
    },
    { country: ["DK"] },
    "stable-key",
  );
  expect(output).toContain("### Acme Ltd\n\nPeriod: 2026-10-01 to 2026-10-31.");
  expect(reads).toHaveLength(1);
  expect(reads[0]).toMatchObject({
    principal,
    input: {
      dataset: "sales",
      aql: "explore { dimensions { entity_name: partners.name } }",
      limit: 2,
      input: {
        filters: [
          { field: "partners.country", operator: "is", values: ["DK"] },
          {
            field: "partners.partner_id",
            operator: "is",
            values: ["stable-key"],
          },
        ],
      },
    },
  });
});

it("refuses ambiguous statement labels instead of choosing another entity's name", async () => {
  const { markdown } = reader(["First", "Second"]);
  await expect(
    markdown(principal, {
      ...page,
      sections: [
        {
          blocks: [{ statement: { label: "partners.name", dataset: "sales" } }],
        },
      ],
    }),
  ).rejects.toMatchObject({ status: 400 });
});

it("exports each trend metric through its own dataset and date, including comparison", async () => {
  const { markdown, reads, dependencies } = reader();
  dependencies.catalog.getMetric = (_as, { name }) => {
    const dataset = name.split(".")[0] ?? "";
    return Promise.resolve({
      ...detail,
      dataset,
      name: dataset === "sales" ? "net_sales" : "visits",
      values: {
        ...detail.values,
        date: dataset === "sales" ? "orders.date" : "sessions.date",
        periods: [],
        period: "month_to_date",
        compare: "none",
        grain: "day",
        breakdown: "none",
        breakdowns: {},
        matures_after_days: 0,
      },
    });
  };
  const text = await markdown(
    principal,
    {
      ...page,
      sections: [
        {
          blocks: [
            {
              trend: {
                metrics: [ref, { dataset: "site", metric: "visits" }],
                grain: "week",
              },
            },
          ],
        },
      ],
    },
    { country: ["DK"] },
  );
  expect(reads.map((read) => read.input.dataset)).toEqual([
    "sales",
    "sales",
    "site",
    "site",
  ]);
  for (const { principal: caller, input } of reads) {
    expect(caller).toBe(principal);
    expect(input.aql).toContain(
      input.dataset === "sales"
        ? "orders.date | week()"
        : "sessions.date | week()",
    );
    expect(input.aql).toContain(
      input.dataset === "sales"
        ? "measures { net_sales }"
        : "measures { visits }",
    );
    expect(input.input?.filters).toEqual([
      { field: "partners.country", operator: "is", values: ["DK"] },
      { field: "partners.partner_id", operator: "is", values: ["P-1"] },
    ]);
  }
  expect(reads[0]?.input.aql).toContain("@2026-10-01");
  expect(reads[1]?.input.aql).toContain("@2026-09-01");
  expect(text).toContain("### sales.net_sales (Current)");
  expect(text).toContain("### site.visits (Previous period)");
});

it("exports a windowed month trend over its window against last year, as the page read plans it", async () => {
  const { markdown, reads } = reader();
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [{ trend: { metrics: [ref], grain: "month", window: 13 } }],
      },
    ],
  });
  expect(reads).toHaveLength(2);
  expect(reads[0]?.input.aql).toContain(
    "orders.date >= @2025-10-01, orders.date <= @2026-10-31",
  );
  expect(reads[1]?.input.aql).toContain(
    "orders.date >= @2024-10-01, orders.date <= @2025-10-31",
  );
  expect(text).toContain("### sales.net_sales (Last year)");
});

function recordTableReader() {
  const result = reader();
  const { dependencies } = result;
  const dataset = dependencies.catalog.getDataset;
  dependencies.catalog.getDataset = async (...args) => ({
    ...(await dataset(...args)),
    models: [
      {
        id: "model:partners",
        name: "partners",
        label: "Partners",
        kind: "model",
        summary: "Partners",
        aliases: [],
        from_template: false,
        fields: [
          {
            name: "name",
            type: "text",
            label: "Name",
            hidden: false,
            primary_key: false,
          },
          {
            name: "id",
            type: "text",
            label: "ID",
            hidden: false,
            primary_key: true,
          },
        ],
      },
    ],
  });
  const query = dependencies.queries.queryDataset;
  dependencies.queries.queryDataset = async (...args) => ({
    ...(await query(...args)),
    total_rows: 200,
    result: {
      fields: ["column_0", "column_2", "record_key"],
      records: [
        ["Same name", "123.4500", "stable-1"],
        ["Same name", "9.0100", "stable-2"],
      ],
    },
  });
  const readRecords = dependencies.records.listByKeys;
  const recordReads: {
    principal: Principal;
    type: string;
    keys: readonly string[];
  }[] = [];
  dependencies.records.listByKeys = async (
    caller,
    type,
    keys,
  ): Promise<{ records: RecordAnswer[] }> => {
    recordReads.push({ principal: caller, type, keys });
    const original = (await readRecords(caller, type, keys)).records[0];
    if (!original) throw new Error("Missing seeded record");
    return {
      records: [
        {
          ...original,
          key: "stable-1",
          fields: { text: "Older note" },
          updated_at: "2026-11-01",
        },
        {
          ...original,
          key: "stable-1",
          fields: { text: "Newest | note", done: false },
          updated_at: "2026-11-02",
        },
      ],
    };
  };
  const table: PageAnswer = {
    ...page,
    record_types: [
      {
        name: "partner_note",
        entity: "partners.name",
        key: "partners.id",
        fields: [],
      },
    ],
    sections: [
      {
        blocks: [
          {
            table: {
              rows: "partners.name",
              dataset: "sales",
              page_size: 20,
              columns: [
                { record: "partner_note", show: "latest" },
                ref,
                { record: "partner_note", show: "count" },
              ],
            },
          },
        ],
      },
    ],
  };
  return { ...result, recordReads, table };
}

it("joins latest and count record columns by stable keys in declared column order", async () => {
  const { markdown, reads, recordReads, table } = recordTableReader();
  const text = await markdown(principal, table);
  expect(reads).toHaveLength(1);
  expect(reads[0]?.input).toMatchObject({
    dataset: "sales",
    page_size: 20,
    limit: 50000,
  });
  expect(reads[0]?.input.aql).toContain("record_key: partners.id");
  expect(recordReads).toEqual([
    { principal, type: "partner_note", keys: ["stable-1", "stable-2"] },
  ]);
  expect(text).toContain(
    "| partners.name | record:partner_note | net_sales | record:partner_note_count |",
  );
  expect(text).toContain(
    "| Same name | Newest \\| note · false | 123.4500 | 2 |",
  );
  expect(text).toContain("| Same name |  | 9.0100 | 0 |");
  expect(text).not.toContain("Older note");
  expect(text).not.toContain("stable-1");
  expect(text).toContain(
    "First 2 of 200 rows. CSV: /api/v1/query-results/result.csv",
  );
});

it("keeps public table data and omits private record and alert readers", async () => {
  const { markdown, dependencies, reads, recordReads, table } =
    recordTableReader();
  dependencies.alerts.evaluate = () =>
    Promise.reject(new Error("Private alert read"));
  const text = await markdown(
    { ...principal, kind: "anonymous", id: "anonymous" },
    {
      ...table,
      sections: [
        ...table.sections,
        {
          blocks: [
            { alerts: { rules: ["sales_down"] } },
            { records: { type: "partner_note" } },
          ],
        },
      ],
    },
  );
  expect(reads).toHaveLength(1);
  expect(reads[0]?.input.aql).not.toContain("record_key");
  expect(recordReads).toEqual([]);
  expect(text).toContain("| Same name |");
  expect(text).not.toMatch(/partner_note|sales_down|CSV:|Newest/);
});

it("bounds combined public Markdown before sending a partial document", async () => {
  const { markdown } = reader();
  const prose = { text: "a".repeat(600_000) };
  await expect(
    markdown(
      { ...principal, kind: "anonymous", id: "anonymous" },
      { ...page, sections: [{ blocks: [{ prose }, { prose }] }] },
    ),
  ).rejects.toMatchObject({
    code: "demo_result_too_large",
    field: "answer_bytes",
  });
});

it("does not leak table contents or definitions when its record read is refused", async () => {
  const { markdown, dependencies, table } = recordTableReader();
  dependencies.records.listByKeys = () =>
    Promise.reject(Object.assign(new Error("Not found"), { status: 404 }));
  const text = await markdown(principal, table);
  expect(text).not.toContain("Same name");
  expect(text).not.toContain("net_sales");
  expect(text).not.toContain("CSV:");
});

it("limits an areas block's metrics and definitions to its declared areas", async () => {
  const { markdown, dependencies } = reader();
  const tree = dependencies.catalog.catalogTree;
  dependencies.catalog.catalogTree = async (...args) => {
    const original = await tree(...args);
    return {
      ...original,
      domains: [
        ...original.domains,
        {
          name: "site.traffic",
          metrics: [
            {
              name: "visits",
              dataset: "site",
              label: "Visits",
              tier: "north_star",
              summary: "Site visits",
            },
          ],
        },
      ],
    };
  };
  const text = await markdown(principal, {
    ...page,
    areas: [
      { name: "sales", label: "Sales", question: "Revenue?" },
      { name: "site", label: "Site", question: "Visitors?" },
    ],
    sections: [{ blocks: [{ areas: { areas: ["sales"] } }] }],
  });
  expect(text).toContain("Revenue?");
  expect(text).toContain("Net sales");
  expect(text).not.toContain("Visitors?");
  expect(text).not.toContain("visits");
});

it("uses the shared automatic trend grain and honors comparison off", async () => {
  const { markdown, reads } = reader();
  await markdown(
    principal,
    {
      ...page,
      sections: [{ blocks: [{ trend: { metrics: [ref], compare: false } }] }],
    },
    { period: "last_year" },
  );
  expect(reads).toHaveLength(1);
  expect(reads[0]?.input.aql).toContain("orders.date | week()");
});

it("draws a bridge as a signed list with shares", async () => {
  const { markdown, reads } = reader();
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [
          { bridge: { metric: { dataset: "sales", metric: "kept_sales" } } },
        ],
      },
    ],
  });
  // The first positive term opens; the negative first term is a step.
  expect(text).toContain(
    [
      "- gross sales: 123.4500 (100.0%)",
      "- (-) returns: 123.4500 (100.0%)",
      "- (=) kept_sales: 123.4500 (100.0%)",
    ].join("\n"),
  );
  // Three visible lines, each read for the period and its comparison.
  expect(reads).toHaveLength(6);
  expect(text).toContain("(`sales.returns`)");
});

it("draws a sum with a hidden term as its own line and one hidden line", async () => {
  const { markdown, reads } = reader();
  const text = await markdown(principal, {
    ...page,
    sections: [{ blocks: [{ bridge: { metric: ref } }] }],
  });
  expect(text).toContain("- Not visible to you\n- (=) Net sales: 123.4500\n");
  expect(text).not.toMatch(/gross|\(-\)|sales\.returns/u);
  expect(reads).toHaveLength(2);
});

it("reads a guide's last 90 days against the same days a year before", async () => {
  const { markdown, reads } = reader();
  const text = await markdown(principal, {
    ...page,
    kind: "guide",
    sections: [{ blocks: [{ kpi_tiles: { metrics: [ref] } }] }],
  });
  expect(text).toContain(
    "Period: 2026-08-28 to 2026-11-25. Compare: prior year.",
  );
  expect(reads.map((read) => read.input.aql)).toEqual([
    expect.stringContaining("@2026-08-28, orders.date <= @2026-11-25"),
    expect.stringContaining("@2025-08-28, orders.date <= @2025-11-25"),
  ]);
});

it("writes the drivers sentence and what moves the metric, without hidden terms", async () => {
  const { markdown } = reader();
  const text = await markdown(principal, {
    ...page,
    sections: [{ blocks: [{ drivers: { metric: ref } }] }],
  });
  expect(text).toContain(
    "Net sales is flat. A higher orders explains 0.0 points and a higher order value 0.0.",
  );
  expect(text).toContain(
    "### What moves it\n- sessions. Now 123.4500, change 0.0%.\n- Not visible to you",
  );
});

it("writes the book's start guide, then its areas, then the other guides", async () => {
  const { renderBookMarkdown } = await import("./page-markdown.js");
  const text = renderBookMarkdown({
    guides: [
      {
        path: "guides/start",
        title: "How the shop makes money",
        subtitle: "The one sum.",
        reading_minutes: 7.6,
        headline: {
          dataset: "sales",
          metric: "net_sales",
          label: "Net sales",
          value: null,
          comparison: null,
          change: null,
          format: null,
          direction: null,
        },
      },
      {
        path: "guides/names",
        title: "Reading a metric name",
        subtitle: "Five rules.",
        reading_minutes: null,
        headline: null,
      },
    ],
    areas: [
      {
        name: "sales",
        label: "Sales",
        line: "What customers pay.",
        question: "Are we selling more?",
        order: 1,
        headline: [
          {
            dataset: "sales",
            metric: "net_sales",
            label: "Net sales",
            value: null,
            comparison: null,
            change: null,
            format: null,
            direction: null,
          },
        ],
        metric_count: 12,
        reading_minutes: 2,
      },
    ],
    team: null,
  });
  const start = text.indexOf("## Start guide");
  const areas = text.indexOf("## Areas");
  const others = text.indexOf("## Other guides");
  expect(start).toBeGreaterThan(0);
  expect(areas).toBeGreaterThan(start);
  expect(others).toBeGreaterThan(areas);
  expect(text).toContain('Read it with get_page("guides/start"), 8 min.');
  expect(text).toContain('Read it with get_page("book/areas/sales"), 2 min.');
  expect(text).toContain("Headline: Net sales (`sales.net_sales`).");
  expect(text).toContain(
    '- Reading a metric name: Five rules. Read it with get_page("guides/names").',
  );
});

it("writes an area page with its question, its sum and its metrics by tier", async () => {
  const { renderAreaMarkdown } = await import("./page-markdown.js");
  const text = renderAreaMarkdown({
    name: "sales",
    label: "Sales",
    line: "What customers pay.",
    question: "Are we selling more?",
    order: 1,
    headline: [
      {
        dataset: "sales",
        metric: "net_sales",
        label: "Net sales",
        value: null,
        comparison: null,
        change: null,
        format: null,
        direction: null,
      },
    ],
    metric_count: 3,
    reading_minutes: 2,
    owner: "commercial",
    plan_metrics: [],
    sum: {
      metric: {
        dataset: "sales",
        metric: "net_sales",
        label: "Net sales",
        value: null,
        comparison: null,
        change: null,
        format: null,
        direction: null,
      },
      terms: [
        { visible: true, label: "Gross sales", sign: 1 },
        { visible: true, label: "Refunds", sign: -1 },
      ],
    },
    tiers: [
      {
        tier: "north_star",
        heading: "What it aims at",
        metrics: [
          {
            dataset: "sales",
            metric: "net_sales",
            label: "Net sales",
            summary: "Sales after refunds.",
            importance: "critical",
            value: null,
            comparison: null,
            change: null,
            format: null,
            direction: null,
          },
        ],
      },
      {
        tier: "guardrail",
        heading: "What must not break",
        metrics: [
          {
            dataset: "sales",
            metric: "refund_rate",
            label: "Refund rate",
            summary: "Refunds over sales.",
            importance: "high",
            value: null,
            comparison: null,
            change: null,
            format: null,
            direction: null,
          },
        ],
      },
    ],
  });
  expect(text).toContain("Question: Are we selling more?");
  expect(text).toContain("Steered by: commercial.");
  expect(text).toContain(
    "## Where it sits\n\nGross sales - Refunds = Net sales",
  );
  expect(text).toContain(
    "## What it aims at\n\n- Net sales (`sales.net_sales`, critical): Sales after refunds.",
  );
  expect(text.indexOf("What it aims at")).toBeLessThan(
    text.indexOf("What must not break"),
  );
});

const series = {
  by: "orders.date",
  dataset: "sales",
  metrics: [{ metric: "net_sales", dataset: "sales" }],
};
const scenario: CatalogBlock[string] = {
  series,
  inputs: [
    { name: "share", label: "Share", format: "0%", default: 0.5 },
    {
      name: "price",
      label: "Price",
      default: { metric: { metric: "net_sales", dataset: "sales" } },
    },
  ],
  scenarios: [
    { name: "low", label: "Low", inputs: { share: 0.25 } },
    { name: "base", label: "Base", inputs: {} },
  ],
  rows: { kept: "net_sales * share" },
  outputs: [
    {
      name: "total",
      label: "Kept sales",
      format: "currency",
      formula: "sum(kept)",
    },
    { name: "twice", label: "Twice price", formula: "price * 2" },
    { name: "seventh", label: "A seventh", formula: "price / 7" },
    { name: "none", label: "Nothing", formula: "total / 0" },
  ],
};

it("writes a scenario's inputs, formulas and each output worked out at the defaults", async () => {
  const { markdown, reads } = reader();
  const output = await markdown(principal, {
    ...page,
    sections: [{ blocks: [{ scenario }] }],
  });
  expect(output).toContain(
    "Modelled: a what-if worked out from orders.date and net_sales, not a governed number.",
  );
  expect(output).toContain("| Share (`share`) | 25% | 50% |");
  expect(output).toContain("| Price (`price`) | 123.45 | 123.45 |");
  expect(output).toContain("- `kept = net_sales * share`");
  expect(output).toContain("| Kept sales | `sum(kept)` | €37.50 | €75.00 |");
  expect(output).toContain("| Twice price | `price * 2` | 246.9 | 246.9 |");
  // Each value in its declared format, never a raw double.
  expect(output).toContain("| A seventh | `price / 7` | 17.64 | 17.64 |");
  expect(output).not.toContain("17.6357");
  expect(output).toContain("| Nothing | `total / 0` | No value | No value |");
  expect(output).toContain("Worked out over 3 rows.");
  expect(reads.map((read) => read.input.aql)).toContain("page page-2");
  expect(
    reads.find((read) => read.input.aql.includes("scenario_by")),
  ).toMatchObject({
    principal,
    input: {
      dataset: "sales",
      aql: "explore { dimensions { scenario_by: orders.date } measures { value_0: net_sales } filters { orders.date >= @2026-10-01, orders.date <= @2026-10-31 } sorts { scenario_by asc } }",
      limit: 5001,
      page_size: 1000,
    },
  });
});

it("says how many rows a scenario's range holds when they pass its cap", async () => {
  const { markdown, reads } = reader();
  const output = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [
          {
            scenario: {
              ...scenario,
              series: { ...series, max_rows: 2 },
            },
          },
        ],
      },
    ],
  });
  expect(output).toContain(
    "The page range holds more than 2 rows by orders.date, the most this block works out: a shorter range or a coarser by fits.",
  );
  expect(output).not.toContain("Kept sales");
  expect(reads.map((read) => read.input.aql)).not.toContain("page page-2");
});

it("caps an anonymous reader's scenario series at a table's anonymous rows", async () => {
  const { markdown, reads } = reader();
  const output = await markdown(
    { ...principal, kind: "anonymous", id: "anonymous" },
    {
      ...page,
      sections: [
        {
          blocks: [
            {
              scenario: {
                ...scenario,
                series: { ...series, max_rows: 20_000 },
              },
            },
          ],
        },
      ],
    },
  );
  expect(
    reads.find((read) => read.input.aql.includes("scenario_by"))?.input.limit,
  ).toBe(ANONYMOUS_TABLE_ROWS + 1);
  expect(output).toContain("Worked out over 3 rows.");
});

it("gives a scenario that may take more steps than it allows its own refusal line, before any query, and writes the rest", async () => {
  const { markdown, reads } = reader();
  const output = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [
          { prose: { text: "Shown prose" } },
          {
            scenario: {
              ...scenario,
              series: { ...series, max_rows: 20_000 },
              max_steps: 1_000,
            },
          },
          { prose: { text: "Prose after it" } },
        ],
      },
    ],
  });
  expect(output).toContain("Not worked out: max_steps:");
  expect(output).toContain("series.max_rows to 125");
  expect(output).toContain("Shown prose");
  expect(output).toContain("Prose after it");
  expect(output).not.toContain("Modelled:");
  expect(reads.some((read) => read.input.aql.includes("scenario_by"))).toBe(
    false,
  );
});

it("refuses the scenario blocks past the page's step ceiling and writes the ones before it", async () => {
  const { markdown } = reader();
  // Each block may take 5,000 rows x 2 scenarios x 4 steps a row: 40,000.
  const blocks = [0, 1, 2].map(() => ({ scenario }));
  const within = await markdown(principal, {
    ...page,
    max_scenario_steps: 120_000,
    sections: [{ blocks }],
  });
  expect(within.match(/Modelled:/g)).toHaveLength(3);
  const output = await markdown(principal, {
    ...page,
    max_scenario_steps: 80_000,
    sections: [{ blocks }],
  });
  expect(output.match(/Modelled:/g)).toHaveLength(2);
  expect(output).toContain("Not worked out: max_scenario_steps:");
  expect(output).toContain("120,000 formula steps together");
  expect(output).toContain("Set max_scenario_steps to 120,000 on the page.");
});
