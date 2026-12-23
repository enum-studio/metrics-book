import { clockDays } from "./clock-days.js";
import { DEFAULT_UI } from "./ui.js";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alertFixture, NOW, RULE } from "../../test/alerts-fixture.js";
import {
  catalogColumn,
  catalogModel,
  serveFlaggedRun,
  switchDuringQuery,
} from "../../test/lineage-flags.js";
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
import type { CatalogAlertRule, PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { SemanticEngine } from "../semantic/engine.js";
import { createAlertService } from "./alerts.js";
import { maskingKey, tagPolicy } from "./masking.js";
import { exportFilters } from "./page-export-scope.js";
import { createPageExports } from "./page-exports.js";
import { createPageMarkdown } from "./page-markdown.js";
import { createPageRead, type PageReadLine } from "./page-read.js";
import { createPageService } from "./pages.js";
import { createQueryService } from "./query.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createRateLimiter } from "./rate-limit.js";
import { createRecordService } from "./records.js";
import { createRecordStore } from "./record-store.js";
import type { RowJoin, RowRule } from "./row-scope.js";
import type { ServiceError } from "./service-error.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";

// Spec decision 5, page exports, on real Postgres, Cerbos and anfra: one page
// exported by a person who may not unmask `pii` shows keyed hashes, and by a
// person who may unmask it shows the real values. Every query of the export
// is the requester's own, audited with its masking. A finished file whose
// answers, query blocks and alert blocks alike, show a tag in the clear is
// refused to a requester for whom that tag is masked now, and so is one whose
// answer is gone. A queued file is never rechecked: it answers 202.
const dataset = "ecommerce_sales";
const orders = "fct_orders_base__orders";
const customer = `${orders}.customer_id`;
const TAGGED = `dbt_column:${customer}`;
const DIMENSION = `dimension:${customer}`;
// A map reads a numeric dimension of the orders table as its latitude and
// another as its longitude: the fixture has no coordinates, and masking and
// row rules decide on the field, whatever it holds.
const LATITUDE = `${orders}.order_total_incl_vat_eur`;
const LONGITUDE = `${orders}.shipping_price_excl_vat_eur`;
const PLACE = `${orders}.shipping_country_code`;
// A heat layer's own place: two more numeric columns of the orders.
const HEAT_LATITUDE = `${orders}.time_to_ship_in_hours`;
const HEAT_LONGITUDE = `${orders}.time_to_deliver_in_days`;
// One sum over order lines joined to the orders that carry the country rule,
// so the row-plan proof accepts a map's plain select over it.
const GROSS = "total_gross_sales_excl_vat";
const COUNTRY: RowRule = {
  field: PLACE,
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
const key = maskingKey("2d".repeat(32));
const sha256 = tagPolicy(
  "pii",
  "Identifies or contacts a single person, alone or with other columns.",
  { mask: "sha256", aggregates: "count_only" },
);
const fin = tagPolicy("fin", "Confidential figures.", {
  mask: "sha256_number",
  aggregates: "count_only",
});
// An alert block's metric, tagged on its own: no column it reads carries fin.
const METRIC = `metric:${RULE.metric.dataset}.${RULE.metric.metric}`;
const alertRule: CatalogAlertRule = {
  ...RULE,
  name: "export_total",
  by: undefined,
};
const pages: PageCatalog = {
  shell: { groups: [], filters: [], exports: ["markdown", "pdf"], csv: true },
  pages: [
    {
      path: "sales/customers",
      title: "Customers",
      subtitle: "",
      parent: null,
      subpages: [],
      tab: "Customers",
      kind: "dashboard",
      layout_definition: STANDARD_LAYOUT,
      audience: "everyone",
      parameter: null,
      dimension: null,
      filters: [],
      exports: ["markdown", "pdf"],
      csv: true,
      sections: [{ blocks: [{ table: { rows: customer, dataset } }] }],
    },
    {
      path: "sales/pivot",
      title: "Pivot",
      subtitle: "",
      parent: null,
      subpages: [],
      tab: "Pivot",
      kind: "dashboard",
      layout_definition: STANDARD_LAYOUT,
      audience: "everyone",
      parameter: null,
      dimension: null,
      filters: [],
      exports: ["markdown", "pdf"],
      csv: true,
      sections: [
        {
          blocks: [
            {
              pivot: {
                rows: customer,
                columns: `${orders}.channel`,
                metrics: [{ dataset, metric: "total_net_sales_excl_vat" }],
                dataset,
                totals: true,
              },
            },
          ],
        },
      ],
    },
    {
      path: "sales/alerts",
      title: "Alerts",
      subtitle: "",
      parent: null,
      subpages: [],
      tab: "Alerts",
      kind: "dashboard",
      layout_definition: STANDARD_LAYOUT,
      audience: "everyone",
      parameter: null,
      dimension: null,
      filters: [],
      exports: ["pdf"],
      csv: true,
      sections: [{ blocks: [{ alerts: { rules: [alertRule.name] } }] }],
    },
    {
      path: "sales/places",
      title: "Places",
      subtitle: "",
      parent: null,
      subpages: [],
      tab: "Places",
      kind: "dashboard",
      layout_definition: STANDARD_LAYOUT,
      audience: "everyone",
      parameter: null,
      dimension: null,
      filters: [],
      exports: ["markdown"],
      csv: true,
      sections: [
        {
          blocks: [
            {
              map: {
                points: PLACE,
                latitude: LATITUDE,
                longitude: LONGITUDE,
                metrics: [{ dataset, metric: GROSS }],
              },
            },
          ],
        },
      ],
    },
    ...[
      // Customers' places as heat under the points: the heat reads two other
      // numeric columns of the orders, so a tag on one masks the heat alone.
      {
        path: "sales/heat",
        heat: {
          points: PLACE,
          latitude: HEAT_LATITUDE,
          longitude: HEAT_LONGITUDE,
          metric: { dataset, metric: GROSS },
          dataset,
        },
      },
      // The heat of a dataset a viewer may not open: finance is restricted.
      {
        path: "sales/heat-restricted",
        heat: {
          points: PLACE,
          latitude: HEAT_LATITUDE,
          longitude: HEAT_LONGITUDE,
          metric: {
            dataset: "ecommerce_profit",
            metric: "total_cost_of_goods_sold_excl_vat",
          },
          dataset: "ecommerce_profit",
        },
      },
    ].map(({ path, heat }) => ({
      path,
      title: "Heat",
      subtitle: "",
      parent: null,
      subpages: [],
      tab: "Heat",
      kind: "dashboard" as const,
      layout_definition: STANDARD_LAYOUT,
      audience: "everyone" as const,
      parameter: null,
      dimension: null,
      filters: [],
      exports: ["markdown" as const],
      csv: true,
      sections: [
        {
          blocks: [
            {
              map: {
                points: PLACE,
                latitude: LATITUDE,
                longitude: LONGITUDE,
                metrics: [{ dataset, metric: GROSS }],
                heat,
              },
            },
          ],
        },
      ],
    })),
  ],
  actions: [],
  record_types: [],
  connections: [],
  alert_rules: [alertRule],
};

let fixture: Awaited<ReturnType<typeof alertFixture>>;
let engine: SemanticEngine;
beforeAll(async () => {
  fixture = await alertFixture();
  engine = (await warmAnfraFixture()).engine;
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','false'::jsonb) where id=$1",
    [`dataset:${dataset}`],
  );
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'dbt_column', 'mart', 'customer_id', '{"policy_tags":["pii"]}'::jsonb, array[$2])`,
    [TAGGED, dataset],
  );
  // The table's rows name the dimension as the dataset lists it.
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'dimension', 'semantic', $2, '{}'::jsonb, array[$3])`,
    [DIMENSION, customer, dataset],
  );
}, 180_000);
afterAll(async () => {
  await migrator.query("delete from catalog_node where id = any($1::text[])", [
    [TAGGED, DIMENSION],
  ]);
  await fixture.close();
});

