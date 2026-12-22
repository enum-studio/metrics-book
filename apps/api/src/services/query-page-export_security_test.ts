import { DEFAULT_UI } from "./ui.js";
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
import {
  rowScopeFingerprint,
  visibleEntityKeys,
  type RowRule,
} from "./row-scope.js";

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

function catalog(rules: RowRule[] = []) {
  return {
    ...fixture.datasets,
    semanticSourceDigest: fixtureSemanticDigest(),
    // The rules guard the sales dataset only, as the receipt's dataset does.
    rowRules: (name: string) => (name === dataset ? rules : []),
    rowJoins: () => [],
  };
}

async function services(rules: RowRule[] = []) {
  const { engine } = await warmAnfraFixture();
  return createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(pool),
    catalog: catalog(rules),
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

// A person with the finance role in the stored assignment, which is where
// access is decided, so a query on the restricted profit dataset reaches the
// receipt check instead of being refused as unavailable.
async function financePerson(): Promise<Principal> {
  const requester = await person();
  await migrator.query(
    `insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at)
     values($1 || '@example.com','dev',array['viewer','finance_viewer'],'test',$1,now())`,
    [requester.id],
  );
  return { ...requester, roles: ["viewer", "finance_viewer"] };
}

async function exporter(
  requester: Principal,
  conditions: { dataset: string; condition: string }[],
  sources: Partial<
    Pick<
      NonNullable<Principal["page_export"]>,
      | "query_datasets"
      | "record_sources"
      | "alert_sources"
      | "attachment_sources"
      | "entity_reads"
      | "row_scopes"
    >
  > = {},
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
      ...sources,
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

  it("stores the answer of the read that stores nothing for other callers, under the export", async () => {
    const queries = await services();
    const scoped = await exporter(await person(), []);
    // A page read asks for its answers to publish in the background; an
    // export's never does, so its release finds every answer published.
    const answer = await queries.queryPageDataset?.(
      scoped,
      { dataset, aql: count },
      { publishInBackground: true },
    );
    if (!answer) throw new Error("Missing queryPageDataset");
    // The export's release rechecks every answer it stored; an answer not
    // stored would escape that recheck.
    expect(answer.result_id).toEqual(expect.any(String));
    expect(answer.csv_status).toBeUndefined();
    const stored = await migrator.query<{
      page_export_id: string | null;
      publication_xid: string | null;
    }>(
      "select page_export_id, publication_xid from query_result where id = $1",
      [answer.result_id],
    );
    expect(stored.rows).toEqual([
      { page_export_id: scoped.page_export?.id, publication_xid: null },
    ]);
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

  it("refuses a dataset outside the export's query, record and alert datasets", async () => {
    const queries = await services();
    const requester = await person();
    const outside = await exporter(requester, [], {
      query_datasets: ["ecommerce_profit"],
      record_sources: { order_note: ["ecommerce_profit"] },
      alert_sources: { margin_drop: "ecommerce_profit" },
    });
    // Refused with no pinned periods for it, and under the alert opt-out too.
    for (const options of [{}, { boundByExport: "alert_receipt" as const }])
      await expect(
        queries.queryDataset(outside, { dataset, aql: count }, options),
      ).rejects.toMatchObject({
        status: 403,
        code: "forbidden",
        field: "dataset",
        value: dataset,
      });
    // Each of the three lists admits its dataset, with its pinned periods.
    for (const sources of [
      { query_datasets: [dataset] },
      { query_datasets: [], record_sources: { order_note: [dataset] } },
      { query_datasets: [], alert_sources: { margin_drop: dataset } },
    ]) {
      const answer = await queries.queryDataset(
        await exporter(requester, [{ dataset, condition: empty }], sources),
        { dataset, aql: count },
      );
      expect(counted(answer)).toBe(0);
    }
  });

  it("lifts the pinned periods only for the export's own query of its entity, whole", async () => {
    const queries = await services();
    const requester = await person();
    const channels = await queries.queryDataset(requester, {
      dataset,
      aql: `explore { dimensions { c: ${orders}.channel } }`,
    });
    const [first, second] = channels.result.records.flatMap(([value]) =>
      typeof value === "string" ? [value] : [],
    );
    if (first === undefined || second === undefined)
      throw new Error("Expected two channels");
    const entity = {
      field: `${orders}.channel`,
      operator: "is",
      values: [first],
    };
    const granted = await exporter(requester, [{ dataset, condition: empty }], {
      entity_reads: [{ dataset, aql: count, filters: [entity] }],
    });
    const own = { ...transforms([]), filters: [entity] };
    const read = async (
      as: Principal,
      input: QueryTransforms,
      aql = count,
      options: { boundByExport?: "entity" } = { boundByExport: "entity" },
    ) =>
      counted(await queries.queryDataset(as, { dataset, aql, input }, options));
    expect(await read(granted, own)).toBeGreaterThan(0);
    // Any other caller, text, entity, filter or export keeps the period.
    expect(await read(granted, own, count, {})).toBe(0);
    expect(await read(granted, own, `${count} `)).toBe(0);
    expect(await read(granted, transforms([]))).toBe(0);
    expect(
      await read(granted, {
        ...own,
        filters: [{ ...entity, values: [second] }],
      }),
    ).toBe(0);
    expect(
      await read(granted, { ...own, conditions: [{ expr: everything }] }),
    ).toBe(0);
    expect(
      await read(
        await exporter(requester, [{ dataset, condition: empty }]),
        own,
      ),
    ).toBe(0);
  });

  it("admits a dataset named only by the export's attachment sources, with its pinned periods", async () => {
    const queries = await services();
    const requester = await person();
    const attached = await exporter(
      requester,
      [{ dataset, condition: empty }],
      {
        query_datasets: [],
        attachment_sources: { annotation: { "sales.revenue": [dataset] } },
      },
    );
    expect(
      counted(await queries.queryDataset(attached, { dataset, aql: count })),
    ).toBe(0);
    await expect(
      queries.queryDataset(attached, {
        dataset: "ecommerce_profit",
        aql: count,
      }),
    ).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
      field: "dataset",
      value: "ecommerce_profit",
    });
  });

  it("lifts the pinned periods only for a row-scope check visibleEntityKeys mints", async () => {
    const channel: RowRule = {
      field: `${orders}.channel`,
      attribute: "channels",
      table: `marts.${orders}`,
      column: "channel",
    };
    const all = await (
      await services()
    ).queryDataset(await person(), {
      dataset,
      aql: `explore { dimensions { channel: ${channel.field}, id: ${orders}.order_id } }`,
      limit: 1000,
      page_size: 1000,
    });
    const first = all.result.records[0];
    const id: unknown = first?.[1];
    if (
      !first ||
      typeof first[0] !== "string" ||
      !(typeof id === "string" || typeof id === "number")
    )
      throw new Error("Missing a fixture order");
    const key = typeof id === "number" ? id.toString() : id;
    await migrator.query(
      "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','true'::jsonb) where id=$1",
      [`dataset:${dataset}`],
    );
    try {
      const queries = await services([channel]);
      const requester = {
        ...(await person()),
        attributes: { channels: [first[0]] },
      };
      const reader = await exporter(
        requester,
        [{ dataset, condition: empty }],
        {
          row_scopes: {
            [dataset]: rowScopeFingerprint(
              catalog([channel]),
              requester,
              dataset,
            ),
          },
        },
      );
      // The order has no rows in the export's empty period, yet the check
      // sees it: the row rules decide which entities a record may show.
      expect([
        ...(await visibleEntityKeys(
          queries,
          catalog([channel]),
          reader,
          [dataset],
          `${orders}.order_id`,
          [key],
        )),
      ]).toEqual([key]);
      // A caller that forges the receipt still reads only the pinned periods.
      const forged = await queries.queryDataset(
        reader,
        {
          dataset,
          aql: `explore { dimensions { entity_key: ${orders}.order_id } }`,
          input: {
            filters: [
              { field: `${orders}.order_id`, operator: "is", values: [key] },
            ],
            conditions: [],
            sorts: [],
            dateDrills: [],
          },
        },
        { rowScopeCheck: Object.freeze({ kind: "row_scope_check" as const }) },
      );
      expect(forged.result.records).toEqual([]);
    } finally {
      await migrator.query(
        "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','false'::jsonb) where id=$1",
        [`dataset:${dataset}`],
      );
    }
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

  describe("a row-scope receipt", () => {
    const entity = `explore { dimensions { entity_key: ${orders}.order_id } }`;

    // Runs visibleEntityKeys for a real row-scoped principal and hands the
    // receipt it minted to the test unspent: the wrapper strips it from the call.
    async function withReceipt(
      run: (context: {
        queries: Awaited<ReturnType<typeof services>>;
        reader: Principal;
        key: string;
        receipt: { readonly kind: "row_scope_check" };
      }) => Promise<void>,
    ) {
      const channel: RowRule = {
        field: `${orders}.channel`,
        attribute: "channels",
        table: `marts.${orders}`,
        column: "channel",
      };
      const all = await (
        await services()
      ).queryDataset(await person(), {
        dataset,
        aql: `explore { dimensions { channel: ${channel.field}, id: ${orders}.order_id } }`,
        limit: 1000,
        page_size: 1000,
      });
      const first = all.result.records[0];
      const id: unknown = first?.[1];
      if (
        !first ||
        typeof first[0] !== "string" ||
        !(typeof id === "string" || typeof id === "number")
      )
        throw new Error("Missing a fixture order");
      const key = typeof id === "number" ? id.toString() : id;
      await migrator.query(
        "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','true'::jsonb) where id=$1",
        [`dataset:${dataset}`],
      );
      try {
        const queries = await services([channel]);
        const requester = {
          ...(await financePerson()),
          attributes: { channels: [first[0]] },
        };
        const reader = await exporter(
          requester,
          [
            { dataset, condition: empty },
            { dataset: "ecommerce_profit", condition: empty },
          ],
          {
            query_datasets: [dataset, "ecommerce_profit"],
            row_scopes: {
              [dataset]: rowScopeFingerprint(
                catalog([channel]),
                requester,
                dataset,
              ),
            },
          },
        );
        let receipt: { readonly kind: "row_scope_check" } | undefined;
        await visibleEntityKeys(
          {
            queryDataset: (principal, request, options) => {
              receipt = options?.rowScopeCheck;
              return queries.queryDataset(principal, request, {
                ...options,
                rowScopeCheck: undefined,
              });
            },
          },
          catalog([channel]),
          reader,
          [dataset],
          `${orders}.order_id`,
          [key],
        );
        if (!receipt) throw new Error("visibleEntityKeys minted no receipt");
        await run({ queries, reader, key, receipt });
      } finally {
        await migrator.query(
          "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','false'::jsonb) where id=$1",
          [`dataset:${dataset}`],
        );
      }
    }

    const byKey = (key: string) => ({
      filters: [{ field: `${orders}.order_id`, operator: "is", values: [key] }],
      conditions: [],
      sorts: [],
      dateDrills: [],
    });

    it("lifts the pinned periods once, and is refused on a second use", async () => {
      await withReceipt(async ({ queries, reader, key, receipt }) => {
        const request = { dataset, aql: entity, input: byKey(key) };
        const first = await queries.queryDataset(reader, request, {
          rowScopeCheck: receipt,
        });
        expect(
          first.result.records.map(([id]) =>
            typeof id === "string" ? id : JSON.stringify(id),
          ),
        ).toEqual([key]);
        const second = await queries.queryDataset(reader, request, {
          rowScopeCheck: receipt,
        });
        expect(second.result.records).toEqual([]);
      });
    });

    it("keeps the pinned periods on for another principal", async () => {
      await withReceipt(async ({ queries, reader, key, receipt }) => {
        const other = { ...reader };
        const answer = await queries.queryDataset(
          other,
          { dataset, aql: entity, input: byKey(key) },
          { rowScopeCheck: receipt },
        );
        expect(answer.result.records).toEqual([]);
      });
    });

    it("keeps the pinned periods on for another dataset", async () => {
      await withReceipt(async ({ queries, reader, key, receipt }) => {
        // The same principal and the same query text, so only the dataset differs.
        const answer = await queries.queryDataset(
          reader,
          { dataset: "ecommerce_profit", aql: entity, input: byKey(key) },
          { rowScopeCheck: receipt },
        );
        expect(answer.result.records).toEqual([]);
      });
    });

    it("keeps the pinned periods on for another query", async () => {
      await withReceipt(async ({ queries, reader, receipt }) => {
        const answer = await queries.queryDataset(
          reader,
          { dataset, aql: count },
          { rowScopeCheck: receipt },
        );
        expect(counted(answer)).toBe(0);
      });
    });
  });
});
