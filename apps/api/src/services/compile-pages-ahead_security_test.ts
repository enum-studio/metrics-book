import { clockDays } from "./clock-days.js";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { alertFixture, RULE } from "../../test/alerts-fixture.js";
import { roleUrl } from "../../test/database.js";
import { serveFlaggedRun } from "../../test/lineage-flags.js";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createLogger } from "../log.js";
import { createCatalogService } from "./catalog.js";
import { createRateLimiter } from "./rate-limit.js";
import {
  COMPILE_AHEAD_ACCOUNT,
  compileAheadPrincipal,
  createCompilePagesAhead,
  createPagePlanner,
  passTrigger,
  isCompileAheadPrincipal,
  NotThePlanner,
  plannedRequests,
  planningAudit,
  planningAuthorizer,
  recordRecheck,
  type PlanningRead,
} from "./compile-pages-ahead.js";
import type { AheadReport } from "./compile-ahead.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";

// The pages' planner (compile-pages-ahead.ts): it plans every page as one
// reserved account with no roles, decides and audits for that account alone,
// compiles and never runs, and leaves one audit row a pass, which no usage
// count reads.

const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
let fixture: Awaited<ReturnType<typeof alertFixture>>;
beforeAll(async () => {
  fixture = await alertFixture();
}, 180_000);
afterAll(async () => {
  await fixture.close();
  await pool.end();
  await auditPool.end();
  await migrator.end();
});
const auditRows = async () =>
  Number(
    (
      await migrator.query<{ count: string }>(
        "select count(*) from audit_event",
      )
    ).rows[0]?.count,
  );
const logger = createLogger("error");

const person: Principal = {
  kind: "person",
  id: "user_1",
  roles: ["admin"],
  attributes: {},
  via: "browser",
  client_id: null,
};
const REQUEST = {
  dataset: "ecommerce_sales",
  aql: "explore { measures { total_net_sales_excl_vat } }",
  input: undefined,
};

/** A page read whose plan is REQUEST and whose run must never start. */
function planningRead(seen: {
  principal?: Principal;
  raw?: unknown;
  options?: unknown;
  ran: number;
}): PlanningRead {
  return {
    start: (principal, _path, raw, _requestId, options) => {
      seen.principal = principal;
      seen.raw = raw;
      seen.options = options;
      return Promise.resolve({
        plan: {
          queries: [],
          refused: [],
          opens: [],
          dated_sql: { kept: true },
        },
        requests: [REQUEST],
        closedTrends: [],
        asks: [],
        alerts: [],
        run: () => {
          seen.ran += 1;
          throw new Error("ran");
        },
      });
    },
  };
}

