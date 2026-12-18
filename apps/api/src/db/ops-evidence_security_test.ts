import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { ROLES, type Role, roleUrl } from "../../test/database.js";

const pools = new Map(
  ROLES.map((role) => [role, new pg.Pool({ connectionString: roleUrl(role) })]),
);
afterAll(() => Promise.all([...pools.values()].map((pool) => pool.end())));

async function asRole(
  role: Role,
  work: (client: pg.PoolClient) => Promise<void>,
) {
  const pool = pools.get(role);
  if (pool === undefined) throw new Error(`No pool for ${role}`);
  const client = await pool.connect();
  try {
    await client.query("begin");
    await work(client);
  } finally {
    await client.query("rollback");
    client.release();
  }
}

async function refused(
  client: pg.PoolClient,
  statement: string,
  values: unknown[] = [],
) {
  await client.query("savepoint attempt");
  const error: unknown = await client.query(statement, values).then(
    () => null,
    (caught: unknown) => caught,
  );
  await client.query("rollback to savepoint attempt");
  return error;
}

const TRACE =
  "insert into query_execution (request_id, sql, git_sha) values ($1, $2, '0123456789abcdef0123456789abcdef01234567') returning request_id, sql, at >= now() and at <= clock_timestamp() as stamped";
const JOB =
  "insert into job_request (job, args, trigger, requested_by) values ($1, $2, $3, 'ops-test') returning job";
const RUN =
  "insert into run (job, trigger, scale, git_sha, status) values ($1, $2, $3, 'test-sha', 'running') returning id";
const USAGE =
  "insert into embedding_usage (provider, model, tokens, cost_micro_usd, purpose, tokens_estimated, duration_ms, run_id, request_id) values ('openai', 'test', 1, 2, $1, false, $2, $3, $4) returning duration_ms";
const QUERY = `query:${randomUUID()}`;
const MODEL = "model:model.project.orders";
const BACKUP = `20261028T120000Z-${randomUUID()}`;
const SIZES = ["1920x1080", "1280x800", "768x1024", "375x812"];

it("api_rw cannot forge query clocks or update compiled evidence", async () => {
  await asRole("api_rw", async (client) => {
    const requestId = randomUUID();
    const sql = "é".repeat(131072);
    expect((await client.query(TRACE, [requestId, sql])).rows).toEqual([
      { request_id: requestId, sql, stamped: true },
    ]);
    for (const statement of [
      "update query_execution set sql = 'select 2' where request_id = $1",
      "delete from query_execution where request_id = $1",
      "insert into query_execution (request_id, sql, git_sha, at) values ($1, 'select 1', 'test-sha', now())",
    ]) {
      expect(await refused(client, statement, [requestId])).toMatchObject({
        code: "42501",
      });
    }
    expect(
      await refused(client, TRACE, [randomUUID(), `${sql}a`]),
    ).toMatchObject({
      code: "23514",
      constraint: "query_execution_sql_bytes_check",
    });
  });
});

it("jobs_rw can retain query evidence but cannot plant or change it, and audit_writer cannot read it", async () => {
  await asRole("jobs_rw", async (client) => {
    expect(
      await refused(client, TRACE, [randomUUID(), "select 1"]),
    ).toMatchObject({ code: "42501" });
    expect(
      await refused(client, "update query_execution set sql = 'select 2'"),
    ).toMatchObject({ code: "42501" });
    expect(
      (await client.query("select count(*) from query_execution")).rows,
    ).toEqual([{ count: "0" }]);
    expect((await client.query("delete from query_execution")).rowCount).toBe(
      0,
    );
  });
  await asRole("audit_writer", async (client) => {
    expect(
      await refused(client, "select * from query_execution"),
    ).toMatchObject({ code: "42501" });
    expect(
      await refused(client, TRACE, [randomUUID(), "select 1"]),
    ).toMatchObject({ code: "42501" });
  });
});

// job_request_api_guard lets api_rw ask for these alone; jobs_rw asks for every job.
const API_JOBS = [
  "ops_explain",
  "ops_disk",
  "bench",
  "rollback",
  "restore_test",
];
const ASKERS = ["api_rw", "jobs_rw"] as const;

