import { describe, expect, it } from "vitest";
import { withTrendGrains } from "@metrics-book/charts/page-filters";
import { mapQuery } from "@metrics-book/charts/page-queries";
import { filteredMetrics } from "./filtered-metrics.js";
import {
  changeText,
  markdownTable,
  renderPageMarkdown,
} from "./page-markdown.js";

it("ends a table cell at a bare carriage return, so a label cannot start a heading", () => {
  const table = markdownTable(
    ["Name"],
    [["Retail\r### Injected"], ["A\r\nB"], ["C\n\rD"]],
  );
  expect(table).toBe(
    "| Name |\n| --- |\n| Retail ### Injected |\n| A B |\n| C D |",
  );
  expect(table).not.toMatch(/[\r\n]### /u);
});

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

it.each([
  ["a link", "[x](https://evil.example)", "\\[x\\](https://evil.example)"],
  ["an image", "![x](//evil.example)", "!\\[x\\](//evil.example)"],
  ["HTML", "<img src=x>", "\\<img src=x\\>"],
  ["an entity", "&lt;b&gt; &#42;", "\\&lt;b\\&gt; \\&#42;"],
  ["bold and struck text", "**a** ~~b~~", "\\*\\*a\\*\\* \\~\\~b\\~\\~"],
  ["underscores around a word", "_a_ __b__", "\\_a\\_ \\_\\_b\\_\\_"],
  ["code", "`a`", "\\`a\\`"],
  ["a backslash before a pipe", "a\\|b", "a\\\\\\|b"],
  ["a column name", "net_sales_dkk", "net_sales_dkk"],
  ["an ampersand", "R&D; Food & drink", "R\\&D; Food & drink"],
  ["a negative number", "-12.50", "-12.50"],
  ["a closing number sign", "Acme ##", "Acme \\##"],
  ["a number sign alone", "#", "\\#"],
  ["a number sign in a name", "C#", "C#"],
])("writes %s of the data as text in a cell", (_name, value, written) => {
  expect(markdownTable(["Name"], [[value]])).toBe(
    `| Name |\n| --- |\n| ${written} |`,
  );
});

it.each([
  ["paid_search", "`paid_search`"],
  ["", "an empty value"],
  ["a|b\\c", "`a|b\\c`"],
  ["` [x](//evil.example) `", "`` ` [x](//evil.example) ` ``"],
])(
  "writes the stored value %s in a code span it cannot close",
  (value, span) => {
    const text = renderPageMarkdown(
      { title: "Sales", subtitle: "Daily view" },
      "",
      [],
      new Map(),
      new Map([["orders.channel", new Map([[value, "Shown"]])]]),
    );
    expect(text).toContain(`- \`orders.channel\`: Shown is ${span}\n`);
  },
);

it("escapes table cells without changing decimal strings", () => {
  expect(markdownTable(["Name", "Amount"], [["A|B\nC", "123.4500"]])).toBe(
    "| Name | Amount |\n| --- | --- |\n| A\\|B C | 123.4500 |",
  );
});

import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { DEFAULT_UI } from "./ui.js";
import { createPageMarkdown } from "./page-markdown.js";
import { metricAnswer } from "./catalog-shapes.js";
import type { PageAnswer } from "./pages.js";
import type { Principal } from "../access/principal.js";
import type { QueryInput, QueryAnswer } from "./query.js";
import { MeasuresApart } from "./apart-answer.js";
import type { RecordAnswer } from "./records.js";
import type { MetricEdges } from "./catalog.js";
import type { PageRead, PageReadOptions } from "./page-read.js";
import type { AlertService } from "./alerts.js";
import type { PageAsk } from "./page-plan.js";
import { notFound, ServiceError } from "./service-error.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";

type AlertAnswer = Awaited<ReturnType<AlertService["evaluate"]>>[number];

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
  question: "How much did we sell?",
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
  documentation: { Decision: "Keep the business running." },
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
  // A day whose numbers are all in; a running one has tests of its own.
  days: { today: "2026-11-25", through: "2026-11-25" },
  path: "sales/overview",
  title: "Sales",
  family: null,
  subtitle: "Daily",
  kind: "dashboard",
  layout_definition: STANDARD_LAYOUT,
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
    brand: DEFAULT_NUMBER_BRAND,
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
        if (input.aql.includes("entity_name")) {
          answer.total_rows = statementNames.length;
          answer.result = {
            fields: ["entity_name"],
            records: statementNames.map((name) => [name]),
          };
        }
        return Promise.resolve(answer);
      },
      readQueryPage: () => Promise.reject(new Error("Not one page.")),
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
              author_name: null,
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
  if (["records", "prose", "naming", "glossary"].includes(kind)) {
    expect(text).not.toMatch(/Period:|Compare:|2026-10-01 to 2026-10-31/u);
    expect(text).toContain("country: DK. partner: P-1.");
  } else {
    expect(text).toContain("Period: 2026-10-01 to 2026-10-31.");
  }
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

it.each([
  ["a table with its CSV link", { rows: "orders.date", columns: [ref] }, true],
  [
    "a table without one",
    { rows: "orders.date", columns: [ref], csv: false },
    false,
  ],
])(
  "stores only the answer whose CSV link it prints: %s",
  async (_, inputs, linked) => {
    const { markdown, dependencies } = reader();
    const calls: string[] = [];
    const stored = dependencies.queries.queryDataset;
    const kind = (input: QueryInput) =>
      input.aql.includes("dimensions") ? "table" : "kpi";
    dependencies.queries.queryDataset = (as, input, options) => {
      calls.push(`stored:${kind(input)}`);
      return stored(as, input, options);
    };
    dependencies.queries.queryPageDataset = async (as, input, options) => {
      calls.push(`unstored:${kind(input)}`);
      return { ...(await stored(as, input, options)), result_id: null };
    };
    const text = await markdown(
      principal,
      {
        ...page,
        sections: [
          { blocks: [{ kpi_tiles: { metrics: [ref] } }, { table: inputs }] },
        ],
      },
      { country: ["DK"] },
    );
    expect(calls).toContain("unstored:kpi");
    expect(calls.filter((call) => call.startsWith("stored:"))).toEqual(
      linked ? ["stored:table"] : [],
    );
    expect(text.includes("CSV: /api/v1/query-results/result.csv")).toBe(linked);
  },
);

it.each([true, false])(
  "says under a block which figures its filters and rows miss, naming the fields: %s",
  async (named) => {
    const { dependencies } = reader();
    const fieldsMissed = (
      _reader: unknown,
      _dataset: string,
      metrics: readonly string[],
      fields: readonly string[],
    ) =>
      Promise.resolve(
        metrics.flatMap((metric) =>
          fields
            .filter((field) => field !== "partners.partner_id")
            .map((field) => ({ metric, field, named, hidden: false })),
        ),
      );
    const text = await createPageMarkdown({
      ...dependencies,
      queries: { ...dependencies.queries, fieldsMissed },
    })(
      principal,
      {
        ...page,
        sections: [
          {
            blocks: [
              { kpi_tiles: { metrics: [ref] } },
              { prose: { text: "Nothing to say here." } },
              {
                table: { rows: "orders.date", columns: [ref], period: false },
              },
            ],
          },
        ],
      },
      { country: ["DK"] },
    );
    const [tiles = "", rest = ""] = text.split("Nothing to say here.");
    const filter = named ? "country" : "one of the page's filters";
    const rows = named
      ? "does not split by orders.date: every row repeats one total."
      : "repeats one total in every row.";
    expect(tiles).toContain(`is not filtered by ${filter}._`);
    expect(tiles).not.toContain("one total");
    expect(rest).toContain(`is not filtered by ${filter}.`);
    expect(rest).toContain(rows);
    expect(text).not.toContain("filtered by partner.");
    if (!named)
      expect(text).not.toMatch(/filtered by country|split by orders/u);
  },
);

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

