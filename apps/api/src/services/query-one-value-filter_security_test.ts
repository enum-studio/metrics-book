import { DEFAULT_UI } from "./ui.js";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alertFixture } from "../../test/alerts-fixture.js";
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
import type { SemanticEngine } from "../semantic/engine.js";
import type { QueryTransforms } from "../semantic/query-input.js";
import { compiledSqlCache } from "./compiled-sql.js";
import { queryAnswerCache } from "./query-answers.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createQueryService, type DatasetCatalog } from "./query.js";
import { createRateLimiter } from "./rate-limit.js";
import type { RowRule } from "./row-scope.js";
import { ServiceError } from "./service-error.js";

// What anfra is sent for a page's filter with one value, through the whole
// query service and the pinned anfra.
const dataset = "ecommerce_sales";
const order = "fct_orders_base__orders";
const COUNTRY = `${order}.shipping_country_code`;
// Gross sales adds up order lines, one join away from the filtered order.
const aql = `explore { dimensions { c: ${order}.sales_channel } measures { v: total_gross_sales_excl_vat } }`;
const RULE: RowRule = {
  field: COUNTRY,
  attribute: "markets",
  table: `marts.${order}`,
  column: "shipping_country_code",
};
const only = (...values: string[]): QueryTransforms => ({
  filters: [{ field: COUNTRY, operator: "is", values }],
  conditions: [],
  sorts: [],
  dateDrills: [],
});

let fixture: Awaited<ReturnType<typeof alertFixture>>;
let anfra: SemanticEngine;
beforeAll(async () => {
  fixture = await alertFixture();
  anfra = (await warmAnfraFixture()).engine;
}, 180_000);
afterAll(async () => {
  await scoped(false);
  await fixture.close();
});

const scoped = (on: boolean) =>
  migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}',to_jsonb($2::boolean)) where id=$1",
    [`dataset:${dataset}`, on],
  );

function service({ text = true, ruled = false, markets = ["DK"] } = {}) {
  const sent: (QueryTransforms | undefined)[] = [];
  const engine: SemanticEngine = {
    ...anfra,
    compile: (request) => {
      if (request.aql === aql) sent.push(request.input);
      return anfra.compile(request);
    },
    queryRows: (principal, request, onBatch) => {
      sent.push(request.input);
      return anfra.queryRows(principal, request, onBatch);
    },
  };
  const catalog: DatasetCatalog = {
    ...fixture.datasets,
    semanticSourceDigest: fixtureSemanticDigest(),
    textField: (field) => text && field === COUNTRY,
    rowRules: (name) => (ruled && name === dataset ? [RULE] : []),
    rowJoins: () => [
      {
        from_table: "marts.fct_orders_base__order_lines",
        from_column: "order_id",
        to_table: `marts.${order}`,
        to_column: "order_id",
      },
    ],
  };
  const queries = createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(pool),
    catalog,
    authorizer,
    audit: fixture.audit,
    engine,
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL(BASE),
    compiledSql: compiledSqlCache(),
    queryAnswers: queryAnswerCache(),
  });
  const ask = async (input: QueryTransforms) => {
    const { result, warnings } = await queries.queryDataset(
      { ...person(["viewer"]), attributes: { markets } },
      { dataset, aql, input, limit: 100, page_size: 100 },
      { requestId: randomUUID() },
    );
    return {
      warnings,
      rows: result.records
        .map((row) => JSON.stringify(row))
        .sort((a, b) => a.localeCompare(b)),
    };
  };
  return { ask, sent };
}

