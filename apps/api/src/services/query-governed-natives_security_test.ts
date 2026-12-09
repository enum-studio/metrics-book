import { DEFAULT_UI } from "./ui.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { alertFixture } from "../../test/alerts-fixture.js";
import {
  type AnfraFixture,
  startAnfraFixtureWithDefinitions,
} from "../../test/anfra-fixture.js";
import { randomUUID } from "node:crypto";
import {
  BASE,
  authorizer,
  migrator,
  pool,
} from "../../test/service-account.js";
import type { Principal } from "../access/principal.js";
import { createQueryService } from "./query.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createRateLimiter } from "./rate-limit.js";
import { ServiceError } from "./service-error.js";

// Security recheck, 6 December 2026. The natives a dataset's own definitions
// name through a passthrough are that dataset's governed allowance in the
// plan wall. A caller never borrows it: its own passthrough to the same
// native, direct or piped, is refused by the first wall. And the allowance
// is bounded: a governed native that reads beyond its arguments
// (READS_BEYOND_ARGUMENTS) is refused by the plan wall before anfra runs the
// plan, with no row read, for AQL that passes the first wall. So is every
// plan while the definitions cannot be read.

const dataset = "ecommerce_sales";
const order = "fct_orders_base__orders";
const DEFINITIONS = `
  metric zz_governed_channels {
    label: 'ZZ governed channels'
    type: 'number'
    definition: @aql count_distinct(sql_text('regexp_replace', ${order}.channel, '_', ' ')) ;;
  }
  metric zz_governed_setting {
    label: 'ZZ governed setting'
    type: 'number'
    definition: @aql max(sql_number('strpos', sql_text('current_setting', 'threads'), ${order}.channel)) ;;
  }
`;

let fixture: Awaited<ReturnType<typeof alertFixture>>;
let serving: AnfraFixture;
beforeAll(async () => {
  fixture = await alertFixture();
  serving = await startAnfraFixtureWithDefinitions(dataset, DEFINITIONS);
}, 240_000);
afterAll(async () => {
  try {
    serving.close();
  } finally {
    await fixture.close();
  }
});

const reader: Principal = {
  kind: "person",
  id: "governed-natives-reader",
  client_id: null,
  via: "api",
  roles: ["viewer"],
  attributes: {},
};

/** A query service over this test's anfra, counting the rows anfra sends. */
function service(options: { showFails?: boolean } = {}) {
  const read = { calls: 0, rows: 0, shows: 0 };
  const queries = createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(pool),
    catalog: { ...fixture.datasets, rowRules: () => [], rowJoins: () => [] },
    authorizer,
    audit: fixture.audit,
    engine: {
      ...serving.engine,
      show: (request) => {
        read.shows += 1;
        return options.showFails
          ? Promise.reject(new Error("anfra did not answer"))
          : serving.engine.show(request);
      },
      queryRows: (principal, request, onBatch) => {
        read.calls += 1;
        return serving.engine.queryRows(
          principal,
          request,
          async (rows, signal) => {
            read.rows += rows.length;
            await onBatch(rows, signal);
          },
        );
      },
    },
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL(BASE),
  });
  return { queries, read };
}