it.each([
  ["a signed-in reader, side by side", principal, 3],
  [
    "an anonymous reader, one at a time",
    { ...principal, kind: "anonymous" as const, id: "anonymous" },
    1,
  ],
])("reads %s and writes the blocks in page order", async (_name, as, lanes) => {
  const { dependencies } = reader();
  let running = 0;
  let most = 0;
  const answer = dependencies.queries.queryDataset;
  // The first block's queries answer last, so a reader that kept blocks
  // in the order they finished would put it last.
  const slow = (input: QueryInput) => (input.aql.includes("gross") ? 30 : 1);
  const queryDataset: typeof answer = async (who, input, options) => {
    running += 1;
    most = Math.max(most, running);
    await new Promise((resolve) => setTimeout(resolve, slow(input)));
    running -= 1;
    return answer(who, input, options);
  };
  const described: string[] = [];
  const getMetric: typeof dependencies.catalog.getMetric = async (
    who,
    input,
  ) => {
    described.push(input.name);
    await new Promise((resolve) => setTimeout(resolve, 5));
    return dependencies.catalog.getMetric(who, input);
  };
  const gross = { dataset: "sales", metric: "gross_sales" };
  const returns = { dataset: "sales", metric: "returns" };
  const text = await createPageMarkdown({
    ...dependencies,
    queries: { ...dependencies.queries, queryDataset },
    catalog: { ...dependencies.catalog, getMetric },
  })(as, {
    ...page,
    csv: false,
    sections: [
      { title: "First", blocks: [{ kpi_tiles: { metrics: [gross, gross] } }] },
      {
        title: "Second",
        blocks: [
          { kpi_tiles: { metrics: [returns, ref, returns] } },
          { trend: { metrics: [ref, gross] } },
        ],
      },
    ],
  });
  expect(most).toBe(lanes);
  expect(described.sort()).toEqual([
    "sales.gross_sales",
    "sales.net_sales",
    "sales.returns",
  ]);
  expect(text.indexOf("## First")).toBeLessThan(text.indexOf("## Second"));
  expect(text.indexOf("| gross_sales |")).toBeLessThan(
    text.indexOf("| returns |"),
  );
  expect(text.indexOf("### sales.net_sales (Current)")).toBeLessThan(
    text.indexOf("### sales.gross_sales (Current)"),
  );
  expect(
    [...text.matchAll(/^- (\w+) \(`/gmu)].map((match) => match[1]),
  ).toEqual(["gross_sales", "returns", "net_sales"]);
});

it("writes a map as its top points by its first metric through the map's own query", async () => {
  const { markdown, reads, dependencies } = reader();
  const queryDataset = dependencies.queries.queryDataset;
  dependencies.queries.queryDataset = async (as, input) => {
    const answer = await queryDataset(as, input);
    return {
      ...answer,
      total_rows: 3200,
      result: {
        fields: [
          "location_id",
          "latitude",
          "longitude",
          "store_name",
          "net_sales",
        ],
        records: [
          ["v-1", "55.68", "12.57", "High Street | Flagship", "900.5000"],
          ["v-2", "55.7", "12.6", "Station", "10"],
        ],
      },
    };
  };
  const inputs = {
    points: "stores.location_id",
    latitude: "stores.latitude",
    longitude: "stores.longitude",
    label: "stores.store_name",
    metrics: [
      { ...ref, label: "Net sales" },
      { dataset: "sales", metric: "orders" },
    ],
    compare: true,
  };
  const text = await markdown(principal, {
    ...page,
    sections: [{ blocks: [{ map: inputs }] }],
  });
  expect(reads).toHaveLength(1);
  expect(reads[0]?.input).toMatchObject({
    dataset: "sales",
    aql: mapQuery(inputs, "net_sales", {
      date: "orders.date",
      range: { start: "2026-10-01", end: "2026-10-31" },
    })?.aql,
    // The map's own limit, so the total counts every point; one page of 50.
    limit: 5001,
    page_size: 50,
  });
  // Points without a place are left out by the query, as on the map.
  expect(reads[0]?.input.aql).toContain("stores.latitude is not null");
  expect(reads[0]?.input.aql).toContain("stores.longitude is not null");
  expect(reads[0]?.input.aql).toContain("desc nulls last");
  expect(text).toContain(
    [
      "| store_name | latitude | longitude | net_sales |",
      "| --- | --- | --- | --- |",
      "| High Street \\| Flagship | 55.68 | 12.57 | 900.5000 |",
      "| Station | 55.7 | 12.6 | 10 |",
      "",
      "Top 2 of 3200 points by Net sales (net_sales).",
    ].join("\n"),
  );
  // The map's metrics join the page's definitions as any block's do.
  expect(text).toMatch(/- orders \(`sales.orders`\)/);
});

it.each([
  ["links the map's CSV", {}, {}, true, {}],
  [
    "leaves the link out when the page has no CSV",
    { csv: false },
    {},
    false,
    {},
  ],
  [
    "leaves the link out when the block turns CSV off",
    {},
    { csv: false },
    false,
    {},
  ],
  [
    "leaves the link out for an anonymous reader",
    {},
    {},
    false,
    { kind: "anonymous", id: "anonymous" },
  ],
] as const)("%s", async (_name, pageChange, blockChange, linked, as) => {
  const { markdown } = reader();
  const text = await markdown(
    { ...principal, ...as },
    {
      ...page,
      ...pageChange,
      sections: [
        {
          blocks: [
            {
              map: {
                points: "stores.location_id",
                latitude: "stores.latitude",
                longitude: "stores.longitude",
                metrics: [{ dataset: "sales", metric: "net_sales" }],
                ...blockChange,
              },
            },
          ],
        },
      ],
    },
  );
  expect(text).toContain("points by net_sales.");
  if (linked) expect(text).toContain(" CSV: /api/v1/query-results/result.csv");
  else expect(text).not.toContain("CSV:");
});

it("credits the makers of a map with places, and only there", async () => {
  const { markdown } = reader();
  const write = (places: object) =>
    markdown(principal, {
      ...page,
      sections: [
        {
          blocks: [
            {
              map: {
                points: "stores.location_id",
                latitude: "stores.latitude",
                longitude: "stores.longitude",
                metrics: [{ dataset: "sales", metric: "net_sales" }],
                ...places,
              },
            },
          ],
        },
      ],
    });
  const bounds = { west: -9.25, south: 38.68, east: -9.08, north: 38.8 };
  expect(await write({ places: [{ name: "Lisbon", bounds }] })).toContain(
    "\n\nMap: [Protomaps](https://protomaps.com) [© OpenStreetMap](https://openstreetmap.org/copyright)",
  );
  expect(await write({})).not.toContain("OpenStreetMap");
});

it("tells a capped map's total as a lower bound", async () => {
  const { markdown, dependencies } = reader();
  const queryDataset = dependencies.queries.queryDataset;
  dependencies.queries.queryDataset = async (as, input) => ({
    ...(await queryDataset(as, input)),
    total_rows: 5001,
  });
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [
          {
            map: {
              points: "stores.location_id",
              latitude: "stores.latitude",
              longitude: "stores.longitude",
              metrics: [{ dataset: "sales", metric: "net_sales" }],
            },
          },
        ],
      },
    ],
  });
  expect(text).toContain("of more than 5,000 points by net_sales.");
});

it("writes a hint as a quote under the title or above the block it explains, its links as names", async () => {
  const { markdown } = reader();
  const text = await markdown(principal, {
    ...page,
    hint: "Read it monthly.",
    sections: [
      {
        title: "Sales",
        hint: "First line.\n\nSecond, on [[net_sales]].",
        blocks: [
          { prose: { text: "Shown prose" } },
          { kpi_tiles: { metrics: [ref], hint: "Before VAT." } },
        ],
      },
    ],
  });
  expect(text).toMatch(/^# .+\n[^>]*\n> Read it monthly\.\n/u);
  expect(text).toContain(
    "## Sales\n\n> First line.\n>\n> Second, on Net sales.\n\nShown prose\n\n> Before VAT.\n\n|",
  );
  expect(text).not.toContain("[[");
  // The definitions below still give the key a name stands for.
  expect(text.match(/- net_sales \(`/g)).toHaveLength(1);
});

it("writes a link to a metric as its words, with the definition it stands for", async () => {
  const { markdown, dependencies } = reader();
  const stored = dependencies.catalog.getMetric;
  const address = `/catalog/metrics/${ref.dataset}/${ref.metric}`;
  dependencies.catalog.getMetric = async (as, input) =>
    input.name.endsWith("secret_margin")
      ? Promise.reject(notFound("metric_not_found"))
      : {
          ...(await stored(as, input)),
          definition: `Sales, like [the net](${address}).`,
        };
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        title: "Sales",
        hint: `First [the\nnet](${address}).`,
        blocks: [{ prose: { text: `Read [our net](${address}).` } }],
      },
      {
        title: "Closed",
        hint: "Not [SECRET](/catalog/metrics/finance/secret_margin).",
        blocks: [{ prose: { text: "Kept." } }],
      },
    ],
  });
  expect(text).toContain("## Sales\n\n> First the net.\n\nRead our net.\n");
  expect(text).toContain("## Closed\n\nKept.");
  expect(text).toMatch(/- net_sales \(`[^`]+`\): Sales, like the net\./u);
  expect(text).not.toMatch(/SECRET|secret_margin|\/catalog\//u);
});

it("leaves out a hint that links a metric the caller may not see, and keeps what it explains", async () => {
  const { markdown, dependencies } = reader();
  const stored = dependencies.catalog.getMetric;
  dependencies.catalog.getMetric = (as, input) =>
    input.name === "secret_margin"
      ? Promise.reject(notFound("metric_not_found"))
      : stored(as, input);
  const text = await markdown(principal, {
    ...page,
    hint: "See [[secret_margin]].",
    sections: [
      {
        title: "Sales",
        hint: "Leaves out [[secret_margin]].",
        blocks: [
          { kpi_tiles: { metrics: [ref], hint: "Not [[secret_margin]]." } },
        ],
      },
    ],
  });
  expect(text).not.toContain("secret_margin");
  expect(text).toContain("## Sales\n\n|");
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

it("writes an entity page's header as the screen shows it, masked where it is masked there", async () => {
  const { dependencies, reads } = reader();
  const { queries } = dependencies;
  let entity: Partial<QueryAnswer> = {
    result: {
      fields: ["entity_key", "entity_name", "value_0", "value_1"],
      records: [["P-1", "Acme Ltd", "active", "ab12"]],
    },
    masked_fields: [{ field: "value_1", tag: "pii", mask: "sha256" }],
  };
  const markdown = createPageMarkdown({
    ...dependencies,
    queries: {
      ...queries,
      queryDataset: async (as, asked, ...rest) => ({
        ...(await queries.queryDataset(as, asked, ...rest)),
        ...(asked.aql.includes("entity_key") && entity),
      }),
    },
  });
  const partner: PageAnswer = {
    ...page,
    parameter: {
      name: "partner",
      dimension: "partners.partner_id",
      value: "P-1",
      choices: { dataset: "sales", label: "partners.name" },
    },
    header: {
      dataset: "sales",
      status: "partners.stage",
      facts: [
        { dimension: "partners.email", label: "Contact" },
        { ...ref, label: "Net sales" },
      ],
    },
  };
  const text = await markdown(principal, partner, { country: ["DK"] });
  expect(text).toContain(
    "# Sales: Acme Ltd\n\nStatus: active. Contact: ab12 (masked for you by the policy tag pii). Net sales: 123.4500.\n\nDaily",
  );
  expect(text).toContain("Period: 2026-10-01 to 2026-10-31.");
  // The entity's own name and facts, whatever the page's filters and period.
  expect(reads[0]?.input).toMatchObject({
    dataset: "sales",
    input: {
      filters: [
        { field: "partners.partner_id", operator: "is", values: ["P-1"] },
      ],
      conditions: [],
    },
  });
  // Its metric follows both.
  expect(reads[1]?.input).toMatchObject({
    input: {
      filters: [
        { field: "partners.country", values: ["DK"] },
        { field: "partners.partner_id", values: ["P-1"] },
      ],
    },
  });
  entity = {
    result: {
      fields: ["entity_key", "entity_name", "value_0", "value_1"],
      records: [
        ["P-1", "![logo](https://example.org/a)", "<img>", "[open](url)"],
      ],
    },
  };
  const literal = await markdown(principal, partner, {});
  expect(literal).toContain(String.raw`!\[logo\](https://example.org/a)`);
  expect(literal).toContain(
    String.raw`Status: \<img\>. Contact: \[open\](url).`,
  );
  // No row for the entity: nothing is said of it, and no "none".
  entity = { result: { fields: [], records: [] } };
  const excluded = await markdown(principal, partner, { country: ["SE"] });
  expect(excluded).toContain("# Sales\n\nNet sales: 123.4500.\n\nDaily");
  expect(excluded).not.toMatch(/Acme Ltd|Status:|Contact:/u);
  // Two names, or a masked one, name no entity: the page keeps its own title.
  entity = {
    result: {
      fields: ["entity_key", "entity_name", "value_0", "value_1"],
      records: [
        ["P-1", "Acme Ltd", "active", "a"],
        ["P-1", "Other", "active", "b"],
      ],
    },
  };
  expect(await markdown(principal, partner, {})).toContain(
    "# Sales\n\nStatus: active. Contact: several. Net sales",
  );
  entity = {
    result: {
      fields: ["entity_key", "entity_name", "value_0", "value_1"],
      records: [["P-1", "ab12", "active", "a"]],
    },
    masked_fields: [{ field: "entity_name", tag: "pii", mask: "sha256" }],
  };
  expect(await markdown(principal, partner, {})).toContain("# Sales\n\nStatus");
  // A refused metric is one fact's, and a refused header leaves the page.
  const refusing = (said: string) =>
    createPageMarkdown({
      ...dependencies,
      queries: {
        ...queries,
        queryDataset: (as, asked, ...rest) =>
          asked.aql.includes("entity_key") === (said === "header")
            ? Promise.reject(new ServiceError(403, "forbidden", "No"))
            : markdownQuery(as, asked, ...rest),
      },
    })(principal, partner, {});
  const markdownQuery: typeof queries.queryDataset = async (...asked) => ({
    ...(await queries.queryDataset(...asked)),
    ...entity,
  });
  expect(await refusing("metric")).toContain("Net sales: not visible to you.");
  const noHeader = await refusing("header");
  expect(noHeader).toContain("# Sales\n\nDaily");
  expect(noHeader).not.toContain("Period:");
});

it("leaves out a tile that cannot apply to the entity and names it, only where it has no number", async () => {
  const { dependencies } = reader();
  const { queries } = dependencies;
  const parking = {
    ...ref,
    label: "Parking income",
    where: [{ field: "orders.kind", label: "Kind", values: ["parking"] }],
    applies_when: { field: "stores.has_parking", values: [true] },
  };
  const store: PageAnswer = {
    ...page,
    parameter: { name: "store", dimension: "stores.id", value: "S-1" },
    header: { dataset: "sales", facts: [], applies: ["stores.has_parking"] },
    sections: [{ blocks: [{ kpi_tiles: { metrics: [ref, parking] } }] }],
  };
  type Told = {
    rows?: (string | boolean | null)[][];
    value?: string | null;
    masks?: ("value" | "value_0")[];
    refuse?: "entity" | "tile";
    period?: false;
    /** The tile's metric has no date. */
    dateless?: true;
  };
  const written = async ({
    rows = [["S-1", false]],
    value = null,
    masks = [],
    refuse,
    period,
    dateless,
  }: Told) => {
    const entity: QueryInput[] = [];
    const { getMetric } = dependencies.catalog;
    const text = await createPageMarkdown({
      ...dependencies,
      ...(dateless && {
        catalog: {
          ...dependencies.catalog,
          getMetric: async (...asked: Parameters<typeof getMetric>) => ({
            ...(await getMetric(...asked)),
            values: null,
          }),
        },
      }),
      queries: {
        ...queries,
        queryDataset: async (as, asked, ...rest) => {
          const answer = await queries.queryDataset(as, asked, ...rest);
          const refused = () => {
            throw new ServiceError(403, "forbidden", "No");
          };
          const masked = (field: "value" | "value_0") =>
            masks.includes(field)
              ? {
                  masked_fields: [{ field, tag: "fin", mask: "null" as const }],
                }
              : {};
          if (asked.aql.includes("entity_key")) {
            entity.push(asked);
            if (refuse === "entity") refused();
            return {
              ...answer,
              ...masked("value_0"),
              result: {
                fields: ["entity_key", "value_0"],
                records: rows,
              },
            };
          }
          if (!asked.aql.includes("parking")) return answer;
          if (refuse === "tile") refused();
          return {
            ...answer,
            ...masked("value"),
            result: { fields: ["value"], records: [[value]] },
          };
        },
      },
    })(
      principal,
      period === false
        ? {
            ...store,
            sections: [
              { blocks: [{ kpi_tiles: { metrics: [ref, parking], period } }] },
            ],
          }
        : store,
      {},
    );
    return { text, entity };
  };
  const LINE = "_Doesn't apply here: Parking income";
  const ROW = "| Parking income";
  for (const told of [{}, { period: false }] satisfies Told[]) {
    const { text } = await written(told);
    expect(text).toContain(LINE);
    expect(text).not.toContain(ROW);
    expect(text).toContain("123.4500");
  }
  for (const told of [
    { value: "0" },
    { rows: [["S-1", true]] },
    { rows: [["S-1", null]] },
    {
      rows: [
        ["S-1", false],
        ["S-1", true],
      ],
    },
    { rows: [] },
    { masks: ["value_0"] },
    { masks: ["value"] },
    { refuse: "entity" },
  ] satisfies Told[]) {
    const { text } = await written(told);
    expect(text).not.toContain("Doesn't apply");
    expect(text).toContain(ROW);
  }
  // A metric without a date is not read for a period, so nothing says that its
  // number is missing. Read for every date it is, like any other.
  const unread = await written({ dateless: true });
  expect(unread.text).not.toContain("Doesn't apply");
  expect(unread.text).toContain(ROW);
  const everyDate = await written({ dateless: true, period: false });
  expect(everyDate.text).toContain(LINE);
  expect(everyDate.text).not.toContain(ROW);
  // One read serves the header and the tiles, for the entity in any period.
  const { entity } = await written({});
  expect(entity).toHaveLength(1);
  expect(entity[0]?.input).toMatchObject({
    filters: [{ field: "stores.id", values: ["S-1"] }],
    conditions: [],
  });
  // A number the reader may not have is never named, whatever the entity says.
  const refused = await written({ refuse: "tile" });
  expect(refused.text).not.toContain("Parking");
  expect(refused.text).toContain("_Not shown: kpi tiles._");
});

it("shows no ambiguous statement label instead of choosing another entity's name", async () => {
  const { markdown } = reader(["First", "Second"]);
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [
          { statement: { label: "partners.name", dataset: "sales" } },
          { trend: { metrics: [ref] } },
        ],
      },
    ],
  });
  expect(text).toContain("_Not shown: statement._");
  expect(text).not.toMatch(/First|Second/u);
  // The rest of the page is still there.
  expect(text).toContain("net_sales");
});

