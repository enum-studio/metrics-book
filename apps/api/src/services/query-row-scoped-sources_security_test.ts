import { clockDays } from "./clock-days.js";
import { DEFAULT_UI } from "./ui.js";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alertFixture, NOW } from "../../test/alerts-fixture.js";
import {
  fixtureSemanticDigest,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";
import { person } from "../../test/catalog-fixture.js";
import {
  authorizer,
  BASE,
  migrator,
  pool,
} from "../../test/service-account.js";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { SemanticEngine } from "../semantic/engine.js";
import { answerApart } from "./apart-answer.js";
import { createPageRead, type PageReadLine } from "./page-read.js";
import { createPageService } from "./pages.js";
import { createQueryResultStore } from "./query-results-store.js";
import { compiledSqlCache } from "./compiled-sql.js";
import { queryAnswerCache } from "./query-answers.js";
import {
  createQueryService,
  measuresApart,
  type DatasetCatalog,
  type QueryDeps,
} from "./query.js";
import { createRateLimiter } from "./rate-limit.js";
import type { RowJoin, RowRule } from "./row-scope.js";
import { ServiceError } from "./service-error.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";

// Under a row rule no AQL that computes runs, whoever wrote it (security
// recheck, 6 December 2026): a person or agent, or a page or report in git.
// A page read and a report reach the same query service as any caller, so
// its text scan and the row-plan proof hold them too, and what a reader adds
// is scanned. A computation belongs in a governed metric or a dbt model.

const dataset = "ecommerce_sales";
const order = "fct_orders_base__orders";
// safe_divide is not in ROW_SAFE_FUNCTIONS: under a row rule it is refused.
const COMPUTING = `explore { dimensions { c: ${order}.shipping_country_code } measures { v: safe_divide(count(${order}.order_id), 2) } }`;
const GROSS = {
  dataset,
  metric: "total_gross_sales_excl_vat",
};
const PLAIN = `explore { measures { v: ${GROSS.metric} } }`;
const NET = `metric:${dataset}.total_net_sales_excl_vat`;
const COUNTRY: RowRule = {
  field: `${order}.shipping_country_code`,
  attribute: "markets",
  table: `marts.${order}`,
  column: "shipping_country_code",
};
const JOINS: RowJoin[] = [
  {
    from_table: "marts.fct_orders_base__order_lines",
    from_column: "order_id",
    to_table: `marts.${order}`,
    to_column: "order_id",
  },
];
const pages: PageCatalog = {
  shell: {
    groups: [{ name: "Sales", pages: ["sales/computed"] }],
    filters: [{ name: "period", kind: "period", default: "last_30_days" }],
    exports: [],
    csv: false,
  },
  pages: [
    {
      path: "sales/computed",
      title: "Computed",
      subtitle: "",
      parent: null,
      subpages: [],
      tab: "sales/computed",
      kind: "dashboard",
      layout_definition: STANDARD_LAYOUT,
      audience: "everyone",
      parameter: null,
      dimension: null,
      filters: ["period"],
      exports: [],
      csv: false,
      sections: [{ blocks: [{ kpi_tiles: { metrics: [GROSS] } }] }],
    },
  ],
  actions: [],
  record_types: [],
  connections: [],
  alert_rules: [],
};
type FieldFilter = { field: string; operator: string; values: string[] };
const denmark: Principal = {
  ...person(["viewer"]),
  attributes: { markets: ["DK"] },
};

let fixture: Awaited<ReturnType<typeof alertFixture>>;
let engine: SemanticEngine;
beforeAll(async () => {
  fixture = await alertFixture();
  engine = (await warmAnfraFixture()).engine;
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','true'::jsonb) where id=$1",
    [`dataset:${dataset}`],
  );
  // Gross sales is one sum over order lines joined to the orders that carry
  // the country rule, so the row-plan proof accepts its plain select.
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) select $1,'metric','semantic',$2,dataset,datasets,jsonb_set(attrs,'{values,date}',to_jsonb($3::text)) from catalog_node where id=$4 on conflict (id) do nothing",
    [
      `metric:${GROSS.dataset}.${GROSS.metric}`,
      GROSS.metric,
      `${order}.order_created_date`,
      NET,
    ],
  );
}, 180_000);
afterAll(async () => {
  await migrator.query("delete from catalog_node where id=$1", [
    `metric:${GROSS.dataset}.${GROSS.metric}`,
  ]);
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','false'::jsonb) where id=$1",
    [`dataset:${dataset}`],
  );
  await fixture.close();
});

