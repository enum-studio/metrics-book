import { DEFAULT_UI } from "./ui.js";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  fixtureSemanticDigest,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";
import { alertFixture } from "../../test/alerts-fixture.js";
import { countingCerbos } from "../../test/cerbos-counting-proxy.js";
import { migrator, pool } from "../../test/service-account.js";
import {
  SHARED_MAX_AGE_MS,
  withDecisionScope,
} from "../access/decision-scope.js";
import type { Principal } from "../access/principal.js";
import { answer } from "../admin/routes.js";
import type { AppEnv } from "../app.js";
import { createQueryService } from "./query.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createRateLimiter } from "./rate-limit.js";

// A decision an earlier request kept is still decided before anfra runs and
// still written to audit_event (rule 5): the service layer writes the row
// from the answer it is given, wherever the answer came from. The proof asks
// the same read three ways, with Cerbos asked every time, asked for the first
// time and answered from the store, and requires the same answers on the wire
// and the same audit rows, in number and content, from each. It stays beside
// the query service (rule 13).
let fixture: Awaited<ReturnType<typeof alertFixture>>;
beforeAll(async () => {
  fixture = await alertFixture();
}, 180_000);
afterAll(async () => fixture.close());

const dataset = "ecommerce_profit";
const aql =
  "explore { dimensions { fct_orders_base__returns.return_reason, fct_orders_base__order_costs.order_cost_type } measures { total_gross_profit_excl_vat } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-08-01 } }";

const principal = (roles: string[]): Principal => ({
  kind: "person",
  id: `store-audit-${randomUUID()}`,
  client_id: null,
  via: "api",
  roles,
  attributes: {},
});

/** The query service over the shared anfra, with a Cerbos that counts its checks. */
async function service(shared: number) {
  const { engine } = await warmAnfraFixture();
  const cerbos = await countingCerbos(shared);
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
    authorizer: cerbos.authorizer,
    audit: fixture.audit,
    engine,
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL("https://metrics.example.com"),
  });
  return { queries, checks: cerbos.checks };
}

/** One request: its own decision scope, and status and body as the api renders it. */
async function read(
  queries: Awaited<ReturnType<typeof service>>["queries"],
  who: Principal,
) {
  const app = new Hono<AppEnv>();
  app.get("/", (c) =>
    answer(c, async () =>
      c.json(
        await withDecisionScope(() =>
          queries.queryDataset(who, { dataset, aql }),
        ),
      ),
    ),
  );
  const response = await app.request("/");
  return { status: response.status, body: await response.text() };
}

/** What a request wrote, without what differs between any two requests. */
async function written(who: Principal, skip = 0) {
  const { rows } = await migrator.query<{ row: Record<string, unknown> }>(
    `select to_jsonb(a) - '{id,at,principal_id,request_id,duration_ms,actor_person_id,actor_session_id}'::text[] as row
       from audit_event a where principal_id = $1 order by id offset $2`,
    [who.id, skip],
  );
  return rows.map(({ row }) => row);
}

for (const [roles, status] of [
  [["admin"], 400],
  [["viewer"], 404],
] as const)
  it(`writes the same audit rows for ${roles.join(",")} whether Cerbos answered or the store did`, async () => {
    // Cerbos asked every time: the reference.
    const asked = await service(0);
    const reference = principal([...roles]);
    const referenceAnswer = await read(asked.queries, reference);
    expect(referenceAnswer.status).toBe(status);
    const expected = await written(reference);
    expect(expected.length).toBeGreaterThanOrEqual(1);
    expect(expected.map((row) => row.decision)).toContain(
      status === 404 ? "deny" : "allow",
    );
    // The store on: the first read asks Cerbos, the second takes its answers.
    const kept = await service(SHARED_MAX_AGE_MS);
    const who = principal([...roles]);
    const first = await read(kept.queries, who);
    const asking = kept.checks.length;
    expect(asking).toBeGreaterThan(0);
    const second = await read(kept.queries, who);
    // The second request asked Cerbos nothing, and still wrote what the first did.
    expect(kept.checks).toHaveLength(asking);
    expect(first).toEqual(referenceAnswer);
    expect(second).toEqual(referenceAnswer);
    const firstRows = await written(who);
    expect(firstRows).toHaveLength(expected.length * 2);
    expect(firstRows.slice(0, expected.length)).toEqual(expected);
    expect(firstRows.slice(expected.length)).toEqual(expected);
  });
