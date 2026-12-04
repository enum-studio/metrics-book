import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alertFixture } from "../../test/alerts-fixture.js";
import {
  fixtureSemanticDigest,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";
import {
  authorizer,
  BASE,
  migrator,
  pool,
} from "../../test/service-account.js";
import type { Principal } from "../access/principal.js";
import type { QueryTransforms } from "../semantic/query-input.js";
import { maskingKey } from "./masking.js";
import { createQueryService, queryHash } from "./query.js";
import { queryAnswerCache } from "./query-answers.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createRateLimiter } from "./rate-limit.js";

// A page export principal reads only what its page shows. The query service
// adds the export's pinned periods to every query it runs for that principal,
// on real Postgres, Cerbos and anfra, so a caller that leaves them out still
// reads only the page's periods.
const dataset = "ecommerce_sales";
const orders = "fct_orders_base__orders";
const date = `${orders}.order_created_date`;
const count = `explore { measures { n: count(${orders}.order_id) } }`;
// A period with no orders in it: a scoped count is zero, an unscoped one is not.
const empty = `(${date} >= @2999-01-01 and ${date} <= @2999-12-31)`;
const everything = `(${date} >= @1900-01-01 and ${date} <= @2999-12-31)`;

let fixture: Awaited<ReturnType<typeof alertFixture>>;
beforeAll(async () => {
  fixture = await alertFixture();
  await warmAnfraFixture();
}, 180_000);
afterAll(async () => {
  await fixture.close();
});

async function services() {
  const { engine } = await warmAnfraFixture();
  return createQueryService({
    pool,
    results: createQueryResultStore(pool),
    catalog: {
      ...fixture.datasets,
      semanticSourceDigest: fixtureSemanticDigest(),
      rowRules: () => [],
      rowJoins: () => [],
    },
    authorizer,
    audit: fixture.audit,
    engine,
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL(BASE),
    maskingKey: maskingKey("3c".repeat(32)),
    queryAnswers: queryAnswerCache({ bytes: 0 }),
    tagPolicies: () => Promise.resolve(new Map()),
  });
}

async function person(): Promise<Principal> {
  const id = `exporter-${randomUUID().slice(0, 8)}`;
  await migrator.query(
    `insert into "user"(id,name,email,provider,email_verified_at_sign_in) values ($1,'Exporter',$1 || '@example.com','dev',true)`,
    [id],
  );
  return {
    kind: "person",
    id,
    client_id: null,
    via: "api",
    roles: ["viewer"],
    attributes: {},
  };
}

async function exporter(
  requester: Principal,
  conditions: { dataset: string; condition: string }[],
): Promise<Principal> {
  const exportId = (
    await migrator.query<{ id: string }>(
      `insert into page_export(page,format,filters,theme,requested_by,connection,datasets,required_filters)
       values ('sales','pdf','{}'::jsonb,'light',$1,'{}'::jsonb,array[$2],'[]'::jsonb) returning id`,
      [requester.id, dataset],
    )
  ).rows[0]?.id;
  return {
    ...requester,
    page_export: {
      id: String(exportId),
      catalog_datasets: [dataset],
      query_datasets: [dataset],
      row_scopes: { [dataset]: null },
      alert_sources: {},
      record_sources: {},
      alert_rules: [],
      reference_date: "2026-11-28",
      conditions,
      format: "pdf",
      filters: [],
    },
  };
}

const counted = (answer: { result: { records: unknown[][] } }) =>
  Number(answer.result.records[0]?.[0] ?? 0);

const auditedHash = async (requestId: string) =>
  (
    await migrator.query<{ aql_hash: string | null }>(
      "select aql_hash from audit_event where request_id = $1 and action = 'query' and aql_hash is not null",
      [requestId],
    )
  ).rows[0]?.aql_hash;

const transforms = (conditions: string[]): QueryTransforms => ({
  filters: [],
  conditions: conditions.map((expr) => ({ expr })),
  sorts: [],
  dateDrills: [],
});

describe("a page export principal's query", () => {
  it("reads only the export's pinned periods when the caller adds none", async () => {
    const queries = await services();
    const requester = await person();
    const own = await queries.queryDataset(requester, { dataset, aql: count });
    expect(counted(own)).toBeGreaterThan(0);
    const scoped = await queries.queryDataset(
      await exporter(requester, [{ dataset, condition: empty }]),
      { dataset, aql: count },
    );
    expect(counted(scoped)).toBe(0);
    // The audit records the query as it ran: the export's periods in it.
    expect(await auditedHash(scoped.request_id)).toBe(
      queryHash(count, transforms([empty])),
    );
    expect(scoped.link).toBeNull();
  });

  it("keeps the caller's own conditions beside the export's", async () => {
    const queries = await services();
    const scoped = await queries.queryDataset(
      await exporter(await person(), [{ dataset, condition: empty }]),
      { dataset, aql: count, input: transforms([everything]) },
    );
    expect(counted(scoped)).toBe(0);
    expect(await auditedHash(scoped.request_id)).toBe(
      queryHash(count, transforms([everything, empty])),
    );
  });

  it("adds a pinned period the caller already carries only once", async () => {
    const queries = await services();
    const scoped = await queries.queryDataset(
      await exporter(await person(), [{ dataset, condition: empty }]),
      { dataset, aql: count, input: transforms([empty]) },
    );
    expect(counted(scoped)).toBe(0);
    expect(await auditedHash(scoped.request_id)).toBe(
      queryHash(count, transforms([empty])),
    );
  });

  it("adds only the conditions pinned for the dataset it queries", async () => {
    const queries = await services();
    const scoped = await queries.queryDataset(
      await exporter(await person(), [
        { dataset: "ecommerce_profit", condition: empty },
        { dataset, condition: everything },
      ]),
      { dataset, aql: count },
    );
    expect(counted(scoped)).toBeGreaterThan(0);
    expect(await auditedHash(scoped.request_id)).toBe(
      queryHash(count, transforms([everything])),
    );
  });

  it("runs as an export with no pinned periods for the dataset, never as a plain query", async () => {
    const queries = await services();
    const scoped = await queries.queryDataset(
      await exporter(await person(), []),
      { dataset, aql: count },
    );
    expect(counted(scoped)).toBeGreaterThan(0);
    expect(await auditedHash(scoped.request_id)).toBe(
      queryHash(count, transforms([])),
    );
    expect(scoped.link).toBeNull();
  });

  it("leaves a row-scope check to the export's own record bounds", async () => {
    const queries = await services();
    const answer = await queries.queryDataset(
      await exporter(await person(), [{ dataset, condition: empty }]),
      { dataset, aql: count },
      { boundByExport: "row_scope_check" },
    );
    expect(counted(answer)).toBeGreaterThan(0);
  });

  it("scopes an alert-bound read that carries no alert source check", async () => {
    const queries = await services();
    const answer = await queries.queryDataset(
      await exporter(await person(), [{ dataset, condition: empty }]),
      { dataset, aql: count },
      { boundByExport: "alert_receipt" },
    );
    expect(counted(answer)).toBe(0);
  });

  it("adds nothing to a query of a principal that is not a page export", async () => {
    const queries = await services();
    const answer = await queries.queryDataset(await person(), {
      dataset,
      aql: count,
    });
    expect(await auditedHash(answer.request_id)).toBe(queryHash(count));
    expect(answer.link).not.toBeNull();
  });
});
