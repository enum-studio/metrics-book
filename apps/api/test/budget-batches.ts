import { randomUUID } from "node:crypto";
import { noLimit } from "./no-limit.js";
import pg from "pg";
import { datasetAttributes } from "./project-catalog.js";
import { cerbosUrl, roleUrl } from "./database.js";
import { addRecordWriter, budgetType, RECORD_TYPES } from "./records.js";
import { logger } from "./log-sink.js";
import { createAuthorizer, type Authorizer } from "../src/access/authorize.js";
import type { CatalogAction } from "../src/access/page-catalog.js";
import type { Principal } from "../src/access/principal.js";
import { createAuditLog } from "../src/audit/audit-log.js";
import { deployRecordTypes } from "../src/db/migrate.js";
import { createActionService } from "../src/services/actions.js";
import {
  createRecordStore,
  type BudgetItem,
} from "../src/services/record-store.js";
import { ServiceError } from "../src/services/query.js";

/** A real budget catalog, session, Postgres store and Cerbos for batch proofs. */
export function budgetBatchFixture() {
  const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
  const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
  const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
  const suffix = randomUUID().replaceAll("-", "");
  const sales = `batch_sales_${suffix}`;
  const spend = `batch_spend_${suffix}`;
  const budget = budgetType(
    [sales, spend].map((metric) => ({ metric, dataset: "orders" })),
  );
  budget.split_by = { [sales]: ["country", "channel"] };
  budget.attach = {
    metrics: [sales, spend].map((metric) => ({ metric, dataset: "orders" })),
    date: "period",
    grains: ["day", "month", "quarter", "year"],
  };
  const actions: CatalogAction[] = [
    {
      name: "set_budget",
      label: "Set budget",
      entity: "orders.day",
      fields: [{ name: "value", type: "number", required: true }],
      target: { records: "budget" },
      roles: ["admin", "finance_budget_owner", "marketing_budget_owner"],
    },
  ];
  const types = [...RECORD_TYPES, budget];
  const real = createAuthorizer(cerbosUrl());
  const decisions: string[] = [];
  const authorizer: Authorizer = {
    ...real,
    decide: async (principal, action, resource) => {
      if (typeof resource.attr.metric !== "string")
        throw new Error("Missing metric attribute");
      decisions.push(resource.attr.metric);
      if (real.decide === undefined)
        throw new Error("Missing Cerbos decision method");
      return real.decide(principal, action, resource);
    },
  };
  const store = createRecordStore(api, authorizer, {
    actions,
    record_types: types,
  });
  const service = createActionService({
    assistants: "run_at_once",
    limiter: noLimit,
    actions,
    recordTypes: types,
    pool: api,
    logger,
    authorizer,
    records: store,
    audit: createAuditLog(auditPool, api),
    catalog: {
      names: () => ["orders"],
      attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
    },
  });
  let principal: Principal;
  const year = String(new Date().getUTCFullYear() + 3);
  function item(
    value = "100.25",
    month = "01",
    metric = sales,
    narrow?: Record<string, string>,
  ): BudgetItem {
    const last = new Date(
      Date.UTC(Number(year), Number(month), 0),
    ).getUTCDate();
    return {
      attach_metric: metric,
      attach_grain: "month",
      attach_from: `${year}-${month}-01`,
      attach_to: `${year}-${month}-${String(last)}`,
      fields: { value },
      ...(narrow && { narrow }),
    };
  }
  /** One item for each day of the month, with the value `valueOf` gives it. */
  function days(
    month: string,
    valueOf: (day: number) => string = () => "10",
    narrow?: Record<string, string>,
    metric = sales,
  ): BudgetItem[] {
    const whole = item("0", month, metric, narrow);
    return Array.from(
      { length: Number(whole.attach_to.slice(-2)) },
      (_, index) => {
        const day = `${whole.attach_from.slice(0, 8)}${String(index + 1).padStart(2, "0")}`;
        return {
          ...whole,
          attach_grain: "day",
          attach_from: day,
          attach_to: day,
          fields: { value: valueOf(index + 1) },
        };
      },
    );
  }
  return {
    owner,
    api,
    actions,
    types,
    store,
    service,
    sales,
    spend,
    decisions,
    item,
    days,
    principal: () => principal,
    async setup() {
      await deployRecordTypes(roleUrl("migrator"), types);
      const writer = await addRecordWriter(owner);
      principal = {
        kind: "person",
        id: writer.id,
        roles: ["viewer", "finance_budget_owner"],
        attributes: {},
        via: "browser",
        client_id: null,
        connection: { kind: "session", id: writer.session },
      };
      for (const [metric, team] of [
        [sales, "finance"],
        [spend, "marketing"],
      ])
        await owner.query(
          `insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs)
          values ($1,'metric','semantic',$2,'orders',array['orders'],jsonb_build_object('tags',$3::jsonb))`,
          [
            `metric:orders.${String(metric)}`,
            metric,
            JSON.stringify([`budget:${String(team)}`, "rollup:sum"]),
          ],
        );
    },
    async count() {
      const { rows } = await owner.query<{ count: string }>(
        "select count(*)::text from record where attach_metric=any($1::text[])",
        [[sales, spend]],
      );
      return Number(rows[0]?.count);
    },
    async audits(request: string) {
      return (
        await owner.query<{
          decision: string;
          resource_kind: string;
          status: string;
          after: unknown;
        }>(
          "select decision,resource_kind,status,after from audit_event where request_id=$1 order by id",
          [request],
        )
      ).rows;
    },
    async close() {
      await owner.query("delete from catalog_node where id=any($1::text[])", [
        [`metric:orders.${sales}`, `metric:orders.${spend}`],
      ]);
      await Promise.all([owner.end(), api.end(), auditPool.end()]);
    },
  };
}

export async function budgetRefusal(
  work: Promise<unknown>,
): Promise<ServiceError> {
  const error: unknown = await work.then(
    () => null,
    (error: unknown) => error,
  );
  if (!(error instanceof ServiceError))
    throw new Error("Expected ServiceError", { cause: error });
  return error;
}
