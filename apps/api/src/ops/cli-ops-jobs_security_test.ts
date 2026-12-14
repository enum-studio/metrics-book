import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { z } from "zod";
import {
  approveLogin,
  opsTestQuery,
  opsWriteHeaders,
  opsWriteState,
  startCliStack,
  prepareOpsRunnerImage,
  withAuditBlocked,
} from "../../test/cli/cli-stack.js";
import { opsRequest, opsReport } from "./components.js";
import { opsRoleUrl } from "../../test/database.js";
import {
  accepted,
  enqueueAs,
  EXPECTED_RUN,
  holdFixedDatabases,
  locallyRefused,
  recoveryTests,
} from "../../test/cli/ops-jobs.js";

// The image builds while another file may still hold the databases.
beforeAll(async () => {
  await prepareOpsRunnerImage();
}, 600_000);

holdFixedDatabases();

type JobLeaves = Awaited<ReturnType<typeof openJobLeaves>>;

async function openJobLeaves(warehouse: "duckdb" | "postgres") {
  const stack = await startCliStack({ ops: true, opsWarehouse: warehouse });
  const source = new pg.Client({
    connectionString: opsRoleUrl("backup_reader"),
  });
  async function close() {
    try {
      await stack.close();
    } finally {
      await source.end();
    }
  }
  try {
    await source.connect();
    await stack.prepareOpsJobs();
    const person = await stack.opsIdentity(["admin"], "person");
    const stamp = await fetch(`${stack.baseUrl}/api/v1/ops/rollback/current`, {
      headers: await opsWriteHeaders(stack, person),
    });
    const expectedRun = z
      .object({ run_id: z.uuid() })
      .parse(await stamp.json()).run_id;
    const jobs = [
      ["explain", "model:model.runner_fixture.stg_orders"],
      ["disk"],
      ["bench", "--scale", "0.01"],
      ["rollback", "--expect", expectedRun],
      ["restore-test"],
    ];
    return { warehouse, stack, source, person, jobs, close };
  } catch (error) {
    await close();
    throw error;
  }
}

// Authorization finishes before warehouse work, so every denial runs on
// DuckDB only, on the same prepared stack as the leaves that pass.
async function deniedLeaves({ stack, jobs }: JobLeaves) {
  const reader = await stack.opsIdentity(["ops_reader"], "person");
  const account = await stack.opsIdentity(["admin"], "service_account");
  const readToken = await stack.deviceIdentity("admin");
  for (const args of jobs) {
    for (const identity of [
      account,
      readToken,
      ...(args[0] === "explain" || args[0] === "disk" ? [] : [reader]),
    ]) {
      const count = await stack.opsQueueCount();
      const auditCount = (await stack.auditRows()).length;
      const denied = await stack.run(
        ["ops", ...args, "--wait", "0", "--json"],
        identity,
      );
      expect(denied.exitCode).toBe(1);
      expect(denied.document).toMatchObject({
        ...(identity === account ? {} : { http_status: 403 }),
        refusals: [
          {
            code:
              identity === account
                ? "access.person_required"
                : "remote.forbidden",
          },
        ],
      });
      if (identity === account) {
        locallyRefused(denied);
        expect((await stack.auditRows()).length).toBe(auditCount);
        const name = z.string().parse(args[0]);
        const job =
          name === "explain" || name === "disk"
            ? `ops_${name}`
            : name.replace("-", "_");
        const server = await enqueueAs(stack, account, job);
        expect(server.status).toBe(403);
        expect(await server.json()).toMatchObject({ error: "forbidden" });
      }
      const refusals = z
        .array(z.object({ suggestion: z.string().min(1) }))
        .parse(denied.document?.refusals);
      expect(refusals).toHaveLength(1);
      if (identity === account)
        expect(JSON.stringify(denied.document)).toContain(
          "Unset service credentials",
        );
      if (identity === readToken) {
        expect(denied.document).toMatchObject({
          api_error: "ops_scope_required",
        });
        expect(refusals[0]?.suggestion).toContain("mb login");
      }
      expect(await stack.opsQueueCount()).toBe(count);
      if (identity === reader)
        expect((await opsWriteState(reader)) !== null).toBe(true);
      expect(await stack.opsSentinel()).toEqual(["2", "2"]);
    }
  }
}

