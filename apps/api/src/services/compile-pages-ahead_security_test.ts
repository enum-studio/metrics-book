import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createLogger } from "../log.js";
import {
  COMPILE_AHEAD_ACCOUNT,
  compileAheadPrincipal,
  createCompilePagesAhead,
  isCompileAheadPrincipal,
  NotThePlanner,
  plannedRequests,
  planningAudit,
  planningAuthorizer,
  type PlanningRead,
} from "./compile-pages-ahead.js";
import type { AheadReport } from "./compile-ahead.js";

// The pages' planner (compile-pages-ahead.ts): it plans every page as one
// reserved account with no roles, decides and audits for that account alone,
// compiles and never runs, and leaves one audit row a pass, which no usage
// count reads.

const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
afterAll(async () => {
  await pool.end();
  await auditPool.end();
});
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
        plan: { queries: [], refused: [], dated_sql: { kept: true } },
        requests: [REQUEST],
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

  it("is not the planner with any role, attribute, credential or export added", () => {
    const planner = compileAheadPrincipal();
    for (const changed of [
      { ...planner, roles: ["viewer"] },
      { ...planner, attributes: { region: ["eu"] } },
      { ...planner, kind: "person" as const },
      { ...planner, id: `${COMPILE_AHEAD_ACCOUNT}_x` },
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
});