// A pool whose first read of a page export's row is followed by `after`, so a
// poll can cross the runner's page_export_finish between its two reads.
function racing(target: pg.Pool, after: () => Promise<unknown>): pg.Pool {
  let done = false;
  return new Proxy(target, {
    get(real, property) {
      const value: unknown = Reflect.get(real, property, real);
      if (property !== "query" || typeof value !== "function") return value;
      return async (...params: unknown[]) => {
        const result: unknown = await (
          value as (...a: unknown[]) => unknown
        ).apply(real, params);
        const first = params[0];
        const text =
          typeof first === "string"
            ? first
            : ((first as { text?: string } | undefined)?.text ?? "");
        if (
          !done &&
          text.includes('from "page_export"') &&
          text.includes('"answers"')
        ) {
          done = true;
          await after();
        }
        return result;
      };
    },
  });
}

function exports(
  crossing?: () => Promise<unknown>,
  // The engine the queries call, as a test wraps it (switchDuringQuery).
  inner: SemanticEngine = engine,
  rules: readonly RowRule[] = [],
) {
  const queries = createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(pool),
    catalog: {
      ...fixture.datasets,
      semanticSourceDigest: fixtureSemanticDigest(),
      rowRules: (name) => (name === dataset ? rules : []),
      rowJoins: () => JOINS,
    },
    authorizer,
    audit: fixture.audit,
    engine: inner,
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL(BASE),
    maskingKey: key,
    tagPolicies: () =>
      Promise.resolve(
        new Map([
          [sha256.tag, sha256],
          [fin.tag, fin],
        ]),
      ),
  });
  const common = {
    pool,
    authorizer,
    audit: fixture.audit,
    catalog: fixture.datasets,
  };
  const pageService = createPageService({
    ...common,
    pages,
    catalogService: fixture.catalog,
    days: clockDays(() => NOW),
  });
  const records = createRecordService({
    ...common,
    queries,
    store: createRecordStore(pool, authorizer, pages),
    recordTypes: [],
  });
  const alerts = createAlertService({
    pool,
    gitSha: "test",
    rules: [alertRule],
    datasets: fixture.datasets,
    now: () => NOW,
    audit: fixture.audit,
    authorizer,
    queries,
    catalog: fixture.catalog,
  });
  const pageExports = createPageExports({
    ui: DEFAULT_UI,
    gitSha: "test",
    metricCatalog: fixture.catalog,
    alertRules: [alertRule],
    now: () => NOW,
    ...common,
    ...(crossing && { pool: racing(pool, crossing) }),
    datasets: fixture.datasets,
    pageService,
    pageMarkdown: createPageMarkdown({
      ui: DEFAULT_UI,
      brand: DEFAULT_NUMBER_BRAND,
      queries,
      catalog: fixture.catalog,
      records,
      alerts: fixture.service,
      now: () => NOW,
    }),
  });
  const pageRead = createPageRead({
    pages: pageService,
    catalog: fixture.catalog,
    queries,
    datasets: { rowRules: (name) => (name === dataset ? rules : []) },
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
  });
  return { pageExports, queries, alerts, pageRead, pageService };
}

