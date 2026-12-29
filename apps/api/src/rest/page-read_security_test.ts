import { clockDays } from "../services/clock-days.js";
import { eachRun } from "../../test/engine-runs.js";
import { DEFAULT_UI } from "../services/ui.js";
import {
  type AuditEvent,
  type AuditLog,
  AuditUnavailable,
  recordEach,
} from "../audit/audit-log.js";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { Server } from "node:http";
import { serve } from "@hono/node-server";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { alertFixture, NOW, RULE } from "../../test/alerts-fixture.js";
import {
  fixtureSemanticDigest,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";
import { person } from "../../test/catalog-fixture.js";
import { logger } from "../../test/log-sink.js";
import { createLogger, type Logger } from "../log.js";
import {
  authorizer,
  BASE,
  from,
  migrator,
  pool,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import { anonymousMayReach, anonymousPrincipal } from "../access/anonymous.js";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createApp } from "../app.js";
import { ANONYMOUS_LIMITS } from "../config.js";
import { createAnonymousLimits } from "../http/anonymous-limits.js";
import { streamedQueryResponse } from "../http/query-response.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import type { SemanticEngine } from "../semantic/engine.js";
import {
  entitiesAql,
  scalarAql,
  tableRowsFilter,
  tableTotalQuery,
} from "@metrics-book/charts/page-queries";
import { createQueryAdmission } from "../semantic/query-admission.js";
import { verifyRowPlan } from "../semantic/row-plan.js";
import { clearerThan } from "../services/clear-evidence.js";
import { maskingKey, tagPolicy } from "../services/masking.js";
import { createEntityLookup } from "../services/entity-lookup.js";
import { createHiddenNumbers } from "../services/hidden-numbers.js";
import { createPins, createTargetResolver } from "../services/pins.js";
import type { AlertService } from "../services/alerts.js";
import {
  type CompiledSql,
  compiledSqlCache,
} from "../services/compiled-sql.js";
import { sharedCompiledSql } from "../services/compiled-sql-store.js";
import {
  ALERTS_PART,
  createPageRead,
  type PagePartLine,
  type PageReadLine,
  refusalOf,
} from "../services/page-read.js";
import {
  createOpenedPages,
  OPENED_WITHIN_SECONDS,
  PREFETCH_HEADER,
  prefetching,
} from "../services/page-prefetch.js";
import { createPageMarkdown } from "../services/page-markdown.js";
import { createPageService } from "../services/pages.js";
import { createSaved } from "../services/saved.js";
import { createQueryResultStore } from "../services/query-results-store.js";
import { createQueryService, type DatasetCatalog } from "../services/query.js";
import {
  BROWSER_READ_RATE_LIMIT,
  createRateLimiter,
  PREFETCH_BELOW,
  type RateLimiter,
} from "../services/rate-limit.js";
import { ServiceError } from "../services/service-error.js";
import type { RowJoin, RowRule } from "../services/row-scope.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";

// Each page read's send rule as its route hands it over, read once the
// route answers: the real withQueryResponse still runs every request.
const sendRules = vi.hoisted(
  () => [] as { status: number; limited: boolean }[],
);
// A named type: semgrep cannot parse typeof import() as a type argument.
type QueryResponse = typeof import("../http/query-response.js");
vi.mock("../http/query-response.js", async (importOriginal) => {
  const real = await importOriginal<QueryResponse>();
  return {
    ...real,
    withQueryResponse: async (
      ...args: Parameters<typeof real.withQueryResponse>
    ) => {
      const response = await real.withQueryResponse(...args);
      sendRules.push({
        status: response.status,
        limited: args[3]?.shouldLimitSend?.() ?? true,
      });
      return response;
    },
  };
});

// POST /api/v1/pages/{path}/read (docs/specs/2026-12-02-page-query-planner.md,
// D1), on real Postgres, Cerbos and anfra: the route checks its own
// credential and decides the page as reading it does, for an anonymous
// visitor, a person and a service account. Every planned query is decided
// and audited on its own, linked to the read; a row-ruled dataset's queries
// stay plain filtered selects the row-plan proof accepts; a merged query's
// masking is decided per reader as each part's own query's is, a merged
// series' windows included.

const SALES = {
  dataset: "ecommerce_sales",
  metric: "total_net_sales_excl_vat",
};
const COGS = {
  dataset: "ecommerce_profit",
  metric: "total_cost_of_goods_sold_excl_vat",
};
const GROSS = {
  dataset: "ecommerce_sales",
  metric: "total_gross_sales_excl_vat",
};
const METRIC = `metric:${SALES.dataset}.${SALES.metric}`;
// A filter on it reaches no metric but those that count returns.
const REASON = "fct_orders_base__returns.return_reason";
const COUNTRY_FIELD = "fct_orders_base__orders.shipping_country_code";
const page = (
  path: string,
  audience: PageCatalog["pages"][number]["audience"],
  metrics: { dataset: string; metric: string }[],
): PageCatalog["pages"][number] => ({
  path,
  title: path,
  subtitle: "",
  parent: null,
  subpages: [],
  tab: path,
  kind: "dashboard",
  layout_definition: STANDARD_LAYOUT,
  audience,
  parameter: null,
  dimension: null,
  filters: ["period", "compare"],
  exports: [],
  csv: false,
  sections: [{ blocks: [{ kpi_tiles: { metrics } }] }],
});
// A guide that reads no data: prose that links a metric, then the naming
// block, as the template's guide to metric names has them.
const NAMING_GUIDE: PageCatalog["pages"][number] = {
  ...page("guides/reading-a-metric-name", "everyone", []),
  kind: "guide",
  filters: [],
  sections: [
    {
      title: "A name is a sentence",
      blocks: [
        {
          prose: {
            text: "Read [[total_net_sales_excl_vat]].",
            metrics: [SALES],
          },
        },
        { naming: {} },
      ],
    },
  ],
};
// A pivot of net sales by channel and customer; `customer` is the column the
// pii tag masks in the tests below.
const ORDERS = "fct_orders_base__orders";
const CUSTOMER = `${ORDERS}.customer_id`;
const pivotPage = (
  path: string,
  rows: string,
  columns = `${ORDERS}.channel`,
): PageCatalog["pages"][number] => ({
  ...page(path, "everyone", [SALES]),
  sections: [
    {
      blocks: [
        {
          pivot: {
            rows,
            columns,
            metrics: [SALES],
            totals: true,
          },
        },
      ],
    },
  ],
});
// Net sales beside net sales limited to two customers, on each block that takes
// a figure; `customer` is the column the pii tag masks.
const LIMITED = {
  ...SALES,
  label: "Key account sales",
  where: [{ field: CUSTOMER, label: "Customer", values: ["c_1", "c_2"] }],
};
const LIMITED_PAGE: PageCatalog["pages"][number] = {
  ...page("sales/limited", "everyone", []),
  sections: [
    {
      blocks: [
        { kpi_tiles: { metrics: [SALES, LIMITED] } },
        {
          table: {
            rows: COUNTRY_FIELD,
            columns: [SALES, LIMITED],
            sort: LIMITED.label,
            totals: true,
          },
        },
      ],
    },
    { title: "Key accounts", blocks: [{ trend: { metrics: [LIMITED] } }] },
  ],
};
// The same trend first, so a reader who may not have it sees the tiles at 0.0.
const LIMITED_FIRST: PageCatalog["pages"][number] = {
  ...page("sales/limited-first", "everyone", []),
  sections: [
    {
      blocks: [
        { trend: { metrics: [LIMITED] } },
        { kpi_tiles: { metrics: [LIMITED, SALES], title: "All sales" } },
        { trend: { metrics: [SALES] } },
      ],
    },
  ],
};
// Gross sales, whose plain select the row-plan proof accepts, beside gross
// sales of one channel.
const WEB_GROSS = {
  ...GROSS,
  label: "Web gross sales",
  where: [{ field: `${ORDERS}.channel`, label: "Channel", values: ["web"] }],
};
const GROSS_LIMITED: PageCatalog["pages"][number] = {
  ...page("sales/gross-limited", "everyone", []),
  sections: [
    {
      blocks: [
        { kpi_tiles: { metrics: [WEB_GROSS, GROSS] } },
        { trend: { metrics: [WEB_GROSS, GROSS] } },
        {
          table: {
            rows: COUNTRY_FIELD,
            columns: [GROSS, WEB_GROSS],
            sort: WEB_GROSS.label,
          },
        },
      ],
    },
  ],
};
// Gross sales of one channel first on each block, the whole metric beside it
// in the tiles and the table, and the table's Total row.
const DIRECT_GROSS = {
  ...GROSS,
  label: "Direct gross sales",
  where: [{ field: `${ORDERS}.channel`, label: "Channel", values: ["direct"] }],
};
const DIRECT_PAGE: PageCatalog["pages"][number] = {
  ...page("sales/direct", "everyone", []),
  filters: ["period", "compare", "country"],
  exports: ["pdf"],
  sections: [
    {
      blocks: [
        { kpi_tiles: { metrics: [DIRECT_GROSS, GROSS] } },
        { trend: { metrics: [DIRECT_GROSS] } },
        {
          table: {
            rows: COUNTRY_FIELD,
            columns: [GROSS, DIRECT_GROSS],
            totals: true,
          },
        },
      ],
    },
  ],
};
// Gross sales by country with a Total of the shown rows: the read plans the
// rows alone, and the browser asks for the total once it has their keys.
const ROWS_TOTAL: PageCatalog["pages"][number] = {
  ...page("sales/rows-total", "everyone", []),
  sections: [
    {
      blocks: [
        { table: { rows: COUNTRY_FIELD, columns: [GROSS], totals: "rows" } },
      ],
    },
  ],
};
// Gross sales first beside net sales on every kind of block that reads them
// together: a reader who may not aggregate gross sales still gets the rest.
const COUNTRY_ROWS =
  "dim_ecommerce_high_level__countries.shipping_country_code";
const MIXED: PageCatalog["pages"][number] = {
  ...page("sales/mixed", "everyone", []),
  sections: [
    {
      blocks: [
        { kpi_tiles: { metrics: [GROSS, SALES] } },
        {
          table: { rows: COUNTRY_FIELD, columns: [GROSS, SALES], totals: true },
        },
        {
          pivot: {
            rows: COUNTRY_FIELD,
            columns: `${ORDERS}.channel`,
            metrics: [GROSS, SALES],
          },
        },
        {
          profit_and_loss: {
            lines: [{ metric: GROSS }, { metric: SALES }],
          },
        },
        // Nothing but the withheld metric, over rows on and beside the orders.
        { table: { rows: COUNTRY_FIELD, columns: [GROSS] } },
        {
          table: {
            rows: COUNTRY_ROWS,
            columns: [GROSS],
          },
        },
      ],
    },
  ],
};
// An entity page for one market, finance's, with a tab open to everyone:
// the tab is read for the same market and decided with its parent.
const MARKET = "markets/[market]";
const MARKET_GROSS = `${MARKET}/gross`;
const BY_MARKET = {
  parameter: "market",
  dimension: COUNTRY_FIELD,
} as const;
const pages: PageCatalog = {
  shell: {
    groups: [
      {
        name: "Sales",
        pages: [
          "sales/overview",
          "sales/trend",
          "sales/weekly",
          "sales/gross",
          "sales/gross-trend",
          "sales/gross-country",
          "sales/year-trend",
          "sales/long",
          "sales/drawn-pivots",
          "sales/pivot",
          "sales/pivot_customers",
          "sales/pivot_by_customer",
          "sales/limited",
          "sales/limited-first",
          "sales/gross-limited",
          "sales/direct",
          "sales/alerts",
        ],
      },
      { name: "Finance", pages: ["finance/costs", "finance/margin"] },
      { name: "Metrics Book", book: true, pages: [NAMING_GUIDE.path] },
    ],
    filters: [
      { name: "period", kind: "period", default: "last_30_days" },
      { name: "compare", kind: "compare", default: "prior_year" },
      { name: "country", kind: "dimension", dimension: COUNTRY_FIELD },
      { name: "reason", kind: "dimension", dimension: REASON },
    ],
    exports: [],
    csv: false,
  },
  pages: [
    page("sales/overview", "everyone", [SALES]),
    {
      ...page("sales/weekly", "everyone", [SALES]),
      filters: [],
      sections: [
        { blocks: [{ kpi_tiles: { metrics: [SALES], sparkline: true } }] },
      ],
    },
    // A trend and its prior year: windows no day bucket can share.
    {
      ...page("sales/trend", "everyone", [SALES]),
      sections: [{ blocks: [{ trend: { metrics: [SALES] } }] }],
    },
    {
      ...page("sales/gross-trend", "everyone", [GROSS]),
      sections: [{ blocks: [{ trend: { metrics: [GROSS] } }] }],
    },
    // Thirteen months against a year earlier: windows that share one whole
    // month, which lies wholly inside both.
    {
      ...page("sales/year-trend", "everyone", [SALES]),
      sections: [
        {
          blocks: [{ trend: { metrics: [SALES], grain: "month", window: 13 } }],
        },
      ],
    },
    page("sales/gross", "everyone", [GROSS]),
    ROWS_TOTAL,
    MIXED,
    {
      ...page("sales/gross-country", "everyone", [GROSS]),
      filters: ["period", "compare", "country"],
      exports: ["pdf"],
    },
    // Reads nothing until one country is chosen.
    {
      ...page("sales/one-country", "everyone", [GROSS]),
      filters: ["period", "compare", "country"],
      filter_options: { country: { needed: "one", datasets: [GROSS.dataset] } },
    },
    { ...page("countries/[market]", "everyone", [GROSS]), ...BY_MARKET },
    page("finance/costs", ["finance_viewer"], [COGS]),
    // Two datasets, the second's block after three of the first, so a read
    // of it pays two batches and the second's query waits for a lane.
    {
      ...page("finance/margin", ["finance_viewer"], []),
      sections: [
        {
          blocks: [
            { kpi_tiles: { metrics: [SALES] } },
            { trend: { metrics: [SALES] } },
            { trend: { metrics: [SALES], grain: "month", window: 13 } },
            { kpi_tiles: { metrics: [COGS] } },
          ],
        },
      ],
    },
    // Two datasets: a read of it runs two batches.
    page("finance/mix", ["finance_viewer"], [SALES, COGS]),
    NAMING_GUIDE,
    {
      ...page("sales/drawn-pivots", "everyone", []),
      sections: [
        {
          blocks: [
            {
              pivot: {
                rows: COUNTRY_FIELD,
                columns: `${ORDERS}.channel`,
                metrics: [SALES],
              },
            },
            {
              pivot: {
                rows: COUNTRY_FIELD,
                columns: `${ORDERS}.channel`,
                metrics: [SALES],
                draw: "countries",
              },
            },
          ],
        },
      ],
    },
    pivotPage("sales/pivot", `${ORDERS}.shipping_country_code`),
    pivotPage(
      "sales/pivot_customers",
      CUSTOMER,
      `${ORDERS}.shipping_country_code`,
    ),
    // The masked customer runs across the columns, not down the rows.
    pivotPage(
      "sales/pivot_by_customer",
      `${ORDERS}.shipping_country_code`,
      CUSTOMER,
    ),
    LIMITED_PAGE,
    LIMITED_FIRST,
    GROSS_LIMITED,
    DIRECT_PAGE,
    {
      ...page(MARKET, ["finance_viewer"], [SALES]),
      ...BY_MARKET,
      subpages: [MARKET_GROSS],
      tab: "Overview",
    },
    {
      ...page(MARKET_GROSS, "everyone", [SALES]),
      ...BY_MARKET,
      parent: MARKET,
      tab: "Gross",
    },
    // Costs, which only finance may read, follow neither the reason filter nor
    // the reason rows.
    {
      ...page("sales/unfollowed", "everyone", []),
      filters: ["reason"],
      exports: ["markdown"],
      sections: [
        {
          blocks: [
            { kpi_tiles: { metrics: [COGS], period: false } },
            { table: { rows: REASON, columns: [COGS], period: false } },
          ],
        },
      ],
    },
    // Five tile blocks: the first screen's four merge into one query and the
    // fifth runs on its own after them.
    {
      ...page("sales/long", "everyone", [SALES]),
      sections: Array.from({ length: 5 }, () => ({
        blocks: [{ kpi_tiles: { metrics: [SALES] } }],
      })),
    },
  ],
  actions: [],
  record_types: [],
  connections: [],
  alert_rules: [],
};
// Fifteen sparklines and as many trends as fill a page to a number of queries:
// the tiles' numbers are two, on the first screen and below it, and each
// comparison line merges into its sparkline or trend.
const SPARKLINES = 15;
const pageOf = (
  path: string,
  queries: number,
): PageCatalog["pages"][number] => ({
  ...page(path, "everyone", []),
  exports: ["pdf"],
  sections: [
    {
      blocks: [
        ...Array.from({ length: SPARKLINES }, () => ({
          kpi_tiles: { metrics: [SALES], sparkline: true },
        })),
        ...Array.from({ length: queries - SPARKLINES - 2 }, () => ({
          trend: { metrics: [SALES] },
        })),
      ],
    },
  ],
});
pages.pages.push(
  pageOf("sales/sparklines", 31),
  pageOf("sales/sparklines-over", 41),
);
// An alerts block alone: the net sales rule everyone's datasets carry, the
// restricted rule on finance's, and a rule no project declares.
const ALERT_RULES = [RULE.name, "restricted", "no_such_rule"];
pages.pages.push(
  {
    ...page("sales/alerts", "everyone", []),
    sections: [{ blocks: [{ alerts: { rules: ALERT_RULES } }] }],
  },
  // Twenty rules, forty alert queries, fill a read's cap: the next block's
  // one rule is past it.
  {
    ...page("sales/many-alerts", "everyone", []),
    sections: [
      {
        blocks: [
          {
            alerts: {
              rules: [
                RULE.name,
                ...Array.from(
                  { length: 19 },
                  (_, at) => `undeclared_${String(at)}`,
                ),
              ],
            },
          },
          { alerts: { rules: [RULE.name] } },
        ],
      },
    ],
  },
);
// One market's page whose tiles have no number for it and do not apply to it:
// net sales, gross sales, and net sales by a field a policy tag may mask.
const APPLIES = "applies/[market]";
const nowhere = (
  metric: typeof SALES,
  label: string,
  field = COUNTRY_FIELD,
) => ({
  ...metric,
  label,
  where: [{ field: COUNTRY_FIELD, label: "Country", values: ["ZZ"] }],
  applies_when: { field, values: ["none-such"], source: SALES.dataset },
});
pages.pages.push({
  ...page(APPLIES, "everyone", []),
  ...BY_MARKET,
  exports: ["markdown"],
  header: { dataset: SALES.dataset, facts: [] },
  sections: [
    {
      blocks: [
        { kpi_tiles: { metrics: [nowhere(SALES, "Parking income"), SALES] } },
        { kpi_tiles: { metrics: [nowhere(GROSS, "Secret income")] } },
        {
          kpi_tiles: {
            metrics: [nowhere(SALES, "Web income", `${ORDERS}.channel`)],
          },
        },
      ],
    },
  ],
});
// The same tile, open to everyone, where the header reads a dataset only finance may.
const APPLIES_CLOSED = "applies-closed/[market]";
const CLOSED_FIELD = "fct_orders_base__orders.channel";
pages.pages.push({
  ...page(APPLIES_CLOSED, "everyone", []),
  ...BY_MARKET,
  header: { dataset: COGS.dataset, facts: [] },
  sections: [
    {
      blocks: [
        {
          kpi_tiles: {
            metrics: [
              {
                ...SALES,
                applies_when: {
                  field: CLOSED_FIELD,
                  values: ["closed-value"],
                  source: COGS.dataset,
                },
              },
            ],
          },
        },
      ],
    },
  ],
});
/** The tokens a principal has drawn from one rate bucket, in every window. */
const inBucket = async (who: Principal, bucket: string) =>
  Number(
    (
      await pool.query<{ count: number }>(
        "select coalesce(sum(count),0)::int as count from query_rate where principal_kind=$1 and principal_id=$2 and bucket=$3",
        [who.kind, who.id, bucket],
      )
    ).rows[0]?.count,
  );
/** A person signed in through a browser session. */
const inBrowser = (roles: string[]): Principal => ({
  ...person(roles),
  via: "browser",
  client_id: null,
  connection: { kind: "session", id: randomUUID() },
});
const COUNTRY: RowRule = {
  field: COUNTRY_FIELD,
  attribute: "markets",
  table: "marts.fct_orders_base__orders",
  column: "shipping_country_code",
};
const JOINS: RowJoin[] = [
  {
    from_table: "marts.fct_orders_base__order_lines",
    from_column: "order_id",
    to_table: "marts.fct_orders_base__orders",
    to_column: "order_id",
  },
];
// A sum over a fin column runs, and its value reaches the reader masked.
const masking = (aggregates: "allowed" | "count_only") =>
  new Map([
    [
      "fin",
      tagPolicy("fin", "Confidential figures.", {
        mask: "sha256_number",
        aggregates,
      }),
    ],
  ]);
let policies = masking("allowed");

let fixture: Awaited<ReturnType<typeof alertFixture>>;
let engine: SemanticEngine;
beforeAll(async () => {
  fixture = await alertFixture();
  engine = (await warmAnfraFixture()).engine;
  // Gross sales is one sum over order lines joined to the orders that carry
  // the country rule, so the row-plan proof accepts its plain select.
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) select $1,'metric','semantic',$2,dataset,datasets,jsonb_set(attrs,'{values,date}',to_jsonb($3::text)) from catalog_node where id=$4 on conflict (id) do nothing",
    [
      `metric:${GROSS.dataset}.${GROSS.metric}`,
      GROSS.metric,
      "fct_orders_base__orders.order_created_date",
      METRIC,
    ],
  );
}, 180_000);
afterEach(async () => {
  policies = masking("allowed");
  await migrator.query(
    "update catalog_node set attrs = attrs - 'policy_tags' - 'policy_tags_own' where id = $1",
    [METRIC],
  );
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','false'::jsonb) where id='dataset:ecommerce_sales'",
  );
});
afterAll(async () => {
  await migrator.query("delete from catalog_node where id=$1", [
    `metric:${GROSS.dataset}.${GROSS.metric}`,
  ]);
  await fixture.close();
});

/** A query service as the read's, for a part's own per-block query. */
const ownQueries = (rules: readonly RowRule[] = [], calls?: string[]) =>
  createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(pool),
    catalog: {
      ...fixture.datasets,
      semanticSourceDigest: fixtureSemanticDigest(),
      rowRules: () => rules,
      rowJoins: () => JOINS,
    },
    authorizer,
    audit: fixture.audit,
    engine: watchedEngine(calls, engine),
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL(BASE),
    maskingKey: maskingKey("4e".repeat(32)),
    tagPolicies: () => Promise.resolve(policies),
  });

/**
 * The read and the app around it, over `datasets` and an engine that keeps
 * each query's SQL. `before` may hold the engine's `n`th query (from 0) until
 * its promise settles or the query's signal aborts.
 */