async function passingLeaves({
  warehouse,
  stack,
  source,
  person,
  jobs,
}: JobLeaves) {
  const blocked = await withAuditBlocked(stack, () =>
    stack.run(
      ["ops", "rollback", "--expect", EXPECTED_RUN, "--wait", "0", "--json"],
      person,
    ),
  );
  expect(blocked.exitCode).toBe(1);
  expect(blocked.document).toMatchObject({
    refusals: [{ code: "ops.write_uncertain" }],
  });
  expect((await opsWriteState(person)) === null).toBe(true);
  expect(
    (
      await approveLogin(
        stack,
        "admin",
        ["login", "--scopes", "ops:write", "--json"],
        person,
      )
    ).exitCode,
  ).toBe(0);
  const before = await stack.opsSentinel();
  for (const args of jobs) {
    if (args[0] === "restore-test") {
      const grant = await approveLogin(
        stack,
        "admin",
        ["login", "--scopes", "ops:write", "--json"],
        person,
      );
      expect(grant.exitCode).toBe(0);
    }
    const headers = await opsWriteHeaders(stack, person);
    const expected =
      args[0] === "rollback"
        ? z.object({ run_id: z.uuid() }).parse(
            await (
              await fetch(`${stack.baseUrl}/api/v1/ops/rollback/current`, {
                headers,
              })
            ).json(),
          ).run_id
        : null;
    if (args[0] === "rollback" && warehouse === "duckdb") {
      if (expected === null)
        throw new Error("Rollback requires the current run ID.");
      const targets = await opsTestQuery(
        stack,
        "select id from run where job='transform' and status='passed' order by started_at,id limit 1",
      );
      const target = z.object({ id: z.uuid() }).parse(targets.rows[0]).id;
      await stack.setOpsMartMode(target, 0o664);
      const pending = await enqueueAs(stack, person, "rollback", expected);
      expect(pending.status).toBe(202);
      const request = opsRequest.parse(await pending.json());
      await expect(stack.runOpsWorkerOnce()).rejects.toThrow(
        "Worker outcome: RollbackError: export_unsealed_generation",
      );
      const refused = await stack.run(
        ["ops", "request", request.request_id, "--json"],
        person,
      );
      expect(refused.exitCode).toBe(1);
      const refusal = {
        code: "export_unsealed_generation",
        field: "source_run_id",
        value: target,
        rule: "Rollback requires supervisor-owned sealed folders and marts.",
        suggestion: "Build and publish a new run with the current runner.",
      };
      expect(refused.document?.data).toMatchObject({
        status: "failed",
        result: { checks: [{ ...refusal, passed: false }] },
      });
      expect(refused.document?.refusals).toEqual([refusal]);
      expect(await stack.opsSentinel()).toEqual(before);
      await stack.setOpsMartMode(target, 0o640);
      // A generation from before DuckLake: the agent gets the refusal and
      // its suggestion, never a generic failure or an uncertain switch.
      await stack.setOpsCatalogCopy(target, false);
      const beforeLake = await enqueueAs(stack, person, "rollback", expected);
      expect(beforeLake.status).toBe(202);
      const lakeRequest = opsRequest.parse(await beforeLake.json());
      await expect(stack.runOpsWorkerOnce()).rejects.toThrow(
        "Worker outcome: RollbackError: rollback_before_upgrade",
      );
      const lakeRefused = await stack.run(
        ["ops", "request", lakeRequest.request_id, "--json"],
        person,
      );
      expect(lakeRefused.exitCode).toBe(1);
      const lakeRefusal = {
        code: "rollback_before_upgrade",
        field: "source_run_id",
        value: target,
        rule: "A generation published before marts moved to DuckLake has no catalog copy, and no code serves its layout.",
        suggestion: "Build and publish a new run, then roll back to it.",
      };
      expect(lakeRefused.document?.data).toMatchObject({
        status: "failed",
        result: { checks: [{ ...lakeRefusal, passed: false }] },
      });
      expect(lakeRefused.document?.refusals).toEqual([lakeRefusal]);
      expect(await stack.opsSentinel()).toEqual(before);
      await stack.setOpsCatalogCopy(target, true);
      // A generation the policy tag lineage step never recorded, in a
      // project that declares a tag: the refusal, never a generic failure.
      // Deleting a lineage record cascades to its flags and columns, so all
      // three are kept and put back as they were.
      const lineageTables = [
        "policy_tag_lineage",
        "policy_tag_lineage_flag",
        "policy_tag_lineage_column",
      ];
      const lineageRows = async () => {
        const rows: Record<string, unknown[]> = {};
        for (const table of lineageTables)
          rows[table] = z
            .object({ rows: z.array(z.unknown()) })
            .parse(
              (
                await opsTestQuery(
                  stack,
                  `select coalesce(jsonb_agg(r order by r::text),'[]') as rows from ${table} r where run_id = any($1::uuid[])`,
                  [[target, expected]],
                )
              ).rows[0],
            ).rows;
        return rows;
      };
      const kept = await lineageRows();
      await opsTestQuery(
        stack,
        "delete from policy_tag_lineage where run_id=$1",
        [target],
      );
      await opsTestQuery(
        stack,
        `insert into policy_tag_lineage (run_id,declares_tags,flagged) values ($1,true,0)
          on conflict (run_id) do update set declares_tags=true`,
        [expected],
      );
      const unrecorded = await enqueueAs(stack, person, "rollback", expected);
      expect(unrecorded.status).toBe(202);
      const lineageRequest = opsRequest.parse(await unrecorded.json());
      await expect(stack.runOpsWorkerOnce()).rejects.toThrow(
        "Worker outcome: RollbackError: policy_tags.rollback_unrecorded",
      );
      const lineageRefused = await stack.run(
        ["ops", "request", lineageRequest.request_id, "--json"],
        person,
      );
      expect(lineageRefused.exitCode).toBe(1);
      const lineageRefusal = {
        code: "policy_tags.rollback_unrecorded",
        field: "target_run_id",
        value: target,
        rule: "A rollback serves only a run its policy_tag_lineage step recorded: every data exit refuses a served run with no record in a project that declares a policy tag.",
        suggestion:
          "Publish a new run with mb run chain instead; generations from before the lineage step, or missing from the run ledger, cannot be rolled back to.",
      };
      expect(lineageRefused.document?.data).toMatchObject({
        status: "failed",
        result: { checks: [{ ...lineageRefusal, passed: false }] },
      });
      expect(lineageRefused.document?.refusals).toEqual([lineageRefusal]);
      expect(await stack.opsSentinel()).toEqual(before);
      await opsTestQuery(
        stack,
        "delete from policy_tag_lineage where run_id = any($1::uuid[])",
        [[target, expected]],
      );
      for (const table of lineageTables)
        await opsTestQuery(
          stack,
          `insert into ${table} select * from jsonb_populate_recordset(null::${table},$1)`,
          [JSON.stringify(kept[table])],
        );
      expect(await lineageRows()).toEqual(kept);
    }
    const queued = accepted(
      await stack.run(["ops", ...args, "--wait", "0", "--json"], person),
    );
    expect(queued.status).toBe("queued");
    expect(
      accepted(
        await stack.run(
          ["ops", "request", queued.request_id, "--json"],
          person,
        ),
      ).status,
    ).toBe("queued");
    const watching = stack.run(
      [
        "ops",
        "request",
        queued.request_id,
        "--watch",
        "--wait",
        "60",
        "--json",
      ],
      person,
    );
    const counts = (
      await source.query<{ name: string; count: string }>(
        "select 'public.run' as name,count(*) from public.run union all select 'public.audit_event',count(*) from public.audit_event union all select 'public.catalog_node',count(*) from public.catalog_node",
      )
    ).rows;
    await stack.runOpsWorkerOnce(args[0] === "restore-test");
    // The first watch has a fixed 60 seconds, and a job on a busy host can still
    // be running then. The worker has finished now, so the deadline that counts
    // is the job's own end: a watch that answered pending on a request still
    // queued or running is asked again, as its refusal suggests.
    let watched = await watching;
    const pending = z
      .object({
        refusals: z.tuple([z.object({ code: z.literal("ops.pending") })]),
        data: z.object({ status: z.enum(["queued", "running"]) }),
      })
      .safeParse(watched.document);
    if (pending.success) {
      watched = await stack.run(
        [
          "ops",
          "request",
          queued.request_id,
          "--watch",
          "--wait",
          "60",
          "--json",
        ],
        person,
      );
    }
    const outcome = accepted(watched);
    expect(outcome.status).toBe("passed");
    const report = opsReport.parse(outcome.result);
    expect(report.git_sha).toMatch(/^[0-9a-f]{40}$/);
    if (args[0] === "explain") {
      expect(report.items[0]?.values.compiled_sql).toContain("select");
      expect(String(report.items[0]?.values.plan).length).toBeGreaterThan(40);
      const restricted = await stack.opsIdentity(
        ["ops_reader", "viewer"],
        "person",
      );
      const inspection = ["ops", "request", queued.request_id, "--json"];
      accepted(await stack.run(inspection, restricted));
      const pendingPlan = accepted(
        await stack.run(["ops", ...args, "--wait", "0", "--json"], restricted),
      );
      const polling = stack.run(
        ["ops", "request", pendingPlan.request_id, "--watch", "--json"],
        restricted,
      );
      await stack.waitForOpsRead(pendingPlan.request_id, restricted);
      await stack.restrictOpsIdentity(restricted);
      const revoked = await polling;
      const missing = await stack.run(
        ["ops", "request", "00000000-0000-4000-8000-000000000000", "--json"],
        restricted,
      );
      expect(revoked.exitCode).toBe(1);
      expect(revoked.document?.refusals).toEqual(missing.document?.refusals);
      expect(JSON.stringify(revoked.document)).not.toContain("compiled_sql");
      await stack.runOpsWorkerOnce();
    }
    if (args[0] === "bench") {
      // Worker evidence lives in the isolated CLI database, apart from backups.
      const loaded = await opsTestQuery(
        stack,
        "select status, rows > 0 as has_rows from run_step where run_id=$1 and name='sample_ecommerce.orders' and kind='dlt_resource'",
        [outcome.run_id],
      );
      expect(loaded.rows).toEqual([{ status: "passed", has_rows: true }]);
      expect(report.items[0]?.values).toMatchObject({
        scale: "0.01",
        seed: 42,
        document_embeddings_disabled: true,
      });
      expect(await stack.opsSentinel()).toEqual(before);
    }
    if (args[0] === "rollback") {
      expect((await opsWriteState(person)) === null).toBe(true);
      const count = await stack.opsQueueCount();
      const second = await stack.run(
        ["ops", "rollback", "--expect", EXPECTED_RUN, "--wait", "0", "--json"],
        person,
      );
      expect(second.exitCode).toBe(1);
      expect(second.document).toMatchObject({
        api_error: "ops_scope_required",
      });
      expect(await stack.opsQueueCount()).toBe(count);
      expect(await stack.opsSentinel()).toEqual(["1", "1"]);
      const replay = await fetch(`${stack.baseUrl}/api/v1/ops/jobs/rollback`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ expected_run_id: expected }),
      });
      expect(replay.status).toBe(202);
      const retried = opsRequest.parse(await replay.json());
      await expect(stack.runOpsWorkerOnce()).rejects.toThrow(
        "Worker outcome: RollbackError: rollback_run_changed",
      );
      const refused = await stack.run(
        ["ops", "request", retried.request_id, "--json"],
        person,
      );
      expect(refused.exitCode).toBe(1);
      const current = z.uuid().parse(report.items[0]?.values.run_id);
      expect(refused.document).toMatchObject({
        data: {
          status: "failed",
          result: {
            checks: [
              {
                code: "rollback_run_changed",
                field: "expected_run_id",
                value: current,
                passed: false,
                rule: `The current run must equal expected run ${String(expected)}.`,
                suggestion: `Decide again, then pass --expect ${current} to undo the served run.`,
              },
            ],
          },
        },
      });
      expect(await stack.opsSentinel()).toEqual(["1", "1"]);
    }
    if (args[0] === "restore-test") {
      expect(report.items[0]?.values).toMatchObject({
        ...Object.fromEntries(
          counts.map((row) => [row.name, Number(row.count)]),
        ),
      });
      expect(report.checks[0]).toMatchObject({
        code: "restore_verified",
        passed: true,
      });
    }
  }
  const disk = stack.run(["ops", "disk", "--json"], person);
  await stack.waitForOpsJob("ops_disk");
  await stack.runOpsWorkerOnce();
  const diskResult = await disk;
  expect(diskResult.exitCode, diskResult.stdout).toBe(1);
  expect(diskResult.document).toMatchObject({
    ok: false,
    http_status: 200,
  });
  const checks = z
    .array(
      z.object({
        field: z.string(),
        passed: z.boolean(),
        value: z.unknown(),
      }),
    )
    .parse(diskResult.document?.checks);
  expect(
    checks.some(
      (check) =>
        check.field === "monitoring.filesystem" &&
        !check.passed &&
        check.value === null,
    ),
  ).toBe(true);
  expect(
    checks.some((check) => check.field === "warehouse" && check.passed),
  ).toBe(true);
  expect(
    opsReport.parse(diskResult.document?.data).items.length,
  ).toBeGreaterThan(0);
  expect(
    (
      await approveLogin(
        stack,
        "admin",
        ["login", "--scopes", "ops:write", "--json"],
        person,
      )
    ).exitCode,
  ).toBe(0);
  const count = await stack.opsQueueCount();
  const concurrent = await Promise.all(
    Array.from({ length: 4 }, () =>
      stack.run(
        ["ops", "rollback", "--expect", EXPECTED_RUN, "--wait", "0", "--json"],
        person,
      ),
    ),
  );
  expect(concurrent.filter((reply) => reply.exitCode === 0)).toHaveLength(1);
  for (const denied of concurrent.filter((reply) => reply.exitCode !== 0))
    expect(denied.document).toMatchObject({
      http_status: 403,
      api_error: "ops_scope_required",
    });
  expect(await stack.opsQueueCount()).toBe(count + 1);
  expect((await opsWriteState(person)) === null).toBe(true);
}