it.each(ASKERS)("database rejects mismatched args from %s", async (role) => {
  const asks = (job: string) => role === "jobs_rw" || API_JOBS.includes(job);
  await asRole(role, async (client) => {
    for (const [job, args, trigger] of [
      ["ops_explain", { target: QUERY, dataset: "sales" }, "manual"],
      ["ops_explain", { target: MODEL }, "manual"],
      ["ops_disk", {}, "manual"],
      ["rollback", {}, "manual"],
      ["bench", { scale: 0.1 }, "bench"],
      ["bench", { scale: 10 }, "bench"],
      ["restore_test", { backup_id: BACKUP }, "manual"],
      ["restore_test", { backup_id: "latest" }, "schedule"],
      ["restore_test", {}, "schedule"],
      ["backup", {}, "schedule"],
      ["backup", {}, "manual"],
      ["project_job", { custom: true }, "schedule"],
      ["kit_preview", { target: "management/overview" }, "manual"],
      [
        "kit_preview",
        { target: "orders/weekly.html", sizes: ["375x812", "1280x800"] },
        "manual",
      ],
      ["kit_preview", { target: "x".repeat(200), sizes: SIZES }, "manual"],
    ] as const) {
      if (!asks(job)) continue;
      // Each valid body stands alone; pending-job admission is tested separately.
      await client.query("savepoint valid_body");
      expect((await client.query(JOB, [job, args, trigger])).rows).toEqual([
        { job },
      ]);
      await client.query("rollback to savepoint valid_body");
    }
    for (const [job, args, trigger] of [
      ["ops_disk", { unknown: true }, "manual"],
      ["rollback", { unknown: 1 }, "manual"],
      [
        "ops_explain",
        { target: MODEL, sql: "select 1", dataset: "sales" },
        "manual",
      ],
      ["ops_explain", { target: QUERY }, "manual"],
      [
        "ops_explain",
        { target: "query:bad", sql: "select 1", dataset: "sales" },
        "manual",
      ],
      [
        "ops_explain",
        { target: QUERY, sql: "é".repeat(131073), dataset: "sales" },
        "manual",
      ],
      ["ops_explain", { target: QUERY, sql: null, dataset: "sales" }, "manual"],
      ["ops_explain", { target: MODEL, unknown: true }, "manual"],
      ["ops_explain", {}, "manual"],
      ["ops_disk", [], "manual"],
      ["bench", "scale", "bench"],
      ["restore_test", "backup_id", "schedule"],
      ["bench", { scale: true }, "bench"],
      ["bench", { scale: 0 }, "bench"],
      ["bench", { scale: 11 }, "bench"],
      ["bench", { scale: "1" }, "bench"],
      ["bench", { scale: null }, "bench"],
      ["bench", { scale: 1, unknown: true }, "bench"],
      ["bench", { scale: 1 }, "manual"],
      ["rollback", {}, "schedule"],
      ["ops_disk", {}, "deploy"],
      ["ops_explain", { target: MODEL }, "schedule"],
      ["restore_test", {}, "manual"],
      ["restore_test", { backup_id: "../dump" }, "manual"],
      ["restore_test", { backup_id: null }, "manual"],
      ["restore_test", { backup_id: BACKUP, path: "/tmp" }, "schedule"],
      ["restore_test", { backup_id: BACKUP }, "deploy"],
      ["backup", { path: "/tmp" }, "manual"],
      ["backup", {}, "bench"],
      ["kit_preview", {}, "manual"],
      ["kit_preview", [], "manual"],
      [
        "kit_preview",
        { target: "management/overview", path: "/tmp" },
        "manual",
      ],
      ["kit_preview", { target: "management/overview", script: "1" }, "manual"],
      ["kit_preview", { target: 7 }, "manual"],
      ["kit_preview", { target: "x".repeat(201) }, "manual"],
      ["kit_preview", { target: "../../etc/passwd" }, "manual"],
      ["kit_preview", { target: "management/../../secrets" }, "manual"],
      ["kit_preview", { target: "management/./overview" }, "manual"],
      ["kit_preview", { target: "management//overview" }, "manual"],
      ["kit_preview", { target: "management/" }, "manual"],
      ["kit_preview", { target: "management/.." }, "manual"],
      ["kit_preview", { target: "/etc/passwd" }, "manual"],
      ["kit_preview", { target: "a\\..\\b" }, "manual"],
      ["kit_preview", { target: "page%2F..%2F.." }, "manual"],
      ["kit_preview", { target: "overview", sizes: ["1280x801"] }, "manual"],
      ["kit_preview", { target: "overview", sizes: ["1280X800"] }, "manual"],
      ["kit_preview", { target: "overview", sizes: [1280] }, "manual"],
      ["kit_preview", { target: "overview", sizes: [["1280x800"]] }, "manual"],
      ["kit_preview", { target: "overview", sizes: [] }, "manual"],
      ["kit_preview", { target: "overview", sizes: "1280x800" }, "manual"],
      [
        "kit_preview",
        { target: "overview", sizes: [...SIZES, "1280x800"] },
        "manual",
      ],
      ["kit_preview", { target: "overview" }, "schedule"],
      ["kit_preview", { target: "overview" }, "deploy"],
      ["kit_preview", { target: "overview" }, "bench"],
    ] as const) {
      if (!asks(job)) continue;
      expect(
        await refused(client, JOB, [job, JSON.stringify(args), trigger]),
        `${job} ${JSON.stringify(args).slice(0, 120)}`,
      ).toMatchObject({
        code: "23514",
        constraint: "job_request_ops_args_check",
      });
    }
  });
  await asRole("jobs_rw", async (client) => {
    for (const [job, trigger, scale] of [
      ["bench", "bench", 0.1],
      ["chain", "manual", null],
    ] as const) {
      expect((await client.query(RUN, [job, trigger, scale])).rowCount).toBe(1);
    }
    for (const scale of [0, -1, 11, "NaN", "Infinity"]) {
      expect(
        await refused(client, RUN, ["bench", "bench", scale]),
      ).toMatchObject({ code: "23514", constraint: "run_scale_check" });
    }
    for (const values of [
      ["bench", "manual", 1],
      ["bench", "bench", null],
      ["chain", "bench", 1],
      ["chain", "manual", 1],
    ]) {
      expect(await refused(client, RUN, values)).toMatchObject({
        code: "23514",
        constraint: "run_bench_check",
      });
    }
  });
});