/** `engine`, each method call named in `calls` first when it is given. */
function watchedEngine(
  calls: string[] | undefined,
  engine: SemanticEngine,
): SemanticEngine {
  if (calls === undefined) return engine;
  return new Proxy(engine, {
    get(target, name, receiver) {
      const value = Reflect.get(target, name, receiver) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(String(name));
        return (value as (...each: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

function services(
  rules: readonly RowRule[] = [],
  {
    before,
    anonymousAnswerBytes,
    anonymousDeadlineMs,
    log = logger,
    failEmit,
    alerts,
    limiter = createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    audit = fixture.audit,
    engineCalls,
    compiledSql,
    withholding = true,
  }: {
    before?: (n: number) => Promise<unknown> | undefined;
    anonymousAnswerBytes?: number;
    anonymousDeadlineMs?: number;
    log?: Logger;
    /** Throws this from the route's sink after the first line it sends. */
    failEmit?: Error;
    /** Answers the page's alerts blocks inside the read. */
    alerts?: Pick<AlertService, "evaluateInRead">;
    /** Counts the read's own tokens. */
    limiter?: RateLimiter;
    /** Where the read's queries write their audit rows. */
    audit?: AuditLog;
    /** Each engine method the read's queries call, by name, as called. */
    engineCalls?: string[];
    /** Compiled SQL shared with other "processes"; the read's own otherwise. */
    compiledSql?: CompiledSql;
    /** False plans as if no metric were withheld, so only the prover refuses. */
    withholding?: boolean;
  } = {},
) {
  const datasets: DatasetCatalog = {
    ...fixture.datasets,
    ...(compiledSql && { fixedCalendarSource: true }),
    semanticSourceDigest: fixtureSemanticDigest(),
    rowRules: (name) => (name === "ecommerce_sales" ? rules : []),
    rowJoins: () => JOINS,
  };
  const sql: string[] = [];
  let calls = 0;
  const resultStore = createQueryResultStore(pool);
  const queries = createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: resultStore,
    catalog: datasets,
    authorizer,
    audit,
    ...(compiledSql && { compiledSql }),
    engine: watchedEngine(
      engineCalls,
      eachRun(engine, async (run, ...request) => {
        const held = before?.(calls++);
        if (held !== undefined) {
          const { signal } = request[1];
          await Promise.race([
            held,
            new Promise((_, reject) => {
              signal.addEventListener(
                "abort",
                () => {
                  reject(signal.reason as Error);
                },
                { once: true },
              );
            }),
          ]);
        }
        const answer = await run(...request);
        sql.push(answer.sql);
        return answer;
      }),
    ),
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL(BASE),
    maskingKey: maskingKey("4e".repeat(32)),
    tagPolicies: () => Promise.resolve(policies),
  });
  const pageService = createPageService({
    pool,
    pages,
    authorizer,
    catalog: datasets,
    catalogService: fixture.catalog,
    audit: fixture.audit,
    days: clockDays(() => NOW),
  });
  const pageRead = createPageRead({
    pages: pageService,
    catalog: fixture.catalog,
    queries: withholding
      ? queries
      : {
          ...queries,
          metricWithholding: () => ({
            withheld: () => Promise.resolve(null),
            record: () => Promise.resolve(),
            adopt: () => undefined,
          }),
        },
    datasets,
    limiter,
    ...(alerts !== undefined && { alerts }),
    ...(anonymousAnswerBytes !== undefined && { anonymousAnswerBytes }),
    ...(anonymousDeadlineMs !== undefined && { anonymousDeadlineMs }),
  });
  const routed: typeof pageRead =
    failEmit === undefined
      ? pageRead
      : {
          async start(...args) {
            const started = await pageRead.start(...args);
            return {
              ...started,
              run: (emit, signal) =>
                started.run(async (line) => {
                  await emit(line);
                  throw failEmit;
                }, signal),
            };
          },
        };
  const app = (auth = fixture.built.auth) =>
    createApp({
      pool,
      auth,
      apiKeys: apiKeyRuntime(pool),
      logger: log,
      gitSha: "test",
      pageService,
      pageRead: routed,
      openedPages: createOpenedPages({
        pool,
        audit: fixture.audit,
        limiter: createRateLimiter(pool),
      }),
    });
  return { pageRead, pageService, app, sql, resultStore, queries };
}

/** Reads a page through the service, as the route runs it: its plan and every line. */
async function readLines(
  principal: Principal,
  path: string,
  requestId = randomUUID(),
  rules: readonly RowRule[] = [],
  body: Parameters<ReturnType<typeof services>["pageRead"]["start"]>[2] = {},
) {
  const { pageRead, sql } = services(rules);
  const started = await pageRead.start(principal, path, body, requestId);
  const lines: PageReadLine[] = [];
  await started.run((line) => {
    lines.push(line);
  });
  return { plan: started.plan, lines, sql };
}
const parts = (lines: readonly PageReadLine[]) =>
  lines.filter((line): line is PagePartLine => "block" in line);
const ndjson = async (response: Response) =>
  (await response.text())
    .split("\n")
    .filter(Boolean)
    .map((line): unknown => JSON.parse(line));
const read = (
  target: ReturnType<ReturnType<typeof services>["app"]>,
  path: string,
  headers: Record<string, string>,
  body: unknown = {},
) =>
  from(target, `/api/v1/pages/${path}/read`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

// A page read's queries write their rows through one batched log, and a lane
// hands an answer on before its result row commits: the answer's parts are
// sent only once it has, and a failed insert refuses the rest of the read.
describe("a page read's audit rows", () => {
  /** fixture.audit, every insert's rows seen first and passed through `gate`. */
  function gated(gate: (rows: readonly AuditEvent[]) => Promise<void> | void) {
    const inserts: (readonly AuditEvent[])[] = [];
    const write = async (rows: readonly AuditEvent[]) => {
      inserts.push(rows);
      await gate(rows);
      await recordEach(fixture.audit, rows);
    };
    const audit: AuditLog = {
      record: (event) => write([event]),
      recordAll: (events) => write(events),
    };
    return { audit, inserts };
  }
  const resultRow = (rows: readonly AuditEvent[]) =>
    rows.some((row) => row.action === "query" && row.status === "ok");

  it("sends no part of an answer before its result row commits, then every part", async () => {
    const { promise: held, resolve: release } =
      Promise.withResolvers<undefined>();
    const { promise: seen, resolve: saw } = Promise.withResolvers<undefined>();
    const { audit, inserts } = gated(async (rows) => {
      if (!resultRow(rows)) return;
      saw(undefined);
      await held;
    });
    const { pageRead } = services([], { audit });
    const started = await pageRead.start(
      person(["viewer"]),
      "sales/long",
      {},
      randomUUID(),
    );
    const lines: PageReadLine[] = [];
    const ran = started.run((line) => {
      lines.push(line);
    });
    await seen;
    await new Promise((resolve) => setImmediate(resolve));
    expect(parts(lines)).toEqual([]);
    release(undefined);
    await ran;
    expect(parts(lines).length).toBeGreaterThan(0);
    expect(lines.at(-1)).toMatchObject({ done: true, queries: 2 });
    // Every query wrote its link, decision and result rows.
    const rows = inserts.flat();
    const queried = rows.filter((row) => row.action === "query");
    expect(queried.filter((row) => row.status === "decided")).toHaveLength(2);
    expect(queried.filter((row) => row.status === "ok")).toHaveLength(2);
    expect(rows.filter((row) => row.action === "link_query")).toHaveLength(2);
  });

  it("refuses the whole read when an insert of its rows fails, sending no answer", async () => {
    const { audit } = gated((rows) => {
      if (resultRow(rows))
        throw new AuditUnavailable({ cause: new Error("the insert failed") });
    });
    const { pageRead } = services([], { audit });
    const started = await pageRead.start(
      person(["viewer"]),
      "sales/long",
      {},
      randomUUID(),
    );
    const lines: PageReadLine[] = [];
    await expect(
      started.run((line) => {
        lines.push(line);
      }),
    ).rejects.toBeInstanceOf(AuditUnavailable);
    expect(parts(lines).filter((line) => "answer" in line)).toEqual([]);
    expect(lines.some((line) => "done" in line)).toBe(false);
  });

  it("sends a browser's complete answer none of its rows when an insert of its result rows fails", async () => {
    // A browser's complete read: an inline part, and a drawn pivot whose
    // answer is sent whole while its stored result publishes behind it.
    const readAs = async (audit: AuditLog) => {
      const browser: Principal = { ...person(["viewer"]), via: "browser" };
      const { pageRead } = services([], { audit });
      const started = await pageRead.start(
        browser,
        "sales/drawn-pivots",
        { inline_complete: true },
        randomUUID(),
      );
      const lines: PageReadLine[] = [];
      const ran = await started
        .run((line) => {
          lines.push(line);
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      const stored = async () =>
        (
          await pool.query(
            "select 1 from query_result where principal_kind = 'person' and principal_id = $1",
            [browser.id],
          )
        ).rowCount;
      return { ran, lines, stored };
    };
    // Recorded, the same read sends every row of both parts: the refusal
    // below is of this path.
    const sent = await readAs(gated(() => undefined).audit);
    expect(sent.ran).toBeUndefined();
    const answers = parts(sent.lines).flatMap((line) =>
      "answer" in line ? [line.answer] : [],
    );
    expect(answers.map((answer) => answer.result_id !== null)).toEqual(
      expect.arrayContaining([true, false]),
    );
    for (const answer of answers) {
      expect(answer.result.records.length).toBeGreaterThan(0);
      expect(answer.result.records).toHaveLength(answer.total_rows);
    }
    const refused = await readAs(
      gated((rows) => {
        if (resultRow(rows))
          throw new AuditUnavailable({ cause: new Error("the insert failed") });
      }).audit,
    );
    expect(refused.ran).toBeInstanceOf(AuditUnavailable);
    expect(parts(refused.lines).filter((line) => "answer" in line)).toEqual([]);
    expect(refused.lines.some((line) => "done" in line)).toBe(false);
    // Never on record, so its stored result goes too, once published: fail,
    // never pass, if it has not within four seconds.
    for (const until = Date.now() + 4000; (await refused.stored()) !== 0;) {
      if (Date.now() > until)
        throw new Error("The refused read's stored result is still there");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  });

  it("refuses a read whose result rows' insert fails before its stored result's publication settles", async () => {
    const { promise: held, resolve: release } =
      Promise.withResolvers<undefined>();
    const { audit } = gated((rows) => {
      if (resultRow(rows))
        throw new AuditUnavailable({ cause: new Error("the insert failed") });
    });
    const browser: Principal = { ...person(["viewer"]), via: "browser" };
    const { pageRead, resultStore } = services([], { audit });
    // Every stored result's writer settles only once released.
    const create = resultStore.create.bind(resultStore);
    vi.spyOn(resultStore, "create").mockImplementation(async (...request) => {
      const writer = await create(...request);
      return {
        ...writer,
        settled: async () => {
          await writer.settled();
          await held;
        },
      };
    });
    const stored = async () =>
      (
        await pool.query(
          "select 1 from query_result where principal_kind = 'person' and principal_id = $1",
          [browser.id],
        )
      ).rowCount;
    try {
      const started = await pageRead.start(
        browser,
        "sales/drawn-pivots",
        // The drawn pivot alone: its query's result row is the one refused.
        { inline_complete: true, blocks: ["0.1"] },
        randomUUID(),
      );
      const lines: PageReadLine[] = [];
      const outcome = await Promise.race([
        started
          .run((line) => {
            lines.push(line);
          })
          .then(
            () => "answered",
            (error: unknown) => error,
          ),
        new Promise((resolve) => setTimeout(resolve, 5000, "still waiting")),
      ]);
      expect(outcome).toBeInstanceOf(AuditUnavailable);
      expect(parts(lines).filter((line) => "answer" in line)).toEqual([]);
      expect(lines.some((line) => "done" in line)).toBe(false);
      // Refused while its stored result still waits to settle: the read
      // reached that result's handover, and did not wait for it.
      expect(await stored()).toBe(1);
    } finally {
      release(undefined);
    }
    // Settled, the stored result nothing links to goes: fail, never pass,
    // if it has not within four seconds.
    for (const until = Date.now() + 4000; (await stored()) !== 0;) {
      if (Date.now() > until)
        throw new Error("The refused read's stored result is still there");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  });

  const decisionRow = (rows: readonly AuditEvent[]) =>
    rows.some((row) => row.action === "query" && row.status === "decided");

  it("reaches anfra for no query before its decision row commits", async () => {
    const { promise: held, resolve: release } =
      Promise.withResolvers<undefined>();
    const { promise: seen, resolve: saw } = Promise.withResolvers<undefined>();
    const { audit } = gated(async (rows) => {
      if (!decisionRow(rows)) return;
      saw(undefined);
      await held;
    });
    const engineCalls: string[] = [];
    const { pageRead } = services([], { audit, engineCalls });
    const started = await pageRead.start(
      person(["viewer"]),
      "sales/long",
      {},
      randomUUID(),
    );
    const lines: PageReadLine[] = [];
    const ran = started.run((line) => {
      lines.push(line);
    });
    await seen;
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(engineCalls).toEqual([]);
    release(undefined);
    await ran;
    // Released, the same read reaches anfra: the check above could fail.
    expect(engineCalls.length).toBeGreaterThan(0);
    expect(lines.at(-1)).toMatchObject({ done: true, queries: 2 });
  });

  it("refuses the whole read when an insert of its decision rows fails", async () => {
    const { audit } = gated((rows) => {
      if (decisionRow(rows))
        throw new AuditUnavailable({ cause: new Error("the insert failed") });
    });
    const engineCalls: string[] = [];
    const { pageRead } = services([], { audit, engineCalls });
    const started = await pageRead.start(
      person(["viewer"]),
      "sales/long",
      {},
      randomUUID(),
    );
    const lines: PageReadLine[] = [];
    await expect(
      started.run((line) => {
        lines.push(line);
      }),
    ).rejects.toBeInstanceOf(AuditUnavailable);
    expect(engineCalls).toEqual([]);
    expect(parts(lines)).toEqual([]);
    expect(lines.some((line) => "done" in line)).toBe(false);
  });
});

describe("an entity page's key", () => {
  // The countries page reads its markets from the dataset the country rule scopes.
  const entityPages: PageCatalog = {
    ...pages,
    pages: pages.pages.map((entry) =>
      entry.path === "countries/[market]"
        ? { ...entry, entity_datasets: [GROSS.dataset] }
        : entry,
    ),
  };
  /** The page service as the api builds it, its key looked up by the read's own queries. */
  const entityService = (rules: readonly RowRule[]) => {
    const { queries } = services(rules);
    return createPageService({
      pool,
      pages: entityPages,
      authorizer,
      catalog: {
        ...fixture.datasets,
        semanticSourceDigest: fixtureSemanticDigest(),
        rowRules: (name) => (name === "ecommerce_sales" ? rules : []),
        rowJoins: () => JOINS,
      },
      catalogService: fixture.catalog,
      audit: fixture.audit,
      entities: createEntityLookup(
        () => queries,
        createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
      ),
    });
  };
  /** The key a page opened for, or every field of its refusal. */
  const opened = (
    service: ReturnType<typeof entityService>,
    reader: Principal,
    path: string,
  ) =>
    service.getPage(reader, path, randomUUID()).then(
      (page) => page.parameter?.value,
      (error: unknown) =>
        error instanceof ServiceError
          ? {
              ...Object.fromEntries(Object.entries(error)),
              name: error.name,
              message: error.message,
            }
          : error,
    );

  it("answers a key a row rule hides from the reader exactly as a key no row has, and as a missing page", async () => {
    const viewer = person(["viewer"]);
    // The markets orders ship to, as a reader no rule scopes sees them.
    const listed = await services().queries.queryDataset(viewer, {
      dataset: GROSS.dataset,
      aql: entitiesAql(COUNTRY_FIELD, null),
      input: { filters: [], conditions: [], sorts: [], dateDrills: [] },
    });
    const markets = listed.result.records.flatMap(([value]) =>
      typeof value === "string" ? [value] : [],
    );
    expect(markets).toContain("DK");
    const other = markets.find((market) => market !== "DK");
    if (other === undefined) throw new Error("the fixture ships to DK only");
    // Without the rule, the other market is a page like Denmark's.
    expect(await opened(entityService([]), viewer, `countries/${other}`)).toBe(
      other,
    );

    await migrator.query(
      "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','true'::jsonb) where id='dataset:ecommerce_sales'",
    );
    const denmark = { ...viewer, attributes: { markets: ["DK"] } };
    const ruled = entityService([COUNTRY]);
    const missing = await opened(ruled, denmark, "no/such");
    expect(missing).toMatchObject({ status: 404, code: "page_not_found" });
    expect(await opened(ruled, denmark, "countries/DK")).toBe("DK");
    for (const path of [
      // No order ships there.
      "countries/ZZ",
      // Orders ship there, outside the reader's markets.
      `countries/${other}`,
    ])
      expect(await opened(ruled, denmark, path), path).toStrictEqual(missing);
    // A reader the rule gives no market sees none.
    expect(await opened(ruled, viewer, "countries/DK")).toStrictEqual(missing);
  });
});

describe("who may read a page's data", () => {
  it("streams a person's page and refuses a page their roles do not open", async () => {
    const { app } = services();
    const target = app();
    const viewer = await signIn(fixture.built, ["viewer"]);
    const allowed = await read(target, "sales/overview", {
      cookie: viewer,
      origin: BASE,
    });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("content-type")).toContain(
      "application/x-ndjson",
    );
    const lines = await ndjson(allowed);
    expect(lines).toEqual([
      expect.objectContaining({ block: "0.0", part: "tile:0:current" }),
      expect.objectContaining({ block: "0.0", part: "tile:0:comparison" }),
      // The period holds today, so its change is of the complete days.
      expect.objectContaining({ block: "0.0", part: "tile:0:whole" }),
      expect.objectContaining({ done: true, queries: 1 }),
    ]);
    expect(lines.at(-1)).not.toHaveProperty("kept_answers");
    for (const line of lines.slice(0, 3))
      expect(line).toMatchObject({
        answer: { result: { fields: ["value"] } },
      });

    const refused = await read(target, "finance/costs", {
      cookie: viewer,
      origin: BASE,
    });
    expect([403, 404]).toContain(refused.status);
    expect(refused.headers.get("content-type")).toContain("application/json");

    const finance = await signIn(fixture.built, ["finance_viewer"]);
    expect(
      (await read(target, "finance/costs", { cookie: finance, origin: BASE }))
        .status,
    ).toBe(200);
  });

  it("returns complete interactive figures without creating any stored result", async () => {
    const { app, resultStore } = services();
    const writes = vi.spyOn(resultStore, "create");
    const rereads = vi.spyOn(resultStore, "page");
    const target = app();
    const cookie = await signIn(fixture.built, ["viewer"]);
    const headers = { cookie, origin: BASE };
    const counts = async (id: string) =>
      (
        await pool.query<{ results: string; rows: string }>(
          "select (select count(*) from query_result where principal_kind='person' and principal_id=$1) as results, (select count(*) from query_result_row where principal_kind='person' and principal_id=$1) as rows",
          [id],
        )
      ).rows[0];
    const response = await read(target, "sales/overview", headers, {
      inline_complete: true,
    });
    expect(response.status).toBe(200);
    const lines = await ndjson(response);
    expect(lines[0]).toMatchObject({
      answer: { result_id: null, next_cursor: null, total_rows: 1 },
    });
    expect(writes).not.toHaveBeenCalled();
    expect(rereads).not.toHaveBeenCalled();
    const owner = (
      await pool.query<{ principal_id: string }>(
        "select principal_id from audit_event where request_id=$1 and action='view' and decision='allow' limit 1",
        [response.headers.get("x-request-id")],
      )
    ).rows[0]?.principal_id;
    if (!owner) throw new Error("Missing page read audit");
    expect(await counts(owner)).toEqual({ results: "0", rows: "0" });
    const legacy = await ndjson(await read(target, "sales/overview", headers));
    expect(legacy[0]).toMatchObject({
      answer: { result_id: expect.any(String) as unknown, next_cursor: null },
    });
    expect(writes).toHaveBeenCalledTimes(1);
    // The read answers before its stored result publishes: count once it has,
    // and fail, never pass, if it has not within four seconds.
    const kept = (legacy[0] as { answer: { result_id: string } }).answer
      .result_id;
    for (const until = Date.now() + 4000; ;) {
      const published = await pool.query(
        "select 1 from query_result where id = $1 and publication_xid is null",
        [kept],
      );
      if (published.rowCount === 1) break;
      if (Date.now() > until)
        throw new Error(
          `The page read's stored result ${kept} was not published within 4 s`,
        );
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(await counts(owner)).toEqual({ results: "1", rows: "1" });
  });

  it("keeps a drawn pivot's CSV addressable beside an inline built-in pivot", async () => {
    const { app, resultStore } = services();
    const writes = vi.spyOn(resultStore, "create");
    const headers = {
      cookie: await signIn(fixture.built, ["viewer"]),
      origin: BASE,
    };
    const response = await read(app(), "sales/drawn-pivots", headers, {
      inline_complete: true,
    });
    const lines = await ndjson(response);
    expect(lines).toHaveLength(3);
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          block: "0.0",
          answer: expect.objectContaining({ result_id: null }) as unknown,
        }),
        expect.objectContaining({
          block: "0.1",
          answer: expect.objectContaining({
            result_id: expect.any(String) as unknown,
          }) as unknown,
        }),
      ]),
    );
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it("answers an api reader's unkept parts as a browser read does: unstored, audited alike", async () => {
    const { pageRead, resultStore } = services();
    const writes = vi.spyOn(resultStore, "create");
    const reader = person(["viewer"]);
    const browser: Principal = { ...reader, via: "browser" };
    async function readAs(
      principal: Principal,
      raw: Parameters<typeof pageRead.start>[2],
      options?: Parameters<typeof pageRead.start>[4],
    ) {
      const requestId = randomUUID();
      const started = await pageRead.start(
        principal,
        "sales/overview",
        raw,
        requestId,
        options,
      );
      const lines: PageReadLine[] = [];
      await started.run((line) => {
        lines.push(line);
      });
      const audit = await migrator.query<Record<string, unknown>>(
        "select action, resource_kind, resource_id, decision, reason, dataset, metrics, aql_hash, sql_hash, rows, status, error from audit_event where request_id::text=$1",
        [requestId],
      );
      // Each query's own decision and data rows sit under the child request
      // its link_query row names; compare them without that random id, with
      // their bytes and masking record.
      const children = await migrator.query<Record<string, unknown>>(
        "select action, resource_kind, resource_id, decision, reason, dataset, metrics, aql_hash, sql_hash, rows, bytes, after, status, error from audit_event where request_id::text in (select resource_id from audit_event where request_id::text=$1 and action='link_query')",
        [requestId],
      );
      const rows = (each: readonly Record<string, unknown>[]) =>
        each.map((row) => JSON.stringify(row)).sort();
      return {
        plan: started.plan,
        // What each part shows, without its timings or its stored result's id.
        answers: parts(lines)
          .map((line) =>
            JSON.stringify({
              block: line.block,
              part: line.part,
              ...("answer" in line
                ? {
                    result: line.answer.result,
                    columns: line.answer.columns,
                    masked_fields: line.answer.masked_fields,
                  }
                : { error: line.error }),
            }),
          )
          .sort(),
        stored: parts(lines).filter(
          (line) => "answer" in line && line.answer.result_id !== null,
        ).length,
        results: [
          ...new Set(
            parts(lines).flatMap((line) =>
              "answer" in line && line.answer.result_id !== null
                ? [line.answer.result_id]
                : [],
            ),
          ),
        ],
        audit: rows(audit.rows.filter((row) => row.action !== "link_query")),
        links: audit.rows.filter((row) => row.action === "link_query").length,
        children: rows(children.rows),
      };
    }
    const screen = await readAs(browser, { inline_complete: true });
    const agent = await readAs(reader, {}, { stores: () => false });
    expect(writes).not.toHaveBeenCalled();
    expect(agent.answers).toEqual(screen.answers);
    expect(agent.audit).toEqual(screen.audit);
    expect(agent.audit.length).toBeGreaterThan(0);
    expect(agent.stored).toBe(0);
    expect(agent.links).toBe(agent.plan.queries.length);
    expect(screen.links).toBe(screen.plan.queries.length);
    expect(agent.children).toEqual(screen.children);
    expect(agent.children.length).toBeGreaterThanOrEqual(
      2 * agent.plan.queries.length,
    );
    // A kept part stores its query, which is linked to the read.
    const kept = agent.plan.queries[0]?.parts[0];
    if (kept === undefined) throw new Error("The page plans no query");
    const keeping = await readAs(
      reader,
      {},
      {
        stores: ({ block, part }) => block === kept.block && part === kept.part,
      },
    );
    expect(writes).toHaveBeenCalledTimes(1);
    expect(keeping.answers).toEqual(agent.answers);
    // Every part of the kept query, merged parts too, carries its result.
    expect(keeping.stored).toBe(agent.plan.queries[0]?.parts.length);
    // The kept query's own audit row says its stored result was still
    // publishing when its answer was sent. Every other field of that row,
    // and every other row, is the unkept read's.
    expect(keeping.results).toHaveLength(1);
    const keptResult = await migrator.query<{ aql_hash: string }>(
      "select aql_hash from query_result where id = $1",
      [keeping.results[0]],
    );
    const own = keeping.children.filter((row) => !agent.children.includes(row));
    expect(own.map((row) => JSON.parse(row) as unknown)).toEqual([
      expect.objectContaining({
        action: "query",
        status: "ok",
        reason: "result_pending",
        aql_hash: keptResult.rows[0]?.aql_hash,
      }),
    ]);
    expect(
      keeping.children
        .map((row) =>
          row === own[0]
            ? row.replace('"reason":"result_pending"', '"reason":null')
            : row,
        )
        .sort(),
    ).toEqual(agent.children);
  });

  it("answers a person's plan without running it", async () => {
    const { app, sql } = services();
    const viewer = await signIn(fixture.built, ["viewer"]);
    const descriptors = vi.spyOn(fixture.catalog, "pageMetricDescriptors");
    const freshness = vi.spyOn(fixture.catalog, "pageDataFreshness");
    const lookups = { descriptors: 0, freshness: 0 };
    const scopedCatalog = fixture.catalog.forPrincipal.bind(fixture.catalog);
    const forPrincipal = vi
      .spyOn(fixture.catalog, "forPrincipal")
      .mockImplementation((principal) => {
        const scoped = scopedCatalog(principal);
        return {
          ...scoped,
          pageMetricDescriptors(...args) {
            lookups.descriptors++;
            return scoped.pageMetricDescriptors(...args);
          },
          pageDataFreshness(...args) {
            lookups.freshness++;
            return scoped.pageDataFreshness(...args);
          },
        };
      });
    try {
      const target = app();
      const headers = { cookie: viewer, origin: BASE };
      const definition = await from(target, "/api/v1/pages/sales/overview", {
        headers,
      });
      expect(definition.status).toBe(200);
      expect(await definition.json()).toMatchObject({
        metric_descriptors: {
          items: {
            [`${SALES.dataset}.${SALES.metric}`]: {
              values: { date: "dim_ecommerce_high_level__dates.calendar_date" },
            },
          },
        },
      });
      expect(descriptors).toHaveBeenCalledTimes(1);
      expect(freshness).toHaveBeenCalledTimes(1);
      forPrincipal.mockClear();

      const answer = await read(target, "sales/overview", headers, {
        plan: true,
      });
      expect(answer.status).toBe(200);
      const plan: unknown = await answer.json();
      expect(plan).toMatchObject({
        queries: [
          {
            dataset: "ecommerce_sales",
            priority: 0,
            parts: [
              { block: "0.0", part: "tile:0:current" },
              { block: "0.0", part: "tile:0:comparison" },
              { block: "0.0", part: "tile:0:whole" },
            ],
          },
        ],
        refused: [],
      });
      expect(JSON.stringify(plan)).toContain("| where(");
      expect(sql).toEqual([]);
      expect(forPrincipal).toHaveBeenCalledTimes(1);
      expect(lookups).toEqual({ descriptors: 1, freshness: 0 });
    } finally {
      descriptors.mockRestore();
      freshness.mockRestore();
      forPrincipal.mockRestore();
    }
  });

  it("answers a viewer's plan of a guide with a naming block, which plans nothing", async () => {
    const { app } = services();
    const target = app();
    const viewer = await signIn(fixture.built, ["viewer"]);
    const headers = { cookie: viewer, origin: BASE };
    expect(
      (await from(target, `/api/v1/pages/${NAMING_GUIDE.path}`, { headers }))
        .status,
    ).toBe(200);
    const answer = await read(target, NAMING_GUIDE.path, headers, {
      plan: true,
    });
    expect(answer.status).toBe(200);
    // The alerts fixture's catalog has no calendar replay version.
    const plan = (await answer.json()) as {
      dated_sql: { suggestion?: string };
    };
    expect(plan).toEqual({
      queries: [],
      opens: [],
      refused: [],
      dated_sql: {
        kept: false,
        code: "semantic.sql_not_kept",
        suggestion: plan.dated_sql.suggestion,
      },
    });
    expect(plan.dated_sql.suggestion).toContain("mb check");
  });

  it("refuses a read without a credential when the demo is off", async () => {
    const { app } = services();
    expect((await read(app(), "sales/overview", {})).status).toBe(401);
  });

  it("reads a service account's page with its key and refuses one its roles do not open", async () => {
    const keys = await withApiKeys({ roles: ["viewer"] });
    const { key } = await keys.make();
    const { app } = services();
    const target = app(keys.built.auth);
    const authorization = { authorization: `Bearer ${key}` };
    const allowed = await read(target, "sales/overview", authorization, {
      inline_complete: true,
    });
    expect(allowed.status).toBe(200);
    const serviceLines = await ndjson(allowed);
    expect(serviceLines[0]).toMatchObject({
      answer: { result_id: expect.any(String) as unknown },
    });
    expect(serviceLines).toContainEqual(
      expect.objectContaining({ done: true, queries: 1 }),
    );
    expect([403, 404]).toContain(
      (await read(target, "finance/costs", authorization)).status,
    );
  });

  it("opens the read door to an anonymous visitor and decides their page as reading it does", async () => {
    expect(anonymousMayReach("POST", "/api/v1/pages/sales/overview/read")).toBe(
      true,
    );
    expect(anonymousMayReach("PUT", "/api/v1/pages/sales/overview/read")).toBe(
      false,
    );
    expect(anonymousMayReach("POST", "/api/v1/pages/sales/overview")).toBe(
      false,
    );
    const visitor = anonymousPrincipal(
      { version: 1, roles: ["viewer"] },
      "api",
    );
    const { pageRead } = services();
    const run = await pageRead.start(
      visitor,
      "sales/overview",
      { inline_complete: true },
      randomUUID(),
    );
    const lines: PageReadLine[] = [];
    await run.run((line) => {
      lines.push(line);
    });
    expect(lines[0]).toMatchObject({
      answer: { result_id: null, next_cursor: null },
    });
    expect(parts(lines).map((line) => "answer" in line)).toEqual([
      true,
      true,
      true,
    ]);
    await expect(readLines(visitor, "finance/costs")).rejects.toMatchObject({
      status: 404,
      code: "page_not_found",
    });
    await expect(
      readLines(visitor, "finance/no-such-page"),
    ).rejects.toMatchObject({ status: 404, code: "page_not_found" });
  });
});

describe("a read's opening token", () => {
  const counted = async (who: Principal) =>
    Number(
      (
        await pool.query<{ count: number }>(
          "select coalesce(sum(count),0)::int as count from query_rate where principal_kind=$1 and principal_id=$2 and bucket='query'",
          [who.kind, who.id],
        )
      ).rows[0]?.count,
    );

  it("is counted while the page plans, and no query runs before it clears", async () => {
    const counting = createRateLimiter(pool, {
      limit: 1000,
      windowSeconds: 86400,
    });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let takes = 0;
    const { pageRead, sql } = services([], {
      limiter: {
        peek: (...args) => counting.peek(...args),
        async take(...args) {
          takes += 1;
          const taken = await counting.take(...args);
          await held;
          return taken;
        },
      },
    });
    const reader = person(["viewer"]);
    let started = false;
    const starting = pageRead
      .start(reader, "sales/overview", {}, randomUUID())
      .then((answer) => {
        started = true;
        return answer;
      });
    await vi.waitFor(async () => {
      expect(await counted(reader)).toBe(1);
    });
    // The token is counted and the plan may be done, but the read waits.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(started).toBe(false);
    expect(sql).toEqual([]);
    release();
    const lines: PageReadLine[] = [];
    await (
      await starting
    ).run((line) => {
      lines.push(line);
    });
    expect(lines.at(-1)).toMatchObject({ done: true, queries: 1 });
    expect(sql).toHaveLength(1);
    expect(takes).toBe(1);
    expect(await counted(reader)).toBe(1);
  });

  it("pays every planned dataset's batch before its first query runs", async () => {
    const counting = createRateLimiter(pool, {
      limit: 1000,
      windowSeconds: 86400,
    });
    // How many queries had gone to the engine when each token was asked.
    const asked: number[] = [];
    const { pageRead, sql } = services([], {
      limiter: {
        peek: (...args) => counting.peek(...args),
        take(...args) {
          asked.push(sql.length);
          return counting.take(...args);
        },
      },
    });
    const reader = person(["viewer", "finance_viewer"]);
    const lines: PageReadLine[] = [];
    await (
      await pageRead.start(reader, "finance/margin", {}, randomUUID())
    ).run((line) => {
      lines.push(line);
    });
    expect(lines.at(-1)).toMatchObject({ done: true });
    // The opening token while planning, the second dataset's as the read
    // starts, before any query has run, though its own query waits for a
    // lane behind the first dataset's: each dataset pays once.
    expect(asked).toEqual([0, 0]);
    expect(await counted(reader)).toBe(2);
  });

  it("reads the latest catalog sync once, and each dataset's row policy once, for all of a read's queries", async () => {
    const { pageRead, sql } = services([]);
    const reader = person(["viewer", "finance_viewer"]);
    const read = async () => {
      await (
        await pageRead.start(reader, "finance/margin", {}, randomUUID())
      ).run(() => undefined);
    };
    // A fresh service: no answer it keeps spares a query the path that
    // checks its definitions against the latest sync.
    const statements: string[] = [];
    const query = pool.query.bind(pool) as (...request: unknown[]) => unknown;
    (pool as { query: unknown }).query = (...request: unknown[]) => {
      statements.push(String(request[0]));
      return query(...request);
    };
    const before = sql.length;
    try {
      await read();
    } finally {
      // The prototype's query again, for every later test.
      delete (pool as { query?: unknown }).query;
    }
    // More queries than datasets: three of the page's blocks read one.
    expect(sql.length - before).toBeGreaterThan(2);
    expect(
      statements.filter((text) =>
        text.startsWith("select id from catalog_sync where status = 'passed'"),
      ),
    ).toHaveLength(1);
    // Each dataset's row policy check is read once, for all its queries.
    expect(
      statements.filter((text) =>
        text.startsWith("select name,attrs->'row_scoped'"),
      ),
    ).toHaveLength(2);
  });

  it("refuses every query of a dataset whose published row policy disagrees, though the read checks it once", async () => {
    // The image holds a row rule for the sales dataset while the published
    // catalog says it is not row scoped: every one of its queries in the
    // read is refused, not only the first, and the costs dataset answers.
    const reader = {
      ...person(["viewer", "finance_viewer"]),
      attributes: { markets: ["DK"] },
    };
    const { pageRead, sql } = services([COUNTRY]);
    const started = await pageRead.start(
      reader,
      "finance/margin",
      {},
      randomUUID(),
    );
    const sales = started.plan.queries.filter(
      (query) => query.dataset === SALES.dataset,
    );
    expect(sales.length).toBeGreaterThan(1);
    const lines: PageReadLine[] = [];
    await started.run((line) => {
      lines.push(line);
    });
    const answered = parts(lines).filter((line) => !("error" in line));
    const refused = parts(lines).filter((line) => "error" in line);
    expect(answered.length).toBeGreaterThan(0);
    expect(refused.length).toBeGreaterThanOrEqual(3);
    // Only the costs dataset's queries reached the engine.
    expect(sql).toHaveLength(started.plan.queries.length - sales.length);
  });

  it("charges a browser session one browser token a read, and every other credential the query bucket by batch", async () => {
    const { pageRead, sql } = services([]);
    const roles = ["viewer", "finance_viewer"];
    const read = async (who: Principal) => {
      await (
        await pageRead.start(who, "finance/mix", {}, randomUUID())
      ).run(() => undefined);
    };
    const browser = inBrowser(roles);
    await read(browser);
    await read(browser);
    // The second read may answer from what the first kept.
    expect(sql.length).toBeGreaterThanOrEqual(2);
    expect(await inBucket(browser, "browser_read")).toBe(2);
    expect(await counted(browser)).toBe(0);
    // An admin viewing as a person reads as that person, through a real
    // impersonation: the person read as pays the token, never the admin.
    const admin = `page-admin-${randomUUID()}`;
    const member = `page-member-${randomUUID()}`;
    await migrator.query(
      `insert into "user"(id,name,email,provider,email_verified_at_sign_in) values
        ($1,'Admin',$1 || '@example.com','dev',true),
        ($2,'Member',$2 || '@example.com','dev',true)`,
      [admin, member],
    );
    await migrator.query(
      `insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values
        ($1 || '@example.com','dev','{admin}','test',$1,now()),
        ($2 || '@example.com','dev','{viewer,finance_viewer}','test',$2,now())`,
      [admin, member],
    );
    await migrator.query(
      `insert into session(id,user_id,token,expires_at,updated_at) values
        ($1,$1,$1,now()+interval '1 hour',now()),
        ($2,$2,$2,now()+interval '10 minutes',now())`,
      [admin, member],
    );
    const started = await pool.query<{ id: string }>(
      "select impersonation_start($1,$2,$3) as id",
      [admin, member, randomUUID()],
    );
    const viewedAs: Principal = {
      kind: "person",
      id: member,
      roles,
      attributes: {},
      via: "browser",
      client_id: null,
      connection: { kind: "session", id: member },
      impersonation: {
        id: String(started.rows[0]?.id),
        actor_person_id: admin,
        actor_session_id: admin,
        expires_at: new Date(Date.now() + 900_000).toISOString(),
      },
    };
    // The token is paid as the read plans, under the person read as.
    await pageRead.start(viewedAs, "finance/mix", {}, randomUUID());
    expect(await inBucket(viewedAs, "browser_read")).toBe(1);
    expect(await counted(viewedAs)).toBe(0);
    const adminPrincipal: Principal = { ...viewedAs, id: admin };
    expect(await inBucket(adminPrincipal, "browser_read")).toBe(0);
    expect(await counted(adminPrincipal)).toBe(0);
    // An OAuth token, an API key and a browser principal with no session
    // credential pay the query bucket, one token a dataset.
    const others: Principal[] = [
      person(roles),
      {
        ...person(roles),
        via: "api",
        client_id: null,
        connection: { kind: "api_key", id: randomUUID() },
      },
      { ...person(roles), via: "browser", client_id: null },
    ];
    for (const who of others) {
      await read(who);
      expect(await counted(who)).toBe(2);
      expect(await inBucket(who, "browser_read")).toBe(0);
    }
    // At the browser limit the read is refused before any query runs. The
    // full count is set in this window and the next, so a window turning
    // mid test still meets a full one.
    await migrator.query(
      `insert into query_rate (principal_kind, principal_id, window_start, count, bucket)
       select 'person', $1, to_timestamp(floor(extract(epoch from now()) / 60) * 60) + make_interval(secs => step * 60), $2, 'browser_read'
       from generate_series(0, 1) as step
       on conflict (bucket, principal_kind, principal_id, window_start) do update set count = excluded.count`,
      [browser.id, BROWSER_READ_RATE_LIMIT.limit],
    );
    const before = sql.length;
    await expect(read(browser)).rejects.toMatchObject({
      status: 429,
      code: "rate_limited",
    });
    expect(sql).toHaveLength(before);
    expect(await counted(browser)).toBe(0);
  });

  it("refuses at the limit before any query, and a read refused while planning still counts", async () => {
    const { pageRead, sql } = services([], {
      limiter: createRateLimiter(pool, { limit: 1, windowSeconds: 86400 }),
    });
    const reader = person(["viewer"]);
    const read = async () => {
      const started = await pageRead.start(
        reader,
        "sales/overview",
        {},
        randomUUID(),
      );
      await started.run(() => undefined);
    };
    await read();
    expect(sql).toHaveLength(1);
    await expect(read()).rejects.toMatchObject({
      status: 429,
      code: "rate_limited",
    });
    // Planning's own refusal answers, and the read is counted all the same:
    // a hidden page and a missing one alike, so the count tells them apart
    // no more than the answer does.
    for (const [path, count] of [
      ["finance/costs", 3],
      ["finance/no-such-page", 4],
    ] as const) {
      await expect(
        pageRead.start(reader, path, {}, randomUUID()),
      ).rejects.toMatchObject({ status: 404, code: "page_not_found" });
      expect(await counted(reader)).toBe(count);
    }
    expect(sql).toHaveLength(1);
    // A plan-only read takes no token.
    await pageRead.start(
      reader,
      "sales/overview",
      { plan: true },
      randomUUID(),
    );
    expect(await counted(reader)).toBe(4);
  });
});

describe("a read ahead of a click", () => {
  const PATH = "sales/overview";
  type Row = {
    action: string;
    resource_id: string;
    decision: string;
    reason: string | null;
    status: string | null;
    prefetch_id: string | null;
    after: unknown;
  };
  // A read's own rows and its queries': each query's rows sit under the
  // request its link_query row names, an id that is new for every read.
  const rowsOf = async (response: Response) =>
    (
      await pool.query<Row>(
        `select action, case when action = 'link_query' then 'its query' else resource_id end as resource_id,
            decision, reason, status, prefetch_id, after
          from audit_event
          where request_id = $1 or request_id::text in (
            select resource_id from audit_event where request_id = $1 and action = 'link_query')
          order by action, resource_id, decision, status`,
        [response.headers.get("x-request-id")],
      )
    ).rows;
  const ahead = (
    target: ReturnType<ReturnType<typeof services>["app"]>,
    cookie: string,
    name: string,
    body: unknown = {},
    path = PATH,
  ) =>
    read(target, path, { cookie, origin: BASE, [PREFETCH_HEADER]: name }, body);
  const open = async (
    target: ReturnType<ReturnType<typeof services>["app"]>,
    headers: Record<string, string>,
    body: unknown,
    path = PATH,
  ) =>
    from(target, `/api/v1/pages/${path}/opened`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const opened = async (...args: Parameters<typeof open>) => {
    const response = await open(...args);
    expect(response.status).toBe(200);
    return ((await response.json()) as { opened: boolean }).opened;
  };
  const openings = async (id: string | null | undefined) =>
    (
      await pool.query(
        "select 1 from audit_event where action='open_prefetch' and prefetch_id=$1",
        [id],
      )
    ).rowCount;

  it("is decided, masked and answered as the page's own read, and every row says it is a prefetch", async () => {
    const { app } = services();
    const target = app();
    await migrator.query(
      'update catalog_node set attrs = attrs || \'{"policy_tags":["fin"],"policy_tags_own":["fin"]}\'::jsonb where id = $1',
      [METRIC],
    );
    const cookie = await signIn(fixture.built, ["viewer"]);
    const own = await read(target, PATH, { cookie, origin: BASE });
    const marked = await ahead(target, cookie, randomUUID());
    expect([own.status, marked.status]).toEqual([200, 200]);
    const shown = async (response: Response) =>
      ((await ndjson(response)) as PageReadLine[]).map((line) =>
        "answer" in line ? line.answer.result : "block" in line ? line : null,
      );
    expect(await shown(marked)).toEqual(await shown(own));
    const [plain, prefetch] = [await rowsOf(own), await rowsOf(marked)];
    const decided = (rows: Row[]) =>
      rows.map(({ action, resource_id, decision, status, after }) => ({
        action,
        resource_id,
        decision,
        status,
        after,
      }));
    expect(decided(prefetch)).toEqual(decided(plain));
    expect(prefetch.map((row) => row.after)).toContainEqual({
      unmasked: [],
      masked: ["fin"],
    });
    expect(plain.map((row) => row.prefetch_id)).toEqual(plain.map(() => null));
    expect(new Set(prefetch.map((row) => row.prefetch_id)).size).toBe(1);
    expect(prefetch[0]?.prefetch_id).not.toBeNull();
    expect(
      prefetch.every((row) => row.reason !== null && row.reason !== ""),
    ).toBe(true);
  });

  it("runs SQL another process stored with its mark on every row, and has it compiled again only behind readers", async () => {
    await migrator.query(
      'update catalog_node set attrs = attrs || \'{"policy_tags":["fin"],"policy_tags_own":["fin"]}\'::jsonb where id = $1',
      [METRIC],
    );
    await migrator.query("delete from compiled_sql");
    const admission = createQueryAdmission({ units: 2, heapBytes: 4 });
    let looks = 0;
    const compiledAgain: string[] = [];
    const reports: { checked: number; changed: number }[] = [];
    const apiProcess = () =>
      sharedCompiledSql({
        memory: compiledSqlCache(),
        pool,
        engine: {
          ...engine,
          compile: (input) => {
            compiledAgain.push(input.aql);
            return engine.compile(input);
          },
        },
        admission: {
          slots: 2,
          state: () => {
            looks += 1;
            return admission.state();
          },
        },
        catalog: {
          semanticSourceDigest: fixtureSemanticDigest(),
          fixedCalendarSource: true,
        },
        logger,
        maskingKey: maskingKey("4e".repeat(32)),
        rechecked: (report) => {
          reports.push(report);
          return Promise.resolve();
        },
      });
    const stores = [apiProcess(), apiProcess()] as const;
    const calls: string[] = [];
    const released: (() => void)[] = [];
    try {
      const cookie = await signIn(fixture.built, ["viewer"]);
      const own = await read(
        services([], { compiledSql: stores[0] }).app(),
        PATH,
        { cookie, origin: BASE },
      );
      await ndjson(own);
      await vi.waitFor(async () => {
        const { rowCount } = await migrator.query("select 1 from compiled_sql");
        expect(rowCount).toBeGreaterThan(0);
      });

      // Another reader's queries hold both units, and one more waits.
      const query = async () => {
        released.push(
          await admission.admit({
            reader: "person:other",
            lane: "interactive",
            rank: 0,
            heapBytes: 1,
            signal: new AbortController().signal,
          }),
        );
      };
      await query();
      await query();
      const waiting = query();
      const marked = await ahead(
        services([], { compiledSql: stores[1], engineCalls: calls }).app(),
        cookie,
        randomUUID(),
      );
      await ndjson(marked);
      // anfra ran the stored SQL: nothing was compiled for this read.
      expect(calls).toContain("runCompiled");
      expect(calls).not.toContain("compile");
      expect(calls).not.toContain("queryRows");
      const rows = await rowsOf(marked);
      const decided = (each: Row[]) =>
        each.map(({ action, decision, status, after }) => ({
          action,
          decision,
          status,
          after,
        }));
      expect(decided(rows)).toEqual(decided(await rowsOf(own)));
      expect(rows.map((row) => row.action)).toContain("query");
      expect(rows.map((row) => row.after)).toContainEqual({
        unmasked: [],
        masked: ["fin"],
      });
      expect(new Set(rows.map((row) => row.prefetch_id)).size).toBe(1);
      expect(rows[0]?.prefetch_id).not.toBeNull();

      const looksTwice = async () => {
        const before = looks;
        await vi.waitFor(
          () => {
            expect(looks).toBeGreaterThanOrEqual(before + 2);
          },
          { timeout: 10_000 },
        );
      };
      await looksTwice();
      expect(compiledAgain).toEqual([]);
      // The waiting query runs now: both units are still a reader's.
      released.shift()?.();
      await waiting;
      await looksTwice();
      expect(compiledAgain).toEqual([]);
      for (const release of released.splice(0)) release();
      await stores[1].settled();
      expect(compiledAgain.length).toBeGreaterThan(0);
      expect(reports).toMatchObject([
        { checked: compiledAgain.length, changed: 0 },
      ]);
    } finally {
      for (const release of released) release();
      for (const store of stores) await store.close();
      await migrator.query("delete from compiled_sql");
    }
  });

  it("opens no page the person's own read would not, and is refused and recorded alike", async () => {
    const { app } = services();
    const target = app();
    const cookie = await signIn(fixture.built, ["viewer"]);
    const name = randomUUID();
    const own = await read(target, "finance/costs", { cookie, origin: BASE });
    const marked = await ahead(target, cookie, name, {}, "finance/costs");
    expect(marked.status).toBe(own.status);
    expect([403, 404]).toContain(marked.status);
    expect((await rowsOf(marked)).map((row) => row.decision)).toEqual(
      (await rowsOf(own)).map((row) => row.decision),
    );
    // A refused page cannot be reported as opened.
    expect(
      await opened(
        target,
        { cookie, origin: BASE },
        { prefetch: name },
        "finance/costs",
      ),
    ).toBe(false);
    // No credential, no read and no opening.
    expect((await read(target, PATH, { [PREFETCH_HEADER]: name })).status).toBe(
      401,
    );
    expect((await open(target, {}, { prefetch: name })).status).toBe(401);
  });

  it("is opened once, by the same person, for the same page and filters, within the window", async () => {
    const { app } = services();
    const target = app();
    const cookie = await signIn(fixture.built, ["viewer"]);
    const headers = { cookie, origin: BASE };
    const filters = { period: "last_30_days" };
    const [definition, name] = [randomUUID(), randomUUID()];
    const page = await from(target, `/api/v1/pages/${PATH}`, {
      headers: { cookie, [PREFETCH_HEADER]: definition },
    });
    const data = await ahead(target, cookie, name, { filters });
    await data.text();
    const ids = [
      (await rowsOf(page))[0]?.prefetch_id,
      (await rowsOf(data))[0]?.prefetch_id,
    ];
    expect(new Set([...ids, definition, name]).size).toBe(4);

    const other = await signIn(fixture.built, ["viewer"]);
    const ignored: Parameters<typeof open>[] = [
      [target, { cookie: other, origin: BASE }, { prefetch: name, filters }],
      [target, headers, { prefetch: name, filters }, "sales/alerts"],
      [target, headers, { prefetch: definition, filters }],
      [target, headers, { prefetch: name }],
      [target, headers, { prefetch: name, filters: { period: "last_7_days" } }],
    ];
    for (const each of ignored) expect(await opened(...each)).toBe(false);
    for (const id of ids) expect(await openings(id)).toBe(0);

    const taken = { prefetch: name, filters };
    const answers = await Promise.all([
      opened(target, headers, taken),
      opened(target, headers, taken),
    ]);
    expect(answers.toSorted()).toEqual([false, true]);
    expect(await opened(target, headers, taken)).toBe(false);
    // The definition is never reported: the visit the app records counts.
    expect(await Promise.all(ids.map(openings))).toEqual([0, 1]);

    // Too late: the same page a window ago.
    const late = randomUUID();
    const old = await ahead(target, cookie, late);
    await old.text();
    const id = (await rowsOf(old))[0]?.prefetch_id;
    const client = await migrator.connect();
    try {
      const { rows } = await client.query<{ principal_id: string }>(
        "select principal_id from audit_event where prefetch_id=$1 limit 1",
        [id],
      );
      const past = randomUUID();
      const person: Principal = {
        ...inBrowser(["viewer"]),
        id: rows[0]?.principal_id ?? "",
      };
      const pastId = prefetching(person, past, PATH, {}).prefetch?.id;
      await client.query(
        `insert into audit_event(at,principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,prefetch_id)
          values(now() - make_interval(secs => $1::int + 1),'person',$2,'browser',$3,'view','page',$4,'allow','ok',$5)`,
        [
          OPENED_WITHIN_SECONDS,
          person.id,
          randomUUID(),
          `page:${PATH}`,
          pastId,
        ],
      );
      expect(await opened(target, headers, { prefetch: past })).toBe(false);
    } finally {
      client.release();
    }
  });

  it("goes as the page's own read from the click on, even before its first row is written", async () => {
    const hurried: string[] = [];
    const openedPages = createOpenedPages({
      pool,
      audit: fixture.audit,
      limiter: createRateLimiter(pool),
      hurry: (id) => hurried.push(id),
    });
    const who = inBrowser(["viewer"]);
    const other = { ...who, id: `${who.id}-other` };
    const name = randomUUID();
    const id = prefetching(who, name, PATH, {}).prefetch?.id;
    expect(id).toBeDefined();
    expect(
      await openedPages.record(who, PATH, randomUUID(), { prefetch: name }),
    ).toEqual({ opened: false });
    expect(hurried).toEqual([id]);
    expect(await openings(id)).toBe(0);
    // Someone else naming it lifts an id of their own, which no read has.
    await openedPages.record(other, PATH, randomUUID(), { prefetch: name });
    expect(hurried).toHaveLength(2);
    expect(hurried[1]).not.toBe(id);
  });

  it("is a mark only a person's own browser session can set", async () => {
    const name = randomUUID();
    const own = inBrowser(["viewer"]);
    expect(prefetching(own, name, PATH).prefetch).toBeDefined();
    for (const body of [{ plan: true }, { blocks: ["0.0"] }])
      expect(prefetching(own, name, PATH, body).prefetch).toBeUndefined();
    for (const header of [undefined, "", "yes", `${name} `])
      expect(prefetching(own, header, PATH).prefetch).toBeUndefined();
    const others: Principal[] = [
      person(["viewer"]),
      { ...own, via: "api", connection: { kind: "api_key", id: name } },
      { ...own, via: "mcp" },
      { ...own, kind: "service_account" },
      anonymousPrincipal({ version: 1, roles: ["viewer"] }, "browser"),
      {
        ...own,
        impersonation: {
          id: name,
          actor_person_id: "admin",
          actor_session_id: "admin",
          expires_at: new Date(Date.now() + 900_000).toISOString(),
        },
      },
    ];
    // Nor can any of them say one was opened: nothing is looked up or written.
    const never = () => Promise.reject(new Error("nothing may be asked"));
    const openedPages = createOpenedPages({
      pool: { query: never } as never,
      audit: { record: never },
      limiter: { take: never } as never,
    });
    for (const who of others) {
      expect(prefetching(who, name, PATH)).toBe(who);
      expect(
        await openedPages.record(who, PATH, randomUUID(), { prefetch: name }),
      ).toEqual({ opened: false });
    }

    // An API key that sends the header reads, and counts, as it always does.
    const keys = await withApiKeys({ roles: ["viewer"] });
    const { key } = await keys.make();
    const { app } = services();
    const answer = await read(app(keys.built.auth), PATH, {
      authorization: `Bearer ${key}`,
      [PREFETCH_HEADER]: name,
    });
    expect(answer.status).toBe(200);
    await answer.text();
    expect(
      (await rowsOf(answer)).every((row) => row.prefetch_id === null),
    ).toBe(true);
  });

  it("takes from the person's browser reads only while half are left, and is refused in silence", async () => {
    const limiter = createRateLimiter(pool);
    const { app, sql } = services([], { limiter });
    const target = app();
    const cookie = await signIn(fixture.built, ["viewer"]);
    const first = await ahead(target, cookie, randomUUID());
    await first.text();
    const { principal_id: id } = (
      await pool.query<{ principal_id: string }>(
        "select principal_id from audit_event where request_id=$1 limit 1",
        [first.headers.get("x-request-id")],
      )
    ).rows[0] ?? { principal_id: "" };
    const who: Principal = { ...inBrowser(["viewer"]), id };
    expect(await inBucket(who, "browser_read")).toBe(1);
    // This window and the next, so a window turning mid test meets it too.
    await migrator.query(
      `insert into query_rate (principal_kind, principal_id, window_start, count, bucket)
       select 'person', $1, to_timestamp(floor(extract(epoch from now()) / 60) * 60) + make_interval(secs => step * 60), $2, 'browser_read'
       from generate_series(0, 1) as step
       on conflict (bucket, principal_kind, principal_id, window_start) do update set count = excluded.count`,
      [id, PREFETCH_BELOW],
    );
    const before = await inBucket(who, "browser_read");
    const ran = sql.length;
    const refused = await ahead(target, cookie, randomUUID(), {
      filters: { period: "last_7_days" },
    });
    expect(refused.status).toBe(204);
    expect(await refused.text()).toBe("");
    // Nothing planned, run or counted against the pages they open.
    expect(sql).toHaveLength(ran);
    expect(await rowsOf(refused)).toEqual([]);
    expect(await inBucket(who, "browser_read")).toBe(before);
    const own = await read(target, PATH, { cookie, origin: BASE });
    expect(own.status).toBe(200);
    await own.text();
    expect(await inBucket(who, "browser_read")).toBe(before + 1);
  });

  it("never takes more than its half when many go at once", async () => {
    const limiter = createRateLimiter(pool);
    const who = inBrowser(["viewer"]);
    await migrator.query(
      `insert into query_rate (principal_kind, principal_id, window_start, count, bucket)
       select 'person', $1, to_timestamp(floor(extract(epoch from now()) / 60) * 60) + make_interval(secs => step * 60), $2, 'browser_read'
       from generate_series(0, 1) as step`,
      [who.id, PREFETCH_BELOW - 3],
    );
    const before = await inBucket(who, "browser_read");
    const taken = await Promise.all(
      Array.from({ length: 12 }, () =>
        limiter.take(who, "browser_read", "prefetch"),
      ),
    );
    const allowed = taken.filter((each) => each.allowed).length;
    // At most three in a window; a window turning mid test allows three more.
    expect([3, 6]).toContain(allowed);
    expect(await inBucket(who, "browser_read")).toBe(before + allowed);
  });
});

describe("a read as someone else", () => {
  /** A real impersonation, made as the admin's view-as button makes it. */
  async function viewingAs(roles: string[]) {
    const admin = `page-admin-${randomUUID()}`;
    const member = `page-member-${randomUUID()}`;
    await migrator.query(
      `insert into "user"(id,name,email,provider,email_verified_at_sign_in) values
        ($1,'Admin',$1 || '@example.com','dev',true),
        ($2,'Member',$2 || '@example.com','dev',true)`,
      [admin, member],
    );
    await migrator.query(
      `insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values
        ($1 || '@example.com','dev','{admin}','test',$1,now()),
        ($2 || '@example.com','dev',$3::text[],'test',$2,now())`,
      [admin, member, roles],
    );
    await migrator.query(
      `insert into session(id,user_id,token,expires_at,updated_at) values
        ($1,$1,$1,now()+interval '1 hour',now()),
        ($2,$2,$2,now()+interval '10 minutes',now())`,
      [admin, member],
    );
    const started = await pool.query<{ id: string }>(
      "select impersonation_start($1,$2,$3) as id",
      [admin, member, randomUUID()],
    );
    const id = String(started.rows[0]?.id);
    const principal: Principal = {
      kind: "person",
      id: member,
      roles,
      attributes: {},
      via: "browser",
      client_id: null,
      connection: { kind: "session", id: member },
      impersonation: {
        id,
        actor_person_id: admin,
        actor_session_id: admin,
        expires_at: new Date(Date.now() + 900_000).toISOString(),
      },
    };
    return { principal, admin, member, id };
  }

  it("reads a page's queries, each decided, linked and recorded on the impersonation", async () => {
    const { pageRead, sql } = services([]);
    const { principal, admin, id } = await viewingAs(["viewer"]);
    const requestId = randomUUID();
    const lines: PageReadLine[] = [];
    await (
      await pageRead.start(principal, "sales/overview", {}, requestId)
    ).run((line) => {
      lines.push(line);
    });
    expect(lines.at(-1)).toMatchObject({ done: true });
    expect(lines.filter((line) => "error" in line)).toEqual([]);
    expect(sql.length).toBeGreaterThan(0);
    // The read's link rows and each query's decision carry the admin as the
    // actor and the impersonation they read under.
    const links = await migrator.query<{
      resource_id: string;
      actor_person_id: string | null;
      impersonation_id: string | null;
    }>(
      "select resource_id, actor_person_id, impersonation_id::text from audit_event where request_id=$1 and action='link_query'",
      [requestId],
    );
    expect(links.rows.length).toBeGreaterThan(0);
    for (const link of links.rows) {
      expect(link).toMatchObject({
        actor_person_id: admin,
        impersonation_id: id,
      });
      const decided = await migrator.query<{ status: string }>(
        "select status from audit_event where request_id::text=$1 and action='query' and impersonation_id::text=$2 order by at",
        [link.resource_id, id],
      );
      expect(decided.rows.map((row) => row.status)).toContain("decided");
    }
  });

  it("records a link row only while the impersonation lasts, and refuses every write action", async () => {
    const { member, id } = await viewingAs(["viewer"]);
    const record = (action: string) =>
      pool.query("select impersonation_record($1,$2,$3)", [
        member,
        randomUUID(),
        JSON.stringify({
          action,
          resource_kind: "query_request",
          resource_id: randomUUID(),
          decision: "allow",
          status: "linked",
        }),
      ]);
    await record("link_query");
    // The api's own write actions, each refused under an impersonation.
    for (const action of [
      "create",
      "remove",
      "run",
      "dry_run",
      "export",
      "discard",
      "set_notification_settings",
      "revoke_connection",
      "sign_out_everywhere",
      "team_alert_decision",
      "access_create",
      "sign_in",
    ])
      await expect(record(action)).rejects.toMatchObject({ code: "42501" });
    await pool.query("select impersonation_end($1::uuid,$2,$3::uuid)", [
      id,
      "return",
      randomUUID(),
    ]);
    // An ended impersonation records nothing, a link row included.
    await expect(record("link_query")).rejects.toThrow();
  });
});

describe("the route around the stream", () => {
  it("keeps the default send rule for the plan and a refusal, and leaves only the stream to its own", async () => {
    const target = services().app();
    const viewer = await signIn(fixture.built, ["viewer"]);
    const headers = { cookie: viewer, origin: BASE };
    sendRules.length = 0;
    const plan = await read(target, "sales/overview", headers, { plan: true });
    expect(plan.status).toBe(200);
    await plan.text();
    const refused = await read(target, "finance/costs", headers);
    expect(refused.status).toBe(404);
    await refused.text();
    const streamed = await read(target, "sales/overview", headers);
    expect(streamed.status).toBe(200);
    await streamed.text();
    expect(sendRules).toEqual([
      { status: 200, limited: true },
      { status: 404, limited: true },
      { status: 200, limited: false },
    ]);
  });

  it("logs a failure after the stream started without its message or any line", async () => {
    const lines: string[] = [];
    const secret = "row-value-4711";
    const target = services([], {
      log: createLogger("debug", (line) => lines.push(line)),
      // The second line looks like a stack frame and must still stay out.
      failEmit: new Error(`the sink broke\n    at ${secret}`),
    }).app();
    const viewer = await signIn(fixture.built, ["viewer"]);
    const response = await read(target, "sales/overview", {
      cookie: viewer,
      origin: BASE,
    });
    expect(response.status).toBe(200);
    // The body is cut short: no done line follows.
    await expect(response.text()).rejects.toThrow();
    const reads = () =>
      lines
        .map((line) => JSON.parse(line) as { msg: string })
        .filter(({ msg }) => msg.startsWith("page read"));
    await expect.poll(() => reads().length).toBeGreaterThan(0);
    expect(reads()).toEqual([
      {
        time: expect.any(String) as unknown,
        level: "error",
        msg: "page read failed mid stream",
        request_id: expect.any(String) as unknown,
        error: "Error",
        stack: expect.stringContaining("page-read_security_test") as unknown,
      },
    ]);
    const text = lines.join("\n");
    expect(text).not.toContain(secret);
    expect(text).not.toContain("tile:0:current");
  });
});

describe("an alerts block", () => {
  it("answers each reader's rules in the read as GET /api/v1/alerts does, decided and audited alike", async () => {
    const { pageRead } = services([], { alerts: fixture.service });
    const columns =
      "action, resource_kind, resource_id, decision, reason, dataset, metrics, aql_hash, sql_hash, rows, status, error";
    /** The audit rows written while `work` runs, without request ids. */
    async function audited(work: () => Promise<unknown>) {
      const before = await migrator.query<{ id: string }>(
        "select coalesce(max(id), 0)::text as id from audit_event",
      );
      const answer = await work();
      const rows = await migrator.query<Record<string, unknown>>(
        `select ${columns}, request_id::text as request from audit_event where id > $1 order by id`,
        [before.rows[0]?.id ?? "0"],
      );
      return { answer, rows: rows.rows };
    }
    const shape = (rows: readonly Record<string, unknown>[]) =>
      rows
        .map((row) =>
          JSON.stringify(
            Object.entries(row).filter(([column]) => column !== "request"),
          ),
        )
        .sort();
    for (const roles of [["viewer"], ["admin"]]) {
      const reader: Principal = { ...person(roles), via: "browser" };
      // The route's own call: GET /api/v1/alerts?rules=... for this reader.
      const own = await audited(() =>
        fixture.service.evaluate(reader, ALERT_RULES),
      );
      const requestId = randomUUID();
      const lines: PageReadLine[] = [];
      const read = await audited(async () => {
        const started = await pageRead.start(
          reader,
          "sales/alerts",
          { inline_complete: true },
          requestId,
        );
        expect(started.alerts).toEqual([{ block: "0.0", rules: ALERT_RULES }]);
        await started.run((line) => {
          lines.push(line);
        });
      });
      const line = lines.find(
        (each) => "block" in each && each.part === ALERTS_PART,
      );
      expect(line).toEqual({
        block: "0.0",
        part: ALERTS_PART,
        alerts: own.answer,
      });
      // A rule hidden from the reader and one never declared answer alike:
      // neither is in the line, as neither is in the route's answer.
      expect(
        (own.answer as { rule: string }[]).map(({ rule }) => rule),
      ).toEqual(roles[0] === "admin" ? [RULE.name, "restricted"] : [RULE.name]);
      // The same decisions and rows, plus the page's own view and a link
      // from the read to each value query; the rules' rows are the read's.
      const links = read.rows.filter((row) => row.action === "link_query");
      const pageView = read.rows.filter((row) => row.resource_kind === "page");
      expect(pageView).toHaveLength(1);
      expect(
        shape(
          read.rows.filter(
            (row) =>
              row.action !== "link_query" && row.resource_kind !== "page",
          ),
        ),
      ).toEqual(shape(own.rows));
      // Each value query writes its decided and ok rows; the read links each.
      const queries = own.rows.filter(
        (row) =>
          row.action === "query" &&
          row.resource_kind === "dataset" &&
          row.status === "decided",
      );
      expect(queries.length).toBeGreaterThan(0);
      expect(links).toHaveLength(queries.length);
      for (const { resource_id } of links) {
        const linked = await migrator.query<{ status: string }>(
          "select status from audit_event where request_id::text=$1 and action='query' order by at",
          [resource_id],
        );
        expect(linked.rows.map((row) => row.status)).toEqual(["decided", "ok"]);
      }
      for (const row of [...links, ...pageView])
        expect(row.request).toBe(requestId);
      for (const row of read.rows.filter(
        (each) => each.resource_kind === "alert_rule",
      ))
        expect(row.request).toBe(requestId);
    }
  });

  it("carries a browser session's alerts on the read's one token, with the same answer and rows, and charges any other caller each value query", async () => {
    const { pageRead } = services([], { alerts: fixture.service });
    const readAlerts = async (reader: Principal) => {
      const requestId = randomUUID();
      const lines: PageReadLine[] = [];
      await (
        await pageRead.start(
          reader,
          "sales/alerts",
          { inline_complete: true },
          requestId,
        )
      ).run((line) => {
        lines.push(line);
      });
      const statuses = await migrator.query<{ status: string }>(
        `select e.status from audit_event l join audit_event e
           on e.request_id::text = l.resource_id and e.action = 'query'
         where l.request_id = $1 and l.action = 'link_query' order by e.status`,
        [requestId],
      );
      return {
        line: lines.find(
          (each) => "block" in each && each.part === ALERTS_PART,
        ),
        statuses: statuses.rows.map((row) => row.status),
      };
    };
    const browser = inBrowser(["viewer"]);
    const token = person(["viewer"]);
    const own = await fixture.service.evaluate(browser, ALERT_RULES);
    const inRead = await readAlerts(browser);
    expect(inRead.line).toMatchObject({ alerts: own });
    // Each value query is still decided and audited, and linked to the read.
    expect(inRead.statuses.length).toBeGreaterThan(0);
    expect(
      inRead.statuses.filter((status) => status === "decided"),
    ).toHaveLength(inRead.statuses.length / 2);
    // The route's own evaluation paid its value queries; the read paid one
    // browser token and nothing more.
    const routeTokens = inRead.statuses.length / 2;
    expect(await inBucket(browser, "query")).toBe(routeTokens);
    expect(await inBucket(browser, "browser_read")).toBe(1);
    // An OAuth token's read pays each value query, as the route does.
    const viaToken = await readAlerts(token);
    expect(viaToken.line).toMatchObject({ alerts: own });
    expect(await inBucket(token, "query")).toBe(1 + routeTokens);
    expect(await inBucket(token, "browser_read")).toBe(0);
  });

  it("refuses an alerts block that would take a read past its alert query cap, and runs the blocks before it", async () => {
    const { pageRead } = services([], { alerts: fixture.service });
    const lines: PageReadLine[] = [];
    const started = await pageRead.start(
      inBrowser(["viewer"]),
      "sales/many-alerts",
      { inline_complete: true },
      randomUUID(),
    );
    expect(started.alerts.map(({ block }) => block)).toEqual(["0.0"]);
    await started.run((line) => {
      lines.push(line);
    });
    const alertLines = lines.flatMap((line) =>
      "block" in line && line.part === ALERTS_PART ? [line] : [],
    );
    expect(alertLines).toHaveLength(2);
    expect(alertLines.find((line) => line.block === "0.0")).toHaveProperty(
      "alerts",
    );
    expect(alertLines.find((line) => line.block === "0.1")).toMatchObject({
      error: {
        status: 400,
        code: "page.too_many_queries",
        field: "rules",
        value: 42,
        suggestion: "Move this alerts block to a sub page: 0.1.",
      },
    });
  });

  it("reads no alerts for an anonymous visitor", async () => {
    const { pageRead } = services([], { alerts: fixture.service });
    const started = await pageRead.start(
      anonymousPrincipal({ version: 1, roles: ["viewer"] }, "api"),
      "sales/alerts",
      {},
      randomUUID(),
    );
    expect(started.alerts).toEqual([]);
  });

  it("reads no alerts for a preview or export render, which asks GET /api/v1/alerts where its renderer checks them", async () => {
    // The renderer (stack/runner report_previews.py) checks an alerts block's
    // rules and its answer's datasets only on GET /api/v1/alerts, so the
    // server keeps a render's alerts out of its read, whatever the page asks.
    const { pageRead } = services([], { alerts: fixture.service });
    const preview: Principal = {
      ...person(["viewer"]),
      kind: "service_account",
      id: "report_preview",
      via: "api",
    };
    const exported: Principal = {
      ...person(["viewer"]),
      via: "api",
      page_export: {
        id: randomUUID(),
        catalog_datasets: ["sales"],
        query_datasets: ["sales"],
        row_scopes: { sales: null },
        alert_sources: {},
        record_sources: {},
        alert_rules: [...ALERT_RULES],
        reference_date: "2026-11-28",
        conditions: [],
        format: "pdf",
        filters: [],
      },
    };
    for (const principal of [preview, exported]) {
      const requestId = randomUUID();
      const started = await pageRead.start(
        principal,
        "sales/alerts",
        { inline_complete: true },
        requestId,
      );
      expect(started.alerts).toEqual([]);
      const lines: PageReadLine[] = [];
      await started.run((line) => {
        lines.push(line);
      });
      expect(
        lines.filter((line) => "part" in line && line.part === ALERTS_PART),
      ).toEqual([]);
      const evaluated = await migrator.query(
        "select 1 from audit_event where request_id=$1 and (resource_kind='alert_rule' or action='link_query')",
        [requestId],
      );
      expect(evaluated.rows).toEqual([]);
    }
  });
});

describe("each planned query", () => {
  it("is decided and audited on its own, linked to the read, beside the page decision", async () => {
    const requestId = randomUUID();
    const { plan } = await readLines(
      person(["viewer"]),
      "sales/overview",
      requestId,
    );
    const linked = await migrator.query<{ resource_id: string }>(
      "select resource_id from audit_event where request_id=$1 and action='link_query'",
      [requestId],
    );
    expect(linked.rows).toHaveLength(plan.queries.length);
    for (const { resource_id } of linked.rows) {
      const own = await migrator.query<{ status: string }>(
        "select status from audit_event where request_id::text=$1 and action='query' order by at",
        [resource_id],
      );
      expect(own.rows.map((row) => row.status)).toEqual(["decided", "ok"]);
    }
    const decided = await migrator.query(
      "select 1 from audit_event where request_id=$1 and action='view' and resource_kind='page' and decision='allow'",
      [requestId],
    );
    expect(decided.rows).toHaveLength(1);
  });

  it("decides and scopes an entity page's tab exactly as its parent, for the same entity", async () => {
    const finance = person(["viewer", "finance_viewer"]);
    const requestId = randomUUID();
    const tab = await readLines(finance, "markets/DK/gross", requestId);
    const parent = await readLines(finance, "markets/DK");
    // The tab's queries are its parent's. The market is each query's input
    // filter, as the browser sends it, not part of its AQL, so the proof is
    // the SQL each one compiled to: the same market filter on every query.
    expect(tab.plan.queries.map((query) => query.aql)).toEqual(
      parent.plan.queries.map((query) => query.aql),
    );
    expect(tab.plan.queries.length).toBeGreaterThan(0);
    expect(tab.sql).toHaveLength(tab.plan.queries.length);
    expect([...tab.sql].sort()).toEqual([...parent.sql].sort());
    for (const each of tab.sql) {
      expect(each).toContain("shipping_country_code");
      expect(each).toContain("'DK'");
    }
    const other = await readLines(finance, "markets/SE/gross");
    expect(other.plan.queries.length).toBeGreaterThan(0);
    expect(other.sql).toHaveLength(other.plan.queries.length);
    for (const each of other.sql) {
      expect(each).toContain("shipping_country_code");
      expect(each).toContain("'SE'");
      expect(each).not.toContain("'DK'");
    }
    const decided = await migrator.query(
      "select resource_id from audit_event where request_id=$1 and action='view' and resource_kind='page' and decision='allow'",
      [requestId],
    );
    expect(decided.rows).toEqual([{ resource_id: `page:${MARKET_GROSS}` }]);
    // The tab's own audience is everyone; its parent is finance's, so a
    // viewer is refused the tab like a missing page, and the refusal is audited.
    const refusedId = randomUUID();
    await expect(
      readLines(person(["viewer"]), "markets/DK/gross", refusedId),
    ).rejects.toMatchObject({ code: "page_not_found" });
    await expect(
      readLines(person(["viewer"]), "markets/DK"),
    ).rejects.toMatchObject({ code: "page_not_found" });
    const denied = await migrator.query(
      "select resource_id, decision from audit_event where request_id=$1 and resource_kind='page'",
      [refusedId],
    );
    expect(denied.rows).toEqual([
      { resource_id: `page:${MARKET_GROSS}`, decision: "deny" },
    ]);
  });

  it("reads an entity value equal to a tab slug as the parent's entity, and the tab for that value as the tab", async () => {
    const finance = person(["viewer", "finance_viewer"]);
    // markets/gross is the market "gross" on the parent page, not the tab.
    const parentId = randomUUID();
    const parent = await readLines(finance, "markets/gross", parentId);
    expect(parent.plan.queries.length).toBeGreaterThan(0);
    expect(parent.sql).toHaveLength(parent.plan.queries.length);
    for (const each of parent.sql) expect(each).toContain("'gross'");
    // markets/gross/gross is the tab "gross" of the market "gross".
    const tabId = randomUUID();
    const tab = await readLines(finance, "markets/gross/gross", tabId);
    expect(tab.sql).toHaveLength(tab.plan.queries.length);
    expect([...tab.sql].sort()).toEqual([...parent.sql].sort());
    for (const [requestId, resource] of [
      [parentId, `page:${MARKET}`],
      [tabId, `page:${MARKET_GROSS}`],
    ] as const) {
      const decided = await migrator.query(
        "select resource_id from audit_event where request_id=$1 and action='view' and resource_kind='page' and decision='allow'",
        [requestId],
      );
      expect(decided.rows).toEqual([{ resource_id: resource }]);
    }
  });

  it("stays a plain filtered select on a row-ruled dataset, which the row-plan proof accepts", async () => {
    await migrator.query(
      "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','true'::jsonb) where id='dataset:ecommerce_sales'",
    );
    const denmark = { ...person(["viewer"]), attributes: { markets: ["DK"] } };
    const { plan, lines, sql } = await readLines(
      denmark,
      "sales/gross",
      randomUUID(),
      [COUNTRY],
    );
    // The period, its complete days and the comparison are one query each,
    // never filtered measures.
    expect(plan.queries).toHaveLength(3);
    for (const query of plan.queries) expect(query.aql).not.toContain("where(");
    expect(parts(lines).map((line) => "answer" in line)).toEqual([
      true,
      true,
      true,
    ]);
    expect(sql).toHaveLength(3);
    for (const each of sql)
      await expect(
        verifyRowPlan(each, [{ ...COUNTRY, values: ["DK"] }], JOINS),
      ).resolves.toBeUndefined();
  });

  it("answers a row-ruled reader every ordinary figure and leaves the limited one beside it out", async () => {
    await migrator.query(
      "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','true'::jsonb) where id='dataset:ecommerce_sales'",
    );
    const denmark = { ...person(["viewer"]), attributes: { markets: ["DK"] } };
    const answer = await services([COUNTRY]).pageService.getPage(
      denmark,
      GROSS_LIMITED.path,
      randomUUID(),
    );
    expect(answer.sections).toEqual([
      {
        blocks: [
          { kpi_tiles: { metrics: [GROSS] } },
          { trend: { metrics: [GROSS] } },
          { table: { rows: COUNTRY_FIELD, columns: [GROSS] } },
        ],
      },
    ]);
    // The table's rows, as the catalog lists them.
    const rows = `dimension:${COUNTRY_FIELD}`;
    await migrator.query(
      "insert into catalog_node(id,kind,layer,name,attrs,datasets) values ($1,'dimension','semantic',$2,'{}'::jsonb,array['ecommerce_sales'])",
      [rows, COUNTRY_FIELD],
    );
    const { plan, lines, sql } = await readLines(
      denmark,
      GROSS_LIMITED.path,
      randomUUID(),
      [COUNTRY],
    ).finally(() =>
      migrator.query("delete from catalog_node where id=$1", [rows]),
    );
    for (const query of plan.queries) expect(query.aql).not.toContain("where(");
    expect(
      parts(lines)
        .map((line) => [line.part, "answer" in line])
        .sort(),
    ).toEqual([
      ["table", true],
      ["tile:0:comparison", true],
      ["tile:0:current", true],
      ["tile:0:whole", true],
      ["trend:0:comparison", true],
      ["trend:0:current", true],
    ]);
    for (const each of sql)
      await expect(
        verifyRowPlan(each, [{ ...COUNTRY, values: ["DK"] }], JOINS),
      ).resolves.toBeUndefined();
  });

  it("plans no part of a total of the shown rows, whose query narrowed to their keys is decided, audited and row-ruled as any other", async () => {
    await migrator.query(
      "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','true'::jsonb) where id='dataset:ecommerce_sales'",
    );
    const denmark = { ...person(["viewer"]), attributes: { markets: ["DK"] } };
    const dimension = `dimension:${COUNTRY_FIELD}`;
    await migrator.query(
      "insert into catalog_node(id,kind,layer,name,attrs,datasets) values ($1,'dimension','semantic',$2,'{}'::jsonb,array['ecommerce_sales'])",
      [dimension, COUNTRY_FIELD],
    );
    const { plan, lines } = await readLines(
      denmark,
      ROWS_TOTAL.path,
      randomUUID(),
      [COUNTRY],
    ).finally(() =>
      migrator.query("delete from catalog_node where id=$1", [dimension]),
    );
    // The total needs the rows' keys, so the read plans the rows alone.
    expect(
      plan.queries.flatMap((query) => query.parts.map(({ part }) => part)),
    ).toEqual(["table"]);
    const [table] = parts(lines);
    if (table === undefined || !("answer" in table))
      throw new Error("The table was not answered");
    const { fields, records } = table.answer.result;
    const keys = records.map(
      (row) => row[fields.indexOf("shipping_country_code")],
    );
    expect(keys).toEqual(["DK"]);
    // The browser's own query of the total: the page's input with the keys
    // as one filter more. A key the rule hides adds nothing to it.
    const { queries, sql } = services([COUNTRY]);
    const { aql } = tableTotalQuery([GROSS.metric], {
      date: null,
      range: { start: "2026-01-01", end: "2026-12-31" },
    });
    const total = (values: string[]) =>
      queries.queryDataset(denmark, {
        dataset: GROSS.dataset,
        aql,
        input: {
          filters: [{ field: COUNTRY_FIELD, operator: "is", values }],
          conditions: [],
          sorts: [],
          dateDrills: [],
        },
      });
    const shown = await total(["DK"]);
    const widened = await total(["DK", "SE", "NO"]);
    expect(shown.result.records[0]?.[0]).not.toBeNull();
    expect(widened.result).toEqual(shown.result);
    for (const answer of [shown, widened]) {
      const audited = await migrator.query<{ status: string }>(
        "select status from audit_event where request_id::text=$1 and action='query' order by at",
        [answer.request_id],
      );
      expect(audited.rows.map((row) => row.status)).toEqual(["decided", "ok"]);
    }
    expect(sql).toHaveLength(2);
    for (const each of sql)
      await expect(
        verifyRowPlan(each, [{ ...COUNTRY, values: ["DK"] }], JOINS),
      ).resolves.toBeUndefined();
  });

  it.each([
    ["text", COUNTRY_FIELD],
    ["truefalse", "fct_orders_base__order_lines.is_gift_card"],
    ["number", "fct_orders_base__order_lines.quantity"],
  ])(
    "matches a %s key of the shown rows on real anfra: each row's key totals that row",
    async (type, field) => {
      const { queries } = services([]);
      const reader = person(["viewer"]);
      const sent = { filters: [], conditions: [], sorts: [], dateDrills: [] };
      const name = field.slice(field.indexOf(".") + 1);
      const { result, columns } = await queries.queryDataset(reader, {
        dataset: GROSS.dataset,
        aql: `explore { dimensions { ${name}: ${field} } measures { ${GROSS.metric} } }`,
        input: sent,
      });
      expect(columns[0]?.semantic_type).toBe(type);
      const rows = result.records
        .map(([id, value]) => ({ id, value }))
        .filter(({ id }) => id !== null)
        .slice(0, 3);
      expect(rows.length).toBeGreaterThan(0);
      const total = async (shown: typeof rows) => {
        const narrowed = tableRowsFilter("id", shown, { masked: false, type });
        if (!("filter" in narrowed)) throw new Error(narrowed.missing);
        const { aql } = tableTotalQuery([GROSS.metric], {
          date: null,
          range: { start: "2026-01-01", end: "2026-12-31" },
        });
        const answer = await queries.queryDataset(reader, {
          dataset: GROSS.dataset,
          aql,
          input: { ...sent, filters: [{ ...narrowed.filter, field }] },
        });
        return Number(answer.result.records[0]?.[0] ?? 0);
      };
      for (const row of rows)
        expect(await total([row])).toBeCloseTo(Number(row.value ?? 0), 2);
      expect(await total(rows)).toBeCloseTo(
        rows.reduce((sum, { value }) => sum + Number(value ?? 0), 0),
        2,
      );
    },
  );

  it("decides a merged query's masking per reader exactly as each part's own query", async () => {
    // A merged scalar query holds only measures. Over a masked column an
    // aggregate the tag allows runs unmasked and any other is refused, so
    // each part must match its own query's answer, masked_fields included.
    await migrator.query(
      `update catalog_node set attrs = attrs || '{"policy_tags":["fin"],"policy_tags_own":["fin"]}'::jsonb where id = $1`,
      [METRIC],
    );
    const queries = ownQueries();
    for (const reader of [
      person(["viewer"]),
      person(["viewer", "fin_reader"]),
    ]) {
      const { plan, lines } = await readLines(reader, "sales/overview");
      expect(plan.queries).toHaveLength(1);
      expect(plan.queries[0]?.aql).toContain("| where(");
      const { pageRead } = services();
      const started = await pageRead.start(
        reader,
        "sales/overview",
        {},
        randomUUID(),
      );
      expect(parts(lines)).toHaveLength(3);
      for (const ask of started.asks) {
        if (ask.kind !== "scalar") throw new Error("Expected scalar asks");
        const own = await queries.queryDataset(reader, {
          dataset: ask.dataset,
          aql: scalarAql(ask.metric, ask.date, ask.range),
          input: ask.input,
        });
        const line = parts(lines).find((each) => each.part === ask.part);
        if (line === undefined || !("answer" in line))
          throw new Error(`${ask.part} was not answered`);
        expect(line.answer.result).toEqual(own.result);
        expect(line.answer.masked_fields).toEqual(own.masked_fields);
        expect(own.result.records[0]?.[0]).not.toBeNull();
      }
    }
  });

  it("refuses each part as its own query is refused when its mask forbids the sum", async () => {
    policies = masking("count_only");
    await migrator.query(
      `update catalog_node set attrs = attrs || '{"policy_tags":["fin"],"policy_tags_own":["fin"]}'::jsonb where id = $1`,
      [METRIC],
    );
    const viewer = person(["viewer"]);
    const { lines } = await readLines(viewer, "sales/overview");
    const { pageRead } = services();
    const started = await pageRead.start(
      viewer,
      "sales/overview",
      {},
      randomUUID(),
    );
    for (const ask of started.asks)
      if (ask.kind === "scalar")
        await expect(
          ownQueries().queryDataset(viewer, {
            dataset: ask.dataset,
            aql: scalarAql(ask.metric, ask.date, ask.range),
            input: ask.input,
          }),
        ).rejects.toMatchObject({ status: 403, code: "masked_field_use" });
    expect(parts(lines)).toEqual([
      expect.objectContaining({
        part: "tile:0:current",
        error: expect.objectContaining({
          status: 403,
          code: "masked_field_use",
        }) as unknown,
      }),
      expect.objectContaining({
        part: "tile:0:comparison",
        error: expect.objectContaining({ code: "masked_field_use" }) as unknown,
      }),
      expect.objectContaining({
        part: "tile:0:whole",
        error: expect.objectContaining({ code: "masked_field_use" }) as unknown,
      }),
    ]);
    expect(lines.at(-1)).toMatchObject({ done: true, queries: 1 });
  });

  it.each([
    ["sales/trend", {}],
    ["sales/year-trend", { filters: { period: "last_month" } }],
  ] as const)(
    "masks each window of a merged series per reader exactly as the window's own query: %s",
    async (path, search) => {
      // A trend's period and prior year run as one query of filtered measures;
      // each window must match its own query's answer, masked_fields included,
      // or be refused with exactly its own query's refusal, windows that share
      // a whole month too.
      await migrator.query(
        `update catalog_node set attrs = attrs || '{"policy_tags":["fin"],"policy_tags_own":["fin"]}'::jsonb where id = $1`,
        [METRIC],
      );
      const queries = ownQueries();
      let rows = 0;
      const refused: number[] = [];
      for (const reader of [
        person(["viewer"]),
        person(["viewer", "fin_reader"]),
      ]) {
        refused.push(0);
        const { plan, lines } = await readLines(
          reader,
          path,
          undefined,
          [],
          search,
        );
        expect(plan.queries).toHaveLength(1);
        expect(plan.queries[0]?.aql).toContain(") or (");
        expect(plan.queries[0]?.parts.map((part) => part.part).sort()).toEqual([
          "trend:0:comparison",
          "trend:0:current",
        ]);
        const { pageRead } = services();
        const started = await pageRead.start(
          reader,
          path,
          search,
          randomUUID(),
        );
        expect(parts(lines)).toHaveLength(2);
        for (const ask of started.asks) {
          if (ask.kind !== "own") throw new Error("Expected series asks");
          const own = await queries
            .queryDataset(reader, {
              dataset: ask.dataset,
              aql: ask.aql,
              input: ask.input,
              ...(ask.limit !== undefined && { limit: ask.limit }),
              ...(ask.page_size !== undefined && { page_size: ask.page_size }),
            })
            .catch((error: unknown) => {
              if (!(error instanceof ServiceError)) throw error;
              return error;
            });
          const line = parts(lines).find((each) => each.part === ask.part);
          if (line === undefined) throw new Error(`${ask.part} has no line`);
          if (own instanceof ServiceError) {
            refused[refused.length - 1] = (refused.at(-1) ?? 0) + 1;
            if (!("error" in line))
              throw new Error(
                `${ask.part} answered where its own query is refused`,
              );
            expect(line.error).toEqual(refusalOf(own));
            continue;
          }
          if (!("answer" in line))
            throw new Error(`${ask.part} was not answered`);
          expect(line.answer.result).toEqual(own.result);
          expect(line.answer.total_rows).toBe(own.total_rows);
          expect(line.answer.masked_fields).toEqual(own.masked_fields);
          rows += own.result.records.length;
        }
        if (path === "sales/year-trend") {
          // The windows overlap: the earlier ends on or after the later starts.
          const [earlier, later] = started.asks
            .flatMap((ask) =>
              ask.kind === "own" && ask.series ? [ask.series.range] : [],
            )
            .sort((a, b) => a.start.localeCompare(b.start));
          expect(earlier && later && earlier.end >= later.start).toBe(true);
        }
      }
      expect(rows).toBeGreaterThan(0);
      // The viewer's own window queries are refused, as the date carries fin;
      // the fin reader's answer.
      expect(refused).toEqual([2, 0]);
    },
  );

  it("refuses each window of a merged series as its own query is refused when its mask forbids the sum", async () => {
    policies = masking("count_only");
    await migrator.query(
      `update catalog_node set attrs = attrs || '{"policy_tags":["fin"],"policy_tags_own":["fin"]}'::jsonb where id = $1`,
      [METRIC],
    );
    const viewer = person(["viewer"]);
    const { lines } = await readLines(viewer, "sales/trend");
    const { pageRead } = services();
    const started = await pageRead.start(
      viewer,
      "sales/trend",
      {},
      randomUUID(),
    );
    for (const ask of started.asks)
      if (ask.kind === "own")
        await expect(
          ownQueries().queryDataset(viewer, {
            dataset: ask.dataset,
            aql: ask.aql,
            input: ask.input,
          }),
        ).rejects.toMatchObject({ status: 403, code: "masked_field_use" });
    expect(
      parts(lines)
        .map((line) => [line.part, "error" in line && line.error.code])
        .sort(),
    ).toEqual([
      ["trend:0:comparison", "masked_field_use"],
      ["trend:0:current", "masked_field_use"],
    ]);
    expect(lines.at(-1)).toMatchObject({ done: true, queries: 1 });
  });

  it("keeps a row-ruled dataset's series windows apart, each a plain filtered select", async () => {
    await migrator.query(
      "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','true'::jsonb) where id='dataset:ecommerce_sales'",
    );
    const denmark = { ...person(["viewer"]), attributes: { markets: ["DK"] } };
    const { plan, lines, sql } = await readLines(
      denmark,
      "sales/gross-trend",
      randomUUID(),
      [COUNTRY],
    );
    expect(plan.queries).toHaveLength(2);
    for (const query of plan.queries) {
      expect(query.aql).not.toContain("where(");
      expect(query.aql).not.toContain(" or ");
    }
    expect(parts(lines).map((line) => "answer" in line)).toEqual([true, true]);
    expect(sql).toHaveLength(2);
    for (const each of sql)
      await expect(
        verifyRowPlan(each, [{ ...COUNTRY, values: ["DK"] }], JOINS),
      ).resolves.toBeUndefined();
  });
});

describe("a comparison beside a masked key column", () => {
  // The fact behind gross sales holds a customer id readers see masked; the
  // metric and its date field read other columns.
  const DATE = `${ORDERS}.order_created_date`;
  const NODES = [
    `dbt_column:${CUSTOMER}`,
    `dimension:${DATE}`,
    `dimension:${COUNTRY_FIELD}`,
    `dimension:${ORDERS}.channel`,
    `dbt_column:${ORDERS}.channel`,
  ];
  const pii = tagPolicy("pii", "Identifies a single person.", {
    mask: "sha256",
    aggregates: "count_only",
  });
  beforeEach(async () => {
    policies = new Map([[pii.tag, pii]]);
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dbt_column', 'mart', 'customer_id', '{"policy_tags":["pii"]}'::jsonb, array['ecommerce_sales']),
              ($2, 'dimension', 'semantic', 'order_created_date', '{}'::jsonb, array['ecommerce_sales']),
              ($3, 'dimension', 'semantic', 'fct_orders_base__orders.shipping_country_code', '{}'::jsonb, array['ecommerce_sales']),
              ($4, 'dimension', 'semantic', 'channel', '{}'::jsonb, array['ecommerce_sales']),
              ($5, 'dbt_column', 'mart', 'channel', '{}'::jsonb, array['ecommerce_sales'])`,
      NODES,
    );
    // A page offers a limited figure only where it can place the field's tags.
    await migrator.query(
      "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'column', 'reads')",
      NODES.slice(3),
    );
  });
  afterEach(async () => {
    await migrator.query(
      "delete from catalog_node where id = any($1::text[])",
      [NODES],
    );
    await migrator.query(
      "update catalog_node set attrs = attrs - 'policy_tags' - 'policy_tags_own' where id = $1",
      [`metric:${GROSS.dataset}.${GROSS.metric}`],
    );
  });

  it("refuses a page whose needed filter is open before any query, and reads it once one value is given", async () => {
    const { app, sql } = services();
    const cookie = await signIn(fixture.built, ["viewer"]);
    const ask = (country?: string[]) =>
      read(
        app(),
        "sales/one-country",
        { cookie, origin: BASE },
        country === undefined ? {} : { filters: { country } },
      );
    for (const country of [undefined, [], ["DK", "SE"]]) {
      const refused = await ask(country);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({
        error: "pages.filter_needed",
        field: "filters.country",
        value: country?.length ?? 0,
        suggestion: expect.stringContaining(
          `query explore { dimensions { ${COUNTRY_FIELD} } } on ${GROSS.dataset}`,
        ) as string,
      });
    }
    expect(sql).toEqual([]);
    const chosen = await ask(["DK"]);
    expect(chosen.status).toBe(200);
    expect((await ndjson(chosen)).length).toBeGreaterThan(1);
  });

  it("refuses several values of a pick: one filter before any query", async () => {
    const country = pages.shell.filters.find(({ name }) => name === "country");
    if (country === undefined) throw new Error("no country filter");
    country.pick = "one";
    try {
      const { app, sql } = services();
      const refused = await read(
        app(),
        "sales/gross-country",
        { cookie: await signIn(fixture.built, ["viewer"]), origin: BASE },
        { filters: { country: ["DK", "SE"] } },
      );
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({
        error: "pages.filter_takes_one",
        field: "filters.country",
        value: 2,
      });
      expect(sql).toEqual([]);
    } finally {
      delete country.pick;
    }
  });

  it.each([
    [{ nonsense: "x" }, "pages.filter_not_offered", "filters.nonsense"],
    [{ period: "last month" }, "pages.filter_value_unknown", "filters.period"],
    [
      { period: "2026-10-01 to 2026-10-31" },
      "pages.filter_value_unknown",
      "filters.period",
    ],
  ])(
    "refuses filters the page cannot read (%j) before any query, planned or run",
    async (filters, error, field) => {
      const { app, sql } = services();
      const headers = {
        cookie: await signIn(fixture.built, ["viewer"]),
        origin: BASE,
      };
      for (const plan of [true, false]) {
        const refused = await read(app(), "sales/gross-country", headers, {
          filters,
          plan,
        });
        expect(refused.status).toBe(400);
        expect(await refused.json()).toMatchObject({ error, field });
      }
      const entity = await read(app(), "sales/gross-country", headers, {
        parameter: "DK",
      });
      expect(entity.status).toBe(400);
      expect(await entity.json()).toMatchObject({
        error: "pages.parameter_unused",
      });
      expect(sql).toEqual([]);
    },
  );

  /** The page as get_page writes it, or its refusal. */
  const written = async (
    reader: Principal,
    country: string[],
    rules: RowRule[] = [],
    customer?: string,
  ) => {
    const { pageService, queries } = services(rules);
    const path = "sales/gross-country";
    const page = await pageService.getPage(reader, path, randomUUID());
    if (customer !== undefined) {
      page.filters = [...page.filters, "customer"];
      page.filter_definitions = [
        ...(page.filter_definitions ?? []),
        {
          name: "customer",
          kind: "dimension",
          dimension: CUSTOMER,
        },
      ];
    }
    try {
      return await createPageMarkdown({
        ui: DEFAULT_UI,
        brand: DEFAULT_NUMBER_BRAND,
        queries,
        catalog: fixture.catalog,
        records: { listByKeys: () => Promise.reject(new Error("unused")) },
        alerts: { evaluate: () => Promise.reject(new Error("unused")) },
        now: () => NOW,
      })(reader, page, {
        country,
        ...(customer !== undefined && { customer: [customer] }),
      });
    } catch (error) {
      return error;
    }
  };

  it("refuses to write a page for a country no row has, and names the ones there are", async () => {
    const reader = person(["viewer"]);
    expect(await written(reader, ["Atlantis"])).toMatchObject({
      status: 400,
      code: "pages.filter_value_unknown",
      field: "filters.country",
      value: "Atlantis",
      suggestion: expect.stringMatching(
        /^Pass filters: .*DK.* on ecommerce_sales[.]$/u,
      ) as string,
    });
    expect(await written(reader, ["dk"])).toMatchObject({
      suggestion: 'Pass filters: {"country":["DK"]}.',
    });
    expect(await written(reader, ["DK"])).toContain("country: DK.");
  });

  it("tells a row-ruled reader nothing of a country hidden from them: it is refused as one that does not exist", async () => {
    await migrator.query(
      "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','true'::jsonb) where id='dataset:ecommerce_sales'",
    );
    const denmark = { ...person(["viewer"]), attributes: { markets: ["DK"] } };
    expect(await written(denmark, ["DK"], [COUNTRY])).toContain("country: DK.");
    // Sweden has orders, for a reader without the rule.
    expect(await written(person(["viewer"]), ["SE"])).toContain("country: SE.");
    const refused = async (country: string) => {
      const error = await written(denmark, [country], [COUNTRY]);
      expect(error).toMatchObject({ code: "pages.filter_value_unknown" });
      const { message, field, value, rule, suggestion } = error as ServiceError;
      const text = JSON.stringify({ message, field, value, rule, suggestion });
      return text.replaceAll(country, "<given>");
    };
    const hidden = await refused("SE");
    expect(hidden).toBe(await refused("ZZ"));
    expect(hidden).toContain("DK");
    expect(hidden).not.toMatch(/NO|FI|DE\b/u);
  });

  it("tells a reader who sees a column masked nothing of which values it has", async () => {
    const DIMENSION = `dimension:${CUSTOMER}`;
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dimension', 'semantic', $2, '{}'::jsonb, array['ecommerce_sales'])`,
      [DIMENSION, CUSTOMER],
    );
    try {
      const nobody = "999999999";
      const open = await written(
        person(["viewer", "pii_reader"]),
        [],
        [],
        nobody,
      );
      expect(open).toMatchObject({
        code: "pages.filter_value_unknown",
        field: "filters.customer",
      });
      const real = /"customer":\["([^"]+)"\]/u.exec(
        String(Reflect.get(open as object, "suggestion")),
      )?.[1];
      if (real === undefined) throw new Error("no customer was named");
      const masked = async (customer: string) => {
        const text = await written(person(["viewer"]), [], [], customer);
        // The blocks answer, as they do without this check, and name no one.
        if (typeof text !== "string") throw text;
        return text;
      };
      const [hit, miss] = [await masked(real), await masked(nobody)];
      expect(miss).not.toContain(real);
      expect(hit.replaceAll(real, "<given>")).toBe(
        miss.replaceAll(nobody, "<given>"),
      );
    } finally {
      await migrator.query("delete from catalog_node where id=$1", [DIMENSION]);
    }
  });

  it("reads every value of a pick: one filter with a default for an empty list, as its refusal says", async () => {
    const country = pages.shell.filters.find(({ name }) => name === "country");
    if (country === undefined) throw new Error("no country filter");
    Object.assign(country, { pick: "one", default: "DK" });
    try {
      const { pageRead } = services();
      const asked = async (filters?: { country: string[] }) => {
        const { asks } = await pageRead.start(
          person(["viewer"]),
          "sales/gross-country",
          filters === undefined ? {} : { filters },
          randomUUID(),
        );
        expect(asks.length).toBeGreaterThan(0);
        return asks.map(({ input }) => JSON.stringify(input));
      };
      for (const input of await asked()) expect(input).toContain(COUNTRY_FIELD);
      for (const input of await asked({ country: [] }))
        expect(input).not.toContain(COUNTRY_FIELD);
    } finally {
      delete country.pick;
      delete country.default;
    }
  });

  const denmark = { filters: { country: "DK" } };
  const DENMARK = [{ field: COUNTRY_FIELD, operator: "is", values: ["DK"] }];
  /** Reads a page as one query of both periods; each part must be its own query's answer. */
  const asOwnQueries = async (
    reader: Principal,
    path: string,
    body: Parameters<typeof readLines>[4] = {},
  ) => {
    const { plan, lines } = await readLines(
      reader,
      path,
      undefined,
      undefined,
      body,
    );
    expect(plan.queries).toHaveLength(1);
    expect(plan.queries[0]?.aql).toContain("| where(");
    const { pageRead } = services();
    const { asks } = await pageRead.start(reader, path, body, randomUUID());
    // A trend reads its period and the comparison, a number its complete days too.
    expect(asks).toHaveLength(path.endsWith("trend") ? 2 : 3);
    const queries = ownQueries();
    for (const ask of asks) {
      const own = await queries.queryDataset(reader, {
        dataset: ask.dataset,
        aql:
          ask.kind === "scalar"
            ? scalarAql(ask.metric, ask.date, ask.range)
            : ask.aql,
        input: ask.input,
        ...(ask.kind === "own" && {
          ...(ask.limit !== undefined && { limit: ask.limit }),
          ...(ask.page_size !== undefined && { page_size: ask.page_size }),
        }),
      });
      expect(own.result.records.length).toBeGreaterThan(0);
      expect(own.result.records[0]?.at(-1)).not.toBeNull();
      const line = parts(lines).find((each) => each.part === ask.part);
      if (line === undefined || !("answer" in line))
        throw new Error(`${ask.part} was refused: ${JSON.stringify(line)}`);
      expect(line.answer.result).toEqual(own.result);
      expect(line.answer.masked_fields).toEqual(own.masked_fields);
    }
    return asks;
  };

  it.each([
    ["sales/gross", {}, []],
    ["sales/gross-trend", {}, []],
    ["sales/gross-country", denmark, DENMARK],
    ["countries/DK", {}, DENMARK],
  ])(
    "answers a masked reader as each part's own query does: %s",
    async (path, body, filters) => {
      const asks = await asOwnQueries(person(["viewer"]), path, body);
      for (const ask of asks) expect(ask.input?.filters).toEqual(filters);
    },
  );

  /** A page's parts for a masked reader, each exactly what an unmasked one gets. */
  const asUnmasked = async (
    reader: Principal,
    body: Parameters<typeof readLines>[4] = {},
  ) => {
    const read = async (roles: string[]) =>
      (
        await readLines(
          { ...reader, roles },
          DIRECT_PAGE.path,
          undefined,
          undefined,
          body,
        )
      ).lines;
    const masked = parts(await read(["viewer"]));
    const open = parts(await read(["viewer", "pii_reader"]));
    expect(masked.map((line) => line.part).sort()).toEqual([
      "table",
      `table_total:${GROSS.dataset}`,
      "tile:0:comparison",
      "tile:0:current",
      "tile:0:whole",
      "tile:1:comparison",
      "tile:1:current",
      "tile:1:whole",
      "trend:0:comparison",
      "trend:0:current",
    ]);
    for (const line of masked) {
      const other = open.find((each) => each.part === line.part);
      if (!("answer" in line) || other === undefined || !("answer" in other))
        throw new Error(`${line.part} was refused: ${JSON.stringify(line)}`);
      const { result, masked_fields } = line.answer;
      expect(result.fields).toEqual(other.answer.result.fields);
      const rows = (records: readonly unknown[][]) =>
        records.map((row) => JSON.stringify(row)).sort();
      expect(rows(result.records)).toEqual(rows(other.answer.result.records));
      expect(result.records.some((row) => Number(row.at(-1)) > 0)).toBe(true);
      expect(masked_fields).toBeUndefined();
    }
  };

  it("answers a masked reader every figure limited by another field, with its comparison, its table and its total", async () => {
    await asUnmasked(person([]));
    await asUnmasked(person([]), denmark);
  });

  it("answers a masked reader's export, filtered and with its periods pinned", async () => {
    const reader = person(["viewer"]);
    const path = "sales/gross-country";
    const { asks } = await services().pageRead.start(
      reader,
      path,
      denmark,
      randomUUID(),
    );
    const condition = asks
      .map((ask) => {
        if (ask.kind !== "scalar") throw new Error("Expected scalar asks");
        return `(${DATE} >= @${ask.range.start} and ${DATE} <= @${ask.range.end})`;
      })
      .join(" or ");
    await migrator.query(
      `insert into "user"(id,name,email,provider,email_verified_at_sign_in) values ($1,'Exporter',$1 || '@example.com','dev',true)`,
      [reader.id],
    );
    const { rows } = await migrator.query<{ id: string }>(
      `insert into page_export(page,format,filters,theme,requested_by,connection,datasets,required_filters)
       values ($1,'pdf','{}'::jsonb,'light',$2,'{}'::jsonb,array[$3],'[]'::jsonb) returning id`,
      [path, reader.id, GROSS.dataset],
    );
    const exported: Principal = {
      ...reader,
      via: "api",
      page_export: {
        id: String(rows[0]?.id),
        catalog_datasets: [GROSS.dataset],
        query_datasets: [GROSS.dataset],
        row_scopes: { [GROSS.dataset]: null },
        alert_sources: {},
        record_sources: {},
        alert_rules: [],
        reference_date: NOW.toISOString().slice(0, 10),
        conditions: [{ dataset: GROSS.dataset, condition }],
        format: "pdf",
        filters: DENMARK,
      },
    };
    await asOwnQueries(exported, path, denmark);
  });

  it("under a row rule, answers each period by its own query as a filter on the rule's value does, and proves no filtered measure", async () => {
    const viewer = person(["viewer"]);
    const unruled = await readLines(
      viewer,
      "sales/gross-country",
      undefined,
      [],
      denmark,
    );
    const answers = (lines: readonly PageReadLine[]) =>
      parts(lines).map((line) => {
        if (!("answer" in line)) throw new Error(JSON.stringify(line));
        return [line.part, Number(line.answer.result.records[0]?.at(-1))];
      });
    await migrator.query(
      "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','true'::jsonb) where id='dataset:ecommerce_sales'",
    );
    const ruled = (roles: string[]) => ({
      ...person(roles),
      attributes: { markets: ["DK"], customers: ["5"] },
    });
    for (const [path, body] of [
      ["sales/gross", {}],
      ["sales/gross-country", denmark],
    ] as const) {
      const { plan, lines } = await readLines(
        ruled(["viewer"]),
        path,
        undefined,
        [COUNTRY],
        body,
      );
      expect(plan.queries).toHaveLength(3);
      expect(answers(lines).sort()).toEqual(answers(unruled.lines).sort());
    }
    // The merged query itself: the row proof refuses it before any mask.
    const [merged] = unruled.plan.queries;
    const calls: string[] = [];
    for (const roles of [["viewer"], ["viewer", "pii_reader"]])
      await expect(
        ownQueries([COUNTRY], calls).queryDataset(ruled(roles), {
          dataset: GROSS.dataset,
          aql: merged?.aql ?? "",
        }),
      ).rejects.toMatchObject({
        status: 403,
        code: "forbidden",
        message: "The semantic query could not prove every row restriction.",
      });
    expect(calls).toContain("compile");
    for (const run of ["queryRows", "runCompiled"])
      expect(calls).not.toContain(run);
    // A rule on the masked column refuses every period, as any query of it.
    const { lines } = await readLines(
      ruled(["viewer"]),
      "sales/gross",
      undefined,
      [
        {
          ...COUNTRY,
          field: CUSTOMER,
          attribute: "customers",
          column: "customer_id",
        },
      ],
    );
    expect(
      parts(lines).map((line) => "error" in line && line.error.code),
    ).toEqual([
      "masked_field_filter",
      "masked_field_filter",
      "masked_field_filter",
    ]);
  });

  it("refuses every period of a metric that carries the tag itself, as its own query is refused", async () => {
    await migrator.query(
      `update catalog_node set attrs = attrs || '{"policy_tags":["pii"],"policy_tags_own":["pii"]}'::jsonb where id = $1`,
      [`metric:${GROSS.dataset}.${GROSS.metric}`],
    );
    const { lines } = await readLines(person(["viewer"]), "sales/gross");
    expect(
      parts(lines).map((line) => [
        line.part,
        "error" in line && line.error.code,
      ]),
    ).toEqual([
      ["tile:0:current", "masked_field_use"],
      ["tile:0:comparison", "masked_field_use"],
      ["tile:0:whole", "masked_field_use"],
    ]);
  });
});

describe("a pivot's parts", () => {
  const PARTS = [
    "pivot:0:cells",
    "pivot:0:rows",
    "pivot:0:columns",
    "pivot:0:grand",
  ];
  const TAGGED = `dbt_column:${CUSTOMER}`;
  const DIMENSION = `dimension:${CUSTOMER}`;
  // A dimension the dataset lists with no tag, as the pivot's columns name it.
  const COUNTRY_FIELD = `${ORDERS}.shipping_country_code`;
  const COUNTRY_DIMENSION = `dimension:${COUNTRY_FIELD}`;
  const pii = tagPolicy(
    "pii",
    "Identifies or contacts a single person, alone or with other columns.",
    { mask: "sha256", aggregates: "count_only" },
  );
  const byPart = (lines: readonly PageReadLine[]) =>
    new Map(parts(lines).map((line) => [line.part, line]));
  const answered = (line: PagePartLine | undefined) => {
    if (line === undefined || !("answer" in line))
      throw new Error("Expected an answer");
    return line.answer;
  };

  it("decides and audits each of its four queries on its own, linked to the read", async () => {
    const requestId = randomUUID();
    const reader = person(["viewer"]);
    const { plan, lines } = await readLines(reader, "sales/pivot", requestId);
    // The cells and each total are four queries, none merged into another.
    expect(plan.queries).toHaveLength(4);
    expect([...byPart(lines).keys()].sort()).toEqual([...PARTS].sort());
    for (const line of parts(lines)) expect("answer" in line).toBe(true);
    const linked = await migrator.query<{ resource_id: string }>(
      "select resource_id from audit_event where request_id=$1 and action='link_query'",
      [requestId],
    );
    expect(linked.rows).toHaveLength(4);
    expect(new Set(linked.rows.map((row) => row.resource_id)).size).toBe(4);
    for (const { resource_id } of linked.rows) {
      const own = await migrator.query<{
        status: string;
        principal_id: string;
      }>(
        "select status, principal_id from audit_event where request_id::text=$1 and action='query' order by at",
        [resource_id],
      );
      expect(own.rows.map((row) => row.status)).toEqual(["decided", "ok"]);
      for (const row of own.rows) expect(row.principal_id).toBe(reader.id);
    }
    const decided = await migrator.query(
      "select 1 from audit_event where request_id=$1 and action='view' and resource_kind='page' and decision='allow'",
      [requestId],
    );
    expect(decided.rows).toHaveLength(1);
  });

  it("masks a masked dimension in the cells and its axis total for a masked reader, and leaves the other parts open", async () => {
    policies = new Map([[pii.tag, pii]]);
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dbt_column', 'mart', 'customer_id', '{"policy_tags":["pii"]}'::jsonb, array['ecommerce_sales']),
              ($2, 'dimension', 'semantic', $3, '{}'::jsonb, array['ecommerce_sales']),
              ($4, 'dimension', 'semantic', $5, '{}'::jsonb, array['ecommerce_sales'])
       on conflict (id) do nothing`,
      [TAGGED, DIMENSION, CUSTOMER, COUNTRY_DIMENSION, COUNTRY_FIELD],
    );
    try {
      const valuesOf = (
        line: PagePartLine | undefined,
        field: string,
      ): unknown[] => {
        const { result } = answered(line);
        return result.records.map((row) => row[result.fields.indexOf(field)]);
      };
      const masked = byPart(
        (await readLines(person(["viewer"]), "sales/pivot_customers")).lines,
      );
      expect([...masked.keys()].sort()).toEqual([...PARTS].sort());
      // The cells and the row total sort by the masked customer, which would
      // reveal the order of the real ids, so each is refused as its own query.
      for (const part of ["pivot:0:cells", "pivot:0:rows"])
        expect(masked.get(part)).toMatchObject({
          error: { status: 403, code: "masked_field_use", field: CUSTOMER },
        });
      // The column total and the grand total read no masked column.
      for (const part of ["pivot:0:columns", "pivot:0:grand"])
        expect(answered(masked.get(part)).masked_fields ?? []).toEqual([]);
      const open = byPart(
        (
          await readLines(
            person(["viewer", "pii_reader"]),
            "sales/pivot_customers",
          )
        ).lines,
      );
      for (const part of PARTS)
        expect(answered(open.get(part)).masked_fields ?? []).toEqual([]);
      const real = valuesOf(open.get("pivot:0:cells"), "customer_id");
      expect(real.length).toBeGreaterThan(0);
      for (const label of real) expect(String(label)).not.toMatch(/^h_/u);
    } finally {
      await migrator.query(
        "delete from catalog_node where id = any($1::text[])",
        [[TAGGED, DIMENSION, COUNTRY_DIMENSION]],
      );
    }
  });

  /** Tags the customer column pii for the duration of `run`. */
  async function withTaggedCustomer(run: () => Promise<void>) {
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dbt_column', 'mart', 'customer_id', '{"policy_tags":["pii"]}'::jsonb, array['ecommerce_sales']),
              ($2, 'dimension', 'semantic', $3, '{}'::jsonb, array['ecommerce_sales']),
              ($4, 'dimension', 'semantic', $5, '{}'::jsonb, array['ecommerce_sales'])
       on conflict (id) do nothing`,
      [TAGGED, DIMENSION, CUSTOMER, COUNTRY_DIMENSION, COUNTRY_FIELD],
    );
    try {
      await run();
    } finally {
      await migrator.query(
        "delete from catalog_node where id = any($1::text[])",
        [[TAGGED, DIMENSION, COUNTRY_DIMENSION]],
      );
    }
  }

  it("refuses the cells and the column total as their own queries when the masked dimension is the columns", async () => {
    policies = new Map([[pii.tag, pii]]);
    await withTaggedCustomer(async () => {
      const masked = byPart(
        (await readLines(person(["viewer"]), "sales/pivot_by_customer")).lines,
      );
      expect([...masked.keys()].sort()).toEqual([...PARTS].sort());
      for (const part of ["pivot:0:cells", "pivot:0:columns"])
        expect(masked.get(part)).toMatchObject({
          error: { status: 403, code: "masked_field_use", field: CUSTOMER },
        });
      // The row total and the grand total read no masked column.
      for (const part of ["pivot:0:rows", "pivot:0:grand"])
        expect(answered(masked.get(part)).masked_fields ?? []).toEqual([]);
      const open = byPart(
        (
          await readLines(
            person(["viewer", "pii_reader"]),
            "sales/pivot_by_customer",
          )
        ).lines,
      );
      for (const part of PARTS)
        expect(answered(open.get(part)).masked_fields ?? []).toEqual([]);
    });
  });

  it("saves for a masked reader the block at the place the page showed it, and finds it there again", async () => {
    policies = new Map([[pii.tag, pii]]);
    await withTaggedCustomer(async () => {
      const { pageService } = services();
      const cookie = await signIn(fixture.built, ["viewer"]);
      const session = await fixture.built.auth.api.getSession({
        headers: new Headers({ cookie }),
      });
      if (!session) throw new Error("Expected a session");
      const viewer = {
        ...inBrowser(["viewer"]),
        id: session.user.id,
      };
      const saved = createSaved({
        pool,
        audit: fixture.audit,
        resolve: () => Promise.resolve(new Map()),
        pages: {
          linkPages: pageService.linkPages,
          definition: (path) => pages.pages.find((each) => each.path === path),
        },
      });
      const { sections } = await pageService.getPage(
        viewer,
        LIMITED_FIRST.path,
        randomUUID(),
      );
      // A trimmed block goes without the words written for the whole of it.
      const tiles = { metrics: [SALES] };
      expect(sections).toEqual([
        {
          blocks: [{ kpi_tiles: tiles }, { trend: { metrics: [SALES] } }],
        },
      ]);
      await saved.addBlock(viewer, randomUUID(), {
        page: LIMITED_FIRST.path,
        place: "0.0",
        filters: null,
        folder_id: null,
        name: null,
      });
      const { items } = await saved.read(viewer, randomUUID());
      expect(items).toEqual([
        expect.objectContaining({
          state: "ok",
          label: `KPI tiles on ${LIMITED_FIRST.path}`,
          block: expect.objectContaining({
            place: "0.0",
            kind: "kpi_tiles",
          }) as unknown,
        }),
      ]);
    });
  });

  it("never sends a masked reader a figure limited by the masked field, and refuses its query as a page filter on that field is", async () => {
    policies = new Map([[pii.tag, pii]]);
    await withTaggedCustomer(async () => {
      const { pageRead, pageService } = services();
      const viewer = person(["viewer"]);
      const reader = person(["viewer", "pii_reader"]);
      const answer = await pageService.getPage(
        viewer,
        LIMITED_PAGE.path,
        randomUUID(),
      );
      // The whole metric stays, and nothing names the field, value or label.
      expect(answer.sections).toEqual([
        {
          blocks: [
            { kpi_tiles: { metrics: [SALES] } },
            { table: { rows: COUNTRY_FIELD, columns: [SALES], totals: true } },
          ],
        },
      ]);
      for (const hidden of [CUSTOMER, "c_1", LIMITED.label])
        expect(JSON.stringify(answer)).not.toContain(hidden);
      // Read without a comparison: this is about the figures left out, not
      // about how a comparison's merged measures are masked.
      const seen = await readLines(
        viewer,
        LIMITED_PAGE.path,
        randomUUID(),
        [],
        { filters: { compare: "none" } },
      );
      expect([...byPart(seen.lines).keys()].sort()).toEqual([
        "table",
        `table_total:${SALES.dataset}`,
        "tile:0:current",
      ]);
      for (const line of parts(seen.lines)) expect("answer" in line).toBe(true);
      for (const each of seen.sql) expect(each).not.toContain("'c_1'");
      // A reader who may see the field gets every figure, each with its filter.
      const open = await readLines(reader, LIMITED_PAGE.path);
      for (const line of parts(open.lines)) expect("answer" in line).toBe(true);
      expect(byPart(open.lines).has("tile:1:current")).toBe(true);
      expect(byPart(open.lines).has("trend:0:current")).toBe(true);
      expect(open.sql.some((each) => each.includes("'c_1'"))).toBe(true);
      // The limited figure's own queries, sent by the masked reader.
      const started = await pageRead.start(
        reader,
        LIMITED_PAGE.path,
        {},
        randomUUID(),
      );
      let asked = 0;
      for (const ask of started.asks) {
        const aql =
          ask.kind === "scalar"
            ? scalarAql(ask.metric, ask.date, ask.range)
            : ask.aql;
        if (!aql.includes(CUSTOMER)) continue;
        asked += 1;
        await expect(
          ownQueries().queryDataset(viewer, {
            dataset: ask.dataset,
            aql,
            input: ask.input,
          }),
          ask.part,
        ).rejects.toMatchObject({
          status: 403,
          code: "masked_field_filter",
          field: CUSTOMER,
        });
      }
      // Tile, its complete days, its comparison, the trend's two ranges, the
      // table and its total.
      expect(asked).toBe(7);
      await expect(
        ownQueries().queryDataset(viewer, {
          dataset: SALES.dataset,
          aql: `explore { measures { value: ${SALES.metric} } }`,
          input: {
            filters: [{ field: CUSTOMER, operator: "is", values: ["c_1"] }],
            conditions: [],
            sorts: [],
            dateDrills: [],
          },
        }),
      ).rejects.toMatchObject({ status: 403, field: CUSTOMER });
    });
  });

  it("hides the SQL of a total narrowed to a tagged key from a reader masked for the tag", async () => {
    policies = new Map([[pii.tag, pii]]);
    await withTaggedCustomer(async () => {
      const viewer = person(["viewer"]);
      const reader = person(["viewer", "pii_reader"]);
      const narrowed = tableRowsFilter(CUSTOMER, [{ [CUSTOMER]: "c_1" }], {
        masked: false,
        type: "text",
      });
      if (!("filter" in narrowed)) throw new Error(narrowed.missing);
      // The key is only in the filter: the total selects no tagged column.
      const { request_id } = await ownQueries().queryDataset(reader, {
        dataset: SALES.dataset,
        aql: `explore { measures { value: ${SALES.metric} } }`,
        input: {
          filters: [narrowed.filter],
          conditions: [],
          sorts: [],
          dateDrills: [],
        },
      });
      const hidden = (who: Principal) =>
        clearerThan(pool, authorizer, who, [request_id]);
      expect(await hidden(viewer)).toEqual(new Set([request_id]));
      expect(await hidden(reader)).toEqual(new Set());
    });
  });

  it("denies the parts that read a field whose tag denies every reader", async () => {
    policies = new Map([
      [
        pii.tag,
        tagPolicy("pii", "Identifies a single person.", {
          mask: "deny",
          aggregates: "deny",
        }),
      ],
    ]);
    await withTaggedCustomer(async () => {
      for (const [page, denied] of [
        ["sales/pivot_customers", ["pivot:0:cells", "pivot:0:rows"]],
        ["sales/pivot_by_customer", ["pivot:0:cells", "pivot:0:columns"]],
      ] as const) {
        const lines = byPart((await readLines(person(["viewer"]), page)).lines);
        for (const part of denied)
          expect(lines.get(part)).toMatchObject({
            error: {
              status: 403,
              code: "masked_field_denied",
              field: CUSTOMER,
            },
          });
      }
    });
  });
});

describe("the figures a page's filters do not reach", () => {
  const PATH = "sales/unfollowed";
  const COLUMN = `dbt_column:${REASON}`;
  const DATASET = `dataset:${COGS.dataset}`;
  const JOIN = {
    from: { model: "fct_orders_base__returns", field: "order_id" },
    to: { model: "fct_orders_base__orders", field: "order_id" },
    cardinality: "many_to_one",
    active: true,
    direction: "one_way",
  };
  const RELATIONSHIP = `relationship:${COGS.dataset}/${JOIN.from.model}.order_id>${JOIN.to.model}.order_id`;
  const FILTERS = { reason: ["size_too_small"] };
  const pii = tagPolicy("pii", "Identifies a single person.", {
    mask: "sha256",
    aggregates: "count_only",
  });
  const finance = ["viewer", "finance_viewer"];

  beforeEach(async () => {
    policies = new Map([[pii.tag, pii]]);
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dbt_column', 'mart', 'return_reason', '{"policy_tags":["pii"]}'::jsonb, array['ecommerce_profit']),
              ($2, 'dimension', 'semantic', $3, '{}'::jsonb, array['ecommerce_profit'])`,
      [COLUMN, `dimension:${REASON}`, REASON],
    );
    // What a sync writes of the dataset's joins: without it nothing is known
    // to be missed, and every test below would pass on an empty answer.
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, dataset, datasets, attrs)
       values ($1, 'relationship', 'semantic', $1, $2, array[$2::text], $3)`,
      [RELATIONSHIP, COGS.dataset, JSON.stringify(JOIN)],
    );
    await migrator.query(
      `update catalog_node set attrs = attrs || '{"uncatalogued_joins":[]}'::jsonb where id=$1`,
      [DATASET],
    );
  });
  afterEach(async () => {
    await migrator.query("delete from catalog_node where id=any($1::text[])", [
      [COLUMN, `dimension:${REASON}`, RELATIONSHIP],
    ]);
    await migrator.query(
      "update catalog_node set attrs = attrs - 'uncatalogued_joins' where id=$1",
      [DATASET],
    );
    await migrator.query(
      "update catalog_node set attrs = attrs - 'policy_tags' - 'policy_tags_own' where id=$1",
      [`metric:${COGS.dataset}.${COGS.metric}`],
    );
  });

  /** What the page read's last line says of costs, and all of that line. */
  async function lastLine(roles: string[]) {
    const { lines } = await readLines(person(roles), PATH, randomUUID(), [], {
      filters: FILTERS,
    });
    const last = lines.at(-1);
    if (last === undefined || !("done" in last))
      throw new Error("No done line");
    return {
      costs: (last.unapplied ?? []).filter(
        ({ dataset }) => dataset === COGS.dataset,
      ),
      text: JSON.stringify(last.unapplied ?? []),
    };
  }
  /** The page as get_page and the Markdown export write it. */
  async function markdown(roles: string[], filters: typeof FILTERS) {
    const { pageService, queries } = services();
    const reader = person(roles);
    return createPageMarkdown({
      ui: DEFAULT_UI,
      brand: DEFAULT_NUMBER_BRAND,
      queries,
      catalog: fixture.catalog,
      records: { listByKeys: () => Promise.reject(new Error("unused")) },
      alerts: { evaluate: () => Promise.reject(new Error("unused")) },
      now: () => NOW,
    })(reader, await pageService.getPage(reader, PATH, randomUUID()), filters);
  }

  it("names the metric and the field to a reader who may see both", async () => {
    const reader = [...finance, "pii_reader"];
    const missed = { ...COGS, field: REASON };
    expect((await lastLine(reader)).costs).toEqual([
      { block: "0.0", ...missed, kind: "filter", filter: "reason" },
      { block: "0.1", ...missed, kind: "filter", filter: "reason" },
      { block: "0.1", ...missed, kind: "rows" },
    ]);
    const text = await markdown(reader, FILTERS);
    expect(text).toContain("is not filtered by reason.");
    // Markdown escapes the field's underscores.
    expect(text.replaceAll("\\", "")).toContain(`does not split by ${REASON}`);
  });

  it("says nothing of a dataset the reader may not open", async () => {
    for (const roles of [["viewer"], ["viewer", "pii_reader"]]) {
      const { costs, text } = await lastLine(roles);
      expect(costs).toEqual([]);
      expect(text).not.toContain(COGS.metric);
      expect(text).not.toContain(COGS.dataset);
      const written = await markdown(roles, FILTERS);
      expect(written).not.toContain(COGS.metric);
      expect(written).not.toContain("does not split by");
    }
  });

  it("says that a filter is missed, and not which, to a reader who sees its field masked", async () => {
    const { costs, text } = await lastLine(finance);
    expect(costs).toEqual([
      { block: "0.0", ...COGS, kind: "filter" },
      { block: "0.1", ...COGS, kind: "filter" },
      { block: "0.1", ...COGS, kind: "rows" },
    ]);
    expect(text).not.toContain("reason");
    const written = await markdown(finance, FILTERS);
    expect(written).toContain("is not filtered by one of the page's filters.");
    expect(written).not.toContain("not filtered by reason");
    expect(written).not.toContain("does not split by");
  });

  it("says nothing of a metric withheld from the reader", async () => {
    expect((await lastLine(finance)).costs).toHaveLength(3);
    const cost = tagPolicy("cost", "What a supplier is paid.", {
      mask: null,
      aggregates: "deny",
    });
    policies = new Map([
      [pii.tag, pii],
      [cost.tag, cost],
    ]);
    await migrator.query(
      `update catalog_node set attrs = attrs || '{"policy_tags":["cost"],"policy_tags_own":["cost"]}'::jsonb where id=$1`,
      [`metric:${COGS.dataset}.${COGS.metric}`],
    );
    expect((await lastLine(finance)).costs).toEqual([]);
    expect(await markdown(finance, FILTERS)).not.toMatch(
      /is not filtered by|does not split by|repeats one total/u,
    );
  });
});

describe("a metric no aggregate of may reach the reader", () => {
  const cost = tagPolicy("cost", "What a supplier is paid.", {
    mask: null,
    aggregates: "deny",
  });
  const METRIC_ID = `metric:${GROSS.dataset}.${GROSS.metric}`;
  const COLUMN_ID =
    "dbt_column:fct_orders_base__order_lines.gross_sales_excl_vat_eur";
  // The dimensions the page's queries show and filter by, as a synced catalog
  // lists them: a field it does not list takes every tag and fails closed.
  const FIELDS = [
    COUNTRY_FIELD,
    `${ORDERS}.channel`,
    `${ORDERS}.order_created_date`,
    "dim_ecommerce_high_level__dates.calendar_date",
    COUNTRY_ROWS,
  ];
  async function withCost(run: () => Promise<void>) {
    policies = new Map([[cost.tag, cost]]);
    const listed = await migrator.query<{ id: string }>(
      `insert into catalog_node(id,kind,layer,name,attrs,datasets)
       select 'dimension:' || field,'dimension','semantic',field,'{}'::jsonb,array['ecommerce_sales']
       from unnest($1::text[]) field on conflict (id) do nothing returning id`,
      [FIELDS],
    );
    await migrator.query(
      "insert into catalog_node(id,kind,layer,name,attrs,datasets) values ($1,'dbt_column','mart','gross_sales_excl_vat_eur','{\"policy_tags\":[\"cost\"]}'::jsonb,array['ecommerce_sales'])",
      [COLUMN_ID],
    );
    await migrator.query(
      `update catalog_node set attrs = attrs || '{"policy_tags":["cost"]}'::jsonb where id=$1`,
      [METRIC_ID],
    );
    try {
      await run();
    } finally {
      await migrator.query(
        "delete from catalog_node where id=any($1::text[])",
        [[COLUMN_ID, ...listed.rows.map(({ id }) => id)]],
      );
      await migrator.query(
        "update catalog_node set attrs = attrs - 'policy_tags' where id=$1",
        [METRIC_ID],
      );
    }
  }
  const byPart = (lines: readonly PageReadLine[]) =>
    new Map(parts(lines).map((line) => [`${line.block} ${line.part}`, line]));
  /** Each part's outcome: "answer", or its refusal's code and field. */
  const outcomes = (lines: readonly PageReadLine[]) =>
    Object.fromEntries(
      [...byPart(lines)].map(([part, line]) => [
        part,
        "error" in line
          ? `${line.error.code} ${line.error.field ?? ""}`
          : "answer",
      ]),
    );
  const WITHHELD = `masked_field_use ${GROSS.metric}`;

  it("is left out of every query and refused alone, and the rest of each block answers", async () => {
    await withCost(async () => {
      const requestId = randomUUID();
      const seen = await readLines(person(["viewer"]), MIXED.path, requestId);
      const lines = byPart(seen.lines);
      expect(outcomes(seen.lines)).toEqual({
        "0.0 tile:0:current": WITHHELD,
        "0.0 tile:1:current": "answer",
        "0.0 tile:1:comparison": "answer",
        "0.0 tile:1:whole": "answer",
        "0.1 table": "answer",
        [`0.1 table_total:${SALES.dataset}`]: "answer",
        "0.2 pivot:0:cells": WITHHELD,
        "0.2 pivot:1:cells": "answer",
        "0.3 profit_and_loss:0:current": WITHHELD,
        "0.3 profit_and_loss:1:current": "answer",
        "0.3 profit_and_loss:1:comparison": "answer",
        "0.3 profit_and_loss:1:whole": "answer",
        "0.3 profit_and_loss:columns:0": "answer",
        "0.4 table": "answer",
        "0.5 table": "answer",
      });
      for (const [, line] of lines)
        if ("error" in line)
          expect(line).toMatchObject({
            withheld: true,
            error: { status: 403, value: cost.tag },
          });
      // No query names the metric or reads its column, and no query audit does.
      expect(JSON.stringify(seen.plan.queries)).not.toContain(GROSS.metric);
      expect(seen.sql.length).toBeGreaterThan(0);
      for (const each of seen.sql) expect(each).not.toContain("gross_sales");
      const audited = await migrator.query<{ metrics: string[] | null }>(
        `select query.metrics from audit_event link join audit_event query
           on query.request_id::text=link.resource_id and query.action='query'
         where link.request_id=$1 and link.action='link_query'`,
        [requestId],
      );
      expect(audited.rows.length).toBeGreaterThan(0);
      for (const { metrics } of audited.rows)
        expect(metrics ?? []).not.toContain(GROSS.metric);
      // The read says itself what it withheld, as a refused query would have.
      const withheld = await migrator.query(
        `select dataset, metrics, decision, status, after from audit_event
         where request_id=$1 and action='query'`,
        [requestId],
      );
      expect(withheld.rows).toEqual([
        {
          dataset: GROSS.dataset,
          metrics: [GROSS.metric],
          decision: "allow",
          status: "masked_field_use",
          after: { unmasked: [], masked: [cost.tag] },
        },
      ]);
      const table = lines.get("0.1 table");
      if (table === undefined || !("answer" in table))
        throw new Error("The table was not answered");
      expect(table.answer.table_layout?.withheld).toMatchObject([
        { name: GROSS.metric, error: { code: "masked_field_use" } },
      ]);
      // A table left with no metric lists its rows within the page's period.
      for (const block of ["0.4", "0.5"]) {
        const rows = lines.get(`${block} table`);
        expect(rows, block).toHaveProperty("answer");
        const query = seen.plan.queries.find(({ parts }) =>
          parts.some((each) => each.block === block),
        );
        expect(query?.aql).toContain("order_created_date >= @");
      }
      // The same numbers a reader who may see gross sales gets beside it.
      const open = await readLines(
        person(["viewer", "cost_reader"]),
        MIXED.path,
      );
      const all = byPart(open.lines);
      for (const line of all.values()) expect(line).toHaveProperty("answer");
      expect(all.has("0.0 tile:0:current")).toBe(true);
      expect(all.has("0.2 pivot:0:cells")).toBe(true);
      const value = (each: ReturnType<typeof byPart>) => {
        const line = each.get("0.0 tile:1:current");
        return line !== undefined && "answer" in line
          ? line.answer.result.records
          : undefined;
      };
      expect(value(lines)).toEqual(value(all));
      expect(JSON.stringify(all.get("0.1 table")).includes('"withheld"')).toBe(
        false,
      );
    });
  });

  it("is still refused by the plan proof, whole queries with it, when the read does not withhold it", async () => {
    await withCost(async () => {
      const { pageRead } = services([], { withholding: false });
      const started = await pageRead.start(
        person(["viewer"]),
        MIXED.path,
        {},
        randomUUID(),
      );
      const lines: PageReadLine[] = [];
      await started.run((line) => {
        lines.push(line);
      });
      expect(JSON.stringify(started.plan.queries)).toContain(GROSS.metric);
      for (const line of parts(lines)) {
        expect(line).not.toHaveProperty("withheld");
        if ("answer" in line)
          expect(line.answer.result.fields.join()).not.toContain("gross");
      }
      const refused = Object.entries(outcomes(lines)).flatMap(
        ([part, outcome]) =>
          outcome.startsWith("masked_field_") ? [part] : [],
      );
      expect(refused).toEqual(
        expect.arrayContaining([
          "0.0 tile:0:current",
          "0.1 table",
          "0.2 pivot:0:cells",
          "0.3 profit_and_loss:0:current",
          // Its columns answer by place, so only a refusal shows it held.
          "0.3 profit_and_loss:columns:0",
          "0.4 table",
          "0.5 table",
        ]),
      );
    });
  });

  it("stops the read before its plan or any line when what it withheld cannot be audited", async () => {
    await withCost(async () => {
      const audit: AuditLog = {
        ...fixture.audit,
        record: (event) =>
          event.status === "masked_field_use"
            ? Promise.reject(new AuditUnavailable({ cause: new Error("down") }))
            : fixture.audit.record(event),
        recordAll: (events) =>
          events.some((event) => event.status === "masked_field_use")
            ? Promise.reject(new AuditUnavailable({ cause: new Error("down") }))
            : recordEach(fixture.audit, events),
      };
      const { pageRead, sql } = services([], { audit });
      await expect(
        pageRead.start(person(["viewer"]), MIXED.path, {}, randomUUID()),
      ).rejects.toMatchObject({ status: 503 });
      expect(sql).toEqual([]);
    });
  });

  it("is withheld only by a tag that denies every aggregate, and by none when Cerbos or the catalog cannot answer", async () => {
    await withCost(async () => {
      const { queries } = services();
      const withheld = (who: Principal) =>
        queries.metricWithholding?.(who).withheld(GROSS.dataset, GROSS.metric);
      const viewer = person(["viewer"]);
      expect(await withheld(viewer)).toMatchObject({
        code: "masked_field_use",
      });
      expect(await withheld(person(["viewer", "cost_reader"]))).toBeNull();
      for (const aggregates of ["count_only", "allowed"] as const) {
        policies = new Map([
          [cost.tag, tagPolicy("cost", null, { mask: "sha256", aggregates })],
        ]);
        expect(await withheld(viewer)).toBeNull();
      }
      policies = new Map([[cost.tag, cost]]);
      const down = vi
        .spyOn(authorizer, "authorize")
        .mockRejectedValue(new Error("down"));
      try {
        expect(await withheld(viewer)).toBeNull();
      } finally {
        down.mockRestore();
      }
      // A dataset the reader may not query: its own query refuses it.
      const decide = authorizer.authorize.bind(authorizer);
      const refused = vi
        .spyOn(authorizer, "authorize")
        .mockImplementation((who, action, resources) =>
          action === "query"
            ? Promise.resolve(resources.map(() => false))
            : decide(who, action, resources),
        );
      const withholding = queries.metricWithholding?.(viewer);
      const requestId = randomUUID();
      try {
        expect(
          await withholding?.withheld(GROSS.dataset, GROSS.metric),
        ).toBeNull();
        await withholding?.record(requestId);
      } finally {
        refused.mockRestore();
      }
      const rows = await migrator.query(
        "select 1 from audit_event where request_id=$1",
        [requestId],
      );
      expect(rows.rows).toEqual([]);
    });
  });

  /** Lists the fields of the applying page's queries with the columns behind them. */
  async function withPlacedFields(run: () => Promise<void>) {
    const placed = FIELDS;
    const nodes = await migrator.query<{ id: string }>(
      `insert into catalog_node(id,kind,layer,name,attrs,datasets)
       select kind || ':' || field, kind, case kind when 'dimension' then 'semantic' else 'mart' end,
              case kind when 'dimension' then field else split_part(field,'.',2) end, '{}'::jsonb, array['ecommerce_sales']
       from unnest($1::text[]) field, unnest(array['dimension','dbt_column']) kind
       on conflict (id) do nothing returning id`,
      [placed],
    );
    await migrator.query(
      `insert into catalog_edge(child_id,parent_id,level,edge_type)
       select 'dimension:' || field, 'dbt_column:' || field, 'column', 'reads'
       from unnest($1::text[]) field on conflict do nothing`,
      [placed],
    );
    try {
      await run();
    } finally {
      await migrator.query(
        "delete from catalog_node where id=any($1::text[])",
        [nodes.rows.map(({ id }) => id)],
      );
    }
  }
  /** One market's applying page as get_page and the Markdown export write it. */
  async function appliesMarkdown(reader: Principal) {
    const { pageService, queries } = services();
    const answer = await pageService.getPage(
      reader,
      "applies/DK",
      randomUUID(),
    );
    const text = await createPageMarkdown({
      ui: DEFAULT_UI,
      brand: DEFAULT_NUMBER_BRAND,
      queries,
      catalog: fixture.catalog,
      records: { listByKeys: () => Promise.reject(new Error("unused")) },
      alerts: { evaluate: () => Promise.reject(new Error("unused")) },
      now: () => NOW,
    })(reader, answer, { compare: "none" });
    return { answer, text };
  }

  it("is never named among the tiles that do not apply, in get_page or the Markdown, and its part is refused as any other", async () => {
    await withCost(async () => {
      await withPlacedFields(async () => {
        const viewer = person(["viewer"]);
        const reader = person(["viewer", "cost_reader"]);
        const seen = await appliesMarkdown(viewer);
        // Its neighbour, which this reader may have, is named.
        expect(seen.text).toContain("_Doesn't apply here: Parking income (");
        expect(seen.text).toContain("_Not shown: kpi tiles._");
        expect(seen.text).not.toContain("Secret");
        expect(seen.text).not.toContain(GROSS.metric);
        const all = await appliesMarkdown(reader);
        expect(all.text).toContain("_Doesn't apply here: Secret income (");
        // The screen decides from these lines: a refused part has no number to
        // be missing, so the tile stays locked and no line names it.
        const { lines } = await readLines(viewer, "applies/DK");
        expect(outcomes(lines)).toMatchObject({
          "header entity": "answer",
          "0.0 tile:0:current": "answer",
          "0.1 tile:0:current": WITHHELD,
        });
      });
    });
  });

  it("sends nothing of what a tile applies to where the reader may not query the dataset it is read from", async () => {
    await withPlacedFields(async () => {
      const { pageService } = services();
      const read = (roles: string[]) =>
        pageService.getPage(person(roles), "applies-closed/DK", randomUUID());
      const closed = await read(["viewer"]);
      expect(closed.header).toBeUndefined();
      // The tile is on an open dataset, so it stays, with no word of a rule.
      expect(closed.sections[0]?.blocks[0]?.kpi_tiles?.metrics).toEqual([
        SALES,
      ]);
      const sent = JSON.stringify([closed.sections, closed.header ?? null]);
      for (const word of [COGS.dataset, CLOSED_FIELD, "closed-value"])
        expect(sent).not.toContain(word);
      const { plan } = await readLines(person(["viewer"]), "applies-closed/DK");
      expect(JSON.stringify(plan.queries)).not.toContain(CLOSED_FIELD);
      const open = await read(["viewer", "finance_viewer"]);
      expect(open.header?.applies).toEqual([CLOSED_FIELD]);
      expect(open.sections[0]?.blocks[0]?.kpi_tiles?.metrics).toEqual([
        {
          ...SALES,
          applies_when: {
            field: CLOSED_FIELD,
            values: ["closed-value"],
            source: COGS.dataset,
          },
        },
      ]);
    });
  });

  it("sends nothing of what a tile applies to where a policy tag masks that field, and reads it for no one it is masked for", async () => {
    const pii = tagPolicy("pii", "Identifies a single person.", {
      mask: "sha256",
      aggregates: "count_only",
    });
    policies = new Map([[pii.tag, pii]]);
    const channel = `${ORDERS}.channel`;
    await withPlacedFields(async () => {
      await migrator.query(
        `update catalog_node set attrs='{"policy_tags":["pii"]}'::jsonb where id=$1`,
        [`dbt_column:${channel}`],
      );
      const rules = (answer: Awaited<ReturnType<typeof appliesMarkdown>>) => ({
        header: answer.answer.header?.applies,
        tile: answer.answer.sections[0]?.blocks[2]?.kpi_tiles?.metrics?.[0]
          ?.applies_when?.field,
      });
      const viewer = person(["viewer"]);
      const masked = await appliesMarkdown(viewer);
      expect(rules(masked)).toEqual({
        header: [COUNTRY_FIELD],
        tile: undefined,
      });
      expect(JSON.stringify(masked.answer)).not.toContain(channel);
      // The tile stays, with no word of why.
      expect(masked.text).toContain("| Web income");
      const { plan, lines } = await readLines(viewer, "applies/DK");
      expect(JSON.stringify(plan.queries)).not.toContain(channel);
      expect(outcomes(lines)).toMatchObject({
        "header entity": "answer",
        "0.2 tile:0:current": "answer",
      });
      const open = await appliesMarkdown(person(["viewer", "pii_reader"]));
      expect(rules(open)).toEqual({
        header: [COUNTRY_FIELD, channel],
        tile: channel,
      });
    });
  });

  it("leaves a withheld number off the home, and says so on a pin of it", async () => {
    await withCost(async () => {
      const { queries } = services();
      const hidden = createHiddenNumbers({
        authorizer,
        catalog: fixture.datasets,
        queries: () => queries,
      });
      const shell = (home?: { metrics: (typeof GROSS)[] }) =>
        createPageService({
          pool,
          pages: { ...pages, shell: { ...pages.shell, ...(home && { home }) } },
          authorizer,
          catalog: fixture.datasets,
          catalogService: fixture.catalog,
          audit: fixture.audit,
          hidden,
        });
      const pins = createPins({
        pool,
        audit: fixture.audit,
        resolve: createTargetResolver({
          pool,
          authorizer,
          catalog: fixture.datasets,
          reports: new Map(),
          linkPages: () => Promise.resolve([]),
          ui: DEFAULT_UI,
        }),
        hidden,
      });
      const listed = shell({ metrics: [GROSS, SALES] });
      const app = createApp({
        pool,
        auth: fixture.built.auth,
        apiKeys: apiKeyRuntime(pool),
        logger,
        gitSha: "test",
        pageService: listed,
        pins,
      });
      const signedIn = async (roles: string[]) => {
        const cookie = await signIn(fixture.built, roles);
        const session = await fixture.built.auth.api.getSession({
          headers: new Headers({ cookie }),
        });
        if (!session) throw new Error("Missing person");
        return { cookie, id: session.user.id };
      };
      const answer = async (path: string, cookie: string) => {
        const response = await from(app, `/api/v1${path}`, {
          headers: { cookie },
        });
        expect(response.status).toBe(200);
        return (await response.json()) as {
          home?: { metrics: unknown[] };
          items?: { target: string; state: string }[];
        };
      };
      const without = await signedIn(["viewer"]);
      const reader = await signedIn(["viewer", "cost_reader"]);
      expect((await answer("/shell", without.cookie)).home).toEqual({
        metrics: [SALES],
      });
      expect((await answer("/shell", reader.cookie)).home).toEqual({
        metrics: [GROSS, SALES],
      });
      // The demo's visitor holds viewer alone, like the reader without it.
      const visitor = anonymousPrincipal(
        { version: 1, roles: ["viewer"] },
        "browser",
      );
      const seen = await listed.getShell(visitor, randomUUID(), { home: true });
      expect(seen.home).toEqual({ metrics: [SALES] });
      // A caller that draws no home asks for none of this.
      expect((await listed.getShell(visitor)).home).toEqual({
        metrics: [GROSS, SALES],
      });
      // A team's own list in shell.yml loses a withheld number the same way.
      const teamed = createPageService({
        pool,
        pages: {
          ...pages,
          shell: {
            ...pages.shell,
            groups: pages.shell.groups.map((group, index) =>
              index === 0 ? { ...group, teams: ["sales_team"] } : group,
            ),
            home: { teams: [{ team: "sales_team", metrics: [GROSS, SALES] }] },
          },
        },
        authorizer,
        catalog: fixture.datasets,
        catalogService: fixture.catalog,
        audit: fixture.audit,
        hidden,
      });
      const teamList = async (principal: Principal) =>
        (await teamed.getShell(principal, randomUUID(), { home: true }))
          .home_teams;
      const member = (roles: string[]): Principal => ({
        kind: "person",
        id: without.id,
        roles,
        attributes: {},
        via: "browser",
        client_id: null,
      });
      expect(await teamList(member(["viewer", "sales_team"]))).toEqual([
        { team: "sales_team", metrics: [SALES], member: true },
      ]);
      expect(
        await teamList(member(["viewer", "cost_reader", "sales_team"])),
      ).toEqual([
        { team: "sales_team", metrics: [GROSS, SALES], member: true },
      ]);
      expect(await teamList(visitor)).toEqual([
        { team: "sales_team", metrics: [SALES], member: false },
      ]);

      for (const { cookie, id, roles, state } of [
        { ...without, roles: ["viewer"], state: "hidden" },
        { ...reader, roles: ["viewer", "cost_reader"], state: "ok" },
      ]) {
        const person: Principal = {
          kind: "person",
          id,
          roles,
          attributes: {},
          via: "browser",
          client_id: null,
        };
        for (const { dataset, metric } of [GROSS, SALES])
          await pins.add(person, randomUUID(), {
            kind: "metric",
            target: `${dataset}.${metric}`,
          });
        expect(
          (await answer("/me/pins", cookie)).items?.map((pin) => pin.state),
        ).toEqual([state, "ok"]);
      }

      // With no list in the project, the north stars lead.
      const tags = await migrator.query<{ tags: string[] }>(
        "select attrs->'tags' as tags from catalog_node where id=$1",
        [METRIC_ID],
      );
      const before = tags.rows[0]?.tags ?? [];
      const retag = (next: string[]) =>
        migrator.query(
          "update catalog_node set attrs = jsonb_set(attrs,'{tags}',$2::jsonb) where id=$1",
          [METRIC_ID, JSON.stringify(next)],
        );
      await retag([
        ...before.filter((tag) => !tag.startsWith("tier:")),
        "tier:north_star",
      ]);
      try {
        const lead = (roles: string[]) =>
          shell().getShell(person(roles), randomUUID(), { home: true });
        expect((await lead(["viewer"])).home_hidden).toEqual([GROSS]);
        expect(await lead(["viewer", "cost_reader"])).not.toHaveProperty(
          "home_hidden",
        );
      } finally {
        await retag(before);
      }
    });
  });

  it("writes one audit row for the metrics of a dataset one tag withholds", async () => {
    await withCost(async () => {
      // afterEach takes the tag off net sales again.
      await migrator.query(
        `update catalog_node set attrs = attrs || '{"policy_tags":["cost"]}'::jsonb where id=$1`,
        [METRIC],
      );
      const withholding = services().queries.metricWithholding?.(
        person(["viewer"]),
      );
      const requestId = randomUUID();
      for (const { dataset, metric } of [GROSS, SALES])
        expect(await withholding?.withheld(dataset, metric)).not.toBeNull();
      await withholding?.record(requestId);
      // What is recorded is not recorded again.
      await withholding?.record(requestId);
      const rows = await migrator.query<{ metrics: string[]; after: unknown }>(
        "select metrics, after from audit_event where request_id=$1",
        [requestId],
      );
      expect(rows.rows).toEqual([
        {
          metrics: [GROSS.metric, SALES.metric],
          after: { unmasked: [], masked: [cost.tag] },
        },
      ]);
    });
  });
});

describe("an anonymous visitor's read", () => {
  // One slot per address, so a free slot for the visitor's address means the
  // read gave its own back.
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  /** The read's app with the demo on, served on a real socket. */
  async function anonymousServer(options: Parameters<typeof services>[1] = {}) {
    const auth = fixture.built.auth;
    const saved = {
      anonymous: auth.anonymous,
      anonymousLimits: auth.anonymousLimits,
    };
    const limits = createAnonymousLimits(
      { ...ANONYMOUS_LIMITS, slotsPerAddress: 1 },
      () => Promise.resolve({ bavail: 900, blocks: 1000 }),
    );
    // The address admission charges, as the app resolves it.
    const admitted: string[] = [];
    const run = limits.run.bind(limits);
    limits.run = (address, ...rest) => {
      admitted.push(address);
      return run(address, ...rest);
    };
    // The disk sample starts closed and opens on its first reading.
    await new Promise((resolve) => setTimeout(resolve, 0));
    auth.anonymous = { version: 1, roles: ["viewer"] };
    auth.anonymousLimits = limits;
    cleanups.push(() => {
      limits.close();
      Object.assign(auth, saved);
      return Promise.resolve();
    });
    const target = services([], options).app(auth);
    cleanups.push(() => {
      target.authenticate.close();
      return Promise.resolve();
    });
    const server = serve({
      fetch: target.fetch,
      hostname: "127.0.0.1",
      port: 0,
    });
    if (!(server instanceof Server)) throw new Error("Expected HTTP/1");
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    });
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("No listener");
    return {
      read: (path: string, signal?: AbortSignal) =>
        fetch(
          `http://127.0.0.1:${String(address.port)}/api/v1/pages/${path}/read`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
            ...(signal && { signal }),
          },
        ),
      /** Whether the visitor's address holds its one admission slot now. */
      holds() {
        const [visitor] = new Set(admitted);
        if (visitor === undefined || admitted.some((each) => each !== visitor))
          throw new Error(`Expected one admitted address: ${String(admitted)}`);
        const release = limits.tryHold(visitor);
        if (release === undefined) return true;
        release();
        return false;
      },
    };
  }
  /** Each NDJSON line as it arrives. */
  async function* arriving(response: Response) {
    const body = response.body as ReadableStream<Uint8Array> | null;
    if (body === null) throw new Error("No body");
    const decoder = new TextDecoder();
    const reader = body.getReader();
    let rest = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      rest += decoder.decode(value, { stream: true });
      for (let end = rest.indexOf("\n"); end >= 0; end = rest.indexOf("\n")) {
        yield JSON.parse(rest.slice(0, end)) as PageReadLine;
        rest = rest.slice(end + 1);
      }
    }
  }
  async function eventually(check: () => boolean) {
    const deadline = Date.now() + 10_000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error("Timed out");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it("streams the top of the page before the last query ends and holds admission until the done line", async () => {
    const last = Promise.withResolvers<undefined>();
    const demo = await anonymousServer({
      before: (n) => (n === 1 ? last.promise : undefined),
    });
    const response = await demo.read("sales/long");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain(
      "application/x-ndjson",
    );
    const lines = arriving(response);
    // The first screen's query has answered; the fifth block's still waits.
    const first = await lines.next();
    expect(first.value).toMatchObject({
      block: "0.0",
      part: "tile:0:current",
      answer: { result: { fields: ["value"] } },
    });
    expect(demo.holds()).toBe(true);
    last.resolve(undefined);
    const rest: PageReadLine[] = [];
    for await (const line of lines) rest.push(line);
    expect(rest.at(-1)).toEqual({
      done: true,
      queries: 2,
      days: { today: "2026-10-20", through: "2026-10-19" },
      timings: expect.any(Array) as unknown,
    });
    expect(parts(rest).map((line) => line.block)).toContain("4.0");
    await eventually(() => !demo.holds());
  });

  it("returns its admission once when the client leaves mid stream", async () => {
    const last = Promise.withResolvers<undefined>();
    const demo = await anonymousServer({
      before: (n) => (n === 1 ? last.promise : undefined),
    });
    const client = new AbortController();
    const response = await demo.read("sales/long", client.signal);
    expect(response.status).toBe(200);
    const lines = arriving(response);
    expect((await lines.next()).value).toMatchObject({ block: "0.0" });
    expect(demo.holds()).toBe(true);
    client.abort();
    await lines.return(undefined).catch(() => undefined);
    // The held query ends with the response, so the slot comes back while
    // the fifth block's query would still be waiting.
    await eventually(() => !demo.holds());
    last.resolve(undefined);
    // Returned exactly once: the address holds its one slot, not two.
    const again = await demo.read("sales/overview");
    expect(again.status).toBe(200);
    await again.text();
    await eventually(() => !demo.holds());
  });

  it("stops with the deadline's line once it runs past its deadline and returns its admission", async () => {
    const held = Promise.withResolvers<undefined>();
    const deadlineMs = 300;
    const demo = await anonymousServer({
      before: () => held.promise,
      anonymousDeadlineMs: deadlineMs,
    });
    const started = performance.now();
    const response = await demo.read("sales/long");
    expect(response.status).toBe(200);
    const lines = (await response.text())
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as PageReadLine);
    // Every query was held, so the deadline's line is the only one.
    expect(lines).toEqual([
      {
        error: {
          status: 429,
          code: "demo_busy",
          message: "The public demo is busy. Retry shortly.",
          field: "anonymous_requests",
          value: deadlineMs,
          rule: `An anonymous page read ends within ${String(deadlineMs)} ms.`,
          suggestion: expect.any(String) as unknown,
        },
      },
    ]);
    // The held queries stopped with the read instead of their own deadline.
    expect(performance.now() - started).toBeLessThan(
      ANONYMOUS_LIMITS.deadlineMs,
    );
    await eventually(() => !demo.holds());
    held.resolve(undefined);
  });

  it("stops with an error line before its next line would pass the byte cap", async () => {
    const cap = 4_000;
    const demo = await anonymousServer({ anonymousAnswerBytes: cap });
    const response = await demo.read("sales/long");
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(cap);
    const lines = text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as PageReadLine);
    expect(parts(lines).length).toBeGreaterThan(0);
    expect(lines.some((line) => "done" in line)).toBe(false);
    expect(lines.at(-1)).toEqual({
      error: expect.objectContaining({
        status: 400,
        code: "demo_result_too_large",
        field: "answer_bytes",
        value: expect.any(Number) as unknown,
        rule: expect.any(String) as unknown,
        suggestion: expect.any(String) as unknown,
      }) as unknown,
    });
    await eventually(() => !demo.holds());
  });

  it("sends the line that stops it only once the client took the lines before it", async () => {
    const { pageRead } = services([], { anonymousAnswerBytes: 4_000 });
    const started = await pageRead.start(
      anonymousPrincipal({ version: 1, roles: ["viewer"] }, "api"),
      "sales/long",
      {},
      randomUUID(),
    );
    // One query fills the first screen's tiles, so its parts are handed over
    // together, and one of them would pass the cap.
    const lines: PageReadLine[] = [];
    let waiting = 0;
    let waitingAtStop: number | undefined;
    await started.run(async (line) => {
      if (!("block" in line)) waitingAtStop = waiting;
      waiting++;
      await new Promise((resolve) => setTimeout(resolve, 20));
      waiting--;
      lines.push(line);
    });
    expect(parts(lines).length).toBeGreaterThan(0);
    expect(lines.at(-1)).toMatchObject({
      error: { code: "demo_result_too_large" },
    });
    expect(waitingAtStop).toBe(0);
  });

  it("ends with a done line or the line that stops it, wherever the cap falls", async () => {
    const visitor = anonymousPrincipal(
      { version: 1, roles: ["viewer"] },
      "api",
    );
    const readUnder = async (anonymousAnswerBytes?: number) => {
      const { pageRead } = services([], {
        ...(anonymousAnswerBytes !== undefined && { anonymousAnswerBytes }),
      });
      const started = await pageRead.start(
        visitor,
        "sales/overview",
        {},
        randomUUID(),
      );
      const lines: PageReadLine[] = [];
      await started.run((line) => {
        lines.push(line);
      });
      return lines;
    };
    const all = parts(await readUnder());
    const data = all.reduce(
      (bytes, line) => bytes + Buffer.byteLength(JSON.stringify(line)) + 1,
      0,
    );
    // Steps narrower than a done line, from a cap no part's reserve fits to
    // one everything fits: some cap takes every part and not the done line.
    let onlyDonePassed = false;
    let finished = false;
    for (let room = 0; room <= 1_600 && !finished; room += 64) {
      const lines = await readUnder(data + room);
      const last = lines.at(-1);
      if (last === undefined) throw new Error("The read sent no line");
      finished = "done" in last;
      if (finished) continue;
      expect(last).toMatchObject({ error: { code: "demo_result_too_large" } });
      expect(last).not.toHaveProperty("block");
      onlyDonePassed ||= parts(lines).length === all.length;
    }
    expect(onlyDonePassed).toBe(true);
    expect(finished).toBe(true);
  });
});