describe("a block that cannot be shown", () => {
  const two = {
    ...page,
    sections: [
      {
        blocks: [
          { trend: { metrics: [{ dataset: "site", metric: "visits" }] } },
          { trend: { metrics: [ref] } },
        ],
      },
    ],
  };
  const failing = (error: Error) => {
    const { markdown, dependencies } = reader();
    const values = dependencies.catalog.getMetric;
    dependencies.catalog.getMetric = (who, input) =>
      input.name.startsWith("site.") || input.name === "visits"
        ? Promise.reject(error)
        : values(who, input);
    return markdown;
  };
  const lock = new ServiceError(
    403,
    "policy_tags.lineage_untagged",
    "orders.email may hold pii from raw.orders.email.",
  );

  it("is named by its kind when a column it reads is locked, beside the rest", async () => {
    const text = await failing(lock)(principal, two);
    expect(text).toContain("_Not shown: trend._ A column it reads is locked");
    expect(text).toContain("`policy_tags.lineage_untagged`");
    expect(text).not.toMatch(/visits|orders\.email|pii/u);
    expect(text).toContain("net_sales");
  });

  it("says no more than its kind when the reader may not see it", async () => {
    const text = await failing(
      Object.assign(new Error("site is hidden"), { status: 403 }),
    )(principal, two);
    expect(text).toContain("_Not shown: trend._ You may not read it");
    expect(text).not.toMatch(/visits|site is hidden/u);
    expect(text).toContain("net_sales");
  });

  it.each([
    [429, "busy"],
    [503, "unavailable"],
    [400, "engine_query_failed"],
    [400, "answer_too_large"],
    [400, "answer_over_share"],
    [409, "result_publication_failed"],
  ] as const)(
    "ends the read on a limit or an outage (%s %s)",
    async (status, code) => {
      await expect(
        failing(new ServiceError(status, code, "Try later."))(principal, two),
      ).rejects.toMatchObject({ status, code });
    },
  );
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
        ? "measures { value: net_sales }"
        : "measures { value: visits }",
    );
    expect(input.input?.filters).toEqual([
      { field: "partners.country", operator: "is", values: ["DK"] },
      { field: "partners.partner_id", operator: "is", values: ["P-1"] },
    ]);
  }
  // October is over: its three whole weeks, and the three before them.
  expect(reads[0]?.input.aql).toContain("@2026-10-05");
  expect(reads[0]?.input.aql).toContain("@2026-10-25");
  expect(reads[1]?.input.aql).toContain("@2026-09-14");
  expect(reads[1]?.input.aql).toContain("@2026-10-04");
  expect(text).toContain(
    "### sales.net_sales (Current, 2026-10-05 to 2026-10-25)",
  );
  expect(text).toContain(
    "### site.visits (Previous period, 2026-09-14 to 2026-10-04)",
  );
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

it("exports a trend at the step a reader chose, over the same window against last year", async () => {
  const { markdown, reads } = reader();
  const trend = { metrics: [ref], grain: "month", window: 13 };
  const text = await markdown(principal, {
    ...page,
    sections: withTrendGrains([{ blocks: [{ trend }] }], {
      "trend.net_sales.grain": "week",
    }),
  });
  expect(reads.map(({ input }) => input.aql)).toEqual([
    expect.stringMatching(/ \| week\(\).*>= @2025-09-29, .*<= @2026-10-25/u),
    expect.stringMatching(/ \| week\(\).*>= @2024-09-30, .*<= @2025-10-26/u),
  ]);
  expect(text).toContain(
    "### sales.net_sales (Last year, 2024-09-30 to 2025-10-26)",
  );
});