// The renderer's principal: the requester, narrowed to what the export
// pinned, built as the render credential builds it.
async function renderer(
  requester: Principal,
  exportId: string,
): Promise<Principal> {
  const { rows } = await migrator.query<{
    required_filters: unknown;
    format: string;
  }>("select required_filters, format from page_export where id = $1", [
    exportId,
  ]);
  const row = rows[0];
  if (row === undefined) throw new Error("No export");
  const scopes = exportFilters.parse(row.required_filters);
  const catalog = scopes.find((scope) => "catalog_datasets" in scope);
  if (catalog === undefined) throw new Error("No pinned catalog");
  return {
    ...requester,
    page_export: {
      id: exportId,
      format: row.format,
      ...catalog,
      alert_rules: scopes.flatMap((scope) =>
        "alert_rules" in scope ? scope.alert_rules : [],
      ),
      conditions: scopes.flatMap((entry) =>
        "condition" in entry ? [entry] : [],
      ),
      filters: scopes.flatMap((entry) => ("field" in entry ? [entry] : [])),
    },
  };
}
// The runner finishes a render with page_export_finish; its effect, here.
const finish = (exportId: string) =>
  migrator.query(
    "update page_export set status = 'done', file = decode('255044462d312e34', 'hex') where id = $1",
    [exportId],
  );
const exporter = async (roles: string[]) => {
  const id = `export-pdf-${randomUUID().slice(0, 8)}`;
  await migrator.query(
    `insert into "user"(id,name,email,provider,email_verified_at_sign_in) values ($1,'Exporter',$1 || '@example.com','dev',true)`,
    [id],
  );
  return person(id, roles);
};
const queued = async (
  pageExports: ReturnType<typeof exports>["pageExports"],
  requester: Principal,
  path: string,
) => {
  const answer = await pageExports.export(requester, path, { format: "pdf" });
  const exportId = "export_id" in answer ? answer.export_id : undefined;
  if (exportId === undefined) throw new Error("Expected a queued export");
  return exportId;
};
const byCustomerAql = `explore { dimensions { column_0: ${customer} } }`;

// One person, whose roles change between the render and the download.
const person = (id: string, roles: string[]): Principal => ({
  kind: "person",
  id,
  client_id: null,
  via: "browser",
  roles,
  attributes: {},
  connection: { kind: "session", id: `session-${id}` },
});
const markdownOf = async (principal: Principal, path = "sales/customers") => {
  const { pageExports } = exports();
  const answer = await pageExports.export(principal, path, {
    format: "markdown",
  });
  if (!("markdown" in answer)) throw new Error("Expected a Markdown export");
  return answer.markdown;
};
const HASH = /h_[0-9a-f]{16}/g;
const queryMasking = async (id: string) =>
  (
    await migrator.query<{ after: unknown }>(
      "select after from audit_event where principal_id = $1 and action = 'query' and after is not null order by id",
      [id],
    )
  ).rows.map(({ after }) => after);

