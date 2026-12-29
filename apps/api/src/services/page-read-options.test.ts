import { describe, expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import {
  createPageRead,
  PAGE_READ_HEAD_START,
  PAGE_READ_LANES,
  PAGE_READ_STORING_LANES,
  type PageReadCatalog,
  type PageReadLine,
  type PageReadOptions,
} from "./page-read.js";
import { MeasuresApart } from "./apart-answer.js";
import type { PageAnswer } from "./pages.js";
import { measuresApart, type QueryAnswer, type QueryService } from "./query.js";
import type { RateLimiter } from "./rate-limit.js";

// What the Markdown export asks of the screen's page read: no spark series,
// and a stored answer only for the parts it links as a CSV.

const DATE = "orders.date";
const MARKET = "markets.market";
const SALES = { dataset: "sales", metric: "net_sales" };
const ORDERS = { dataset: "sales", metric: "orders" };
const reader = {
  kind: "person",
  id: "reader-1",
  roles: ["admin"],
  via: "mcp",
} as unknown as Principal;

const sections: PageAnswer["sections"] = [
  {
    title: "Figures",
    blocks: [
      { kpi_tiles: { metrics: [SALES, ORDERS], sparkline: true } },
      { trend: { metrics: [SALES] } },
      // The same figure again, so its scalars merge with the first tiles'.
      { kpi_tiles: { metrics: [SALES] } },
    ],
  },
];

const schema = {
  models: [
    {
      name: "orders",
      fields: [{ name: "id", primary_key: true }, { name: "channel" }],
    },
  ],
  dimensions: [],
} as unknown as Awaited<ReturnType<PageReadCatalog["tableSchema"]>>;
const listed = (name: string) => ({
  name,
  dataset: "sales",
  tier: null,
  tags: [],
});
const tree = {
  datasets: [{ name: "sales" }],
  domains: [
    { name: "shop.sales", metrics: ["net_sales", "orders"].map(listed) },
  ],
} as unknown as Awaited<ReturnType<PageReadCatalog["catalogTree"]>>;

/** An answer with one row whose columns are the query's own aliases. */
function answerTo(aql: string): QueryAnswer {
  const fields = [...aql.matchAll(/(\w+):\s/gu)].map((match) => match[1] ?? "");
  return {
    result: { fields, records: [fields.map(() => "1")] },
    columns: fields.map((name) => ({ name })),
    total_rows: 1,
    result_id: "result-1",
  } as unknown as QueryAnswer;
}

/** A read over fakes that records which query service answered each query. */
function read(
  principal: Principal = reader,
  calendar: {
    semanticSourceDigest?: string;
    fixedCalendarSource?: boolean;
    rowRules?: () => { field: string; attribute: string }[];
  } = {},
  more: Pick<
    QueryService,
    "fieldsMissed" | "measureGroups" | "metricWithholding"
  > = {},
  page: Partial<Pick<PageAnswer, "days" | "sections" | "filters">> = {},
  answers: (aql: string) => QueryAnswer = answerTo,
) {
  const sent: {
    stored: boolean;
    aql: string;
    background?: boolean;
    writers?: unknown;
  }[] = [];
  const described: string[] = [];
  // How many queries were in the query service at once.
  const lanes = { running: 0, most: 0 };
  const held = async <T>(answer: T) => {
    lanes.running += 1;
    lanes.most = Math.max(lanes.most, lanes.running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    lanes.running -= 1;
    return answer;
  };
  const limiter = {
    take: () => Promise.resolve({ allowed: true }),
    peek: () => Promise.resolve({ allowed: true }),
  } as unknown as RateLimiter;
  const queries: Pick<
    QueryService,
    | "queryDataset"
    | "queryPageDataset"
    | "weekStarts"
    | "fieldsMissed"
    | "measureGroups"
    | "metricWithholding"
  > = {
    ...more,
    weekStarts: "monday",
    queryDataset: (_principal, input, options) => {
      sent.push({
        stored: true,
        aql: input.aql,
        background: options?.publishInBackground,
        writers: options?.resultWriters,
      });
      return held(undefined).then(() => answers(input.aql));
    },
    queryPageDataset: (_principal, input) => {
      sent.push({ stored: false, aql: input.aql });
      return held(undefined).then(() => ({
        ...answers(input.aql),
        result_id: null,
      }));
    },
  };
  const pageRead = createPageRead({
    pages: {
      getPage: () =>
        Promise.resolve({
          days: { today: "2026-11-24", through: "2026-11-23" },
          sections,
          filter_definitions: [
            { name: "period", kind: "period", default: "last_month" },
            { name: "compare", kind: "compare", default: "prior_period" },
            { name: "market", kind: "dimension", dimension: MARKET },
          ],
          filters: ["period", "compare", "market"],
          parameter: null,
          areas: [],
          ...page,
        }),
    },
    catalog: {
      forPrincipal: () => ({
        getMetric: () => Promise.resolve({ values: { date: DATE } }),
        pageMetricDescriptors: (_, names) =>
          Promise.resolve(
            Object.fromEntries(
              names.map((name) => [name, { values: { date: DATE } }]),
            ),
          ),
        catalogTree: () => Promise.resolve(tree),
        tableSchema: (_, { name }) => {
          described.push(name);
          return Promise.resolve(schema);
        },
      }),
    },
    queries,
    datasets: { rowRules: () => [], ...calendar },
    limiter,
  });
  return {
    sent,
    described,
    lanes,
    async run(options?: PageReadOptions, chosen: Record<string, string> = {}) {
      const listed = page.filters ?? ["period", "compare", "market"];
      const started = await pageRead.start(
        principal,
        "sales/overview",
        {
          // A page refuses a filter it does not list.
          filters: Object.fromEntries(
            Object.entries({ market: ["DK"], ...chosen }).filter(([name]) =>
              listed.includes(name),
            ),
          ),
        },
        "request-1",
        options,
      );
      const lines: PageReadLine[] = [];
      await started.run((line) => {
        lines.push(line);
      });
      const parts = lines.flatMap((line) =>
        "block" in line ? [`${line.block} ${line.part}`] : [],
      );
      return { started, lines, parts: parts.sort() };
    },
  };
}

const spark = (part: string) => /:(?:spark|previous_spark)$/u.test(part);

describe("figuresOnly", () => {
  it("plans no spark and reads every other part as it reads without it", async () => {
    const whole = read();
    const all = await whole.run();
    const figures = read();
    const some = await figures.run({ figuresOnly: true });
    expect(all.parts.some(spark)).toBe(true);
    expect(some.parts).toEqual(all.parts.filter((part) => !spark(part)));
    expect(some.started.asks.some((ask) => spark(ask.part))).toBe(false);
    // The same answers to the same parts, and the queries sent, minus the
    // spark series alone.
    const answers = (lines: PageReadLine[]) =>
      lines
        .flatMap((line) =>
          "block" in line && !spark(line.part) ? [JSON.stringify(line)] : [],
        )
        .sort();
    expect(answers(some.lines)).toEqual(answers(all.lines));
    const sparkAql = new Set(
      all.started.asks.flatMap((ask) =>
        ask.kind === "own" && spark(ask.part) ? [ask.aql] : [],
      ),
    );
    expect(figures.sent.map((query) => query.aql).sort()).toEqual(
      whole.sent
        .map((query) => query.aql)
        .filter((aql) => !sparkAql.has(aql))
        .sort(),
    );
  });
});

describe("unapplied", () => {
  const missing = {
    fieldsMissed: (
      _reader: unknown,
      _dataset: string,
      metrics: readonly string[],
    ) =>
      Promise.resolve(
        metrics.map((metric) => ({
          metric,
          field: MARKET,
          named: true,
          hidden: false,
        })),
      ),
  };

  it("ends the read with the figures a filter misses", async () => {
    const { lines } = await read(reader, {}, missing).run();
    expect(lines.at(-1)).toMatchObject({
      done: true,
      unapplied: [
        ["0.0", "net_sales"],
        ["0.0", "orders"],
        ["0.1", "net_sales"],
        ["0.2", "net_sales"],
      ].map(([block, metric]) => ({
        block,
        metric,
        dataset: "sales",
        field: MARKET,
        kind: "filter",
        filter: "market",
      })),
    });
  });

  it("says nothing when every figure follows, or when the check fails", async () => {
    for (const fieldsMissed of [
      () => Promise.resolve([]),
      () => Promise.reject(new Error("anfra is away")),
    ]) {
      const { lines } = await read(reader, {}, { fieldsMissed }).run();
      expect(lines.at(-1)).toMatchObject({ done: true });
      expect(lines.at(-1)).not.toHaveProperty("unapplied");
    }
  });
});

describe("a page at its limit", () => {
  // Under a row rule each period is a query of its own: two for the tiles and
  // two for each trend.
  type Blocks = PageAnswer["sections"][number]["blocks"];
  const trends = (
    length: number,
    trend: Blocks[number][string] = { metrics: [SALES] },
  ) => Array.from({ length }, () => ({ trend }));
  const page = (
    blocks: Blocks,
    late?: Record<string, string>,
    { ruled = true, ...more }: { ruled?: boolean; filters?: string[] } = {},
  ) =>
    read(
      reader,
      {
        rowRules: () => (ruled ? [{ field: MARKET, attribute: "market" }] : []),
      },
      {},
      {
        ...more,
        days: {
          today: "2026-11-24",
          through: "2026-11-23",
          ...(late && { late }),
        },
        sections: [{ title: "Figures", blocks }],
      },
    );
  const open = (count: number, late?: Record<string, string>) =>
    page([{ kpi_tiles: { metrics: [SALES, ORDERS] } }, ...trends(count)], late);
  const running = { period: "month_to_date" };

  it("opens for a period that is running and for a source that is behind", async () => {
    const onTime = open(19);
    await onTime.run(undefined, running);
    // The tiles' complete days are one more than its 40.
    expect(onTime.sent).toHaveLength(41);
    // The late tile ends on a day of its own, twice.
    const late = open(19, { "sales.orders": "2026-11-20" });
    await late.run(undefined, running);
    expect(late.sent).toHaveLength(43);
  });

  it("opens with a late source behind a waterfall, a guide's list and a trend by month", async () => {
    const late = { "sales.orders": "2026-11-20" };
    const waterfall = {
      waterfall: { count: ORDERS, steps: [{ label: "New", terms: [ORDERS] }] },
    };
    const pages: [
      string,
      (late?: Record<string, string>) => ReturnType<typeof read>,
      string,
    ][] = [
      [
        "waterfall",
        (late) =>
          page(
            [{ kpi_tiles: { metrics: [SALES] } }, waterfall, ...trends(17)],
            late,
          ),
        "month_to_date",
      ],
      [
        "guide",
        (late) =>
          page([{ metrics: { area: "shop" } }, ...trends(19)], late, {
            filters: [],
          }),
        "month_to_date",
      ],
      [
        "month",
        (late) =>
          page(
            trends(30, { metrics: [ORDERS], grain: "month", window: 24 }),
            late && { "sales.orders": "2026-10-20" },
            { ruled: false },
          ),
        "last_month",
      ],
    ];
    const sent: Record<string, number[]> = {};
    for (const [name, open, period] of pages) {
      const onTime = open();
      await onTime.run(undefined, { period });
      const behind = open(late);
      await behind.run(undefined, { period });
      sent[name] = [onTime.sent.length, behind.sent.length];
    }
    expect(sent).toEqual({
      waterfall: [42, 44],
      guide: [40, 42],
      // A line and its comparison share a query only while both end on a whole month.
      month: [30, 60],
    });
  });

  it("is refused past it, whatever its sources do", async () => {
    for (const late of [undefined, { "sales.orders": "2026-11-20" }])
      await expect(
        open(20, late).run(undefined, running),
      ).rejects.toMatchObject({ code: "page.too_many_queries", value: 42 });
  });
});

describe("a source that is behind", () => {
  it("has the page planned twice and each lookup made once", async () => {
    const asked: string[] = [];
    for (const late of [undefined, { "sales.orders": "2026-11-20" }]) {
      asked.length = 0;
      const reading = read(
        reader,
        {},
        {
          metricWithholding: () => ({
            withheld: (_, metric) => {
              asked.push(metric);
              return Promise.resolve(null);
            },
            record: () => Promise.resolve(),
            adopt: () => undefined,
          }),
        },
        {
          days: {
            today: "2026-11-24",
            through: "2026-11-23",
            ...(late && { late }),
          },
          sections: [
            {
              title: "Figures",
              blocks: [
                { kpi_tiles: { metrics: [SALES] } },
                {
                  table: {
                    rows: "orders.channel",
                    dataset: "sales",
                    columns: [{ ...ORDERS, change: "percent" }],
                  },
                },
              ],
            },
          ],
        },
      );
      await reading.run(undefined, { period: "month_to_date" });
      expect(reading.described).toEqual(["sales"]);
      expect(asked.sort()).toEqual(["net_sales", "orders"]);
    }
  });
});

describe("measures kept apart", () => {
  /** The metrics each merged query of figures holds. */
  const measured = (sent: { aql: string }[]) =>
    sent
      .filter(({ aql }) => !aql.includes("dimensions"))
      .map(({ aql }) =>
        [
          ...new Set(
            [...aql.matchAll(/(?:m\d+|value): (net_sales|orders)\b/gu)].map(
              ([, metric = ""]) => metric,
            ),
          ),
        ].sort(),
      )
      .sort();

  it("reads figures together only where the query service says so", async () => {
    const together = read();
    await together.run();
    expect(measured(together.sent)).toStrictEqual([["net_sales", "orders"]]);

    const fields: (readonly string[])[] = [];
    const split = read(
      reader,
      {},
      {
        measureGroups: () =>
          Promise.resolve((measures, narrowed) => {
            fields.push(narrowed);
            // A measure is a metric under one of the page's windows.
            return ["net_sales", "orders"]
              .map((metric) => measures.filter((each) => each.includes(metric)))
              .filter((group) => group.length > 0);
          }),
      },
    );
    await split.run();
    expect(measured(split.sent)).toStrictEqual([["net_sales"], ["orders"]]);
    expect(fields.every((names) => names.includes(DATE))).toBe(true);
  });

  it("keeps a figure's complete days with its number and comparison on either side of the split", async () => {
    const split = read(
      reader,
      {},
      {
        measureGroups: () =>
          Promise.resolve((measures) =>
            ["net_sales", "orders"]
              .map((metric) => measures.filter((each) => each.includes(metric)))
              .filter((group) => group.length > 0),
          ),
      },
    );
    const { parts } = await split.run(undefined, { period: "month_to_date" });
    expect(measured(split.sent)).toStrictEqual([["net_sales"], ["orders"]]);
    // Today is 24 November, and 23 November the last complete day.
    for (const { aql } of split.sent.filter(
      ({ aql }) => !aql.includes("dimensions"),
    ))
      for (const [start, end] of [
        ["2026-11-01", "2026-11-24"],
        ["2026-11-01", "2026-11-23"],
        ["2026-10-01", "2026-10-23"],
      ])
        expect(aql).toContain(
          `where(${DATE} >= @${start ?? ""}, ${DATE} <= @${end ?? ""})`,
        );
    expect(parts).toEqual(
      expect.arrayContaining(["0.0 tile:0:whole", "0.0 tile:1:whole"]),
    );
  });

  it("leaves them together when the lookup fails: the query service decides again", async () => {
    const reading = read(
      reader,
      {},
      { measureGroups: () => Promise.reject(new Error("anfra is away")) },
    );
    await reading.run();
    expect(measured(reading.sent)).toStrictEqual([["net_sales", "orders"]]);
  });
});

describe("a table whose measures one query answers wrong", () => {
  const both = /measures \{ (\w+: net_sales), (\w+: orders) \}/u;
  const page = {
    sections: [
      {
        title: "Orders",
        blocks: [
          {
            table: {
              rows: "orders.channel",
              dataset: "sales",
              columns: [SALES, ORDERS],
            },
          },
        ],
      },
    ],
  };
  /** Refuses the two together, and answers each with a channel of its own. */
  const apart = (more: Partial<QueryAnswer> = {}) => {
    const reading = read(reader, {}, {}, page, (aql) => {
      const found = both.exec(aql);
      if (found)
        throw measuresApart([[found[1] ?? ""], [found[2] ?? ""]], {}, aql);
      const fields = [...aql.matchAll(/(\w+):\s/gu)].map(
        (match) => match[1] ?? "",
      );
      return {
        result: {
          fields,
          records: [[aql.includes(": orders ") ? "app" : "web", "1"]],
        },
        columns: fields.map((name, at) => ({ name, isMeasure: at > 0 })),
        has_more: false,
        next_cursor: null,
        warnings: [],
        ...more,
      } as unknown as QueryAnswer;
    });
    return reading;
  };

  it("asks for each apart and answers the table whole", async () => {
    const reading = apart();
    const { lines } = await reading.run();
    expect(reading.sent).toHaveLength(3);
    expect(reading.sent.filter(({ aql }) => both.test(aql))).toHaveLength(1);
    const [part] = lines.filter((line) => "block" in line);
    if (!part || !("answer" in part)) throw new Error("The table was refused");
    // Each channel stands once, and no CSV link names half the table.
    expect(part.answer.result.records).toEqual([
      ["app", null, "1"],
      ["web", "1", null],
    ]);
    expect(part.answer).toMatchObject({ result_id: null, joined: true });
    expect(part.answer.table_layout?.key).toBe("orders.channel");
    expect(lines.at(-1)).toMatchObject({ done: true });
  });

  it("asks for no part once the splits pass what one read may run", async () => {
    const reading = read(reader, {}, {}, page, (aql) => {
      throw new MeasuresApart(
        "Not together.",
        {},
        // With the query itself, one more than the 120 of a page.
        Array.from({ length: 121 }, () => ({ aql, places: [0] })),
      );
    });
    const { lines } = await reading.run();
    expect(lines.find((line) => "block" in line)).toMatchObject({
      error: { code: "page.too_many_queries" },
    });
    expect(reading.sent).toHaveLength(1);
  });

  it("shows the refusal where the rows cannot be matched for sure", async () => {
    const { lines } = await apart({
      masked_fields: [{ field: "channel", tag: "pii", mask: "last4" }],
    }).run();
    expect(lines.find((line) => "block" in line)).toMatchObject({
      error: { code: "measures_not_together" },
    });
  });
});

it("asks an export's bridge whole or not at all, since its grant is for the whole query", async () => {
  const range = { start: "2026-10-01", end: "2026-10-31" };
  const reading = read(
    {
      ...reader,
      page_export: {
        id: "export-1",
        catalog_datasets: ["sales"],
        query_datasets: ["sales"],
        row_scopes: {},
        alert_sources: {},
        record_sources: {},
        alert_rules: [],
        reference_date: "2026-11-15",
        format: "pdf",
        conditions: [
          {
            dataset: "sales",
            condition: "orders.date >= @2026-10-10",
            waterfall: [
              { date: DATE, range, metrics: ["net_sales", "orders"] },
            ],
          },
          { dataset: "sales", condition: "orders.date <= @2026-10-20" },
        ],
        filters: [{ field: MARKET, operator: "is", values: ["DK"] }],
      },
    },
    {},
    {},
    {
      sections: [
        {
          title: "Bridge",
          blocks: [
            {
              waterfall: {
                count: ORDERS,
                steps: [
                  { label: "New", terms: [SALES] },
                  { label: "Lost", terms: [ORDERS] },
                ],
              },
            },
          ],
        },
      ],
    },
    (aql) => {
      const measures =
        /measures \{ (.*?) \}/u.exec(aql)?.[1]?.split(", ") ?? [];
      if (measures.length < 2) return answerTo(aql);
      throw measuresApart(
        measures.map((measure) => [measure]),
        {},
        aql,
      );
    },
  );
  const { lines } = await reading.run(undefined, { compare: "none" });
  // A part of the query is not the granted one, so the export's own days
  // would narrow it: the block shows the refusal instead of those figures.
  expect(
    lines.flatMap((line) =>
      "block" in line &&
      "error" in line &&
      line.error.code === "measures_not_together"
        ? [line.part]
        : [],
    ),
  ).toEqual(["waterfall:current:0:0", "waterfall:current:1:0"]);
  expect(
    reading.sent.filter(({ aql }) => aql.includes(range.start)),
  ).toHaveLength(1);
});

describe("stores", () => {
  it("stores only the queries whose parts are kept", async () => {
    const reading = read();
    await reading.run({
      figuresOnly: true,
      stores: ({ block }) => block === "0.1",
    });
    const trend = reading.sent.filter((query) => query.aql.includes("bucket"));
    const tiles = reading.sent.filter((query) => !query.aql.includes("bucket"));
    expect(trend.length).toBeGreaterThan(0);
    expect(tiles.length).toBeGreaterThan(0);
    expect(trend.every((query) => query.stored)).toBe(true);
    expect(tiles.every((query) => !query.stored)).toBe(true);
  });

  it("says in the plan when dated SQL is not kept, and how to make it so", async () => {
    const { started } = await read().run();
    expect(started.plan.dated_sql).toMatchObject({
      kept: false,
      code: "semantic.sql_not_kept",
    });
    expect(started.plan.dated_sql.suggestion).toContain("mb check");
    expect(
      started.plan.queries.every((query) => query.sql_kept === "undated_only"),
    ).toBe(true);
    const fixed = await read(reader, {
      semanticSourceDigest: "a".repeat(64),
      fixedCalendarSource: true,
    }).run();
    expect(fixed.started.plan.dated_sql).toEqual({ kept: true });
    expect(fixed.started.plan.queries.length).toBeGreaterThan(0);
    expect(
      fixed.started.plan.queries.every(
        (query) => query.sql_kept !== "undated_only",
      ),
    ).toBe(true);
  });

  it("stores a merged query when any one of its parts is kept", async () => {
    const reading = read();
    const { started } = await reading.run({
      figuresOnly: true,
      stores: ({ block }) => block === "0.2",
    });
    const merged = started.plan.queries.filter((query) =>
      query.parts.some((part) => part.block === "0.2"),
    );
    expect(
      merged.some((query) => query.parts.some((part) => part.block === "0.0")),
    ).toBe(true);
    const kept = new Set(merged.map((query) => query.aql));
    expect(
      reading.sent.filter((query) => kept.has(query.aql)).length,
    ).toBeGreaterThan(0);
    for (const query of reading.sent)
      expect(query.stored).toBe(kept.has(query.aql));
  });

  it("lets every stored answer publish in the background, within the read's writer slots", async () => {
    const reading = read();
    await reading.run();
    const stored = reading.sent.filter((query) => query.stored);
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.every((query) => query.background === true)).toBe(true);
    // One set of slots for the whole read, not one per query.
    expect(stored[0]?.writers).toBeDefined();
    expect(new Set(stored.map((query) => query.writers)).size).toBe(1);
  });

  it("stores every answer for a reader that names no stores", async () => {
    const reading = read();
    await reading.run({ figuresOnly: true });
    expect(reading.sent.every((query) => query.stored)).toBe(true);
  });

  it("stores every answer of an export, whatever it keeps", async () => {
    const reading = read({
      ...reader,
      page_export: {
        id: "export-1",
        catalog_datasets: ["sales"],
        query_datasets: ["sales"],
        row_scopes: {},
        alert_sources: {},
        record_sources: {},
        alert_rules: [],
        reference_date: "2026-11-15",
        format: "pdf",
        conditions: [],
        filters: [],
      },
    });
    await reading.run({ stores: () => false });
    expect(reading.sent.length).toBeGreaterThan(0);
    expect(reading.sent.every((query) => query.stored)).toBe(true);
  });
});

describe("lanes", () => {
  // A stored answer holds one of the api's few result connections until it
  // finishes, so a read that stores any answer runs no more queries at once
  // than the read's anfra gate lets through.
  it("runs a read that stores answers on the gate's lanes and one that stores none wider", async () => {
    const stored = read();
    await stored.run();
    const inline = read();
    await inline.run({ stores: () => false });
    expect(stored.sent.length).toBe(inline.sent.length);
    expect(stored.sent.length).toBeGreaterThan(PAGE_READ_STORING_LANES);
    expect(stored.lanes.most).toBe(PAGE_READ_STORING_LANES);
    // PAGE_READ_HEAD_START until the first query settles, then up to
    // PAGE_READ_LANES; how many overlap after the head start depends on when
    // each settles.
    expect(inline.lanes.most).toBeGreaterThan(PAGE_READ_HEAD_START);
    expect(inline.lanes.most).toBeLessThanOrEqual(PAGE_READ_LANES);
  });
});