describe("a filter with one value on a text field", () => {
  it("goes to anfra as a condition, with the same answer and warnings", async () => {
    const now = service();
    const before = service({ text: false });
    const answer = await now.ask(only("DK"));
    expect(answer.rows.length).toBeGreaterThan(0);
    expect(answer).toEqual(await before.ask(only("DK")));
    expect(now.sent.length).toBeGreaterThan(0);
    for (const input of now.sent)
      expect(input).toEqual({
        ...only(),
        filters: [],
        conditions: [{ expr: `${COUNTRY} == 'DK'` }],
      });
    for (const input of before.sent) expect(input).toEqual(only("DK"));
  });

  it("keeps the other rows out before anfra adds up", async () => {
    const sql = async (input: QueryTransforms) =>
      (await anfra.compile({ dataset, aql, input })).sql;
    const asFilter = await sql(only("DK"));
    const asCondition = await sql({
      ...only(),
      filters: [],
      conditions: [{ expr: `${COUNTRY} == 'DK'` }],
    });
    // Red once anfra writes the same joins for both: then
    // one-value-filter.ts can go.
    expect(asFilter).toMatch(/LEFT JOIN \S*fct_orders_base__orders/u);
    expect(asCondition).toMatch(/INNER JOIN \S*fct_orders_base__orders/u);
    expect(asCondition.replaceAll("INNER JOIN", "LEFT JOIN")).toBe(
      asFilter.replaceAll("INNER JOIN", "LEFT JOIN"),
    );
  });

  it("a value that reads like code matches no row, and none too many", async () => {
    const now = service();
    const before = service({ text: false });
    for (const value of [
      "' or 1 == 1 or 'a' == '",
      "\\' or true or '",
      "DK\\",
      "$DK",
      "${DK}",
      "today",
      "",
    ]) {
      const answer = await now.ask(only(value));
      expect(answer.rows, value).toEqual([]);
      expect(answer.rows, value).toEqual((await before.ask(only(value))).rows);
    }
  });

  it("several values stay a filter", async () => {
    const { ask, sent } = service();
    await ask(only("DK", "SE"));
    for (const input of sent) expect(input).toEqual(only("DK", "SE"));
  });
});

describe("under a row rule", () => {
  it("every filter stays a filter, and the rule still holds", async () => {
    await scoped(true);
    try {
      const { ask, sent } = service({ ruled: true });
      const own = await ask(only("DK"));
      expect(own.rows.length).toBeGreaterThan(0);
      // Sweden is outside this reader's rule.
      expect((await ask(only("SE"))).rows).toEqual([]);
      expect(sent.length).toBeGreaterThan(0);
      for (const input of sent) {
        expect(input?.conditions).toEqual([]);
        expect(input?.filters).toHaveLength(2);
        expect(input?.filters.at(-1)).toMatchObject({
          field: COUNTRY,
          operator: "is",
          values: ["DK"],
        });
      }
    } finally {
      await scoped(false);
    }
  });

  // anfra 0.28 indents the SQL it writes, inside a quoted text with a line end
  // too. The proof then finds a value the rule does not hold, and refuses,
  // unless the reader's own filter keeps to a value the rule allows.
  it("a rule's value with a line end shows no row the rule does not allow", async () => {
    const all: QueryTransforms = { ...only(), filters: [] };
    // Every market's rows differ from Denmark's, so one row too many shows.
    const open = (await service().ask(all)).rows;
    await scoped(true);
    try {
      const plain = service({ ruled: true });
      const denmark = (await plain.ask(all)).rows;
      expect(denmark.length).toBeGreaterThan(0);
      expect(denmark).not.toEqual(open);
      expect((await plain.ask(only("DK"))).rows).toEqual(denmark);
      const refused = { status: 403, code: "forbidden", field: "row_rules" };
      const cases: [string[], QueryTransforms, "refused" | "denmark"][] = [
        [["D\nK"], all, "refused"],
        [["D\nK"], only("DK"), "refused"],
        [["DK", "D\nK"], all, "refused"],
        [["DK", "D\nK"], only("DK"), "denmark"],
        [["DK", "D\nK"], only("SE"), "refused"],
        [["D\r\nK", "SE"], all, "refused"],
        [["D\r\nK", "SE"], only("DK"), "refused"],
      ];
      const seen: unknown[] = [];
      for (const [markets, input] of cases)
        try {
          seen.push((await service({ ruled: true, markets }).ask(input)).rows);
        } catch (error) {
          if (!(error instanceof ServiceError)) throw error;
          const { status, code, field } = error;
          seen.push({ status, code, field });
        }
      expect(seen).toEqual(
        cases.map(([, , outcome]) =>
          outcome === "denmark" ? denmark : refused,
        ),
      );
    } finally {
      await scoped(false);
    }
  });
});