it("says beside its period that a trend's last step is not whole", async () => {
  const { dependencies } = reader();
  const answer = dependencies.queries.queryDataset;
  const markdown = createPageMarkdown({
    ...dependencies,
    queries: {
      ...dependencies.queries,
      queryDataset: async (as, input, options) => ({
        ...(await answer(as, input, options)),
        result: {
          fields: ["bucket", "value"],
          records: [
            ["2026-11-16", "1.5"],
            ["2026-11-23", "2.5"],
          ],
        },
      }),
    },
  });
  const read = (period: string, days = page.days) =>
    markdown(principal, {
      ...page,
      days,
      filter_definitions: (page.filter_definitions ?? []).map((filter) =>
        filter.kind === "period" ? { ...filter, default: period } : filter,
      ),
      sections: [{ blocks: [{ trend: { metrics: [ref], grain: "week" } }] }],
    });
  // Today is Wednesday 25 November: its week is still running.
  const running = await read("month_to_date");
  expect(running).toContain(
    "| 2026-11-16 | 1.5 |\n| 2026-11-23 to date | 2.5 |",
  );
  // The comparison's table says nothing: the mark is the current line's.
  expect(running).toContain("| 2026-11-16 | 1.5 |\n| 2026-11-23 | 2.5 |");
  // Yesterday holds no whole week, so its one week says how much of it.
  for (const through of ["2026-11-25", "2026-11-24"])
    expect(await read("yesterday", { today: "2026-11-25", through })).toContain(
      "| 2026-11-23 (1 of 7 days) | 2.5 |",
    );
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
    "| Name | Partner note | net_sales | Partner note count |",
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

function labelledTable(sort?: string) {
  const result = reader();
  const { dependencies } = result;
  const dataset = dependencies.catalog.getDataset;
  const tree = dependencies.catalog.catalogTree;
  dependencies.catalog.catalogTree = async (...args) => ({
    ...(await tree(...args)),
    datasets: [{ name: "first" }, { name: "second" }] as never,
  });
  dependencies.catalog.getDataset = async (as, input) => {
    const field = (name: string, primary_key: boolean) => ({
      name,
      type: "text",
      label: name,
      hidden: false,
      primary_key,
    });
    return {
      ...(await dataset(as, input)),
      name: input.name,
      models: [
        {
          id: "model:partners",
          name: "partners",
          label: "Partners",
          kind: "model" as const,
          summary: "Partners",
          aliases: [],
          from_template: false,
          fields:
            input.name === "second"
              ? [
                  field("id", true),
                  field("name", false),
                  field("partner_id", false),
                ]
              : [field("id", true), field("partner_id", false)],
        },
      ],
    };
  };
  const table: PageAnswer = {
    ...page,
    sections: [
      {
        blocks: [
          {
            table: {
              rows: "partners.id",
              label: "partners.name",
              columns: [],
              ...(sort === undefined ? {} : { sort }),
            },
          },
        ],
      },
    ],
  };
  return { ...result, table };
}

it("reads a table that names no dataset from the first one holding its label", async () => {
  const { markdown, reads, table } = labelledTable();
  await markdown(principal, table);
  expect(reads.map((read) => read.input.dataset)).toEqual(["second"]);
  expect(reads[0]?.input.aql).toContain("row_label: partners.name");
});

it("passes over a dataset the reader may not see and rethrows any other schema error", async () => {
  const hidden = labelledTable();
  const dataset = hidden.dependencies.catalog.getDataset;
  hidden.dependencies.catalog.getDataset = (as, input) =>
    input.name === "first"
      ? Promise.reject(Object.assign(new Error("Hidden"), { status: 403 }))
      : dataset(as, input);
  await hidden.markdown(principal, hidden.table);
  expect(hidden.reads.map((read) => read.input.dataset)).toEqual(["second"]);
  const down = labelledTable();
  const fetchDataset = down.dependencies.catalog.getDataset;
  down.dependencies.catalog.getDataset = (as, input) =>
    input.name === "first"
      ? Promise.reject(Object.assign(new Error("Down"), { status: 503 }))
      : fetchDataset(as, input);
  await expect(down.markdown(principal, down.table)).rejects.toMatchObject({
    status: 503,
  });
});

it("sorts a labelled table by its key when the declared sort names the key", async () => {
  const { markdown, reads, table } = labelledTable("partners.id");
  await markdown(principal, table);
  expect(reads[0]?.input.aql).toContain("sorts { column_0 asc }");
  const byLabel = labelledTable("partners.name");
  await byLabel.markdown(principal, byLabel.table);
  expect(byLabel.reads[0]?.input.aql).toContain("sorts { row_label asc }");
});

it("writes All dates on a table the period leaves alone, and names no period when the page offers none", async () => {
  const withDates = (table: PageAnswer, dates: string): PageAnswer => ({
    ...table,
    sections: table.sections.map((section) => ({
      ...section,
      blocks: section.blocks.map((block) => ({
        table: { ...block.table, dates },
      })),
    })),
  });
  const { markdown, table } = labelledTable();
  const offered: PageAnswer = {
    ...withDates(table, "all"),
    filters: ["period"],
    filter_definitions: [{ name: "period", kind: "period" }],
  };
  const dated = { kpi_tiles: { metrics: [ref] } };
  const datedInPdf = {
    kpi_tiles: { ...dated.kpi_tiles, exports: ["pdf" as const] },
  };
  const beside = await markdown(principal, {
    ...offered,
    sections: [...offered.sections, { blocks: [dated] }],
  });
  expect(beside).toContain("Period: ");
  expect(beside).toContain("All dates. First ");
  const tableFromMixed = await markdown(principal, {
    ...offered,
    sections: [...offered.sections, { blocks: [datedInPdf] }],
  });
  expect(tableFromMixed).toContain("\n\nAll dates. partner");
  const own = { custom: { script: "ahead", datasets: [], period: false } };
  const drawingFromMixed = await markdown(principal, {
    ...offered,
    sections: [{ blocks: [datedInPdf, own] }],
  });
  expect(drawingFromMixed).toContain("\n\nDates shown in the drawing. partner");
  expect(drawingFromMixed).not.toMatch(/Period:|Compare:/u);
  const dropped = { ...offered, filters: [], filter_definitions: [] };
  const alone = await markdown(principal, dropped, { period: "last_7_days" });
  expect(alone).toContain("All dates. First ");
  expect(alone).not.toContain("Period: ");
  expect(alone).not.toContain("Compare: ");
  expect(alone).toContain("\n\nAll dates. partner");
  const drawn = { custom: { script: "ahead", datasets: [], dates: "own" } };
  expect(
    await markdown(principal, { ...dropped, sections: [{ blocks: [drawn] }] }),
  ).toContain("\n\nDates shown in the drawing. partner");
  const drawingElsewhere = {
    blocks: [{ custom: { ...drawn.custom, exports: ["pdf" as const] } }],
  };
  const tableOnly = await markdown(principal, {
    ...dropped,
    sections: [drawingElsewhere, ...dropped.sections],
  });
  expect(tableOnly).toContain("\n\nAll dates. partner");
  expect(tableOnly).not.toContain("Custom block: custom");
  const both = await markdown(principal, {
    ...dropped,
    sections: [...dropped.sections, { blocks: [drawn] }],
  });
  expect(both).toContain("\n\nDates shown in the drawing. partner");
  const proseOnly = await markdown(principal, {
    ...dropped,
    sections: [
      drawingElsewhere,
      { blocks: [{ prose: { text: "Exported notes" } }] },
    ],
  });
  expect(proseOnly).toContain("\n\npartner: P-1.");
  expect(proseOnly).toContain("Exported notes");
  expect(proseOnly).not.toMatch(/Dates shown in the drawing|Period:|Compare:/u);
  expect(await markdown(principal, withDates(offered, "rows"))).toContain(
    "Rows from all dates. First ",
  );
});

describe("a table of several datasets", () => {
  const ID = "orders.date";
  const joinedPage = (inputs: object): PageAnswer => ({
    ...page,
    parameter: null,
    sections: [
      {
        blocks: [
          {
            table: {
              rows: ID,
              dataset: "sales",
              columns: [
                { metric: "net_sales", dataset: "sales" },
                { metric: "cost", dataset: "profit" },
              ],
              totals: true,
              ...inputs,
            },
          },
        ],
      },
    ],
  });
  type Rows = QueryAnswer["result"]["records"];
  /** Answers by dataset: the rows, and the dataset's total without them. */
  function joinedReader(
    answers: Record<string, { rows: Rows; total: string }>,
  ) {
    const result = reader();
    const ask = result.dependencies.queries.queryDataset;
    result.dependencies.queries.queryDataset = async (as, input) => {
      const answer = await ask(as, input);
      const { rows, total } = answers[input.dataset] ?? { rows: [], total: "" };
      const metric = input.dataset === "sales" ? "net_sales" : "cost";
      const byRow = input.aql.includes("dimensions");
      return {
        ...answer,
        result_id: input.dataset,
        total_rows: byRow ? rows.length : 1,
        next_cursor: byRow && rows.length > 2 ? "next" : null,
        result: byRow
          ? { fields: ["date", metric], records: rows.slice(0, 2) }
          : { fields: [metric], records: [[total]] },
      };
    };
    result.dependencies.queries.readQueryPage = async (as, id) => {
      const first = await ask(as, { dataset: id, aql: "" });
      return {
        ...first,
        next_cursor: null,
        result: {
          fields: ["date", id === "sales" ? "net_sales" : "cost"],
          records: answers[id]?.rows.slice(2) ?? [],
        },
      };
    };
    return result;
  }
  const answers = {
    sales: {
      rows: [
        ["d1", "10"],
        ["d2", "9"],
        ["d3", "8"],
      ],
      total: "27",
    },
    profit: {
      rows: [
        ["d3", "300"],
        ["d1", "1000"],
        ["gone", "5"],
      ],
      total: "1305",
    },
  } satisfies Record<string, { rows: Rows; total: string }>;

  it.each([
    ["one query", { columns: [{ metric: "net_sales", dataset: "sales" }] }],
    ["one query per dataset and total", { totals: true }],
  ])("reads period: false without dates in %s", async (_, inputs) => {
    const asked = async (table: object) => {
      const { markdown, reads } = joinedReader(answers);
      await markdown(
        principal,
        joinedPage({ totals: false, ...inputs, ...table }),
      );
      return reads.flatMap(({ input }) => (input.aql === "" ? [] : input.aql));
    };
    const dated = await asked({});
    const whole = await asked({ period: false });
    expect(dated.every((aql) => aql.includes("filters { "))).toBe(true);
    expect(whole).toHaveLength(dated.length);
    expect(whole.join()).not.toContain("filters");
  });

  it("keeps the rows and their actuals while no day is complete, with the plan's cells empty", async () => {
    const { markdown, reads } = joinedReader(answers);
    const text = await markdown(
      principal,
      {
        ...joinedPage({
          columns: ["net_sales", "plan_net_sales"].map((metric) => ({
            metric,
            dataset: "sales",
          })),
        }),
        days: { today: "2026-12-01", through: "2026-11-30" },
      },
      { period: "today" },
    );
    const sent = reads.flatMap(({ input }) =>
      input.aql === "" ? [] : input.aql,
    );
    // The rows and the total, both of the day so far and neither with the plan.
    expect(sent).toHaveLength(2);
    for (const aql of sent) {
      expect(aql).toContain("@2026-12-01");
      expect(aql).not.toContain("plan_net_sales");
    }
    expect(text).toMatch(/\| D1 \| 10 \| +\|/u);
    expect(text).toMatch(/\| 27 \| +\|/u);
    expect(text).toContain("No complete day to compare with the plan yet.");
  });

  it.each([true, "rows"] as const)(
    "reads both periods' totals of a changing column on their own days, over %s",
    async (totals) => {
      const { markdown, reads } = joinedReader(answers);
      await markdown(
        principal,
        joinedPage({
          columns: [
            { metric: "net_sales", dataset: "sales", change: "number" },
          ],
          totals,
        }),
      );
      const days = reads.flatMap(({ input }) =>
        input.aql === "" || input.aql.includes("dimensions")
          ? []
          : [input.aql.match(/@\d{4}-\d{2}-\d{2}/gu)],
      );
      expect(days).toHaveLength(2);
      expect(days[0]).toHaveLength(2);
      expect(days[1]).toHaveLength(2);
      expect(days[0]).not.toEqual(days[1]);
    },
  );

  it("shows observed comparison-only groups and the anonymous cap in Markdown", async () => {
    const { markdown, dependencies } = reader();
    const ask = dependencies.queries.queryDataset;
    const records: Rows = Array.from({ length: 2001 }, (_, i) => [
      String(i),
      "50",
    ]);
    let reads = 0;
    dependencies.queries.queryDataset = async (as, input) => {
      const answer = await ask(as, input);
      const rows = ++reads === 1 ? [] : records;
      return {
        ...answer,
        total_rows: rows.length,
        result: { fields: ["date", "net_sales"], records: rows },
      };
    };
    dependencies.catalog.getMetric = () =>
      Promise.resolve({
        ...detail,
        tags: ["unit:count", "rollup:sum"],
      });
    const text = await markdown(
      { ...principal, kind: "anonymous", id: "anonymous" },
      joinedPage({
        columns: [{ metric: "net_sales", dataset: "sales", change: "number" }],
        totals: false,
        page_size: 1,
      }),
    );
    expect(reads).toBe(2);
    expect(text).toMatch(/\| \d+ \| 0 \| -50 \|/);
    expect(text).toContain(
      "First 1 of 2000 rows. This demo table is limited to 2,000 groups.",
    );
  });

  it("caps a single selectable split without a comparison before sorting its groups", async () => {
    const { markdown, reads } = joinedReader({
      sales: {
        rows: Array.from({ length: 2001 }, (_, i) => [String(i), String(i)]),
        total: "0",
      },
    });
    const text = await markdown(
      { ...principal, kind: "anonymous", id: "anonymous" },
      joinedPage({
        splits: [{ rows: ID }, { rows: "orders.country" }],
        columns: [{ metric: "net_sales", dataset: "sales", change: "number" }],
        totals: false,
        page_size: 1,
        sort: "net_sales.change",
        direction: "asc",
      }),
      { compare: "none" },
    );
    expect(reads[0]?.input.limit).toBe(2001);
    expect(text).toContain("| 1999 | 1999 |");
    expect(text).toContain(
      "First 1 of 2000 rows. This demo table is limited to 2,000 groups.",
    );
  });

  it("sorts comparison groups by the first metric before selecting the Markdown page", async () => {
    const { markdown } = joinedReader({
      sales: {
        rows: [
          ["d1", "3"],
          ["d2", "7"],
        ],
        total: "10",
      },
    });
    const text = await markdown(
      principal,
      joinedPage({
        columns: [{ metric: "net_sales", dataset: "sales", change: "number" }],
        totals: false,
        page_size: 1,
      }),
    );
    expect(text).toContain("| D2 | 7 | 0 |");
  });

  it("joins every row on the key, sorts by a joined column and totals each metric by its own query", async () => {
    const { markdown, reads } = joinedReader(answers);
    const text = await markdown(
      principal,
      joinedPage({ sort: "cost", page_size: 10 }),
    );
    expect(text).toContain(
      [
        "| Date | net_sales | cost |",
        "| --- | --- | --- |",
        "| D1 | 10 | 1000 |",
        "| D3 | 8 | 300 |",
        "| D2 | 9 |  |",
        "| Total | 27 | 1305 |",
        "",
        "First 3 of 3 rows. CSV of each dataset: sales /api/v1/query-results/sales.csv, profit /api/v1/query-results/profit.csv",
      ].join("\n"),
    );
    expect(
      reads
        .filter(({ input }) => input.aql !== "")
        .map(({ input }) => [input.dataset, input.aql.includes("dimensions")]),
    ).toEqual([
      ["sales", true],
      ["profit", true],
      ["sales", false],
      ["profit", false],
    ]);
  });

  it("writes a large number whole, which the screen shows short", async () => {
    const { markdown } = joinedReader({
      sales: { rows: [["d1", "9025535"]], total: "21476167" },
      profit: { rows: [["d1", "678190"]], total: "678190" },
    });
    const text = await markdown(principal, joinedPage({}));
    expect(text).toContain("| D1 | 9025535 | 678190 |");
    expect(text).toContain("| Total | 21476167 | 678190 |");
  });

  it("orders joined rows by the project's order of the first column, unless a metric sorts", async () => {
    const { markdown } = joinedReader(answers);
    const ordered = (inputs: object) =>
      markdown(principal, {
        ...joinedPage({ page_size: 10, ...inputs }),
        value_names: { [ID]: { order: ["d3", "d1"] } },
      });
    expect(await ordered({})).toMatch(/\| D3 \|.*\n\| D1 \|.*\n\| D2 \|/);
    expect(await ordered({ sort: "net_sales" })).toMatch(
      /\| D1 \|.*\n\| D2 \|.*\n\| D3 \|/,
    );
  });

  it("says the total covers every row when the table shows a part", async () => {
    const { markdown } = joinedReader(answers);
    const text = await markdown(
      principal,
      joinedPage({ sort: "net_sales", page_size: 1 }),
    );
    expect(text).toContain(
      "| D1 | 10 | 1000 |\n| Total | 27 | 1305 |\n\nFirst 1 of 3 rows. The total covers every row.",
    );
  });

  it("totals the shown rows, every page of them, by each dataset's query narrowed to their keys", async () => {
    const { markdown, reads } = joinedReader(answers);
    const text = await markdown(
      principal,
      joinedPage({ sort: "net_sales", page_size: 1, totals: "rows" }),
    );
    expect(text).toContain(
      "| D1 | 10 | 1000 |\n| Total of 3 rows | 27 | 1305 |\n\nFirst 1 of 3 rows. The total covers all 3 rows.",
    );
    const sent = reads.filter(({ input }) => input.aql !== "");
    expect(
      sent.map(({ input }) => [
        input.dataset,
        input.aql.includes("dimensions"),
      ]),
    ).toEqual([
      ["sales", true],
      ["profit", true],
      ["sales", false],
      ["profit", false],
    ]);
    // The keys of all three rows, the second page's included, as data.
    for (const { input } of sent.slice(2)) {
      expect(input.aql).not.toContain("d3");
      expect(input.input?.filters).toContainEqual({
        field: ID,
        operator: "is",
        values: ["d1", "d2", "d3"],
      });
    }
  });

  it("reads a table of one dataset whole for a total of its rows, and names why none shows", async () => {
    const one = (inputs: object) =>
      joinedPage({
        columns: [{ metric: "net_sales", dataset: "sales" }],
        totals: "rows",
        ...inputs,
      });
    const { markdown, reads } = joinedReader(answers);
    expect(await markdown(principal, one({}))).toContain(
      "| D3 | 8 |\n| Total of 3 rows | 27 |\n\nFirst 3 of 3 rows.",
    );
    expect(reads.filter(({ input }) => input.aql !== "")).toHaveLength(2);
    const masked = joinedReader(answers);
    const ask = masked.dependencies.queries.queryDataset;
    masked.dependencies.queries.queryDataset = async (as, input) => ({
      ...(await ask(as, input)),
      masked_fields: [{ field: "date", tag: "pii", mask: "sha256" }],
    });
    const text = await masked.markdown(principal, one({}));
    expect(text).not.toContain("| Total");
    expect(text).toContain("their key is masked for you");
    expect(
      masked.reads.filter(
        ({ input }) => input.aql !== "" && !input.aql.includes("dimensions"),
      ),
    ).toEqual([]);
  });

  it("keeps the shown rows when the query of their total is refused, and fails when it could not be audited", async () => {
    const refusing = (
      status: ServiceError["status"],
      code: ServiceError["code"] = "unavailable",
    ) => {
      const result = joinedReader(answers);
      const ask = result.dependencies.queries.queryDataset;
      result.dependencies.queries.queryDataset = (as, input) =>
        input.aql.includes("dimensions")
          ? ask(as, input)
          : Promise.reject(
              new ServiceError(status, code, "The plan was refused."),
            );
      return result.markdown(principal, joinedPage({ totals: "rows" }));
    };
    // A locked column's refusal names the column, so it is not printed.
    const unproved = await refusing(403, "policy_tags.lineage_untagged");
    expect(unproved).toContain(
      "No total of these rows: A column it reads is locked for everyone",
    );
    expect(unproved).not.toContain("The plan was refused.");
    for (const status of [400, 403] as const) {
      const text = await refusing(status);
      expect(text).toContain("| D1 | 10 | 1000 |");
      expect(text).not.toContain("| Total");
      expect(text).toContain("No total of these rows: The plan was refused.");
    }
    for (const status of [429, 503] as const)
      await expect(refusing(status)).rejects.toMatchObject({ status });
    // One dataset's refusal does not hide the other's failed audit.
    const both = joinedReader(answers);
    const ask = both.dependencies.queries.queryDataset;
    both.dependencies.queries.queryDataset = (as, input) =>
      input.aql.includes("dimensions")
        ? ask(as, input)
        : Promise.reject(
            new ServiceError(
              input.dataset === "sales" ? 403 : 503,
              "unavailable",
              "No.",
            ),
          );
    await expect(
      both.markdown(principal, joinedPage({ totals: "rows" })),
    ).rejects.toMatchObject({ status: 503 });
  });

  it("refuses when only the secondary dataset masks the shared key", async () => {
    const { markdown, dependencies } = joinedReader(answers);
    const ask = dependencies.queries.queryDataset;
    dependencies.queries.queryDataset = async (as, input) => {
      const answer = await ask(as, input);
      return input.dataset === "profit"
        ? {
            ...answer,
            masked_fields: [{ field: "date", mask: "null", tag: "private" }],
          }
        : answer;
    };
    const text = await markdown(principal, joinedPage({}));
    expect(text).toContain("row key is masked");
    expect(text).not.toContain("query-results");
  });

  it("says why it cannot join instead of showing a number twice", async () => {
    const { markdown } = joinedReader({
      ...answers,
      sales: {
        ...answers.sales,
        rows: [
          ["d1", "10"],
          ["d1", "9"],
        ],
      },
    });
    const text = await markdown(principal, joinedPage({}));
    expect(text).toContain("This table has several rows with the same key");
    expect(text).not.toContain("1000");
  });

  it("leaves the block out when one of its datasets is refused", async () => {
    const { markdown, dependencies } = joinedReader(answers);
    const ask = dependencies.queries.queryDataset;
    dependencies.queries.queryDataset = (as, input) =>
      input.dataset === "profit"
        ? Promise.reject(Object.assign(new Error("Hidden"), { status: 403 }))
        : ask(as, input);
    const text = await markdown(principal, joinedPage({}));
    expect(text).not.toContain("net_sales");
    expect(text).not.toContain("cost");
  });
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

it("writes a change that rounds to zero as 0.0%, never -0.0%", () => {
  expect(changeText(99.99, 100)).toBe("0.0%");
  expect(changeText(100.04, 100)).toBe("0.0%");
  expect(changeText(99.9, 100)).toBe("-0.1%");
});

it("orders a table's rows by its declared sort and shows its label in the first column", async () => {
  const { markdown, dependencies, reads, table } = recordTableReader();
  const query = dependencies.queries.queryDataset;
  dependencies.queries.queryDataset = async (...args) => ({
    ...(await query(...args)),
    total_rows: 2,
    result: {
      fields: ["column_0", "column_2", "record_key", "row_label"],
      records: [
        ["p-2", "9.0100", "stable-2", ""],
        ["p-1", "123.4500", "stable-1", "Zest Foods"],
      ],
    },
  });
  const [section] = table.sections;
  const block = section?.blocks[0]?.table;
  if (block === undefined) throw new Error("Missing table");
  const text = await markdown(principal, {
    ...table,
    sections: [
      {
        blocks: [
          {
            table: {
              ...block,
              label: "partners.trading_name",
              columns: [
                ...(Array.isArray(block.columns) ? block.columns : []),
                { dimension: "partners.sales_region", label: "Where" },
                "partners.sign_up_date",
              ],
              sort: "net_sales",
              direction: "asc",
            },
          },
        ],
      },
    ],
  });
  expect(reads.at(-1)?.input.aql).toContain("row_label: partners.trading_name");
  expect(reads.at(-1)?.input.aql).toContain("sorts { column_2 asc }");
  // Each column is headed as on the screen, by the page's own words where it has them.
  expect(text).toContain(
    "| Trading name | Partner note | net_sales | Partner note count | Where | Sign up date |",
  );
  expect(text).toContain("| p-2 |");
  expect(text).toContain("| Zest Foods |");
});

it("heads a table's dimension columns with their governed labels, the page's own words first", async () => {
  const { markdown, dependencies, table } = recordTableReader();
  const query = dependencies.queries.queryDataset;
  dependencies.queries.queryDataset = async (...args) => ({
    ...(await query(...args)),
    total_rows: 1,
    result: {
      fields: ["column_0", "column_2", "record_key", "row_label"],
      records: [["p-1", "123.4500", "stable-1", "Zest Foods"]],
    },
  });
  const [section] = table.sections;
  const block = section?.blocks[0]?.table;
  if (block === undefined) throw new Error("Missing table");
  const shown = (
    descriptions?: Record<string, { label: string | null; text: string }>,
  ) =>
    markdown(principal, {
      ...table,
      ...(descriptions && {
        descriptions: {
          viewer: "person:viewer",
          metrics: {},
          dimensions: descriptions,
        },
      }),
      sections: [
        {
          blocks: [
            {
              table: {
                ...block,
                label: "partners.trading_name",
                columns: [
                  ...(Array.isArray(block.columns) ? block.columns : []),
                  { dimension: "partners.sales_region", label: "Where" },
                  "partners.sign_up_date",
                ],
                sort: "net_sales",
                direction: "asc",
              },
            },
          ],
        },
      ],
    });
  const governed = await shown({
    "partners.trading_name": {
      label: "Heard from",
      text: "How they found us.",
    },
    "partners.sales_region": { label: "Region", text: "Where they sell." },
    "partners.sign_up_date": { label: null, text: "When they joined." },
  });
  // The label where the model gives one; the page's own words over it; the
  // name in words where neither is there.
  expect(governed).toContain(
    "| Heard from | Partner note | net_sales | Partner note count | Where | Sign up date |",
  );
  expect(await shown()).toContain(
    "| Trading name | Partner note | net_sales | Partner note count | Where | Sign up date |",
  );
});

it("writes a pivot as a grid per metric, a missing cell left empty", async () => {
  const { markdown, reads, dependencies } = reader();
  dependencies.queries.queryDataset = (as, input) => {
    reads.push({ principal: as, input });
    return Promise.resolve({
      result_id: "result",
      request_id: "request",
      total_rows: 3,
      next_cursor: null,
      columns: [],
      result: {
        fields: ["shipping_country_code", "product_category", "net_sales"],
        records: [
          ["Sweden", "Retail", "4"],
          ["Denmark", "Retail", "0"],
          ["Denmark", "Brand", "2.5"],
        ],
      },
      has_more: false,
      timings: { steps: [], end_ms: 0 },
      sql_hash: "hash",
      link: null,
      link_target: { kind: "dataset", key: { name: "sales" } },
      warnings: [],
    });
  };
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [
          {
            pivot: {
              rows: "dim_ecommerce_high_level__countries.shipping_country_code",
              columns: "dim_products_base__products.product_category",
              metrics: [{ ...ref, label: "Sales | net" }],
            },
          },
        ],
      },
    ],
  });
  expect(reads.map((read) => read.input.aql)).toEqual([
    expect.stringContaining(
      "dimensions { shipping_country_code: dim_ecommerce_high_level__countries.shipping_country_code, product_category: dim_products_base__products.product_category } measures { net_sales: net_sales }",
    ),
  ]);
  expect(text).toContain(
    [
      "### Sales \\| net (net_sales)",
      "",
      "| Shipping country code | Brand | Retail |",
      "| --- | --- | --- |",
      "| Denmark | 2.50 | 0.00 |",
      "| Sweden |  | 4.00 |",
    ].join("\n"),
  );
  expect(text).toContain(
    "2 of 2 rows and 2 of 2 columns from the first 3 of 3 cells.",
  );
});