function services(overrides: Partial<QueryDeps> = {}, ruled = true) {
  const datasets: DatasetCatalog = {
    ...fixture.datasets,
    semanticSourceDigest: fixtureSemanticDigest(),
    rowRules: (name) => (ruled && name === dataset ? [COUNTRY] : []),
    rowJoins: () => JOINS,
  };
  const queries = createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(pool),
    catalog: datasets,
    authorizer,
    audit: fixture.audit,
    engine,
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL(BASE),
    ...overrides,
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
    queries,
    datasets,
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
  });
  return { queries, pageRead };
}

/** The refusal's status, code, field and value, or the answer's rows. */
async function outcome(answer: Promise<unknown>) {
  return answer.then(
    (value) => ({ answer: value }),
    (caught: unknown) => {
      if (!(caught instanceof ServiceError)) throw caught;
      return {
        status: caught.status,
        code: caught.code,
        field: caught.field,
        value: caught.value,
      };
    },
  );
}

const audited = async (code: string) =>
  Number(
    (
      await pool.query<{ n: string }>(
        "select count(*) as n from audit_event where status=$1",
        [code],
      )
    ).rows[0]?.n,
  );

const statuses = async (requestId: string) =>
  (
    await migrator.query<{ status: string; decision: string }>(
      "select status, decision from audit_event where request_id::text=$1 and action='query' order by at",
      [requestId],
    )
  ).rows;