// One stack per warehouse. The denials and the passing leaves each get the
// whole test timeout, so neither waits on the other's worker runs.
describe("ops job leaves on duckdb", () => {
  let opening: Promise<JobLeaves> | undefined;
  let leaves: JobLeaves | undefined;
  beforeAll(async () => {
    opening = openJobLeaves("duckdb");
    leaves = await opening;
  }, 240_000);
  // Close through the promise: a timed-out beforeAll leaves the start running,
  // and the stack it finishes must still close.
  afterAll(async () => {
    await opening?.then(
      (opened) => opened.close(),
      () => undefined,
    );
  });

  it("refuse a service account, a read token and an ops reader before any work", async () => {
    if (!leaves) throw new Error("The DuckDB jobs stack did not start");
    await deniedLeaves(leaves);
  }, 240_000);

  it("expose real worker outcomes with enforced permissions", async () => {
    if (!leaves) throw new Error("The DuckDB jobs stack did not start");
    await passingLeaves(leaves);
  }, 240_000);
});

describe("ops job leaves on postgres", () => {
  let opening: Promise<JobLeaves> | undefined;
  let leaves: JobLeaves | undefined;
  beforeAll(async () => {
    opening = openJobLeaves("postgres");
    leaves = await opening;
  }, 240_000);
  // Close through the promise: a timed-out beforeAll leaves the start running,
  // and the stack it finishes must still close.
  afterAll(async () => {
    await opening?.then(
      (opened) => opened.close(),
      () => undefined,
    );
  });

  it("expose real worker outcomes with enforced permissions", async () => {
    if (!leaves) throw new Error("The Postgres jobs stack did not start");
    await passingLeaves(leaves);
  }, 240_000);
});

// The postgres recovery cases write the same fixed databases. In a file of
// their own they started beside this one, which then held a worker while it
// waited on the lock; here the two run back to back. null_stamp and
// stamp_ahead differ from rollback and publish only in the run_step rows of
// the app database. On Postgres they reach only current_run, rollback_target
// and rollback, in states the publish case runs, because PostgresWarehouse
// reads no run_step. All four states run on DuckDB; restore them here if
// Postgres ever replays publication history.
describe("recovery on postgres", () => {
  recoveryTests("postgres", true, ["rollback", "publish"]);
});
