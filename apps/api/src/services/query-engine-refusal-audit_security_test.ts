import { DEFAULT_UI } from "./ui.js";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  fixtureSemanticDigest,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";
import { alertFixture } from "../../test/alerts-fixture.js";
import { authorizer, migrator, pool } from "../../test/service-account.js";
import type { Principal } from "../access/principal.js";
import { answer } from "../admin/routes.js";
import type { AppEnv } from "../app.js";
import type { SemanticEngine } from "../semantic/engine.js";
import { createQueryService } from "./query.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createRateLimiter } from "./rate-limit.js";

// A refusal from anfra's engine is a decided, audited request: Cerbos decided
// it and it was written to audit_event before anfra ran anything (rule 5). A
// principal Cerbos refuses never reaches anfra and learns nothing of the
// definition. This proof stays beside the query service (rule 13).
let fixture: Awaited<ReturnType<typeof alertFixture>>;
beforeAll(async () => {
  fixture = await alertFixture();
}, 180_000);
afterAll(async () => fixture.close());

const dataset = "ecommerce_profit";
// Returns and order costs join to the orders model, not to each other.
const aql =
  "explore { dimensions { fct_orders_base__returns.return_reason, fct_orders_base__order_costs.order_cost_type } measures { total_gross_profit_excl_vat } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-08-01 } }";

const principal = (roles: string[]): Principal => ({
  kind: "person",
  id: `refusal-audit-${randomUUID()}`,
  client_id: null,
  via: "api",
  roles,
  attributes: {},
});

/** The service over the shared anfra, with every call to the engine counted. */
async function counted() {
  const { engine: shared } = await warmAnfraFixture();
  const calls: string[] = [];
  const engine: Record<string, unknown> = { ...shared };
  for (const [name, member] of Object.entries(shared)) {
    if (typeof member !== "function") continue;
    const original = member as (...given: unknown[]) => unknown;
    engine[name] = (...given: unknown[]) => {
      calls.push(name);
      return original.apply(shared, given);
    };
  }
  const queries = createQueryService({
    ui: DEFAULT_UI,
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
    engine: engine as unknown as SemanticEngine,
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL("https://metrics.example.com"),
  });
  return { queries, calls };
}

/** Status and body exactly as the api renders a refusal. */
async function wire(call: () => Promise<unknown>) {
  const app = new Hono<AppEnv>();
  app.get("/", (c) => answer(c, async () => c.json(await call())));
  const response = await app.request("/");
  return { status: response.status, body: await response.text() };
}

const audited = async (who: Principal) =>
  (
    await migrator.query<{ decision: string; status: string }>(
      "select decision, status from audit_event where principal_id = $1 order by id",
      [who.id],
    )
  ).rows;

it("audits anfra's refusal of fields that cannot be joined after Cerbos decided it", async () => {
  const admin = principal(["admin"]);
  const { queries, calls } = await counted();
  const refused = await wire(() =>
    queries.queryDataset(admin, { dataset, aql }),
  );
  expect(refused.status).toBe(400);
  expect(JSON.parse(refused.body)).toMatchObject({
    error: "unrelated_dimensions",
    field: "aql",
  });
  // anfra ran the query, and the decision was recorded before it did.
  expect(calls).toContain("queryRows");
  expect(await audited(admin)).toEqual([
    { decision: "allow", status: "decided" },
    { decision: "allow", status: "unrelated_dimensions" },
  ]);
});

it("refuses a principal Cerbos denies on the dataset (a 404) before anfra, with no definition detail", async () => {
  // The project declares finance restricted: a viewer does not read the dataset.
  const viewer = principal(["viewer"]);
  const { queries, calls } = await counted();
  const refused = await wire(() =>
    queries.queryDataset(viewer, { dataset, aql }),
  );
  // Cerbos's refusal answers as a missing dataset, so existence stays hidden.
  expect(refused.status).toBe(404);
  expect(JSON.parse(refused.body)).toMatchObject({
    error: "dataset_not_found",
  });
  expect(calls).toEqual([]);
  expect(refused.body).not.toContain("return_reason");
  expect(refused.body).not.toContain("order_cost_type");
  expect(refused.body).not.toContain("Relationship not found");
  expect(refused.body).not.toContain("unrelated_dimensions");
  expect(JSON.parse(refused.body)).not.toHaveProperty("detail");
  const rows = await audited(viewer);
  expect(rows.map(({ decision }) => decision)).toContain("deny");
  expect(rows.map(({ status }) => status)).not.toContain(
    "unrelated_dimensions",
  );
});