describe("AQL under a row rule, from every source", () => {
  it("decides and audits a page read's queries under the rule", async () => {
    const { pageRead } = services();
    const requestId = randomUUID();
    const started = await pageRead.start(
      denmark,
      "sales/computed",
      { filters: { period: "last_month" } },
      requestId,
    );
    expect(started.plan.queries.length).toBeGreaterThan(0);
    const lines: PageReadLine[] = [];
    await started.run((line) => {
      lines.push(line);
    });
    const answered = lines.filter((line) => "block" in line);
    expect(answered).toHaveLength(started.plan.queries.length);
    // The page's metric computes in its governed definition, so it answers.
    for (const line of answered) expect(line).toHaveProperty("answer");
    // Each planned query was decided by Cerbos and audited, linked to the read.
    const linked = await migrator.query<{ resource_id: string }>(
      "select resource_id from audit_event where request_id=$1 and action='link_query'",
      [requestId],
    );
    expect(linked.rows).toHaveLength(started.plan.queries.length);
    for (const { resource_id } of linked.rows)
      expect(await statuses(resource_id)).toEqual([
        { status: "decided", decision: "allow" },
        { status: "ok", decision: "allow" },
      ]);
  }, 120_000);

  it("refuses AQL that computes, a page's, a report's or a reader's alike, and audits the refusal", async () => {
    // A page read, a report and a reader reach queryDataset with the same
    // request, and no option exempts its AQL from the scan.
    const { queries } = services();
    const before = await audited("row_scoped_expression");
    const requestId = randomUUID();
    expect(
      await outcome(
        queries.queryDataset(
          denmark,
          { dataset, aql: COMPUTING },
          { requestId },
        ),
      ),
    ).toEqual({
      status: 403,
      code: "row_scoped_expression",
      field: "aql",
      value: "safe_divide(",
    });
    expect(await audited("row_scoped_expression")).toBe(before + 1);
    // Decided by Cerbos first, then refused, never answered.
    const linked = await migrator.query<{ resource_id: string }>(
      "select resource_id from audit_event where request_id=$1 and action='link_query'",
      [requestId],
    );
    expect(linked.rows).toHaveLength(1);
    const rows = await statuses(linked.rows[0]?.resource_id ?? "");
    expect(rows[0]).toEqual({ status: "decided", decision: "allow" });
    expect(rows.at(-1)?.status).toBe("row_scoped_expression");
    // The same metric, governed, answers Denmark's rows under the rule.
    const answer = await queries.queryDataset(
      denmark,
      { dataset, aql: PLAIN },
      { requestId: randomUUID() },
    );
    expect(answer.result.records).toHaveLength(1);
  }, 60_000);

  it("splits no query for a total under the rule: the row proof refuses its SQL first", async () => {
    // The plan has no order, so one query would leave its total out of some
    // rows. This reader hears of the rule, not of the measures.
    const aql = `explore { dimensions { k: ${order}.order_id } measures { plan: plan_total_net_sales_excl_vat, net: total_net_sales_excl_vat, placed: number_of_orders } }`;
    const asked: string[] = [];
    const { queries } = services();
    const principal = { ...denmark, id: `rule-${randomUUID()}` };
    expect(
      await outcome(
        answerApart(aql, (each) => {
          asked.push(each);
          return queries.queryDataset(principal, { dataset, aql: each });
        }),
      ),
    ).toMatchObject({ status: 403, code: "forbidden", field: "row_rules" });
    expect(asked).toEqual([aql]);
    const { rows } = await migrator.query<{ status: string }>(
      "select status from audit_event where principal_id=$1 and action='query' order by at",
      [principal.id],
    );
    expect(rows).toEqual([{ status: "decided" }, { status: "forbidden" }]);
  }, 60_000);

  it("holds each query asked apart to the rule, and audits each", async () => {
    // The refusal is made here: no two metrics of this dataset count one thing
    // by different joins. The queries it names run for real, under the rule.
    const measures = [`v: ${GROSS.metric}`, "n: number_of_orders"];
    const aql = `explore { dimensions { c: ${COUNTRY.field} } measures { ${measures.join(", ")} } }`;
    const { queries } = services();
    const principal = { ...denmark, id: `rule-${randomUUID()}` };
    const answer = await answerApart(aql, (each) =>
      each === aql
        ? Promise.reject(
            measuresApart(
              measures.map((measure) => [measure]),
              {},
              aql,
            ),
          )
        : queries.queryDataset(principal, { dataset, aql: each }),
    );
    expect(answer.result.records.map(([country]) => country)).toEqual(["DK"]);
    expect(answer.result.records[0]).not.toContain(null);
    const { rows } = await migrator.query<{ status: string }>(
      "select status from audit_event where principal_id=$1 and action='query' and status<>'decided'",
      [principal.id],
    );
    expect(rows).toEqual([{ status: "ok" }, { status: "ok" }]);
  }, 60_000);

  it("answers an or filter inside the rule, and reads its values as data", async () => {
    const { queries } = services();
    const country = `${order}.shipping_country_code`;
    const is = (field: string, value: string) => ({
      field,
      operator: "is",
      values: [value],
    });
    const ask = async (...groups: ReturnType<typeof is>[][]) => {
      const answer = await queries.queryDataset(
        denmark,
        {
          dataset,
          aql: `explore { dimensions { country: ${country}, channel: ${order}.channel } measures { v: ${GROSS.metric} } }`,
          input: {
            filters: groups.length
              ? [{ or: groups.map((filters) => ({ filters })) }]
              : [],
            conditions: [],
            sorts: [],
            dateDrills: [],
          },
        },
        { requestId: randomUUID() },
      );
      return answer.result.records
        .map((record) => JSON.stringify(record))
        .sort();
    };
    const all = await ask();
    const [first = "", second = ""] = all;
    expect(all.length).toBeGreaterThan(2);
    const channel = (row: string) => String((JSON.parse(row) as unknown[])[1]);
    // Every country in a group of its own still answers Denmark's rows alone.
    expect(await ask([is(country, "DK")], [is(country, "SE")])).toEqual(all);
    expect(await ask([is(country, "SE")], [is(country, "DE")])).toEqual([]);
    // A row matches any group, and every filter of that group.
    expect(
      await ask(
        [is(country, "DK"), is(`${order}.channel`, channel(first))],
        [is(`${order}.channel`, channel(second))],
        [is(country, "SE"), is(`${order}.channel`, channel(all[2] ?? ""))],
      ),
    ).toEqual([first, second]);
    // Text that reads as AQL matches no row and changes no filter.
    for (const value of [
      `\${${order}.channel}`,
      `x" or true or ${order}.channel is "`,
      "US$ 5 O'Brien",
    ])
      expect(
        await ask(
          [is(`${order}.channel`, value)],
          [is(`${order}.channel`, channel(first))],
        ),
        value,
      ).toEqual([first]);
    // The row plan proof reads no backslash in a value, in a group as alone.
    await expect(
      ask(
        [is(`${order}.channel`, "a\\")],
        [is(`${order}.channel`, channel(first))],
      ),
    ).rejects.toMatchObject({ status: 403, code: "forbidden" });
  }, 120_000);

  // The report SDK filters a picked bucket with `matches` once it knows the
  // column's grain, and row rules refuse `matches`.
  it("names no date grain under the rule, so a day picked still answers", async () => {
    const { queries } = services();
    const day = `${order}.order_created_date`;
    const ask = (filters: FieldFilter[], grain = "day") =>
      queries.queryDataset(
        denmark,
        {
          dataset,
          aql: `explore { dimensions { day: ${day} | ${grain}() } measures { v: ${GROSS.metric} } }`,
          input: { filters, conditions: [], sorts: [], dateDrills: [] },
        },
        { requestId: randomUUID() },
      );
    const all = await ask([]);
    expect(all.columns[0]).toMatchObject({ name: "day" });
    for (const { columns } of [all, await ask([], "month")])
      expect(columns[0]).not.toHaveProperty("transform");
    const row = all.result.records[0] ?? [];
    const picked = row[0];
    if (typeof picked !== "string") throw new Error("No day was answered");
    const one = await ask([{ field: day, operator: "is", values: [picked] }]);
    expect(one.result.records).toEqual([row]);
    expect(
      await outcome(
        ask([
          {
            field: day,
            operator: "matches",
            values: [`${picked.slice(0, 10)} until 2100-01-01`],
          },
        ]),
      ),
    ).toMatchObject({ status: 403, code: "row_scoped_expression" });
  }, 60_000);

  // A caller with no rule who sends the rule's own filter gives anfra the
  // same request, so both share one kept answer.
  it.each(["ruled", "free"] as const)(
    "gives neither reader of one kept answer the other's grain, the %s one first",
    async (first) => {
      const kept = queryAnswerCache();
      const compiled = compiledSqlCache();
      let runs = 0;
      const counting: SemanticEngine = {
        ...engine,
        queryRows: (...request) => {
          runs++;
          return engine.queryRows(...request);
        },
        ...(engine.runCompiled && {
          runCompiled: (...request) => {
            runs++;
            const run = engine.runCompiled;
            if (run === undefined) throw new Error("No runCompiled");
            return run(...request);
          },
        }),
      };
      const shared = {
        queryAnswers: kept,
        compiledSql: compiled,
        engine: counting,
      };
      const scoped = (on: boolean) =>
        migrator.query(
          "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}',$2::jsonb) where id=$1",
          [`dataset:${dataset}`, String(on)],
        );
      const aql = `explore { dimensions { month: ${order}.order_created_date | month() } measures { v: ${GROSS.metric} } }`;
      const input = (filters: FieldFilter[]) => ({
        filters,
        conditions: [],
        sorts: [],
        dateDrills: [],
      });
      const ask = async (who: "ruled" | "free") => {
        await scoped(who === "ruled");
        const { queries } = services(shared, who === "ruled");
        const answer = await queries.queryDataset(
          denmark,
          {
            dataset,
            aql,
            input: input(
              who === "ruled"
                ? []
                : [{ field: COUNTRY.field, operator: "is", values: ["DK"] }],
            ),
            page_size: 1,
          },
          { requestId: randomUUID() },
        );
        const stored = await queries.readQueryPage(denmark, answer.result_id, {
          page_size: 1,
        });
        const expected =
          who === "free" ? { kind: "date_trunc", grain: "month" } : undefined;
        for (const { columns } of [answer, stored])
          expect(columns.map((column) => column.transform)).toEqual([
            expected,
            undefined,
          ]);
        return { queries, id: answer.result_id };
      };
      const second = first === "ruled" ? "free" : "ruled";
      try {
        const before = await ask(first);
        expect(runs).toBe(1);
        const after = await ask(second);
        // Served from what the first one kept, and once more the other way.
        expect(runs).toBe(1);
        await ask(first);
        expect(runs).toBe(1);
        // A stored result answers only under the rules it was made under.
        await scoped(second === "ruled");
        await expect(
          after.queries.readQueryPage(denmark, before.id, {}),
        ).rejects.toMatchObject({ status: 404 });
      } finally {
        await scoped(true);
      }
    },
    60_000,
  );

  it("scans what a reader adds to a page's or report's AQL", async () => {
    const { queries } = services();
    const aql = PLAIN;
    const before = await audited("row_scoped_expression");
    const ask = (input: Parameters<typeof queries.queryDataset>[1]["input"]) =>
      outcome(
        queries.queryDataset(
          denmark,
          { dataset, aql, input },
          { requestId: randomUUID() },
        ),
      );
    const empty = { filters: [], conditions: [], sorts: [], dateDrills: [] };
    // Governed AQL alone answers.
    expect(await ask(empty)).toHaveProperty("answer");
    // A pattern Postgres raises on ("LIKE pattern must not end with escape
    // character"), whatever row it reads.
    expect(
      await ask({
        ...empty,
        filters: [
          {
            field: `${order}.shipping_country_code`,
            operator: "like",
            values: ["%\\"],
          },
        ],
      }),
    ).toMatchObject({
      status: 403,
      code: "row_scoped_expression",
      field: "input.filters[0].operator",
    });
    // A condition that computes.
    expect(
      await ask({
        ...empty,
        conditions: [{ expr: `1 / ${order}.order_number > 0` }],
      }),
    ).toMatchObject({
      status: 403,
      code: "row_scoped_expression",
      field: "input.conditions[0].expr",
    });
    // A sort that casts.
    expect(
      await ask({
        ...empty,
        sorts: [
          { field: `cast(${order}.channel, 'number')`, direction: "asc" },
        ],
      }),
    ).toMatchObject({
      status: 403,
      code: "row_scoped_expression",
      field: "input.sorts[0].field",
    });
    // Each refusal was decided and audited.
    expect(await audited("row_scoped_expression")).toBe(before + 3);
  }, 60_000);
});