it("orders a pivot's rows and columns by the project's value order", async () => {
  const { markdown, dependencies } = reader();
  const ask = dependencies.queries.queryDataset;
  dependencies.queries.queryDataset = async (as, input) => ({
    ...(await ask(as, input)),
    result: {
      fields: ["country", "category", "net_sales"],
      records: [
        ["Denmark", "Brand", "2"],
        ["Denmark", "Retail", "3"],
        ["Sweden", "Retail", "4"],
      ],
    },
  });
  const text = await markdown(principal, {
    ...page,
    value_names: {
      "countries.country": { order: ["Sweden"] },
      "products.category": { order: ["Retail"] },
    },
    sections: [
      {
        blocks: [
          {
            pivot: {
              rows: "countries.country",
              columns: "products.category",
              metrics: [ref],
            },
          },
        ],
      },
    ],
  });
  expect(text.indexOf("| Retail | Brand |")).toBeGreaterThan(-1);
  expect(text.indexOf("| Sweden |")).toBeGreaterThan(-1);
  expect(text.indexOf("| Sweden |")).toBeLessThan(text.indexOf("| Denmark |"));
});

it("reads every row of a table sorted by a field with a declared order, then cuts it", async () => {
  const { dependencies, table } = labelledTable("partners.name");
  const ask = dependencies.queries.queryDataset;
  const asked: (number | undefined)[] = [];
  dependencies.queries.queryDataset = async (as, input) => {
    asked.push(input.page_size);
    return {
      ...(await ask(as, input)),
      result: {
        fields: ["column_0", "row_label"],
        records: [
          ["1", "Aspen"],
          ["2", "Birch"],
          ["3", "Cedar"],
        ],
      },
    };
  };
  const text = await createPageMarkdown(dependencies)(principal, {
    ...table,
    value_names: { "partners.name": { order: ["Cedar", "Birch"] } },
  });
  expect(asked).toEqual([1000]);
  expect(text.indexOf("Cedar")).toBeGreaterThan(-1);
  expect(text.indexOf("Cedar")).toBeLessThan(text.indexOf("Birch"));
  expect(text.indexOf("Birch")).toBeLessThan(text.indexOf("Aspen"));
});

it("joins a table one query would answer wrong, sorted by a metric and longer than its page", async () => {
  const { dependencies, table } = labelledTable();
  const partners = Array.from({ length: 120 }, (_, at) => `p-${String(at)}`);
  const answer = await dependencies.queries.queryDataset(principal, {
    dataset: "second",
    aql: "",
  });
  const asked: (number | undefined)[] = [];
  const part = (aql: string, measure: string) =>
    aql.replace(/measures \{.*/u, `measures { ${measure} } }`);
  dependencies.queries.queryDataset = (_as, { aql, page_size }) => {
    const measures = [
      ...aql.matchAll(/(column_\d): (net_sales|gross_sales)/gu),
    ].map(([text, alias = "", metric = ""]) => ({ text, alias, metric }));
    const [spend, sales] = measures;
    if (spend && sales)
      return Promise.reject(
        // As measuresApart writes them (lost-totals.test.ts): without the sort.
        new MeasuresApart("Not together.", {}, [
          { aql: part(aql, sales.text), places: [1] },
          { aql: part(aql, spend.text), places: [0], repeats: [] },
        ]),
      );
    asked.push(page_size);
    const records = partners.map((partner, at) => [
      partner,
      spend?.metric === "net_sales" ? "9" : String(at),
    ]);
    return Promise.resolve({
      ...answer,
      columns: ["column_0", spend?.alias ?? ""].map((name, at) => ({
        name,
        isMeasure: at > 0,
      })) as QueryAnswer["columns"],
      result: {
        fields: ["column_0", spend?.alias ?? ""],
        records: records.slice(0, page_size),
      },
      total_rows: records.length,
      next_cursor: (page_size ?? 100) < records.length ? "more" : null,
    });
  };
  const text = await createPageMarkdown(dependencies)(principal, {
    ...table,
    sections: [
      {
        blocks: [
          {
            table: {
              rows: "partners.id",
              dataset: "second",
              columns: [
                { dataset: "second", metric: "net_sales" },
                { dataset: "second", metric: "gross_sales" },
              ],
              sort: "gross_sales",
              direction: "desc",
            },
          },
        ],
      },
    ],
  });
  expect(asked).toEqual([1000, 1000]);
  const shown = [...text.matchAll(/\| (p-\d+) \| 9 \| (\d+) \|/gu)];
  expect(shown.map(([, partner]) => partner)).toEqual(
    partners.slice(70).reverse(),
  );
  // It links no CSV, which would hold one of the two metrics.
  expect(text).toContain("First 50 of 120 rows");
  expect(text).not.toContain(".csv");
});

it("writes a pivot's labels with one escape, and no value as its own label", async () => {
  const { markdown, dependencies } = reader();
  dependencies.queries.queryDataset = () =>
    Promise.resolve({
      result_id: "result",
      request_id: "request",
      total_rows: 2,
      next_cursor: null,
      columns: [],
      result: {
        fields: ["shipping_country_code", "product_category", "net_sales"],
        records: [
          ["A|B", "Retail", "4"],
          [null, "Retail", "1"],
        ],
      },
      has_more: false,
      timings: { steps: [], end_ms: 0 },
      sql_hash: "hash",
      link: null,
      link_target: { kind: "dataset", key: { name: "sales" } },
      warnings: [],
    });
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [
          {
            pivot: {
              rows: "dim_ecommerce_high_level__countries.shipping_country_code",
              columns: "dim_products_base__products.product_category",
              metrics: [ref],
            },
          },
        ],
      },
    ],
  });
  expect(text).toContain("| A\\|B | 4.00 |");
  expect(text).not.toContain("\\\\|");
  expect(text).toContain("| No value | 1.00 |");
});

it("writes a pivot's row, column and grand totals from their own queries", async () => {
  const { markdown, reads, dependencies } = reader();
  dependencies.queries.queryDataset = (as, input) => {
    reads.push({ principal: as, input });
    const fields = input.aql.includes(
      "product_category: dim_products_base__products",
    )
      ? input.aql.includes(
          "shipping_country_code: dim_ecommerce_high_level__countries",
        )
        ? ["shipping_country_code", "product_category", "net_sales"]
        : ["product_category", "net_sales"]
      : input.aql.includes(
            "shipping_country_code: dim_ecommerce_high_level__countries",
          )
        ? ["shipping_country_code", "net_sales"]
        : ["net_sales"];
    const records = {
      3: [["Denmark", "Retail", "6"]],
      2: input.aql.includes(
        "shipping_country_code: dim_ecommerce_high_level__countries",
      )
        ? [["Denmark", "7"]]
        : [["Retail", "8"]],
      1: [["9"]],
    }[fields.length] as unknown[][];
    return Promise.resolve({
      result_id: "result",
      request_id: "request",
      total_rows: records.length,
      next_cursor: null,
      columns: [],
      result: { fields, records: records as never },
      has_more: false,
      timings: { steps: [], end_ms: 0 },
      sql_hash: "hash",
      link: null,
      link_target: { kind: "dataset", key: { name: "sales" } },
      warnings: [],
    });
  };
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [
          {
            pivot: {
              rows: "dim_ecommerce_high_level__countries.shipping_country_code",
              columns: "dim_products_base__products.product_category",
              metrics: [ref],
              totals: true,
            },
          },
        ],
      },
    ],
  });
  expect(reads).toHaveLength(4);
  expect(text).toContain(
    [
      "| Shipping country code | Retail | Total |",
      "| --- | --- | --- |",
      "| Denmark | 6.00 | 7.00 |",
      "| Total | 8.00 | 9.00 |",
    ].join("\n"),
  );
});

it("writes a pivot's values and totals in the metric's format, under the field's own words", async () => {
  const { markdown, dependencies } = reader();
  dependencies.catalog.getMetric = () =>
    Promise.resolve({ ...detail, format: "€#,##0.00" });
  dependencies.queries.queryDataset = (_as, input) => {
    const fields = input.aql.includes(
      "product_category: dim_products_base__products",
    )
      ? input.aql.includes(
          "shipping_country_code: dim_ecommerce_high_level__countries",
        )
        ? ["shipping_country_code", "product_category", "net_sales"]
        : ["product_category", "net_sales"]
      : input.aql.includes(
            "shipping_country_code: dim_ecommerce_high_level__countries",
          )
        ? ["shipping_country_code", "net_sales"]
        : ["net_sales"];
    const records = {
      3: [["DK", "Retail", "1644.9157"]],
      2: input.aql.includes(
        "shipping_country_code: dim_ecommerce_high_level__countries",
      )
        ? [["DK", "2927.5000"]]
        : [["Retail", "1644.9157"]],
      1: [["2927.5000"]],
    }[fields.length] as unknown[][];
    return cutAnswer(fields, records, records.length);
  };
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [
          {
            pivot: {
              rows: "dim_ecommerce_high_level__countries.shipping_country_code",
              columns: "dim_products_base__products.product_category",
              metrics: [ref],
              totals: true,
            },
          },
        ],
      },
    ],
  });
  expect(text).toContain(
    [
      "| Shipping country code | Retail | Total |",
      "| --- | --- | --- |",
      "| DK | €1,644.92 | €2,927.50 |",
      "| Total | €1,644.92 | €2,927.50 |",
    ].join("\n"),
  );
  expect(text).not.toContain("1644.9157");
  expect(text).not.toContain("Totals cover every row");
});

it("writes a pivot's numbers in the project's locale", async () => {
  const { markdown, dependencies } = reader();
  dependencies.brand = { locale: "da-DK", currency: "DKK" };
  dependencies.catalog.getMetric = () =>
    Promise.resolve({ ...detail, format: "#,##0.00" });
  dependencies.queries.queryDataset = (_as, input) => {
    const fields = input.aql.includes(
      "product_category: dim_products_base__products",
    )
      ? ["shipping_country_code", "product_category", "net_sales"]
      : ["net_sales"];
    return cutAnswer(
      fields,
      fields.length === 3 ? [["DK", "Retail", "1644.9157"]] : [["1644.9157"]],
      1,
    );
  };
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [
          {
            pivot: {
              rows: "dim_ecommerce_high_level__countries.shipping_country_code",
              columns: "dim_products_base__products.product_category",
              metrics: [ref],
            },
          },
        ],
      },
    ],
  });
  expect(text).toContain("| DK | 1.644,92 |");
});