describe("the pages' planner", () => {
  it("plans as the reserved account, with no roles, no attributes and so no row rule or mask set", async () => {
    const seen: {
      principal?: Principal;
      raw?: unknown;
      options?: unknown;
      ran: number;
    } = { ran: 0 };
    const requests = await plannedRequests({
      pageRead: planningRead(seen),
      pagePaths: () => ["management/profit"],
      logger,
    })();
    expect(requests).toEqual([REQUEST]);
    expect(seen.principal).toEqual(compileAheadPrincipal());
    expect(seen.principal?.roles).toEqual([]);
    expect(seen.principal?.attributes).toEqual({});
    expect(isCompileAheadPrincipal(compileAheadPrincipal())).toBe(true);
    // A plan only: the read is never run, so no query reaches anfra or the warehouse.
    expect(seen.raw).toMatchObject({ plan: true });
    expect(seen.ran).toBe(0);
  });

  it("is not the planner with any role, attribute, route, client, credential or export added", () => {
    const planner = compileAheadPrincipal();
    for (const changed of [
      { ...planner, roles: ["viewer"] },
      { ...planner, attributes: { region: ["eu"] } },
      { ...planner, kind: "person" as const },
      { ...planner, id: `${COMPILE_AHEAD_ACCOUNT}_x` },
      { ...planner, via: "mcp" as const },
      { ...planner, client_id: "c" },
      { ...planner, connection: { kind: "api_key" as const, id: "k" } },
      {
        ...planner,
        impersonation: {
          id: "i",
          actor_person_id: "p",
          actor_session_id: "s",
          expires_at: "2026-12-12T00:00:00Z",
        },
      },
    ])
      expect(isCompileAheadPrincipal(changed)).toBe(false);
  });

  it("decides and audits for the planner alone: any other principal throws", async () => {
    const authorizer = planningAuthorizer();
    const audit = planningAudit();
    const planner = compileAheadPrincipal();
    expect(
      await authorizer.authorize(planner, "read", [
        { kind: "page", id: "page:management/profit", attr: {} },
      ]),
    ).toEqual([true]);
    // Planning holds no admin permission.
    expect(await authorizer.hasAdminPermission(planner, ["read"])).toBe(false);
    await expect(
      authorizer.authorize(person, "read", [
        { kind: "page", id: "page:x", attr: {} },
      ]),
    ).rejects.toThrow(NotThePlanner);
    await expect(
      authorizer.hasAdminPermission(person, ["read"]),
    ).rejects.toThrow(NotThePlanner);
    await expect(
      audit.record({
        principal: person,
        requestId: "r",
        action: "query",
        resource: { kind: "dataset", id: "dataset:x" },
        decision: "allow",
      }),
    ).rejects.toThrow(NotThePlanner);
    // The planner's own reads keep no row.
    await audit.record({
      principal: planner,
      requestId: "r",
      action: "view",
      resource: { kind: "page", id: "page:x" },
      decision: "allow",
    });
  });

  it("does not swallow a decision asked about someone else while planning", async () => {
    await expect(
      plannedRequests({
        pageRead: {
          start: () => Promise.reject(new NotThePlanner()),
        },
        pagePaths: () => ["management/profit"],
        logger,
      })(),
    ).rejects.toThrow(NotThePlanner);
    // Wrapped as the page service wraps a failed decision (a 503 with
    // the refusal as its cause), it still stops the pass.
    await expect(
      plannedRequests({
        pageRead: {
          start: () =>
            Promise.reject(
              new Error("unavailable", { cause: new NotThePlanner() }),
            ),
        },
        pagePaths: () => ["management/profit"],
        logger,
      })(),
    ).rejects.toThrow("unavailable");
  });

  it("refuses the reserved name for a project's service account", () => {
    const schema = JSON.parse(
      readFileSync(
        new URL(
          "../access/schemas/service_accounts.schema.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { items: { properties: { name: { pattern: string } } } };
    const name = new RegExp(schema.items.properties.name.pattern, "u");
    expect(name.test(COMPILE_AHEAD_ACCOUNT)).toBe(false);
    expect(name.test("compile_ahead_reader")).toBe(true);
  });

  it("records one audit row a pass, which no usage count reads", async () => {
    const audit = createAuditLog(auditPool, pool);
    const before = await pool.query<{ count: string }>(
      "select count(*) from audit_event where principal_id = $1",
      [COMPILE_AHEAD_ACCOUNT],
    );
    const report: AheadReport = {
      asked: 13,
      present: 0,
      kept: 13,
      skipped: 0,
      moved: 0,
      stopped: false,
      ms: 5,
    };
    let compiled = 0;
    const pass = createCompilePagesAhead({
      planned: () => Promise.resolve([REQUEST]),
      compile: () => {
        compiled += 1;
        return Promise.resolve(report);
      },
      trigger: () => Promise.resolve({ runs: "r", catalog: "c" }),
      audit,
      logger,
    });
    await pass.pass("catalog");
    expect(compiled).toBe(1);
    const { rows } = await pool.query<{
      action: string;
      principal_kind: string;
      rows: number;
    }>(
      `select action, principal_kind, rows from audit_event
        where principal_id = $1 order by at desc limit 1`,
      [COMPILE_AHEAD_ACCOUNT],
    );
    const after = await pool.query<{ count: string }>(
      "select count(*) from audit_event where principal_id = $1",
      [COMPILE_AHEAD_ACCOUNT],
    );
    expect(Number(after.rows[0]?.count)).toBe(
      Number(before.rows[0]?.count) + 1,
    );
    expect(rows[0]).toEqual({
      action: "compile_ahead",
      principal_kind: "service_account",
      rows: 13,
    });
    // Usage counts describe, query and view rows (usage-report.ts, ops-usage.ts).
    expect(["describe", "query", "view"]).not.toContain(rows[0]?.action);
  });

  it("audits a batch of held SQL compiled again as one row of counts", async () => {
    await recordRecheck(createAuditLog(auditPool, pool), {
      checked: 3,
      changed: 1,
      ms: 12.6,
    });
    const { rows } = await pool.query<Record<string, unknown>>(
      `select action, resource_kind, resource_id, decision, status, rows, aql_hash, after
         from audit_event where principal_id = $1 order by at desc, id desc limit 1`,
      [COMPILE_AHEAD_ACCOUNT],
    );
    expect(rows[0]).toEqual({
      action: "compile_ahead",
      resource_kind: "compiled_sql",
      resource_id: "recheck",
      decision: "allow",
      status: "ok",
      rows: 3,
      aql_hash: null,
      after: null,
    });
  });

  it("plans a page through services of its own: decided for the planner alone, no audit row, no query", async () => {
    const pages: PageCatalog = {
      shell: {
        // Its badge is planned beside the pages, through the same services.
        groups: [
          {
            name: "Sales",
            pages: [{ page: "sales/overview", badge: RULE.metric }],
          },
        ],
        filters: [],
        exports: [],
        csv: false,
      },
      pages: [
        {
          path: "sales/overview",
          title: "Sales",
          subtitle: "",
          parent: null,
          subpages: [],
          tab: "Sales",
          kind: "dashboard",
          layout_definition: STANDARD_LAYOUT,
          audience: "everyone",
          parameter: null,
          dimension: null,
          filters: [],
          exports: [],
          csv: false,
          sections: [
            { blocks: [{ kpi_tiles: { metrics: [RULE.metric] } }] },
            // The same metric again, as the one its trend does not open on.
            {
              blocks: [
                {
                  trend: { metrics: [RULE.metric, RULE.metric], grain: "day" },
                },
              ],
            },
          ],
        },
      ],
      actions: [],
      record_types: [],
      connections: [],
      alert_rules: [],
    };
    const given: { authorizer?: unknown; audit?: unknown }[] = [];
    const warned: string[] = [];
    const before = await auditRows();
    const plan = createPagePlanner({
      pool,
      catalog: fixture.datasets,
      pages,
      catalogFor: (planning) => {
        given.push(planning);
        return createCatalogService({
          commit: "0000000000000000000000000000000000000000",
          pool,
          ...planning,
          catalog: fixture.datasets,
          reports: { visibleReportIds: () => Promise.resolve([]) },
        });
      },
      weekStarts: "monday",
      days: clockDays(),
      limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
      logger: createLogger("debug", (line) => warned.push(line)),
    });
    const requests = await plan();
    // As of another day, the page's periods end on that day: the next day's
    // reads are new queries, planned through the same services.
    const later = await plan(Date.parse("2031-03-05T00:00:30.000Z"));
    expect(JSON.stringify(requests)).not.toContain("2031-03");
    expect(JSON.stringify(later)).toContain("2031-03");
    // The badge first, over the default month to date.
    expect(requests[0]?.aql).toContain(
      `explore { measures { value: ${RULE.metric.metric} } filters { `,
    );
    expect(later[0]?.aql).toContain("@2031-03-01");
    // A trend's other metric, planned the same way: no audit row, no query.
    const closed = await plan(undefined, "closed_trends");
    expect(closed.length).toBeGreaterThan(0);
    expect(
      closed.every(
        ({ dataset, aql }) =>
          dataset === RULE.metric.dataset && aql.includes(RULE.metric.metric),
      ),
    ).toBe(true);
    expect(requests.length).toBeGreaterThan(1);
    // Every query of the page, planned: none was refused for want of a
    // grant, and none ran, since the planner's query service rejects each.
    expect(requests.length).toBeGreaterThan(0);
    expect(
      requests.every((request) => request.dataset === RULE.metric.dataset),
    ).toBe(true);
    expect(
      requests.some((request) => request.aql.includes(RULE.metric.metric)),
    ).toBe(true);
    expect(warned.join("\n")).not.toContain("not planned ahead");
    // Planning wrote no audit row, so no reader shows in usage.
    expect(await auditRows()).toBe(before);
    // The catalog it planned through decides and audits for the planner
    // alone: a person's question throws.
    expect(given).toHaveLength(1);
    const [planning] = given as {
      authorizer: ReturnType<typeof planningAuthorizer>;
      audit: ReturnType<typeof planningAudit>;
    }[];
    await expect(
      planning?.authorizer.hasAdminPermission(person, ["read"]),
    ).rejects.toThrow(NotThePlanner);
    await expect(
      planning?.audit.record({
        principal: person,
        requestId: "r",
        action: "view",
        resource: { kind: "page", id: "page:sales/overview" },
        decision: "allow",
      }),
    ).rejects.toThrow(NotThePlanner);
  });

  it("passes after each change of the runs in force or the newest passed catalog sync, and only then", async () => {
    const seen: string[] = [];
    let state = { runs: "a", catalog: "x" };
    const looked: (() => void)[] = [];
    const ahead = createCompilePagesAhead({
      planned: () => Promise.resolve([REQUEST]),
      compile: () =>
        Promise.resolve({
          asked: 1,
          present: 0,
          kept: 1,
          skipped: 0,
          moved: 0,
          stopped: false,
          ms: 1,
        }),
      trigger: () => {
        const at = state;
        for (const next of looked.splice(0)) next();
        return Promise.resolve(at);
      },
      audit: {
        record: (event) => {
          seen.push(event.resource.id);
          return Promise.resolve();
        },
      },
      logger,
      pollMs: 5,
    });
    const nextLook = () => new Promise<void>((resolve) => looked.push(resolve));
    ahead.start();
    await nextLook();
    await nextLook();
    state = { runs: "b", catalog: "x" };
    await nextLook();
    await nextLook();
    state = { runs: "b", catalog: "y" };
    await nextLook();
    await nextLook();
    await ahead.stop();
    // The first look only remembers what boot compiled under.
    expect(seen).toEqual(["pages:publish", "pages:catalog"]);
  });

  it("compiles the next day's reads once before 00:00 UTC, planned as of the next day, and again after a catalog change", async () => {
    const seen: string[] = [];
    const plannedAt: (number | undefined)[] = [];
    const tomorrow: number[] = [];
    let clock = Date.parse("2026-12-12T23:40:00.000Z");
    let state = { runs: "a", catalog: "x" };
    const looked: (() => void)[] = [];
    const report = {
      asked: 1,
      present: 0,
      kept: 1,
      skipped: 0,
      moved: 0,
      stopped: false,
      ms: 1,
    };
    const ahead = createCompilePagesAhead({
      planned: (at) => {
        plannedAt.push(at);
        return Promise.resolve([REQUEST]);
      },
      compile: () => Promise.resolve(report),
      compileTomorrow: (requests) => {
        tomorrow.push(requests.length);
        return Promise.resolve(report);
      },
      trigger: () => {
        const at = state;
        for (const next of looked.splice(0)) next();
        return Promise.resolve(at);
      },
      audit: {
        record: (event) => {
          seen.push(event.resource.id);
          return Promise.resolve();
        },
      },
      logger,
      pollMs: 5,
      now: () => clock,
    });
    const nextLook = () => new Promise<void>((resolve) => looked.push(resolve));
    ahead.start();
    // Before the window: nothing.
    await nextLook();
    await nextLook();
    // Inside it: one pass, however many looks.
    clock = Date.parse("2026-12-12T23:46:00.000Z");
    await nextLook();
    await nextLook();
    await nextLook();
    // A deploy inside the window compiles today's and the next day's again.
    state = { runs: "a", catalog: "y" };
    await nextLook();
    await nextLook();
    // At the day's turn the next day's SQL is the readers' to compile.
    clock = Date.parse("2026-12-12T23:59:45.000Z");
    state = { runs: "a", catalog: "z" };
    await nextLook();
    await nextLook();
    await ahead.stop();
    const nextDay = Date.parse("2026-12-13T00:00:30.000Z");
    expect(seen).toEqual([
      "pages:midnight",
      "pages:catalog",
      "pages:midnight",
      "pages:catalog",
    ]);
    expect(plannedAt).toEqual([nextDay, undefined, nextDay, undefined]);
    expect(tomorrow).toEqual([1, 1]);
  });

  it("reads a publish and a passed catalog sync as the api's own role", async () => {
    const first = await passTrigger(pool);
    const served = await serveFlaggedRun(migrator);
    const sync = await migrator.query<{ id: string }>(
      `insert into catalog_sync (id, git_sha, status, finished_at)
       values (gen_random_uuid(), 'compile-ahead-test', 'passed', clock_timestamp() + interval '1 minute')
       returning id`,
    );
    try {
      const second = await passTrigger(pool);
      expect(second.runs).not.toBe(first.runs);
      expect(second.catalog).not.toBe(first.catalog);
      expect(second.catalog).toContain("compile-ahead-test");
    } finally {
      await served.drop();
      await migrator.query("delete from catalog_sync where id = $1", [
        sync.rows[0]?.id,
      ]);
    }
  });

  it("records a pass that stops on an error as one error row", async () => {
    const rows: { status?: string; rows?: number; error?: string }[] = [];
    const ahead = createCompilePagesAhead({
      planned: () => Promise.reject(new Error("no catalog")),
      compile: () => Promise.reject(new Error("unreached")),
      trigger: () => Promise.resolve({ runs: "r", catalog: "c" }),
      audit: {
        record: (event) => {
          rows.push(event);
          return Promise.resolve();
        },
      },
      logger,
    });
    await expect(ahead.pass("publish")).rejects.toThrow("no catalog");
    expect(rows).toMatchObject([
      { status: "error", rows: 0, error: "pages_not_compiled_ahead" },
    ]);
  });
});
