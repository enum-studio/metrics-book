import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeEach, expect, it } from "vitest";
import { ROLES, type Role, roleUrl } from "../../test/database.js";

const pools = new Map(
  ROLES.map((role) => [role, new pg.Pool({ connectionString: roleUrl(role) })]),
);
const as = (role: Role) => {
  const pool = pools.get(role);
  if (pool === undefined) throw new Error(`no pool for ${role}`);
  return pool;
};
afterAll(() => Promise.all([...pools.values()].map((pool) => pool.end())));

const refusedBy = (constraint: string) => ({ code: "23514", constraint });
async function start(
  person = "ada",
  rollback: string | null = null,
  db: Pick<pg.Pool, "query"> = as("api_rw"),
) {
  const id = randomUUID();
  await db.query("select request_chain($1,$2,$3)", [id, person, rollback]);
  return id;
}
/** Ends the open chain request, as a run that finished would. */
async function finishChain() {
  const run = randomUUID();
  await as("jobs_rw").query(
    "insert into run(id,job,trigger,git_sha,status,finished_at) values($1,'chain','manual','test','passed',now())",
    [run],
  );
  await as("jobs_rw").query(
    "update job_request set run_id=$1,taken_at=now() where job='chain' and completed_at is null",
    [run],
  );
}
async function serve(kind: "publish" | "rollback", target: string) {
  const run = randomUUID();
  await as("jobs_rw").query(
    "insert into run(id,job,trigger,git_sha,status) values($1,$2,'manual','test','passed')",
    [run, kind === "publish" ? "chain" : "rollback"],
  );
  await as("jobs_rw").query(
    "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) values($1,$2,$2,clock_timestamp(),1,'passed',$3)",
    [run, kind, { run_id: target }],
  );
}
/** What `mbr run chain` leaves: a run, and no request. */
const hostChain = (status: string, startedAt: string, id = randomUUID()) =>
  as("jobs_rw").query(
    `insert into run(id,job,trigger,git_sha,status,started_at) values($1,'chain','manual','test',$2,${startedAt})`,
    [id, status],
  );
const limit = (runs: number) =>
  as("jobs_rw").query(
    "insert into chain_limit(manual_runs,setting) values($1,'manual_runs_per_day') on conflict(singleton) do update set manual_runs=excluded.manual_runs",
    [runs],
  );
beforeEach(async () => {
  await as("migrator").query("delete from job_request");
  await as("migrator").query("delete from run");
  await as("migrator").query("delete from chain_limit");
  await limit(10);
});

it.each(["chain", "load", "publish", "transform", "a_job_added_later"])(
  "refuses api_rw a direct insert of %s, with and without arguments",
  async (job) => {
    for (const args of [{}, { full_refresh: true }])
      await expect(
        as("api_rw").query(
          "insert into job_request(job,args,requested_by) values($1,$2,'ada')",
          [job, args],
        ),
      ).rejects.toMatchObject(refusedBy("job_request_api_enqueue_check"));
  },
);

it("keeps the API's own seven jobs and the runner's chain arguments", async () => {
  const uuid = randomUUID();
  for (const [job, args, trigger] of [
    ["ops_explain", { target: "model:model.shop.orders" }, "manual"],
    ["ops_disk", {}, "manual"],
    ["bench", { scale: 1 }, "bench"],
    ["rollback", { expected_run_id: uuid }, "manual"],
    ["restore_test", { backup_id: "latest" }, "manual"],
    [
      "model_profiles",
      { model_name: "orders", publication_run_id: uuid, sync_id: uuid },
      "manual",
    ],
    ["page_exports", {}, "manual"],
  ] as const) {
    const session = await as("api_rw").connect();
    try {
      await session.query("begin");
      await session.query(
        "insert into job_request(job,args,trigger,requested_by) values($1,$2,$3,'ada')",
        [job, args, trigger],
      );
    } finally {
      await session.query("rollback");
      session.release();
    }
  }
  await expect(
    as("jobs_rw").query(
      "insert into job_request(job,args,requested_by) values('chain','{\"full_refresh\":true}','operator')",
    ),
  ).resolves.toBeDefined();
});