// Constraint coverage uses the owner so column privileges cannot mask a bad cause.
it("embedding measurements require duration and a cause matching their purpose", async () => {
  await asRole("migrator", async (client) => {
    const run = await client.query<{ id: string }>(RUN, [
      "catalog",
      "manual",
      null,
    ]);
    const runId = run.rows[0]?.id;
    if (runId === undefined) throw new Error("No run recorded");
    for (const values of [
      ["document", 0, runId, null],
      ["query", 1, null, randomUUID()],
    ]) {
      expect((await client.query(USAGE, values)).rowCount).toBe(1);
    }
    expect(
      await refused(client, USAGE, ["document", null, runId, null]),
    ).toMatchObject({ code: "23502", column: "duration_ms" });
    expect(
      await refused(client, USAGE, ["document", -1, runId, null]),
    ).toMatchObject({
      code: "23514",
      constraint: "embedding_usage_duration_ms_check",
    });
    for (const values of [
      ["document", 0, null, null],
      ["query", 0, null, null],
      ["document", 0, null, randomUUID()],
      ["query", 0, runId, null],
      ["document", 0, runId, randomUUID()],
    ]) {
      expect(await refused(client, USAGE, values)).toMatchObject({
        code: "23514",
        constraint: "embedding_usage_cause_check",
      });
    }
    expect(
      await refused(client, USAGE, ["document", 0, randomUUID(), null]),
    ).toMatchObject({
      code: "23503",
      constraint: "embedding_usage_run_id_run_id_fk",
    });
  });
});