describe("a page export", () => {
  it("shows keyed hashes to a requester with a masked tag and real values to one who may unmask it", async () => {
    const viewer = person(`export-viewer-${randomUUID()}`, ["viewer"]);
    const reader = person(`export-reader-${randomUUID()}`, [
      "viewer",
      "pii_reader",
    ]);
    const masked = await markdownOf(viewer);
    const real = await markdownOf(reader);
    const hashes = masked.match(HASH) ?? [];
    expect(hashes.length).toBeGreaterThan(0);
    expect(real.match(HASH)).toBeNull();
    // The same page, the same rows: only the masking differs.
    expect(real).not.toEqual(masked);
    // Every query of each export is the requester's own, with its masking.
    const viewerQueries = await queryMasking(viewer.id);
    expect(viewerQueries.length).toBeGreaterThan(0);
    for (const after of viewerQueries)
      expect(after).toEqual({ unmasked: [], masked: ["pii"] });
    const readerQueries = await queryMasking(reader.id);
    expect(readerQueries.length).toBeGreaterThan(0);
    for (const after of readerQueries)
      expect(after).toEqual({ unmasked: ["pii"], masked: [] });
  });

  it("leaves a pivot over a masked dimension out of a masked requester's Markdown and writes real ids for one who may unmask it", async () => {
    const viewer = person(`export-viewer-${randomUUID()}`, ["viewer"]);
    const reader = person(`export-reader-${randomUUID()}`, [
      "viewer",
      "pii_reader",
    ]);
    const masked = await markdownOf(viewer, "sales/pivot");
    const real = await markdownOf(reader, "sales/pivot");
    // The unmasking requester's grid: a row per customer, with totals.
    const ids = real.match(/cus_\d+/gu) ?? [];
    expect(ids.length).toBeGreaterThan(0);
    expect(real).toContain("### total_net_sales_excl_vat");
    expect(real).toContain("| Total |");
    expect(real.match(HASH)).toBeNull();
    // The masked requester's cells are refused (sorting by the customer
    // would reveal the order of the real ids), so the grid is left out: no
    // id, no row, no total of it reaches the file.
    expect(masked).not.toContain("### total_net_sales_excl_vat");
    expect(masked).not.toMatch(/cus_\d+/u);
    for (const id of new Set(ids)) expect(masked).not.toContain(id);
    expect(masked).not.toContain("| Total |");
    // Each requester's queries are their own, with their own masking.
    const viewerQueries = await queryMasking(viewer.id);
    expect(viewerQueries.length).toBeGreaterThan(0);
    for (const after of viewerQueries)
      expect(after).not.toMatchObject({ unmasked: ["pii"] });
    const readerQueries = await queryMasking(reader.id);
    expect(readerQueries).toContainEqual({ unmasked: ["pii"], masked: [] });
    for (const after of readerQueries)
      expect(after).not.toMatchObject({ masked: ["pii"] });
  });

  it("refuses a rendered file showing a tag in the clear once it is masked for the requester", async () => {
    const id = `export-pdf-${randomUUID().slice(0, 8)}`;
    await migrator.query(
      `insert into "user"(id,name,email,provider,email_verified_at_sign_in) values ($1,'Exporter',$1 || '@example.com','dev',true)`,
      [id],
    );
    const { pageExports, queries } = exports();
    const reader = person(id, ["viewer", "pii_reader"]);
    const queued = await pageExports.export(reader, "sales/customers", {
      format: "pdf",
    });
    const exportId = "export_id" in queued ? queued.export_id : undefined;
    if (exportId === undefined) throw new Error("Expected a queued export");
    // The renderer queries as the requester, narrowed to this export.
    const rendered = await queries.queryDataset(
      await renderer(reader, exportId),
      {
        dataset,
        aql: `explore { dimensions { column_0: ${customer} } }`,
      },
    );
    expect(rendered.masked_fields).toBeUndefined();
    // The database recorded the answer and its decision on the export.
    const recorded = await migrator.query<{
      answers: string[];
      masking: unknown;
    }>("select answers, masking from page_export where id = $1", [exportId]);
    expect(recorded.rows[0]).toMatchObject({
      answers: [rendered.result_id],
      masking: {
        unmasked: ["pii"],
        masked: [],
        catalog: expect.stringMatching(/^[a-f0-9]{64}$/) as unknown,
      },
    });
    await finish(exportId);
    // The requester still holds pii_reader: the download is released.
    await expect(pageExports.get(reader, exportId)).resolves.toMatchObject({
      id: exportId,
    });
    // The requester lost pii_reader: the file shows pii in the clear.
    const refused: unknown = await pageExports
      .get(person(id, ["viewer"]), exportId)
      .catch((error: unknown) => error);
    expect(refused).toMatchObject({
      status: 403,
      code: "stored_result_masking_changed",
      field: "id",
      value: "pii",
      suggestion: expect.stringContaining("Export the page again") as unknown,
    });
    const audited = await migrator.query<{
      decision: string;
      status: string;
      after: unknown;
    }>(
      "select decision, status, after from audit_event where principal_id = $1 and action = 'export' and resource_kind = 'page_export' order by id",
      [id],
    );
    expect(audited.rows).toEqual([
      {
        decision: "allow",
        status: "decided",
        after: { unmasked: ["pii"], masked: [] },
      },
      {
        decision: "deny",
        status: "stored_result_masking_changed",
        after: { unmasked: [], masked: ["pii"] },
      },
    ]);
  });

  it("answers 202 before the render to a requester who may not unmask, then releases the masked file", async () => {
    const { pageExports, queries } = exports();
    const viewer = await exporter(["viewer"]);
    const exportId = await queued(pageExports, viewer, "sales/customers");
    // Queued: no answer yet, and nothing is rechecked.
    await expect(pageExports.get(viewer, exportId)).resolves.toMatchObject({
      id: exportId,
      status: "pending",
      file: null,
    });
    const rendered = await queries.queryDataset(
      await renderer(viewer, exportId),
      { dataset, aql: byCustomerAql },
    );
    expect(rendered.masked_fields?.map((each) => each.tag)).toEqual(["pii"]);
    await finish(exportId);
    // The file shows pii masked, as the requester sees it: released.
    const released = await pageExports.get(viewer, exportId);
    expect(released.file).not.toBeNull();
  });

  it("keeps a masked requester's export masked when it reads through the page read", async () => {
    const { pageExports, pageRead } = exports();
    const viewer = await exporter(["viewer"]);
    const exportId = await queued(pageExports, viewer, "sales/customers");
    const started = await pageRead.start(
      await renderer(viewer, exportId),
      "sales/customers",
      {},
      randomUUID(),
    );
    const lines: PageReadLine[] = [];
    await started.run((line) => {
      lines.push(line);
    });
    expect(lines.at(-1)).toMatchObject({ done: true });
    const answers = lines.flatMap((line) =>
      "answer" in line ? [line.answer] : [],
    );
    expect(answers.length).toBeGreaterThan(0);
    for (const answer of answers) {
      expect(answer.masked_fields?.map((each) => each.tag)).toEqual(["pii"]);
      const column = answer.result.fields.indexOf(
        answer.masked_fields?.[0]?.field ?? "",
      );
      // Every value is a keyed hash; a missing customer stays missing.
      const values = answer.result.records.map((row) => row[column]);
      expect(values.some((value) => typeof value === "string")).toBe(true);
      for (const value of values)
        if (value !== null) expect(value).toMatch(/^h_[0-9a-f]{16}$/u);
    }
  });

  it("never releases the file of a row that was not done when the poll began", async () => {
    let exportId = "";
    const { pageExports, queries } = exports(() => finish(exportId));
    const viewer = await exporter(["viewer"]);
    exportId = await queued(pageExports, viewer, "sales/customers");
    // The file shows pii masked, as the requester sees it, so only the race
    // could hold it back.
    await queries.queryDataset(await renderer(viewer, exportId), {
      dataset,
      aql: byCustomerAql,
    });
    // The runner finishes the file between the poll's two reads: the status
    // read was pending, so nothing was rechecked and nothing is released.
    expect(await pageExports.get(viewer, exportId)).toMatchObject({
      id: exportId,
      status: "pending",
      file: null,
    });
    // The next poll reads done, rechecks and releases it.
    const later = await exports().pageExports.get(viewer, exportId);
    expect(later.status).toBe("done");
    expect(later.file).not.toBeNull();
  });

  it("refuses an export reading a column the lineage check flags, and a file rendered before the flag, even to an admin", async () => {
    const { pageExports, queries } = exports();
    const admin = await exporter(["admin"]);
    const exportId = await queued(pageExports, admin, "sales/customers");
    await queries.queryDataset(await renderer(admin, exportId), {
      dataset,
      aql: byCustomerAql,
    });
    await finish(exportId);
    await expect(pageExports.get(admin, exportId)).resolves.toMatchObject({
      id: exportId,
    });
    // The table's rows as an admin reads them before the flag.
    const rows = (await markdownOf(admin))
      .split("\n")
      .filter((line) => /^\| cus_\d+ \|$/.test(line));
    // A new generation's lineage step flags customer_id: a column derived
    // from a tagged one that declares something else (mb check skipped). Its
    // catalog sync has not run, so only the step's table names the flag.
    const served = await serveFlaggedRun(migrator, {
      [TAGGED]: {
        fin: {
          code: "policy_tags.lineage_untagged",
          origin: "finance.ledger.amount",
          suggestion: "mb tags apply fin finance.ledger.amount --downstream",
          relations: [orders],
        },
      },
    });
    const upstream = await catalogColumn(
      migrator,
      "raw",
      "finance.ledger.amount",
      [dataset],
    );
    const model = await catalogModel(migrator, orders, [dataset]);
    try {
      const denied = {
        status: 403,
        code: "policy_tags.lineage_untagged",
        value: "fin",
        suggestion: "mb tags apply fin finance.ledger.amount --downstream",
      };
      expect(
        await pageExports.get(admin, exportId).catch((error: unknown) => error),
      ).toMatchObject({ ...denied, field: "id" });
      // Someone who may not see the upstream is not told its name.
      await upstream.show(["another_dataset"]);
      const unnamed: unknown = await pageExports
        .get(admin, exportId)
        .catch((error: unknown) => error);
      expect(unnamed).toMatchObject({
        status: 403,
        code: denied.code,
        field: "id",
      });
      const { message, rule, suggestion } = unnamed as ServiceError;
      expect(JSON.stringify([message, rule, suggestion])).not.toContain(
        "ledger",
      );
      // A live export leaves the refused block out, as it does every refused
      // block: none of the table's rows leaves.
      const flagged = await markdownOf(admin);
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(flagged).not.toContain(row);
    } finally {
      await upstream.drop();
      await model.drop();
      await served.drop();
    }
  });

  it("refuses a render's query and a live export when a switch begins while anfra runs it (round 6 M1)", async () => {
    const admin = await exporter(["admin"]);
    const rows = (await markdownOf(admin))
      .split("\n")
      .filter((line) => /^\| cus_\d+ \|$/.test(line));
    expect(rows.length).toBeGreaterThan(0);
    const served = await serveFlaggedRun(migrator);
    try {
      // The pdf renderer's query: refused, so no answer is kept to render.
      const render = switchDuringQuery(engine, migrator, {
        columns: { [TAGGED]: { tags: ["fin"] } },
      });
      try {
        const { pageExports, queries } = exports(undefined, render.engine);
        const exportId = await queued(pageExports, admin, "sales/customers");
        const refused = await queries
          .queryDataset(await renderer(admin, exportId), {
            dataset,
            aql: byCustomerAql,
          })
          .catch((error: unknown) => error);
        expect(refused).toMatchObject({
          status: 503,
          code: "unavailable",
          field: "run_id",
          value: served.run,
        });
        expect(render.runs).toHaveLength(1);
      } finally {
        await render.drop();
      }
      // A live Markdown export whose block query raced.
      const live = switchDuringQuery(engine, migrator, {
        columns: { [TAGGED]: { tags: ["fin"] } },
        resolved: true,
        when: "batch",
      });
      try {
        // The whole export is refused, so none of the table's rows leaves.
        const answer = await exports(undefined, live.engine)
          .pageExports.export(admin, "sales/customers", { format: "markdown" })
          .catch((error: unknown) => error);
        expect(live.runs).toHaveLength(1);
        expect(answer).toMatchObject({
          status: 503,
          code: "unavailable",
          field: "run_id",
          value: served.run,
        });
        for (const row of rows)
          expect(JSON.stringify(answer)).not.toContain(row);
      } finally {
        await live.drop();
      }
    } finally {
      await served.drop();
    }
  });

  it("refuses a finished file whose answer is gone to a requester with a masked tag", async () => {
    const { pageExports, queries } = exports();
    const viewer = await exporter(["viewer"]);
    const exportId = await queued(pageExports, viewer, "sales/customers");
    const rendered = await queries.queryDataset(
      await renderer(viewer, exportId),
      { dataset, aql: byCustomerAql },
    );
    await finish(exportId);
    await expect(pageExports.get(viewer, exportId)).resolves.toMatchObject({
      id: exportId,
    });
    // A size cap evicts the answer the file was rendered from.
    await migrator.query("delete from query_result where id = $1", [
      rendered.result_id,
    ]);
    expect(
      await pageExports.get(viewer, exportId).catch((error: unknown) => error),
    ).toMatchObject({
      status: 403,
      code: "stored_result_masking_changed",
      field: "id",
      value: "pii",
    });
  });

  // Migration 0120: a render's note read folds the tags its narrows show
  // into the export's decision, beside its answers, so the release rechecks
  // them. records.ts calls page_export_note_masking as the note read does;
  // page-export-pdf_security_test.ts proves a PDF's note read folds pii.
  it("refuses a finished file whose notes showed a tag in the clear beside an answer that showed none, and releases it without the notes", async () => {
    const listed = `dimension:${orders}.order_id`;
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dimension', 'semantic', 'order_id', '{}'::jsonb, array[$2])
       on conflict (id) do nothing`,
      [listed, dataset],
    );
    try {
      const { pageExports, queries } = exports();
      const untagged = `explore { measures { n: count(${orders}.order_id) } }`;
      for (const notes of [false, true]) {
        const reader = await exporter(["viewer", "pii_reader"]);
        const exportId = await queued(pageExports, reader, "sales/customers");
        // The runner claims it: only an export being rendered keeps a fold.
        await migrator.query("select public.page_export_claim($1)", [exportId]);
        await queries.queryDataset(await renderer(reader, exportId), {
          dataset,
          aql: untagged,
        });
        if (notes)
          await pool.query(
            "select public.page_export_note_masking($1::uuid,$2::jsonb)",
            [exportId, JSON.stringify({ unmasked: ["pii"], masked: [] })],
          );
        const recorded = await migrator.query<{ masking: unknown }>(
          "select masking from page_export where id = $1",
          [exportId],
        );
        // The fold adds the note's tags and keeps the answer's catalog.
        expect(recorded.rows[0]?.masking).toEqual({
          unmasked: notes ? ["pii"] : [],
          masked: [],
          catalog: expect.stringMatching(/^[a-f0-9]{64}$/) as unknown,
        });
        await finish(exportId);
        await expect(pageExports.get(reader, exportId)).resolves.toMatchObject({
          id: exportId,
        });
        const lost: unknown = await pageExports
          .get(person(reader.id, ["viewer"]), exportId)
          .catch((error: unknown) => error);
        if (notes)
          expect(lost).toMatchObject({
            status: 403,
            code: "stored_result_masking_changed",
            value: "pii",
          });
        else expect(lost).toMatchObject({ id: exportId });
      }
      // A fold is refused for an export that is not being rendered.
      const done = await exporter(["viewer"]);
      const finished = await queued(pageExports, done, "sales/customers");
      await finish(finished);
      await expect(
        pool.query(
          "select public.page_export_note_masking($1::uuid,$2::jsonb)",
          [finished, JSON.stringify({ unmasked: [], masked: [] })],
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await migrator.query("delete from catalog_node where id = $1", [listed]);
    }
  });

  it("refuses a finished file of alert blocks only once its metric's tag is masked for the requester", async () => {
    await migrator.query(
      `update catalog_node set attrs = attrs || '{"policy_tags":["fin"],"policy_tags_own":["fin"]}'::jsonb where id = $1`,
      [METRIC],
    );
    try {
      const { pageExports, alerts } = exports();
      const reader = await exporter(["viewer", "fin_reader"]);
      const exportId = await queued(pageExports, reader, "sales/alerts");
      // The renderer evaluates the alert block as the requester.
      const [answer] = await alerts.evaluate(await renderer(reader, exportId), [
        alertRule.name,
      ]);
      expect(answer?.masked_fields).toBeUndefined();
      expect(answer?.groups.some((group) => group.value !== null)).toBe(true);
      const recorded = await migrator.query<{
        answers: string[];
        masking: { unmasked: string[] } | null;
      }>("select answers, masking from page_export where id = $1", [exportId]);
      expect(recorded.rows[0]?.answers.length).toBeGreaterThan(0);
      expect(recorded.rows[0]?.masking?.unmasked).toContain("fin");
      await finish(exportId);
      await expect(pageExports.get(reader, exportId)).resolves.toMatchObject({
        id: exportId,
      });
      // The requester lost fin_reader: the file shows the value in the clear.
      expect(
        await pageExports
          .get(person(reader.id, ["viewer"]), exportId)
          .catch((error: unknown) => error),
      ).toMatchObject({
        status: 403,
        code: "stored_result_masking_changed",
        field: "id",
        value: "fin",
      });
    } finally {
      await migrator.query(
        "update catalog_node set attrs = attrs - 'policy_tags' - 'policy_tags_own' where id = $1",
        [METRIC],
      );
    }
  });
});

describe("a map on a page", () => {
  beforeAll(async () => {
    await migrator.query(
      "insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) select $1,'metric','semantic',$2,dataset,datasets,jsonb_set(attrs,'{values,date}',to_jsonb($3::text)) from catalog_node where id=$4 on conflict (id) do nothing",
      [
        `metric:${dataset}.${GROSS}`,
        GROSS,
        `${orders}.order_created_date`,
        `metric:${dataset}.total_net_sales_excl_vat`,
      ],
    );
  });
  afterAll(async () => {
    await migrator.query(
      "delete from catalog_node where id = any($1::text[])",
      [[`metric:${dataset}.${GROSS}`]],
    );
  });

  const read = async (
    principal: Principal,
    rules: readonly RowRule[] = [],
    path = "sales/places",
  ) => {
    const { pageRead } = exports(undefined, engine, rules);
    const started = await pageRead.start(principal, path, {}, randomUUID());
    const lines: PageReadLine[] = [];
    await started.run((line) => {
      lines.push(line);
    });
    return lines.filter((line) => "block" in line);
  };
  const placesOf = (lines: Awaited<ReturnType<typeof read>>) =>
    lines.flatMap((line) =>
      "answer" in line
        ? line.answer.result.records.flatMap((row) =>
            typeof row[0] === "string" ? [row[0]] : [],
          )
        : [],
    );

  it.each([
    ["latitude", LATITUDE, "order_total_incl_vat_eur"],
    ["longitude", LONGITUDE, "shipping_price_excl_vat_eur"],
  ])(
    "refuses the map's part when its %s is masked for the reader, and plots nothing",
    async (_axis, column, name) => {
      // Only the axis under test carries fin, so fin alone masks it.
      const tagged = `dbt_column:${column}`;
      const dimension = `dimension:${column}`;
      await migrator.query(
        `insert into catalog_node (id, kind, layer, name, attrs, datasets)
         values ($1, 'dbt_column', 'mart', $3, '{"policy_tags":["fin"]}'::jsonb, array[$2]),
                ($4, 'dimension', 'semantic', $5, '{}'::jsonb, array[$2])
         on conflict (id) do update set attrs = excluded.attrs`,
        [tagged, dataset, name, dimension, column],
      );
      try {
        const viewer = person(`map-viewer-${randomUUID()}`, [
          "viewer",
          "pii_reader",
        ]);
        const refused = await read(viewer);
        expect(refused.length).toBeGreaterThan(0);
        for (const line of refused) {
          expect(line).toMatchObject({
            error: {
              status: 403,
              code: "masked_field_filter",
              field: column,
              value: "fin",
            },
          });
          expect("answer" in line).toBe(false);
        }
        // The same page for a reader who may unmask fin plots its places.
        const reader = person(`map-reader-${randomUUID()}`, [
          "viewer",
          "pii_reader",
          "fin_reader",
        ]);
        expect(placesOf(await read(reader)).length).toBeGreaterThan(0);
      } finally {
        await migrator.query(
          "delete from catalog_node where id = any($1::text[])",
          [[tagged, dimension]],
        );
      }
    },
  );

  /** A heat page's points and heat lines, by part. */
  const heatRead = async (principal: Principal, path: string) => {
    const lines = await read(principal, [], path);
    const points = lines.filter((line) => line.part === "map:0:current");
    const heat = lines.filter((line) => line.part === "map_heat:current");
    expect(points).toHaveLength(1);
    return { points: points[0], heat };
  };

  it("refuses the heat alone when its latitude is masked for the reader, and the points still plot", async () => {
    const tagged = `dbt_column:${HEAT_LATITUDE}`;
    const dimension = `dimension:${HEAT_LATITUDE}`;
    // The other fields both layers read, listed untagged: a field the catalog
    // does not list takes every tag of its model, fin among them.
    const plain = [LATITUDE, LONGITUDE, PLACE, HEAT_LONGITUDE];
    const nodes = [
      tagged,
      dimension,
      ...plain.flatMap((field) => [
        `dbt_column:${field}`,
        `dimension:${field}`,
      ]),
    ];
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs, datasets)
       values ($1, 'dbt_column', 'mart', 'time_to_ship_in_hours', '{"policy_tags":["fin"]}'::jsonb, array[$2]),
              ($3, 'dimension', 'semantic', $4, '{}'::jsonb, array[$2])
       on conflict (id) do update set attrs = excluded.attrs`,
      [tagged, dataset, dimension, HEAT_LATITUDE],
    );
    for (const field of plain)
      await migrator.query(
        `insert into catalog_node (id, kind, layer, name, attrs, datasets)
         values ($1, 'dbt_column', 'mart', $3, '{}'::jsonb, array[$2]),
                ($4, 'dimension', 'semantic', $5, '{}'::jsonb, array[$2])
         on conflict (id) do update set attrs = excluded.attrs`,
        [
          `dbt_column:${field}`,
          dataset,
          field.split(".").at(-1),
          `dimension:${field}`,
          field,
        ],
      );
    try {
      const viewer = person(`heat-viewer-${randomUUID()}`, [
        "viewer",
        "pii_reader",
      ]);
      const { points, heat } = await heatRead(viewer, "sales/heat");
      // The whole line on failure, so a refusal names its own cause.
      if (points === undefined || !("answer" in points))
        throw new Error(`The points did not plot: ${JSON.stringify(points)}`);
      expect(heat).toHaveLength(1);
      expect(heat[0]).toMatchObject({
        error: {
          status: 403,
          code: "masked_field_filter",
          field: HEAT_LATITUDE,
          value: "fin",
        },
      });
      expect(heat[0] !== undefined && "answer" in heat[0]).toBe(false);
      // The Markdown says the heat is not shown, as for any refused block,
      // and the points' table is still there.
      const { pageExports } = exports();
      const answer = await pageExports.export(viewer, "sales/heat", {
        format: "markdown",
      });
      if (!("markdown" in answer)) throw new Error("Expected Markdown");
      expect(answer.markdown).toContain("_Not shown: map heat._");
      expect(answer.markdown).toContain("You may not read it");
      expect(answer.markdown).not.toContain("Heat under the points");
      expect(answer.markdown).toMatch(/Top \d+ of \d+ points by/u);
      // A reader who may unmask fin gets the heat's places.
      const reader = person(`heat-reader-${randomUUID()}`, [
        "viewer",
        "pii_reader",
        "fin_reader",
      ]);
      const unmasked = await heatRead(reader, "sales/heat");
      expect(placesOf(unmasked.heat).length).toBeGreaterThan(0);
    } finally {
      await migrator.query(
        "delete from catalog_node where id = any($1::text[])",
        [nodes],
      );
    }
  });

  it("leaves out the heat of a dataset the reader may not open, without a word, and the points still plot", async () => {
    const viewer = person(`heat-outsider-${randomUUID()}`, [
      "viewer",
      "pii_reader",
      "fin_reader",
    ]);
    const { points, heat } = await heatRead(viewer, "sales/heat-restricted");
    expect(placesOf(points ? [points] : []).length).toBeGreaterThan(0);
    // The read asks nothing of the closed dataset: no heat part at all.
    expect(heat).toEqual([]);
    const { pageExports } = exports();
    const answer = await pageExports.export(viewer, "sales/heat-restricted", {
      format: "markdown",
    });
    if (!("markdown" in answer)) throw new Error("Expected Markdown");
    expect(answer.markdown).not.toContain("Heat under the points");
    expect(answer.markdown).not.toContain("map heat");
    expect(answer.markdown).not.toContain("ecommerce_profit");
    expect(answer.markdown).not.toContain("total_cost_of_goods_sold");
    // The page they are served has the map without its heat and no word of it.
    const { pageService } = exports();
    const served = await pageService.getPage(viewer, "sales/heat-restricted");
    const said = JSON.stringify(served);
    expect(said).toContain('"map"');
    expect(said).not.toContain('"heat"');
    expect(said).not.toContain("ecommerce_profit");
    expect(said).not.toContain("total_cost_of_goods_sold");
    // A reader of the finance domain gets the heat.
    const finance = person(`heat-finance-${randomUUID()}`, [
      "viewer",
      "finance_viewer",
      "pii_reader",
      "fin_reader",
    ]);
    const opened = await heatRead(finance, "sales/heat-restricted");
    expect(opened.heat).toHaveLength(1);
    expect(
      JSON.stringify(
        await pageService.getPage(finance, "sales/heat-restricted"),
      ),
    ).toContain('"heat"');
  });

  it("leaves out of the page read and the Markdown the place a row rule hides", async () => {
    await migrator.query(
      "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','true'::jsonb) where id=$1",
      [`dataset:${dataset}`],
    );
    try {
      const reader = (markets: string[]) => ({
        ...person(`map-rows-${randomUUID()}`, [
          "viewer",
          "pii_reader",
          "fin_reader",
        ]),
        attributes: { markets },
      });
      const all = placesOf(
        await read(reader(["DK", "SE", "NO", "DE"]), [COUNTRY]),
      );
      const hidden = [...new Set(all)].filter((place) => place !== "DK");
      // The fixture sells to more than one market, so a rule has one to hide.
      expect(all).toContain("DK");
      expect(hidden.length).toBeGreaterThan(0);
      const denmark = reader(["DK"]);
      expect([...new Set(placesOf(await read(denmark, [COUNTRY])))]).toEqual([
        "DK",
      ]);
      const { pageExports } = exports(undefined, engine, [COUNTRY]);
      const answer = await pageExports.export(denmark, "sales/places", {
        format: "markdown",
      });
      if (!("markdown" in answer)) throw new Error("Expected Markdown");
      expect(answer.markdown).toContain("| DK |");
      for (const place of hidden)
        expect(answer.markdown).not.toContain(`| ${place} |`);
    } finally {
      await migrator.query(
        "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','false'::jsonb) where id=$1",
        [`dataset:${dataset}`],
      );
    }
  });

  it("leaves out of the heat, in the page read and the Markdown, the place a row rule hides", async () => {
    await migrator.query(
      "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','true'::jsonb) where id=$1",
      [`dataset:${dataset}`],
    );
    try {
      const reader = (markets: string[]) => ({
        ...person(`heat-rows-${randomUUID()}`, [
          "viewer",
          "pii_reader",
          "fin_reader",
        ]),
        attributes: { markets },
      });
      const heatOf = async (markets: string[]) => {
        const lines = await read(reader(markets), [COUNTRY], "sales/heat");
        return placesOf(
          lines.filter((line) => line.part === "map_heat:current"),
        );
      };
      const all = await heatOf(["DK", "SE", "NO", "DE"]);
      const hidden = [...new Set(all)].filter((place) => place !== "DK");
      // The heat has more than one market, so the rule has one to hide.
      expect(all).toContain("DK");
      expect(hidden.length).toBeGreaterThan(0);
      expect([...new Set(await heatOf(["DK"]))]).toEqual(["DK"]);
      const { pageExports } = exports(undefined, engine, [COUNTRY]);
      const answer = await pageExports.export(reader(["DK"]), "sales/heat", {
        format: "markdown",
      });
      if (!("markdown" in answer)) throw new Error("Expected Markdown");
      const heat = answer.markdown.slice(
        answer.markdown.indexOf("Heat under the points"),
      );
      expect(heat).toContain("| DK |");
      for (const place of hidden) expect(heat).not.toContain(`| ${place} |`);
    } finally {
      await migrator.query(
        "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','false'::jsonb) where id=$1",
        [`dataset:${dataset}`],
      );
    }
  });
});