it("sets the job, the arguments and the trigger itself, whatever else is open", async () => {
  const id = await start("ada");
  const { rows } = await as("api_rw").query(
    "select id,job,args,trigger,requested_by,requested_at<=clock_timestamp() as stamped from job_request",
  );
  expect(rows).toEqual([
    {
      id,
      job: "chain",
      args: {},
      trigger: "manual",
      requested_by: "ada",
      stamped: true,
    },
  ]);
});

it("is executable by api_rw alone, under an owner with only the rights it needs", async () => {
  const { rows } = await as("migrator").query(
    `select pg_get_userbyid(proowner) as owner, prosecdef, proconfig,
       array(select pg_get_userbyid(grantee)::text from aclexplode(proacl)
         where grantee<>proowner order by 1) as grantees
     from pg_proc where oid='public.request_chain(uuid,text,uuid)'::regprocedure`,
  );
  expect(rows).toEqual([
    {
      owner: "chain_owner",
      prosecdef: true,
      proconfig: ["search_path=pg_catalog, pg_temp"],
      grantees: ["api_rw"],
    },
  ]);
  for (const role of ["jobs_rw", "audit_writer"] as const)
    await expect(start("ada", null, as(role))).rejects.toMatchObject({
      code: "42501",
    });
  const rights = await as("migrator").query<{ right: string }>(
    `select relation.relname||' '||privilege as right
       from pg_class relation
       cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) privilege
      where relation.relnamespace='public'::regnamespace and relation.relkind in ('r','v','m','p','f')
        and has_table_privilege('chain_owner',relation.oid,privilege)
        and not (relation.relname like 'pg_stat_statements%')
     union all
     select relation.relname||'.'||attribute.attname||' '||privilege
       from pg_attribute attribute join pg_class relation on relation.oid=attribute.attrelid
       cross join unnest(array['SELECT','INSERT','UPDATE','REFERENCES']) privilege
      where relation.relnamespace='public'::regnamespace and relation.relkind in ('r','v','m','p','f')
        and attribute.attnum>0 and not attribute.attisdropped
        and not (relation.relname like 'pg_stat_statements%')
        and has_column_privilege('chain_owner',relation.oid,attribute.attnum,privilege)
     order by 1`,
  );
  expect(rights.rows.map(({ right }) => right).sort()).toEqual(
    [
      "chain_limit.manual_runs SELECT",
      ...["args", "id", "job", "requested_at", "requested_by", "trigger"].map(
        (column) => `job_request.${column} INSERT`,
      ),
      ...["completed_at", "job", "requested_at", "run_id", "trigger"].map(
        (column) => `job_request.${column} SELECT`,
      ),
      ...["requested_at", "requested_by", "run_id"].map(
        (column) => `publish_intent.${column} SELECT`,
      ),
      ...["id", "job", "started_at", "status", "trigger"].map(
        (column) => `run.${column} SELECT`,
      ),
      ...["detail", "id", "kind", "run_id", "started_at", "status"].map(
        (column) => `run_step.${column} SELECT`,
      ),
    ].sort(),
  );
  expect(
    (
      await as("migrator").query(
        "select has_schema_privilege('chain_owner','public','CREATE') as creates",
      )
    ).rows,
  ).toEqual([{ creates: false }]);
});

it("starts one of two at the same moment, and none while a chain is open", async () => {
  const settled = await Promise.allSettled([start("ada"), start("grace")]);
  expect(settled.map(({ status }) => status).sort()).toEqual([
    "fulfilled",
    "rejected",
  ]);
  await expect(start("ada")).rejects.toMatchObject({
    code: "23505",
    constraint: "job_request_pending_chain_uidx",
  });
});

it("refuses while a rollback is open, and a served rollback that was not confirmed by its run", async () => {
  await as("api_rw").query(
    "insert into job_request(job,args,requested_by) values('rollback',$1,'ada')",
    [{ expected_run_id: randomUUID() }],
  );
  await expect(start()).rejects.toMatchObject(
    refusedBy("request_chain_rollback_pending"),
  );
  await as("migrator").query("delete from job_request");
  const restored = randomUUID();
  await serve("rollback", restored);
  for (const confirmed of [null, randomUUID()])
    await expect(start("ada", confirmed)).rejects.toMatchObject(
      refusedBy("request_chain_rollback_unconfirmed"),
    );
  await start("ada", restored);
  await finishChain();
  // A newer publish is served: the old confirmation no longer matches.
  await serve("publish", randomUUID());
  await expect(start("ada", restored)).rejects.toMatchObject(
    refusedBy("request_chain_rollback_unconfirmed"),
  );
  await start();
});

