import pg from "pg";
import { roleUrl } from "../../test/database.js";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { startCliStack } from "../../test/cli/cli-stack.js";
import { pool, migrator, authorizer } from "../../test/service-account.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createOpsAction } from "../services/ops-action.js";
import { createOpsQueries } from "../services/ops-queries.js";
import { createOpsBudgets } from "../services/ops-budgets.js";
import { createOpsHealth } from "../services/ops-health.js";
import { createOpsWork } from "../services/ops-work.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { createSemanticEngine } from "../semantic/engine.js";
import { createMonitoringClient } from "./monitoring-client.js";
await vi.hoisted(async () => {
  await (await import("../../test/database.js")).isolateDatabase("ops_work");
});
it("carries the real query window through mb ops queries --json", async () => {
  const id = randomUUID();
  const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
  const audit = createAuditLog(auditPool, pool);
  const act = createOpsAction({
    audit,
    authorizer,
    limiter: createRateLimiter(pool),
  });
  const gitSha = "a".repeat(40);
  const budgets = createOpsBudgets({
    pool,
    act,
    gitSha,
    budgets: { entries: [] },
  });
  const stack = await startCliStack({
    opsReads: (catalog) => ({
      work: createOpsWork({ pool, act, gitSha, authorizer, catalog }),
      queries: createOpsQueries({
        pool,
        act,
        audit,
        authorizer,
        gitSha,
        catalog,
      }),
      budgets,
      health: createOpsHealth({
        externalCheckUrl: null,
        pool,
        act,
        gitSha,
        budgets,
        projectRoot: ".",
        engine: createSemanticEngine({
          weekStarts: "monday",
          anfraUrl: new URL("http://127.0.0.1:1"),
          timeoutMs: 100,
        }),
        monitoring: createMonitoringClient(null),
      }),
    }),
  });
  try {
    await migrator.query(
      "insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,duration_ms) values('person','ops-cli','api',$1,'query','dataset','ops_cli','allow','ok',610)",
      [id],
    );
    const result = await stack.run(
      ["ops", "queries", "--since", "1h", "--json"],
      await stack.apiKey("admin"),
    );
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.document).toMatchObject({
      data: { window: { count: 1, p95_ms: 610 } },
    });
  } finally {
    await stack.close();
    await auditPool.end();
    await migrator.query("delete from audit_event where request_id=$1", [id]);
  }
}, 240000);