it("says a cut pivot's totals cover every row", async () => {
  const { markdown, dependencies } = reader();
  dependencies.queries.queryDataset = (_as, input) =>
    input.aql.includes("product_category: dim_products_base__products")
      ? input.aql.includes(
          "shipping_country_code: dim_ecommerce_high_level__countries",
        )
        ? cutAnswer(
            ["shipping_country_code", "product_category", "net_sales"],
            [
              ["Denmark", "Retail", "3"],
              ["Sweden", "Retail", "4"],
            ],
            9,
          )
        : cutAnswer(["product_category", "net_sales"], [["Retail", "9"]], 1)
      : input.aql.includes(
            "shipping_country_code: dim_ecommerce_high_level__countries",
          )
        ? cutAnswer(
            ["shipping_country_code", "net_sales"],
            [["Denmark", "3"]],
            1,
          )
        : cutAnswer(["net_sales"], [["9"]], 1);
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [
          {
            pivot: {
              rows: "dim_ecommerce_high_level__countries.shipping_country_code",
              columns: "dim_products_base__products.product_category",
              metrics: [ref],
              totals: true,
            },
          },
        ],
      },
    ],
  });
  expect(text).toContain("is left out. Totals cover every row and column.");
});

const cutAnswer = (fields: string[], records: unknown[][], total: number) =>
  Promise.resolve({
    result_id: "result",
    request_id: "request",
    total_rows: total,
    next_cursor: "more",
    columns: [],
    result: { fields, records: records as never },
    has_more: true,
    timings: { steps: [], end_ms: 0 },
    sql_hash: "hash",
    link: null,
    link_target: { kind: "dataset" as const, key: { name: "sales" } },
    warnings: [],
  });

it("leaves a cut pivot's last row out of the grid", async () => {
  const { markdown, dependencies } = reader();
  dependencies.queries.queryDataset = () =>
    cutAnswer(
      ["shipping_country_code", "product_category", "net_sales"],
      [
        ["Denmark", "Brand", "2"],
        ["Denmark", "Retail", "3"],
        ["Sweden", "Brand", "4"],
      ],
      9,
    );
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [
          {
            pivot: {
              rows: "dim_ecommerce_high_level__countries.shipping_country_code",
              columns: "dim_products_base__products.product_category",
              metrics: [ref],
            },
          },
        ],
      },
    ],
  });
  expect(text).toContain("| Denmark | 2.00 | 3.00 |");
  expect(text).not.toContain("Sweden");
  expect(text).toContain(
    "1 of 1 rows and 2 of 2 columns from the first 3 of 9 cells; the last row, which may be cut partway, is left out.",
  );
});

it("does not say a row was left out when a cut pivot has only one", async () => {
  const { markdown, dependencies } = reader();
  dependencies.queries.queryDataset = () =>
    cutAnswer(
      ["shipping_country_code", "product_category", "net_sales"],
      [
        ["Denmark", "Brand", "2"],
        ["Denmark", "Retail", "3"],
      ],
      9,
    );
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [
          {
            pivot: {
              rows: "dim_ecommerce_high_level__countries.shipping_country_code",
              columns: "dim_products_base__products.product_category",
              metrics: [ref],
            },
          },
        ],
      },
    ],
  });
  expect(text).toContain("| Denmark | 2.00 | 3.00 |");
  expect(text).toContain("from the first 2 of 9 cells.");
  expect(text).not.toContain("left out");
});

it("leaves a cut pivot's last row and its total out", async () => {
  const { markdown, dependencies } = reader();
  dependencies.queries.queryDataset = (_as, input) => {
    const both = input.aql.includes(
      "product_category: dim_products_base__products",
    );
    const byRow = input.aql.includes(
      "shipping_country_code: dim_ecommerce_high_level__countries",
    );
    if (both && byRow)
      return cutAnswer(
        ["shipping_country_code", "product_category", "net_sales"],
        [
          ["Denmark", "Retail", "3"],
          ["Sweden", "Retail", "4"],
        ],
        9,
      );
    if (byRow)
      return cutAnswer(
        ["shipping_country_code", "net_sales"],
        [
          ["Denmark", "30"],
          ["Sweden", "40"],
        ],
        2,
      );
    if (both)
      return cutAnswer(
        ["product_category", "net_sales"],
        [["Retail", "70"]],
        1,
      );
    return cutAnswer(["net_sales"], [["70"]], 1);
  };
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [
          {
            pivot: {
              rows: "dim_ecommerce_high_level__countries.shipping_country_code",
              columns: "dim_products_base__products.product_category",
              metrics: [ref],
              totals: true,
            },
          },
        ],
      },
    ],
  });
  expect(text).toContain("| Denmark | 3.00 | 30.00 |");
  expect(text).not.toContain("Sweden");
  expect(text).not.toContain("40");
  expect(text).toContain("| Total | 70.00 | 70.00 |");
  expect(text).toContain("which may be cut partway, is left out.");
});

it("writes a statement's section band, its bold bottom line and a rate in points", async () => {
  const { markdown, reads, dependencies } = reader();
  dependencies.catalog.getMetric = (_as, { name }) =>
    Promise.resolve({
      ...detail,
      name: name.split(".").at(-1) ?? name,
      format: name.endsWith("margin") ? "0.0%" : "0.00",
    });
  // Totals for the period, then for the comparison, then the month columns.
  const totals = [
    ["100", "60", "40", "0.4"],
    ["80", "50", "30", "0.375"],
  ];
  dependencies.queries.queryDataset = (as, input) => {
    reads.push({ principal: as, input });
    const columns = input.aql.includes("bucket");
    return Promise.resolve({
      result_id: "result",
      request_id: "request",
      total_rows: columns ? 0 : 1,
      next_cursor: null,
      columns: [],
      result: {
        fields: [
          ...(columns ? ["bucket"] : []),
          "value_0",
          "value_1",
          "value_2",
          "value_3",
        ],
        records: columns ? [] : [totals.shift() ?? []],
      },
      has_more: false,
      timings: { steps: [], end_ms: 0 },
      sql_hash: "hash",
      link: null,
      link_target: { kind: "dataset", key: { name: "sales" } },
      warnings: [],
    });
  };
  const line = (metric: string) => ({ dataset: "sales", metric });
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [
          {
            profit_and_loss: {
              lines: [
                { section: "Sales" },
                { metric: line("net_sales"), label: "Net sales", base: true },
                { metric: line("cogs"), label: "Cost of goods", sign: -1 },
                { metric: line("profit"), label: "Profit", total: true },
                { metric: line("margin"), label: "Margin", ratio: true },
                { section: "" },
              ],
            },
          },
        ],
      },
    ],
  });
  const rows = text.split("\n").filter((row) => row.startsWith("| "));
  expect(rows.slice(2).map((row) => row.split(" | ")[0])).toEqual([
    "| **Sales**",
    "| Net sales",
    "| Cost of goods",
    "| **Profit**",
    "| *Margin*",
  ]);
  // A rate has no share and its change is in points: 37.5% to 40.0%.
  expect(rows.at(-1)).toMatch(
    /\| \*Margin\* \|.*\| 40\.0% \| {2}\| \+2\.5 pp \|$/,
  );
  expect(rows.find((row) => row.startsWith("| **Profit**"))).toMatch(
    /\| 40\.00 \| 40\.0% \| 33\.3% \|$/,
  );
  // One dataset: its totals twice and its columns once.
  expect(reads).toHaveLength(3);
});

it("says no total of a statement before a day is complete, where a count of no days would read 0", async () => {
  const { markdown, dependencies } = reader();
  const { queryDataset } = dependencies.queries;
  dependencies.queries.queryDataset = async (as, input) => {
    const columns = input.aql.includes("bucket");
    return {
      ...(await queryDataset(as, input)),
      result: {
        fields: [...(columns ? ["bucket"] : []), "value_0", "value_1"],
        records: columns ? [] : [["0", null]],
      },
    };
  };
  const read = (period: string, today: string, through: string) =>
    markdown(
      principal,
      {
        ...page,
        days: { today, through },
        sections: [
          {
            blocks: [
              {
                profit_and_loss: {
                  compare: false,
                  lines: ["orders", "plan_orders"].map((metric) => ({
                    metric: { dataset: "sales", metric },
                    label: metric,
                  })),
                },
              },
            ],
          },
        ],
      },
      { period },
    );
  const row = (text: string) =>
    text.split("\n").find((line) => line.startsWith("| orders |"));
  const first = await read("today", "2026-12-01", "2026-11-30");
  expect(row(first)).toMatch(/^\| orders \|[ |]*$/u);
  expect(first).toContain("No complete day to compare with the plan yet.");
  // With a complete day, no orders is a number like any other.
  expect(row(await read("month_to_date", "2026-12-05", "2026-12-04"))).toMatch(
    /\| 0/u,
  );
});

/** A page read that plans `asks` and answers each as `answerOf` says. */
function sharedPageRead(
  asks: PageAsk[],
  answerOf: (ask: PageAsk) => QueryAnswer | "refused" | "unanswered" | "fails",
  start?: () => Promise<void>,
  /** The alerts blocks the read answers: their rules and line, refused without alerts. */
  alerts: { block: string; rules: string[]; alerts?: AlertAnswer[] }[] = [],
) {
  const calls: {
    started: { as: Principal; path: string; input: unknown }[];
    options?: PageReadOptions;
    signal?: AbortSignal;
    /** Whether the read was already stopped when it began to run. */
    stoppedAtRun?: boolean;
  } = { started: [] };
  const pageRead: Pick<PageRead, "start"> = {
    async start(as, path, input, _requestId, options) {
      calls.started.push({ as, path, input });
      calls.options = options;
      await start?.();
      return {
        plan: {
          queries: [],
          refused: [],
          opens: [],
          dated_sql: { kept: true },
        },
        requests: [],
        closedTrends: [],
        asks,
        alerts: alerts.map(({ block, rules }) => ({ block, rules })),
        async run(emit, signal) {
          calls.signal = signal;
          calls.stoppedAtRun = signal?.aborted;
          for (const ask of asks) {
            const answer = answerOf(ask);
            if (answer === "fails") throw new TypeError("The read broke.");
            if (answer === "unanswered") continue;
            await emit(
              answer === "refused"
                ? {
                    block: ask.block,
                    part: ask.part,
                    error: { status: 403, code: "forbidden", message: "No." },
                  }
                : { block: ask.block, part: ask.part, answer },
            );
          }
          for (const { block, alerts: answered } of alerts)
            await emit(
              answered === undefined
                ? {
                    block,
                    part: "alerts",
                    error: { status: 409, code: "conflict", message: "No." },
                  }
                : { block, part: "alerts", alerts: answered },
            );
          await emit({
            done: true,
            queries: asks.length,
            days: page.days,
            timings: [],
          });
        },
      };
    },
  };
  return { pageRead, calls };
}

const sharedPage: PageAnswer = {
  ...page,
  sections: [
    {
      title: "Figures",
      blocks: [
        { kpi_tiles: { metrics: [ref] } },
        { trend: { metrics: [ref] } },
      ],
    },
  ],
};

/** The queries a reader's Markdown sends on its own, and its text. */
async function ownQueries() {
  const { reads, markdown } = reader();
  const text = await markdown(principal, sharedPage, { country: "DK" }, "P-2");
  return { text, queries: reads.map((read) => read.input) };
}

/** Each query's answer as the reader's own query service gives it. */
const ownAnswers = (queries: QueryInput[]) => {
  const { dependencies } = reader();
  return Promise.all(
    queries.map((query) => dependencies.queries.queryDataset(principal, query)),
  );
};

/** A planned part for each query, as the read files a block's own query. */
const ownAsks = (queries: QueryInput[]): PageAsk[] =>
  queries.map((query, index) => ({
    kind: "own",
    block: "0.0",
    part: `part:${String(index)}`,
    priority: 0,
    dataset: query.dataset,
    aql: query.aql,
    input: query.input,
    ...(query.limit !== undefined && { limit: query.limit }),
    ...(query.page_size !== undefined && { page_size: query.page_size }),
  }));

it("takes every query the page read plans from the read, and writes the same text", async () => {
  const own = await ownQueries();
  // The read's answer to each part is the answer its query gets on its own.
  const resolved = await ownAnswers(own.queries);
  const shared = sharedPageRead(
    ownAsks(own.queries),
    (ask) => resolved[Number(ask.part.split(":")[1])] ?? "unanswered",
  );
  const { reads, dependencies } = reader();
  const text = await createPageMarkdown({
    ...dependencies,
    pageRead: shared.pageRead,
  })(principal, sharedPage, { country: "DK" }, "P-2");
  expect(own.queries.length).toBeGreaterThan(0);
  expect(reads).toEqual([]);
  expect(text).toBe(own.text);
  expect(shared.calls.started).toEqual([
    {
      as: principal,
      path: sharedPage.path,
      input: { filters: { country: "DK" }, parameter: "P-2" },
    },
  ]);
  // Once the Markdown is written, what the read still runs is stopped.
  expect(shared.calls.signal?.aborted).toBe(true);
});

it("sends its own query for a part the read refuses, leaves out or does not plan", async () => {
  const own = await ownQueries();
  const resolved = await ownAnswers(own.queries);
  // The first part is refused, the second never answered, the last not
  // planned at all; one planned query is one the Markdown never sends.
  const [unused] = ownAsks([
    {
      dataset: "sales",
      aql: "explore { measures { value: other } }",
      input: own.queries[0]?.input,
    },
  ]);
  if (unused === undefined) throw new Error("No unused ask");
  const planned = [
    ...ownAsks(own.queries).slice(0, -1),
    { ...unused, part: "part:unused" },
  ];
  const shared = sharedPageRead(planned, (ask) => {
    if (ask.part === "part:0") return "refused";
    if (ask.part === "part:1") return "unanswered";
    return resolved[Number(ask.part.split(":")[1])] ?? "unanswered";
  });
  const { reads, dependencies } = reader();
  const text = await createPageMarkdown({
    ...dependencies,
    pageRead: shared.pageRead,
  })(principal, sharedPage, { country: "DK" }, "P-2");
  expect(text).toBe(own.text);
  expect(reads.map((read) => read.input)).toEqual([
    own.queries[0],
    own.queries[1],
    own.queries.at(-1),
  ]);
});