it("jobs_rw records all ops step kinds without admitting an unknown kind", async () => {
  await asRole("jobs_rw", async (client) => {
    const run = await client.query<{ id: string }>(RUN, [
      "backup",
      "schedule",
      null,
    ]);
    for (const kind of ["ops", "prune", "backup", "restore"]) {
      expect(
        (
          await client.query(
            "insert into run_step (run_id, name, kind, started_at, wall_ms, status) values ($1, 'test', $2, now(), 0, 'passed') returning kind",
            [run.rows[0]?.id, kind],
          )
        ).rows,
      ).toEqual([{ kind }]);
    }
    expect(
      await refused(
        client,
        "insert into run_step (run_id, name, kind, started_at, wall_ms, status) values ($1, 'test', 'unknown', now(), 0, 'passed')",
        [run.rows[0]?.id],
      ),
    ).toMatchObject({ code: "23514", constraint: "run_step_kind_check" });
  });
});

it("query evidence requires a full lowercase Git SHA", async () => {
  await asRole("api_rw", async (client) => {
    const insert =
      "insert into query_execution (request_id, sql, git_sha) values ($1, 'select 1', $2)";
    for (const length of [40, 64])
      expect(
        (await client.query(insert, [randomUUID(), "a".repeat(length)]))
          .rowCount,
      ).toBe(1);
    for (const sha of ["a".repeat(65), "A".repeat(40), "bad"]) {
      expect(await refused(client, insert, [randomUUID(), sha])).toMatchObject({
        code: "23514",
        constraint: "query_execution_git_sha_check",
      });
    }
  });
});

it.each(["api_rw", "jobs_rw"] as const)(
  "%s can insert its embedding cause and cannot supply the other writer's cause",
  async (role) => {
    await asRole(role, async (client) => {
      const cause =
        role === "api_rw"
          ? randomUUID()
          : (
              await client.query<{ id: string }>(RUN, [
                "catalog",
                "manual",
                null,
              ])
            ).rows[0]?.id;
      if (cause === undefined) throw new Error("No embedding cause recorded");
      const insert =
        role === "api_rw"
          ? "insert into embedding_usage (provider, model, tokens, cost_micro_usd, purpose, tokens_estimated, duration_ms, request_id) values ('openai', 'test', 1, 2, 'query', false, 0, $1)"
          : "insert into embedding_usage (provider, model, tokens, cost_micro_usd, purpose, tokens_estimated, duration_ms, run_id) values ('openai', 'test', 1, 2, 'document', false, 0, $1)";
      expect((await client.query(insert, [cause])).rowCount).toBe(1);
      expect(
        await refused(client, USAGE, [
          role === "api_rw" ? "document" : "query",
          0,
          role === "api_rw" ? randomUUID() : null,
          role === "jobs_rw" ? randomUUID() : null,
        ]),
      ).toMatchObject({ code: "42501" });
    });
  },
);

it("query evidence has only its exact table grants, including warehouse exclusions", async () => {
  await asRole("migrator", async (client) => {
    const rights = await client.query(
      `select rolname as role, tables as table, privilege from pg_roles
       cross join unnest(array['query_execution']) tables
       cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) privilege
       where has_table_privilege(pg_roles.oid, tables, privilege) order by role, tables, privilege`,
    );
    // Owners and PostgreSQL's built-in data roles have intrinsic privileges.
    const allPrivileges =
      "DELETE INSERT MAINTAIN REFERENCES SELECT TRIGGER TRUNCATE UPDATE".split(
        " ",
      );
    const allowed = {
      api_rw: ["SELECT"],
      backup_reader: ["MAINTAIN"],
      jobs_rw: ["DELETE", "SELECT"],
      migrator: allPrivileges,
      pg_maintain: ["MAINTAIN"],
      pg_read_all_data: ["SELECT"],
      pg_write_all_data: ["DELETE", "INSERT", "UPDATE"],
      postgres: allPrivileges,
    };
    expect(rights.rows).toEqual(
      Object.entries(allowed).flatMap(([role, privileges]) =>
        privileges.map((privilege) => ({
          role,
          table: "query_execution",
          privilege,
        })),
      ),
    );
  });
});