describe("a signed-in read", () => {
  it("sends the eager comparison's exact query before the first KPI when the page omits shell controls", async () => {
    const { pageRead } = services();
    const reader = person(["viewer"]);
    const path = "sales/weekly";
    const eager = await pageRead.start(
      reader,
      path,
      { plan: true },
      randomUUID(),
    );
    const prior = eager.asks.find(
      (ask) => ask.part === "tile:0:previous_spark",
    );
    if (prior?.kind !== "own") throw new Error("Missing eager comparison");
    const { dataset, aql, input, limit, page_size } = prior;
    const deferred = await pageRead.start(
      reader,
      path,
      { defer_kpi_comparison_series: true },
      randomUUID(),
    );
    const lines: PageReadLine[] = [];
    await deferred.run((line) => {
      lines.push(line);
    });
    expect(lines[0]).toEqual({
      deferred: [
        {
          block: "0.0",
          part: prior.part,
          query: { dataset, aql, input, limit, page_size },
        },
      ],
    });
    // The comparison may share its sparkline's query, so count the parts.
    const planned = (plan: typeof eager.plan) =>
      plan.queries.flatMap((query) => query.parts.map((part) => part.part));
    expect(planned(eager.plan)).toContain(prior.part);
    expect(planned(deferred.plan)).not.toContain(prior.part);
    expect(planned(eager.plan).length - planned(deferred.plan).length).toBe(1);
    expect(parts(lines).map((part) => part.part)).not.toContain(prior.part);
    expect(lines.at(-1)).toMatchObject({
      done: true,
      queries: deferred.plan.queries.length,
    });
  });

  it("counts a page the same for the browser, its plan and its export", async () => {
    const { pageRead } = services();
    const reader = person(["viewer"]);
    await migrator.query(
      `insert into "user"(id,name,email,provider,email_verified_at_sign_in) values ($1,'Exporter',$1 || '@example.com','dev',true)`,
      [reader.id],
    );
    const exporterOf = async (path: string): Promise<Principal> => {
      const { rows } = await migrator.query<{ id: string }>(
        `insert into page_export(page,format,filters,theme,requested_by,connection,datasets,required_filters)
         values ($1,'pdf','{}'::jsonb,'light',$2,'{}'::jsonb,array[$3],'[]'::jsonb) returning id`,
        [path, reader.id, SALES.dataset],
      );
      return {
        ...reader,
        via: "api",
        page_export: {
          id: String(rows[0]?.id),
          catalog_datasets: [SALES.dataset],
          query_datasets: [SALES.dataset],
          row_scopes: { [SALES.dataset]: null },
          alert_sources: {},
          record_sources: {},
          alert_rules: [],
          reference_date: NOW.toISOString().slice(0, 10),
          conditions: [],
          format: "pdf",
          filters: [],
        },
      };
    };
    const ways = async (path: string) =>
      [
        [reader, { defer_kpi_comparison_series: true }],
        [reader, { plan: true }],
        [await exporterOf(path), {}],
      ] as const;

    // 31 queries whole. The browser's 15 comparison lines wait, and each is
    // one query of one line, so no follow-up asks for more than the plan has.
    const fits = "sales/sparklines";
    const [browser, planned, exported] = await Promise.all(
      (await ways(fits)).map(([principal, body]) =>
        pageRead.start(principal, fits, body, randomUUID()),
      ),
    );
    expect(planned?.plan.queries).toHaveLength(31);
    expect(browser?.plan.queries).toHaveLength(31);
    expect(exported).toBeDefined();
    const waiting = browser?.requests.slice(31) ?? [];
    expect(waiting).toHaveLength(SPARKLINES);
    const lines = (planned?.asks ?? []).filter(({ part }) =>
      part.endsWith(":previous_spark"),
    );
    expect(waiting).toEqual(
      lines.map((ask) => {
        if (ask.kind !== "own")
          throw new Error("A comparison line is a series");
        expect(ask).toMatchObject({ limit: 1000, page_size: 1000 });
        return { dataset: ask.dataset, aql: ask.aql, input: ask.input };
      }),
    );

    const over = "sales/sparklines-over";
    for (const [principal, body] of await ways(over))
      await expect(
        pageRead.start(principal, over, body, randomUUID()),
      ).rejects.toMatchObject({ code: "page.too_many_queries", value: 41 });
  });

  it("has no anonymous deadline: it reads to its done line", async () => {
    const { pageRead } = services([], {
      anonymousDeadlineMs: 1,
      before: () => new Promise((resolve) => setTimeout(resolve, 100)),
    });
    const started = await pageRead.start(
      person(["viewer"]),
      "sales/overview",
      {},
      randomUUID(),
    );
    const lines: PageReadLine[] = [];
    await started.run((line) => {
      lines.push(line);
    });
    expect(parts(lines).map((line) => "answer" in line)).toEqual([
      true,
      true,
      true,
    ]);
    expect(lines.at(-1)).toMatchObject({ done: true, queries: 1 });
  });
});