it("takes a merged scalar from the read as the query its tile sends alone", async () => {
  const own = await ownQueries();
  const scalar = own.queries.find((query) =>
    query.aql.startsWith("explore { measures { value: net_sales }"),
  );
  if (scalar === undefined) throw new Error("The tile sends no scalar");
  const [, start, end] =
    /orders\.date >= @([0-9-]+), orders\.date <= @([0-9-]+)/u.exec(
      scalar.aql,
    ) ?? [];
  if (start === undefined || end === undefined)
    throw new Error("The scalar names no range");
  const answer = await reader().dependencies.queries.queryDataset(
    principal,
    scalar,
  );
  const shared = sharedPageRead(
    [
      {
        kind: "scalar",
        block: "0.0",
        part: "tile:0:current",
        priority: 0,
        dataset: scalar.dataset,
        date: "orders.date",
        metric: "net_sales",
        range: { start, end },
        input: scalar.input,
      },
    ],
    () => answer,
  );
  const { reads, dependencies } = reader();
  const text = await createPageMarkdown({
    ...dependencies,
    pageRead: shared.pageRead,
  })(principal, sharedPage, { country: "DK" }, "P-2");
  expect(text).toBe(own.text);
  expect(reads.map((read) => read.input)).not.toContainEqual(scalar);
  expect(reads).toHaveLength(own.queries.length - 1);
});

it("sends every query itself when the page read is refused as a whole", async () => {
  const own = await ownQueries();
  const shared = sharedPageRead(
    [],
    () => "unanswered",
    () => Promise.reject(new ServiceError(403, "forbidden", "No.")),
  );
  const { reads, dependencies } = reader();
  const text = await createPageMarkdown({
    ...dependencies,
    pageRead: shared.pageRead,
  })(principal, sharedPage, { country: "DK" }, "P-2");
  expect(text).toBe(own.text);
  expect(reads.map((read) => read.input)).toEqual(own.queries);
});

it("never starts the page read for an anonymous reader", async () => {
  const shared = sharedPageRead([], () => "unanswered");
  const { dependencies } = reader();
  await createPageMarkdown({ ...dependencies, pageRead: shared.pageRead })(
    { ...principal, kind: "anonymous", id: "anonymous" },
    sharedPage,
  );
  expect(shared.calls.started).toEqual([]);
});

it("writes a trend's series under the period and the metric's own name", async () => {
  const { dependencies } = reader();
  const answer = dependencies.queries.queryDataset;
  const text = await createPageMarkdown({
    ...dependencies,
    queries: {
      ...dependencies.queries,
      queryDataset: async (as, input, options) => ({
        ...(await answer(as, input, options)),
        result: { fields: ["bucket", "value"], records: [["2026-10", "1.5"]] },
      }),
    },
  })(principal, {
    ...page,
    sections: [{ title: "Trend", blocks: [{ trend: { metrics: [ref] } }] }],
  });
  expect(text).toContain(
    "| period | net_sales |\n| --- | --- |\n| 2026-10 | 1.5 |",
  );
  expect(text).not.toContain("bucket");
});

it("names a page read that fails and sends every query itself", async () => {
  const own = await ownQueries();
  const shared = sharedPageRead(ownAsks(own.queries), () => "fails");
  const warnings: unknown[][] = [];
  const { reads, dependencies } = reader();
  const text = await createPageMarkdown({
    ...dependencies,
    pageRead: shared.pageRead,
    logger: { warn: (...entry: unknown[]) => warnings.push(entry) },
  })(principal, sharedPage, { country: "DK" }, "P-2");
  expect(text).toBe(own.text);
  expect(reads.map((read) => read.input)).toEqual(own.queries);
  // The failure's kind, never its message or values.
  expect(warnings).toEqual([
    ["Markdown's page read failed; blocks query alone", { error: "TypeError" }],
  ]);
});

it("stops the page read with the reader's request", async () => {
  const request = new AbortController();
  // The reader leaves while the read starts, before the Markdown is written.
  const shared = sharedPageRead(
    [],
    () => "unanswered",
    () => {
      request.abort("reader left");
      return Promise.resolve();
    },
  );
  const { dependencies } = reader();
  await createPageMarkdown({ ...dependencies, pageRead: shared.pageRead })(
    principal,
    sharedPage,
    { country: "DK" },
    "P-2",
    { requestId: "request-1", responseSignal: request.signal },
  );
  // The Markdown stops the read only once written, after it ran, so a read
  // stopped before it ran was stopped by the reader's request.
  expect(shared.calls.stoppedAtRun).toBe(true);
});

it("asks the page read for figures only, storing just what it links as a CSV", async () => {
  const shared = sharedPageRead([], () => "unanswered");
  const { dependencies } = reader();
  const linked: PageAnswer = {
    ...sharedPage,
    sections: [
      {
        title: "Figures",
        blocks: [
          { kpi_tiles: { metrics: [ref] } },
          { table: { dataset: "sales", columns: "net_sales" } },
          { table: { dataset: "sales", columns: "net_sales", csv: false } },
        ],
      },
    ],
  };
  const markdown = createPageMarkdown({
    ...dependencies,
    pageRead: shared.pageRead,
  });
  await markdown(principal, linked).catch(() => undefined);
  const options = shared.calls.options;
  expect(options?.figuresOnly).toBe(true);
  const stores = (block: string) => options?.stores?.({ block, part: "table" });
  expect([stores("0.0"), stores("0.1"), stores("0.2")]).toEqual([
    false,
    true,
    false,
  ]);
  // A part the Markdown cannot place keeps its stored answer.
  expect(stores("9.9")).toBe(true);
  // A page without CSV links stores nothing.
  await markdown(principal, { ...linked, csv: false }).catch(() => undefined);
  expect(shared.calls.options?.stores?.({ block: "0.1", part: "table" })).toBe(
    false,
  );
});

it("asks a linked table's query again when the read's answer to it was not stored", async () => {
  const tablePage: PageAnswer = {
    ...page,
    sections: [
      {
        title: "Orders",
        blocks: [{ table: { rows: "orders.date", columns: [ref] } }],
      },
    ],
  };
  const { reads: ownReads, markdown } = reader();
  const ownText = await markdown(principal, tablePage);
  const own = ownReads.map((read) => read.input);
  expect(own.length).toBeGreaterThan(0);
  expect(ownText).toContain("CSV: /api/v1/query-results/result.csv");
  // The read answers the table's query unstored, as it does for a block
  // that links nothing and sends the same query.
  const unstored = (await ownAnswers(own)).map(
    (answer) => ({ ...answer, result_id: null }) as unknown as QueryAnswer,
  );
  const shared = sharedPageRead(
    ownAsks(own).map((ask) => ({ ...ask, block: "0.0" })),
    (ask) => unstored[Number(ask.part.split(":")[1])] ?? "unanswered",
  );
  const { reads, dependencies } = reader();
  const text = await createPageMarkdown({
    ...dependencies,
    pageRead: shared.pageRead,
  })(principal, tablePage);
  expect(text).toBe(ownText);
  expect(reads.map((read) => read.input)).toEqual(own);
});

it("takes an alerts block's rules from the read, and evaluates them itself when the read refused them or named others", async () => {
  const blocks: PageAnswer["sections"][number]["blocks"] = [
    { alerts: { rules: ["sales_down"] } },
    { alerts: { rules: ["sales_down", "orders_down"] } },
    { alerts: { rules: ["late_orders"] } },
    { alerts: { rules: ["hidden_here"], exports: ["pdf"] } },
  ];
  const alertsPage = { ...sharedPage, sections: [{ title: "Alerts", blocks }] };
  const own = reader();
  const ownText = await own.markdown(principal, alertsPage, { country: "DK" });
  const evaluated: (readonly string[])[] = [];
  const { dependencies } = reader();
  const answered = await dependencies.alerts.evaluate(principal, [
    "sales_down",
  ]);
  const shared = sharedPageRead([], () => "unanswered", undefined, [
    // The same rules: Markdown writes the read's answer.
    { block: "0.0", rules: ["sales_down"], alerts: answered },
    // Other rules than the block names: Markdown evaluates its own.
    { block: "0.1", rules: ["sales_down"], alerts: answered },
    // Refused: Markdown evaluates the block itself, as it would alone.
    { block: "0.2", rules: ["late_orders"] },
  ]);
  const text = await createPageMarkdown({
    ...dependencies,
    alerts: {
      evaluate: (as, rules) => {
        evaluated.push(rules);
        return dependencies.alerts.evaluate(as, rules);
      },
    },
    pageRead: shared.pageRead,
  })(principal, alertsPage, { country: "DK" });
  expect(text).toBe(ownText);
  expect(evaluated).toEqual([["sales_down", "orders_down"], ["late_orders"]]);
  // The read answers only the alerts blocks Markdown writes.
  expect(
    ["0.0", "0.3"].map((block) => shared.calls.options?.alerts?.(block)),
  ).toEqual([true, false]);
});

it("reads tiles with period: false over every date, with no change (#917)", async () => {
  const { markdown, reads } = reader();
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [
          {
            kpi_tiles: {
              period: false,
              metrics: ["net_sales", "orders"].map((metric) => ({
                ...ref,
                metric,
              })),
            },
          },
        ],
      },
    ],
  });
  expect(text).toContain("| Metric | Latest |");
  expect(text).not.toContain("| Change |");
  expect(reads.map(({ input }) => input.aql).sort()).toEqual([
    "explore { measures { value: net_sales } }",
    "explore { measures { value: orders } }",
  ]);
});

it("writes what a tile unfolds into as a table per dimension, and names a metric it does not split", async () => {
  const { markdown, reads, dependencies } = reader();
  const answered = dependencies.queries.queryDataset;
  dependencies.queries.queryDataset = async (as, query) => {
    if (!query.aql.includes("category:")) return answered(as, query);
    reads.push({ principal: as, input: query });
    return {
      result_id: "result",
      request_id: "request",
      total_rows: 2,
      next_cursor: null,
      columns: [],
      result: {
        fields: ["category", "value_0", "value_1"],
        records: [
          ["Denmark", "2.5", "9"],
          [null, "1", "9"],
        ],
      },
      has_more: false,
      timings: { steps: [], end_ms: 0 },
      sql_hash: "hash",
      link: null,
      link_target: { kind: "dataset", key: { name: "sales" } },
      warnings: [
        {
          code: "breakdown_not_applied",
          field: "countries.country",
          metric: "sales.orders",
          suggestion: "",
        },
      ],
    };
  };
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [
          {
            kpi_tiles: {
              title: "Scale",
              metrics: ["net_sales", "orders"].map((metric) => ({
                ...ref,
                metric,
                breakdown: { by: "countries.country", order: [] },
              })),
            },
          },
        ],
      },
    ],
  });
  expect(
    reads.filter((read) => read.input.aql.includes("category:")),
  ).toHaveLength(1);
  expect(text).toContain("### Scale\n\n| Metric | Value | Change |");
  expect(text).toContain(
    [
      "#### By country",
      "",
      "| Country | net_sales |",
      "| --- | --- |",
      "| Denmark | 2.50 |",
    ].join("\n"),
  );
  expect(text).toContain("orders is not split by country.");
});

