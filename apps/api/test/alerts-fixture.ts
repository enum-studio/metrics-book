import { DEFAULT_UI } from "../src/services/ui.js";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { warmAnfraFixture, fixtureSemanticDigest } from "./anfra-fixture.js";
import { seedCatalog } from "./catalog-fixture.js";
import { writeProjectCatalog } from "./project-catalog.js";
import { cerbosUrl, roleUrl } from "./database.js";
import { BASE, build, migrator, pool } from "./service-account.js";
import { logger } from "./log-sink.js";
import { createAuthorizer, type Authorizer } from "../src/access/authorize.js";
import { loadDatasetCatalog } from "../src/access/catalog.js";
import { createAuditLog } from "../src/audit/audit-log.js";
import { createCatalogService } from "../src/services/catalog.js";
import {
  createQueryService,
  type DatasetCatalog,
  type QueryInput,
} from "../src/services/query.js";
import { createQueryResultStore } from "../src/services/query-results-store.js";
import { createRateLimiter } from "../src/services/rate-limit.js";
import { deadlinedPool } from "../src/services/deadlined-pool.js";
import { createAlertService } from "../src/services/alerts.js";
import { createApp } from "../src/app.js";
import { apiKeyRuntime } from "../src/auth/api-keys.js";
import type { CatalogAlertRule } from "../src/access/page-catalog.js";

export const RULE: CatalogAlertRule = {
  name: "sales_down",
  metric: { dataset: "ecommerce_sales", metric: "total_net_sales_excl_vat" },
  when: { change: "±0%", against: "prior_period" },
  by: ["fct_orders_base__orders.channel"],
  grain: "week",
  severity: "warning",
  notify: ["owner"],
};
export const NOW = new Date("2026-10-20T12:00:00Z");

export async function alertFixture() {
  const anfra = await warmAnfraFixture();
  const fixture = await seedCatalog(migrator);
  const generation = randomUUID();
  await migrator.query(
    "insert into catalog_sync(id,git_sha,status,finished_at) values($1,'test','passed',clock_timestamp())",
    [generation],
  );
  const root = mkdtempSync(
    join(resolve("../../.metrics_book/state"), "alerts-"),
  );
  // The project declares finance restricted, so only finance_viewer and admin
  // read ecommerce_profit.
  writeProjectCatalog(
    root,
    {
      datasets: [
        { name: "ecommerce_sales", tags: ["domain:sales"], template: null },
        { name: "ecommerce_profit", tags: ["domain:finance"], template: null },
      ],
    },
    ["finance"],
  );
  const datasets = loadDatasetCatalog(root);
  const auditPool = deadlinedPool(roleUrl("audit_writer"));
  const audit = createAuditLog(auditPool, pool);
  // SDK-only page exports resolve dataset metadata before their metric dates.
  // The generic catalog fixture's datasets have unrelated random prefixes.
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, dataset, datasets)
    select 'dataset:' || name, 'dataset', 'semantic', name, jsonb_build_object('row_scoped',false,'tags',case when name='ecommerce_sales' then array['domain:sales'] else array['domain:finance'] end,'semantic_source_digest',$2::text), name, array[name]
    from unnest($1::text[]) as declared(name)`,
    [["ecommerce_sales", "ecommerce_profit"], fixtureSemanticDigest()],
  );
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, dataset, datasets)
    select 'metric:' || item.dataset || '.' || item.metric, 'metric', 'semantic', item.metric, $1::jsonb, item.dataset, array[item.dataset]
    from jsonb_to_recordset($2::jsonb) as item(dataset text, metric text)`,
    [
      JSON.stringify({
        format: "[$€]#,##0.00",
        values: {
          date: "dim_ecommerce_high_level__dates.calendar_date",
          periods: ["28d"],
          period: "28d",
          compare: "none",
          grain: "week",
          breakdowns: {},
          breakdown: "none",
        },
      }),
      JSON.stringify([
        RULE.metric,
        {
          dataset: "ecommerce_profit",
          metric: "total_cost_of_goods_sold_excl_vat",
        },
      ]),
    ],
  );
  function governed(
    authorizer: Authorizer = createAuthorizer(cerbosUrl()),
    rules: readonly CatalogAlertRule[] = [
      RULE,
      {
        ...RULE,
        name: "restricted",
        metric: {
          dataset: "ecommerce_profit",
          metric: "total_cost_of_goods_sold_excl_vat",
        },
      },
    ],
    valueExpression?: string,
    serving: DatasetCatalog = datasets,
  ) {
    const datasetLookups: string[] = [];
    const observedDatasets = {
      ...serving,
      attributes: (name: string) => {
        datasetLookups.push(name);
        return serving.attributes(name);
      },
    };
    const catalog = createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      pool: fixture.pool,
      authorizer,
      audit,
      catalog: serving,
      reports: { visibleReportIds: () => Promise.resolve([]) },
    });
    const reads: string[] = [];
    const cells: unknown[] = [];
    const engine = {
      ...anfra.engine,
      queryRows: (...args: Parameters<typeof anfra.engine.queryRows>) => {
        reads.push(args[1].aql);
        return anfra.engine.queryRows(...args);
      },
    };
    const substituted = (input: QueryInput): QueryInput => ({
      ...input,
      aql:
        valueExpression === undefined
          ? input.aql
          : input.aql.replace(
              "value: total_net_sales_excl_vat",
              `value: ${valueExpression}`,
            ),
    });
    const queries = createQueryService({
      ui: DEFAULT_UI,
      pool,
      results: createQueryResultStore(pool),
      catalog: serving,
      authorizer,
      audit,
      engine,
      limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
      publicBaseUrl: new URL(BASE),
    });
    const service = createAlertService({
      pool,
      gitSha: "test",
      rules,
      datasets: observedDatasets,
      now: () => NOW,
      audit,
      authorizer,
      queries: {
        ...queries,
        queryDataset: async (principal, input, options) => {
          const answer = await queries.queryDataset(
            principal,
            substituted(input),
            options,
          );
          cells.push(...answer.result.records.flat());
          return answer;
        },
        queryPageDataset: async (principal, input, options) => {
          if (!queries.queryPageDataset)
            throw new Error("The query service answers without storing");
          const answer = await queries.queryPageDataset(
            principal,
            substituted(input),
            options,
          );
          cells.push(...answer.result.records.flat());
          return answer;
        },
      },
      catalog,
    });
    return {
      service,
      queries,
      catalog,
      datasets,
      reads,
      datasetLookups,
      cells,
    };
  }
  const runtime = governed();
  const built = build([]);
  return {
    ...runtime,
    audit,
    withAuthorizer: governed,
    built,
    app: createApp({
      pool,
      auth: built.auth,
      logger,
      gitSha: "test",
      alertService: runtime.service,
      apiKeys: apiKeyRuntime(pool),
    }),
    async close() {
      await migrator.query("delete from catalog_sync where id=$1", [
        generation,
      ]);
      await fixture.remove();
      await migrator.query(
        "delete from catalog_node where id=any($1::text[])",
        [
          [
            "dataset:ecommerce_sales",
            "dataset:ecommerce_profit",
            `metric:${RULE.metric.dataset}.${RULE.metric.metric}`,
            "metric:ecommerce_profit.total_cost_of_goods_sold_excl_vat",
          ],
        ],
      );
      await auditPool.end();
      anfra.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