async function ask(
  queries: ReturnType<typeof service>["queries"],
  aql: string,
): Promise<{
  answer?: string;
  status?: number;
  code?: string;
  field?: string | null;
  value?: unknown;
  suggestion?: string | null;
  detail?: unknown;
}> {
  return queries.queryDataset(reader, { dataset, aql }).then(
    (answer) => ({ answer: JSON.stringify(answer.result.records) }),
    (caught: unknown) => {
      if (!(caught instanceof ServiceError)) throw caught;
      return {
        status: caught.status,
        code: caught.code,
        field: caught.field,
        value: caught.value,
        suggestion: caught.suggestion,
        detail: caught.detail,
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

it("lets a definition's governed native run, and refuses a caller's own passthrough to it, direct or piped", async () => {
  const { queries } = service();
  // The definition's own passthrough runs: regexp_replace is governed here.
  expect(
    await ask(queries, `explore { measures { n: zz_governed_channels } }`),
  ).toHaveProperty("answer");
  const before = await audited("passthrough_not_allowed");
  const direct = `dimension ${order}.zz = sql_text('regexp_replace', ${order}.channel, '_', ' ');\nexplore { dimensions { x: ${order}.zz } measures { n: count(${order}.order_id) } }`;
  expect(await ask(queries, direct)).toMatchObject({
    status: 403,
    code: "passthrough_not_allowed",
    field: "aql",
    value: "regexp_replace",
  });
  for (const piped of [
    `explore { measures { n: count(${order}.order_id) } filters { 'regexp_replace' | sql_text(${order}.channel, '_', ' ') == 'paid search' } }`,
    `explore { measures { n: count(${order}.order_id) } filters { ('regexp_replace' | (sql_text(${order}.channel, '_', ' '))) == 'paid search' } }`,
  ])
    expect(await ask(queries, piped), piped).toMatchObject({
      status: 403,
      code: "passthrough_not_allowed",
      field: "aql",
      value: "sql_text",
    });
  expect((await audited("passthrough_not_allowed")) - before).toBe(3);
}, 120_000);

it("refuses a governed native that reads beyond its arguments in the plan, before anfra runs it", async () => {
  const { queries, read } = service();
  const before = await audited("passthrough_not_allowed");
  // The caller's own passthrough is on the list, so the first wall passes
  // it, and naming one proves the plan before anfra runs it.
  const refused = await ask(
    queries,
    `explore { measures { s: zz_governed_setting } filters { sql_truefalse('starts_with', ${order}.channel, 'p') } }`,
  );
  expect(refused).toMatchObject({
    status: 403,
    code: "passthrough_not_allowed",
    field: "aql",
    value: "current_setting",
  });
  expect(refused.suggestion).toContain("dbt model");
  expect(read).toMatchObject({ calls: 0, rows: 0 });
  // Without a caller passthrough too: a definition naming a native that
  // reads beyond its arguments proves the plan before anfra runs it.
  expect(
    await ask(queries, `explore { measures { s: zz_governed_setting } }`),
  ).toMatchObject({
    status: 403,
    code: "passthrough_not_allowed",
    value: "current_setting",
  });
  expect(read).toMatchObject({ calls: 0, rows: 0 });
  expect((await audited("passthrough_not_allowed")) - before).toBe(2);
}, 120_000);

it("proves every plan before anfra runs it while the definitions cannot be read", async () => {
  // Security review M2, 6 December 2026: unread definitions allow nothing,
  // and a definition's native is refused before it runs, not after.
  const { queries, read } = service({ showFails: true });
  expect(
    await ask(queries, `explore { measures { s: zz_governed_setting } }`),
  ).toMatchObject({
    status: 403,
    code: "passthrough_not_allowed",
    value: "current_setting",
  });
  expect(
    await ask(queries, `explore { measures { n: zz_governed_channels } }`),
  ).toMatchObject({
    status: 403,
    code: "passthrough_not_allowed",
    value: "regexp_replace",
  });
  expect(read).toMatchObject({ calls: 0, rows: 0 });
  // A plan of bound functions alone is proved, then answered.
  expect(
    await ask(queries, `explore { measures { n: count(${order}.order_id) } }`),
  ).toHaveProperty("answer");
  expect(read.calls).toBe(1);
}, 120_000);

it("reads the definitions behind the allowance again after a passed catalog sync", async () => {
  // Recheck L5: a redeploy without an api restart must not keep an old
  // allowance. A publish ends in a passed catalog sync.
  const { queries, read } = service();
  const aql = `explore { measures { n: zz_governed_channels } }`;
  expect(await ask(queries, aql)).toHaveProperty("answer");
  expect(await ask(queries, aql)).toHaveProperty("answer");
  expect(read.shows).toBe(1);
  const sync = randomUUID();
  await migrator.query(
    "insert into catalog_sync(id,git_sha,status,finished_at) values($1,'test','passed',clock_timestamp())",
    [sync],
  );
  try {
    expect(await ask(queries, aql)).toHaveProperty("answer");
    expect(read.shows).toBe(2);
    expect(await ask(queries, aql)).toHaveProperty("answer");
    expect(read.shows).toBe(2);
  } finally {
    await migrator.query("delete from catalog_sync where id=$1", [sync]);
  }
}, 120_000);