it.each([
  [
    "refused",
    "The breakdown by country is not available to you.",
    () => Promise.reject(Object.assign(new Error("masked"), { status: 403 })),
  ],
  [
    "cut",
    "There are more than 1,000 values of country, so the breakdown by it is left out.",
    (answer: object) => Promise.resolve({ ...answer, has_more: true }),
  ],
] as const)(
  "keeps the tiles' own numbers when their breakdown is %s",
  async (_, note, reply) => {
    const { markdown, dependencies } = reader();
    const answered = dependencies.queries.queryDataset;
    dependencies.queries.queryDataset = async (as, query) => {
      const answer = await answered(as, query);
      return query.aql.includes("category:")
        ? (reply(answer) as Promise<typeof answer>)
        : answer;
    };
    const text = await markdown(principal, {
      ...page,
      sections: [
        {
          blocks: [
            {
              kpi_tiles: {
                metrics: [
                  { ...ref, breakdown: { by: "countries.country", order: [] } },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(text).toContain("| Metric | Value | Change |");
    expect(text).toContain(note);
  },
);

it("opens on a dimension filter's default and reads every value once it is cleared", async () => {
  const opens: PageAnswer = {
    ...page,
    parameter: null,
    filter_definitions: page.filter_definitions?.map((filter) =>
      filter.name === "country" ? { ...filter, default: "DK" } : filter,
    ),
    sections: [
      {
        title: "Sales",
        blocks: [
          {
            kpi_tiles: { metrics: [{ dataset: "sales", metric: "net_sales" }] },
          },
        ],
      },
    ],
  };
  const country = { field: "partners.country", operator: "is", values: ["DK"] };
  const filtersOf = async (filters: Record<string, string | string[]>) => {
    const { reads, markdown } = reader();
    const text = await markdown(principal, opens, filters);
    expect(reads.length).toBeGreaterThan(0);
    return { text, filters: reads.map(({ input }) => input.input?.filters) };
  };
  const opened = await filtersOf({});
  expect(opened.text).toContain("country: DK.");
  for (const filters of opened.filters) expect(filters).toEqual([country]);
  for (const cleared of ["", []]) {
    const all = await filtersOf({ country: cleared });
    expect(all.text).not.toContain("country:");
    for (const filters of all.filters) expect(filters ?? []).toEqual([]);
  }
});

describe("a figure limited by where", () => {
  const limited = {
    ...ref,
    label: "Web sales",
    where: [{ field: "orders.channel", label: "Channel", values: ["web"] }],
  };
  const measure = "net_sales | where(orders.channel == 'web')";
  const named = "Web sales (net_sales, filtered to Channel: Web)";
  const write = async (
    block: PageAnswer["sections"][number]["blocks"][number],
    records: QueryAnswer["result"],
  ) => {
    const { dependencies, reads } = reader();
    const answer = dependencies.queries.queryDataset;
    const text = await createPageMarkdown({
      ...dependencies,
      queries: {
        ...dependencies.queries,
        queryDataset: async (as, input, options) => ({
          ...(await answer(as, input, options)),
          result: records,
        }),
      },
    })(principal, {
      ...page,
      parameter: null,
      sections: [{ blocks: [block] }],
    });
    const asked = reads.map(({ input }) => input.aql);
    // Masking knows each text as the metric under that filter.
    for (const { input } of reads)
      expect(
        [...filteredMetrics(input.aql, input.input).values()].map(
          ({ metric }) => metric,
        ),
        input.aql,
      ).toEqual(input.aql.includes(measure) ? ["net_sales"] : []);
    return { text, asked };
  };

  it("reads a tile's own filter and names it beside the whole metric", async () => {
    const { text, asked } = await write(
      { kpi_tiles: { metrics: [ref, limited] } },
      { fields: ["value"], records: [["7"]] },
    );
    expect(text).toContain("| net_sales | 7 |");
    expect(text).toContain(`| ${named} | 7 |`);
    expect(asked.filter((aql) => aql.includes(measure))).toHaveLength(
      asked.length / 2,
    );
  });

  it("reads a trend's filter and names it in its heading", async () => {
    const { text, asked } = await write(
      { trend: { metrics: [limited], compare: false } },
      { fields: ["bucket", "value"], records: [["2026-10", "1.5"]] },
    );
    expect(text).toContain(
      "### Web sales (sales.net_sales, filtered to Channel: Web) (Current)",
    );
    expect(text).toContain("| period | Web sales |");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(`value: ${measure}`);
  });

  it("uses a plain figure's label without moving the sorted measure", async () => {
    const { text, asked } = await write(
      {
        table: {
          rows: "orders.date",
          dataset: "sales",
          columns: [
            { ...ref, label: "Sales | net" },
            { ...ref, metric: "orders" },
          ],
          sort: "orders",
        },
      },
      {
        fields: ["column_0", "column_1", "column_2"],
        records: [["d1", "10", "4"]],
      },
    );
    expect(asked[0]).toContain(
      "measures { column_1: net_sales, column_2: orders }",
    );
    expect(asked[0]).toContain("sorts { column_2 desc }");
    expect(text).toContain("| Date | Sales \\| net (net_sales) | orders |");
  });

  it("keeps two columns of one metric apart, and sorts by the limited one's label", async () => {
    const { text, asked } = await write(
      {
        table: {
          rows: "orders.date",
          dataset: "sales",
          columns: [ref, limited],
          sort: "Web sales",
        },
      },
      {
        fields: ["column_0", "column_1", "column_2"],
        records: [["d1", "10", "4"]],
      },
    );
    // The sorted measure first: anfra orders by the first of one metric's.
    expect(asked[0]).toContain(
      `measures { column_2: ${measure}, column_1: net_sales }`,
    );
    expect(asked[0]).toContain("sorts { column_2 desc }");
    expect(text).toContain(`| Date | net_sales | ${named} |`);
    expect(text).toContain("| D1 | 10 | 4 |");
  });
});

it("writes a value's name in a pivot, and the stored value once for an agent's filter", async () => {
  const { markdown, dependencies } = reader();
  dependencies.queries.queryDataset = () =>
    cutAnswer(
      ["country", "category", "net_sales"],
      [
        ["DK", "gift_card", "4"],
        ["DK", "running_shoes", "2"],
      ],
      2,
    );
  const text = await markdown(principal, {
    ...page,
    value_names: {
      "products.category": { names: { gift_card: "Gifts & Cards" } },
    },
    sections: [
      {
        blocks: [
          {
            pivot: {
              rows: "countries.country",
              columns: "products.category",
              metrics: [ref],
            },
          },
        ],
      },
    ],
  });
  expect(text).toContain(
    "| Country | Gifts & Cards | Running Shoes |\n| --- | --- | --- |\n| DK | 4.00 | 2.00 |",
  );
  expect(text).toContain(
    "- `products.category`: Gifts & Cards is `gift_card`, Running Shoes is `running_shoes`",
  );
  expect(text).not.toContain("`countries.country`");
});

it("says what a shown value means under its own heading, for the values the page showed", async () => {
  const { markdown, dependencies } = reader();
  dependencies.queries.queryDataset = () =>
    cutAnswer(
      ["country", "category", "net_sales"],
      [
        ["DK", "gift_card", "4"],
        ["DK", "tv", "2"],
      ],
      2,
    );
  const text = await markdown(principal, {
    ...page,
    value_names: {
      "products.category": {
        names: { gift_card: "Gifts & Cards" },
        descriptions: {
          gift_card: "A card that buys anything in the shop.",
          tv: "Any screen, counted in [[net_sales]].",
          unseen: "Never shown on this page.",
        },
      },
    },
    sections: [
      {
        blocks: [
          {
            pivot: {
              rows: "countries.country",
              columns: "products.category",
              metrics: [ref],
            },
          },
        ],
      },
    ],
  });
  expect(text).toContain("## What values mean");
  expect(text).toContain(
    "- `products.category` Gifts & Cards (`gift_card`): A card that buys anything in the shop.",
  );
  expect(text).toContain(
    "- `products.category` Tv (`tv`): Any screen, counted in Net sales.",
  );
  expect(text).not.toContain("[[");
  expect(text).not.toContain("Never shown");
  expect(text).toContain(
    "- `products.category`: Gifts & Cards is `gift_card`, Tv is `tv`",
  );
});

it("lists no stored value of a block that was refused", async () => {
  const { markdown, dependencies } = reader();
  dependencies.queries.queryDataset = () =>
    Promise.reject(notFound("dataset_not_found"));
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        blocks: [
          {
            trend: {
              metrics: [
                {
                  ...ref,
                  label: "Web sales",
                  where: [
                    {
                      field: "orders.channel",
                      label: "Channel",
                      values: ["paid_search"],
                    },
                  ],
                },
              ],
              compare: false,
            },
          },
        ],
      },
    ],
  });
  expect(text).not.toContain("paid_search");
  expect(text).not.toContain("Stored values");
});

it.each(["masked", "refused"])(
  "omits the waterfall residual when a scalar is %s",
  async (condition) => {
    const { dependencies } = reader();
    const base = dependencies.queries.queryDataset;
    const markdown = createPageMarkdown({
      ...dependencies,
      queries: {
        ...dependencies.queries,
        queryDataset: async (...args) => {
          const answer = await base(...args);
          if (!args[1].aql.includes("units_sold")) return answer;
          if (condition === "refused")
            throw new ServiceError(403, "forbidden", "Withheld");
          return {
            ...answer,
            masked_fields: [{ field: "value", tag: "sensitive", mask: "null" }],
          };
        },
      },
    });
    const text = await markdown(principal, {
      ...page,
      sections: [
        {
          blocks: [
            {
              waterfall: {
                count: ref,
                compare: false,
                rest: "Unexplained balance",
                steps: [
                  {
                    terms: [{ dataset: "sales", metric: "units_sold" }],
                    label: "Sold",
                    sign: -1,
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(text).toContain("| Sold |");
    expect(text).not.toContain("Unexplained balance");
    expect(text).not.toContain("-123");
    expect(text).not.toContain("| Change |");
  },
);

it.each(["dashboard", "guide"] as const)(
  "writes signed waterfall movements for both page periods on a %s",
  async (kind) => {
    const { markdown, reads, dependencies } = reader();
    dependencies.catalog.getMetric = (_as, { name }) =>
      Promise.resolve({
        ...detail,
        name: name.split(".").at(-1) ?? name,
        format: name.endsWith("units_sold") ? "0.00" : "0",
      });
    const text = await markdown(
      principal,
      {
        ...page,
        kind,
        sections: [
          {
            blocks: [
              {
                waterfall: {
                  count: ref,
                  label: "Stock",
                  steps: [
                    {
                      terms: [{ dataset: "sales", metric: "units_sold" }],
                      label: "Sold",
                      sign: -1,
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
      { country: ["DK"] },
      "P-2",
    );
    expect(text).toContain("| Sold | -123.45 | -123.45 | 0.0% |");
    expect(text).toContain("2026-09-01 to 2026-09-30");
    expect(text).toContain("sales.units_sold");
    expect(reads).toHaveLength(6);
    for (const { input } of reads)
      expect(input.input?.filters).toContainEqual({
        field: "partners.partner_id",
        operator: "is",
        values: ["P-2"],
      });
  },
);

it("heads each data block with its title, its questions under it, above its hint and figures", async () => {
  const { markdown } = reader();
  const asked = (section: string, name: string, text: string) => ({
    section,
    name,
    origin: section === "known_gaps" ? ("project" as const) : ("core" as const),
    text,
  });
  const text = await markdown(principal, {
    ...page,
    sections: [
      {
        title: "Sales",
        blocks: [
          {
            kpi_tiles: {
              title: "Scale",
              metrics: [ref],
              hint: "Before VAT.",
              about: [
                [
                  asked("question", "Question", "Are we *growing*?"),
                  asked("decision", "Decision", "Where to spend."),
                ],
                [asked("known_gaps", "Known gaps", "No marketplaces.")],
              ],
            },
          },
          {
            trend: {
              title: "Sales by week",
              metrics: [ref],
              about: [[asked("question", "Question", "When do we sell?")]],
            },
          },
          { kpi_tiles: { metrics: [ref] } },
        ],
      },
    ],
  });
  expect(text).toContain(
    [
      "### Scale",
      "",
      "- Are we \\*growing\\*?",
      "  - Decision: Where to spend.",
      "- Known gaps: No marketplaces.",
      "",
      "> Before VAT.",
      "",
      "| Metric |",
    ].join("\n"),
  );
  // What the block held under headings of its own stands one level down.
  expect(text).toContain(
    "### Sales by week\n\n- When do we sell?\n\n#### sales.net_sales (Current)",
  );
  expect(text.match(/^### /gmu)).toHaveLength(2);
  expect(text.match(/^### Scale$/gmu)).toHaveLength(1);
});

it("writes the number with today so far, and a change of the complete days that says to which", async () => {
  const { markdown, dependencies } = reader();
  const { queryDataset } = dependencies.queries;
  // One order a day, two on each day of the month before.
  dependencies.queries.queryDataset = async (as, input) => {
    const answer = await queryDataset(as, input);
    const [start = "", end = ""] = input.aql.match(/\d{4}-\d{2}-\d{2}/gu) ?? [];
    const days = (Date.parse(end) - Date.parse(start)) / 86_400_000 + 1;
    const value = String(start.startsWith("2026-11") ? days : days * 2);
    return { ...answer, result: { fields: ["value"], records: [[value]] } };
  };
  const text = await markdown(
    principal,
    {
      ...page,
      days: { today: "2026-11-25", through: "2026-11-24" },
      sections: [
        {
          title: "Details",
          blocks: [
            {
              kpi_tiles: {
                metrics: [{ metric: "net_sales", dataset: "sales" }],
              },
            },
          ],
        },
      ],
    },
    { period: "month_to_date" },
  );
  expect(text).toMatch(/\| 25 \| -50% to 2026-11-24 \|/u);
});

it("ends a plan and its actual on the last complete day, and says which", async () => {
  const { markdown, dependencies } = reader();
  const { queryDataset } = dependencies.queries;
  const sent: string[] = [];
  dependencies.queries.queryDataset = async (as, input) => {
    sent.push(input.aql);
    const answer = await queryDataset(as, input);
    return { ...answer, result: { fields: ["value"], records: [["7"]] } };
  };
  const metrics = [
    "net_sales",
    "plan_net_sales",
    "plan_variance_of_net_sales",
  ].map((metric) => ({ metric, dataset: "sales" }));
  const read = (today: string, through: string, period = "month_to_date") => {
    sent.length = 0;
    return markdown(
      principal,
      {
        ...page,
        days: { today, through },
        sections: [
          {
            title: "Details",
            blocks: [
              { kpi_tiles: { metrics } },
              { trend: { metrics, grain: "month", compare: false } },
            ],
          },
        ],
      },
      { period },
    );
  };
  const running = await read("2026-11-25", "2026-11-24");
  expect(running.match(/\(to 2026-11-24\) \| 7 \|/gu)).toHaveLength(3);
  expect(running.match(/\(Current, 2026-11-01 to 2026-11-24\)/gu)).toHaveLength(
    3,
  );
  expect(running).toContain(
    "These numbers end on 2026-11-24, the last complete day of their sources.",
  );
  expect(sent.join()).not.toContain("@2026-11-25");
  // A month that is over says nothing, and its numbers are of all its days.
  const over = await read("2026-12-01", "2026-11-30", "last_month");
  expect(over).not.toMatch(/to 2026-11-30\)|last complete day of their/u);
  expect(sent.join()).toContain("@2026-11-30");
  // Today alone has nothing to compare yet.
  const first = await read("2026-12-01", "2026-11-30", "today");
  expect(first).toContain("No complete day to compare with the plan yet.");
  expect(first).toMatch(/\(no complete day yet\)/u);
  // A month to date on its first day is the month before, with its whole plan.
  const back = await read("2026-12-01", "2026-11-30");
  expect(back).not.toMatch(
    /no complete day yet\)|last complete day of their/iu,
  );
  expect(sent.join()).toContain("@2026-11-30");
  expect(sent.join()).not.toContain("@2026-12-01");
});

it("says which month a month to date covers on its first day, and why", async () => {
  const { markdown } = reader();
  const read = (today: string, through: string, period: string) =>
    markdown(
      principal,
      {
        ...page,
        days: { today, through },
        sections: [
          {
            blocks: [
              {
                kpi_tiles: {
                  metrics: [{ metric: "net_sales", dataset: "sales" }],
                },
              },
            ],
          },
        ],
      },
      { period },
    );
  const words = "January has no complete day yet, so this is December.";
  expect(await read("2027-01-01", "2026-12-31", "month_to_date")).toContain(
    `Period: 2026-12-01 to 2026-12-31. ${words} Compare: `,
  );
  for (const [today, through, period] of [
    ["2027-01-02", "2027-01-01", "month_to_date"],
    ["2027-01-01", "2026-12-31", "last_month"],
    ["2027-01-01", "2026-12-31", "today"],
  ] as const)
    expect(await read(today, through, period)).not.toContain("so this is");
});