it("asks for a rollback that died after its switch to be confirmed, until a later publish", async () => {
  await serve("publish", randomUUID());
  const restored = randomUUID();
  const died = randomUUID();
  await as("jobs_rw").query(
    "insert into run(id,job,trigger,git_sha,status) values($1,'chain','schedule','test','passed'),($2,'rollback','manual','test','failed')",
    [restored, died],
  );
  await as("migrator").query(
    "insert into publish_intent(run_id,requested_at,requested_by) values($1,clock_timestamp(),$2)",
    [restored, died],
  );
  // A chain that died before its own switch left a newer intent.
  const later = randomUUID();
  await hostChain("failed", "now()", later);
  await as("migrator").query(
    "insert into publish_intent(run_id,requested_at,requested_by) values($1,clock_timestamp(),$1)",
    [later],
  );
  await expect(start()).rejects.toMatchObject(
    refusedBy("request_chain_rollback_unconfirmed"),
  );
  await start("ada", restored);
  await finishChain();
  await serve("publish", randomUUID());
  await start();
});

it("refuses while a chain or a rollback the host started runs, which has no request", async () => {
  const rollback = randomUUID();
  await as("jobs_rw").query(
    "insert into run(id,job,trigger,git_sha,status) values($1,'rollback','manual','test','running')",
    [rollback],
  );
  await expect(start()).rejects.toMatchObject(
    refusedBy("request_chain_rollback_pending"),
  );
  await as("jobs_rw").query("update run set status='passed' where id=$1", [
    rollback,
  ]);
  const id = randomUUID();
  await hostChain("running", "now()", id);
  await expect(start()).rejects.toMatchObject(
    refusedBy("request_chain_running"),
  );
  await as("jobs_rw").query("update run set status='passed' where id=$1", [id]);
  await start();
});

it("holds the day's limit across people, the host's runs included, and refuses without one", async () => {
  await limit(2);
  await hostChain("passed", "now()");
  await hostChain("passed", "now()-interval '1 day'");
  // A scheduled chain and yesterday's manual one do not count.
  await as("jobs_rw").query(
    "insert into job_request(job,requested_by,trigger) values('chain','cron','schedule')",
  );
  await finishChain();
  await as("jobs_rw").query(
    "insert into job_request(job,requested_by,requested_at) values('chain','operator',now()-interval '1 day')",
  );
  await finishChain();
  await start("ada");
  await finishChain();
  await expect(start("grace")).rejects.toMatchObject(
    refusedBy("request_chain_limit_reached"),
  );
  await as("migrator").query("delete from chain_limit");
  await expect(start("grace")).rejects.toMatchObject(
    refusedBy("request_chain_limit_unset"),
  );
  for (const statement of [
    "insert into chain_limit(manual_runs,setting) values(100,'manual_runs_per_day')",
    "update chain_limit set manual_runs=100",
    "delete from chain_limit",
  ])
    await expect(as("api_rw").query(statement)).rejects.toMatchObject({
      code: "42501",
    });
  await expect(limit(101)).rejects.toMatchObject(
    refusedBy("chain_limit_manual_runs_check"),
  );
});

it("cannot be passed by a transaction opened before the starts it must count", async () => {
  await limit(1);
  const [stale, open] = await Promise.all([
    as("api_rw").connect(),
    as("api_rw").connect(),
  ]);
  try {
    await stale.query("begin isolation level repeatable read");
    await stale.query("select count(*) from job_request");
    await open.query("begin");
    await open.query("select count(*) from job_request");
    await start("ada");
    await finishChain();
    await expect(start("ada", null, stale)).rejects.toMatchObject({
      code: "25001",
    });
    await expect(start("ada", null, open)).rejects.toMatchObject(
      refusedBy("request_chain_limit_reached"),
    );
  } finally {
    for (const session of [stale, open]) {
      await session.query("rollback");
      session.release();
    }
  }
});