describe("the stream's send rule", () => {
  const rule = { graceMs: 50, minimumBytesPerSecond: 1000 };
  const pause = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  it("aborts the read when the client stops taking lines", async () => {
    const stream = streamedQueryResponse(
      {},
      new AbortController().signal,
      rule,
    );
    // Nobody reads the body, so the first write waits past its allowance.
    await expect(stream.write("x".repeat(10))).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(stream.signal.aborted).toBe(true);
    await expect(stream.write("{}\n")).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("does not count time spent waiting for queries", async () => {
    const stream = streamedQueryResponse(
      {},
      new AbortController().signal,
      rule,
    );
    const body = stream.response.body;
    if (body === null) throw new Error("No body");
    const reader = body.getReader();
    for (let line = 0; line < 3; line++) {
      // A query far slower than the grace, then a line the client takes.
      await pause(120);
      const read = reader.read();
      await stream.write("{}\n");
      expect((await read).done).toBe(false);
    }
    expect(stream.signal.aborted).toBe(false);
    stream.close();
    expect((await reader.read()).done).toBe(true);
  });
});

// A block in a person's space reads through this same route, with `blocks`
// naming its place (docs/specs/2026-12-10-your-space.md, Y2): the page is
// decided first, and only that block's queries run, each decided and audited.
describe("a block read from a person's space", () => {
  it("runs only the named block's queries, each decided and audited, linked to the read", async () => {
    const { app } = services();
    const viewer = await signIn(fixture.built, ["viewer"]);
    const answer = await read(
      app(),
      "sales/long",
      { cookie: viewer, origin: BASE },
      { blocks: ["4.0"] },
    );
    expect(answer.status).toBe(200);
    const requestId = answer.headers.get("x-request-id");
    const lines = await ndjson(answer);
    expect(lines).toEqual([
      expect.objectContaining({ block: "4.0", part: "tile:0:current" }),
      expect.objectContaining({ block: "4.0", part: "tile:0:comparison" }),
      expect.objectContaining({ block: "4.0", part: "tile:0:whole" }),
      expect.objectContaining({ done: true, queries: 1 }),
    ]);
    const decided = await migrator.query(
      "select 1 from audit_event where request_id::text=$1 and action='view' and resource_kind='page' and decision='allow'",
      [requestId],
    );
    expect(decided.rows).toHaveLength(1);
    const linked = await migrator.query<{ resource_id: string }>(
      "select resource_id from audit_event where request_id::text=$1 and action='link_query'",
      [requestId],
    );
    expect(linked.rows).toHaveLength(1);
    const own = await migrator.query<{ status: string }>(
      "select status from audit_event where request_id::text=$1 and action='query' order by at",
      [linked.rows[0]?.resource_id],
    );
    expect(own.rows.map((row) => row.status)).toEqual(["decided", "ok"]);
    const plan = await read(
      app(),
      "sales/long",
      { cookie: viewer, origin: BASE },
      { blocks: ["1.0", "2.0"], plan: true },
    );
    const planned = (await plan.json()) as {
      queries: { parts: { block: string }[] }[];
    };
    expect(
      new Set(
        planned.queries.flatMap((query) => query.parts.map((p) => p.block)),
      ),
    ).toEqual(new Set(["1.0", "2.0"]));
  });

  it("refuses the block of a page the reader may not open, before any query", async () => {
    const { app, sql } = services();
    const viewer = await signIn(fixture.built, ["viewer"]);
    const refused = await read(
      app(),
      "finance/costs",
      { cookie: viewer, origin: BASE },
      { blocks: ["0.0"] },
    );
    expect([403, 404]).toContain(refused.status);
    expect(await refused.text()).not.toContain(COGS.metric);
    expect(sql).toEqual([]);
  });

  it("reads nothing for a place that is not on the page, and refuses a malformed one", async () => {
    const { app, sql } = services();
    const viewer = await signIn(fixture.built, ["viewer"]);
    const none = await read(
      app(),
      "sales/overview",
      { cookie: viewer, origin: BASE },
      { blocks: ["9.9"] },
    );
    expect(await ndjson(none)).toEqual([
      expect.objectContaining({ done: true, queries: 0 }),
    ]);
    expect(sql).toEqual([]);
    for (const blocks of [["0"], ["0.0; drop"], [], Array(21).fill("0.0")]) {
      const bad = await read(
        app(),
        "sales/overview",
        { cookie: viewer, origin: BASE },
        { blocks },
      );
      expect(bad.status).toBe(400);
    }
  });
});
