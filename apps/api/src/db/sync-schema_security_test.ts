import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { z } from "zod";
import pg from "pg";
import { migrateDatabase } from "./migrate.js";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  removeDatabase,
  roleUrl,
  startDatabase,
  superuserUrl,
  useOwnServer,
} from "../../test/database.js";

const admin = new pg.Client({ connectionString: superuserUrl() });
const api = new pg.Client({ connectionString: roleUrl("api_rw") });
const jobs = new pg.Client({ connectionString: roleUrl("jobs_rw") });
const auditor = new pg.Client({ connectionString: roleUrl("audit_writer") });
const consumer = new pg.Client({ connectionString: superuserUrl() });
const writer = new pg.Client({ connectionString: superuserUrl() });
const reader = new pg.Client({ connectionString: superuserUrl() });
const sha = "a".repeat(40);
const digest = "b".repeat(64);
let source: string;
let invocation: string;
let nextOrdinal = 0;
const runs: string[] = [];

beforeAll(async () => {
  await Promise.all(
    [admin, api, jobs, consumer, writer, reader, auditor].map((c) =>
      c.connect(),
    ),
  );
  await consumer.query("set role sync_grant_consumer");
  await writer.query("set role sync_result_writer");
  await reader.query("set role warehouse_export_reader");
});
afterAll(async () => {
  try {
    await admin.query(
      "truncate sync_verification, sync_authorization_request, sync_grant, sync_quota, sync_admission cascade",
    );
    await admin.query(
      "delete from sync_caller where job_request_id in (select id from job_request where run_id=any($1::uuid[]))",
      [runs],
    );
    await admin.query("delete from job_request where run_id=any($1::uuid[])", [
      runs,
    ]);
    await admin.query("delete from run where id=any($1::uuid[])", [runs]);
  } finally {
    await Promise.all(
      [admin, api, jobs, consumer, writer, reader, auditor].map((c) => c.end()),
    );
  }
});
beforeEach(async () => {
  await admin.query(
    "truncate sync_verification, sync_authorization_request, sync_grant, sync_quota, sync_admission cascade",
  );
  await admin.query("insert into sync_admission(id) values(true)");
  nextOrdinal = 0;
  source = randomUUID();
  invocation = randomUUID();
  runs.push(source, invocation);
  await jobs.query(
    "insert into run(id,job,trigger,git_sha,status) values($1,'chain','manual',$3,'passed'),($2,'sync','manual',$3,'running')",
    [source, invocation, sha],
  );
  await jobs.query(
    "insert into run_step(run_id,name,kind,started_at,wall_ms,status) values($1,'publish','publish',now(),1,'passed')",
    [source],
  );
});

async function verify(valid = true, seconds = 300) {
  return api.query(
    "select sync_verify($1,'example/repository','main',$2,$3,$3,$4) as id",
    [valid, sha, digest, seconds],
  );
}
async function admit(
  operation = "read",
  ordinal = nextOrdinal++,
  counts = operation === "send"
    ? { rows: 10, bytes: 1000, requests: 1, callback_requests: 1 }
    : { rows: 1000, bytes: 262144, requests: 12, callback_requests: 2 },
) {
  // Admission clocks are never caller supplied. Only this fixture advances old admission state.
  await admin.query(
    "update sync_admission set last_admitted_at=clock_timestamp()-interval '1 second'",
  );
  const result = await jobs.query<{ id: string }>(
    "select sync_admit($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) as id",
    [
      "customers",
      source,
      invocation,
      digest,
      ordinal,
      operation,
      counts.rows,
      counts.bytes,
      counts.requests,
      counts.callback_requests,
      randomUUID(),
    ],
  );
  const id = result.rows[0]?.id;
  if (!id) throw new Error("Admission returned no request");
  return id;
}
async function decide(request: string, allow = true, lease = 90, limits = {}) {
  const result = await api.query<{ id: string | null }>(
    "select sync_decide($1,$2,'example/repository','main',$3,$4,$4,'sync_customers',array['customer_id'],'https://recipient.example.com',$4,$5,$6) as id",
    [request, allow, sha, digest, lease, limits],
  );
  return result.rows[0]?.id;
}
async function consume(grant: string | null | undefined, client = consumer) {
  return client.query("select sync_consume($1)", [grant]);
}
async function readGrant(limits = {}) {
  await verify();
  const grant = await decide(await admit(), true, 90, limits);
  await consume(grant);
  await consumer.query("select sync_release_read($1)", [grant]);
  return grant;
}
async function sendGrant(ordinal = 1, bytes = 1000, limits = {}) {
  return decide(
    await admit("send", ordinal, {
      rows: 10,
      bytes,
      requests: 1,
      callback_requests: 1,
    }),
    true,
    90,
    limits,
  );
}

it("requires exact current verification before issuing or consuming any operation", async () => {
  const request = await admit();
  await expect(decide(request)).rejects.toMatchObject({ code: "P0002" });
  await expect(verify(true, 301)).rejects.toMatchObject({ code: "23514" });
  await verify();
  for (const operation of ["read", "preview", "send"]) {
    if (operation !== "read")
      await admin.query(
        "update sync_authorization_request set completed_at=clock_timestamp() where completed_at is null",
      );
    const id = operation === "read" ? request : await admit(operation);
    await expect(
      api.query(
        "select sync_decide($1,true,'wrong/repository','main',$2,$3,$3,'sync_customers',array['customer_id'],'https://recipient.example.com',$3,90,'{}')",
        [id, sha, digest],
      ),
    ).rejects.toMatchObject({ code: "P0002" });
  }
});

it("has one slot, no backlog, a 250 ms spacing and a two-second absolute deadline", async () => {
  await verify();
  const id = await admit();
  const params = [
    "customers",
    source,
    invocation,
    digest,
    1,
    "read",
    1,
    1,
    1,
    1,
    randomUUID(),
  ];
  await expect(
    jobs.query("select sync_admit($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)", params),
  ).rejects.toMatchObject({ code: "55P03" });
  await decide(id, false);
  await admin.query(
    "update sync_admission set last_admitted_at=clock_timestamp()+interval '1 second'",
  );
  await expect(
    jobs.query("select sync_admit($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)", params),
  ).rejects.toMatchObject({ code: "55P03" });
  const late = await admit();
  await admin.query(
    "update sync_authorization_request set admitted_at=statement_timestamp()-interval '3 seconds',deadline=statement_timestamp()-interval '1 second' where id=$1",
    [late],
  );
  await expect(decide(late)).rejects.toMatchObject({ code: "P0002" });
  const next = await admit();
  expect(next).not.toBe(late);
  expect(
    (
      await admin.query(
        "select extract(epoch from deadline-admitted_at)::int as seconds from sync_authorization_request where id=$1",
        [next],
      )
    ).rows,
  ).toEqual([{ seconds: 2 }]);
});

it("admits bounded metadata only and refuses unknown operations, negative counts and row payloads", async () => {
  for (const [operation, rows, bytes, requests, callback] of [
    ["unknown", 1, 1, 1, 1],
    ["read", -1, 1, 1, 1],
    ["read", 2001, 1, 1, 1],
    ["read", 1, 524289, 1, 1],
    ["read", 1, 1, 33, 1],
    ["read", 1, 1, 1, 33],
    ["send", 101, 1, 1, 1],
    ["send", 1, 32769, 1, 1],
    ["send", 1, 1, 2, 1],
  ]) {
    await expect(
      jobs.query(
        "select sync_admit('customers',$1,$2,$3,0,$4,$5,$6,$7,$8,$9)",
        [
          source,
          invocation,
          digest,
          operation,
          rows,
          bytes,
          requests,
          callback,
          randomUUID(),
        ],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  }
  await expect(
    jobs.query("select sync_admit($1,$2,$3,$4,0,'read',1,1,1,1,$5)", [
      "x".repeat(16385),
      source,
      invocation,
      digest,
      randomUUID(),
    ]),
  ).rejects.toMatchObject({ code: "23514" });
  for (const client of [jobs, consumer])
    await expect(
      client.query(
        `insert into sync_authorization_request(id,sync_name,source_run_id,invocation_run_id,definition_digest,ordinal,operation,rows,bytes,requests,callback_requests,admitted_at,deadline)
       values($1,'customers',$2,$3,$4,0,'read',1,1,1,1,statement_timestamp(),statement_timestamp()+interval '2 seconds')`,
        [randomUUID(), source, invocation, digest],
      ),
    ).rejects.toMatchObject({ code: "42501" });
});

it("fails closed without the admission singleton and rolls the request back", async () => {
  await admin.query("set role migrator");
  try {
    await admin.query("delete from sync_admission");
  } finally {
    await admin.query("reset role");
  }
  await expect(admit()).rejects.toMatchObject({ code: "P0002" });
  expect(
    (
      await admin.query(
        "select count(*)::int as n from sync_authorization_request",
      )
    ).rows,
  ).toEqual([{ n: 0 }]);
});

it("treats arbitrary app NOTIFY as a hint and fails closed on an app-held lock", async () => {
  await auditor.query("select pg_notify('sync_authorization',$1)", [
    randomUUID(),
  ]);
  await auditor.query("begin");
  try {
    await auditor.query(
      "select pg_advisory_xact_lock(hashtextextended('metrics_book.sync',0))",
    );
    await expect(admit()).rejects.toMatchObject({ code: "55P03" });
    await expect(verify()).rejects.toMatchObject({ code: "55P03" });
  } finally {
    await auditor.query("rollback");
  }
  expect(
    (
      await admin.query(
        "select count(*)::int as n from sync_authorization_request",
      )
    ).rows,
  ).toEqual([{ n: 0 }]);
  expect(
    (await admin.query("select count(*)::int as n from sync_grant")).rows,
  ).toEqual([{ n: 0 }]);
});

it("commits verification and decision audits with their records and rolls both back on failure", async () => {
  await api.query("begin");
  await verify();
  await api.query("rollback");
  expect(
    (await admin.query("select count(*)::int as n from sync_verification"))
      .rows,
  ).toEqual([{ n: 0 }]);
  await verify();
  const id = await admit();
  await expect(decide(id, true, 151)).rejects.toMatchObject({ code: "23514" });
  expect(
    (
      await admin.query(
        "select count(*)::int as n from audit_event where request_id=$1",
        [id],
      )
    ).rows,
  ).toEqual([{ n: 0 }]);
  await api.query("begin");
  await decide(id);
  await api.query("rollback");
  expect(
    (
      await admin.query(
        "select count(*)::int as n from sync_grant where request_id=$1",
        [id],
      )
    ).rows,
  ).toEqual([{ n: 0 }]);
  await decide(id, false);
  expect(
    (
      await admin.query(
        "select decision,action from audit_event where request_id=$1",
        [id],
      )
    ).rows,
  ).toEqual([{ decision: "deny", action: "sync_decision" }]);
  expect(
    (
      await admin.query(
        "select count(*)::int as n from sync_grant where request_id=$1",
        [id],
      )
    ).rows,
  ).toEqual([{ n: 0 }]);
});

it("invalidates outstanding grants on failed refresh and never revives them after success", async () => {
  await verify();
  const grant = await decide(await admit());
  await verify(false);
  await expect(consume(grant)).rejects.toMatchObject({ code: "P0002" });
  await verify();
  await expect(consume(grant)).rejects.toMatchObject({ code: "P0002" });
  const fresh = await decide(await admit());
  await admin.query(
    "update sync_verification set verified_at=statement_timestamp()-interval '301 seconds',expires_at=statement_timestamp()-interval '1 second' where is_current",
  );
  await expect(consume(fresh)).rejects.toMatchObject({ code: "P0002" });
});

it("uses the database clock for leases, single use, send expiry and preflight handoff", async () => {
  const read = await readGrant();
  expect(
    (
      await admin.query(
        "select extract(epoch from expires_at-issued_at)::int as seconds from sync_grant where id=$1",
        [read],
      )
    ).rows,
  ).toEqual([{ seconds: 90 }]);
  await expect(consume(read)).rejects.toMatchObject({ code: "P0002" });
  const send = await sendGrant();
  expect(
    (
      await admin.query(
        "select extract(epoch from expires_at-issued_at)::int as seconds from sync_grant where id=$1",
        [send],
      )
    ).rows,
  ).toEqual([{ seconds: 10 }]);
  await admin.query(
    "update sync_grant set issued_at=clock_timestamp()-interval '11 seconds',expires_at=clock_timestamp()-interval '1 second' where id=$1",
    [send],
  );
  await expect(consume(send)).rejects.toMatchObject({ code: "P0002" });
  const short = await decide(await admit("preview"), true, 1);
  await consume(short);
  await admin.query("select pg_sleep(1.01)");
  await expect(
    consumer.query("select sync_release_read($1)", [short]),
  ).rejects.toMatchObject({ code: "P0002" });
});

it("reserves an entire callback replay and a quarter of both request ceilings", async () => {
  await verify();
  for (const [ceiling, fresh, callback] of [
    [16, 13, 1],
    [16, 9, 8],
    [32, 25, 1],
    [32, 17, 16],
  ] as const) {
    const id = await admit("read", nextOrdinal++, {
      rows: 1,
      bytes: 1,
      requests: fresh,
      callback_requests: callback,
    });
    const grant = await decide(id, true, 90, { max_requests: ceiling });
    await expect(consume(grant)).rejects.toMatchObject({ code: "23514" });
    expect(
      (
        await admin.query("select consumed_at from sync_grant where id=$1", [
          grant,
        ])
      ).rows,
    ).toEqual([{ consumed_at: null }]);
  }
  for (const [ceiling, fresh, callback] of [
    [16, 8, 8],
    [32, 16, 16],
  ] as const) {
    const id = await admit("read", nextOrdinal++, {
      rows: 1,
      bytes: 1,
      requests: fresh,
      callback_requests: callback,
    });
    const grant = await decide(id, true, 90, { max_requests: ceiling });
    await consume(grant);
    await jobs.query("update run set status='passed' where id=$1", [
      invocation,
    ]);
    invocation = randomUUID();
    runs.push(invocation);
    await jobs.query(
      "insert into run(id,job,trigger,git_sha,status) values($1,'sync','manual',$2,'running')",
      [invocation, sha],
    );
    await admin.query(
      "update sync_quota set started_at=statement_timestamp()-interval '2 hours',deadline=statement_timestamp()-interval '115 minutes'",
    );
  }
});

it("charges every replay before sending and leaves reservations unchanged on rollback", async () => {
  await readGrant();
  const send = await sendGrant();
  await consumer.query("begin");
  await consume(send);
  await consumer.query("rollback");
  expect(
    (
      await admin.query(
        "select attempted_requests,attempted_bytes from sync_quota where invocation_run_id=$1",
        [invocation],
      )
    ).rows,
  ).toEqual([{ attempted_requests: 0, attempted_bytes: 0 }]);
  await consume(send);
  await expect(consume(send)).rejects.toMatchObject({ code: "P0002" });
  const replay = await sendGrant(2);
  await consume(replay);
  expect(
    (
      await admin.query(
        "select attempted_requests,attempted_bytes from sync_quota where invocation_run_id=$1",
        [invocation],
      )
    ).rows,
  ).toEqual([{ attempted_requests: 2, attempted_bytes: 2000 }]);
  await expect(
    admit("send", 2, {
      rows: 10,
      bytes: 1000,
      requests: 1,
      callback_requests: 1,
    }),
  ).rejects.toMatchObject({ code: "23505" });
});

it("serializes concurrent consumption so exactly one caller can spend a grant", async () => {
  await readGrant();
  const grant = await sendGrant();
  const second = new pg.Client({ connectionString: superuserUrl() });
  await second.connect();
  try {
    await second.query("set role sync_grant_consumer");
    const results = await Promise.allSettled([
      consume(grant),
      consume(grant, second),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failed = results.find((r) => r.status === "rejected");
    const reason: unknown = failed?.reason;
    const error = z.object({ code: z.string() }).parse(reason);
    expect(["P0002", "55P03"]).toContain(error.code);
    expect(
      (
        await admin.query(
          "select attempted_requests from sync_quota where invocation_run_id=$1",
          [invocation],
        )
      ).rows,
    ).toEqual([{ attempted_requests: 1 }]);
  } finally {
    await second.end();
  }
});

it("binds insert-only results to consumed grants without accepting a spoofed principal or counts", async () => {
  await readGrant();
  const grant = await sendGrant();
  await expect(
    writer.query("select sync_result($1,'ok',10,1000,1)", [grant]),
  ).rejects.toMatchObject({ code: "P0002" });
  await consume(grant);
  await expect(
    writer.query("select sync_result($1,'ok',11,1000,1)", [grant]),
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    writer.query("select sync_result($1,'remote body',10,1000,1)", [grant]),
  ).rejects.toMatchObject({ code: "23514" });
  await writer.query("select sync_result($1,'ok',10,1000,1)", [grant]);
  const rows = await api.query(
    "select principal_id,request_id,sync_grant_id,rows,bytes,status from audit_event where sync_grant_id=$1",
    [grant],
  );
  const request = (
    await admin.query<{ request_id: string }>(
      "select request_id from sync_grant where id=$1",
      [grant],
    )
  ).rows[0]?.request_id;
  expect(rows.rows).toEqual([
    {
      principal_id: "sync_customers",
      request_id: request,
      sync_grant_id: grant,
      rows: 10,
      bytes: "1000",
      status: "ok",
    },
  ]);
  await expect(
    writer.query("select sync_result($1,'ok',10,1000,1)", [grant]),
  ).rejects.toMatchObject({ code: "23505" });
});

it("denies evidence, grants, decisions, audit reads and history mutation to worker identities", async () => {
  for (const client of [jobs, consumer, writer, reader, auditor]) {
    for (const sql of [
      "select sync_verify(true,'example/repository','main',repeat('a',40),repeat('b',64),repeat('b',64),300)",
      "select sync_decide(gen_random_uuid(),false,'example/repository','main',repeat('a',40),repeat('b',64),repeat('b',64),'sync_customers',array['id'],'https://recipient.example.com',repeat('b',64),90,'{}')",
      "insert into sync_verification default values",
      "insert into sync_grant default values",
      "update sync_grant set consumed_at=null",
      "delete from sync_grant",
      "insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision) values('service_account','forged','api',gen_random_uuid(),'sync_decision','sync','customers','allow')",
      "update audit_event set decision='allow'",
      "delete from audit_event",
    ])
      await expect(client.query(sql), sql).rejects.toMatchObject({
        code: "42501",
      });
  }
  for (const client of [consumer, writer, reader])
    await expect(
      client.query("select * from audit_event"),
    ).rejects.toMatchObject({ code: "42501" });
  for (const client of [jobs, writer, reader, api])
    await expect(
      client.query("select sync_consume(gen_random_uuid())"),
    ).rejects.toMatchObject({ code: "42501" });
  for (const client of [jobs, consumer, reader, api])
    await expect(
      client.query("select sync_result(gen_random_uuid(),'ok',0,0,0)"),
    ).rejects.toMatchObject({ code: "42501" });
});

it("enforces interval, rolling attempts, bytes and deployment concurrency across new invocations", async () => {
  await readGrant({ max_attempts_24h: 1, max_bytes_24h: 262144 });
  const previous = invocation;
  invocation = randomUUID();
  runs.push(invocation);
  await jobs.query(
    "insert into run(id,job,trigger,git_sha,status) values($1,'sync','manual',$2,'running')",
    [invocation, sha],
  );
  const grant = await decide(await admit(), true, 90, {
    max_attempts_24h: 1,
    max_bytes_24h: 262144,
  });
  await expect(consume(grant)).rejects.toMatchObject({ code: "55P03" });
  await jobs.query("update run set status='passed' where id=$1", [previous]);
  await expect(consume(grant)).rejects.toMatchObject({ code: "23514" });
  await admin.query(
    "update sync_quota set started_at=statement_timestamp()-interval '2 hours',deadline=statement_timestamp()-interval '115 minutes'",
  );
  await expect(consume(grant)).rejects.toMatchObject({ code: "23514" });
  await admin.query(
    "update sync_quota set started_at=statement_timestamp()-interval '25 hours',deadline=statement_timestamp()-interval '25 hours'+interval '5 minutes'",
  );
  await consume(grant);
  await consumer.query("select sync_release_read($1)", [grant]);
  await admin.query(
    "update sync_quota set attempted_requests=16 where invocation_run_id=$1",
    [invocation],
  );
  const send = await sendGrant(1, 1000, {
    max_attempts_24h: 1,
    max_bytes_24h: 262144,
  });
  await expect(consume(send)).rejects.toMatchObject({ code: "23514" });
});

it("does not reserve delivery quota for preview and releases a live lease once", async () => {
  await verify();
  const grant = await decide(await admit("preview"));
  await consume(grant);
  expect(
    (await admin.query("select count(*)::int as n from sync_quota")).rows,
  ).toEqual([{ n: 0 }]);
  await consumer.query("select sync_release_read($1)", [grant]);
  await expect(
    consumer.query("select sync_release_read($1)", [grant]),
  ).rejects.toMatchObject({ code: "P0002" });
});

it("constrains automatic dispatch uniqueness and accepts the sync run-step kinds", async () => {
  const args = {
    sync_name: "customers",
    definition_digest: digest,
    source_run_id: source,
  };
  await jobs.query(
    "insert into job_request(job,args,trigger,requested_by) values('sync',$1,'schedule','dispatcher')",
    [args],
  );
  await expect(
    jobs.query(
      "insert into job_request(job,args,trigger,requested_by) values('sync',$1,'schedule','dispatcher')",
      [args],
    ),
  ).rejects.toMatchObject({ code: "23505" });
  await expect(
    jobs.query(
      "insert into job_request(job,args,requested_by) values('sync',$1,'caller')",
      [{ ...args, payload: [{ id: 1 }] }],
    ),
  ).rejects.toMatchObject({ code: "23514" });
  for (const kind of ["sync_extract", "sync_send"])
    await jobs.query(
      "insert into run_step(run_id,name,kind,started_at,wall_ms,status) values($1,'customers',$2,now(),1,'passed')",
      [invocation, kind],
    );
});

it("refuses direct API sync inserts while the definer binds every manual caller", async () => {
  for (const [mode, dry_run] of [
    ["run", false],
    ["preview", false],
    ["resume", false],
    ["discard", false],
    ["discard", true],
  ] as const) {
    const args = {
      sync_name: "customers",
      definition_digest: digest,
      source_run_id: source,
      mode,
      ...(mode === "resume" || mode === "discard"
        ? { failed_run_id: invocation }
        : {}),
      ...(dry_run ? { dry_run: true } : {}),
    };
    await expect(
      api.query(
        "insert into job_request(job,args,trigger,requested_by) values('sync',$1,'manual','forged')",
        [args],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "job_request_sync_enqueue_check",
    });
    const queued = await api.query<{ id: string }>(
      "select sync_enqueue_manual('customers',$1,$2,$3,$4,'person','caller','browser',$5,null,'named',$6) as id",
      [
        digest,
        source,
        mode,
        args.failed_run_id ?? null,
        { kind: "session", id: "synthetic" },
        dry_run,
      ],
    );
    const id = queued.rows[0]?.id;
    try {
      await jobs.query(
        "update job_request set taken_at=now(),run_id=$2 where id=$1",
        [id, invocation],
      );
      expect(
        (
          await admin.query(
            "select mode,principal_id from sync_caller where job_request_id=$1",
            [id],
          )
        ).rows,
      ).toEqual([{ mode, principal_id: "caller" }]);
    } finally {
      await admin.query("delete from sync_caller where job_request_id=$1", [
        id,
      ]);
      await admin.query("delete from job_request where id=$1", [id]);
    }
  }
});

it("upgrades populated Phase 8 through the unchanged Drizzle migrator", async () => {
  // The probe drops warehouse_export_reader cluster-wide, and databases of
  // other runs on the shared stack may grant it, so the whole upgrade runs
  // on a server of its own.
  useOwnServer("syncupgrade");
  try {
    startDatabase();
    await migrateDatabase(roleUrl("migrator"));
    const own = new pg.Client({ connectionString: superuserUrl() });
    await own.connect();
    try {
      const state = fileURLToPath(
        new URL("../../../../.metrics_book/state/", import.meta.url),
      );
      await mkdir(state, { recursive: true });
      const folder = await mkdtemp(join(state, "sync-upgrade-"));
      const target = new URL(roleUrl("migrator"));
      target.pathname = "sync_upgrade";
      const upgrade = new pg.Client({ connectionString: target.href });
      try {
        await own.query("create database sync_upgrade owner migrator");
        const extensionUrl = new URL(superuserUrl());
        extensionUrl.pathname = "sync_upgrade";
        const initializer = new pg.Client({
          connectionString: extensionUrl.href,
        });
        await initializer.connect();
        try {
          await initializer.query("create extension vector");
        } finally {
          await initializer.end();
        }
        await cp(
          fileURLToPath(new URL("../../drizzle/", import.meta.url)),
          folder,
          { recursive: true },
        );
        const journalPath = join(folder, "meta/_journal.json");
        const journal = z
          .object({
            entries: z.array(
              z
                .object({ idx: z.number(), tag: z.string(), when: z.number() })
                .loose(),
            ),
          })
          .loose()
          .parse(JSON.parse(await readFile(journalPath, "utf8")));
        const allEntries = [...journal.entries];
        journal.entries = journal.entries.filter((entry) => entry.idx <= 36);
        await writeFile(journalPath, JSON.stringify(journal));
        await upgrade.connect();
        await migrate(drizzle({ client: upgrade }), {
          migrationsFolder: folder,
        });
        await upgrade.query(
          "insert into run(job,trigger,git_sha,status) values('chain','manual','old','passed')",
        );
        await upgrade.query(
          "insert into job_request(job,requested_by) values('catalog','phase8')",
        );
        await upgrade.query(
          "insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision) values('person','phase8','api',gen_random_uuid(),'read','ops','runs','allow')",
        );
        journal.entries = allEntries.filter((entry) => entry.idx <= 40);
        await writeFile(journalPath, JSON.stringify(journal));
        await migrate(drizzle({ client: upgrade }), {
          migrationsFolder: folder,
        });
        const snapshot = async () => ({
          functions: (
            await upgrade.query(
              "select proname,pg_get_functiondef(oid) as definition,proacl::text,pg_get_userbyid(proowner) as owner from pg_proc where pronamespace='public'::regnamespace and proname like 'sync_%' order by proname,oid::regprocedure::text",
            )
          ).rows,
          constraints: (
            await upgrade.query(
              "select conname,pg_get_constraintdef(oid) as definition from pg_constraint where conrelid='job_request'::regclass order by conname",
            )
          ).rows,
          triggers: (
            await upgrade.query(
              "select tgname,pg_get_triggerdef(oid) as definition from pg_trigger where tgrelid='job_request'::regclass and not tgisinternal order by tgname",
            )
          ).rows,
        });
        const before41 = await snapshot();
        journal.entries = allEntries.filter((entry) => entry.idx <= 41);
        await writeFile(journalPath, JSON.stringify(journal));
        await migrate(drizzle({ client: upgrade }), {
          migrationsFolder: folder,
        });
        await upgrade.query(
          await readFile(
            new URL(
              "../../drizzle/down/0041_sync_discard_preview.sql",
              import.meta.url,
            ),
            "utf8",
          ),
        );
        expect(await snapshot()).toEqual(before41);
        await upgrade.query(
          await readFile(
            new URL(
              "../../drizzle/0041_sync_discard_preview.sql",
              import.meta.url,
            ),
            "utf8",
          ),
        );
        await migrateDatabase(target.href);
        await migrateDatabase(target.href);
        const jobsUpgradeUrl = new URL(roleUrl("jobs_rw"));
        jobsUpgradeUrl.pathname = "sync_upgrade";
        const jobsUpgrade = new pg.Client({
          connectionString: jobsUpgradeUrl.href,
        });
        await jobsUpgrade.connect();
        try {
          for (const [mode, dry_run] of [
            ["run", false],
            ["preview", false],
            ["resume", false],
            ["discard", false],
            ["discard", true],
          ] as const) {
            const args = {
              sync_name: "customers",
              definition_digest: digest,
              source_run_id: randomUUID(),
              mode,
              ...(mode === "resume" || mode === "discard"
                ? { failed_run_id: randomUUID() }
                : {}),
              ...(dry_run ? { dry_run: true } : {}),
            };
            await expect(
              jobsUpgrade.query(
                "insert into job_request(job,args,trigger,requested_by) values('sync',$1,'manual','forged')",
                [args],
              ),
            ).rejects.toMatchObject({
              code: "23514",
              constraint: "job_request_sync_enqueue_check",
            });
          }
          await expect(
            jobsUpgrade.query(
              "insert into job_request(job,args,trigger,requested_by) values('sync',$1,'schedule','scheduler')",
              [
                {
                  sync_name: "a" + "b".repeat(63),
                  definition_digest: digest,
                  source_run_id: randomUUID(),
                },
              ],
            ),
          ).rejects.toMatchObject({
            code: "23514",
            constraint: "job_request_sync_args_check",
          });
          await jobsUpgrade.query(
            "insert into job_request(job,args,trigger,requested_by) values('sync',$1,'schedule','scheduler')",
            [
              {
                sync_name: "a" + "b".repeat(62),
                definition_digest: digest,
                source_run_id: randomUUID(),
              },
            ],
          );
          await upgrade.query(
            "delete from job_request where requested_by='scheduler'",
          );
        } finally {
          await jobsUpgrade.end();
        }
        expect((await upgrade.query("select job from run")).rows).toEqual([
          { job: "chain" },
        ]);
        expect(
          (await upgrade.query("select requested_by from job_request")).rows,
        ).toEqual([{ requested_by: "phase8" }]);
        expect(
          (await upgrade.query("select principal_id from audit_event")).rows,
        ).toEqual([{ principal_id: "phase8" }]);
        expect(
          (
            await upgrade.query(
              "select count(*)::int as n from drizzle.__drizzle_migrations",
            )
          ).rows,
        ).toEqual([{ n: allEntries.length }]);
        expect(allEntries.map((entry) => entry.tag)).toEqual([
          "0000_app_tables",
          "0001_job_request_trigger",
          "0002_run_step_build_and_rollback_kinds",
          "0003_better_auth_tables",
          "0004_sign_in_facts",
          "0005_email_verified_at_sign_in",
          "0006_oauth_provider",
          "0007_public_clients_only",
          "0008_device_code",
          "0009_audit_event",
          "0010_service_account_key",
          "0011_service_account_api_key",
          "0012_oauth_revocation",
          "0013_jwks_one_live_key",
          "0014_catalog",
          "0015_catalog_relationships",
          "0016_query_results",
          "0017_ops_evidence",
          "0018_metric_edges",
          "0019_embedding_causes",
          "0020_rollback_expected_run",
          "0021_user_theme",
          "0022_report_preview",
          "0023_service_account_last_use",
          "0024_public_demo",
          "0025_preview_audit_roles",
          "0026_public_demo_flood",
          "0027_compact_access",
          "0028_access_changes",
          "0029_access_review",
          "0030_browser_impersonation",
          "0031_suspension_guards",
          "0032_pending_access_preview",
          "0033_team_curation",
          "0034_refusal_evidence",
          "0035_admin_audit_boundary",
          "0036_backup_credentials",
          "0037_pending_chain",
          "0038_reverse_etl",
          "0039_sync_owner",
          "0040_sync_caller",
          "0041_sync_discard_preview",
          "0042_theme_chosen", // Preserve explicit theme choices.
          "0043_records", // Install the record store.
          "0044_metric_owners", // Install metric owners, followers and person titles.
          "0045_page_previews", // Store page previews beside report previews.
          "0046_alert_checks", // Queue checks and store notifications.
          "0047_action_send",
          "0048_page_export",
          "0049_notification_delivery",
          "0050_record_publish",
          "0051_record_number_scale",
          "0052_record_declaration_guard",
          "0053_page_export_results",
          "0054_action_send_recovery",
          "0055_delivery_reconciliation",
          "0056_notification_digest_daily",
          "0057_page_export_result_grant",
          "0058_action_send_check_roundtrip",
          "0059_notification_delivery_authority",
          "0060_page_export_authority",
          "0061_page_preview_catalog_scope",
          "0062_notification_catalog_generation",
          "0063_notification_semantic_source",
          "0064_team_page_curation",
          "0065_alert_follow_up_explanation",
          "0066_notification_source_proof",
          "0067_query_result_row_scope",
          "0068_action_send_scope",
          "0069_catalog_model_sql",
          "0070_catalog_model_preview",
          "0071_catalog_model_profile",
          "0072_notification_rule_channels",
          "0073_notification_digest_review_window",
          "0074_notification_digest_count_only",
          "0075_personal_alerts",
          "0076_catalog_model_profile_history",
          "0077_warehouse_resource_policy",
          "0078_warehouse_resource_pipeline",
          "0079_demo_profile_coverage",
          "0080_personal_alert_label_roundtrip",
          "0081_dbt_tests",
          "0082_model_test_scope",
          "0083_dbt_test_scope",
          "0084_dbt_test_scope_rule",
          "0085_dbt_test_target",
          "0086_run_step_latest_build",
          "0087_catalog_labels",
          "0088_policy_tag_node",
          "0089_impersonation_masking",
          "0090_query_result_masking",
          "0091_page_export_masking",
          "0092_page_export_insert_columns",
          "0093_sync_grant_masks",
          "0094_sync_lineage_refusal",
          "0095_policy_tag_lineage",
          "0096_publish_intent",
          "0097_policy_tag_lineage_writer",
          "0098_sync_unrecorded_column_refusal",
          "0099_pending_intent_index",
          "0100_publish_intent_writer",
          "0101_record_budget_periods",
          "0102_saved_views",
          "0103_team_alerts",
          "0104_saved_usage_questions",
          "0105_questions_docs",
          "0106_quality_score",
          "0107_record_budget_splits",
          "0108_record_budget_set",
          "0109_alert_editor_search_path",
          "0110_home_recents_health",
          "0111_access_person_prefilter",
          "0112_catalog_sync_latest_idx",
          "0113_password_sign_in",
          "0114_catalog_model_folders",
          "0115_kit_preview_args",
          "0116_dbt_test_details",
          "0117_mcp_offline_access",
          "0118_connector_grant_writes",
          "0119_policy_tag_lineage_relation",
          "0120_page_export_note_masking",
          "0121_declared_apps",
          "0122_your_space",
          "0123_catalog_masking_projection",
          "0124_mcp_result_publication",
          "0125_saved_item_block_check_form",
          "0126_change_record",
          "0127_compiled_sql",
          "0128_auth_changes",
          "0129_catalog_change_notify",
          "0130_kept_answer",
          "0131_browser_read_limit",
          "0132_impersonated_read_links",
          "0133_page_visit_once",
          "0134_compiled_sql_mac",
          "0135_page_prefetch",
          "0136_alert_condition_range",
          "0137_record_day_targets",
          "0138_secret_reports",
          "0139_map_tiles",
          "0140_quality_page",
          "0141_record_budget_backfill",
          "0142_record_written_xact",
          "0143_alert_filters",
          "0144_alert_message",
          "0145_run_started_index",
          "0146_alert_message_slack_user",
          "0147_alert_channel_reader",
          "0148_alert_channel_messages",
          "0149_alert_reset",
          "0150_alert_message_limit",
          "0151_run_now",
          "0152_alert_limit_fixes",
          "0153_page_export_png",
          "0154_record_publish_change",
          "0155_action_limits",
          "0156_grant_ends",
          "0157_ask_limits",
          "0158_action_sends",
          "0159_action_release",
          "0160_assigned_numbers",
          "0161_action_totals",
          "0162_action_units",
          "0163_action_sent",
          "0164_app_work",
          "0165_paused",
          "0166_utc_zone",
          "0167_sensitive_permissions",
          "0168_action_send_row",
          "0169_action_send_not_in_data",
          "0170_action_send_steps",
          "0171_action_send_waits",
          "0172_app_visit",
          "0173_action_send_continue",
          "0174_guest_visit",
          "0175_guest_sends",
          "0176_list_fields",
          "0177_assistant_choice",
          "0178_assistant_request",
        ]);
        const migrationHashes = await Promise.all(
          allEntries.map(async ({ tag }) => ({
            hash: createHash("sha256")
              .update(
                await readFile(
                  new URL(`../../drizzle/${tag}.sql`, import.meta.url),
                ),
              )
              .digest("hex"),
          })),
        );
        expect(
          (
            await upgrade.query(
              "select hash from drizzle.__drizzle_migrations order by created_at",
            )
          ).rows,
        ).toEqual(migrationHashes);
        // A request refused for an untagged lineage path (0094) and a run's
        // lineage record, flag and column tags (0095): both down files apply
        // over them, and the refusal stays a refusal the older code knows.
        const [lineageSource, lineageInvocation] = [randomUUID(), randomUUID()];
        await upgrade.query(
          "insert into run(id,job,trigger,git_sha,status) values($1,'chain','manual','old','passed'),($2,'sync','manual','old','failed')",
          [lineageSource, lineageInvocation],
        );
        const refused = randomUUID();
        await upgrade.query(
          `insert into sync_authorization_request(id,sync_name,source_run_id,invocation_run_id,definition_digest,ordinal,operation,rows,bytes,requests,callback_requests,admitted_at,deadline,completed_at,refusal)
           values($1,'customers',$2,$3,$4,0,'read',0,0,0,0,now(),now()+interval '2 seconds',now(),$5)`,
          [
            refused,
            lineageSource,
            lineageInvocation,
            "d".repeat(64),
            {
              code: "policy_tags.lineage_untagged",
              field: "syncs.customers.columns.email",
              value: "pii",
            },
          ],
        );
        await upgrade.query(
          "insert into policy_tag_lineage(run_id,declares_tags,flagged) values($1,true,1)",
          [lineageSource],
        );
        await upgrade.query(
          `insert into policy_tag_lineage_flag(run_id,node_id,tags,detail) values($1,'dbt_column:dim_customers.email','["pii"]',$2)`,
          [
            lineageSource,
            {
              pii: {
                code: "policy_tags.lineage_untagged",
                origin: "shop.customers.email",
                suggestion:
                  "mb tags apply pii shop.customers.email --downstream",
              },
            },
          ],
        );
        await upgrade.query(
          `insert into policy_tag_lineage_column(run_id,node_id,tags,unfit) values($1,'dbt_column:dim_customers.phone','["pii"]','[]')`,
          [lineageSource],
        );
        // Each down file's constraints refuse what it no longer knows.
        await expect(
          upgrade.query(
            `insert into policy_tag_lineage_column(run_id,node_id,tags,unfit) values($1,'dbt_column:dim_customers.name','[]','["pii"]')`,
            [lineageSource],
          ),
        ).rejects.toMatchObject({
          code: "23514",
          constraint: "policy_tag_lineage_column_unfit_check",
        });
        const lineageTables = async () =>
          (
            await upgrade.query<{ relation: string | null }>(
              "select to_regclass(name) as relation from unnest(array['policy_tag_lineage','policy_tag_lineage_flag','policy_tag_lineage_column']) as name",
            )
          ).rows.map(({ relation }) => relation);
        // A pending publish intent (0096) the down file drops with its table.
        await upgrade.query(
          "insert into publish_intent(run_id,requested_at) values($1,now())",
          [lineageSource],
        );
        const jobsInserts = async () =>
          (
            await upgrade.query<{ inserts: boolean }>(
              "select has_table_privilege('jobs_rw','policy_tag_lineage','INSERT') as inserts",
            )
          ).rows[0]?.inserts;
        expect(await jobsInserts()).toBe(false);
        // A request refused for a column its source run did not record
        // (0098): the down file keeps it refused with no recorded refusal.
        const unrecorded = randomUUID();
        await upgrade.query(
          `insert into sync_authorization_request(id,sync_name,source_run_id,invocation_run_id,definition_digest,ordinal,operation,rows,bytes,requests,callback_requests,admitted_at,deadline,completed_at,refusal)
           values($1,'customers',$2,$3,$4,1,'read',0,0,0,0,now(),now()+interval '2 seconds',now(),$5)`,
          [
            unrecorded,
            lineageSource,
            lineageInvocation,
            "d".repeat(64),
            {
              code: "sync.snapshot_unavailable",
              field: "syncs.customers.columns.phone",
              value: lineageSource,
            },
          ],
        );
        const intentInserts = async () =>
          (
            await upgrade.query<{ inserts: boolean }>(
              "select has_table_privilege('jobs_rw','publish_intent','INSERT') as inserts",
            )
          ).rows[0]?.inserts;
        expect(await intentInserts()).toBe(false);
        const afterDown: Record<string, () => Promise<void>> = {
          "0178_assistant_request": async () => {
            const { rows } = await upgrade.query(
              `select to_regclass('public.assistant_request') as relation,
                  (select count(*)::int from pg_proc where pronamespace='public'::regnamespace
                    and proname like 'assistant\\_request\\_%') as functions,
                  (select count(*)::int from pg_trigger where tgname='assistant_request_gone') as triggers,
                  (select count(*)::int from pg_attribute where attrelid='public.action_send'::regclass
                    and attname='asked_via' and not attisdropped) as columns`,
            );
            expect(rows).toEqual([
              { relation: null, functions: 0, triggers: 0, columns: 0 },
            ]);
          },
          "0177_assistant_choice": async () => {
            const { rows } = await upgrade.query(
              `select to_regclass('public.assistant_choice') as relation,
                  (select count(*)::int from oauth_client where 'apps:use'=any(scopes)) as clients`,
            );
            expect(rows).toEqual([{ relation: null, clients: 0 }]);
          },
          "0176_list_fields": async () => {
            const { rows } = await upgrade.query(
              `select prosrc like '%''list''%' as lists from pg_proc
                  where oid='public.declared_fields_problem(text,jsonb,jsonb)'::regprocedure`,
            );
            expect(rows).toEqual([{ lists: false }]);
          },
          "0175_guest_sends": async () => {
            const { rows } = await upgrade.query(
              `select (select count(*)::int from pg_proc where pronamespace='public'::regnamespace
                    and (proname in ('action_send_enqueue_guest','action_send_takes_guests')
                      or proname in ('action_send_held','action_send_enqueue') and prosrc like '%anonymous%'
                      or proname='prune_anonymous_history' and prosrc like '%action_send%')) as functions,
                  (select count(*)::int from information_schema.columns where table_schema='public'
                    and column_name in ('guest_address','guest_actions')) as columns,
                  to_regclass('public.action_send_guest_idx') as index,
                  (select pg_get_constraintdef(oid) like '%anonymous%' from pg_constraint
                    where conname='action_send_requester_check') as guests`,
            );
            expect(rows).toEqual([
              { functions: 0, columns: 0, index: null, guests: false },
            ]);
          },
          "0174_guest_visit": async () => {
            const { rows } = await upgrade.query(
              `select to_regclass('public.audit_event_guest_visit_uidx') as index,
                  (select count(*)::int from pg_proc where pronamespace='public'::regnamespace
                    and proname='app_visit_record_guest') as functions`,
            );
            expect(rows).toEqual([{ index: null, functions: 0 }]);
          },
          "0173_action_send_continue": async () => {
            const { rows } = await upgrade.query(
              `select (select count(*)::int from pg_proc where pronamespace='public'::regnamespace
                    and (starts_with(proname,'action_send_continue') or proname in ('action_send_goes_on','action_send_finish_kept','action_total_carried')
                      or prosrc like '%continue%' and prosrc like '%action_send%')) as functions,
                  (select array_agg(p.oid::regprocedure::text order by p.oid::regprocedure::text) from pg_proc p where p.pronamespace='public'::regnamespace
                    and p.proname in ('action_send_take','action_send_next')) as taking,
                  (select count(*)::int from information_schema.columns where table_schema='public' and table_name='action_send'
                    and column_name in ('continues','chain_id','continued','continue_until')) as columns,
                  (select count(*)::int from pg_class where relname in ('action_send_continues_idx','action_send_continue_until_idx')) as indexes`,
            );
            expect(rows).toEqual([
              {
                functions: 0,
                taking: [
                  "action_send_next()",
                  "action_send_take(uuid,text,text,text,text)",
                ],
                columns: 0,
                indexes: 0,
              },
            ]);
          },
          "0172_app_visit": async () => {
            const { rows } = await upgrade.query(
              `select to_regclass('public.app_visit') as relation,
                  (select count(*)::int from pg_proc where pronamespace='public'::regnamespace
                    and prosrc like '%app_visit%') as functions`,
            );
            expect(rows).toEqual([{ relation: null, functions: 0 }]);
          },
          "0171_action_send_waits": async () => {
            const { rows } = await upgrade.query(
              `select to_regclass('public.action_send_wait') as relation,
                  (select count(*)::int from pg_proc where pronamespace='public'::regnamespace
                    and (proname in ('action_send_wait','action_send_wake','action_send_wait_drop','action_send_release_changed')
                      or prosrc ~ 'waits_until|paused_name|s[.]wrote|s[.]waits')) as functions,
                  (select count(*)::int from pg_trigger where tgname='action_send_wait_drop') as triggers,
                  (select count(*)::int from information_schema.columns where table_schema='public' and table_name='action_send'
                    and column_name in ('waits','wakes_at','waits_until','woken_at','wrote','paused_name')) as columns,
                  (select pg_get_constraintdef(oid) not like '%waiting%' from pg_constraint where conname='action_send_state_check') as states`,
            );
            expect(rows).toEqual([
              {
                relation: null,
                functions: 0,
                triggers: 0,
                columns: 0,
                states: true,
              },
            ]);
          },
          "0170_action_send_steps": async () => {
            const { rows } = await upgrade.query(
              `select (select count(*)::int from pg_proc where pronamespace='public'::regnamespace
                    and starts_with(proname,'action_send_step')) as functions,
                  (select count(*)::int from information_schema.columns where table_schema='public'
                    and table_name='action_send' and starts_with(column_name,'step_')) as columns,
                  (select count(*)::int from pg_constraint where conname='action_send_steps_check') as checks`,
            );
            expect(rows).toEqual([{ functions: 0, columns: 0, checks: 0 }]);
          },
          "0169_action_send_not_in_data": async () => {
            const { rows } = await upgrade.query(
              `select to_regprocedure('public.action_send_row_not_in_data(uuid)') as marks,
                  (select count(*)::int from information_schema.columns where table_schema='public'
                    and table_name='action_send' and column_name='row_not_in_data') as columns`,
            );
            expect(rows).toEqual([{ marks: null, columns: 0 }]);
          },
          "0168_action_send_row": async () => {
            const { rows } = await upgrade.query(
              `select to_regclass('public.action_send_row') as relation,
                  (select count(*)::int from pg_proc where pronamespace='public'::regnamespace
                    and starts_with(proname,'action_send_row')) as functions,
                  (select count(*)::int from pg_trigger where tgname='action_send_row_drop') as triggers,
                  (select count(*)::int from information_schema.columns where table_schema='public'
                    and table_name='action_send' and column_name='row_digest') as columns`,
            );
            expect(rows).toEqual([
              { relation: null, functions: 0, triggers: 0, columns: 0 },
            ]);
          },
          "0167_sensitive_permissions": async () => {
            const { rows } = await upgrade.query(
              `select to_regclass('public.sensitive_role') as roles,to_regclass('public.sensitive_holder') as holders,
                  (select array_agg(proname::text order by proname) from pg_proc where pronamespace='public'::regnamespace
                    and (starts_with(proname,'access_apply') or starts_with(proname,'access_change_') or proname in ('access_other_admins','access_standing','access_suspended_admins','access_admin_suspended_since')
                      or prosrc like '%sensitive%')) as functions,
                  has_function_privilege('api_rw','public.access_apply(text,text,text,text,uuid,jsonb)','EXECUTE') as applies,
                  (select count(*)::int from pg_trigger where starts_with(tgname,'access_sensitive')) as triggers,
                  has_column_privilege('access_owner','public.notification','kind','INSERT') as tells,
                  has_any_column_privilege('access_owner','public.audit_event','SELECT') as reads,
                  has_function_privilege('migrator','public.access_person(text,text,boolean,boolean,text[],boolean,boolean)','EXECUTE') as asks,
                  (select count(*)::int from pg_constraint where conname in ('notification_kind','notification_link')
                    and pg_get_constraintdef(oid) like '%''access''%') as checks`,
            );
            expect(rows).toEqual([
              {
                roles: null,
                holders: null,
                functions: ["access_apply"],
                applies: true,
                triggers: 0,
                tells: false,
                reads: false,
                asks: false,
                checks: 0,
              },
            ]);
          },
          "0165_paused": async () => {
            const { rows } = await upgrade.query(
              `select to_regclass('public.paused') as relation,
                  (select count(*)::int from pg_proc where pronamespace='public'::regnamespace
                    and (proname in ('access_pause','action_send_pause','action_send_waiting') or prosrc like '%public.paused%')) as functions,
                  (select count(*)::int from pg_constraint where conname='action_send_reason_check'
                    and pg_get_constraintdef(oid) like '%paused%') as checks`,
            );
            expect(rows).toEqual([{ relation: null, functions: 0, checks: 0 }]);
          },
          "0164_app_work": async () => {
            const { rows } = await upgrade.query(
              `select to_regclass('public.app_work') as relation,
                  (select count(*)::int from pg_proc where pronamespace='public'::regnamespace
                    and (starts_with(proname,'app_work_') or prosrc like '%app_work%')) as functions,
                  (select count(*)::int from information_schema.columns where table_schema='public'
                    and table_name='notification' and starts_with(column_name,'work_')) as columns,
                  (select count(*)::int from pg_constraint where pg_get_constraintdef(oid) like '%app_work%'
                    or conname='notification_kind' and pg_get_constraintdef(oid) like '%work%') as checks`,
            );
            expect(rows).toEqual([
              { relation: null, functions: 0, columns: 0, checks: 0 },
            ]);
          },
          "0163_action_sent": async () => {
            const { rows } = await upgrade.query(
              `select (select count(*)::int from information_schema.columns where table_schema='public'
                    and table_name='action_send' and column_name='effect') as columns,
                  (select count(*)::int from pg_proc where pronamespace='public'::regnamespace
                    and proname=any(array['action_send_ended','action_send_keep_effect','action_send_list'])) as functions`,
            );
            expect(rows).toEqual([{ columns: 0, functions: 0 }]);
          },
          "0162_action_units": async () => {
            const { rows } = await upgrade.query(
              `select (select count(*)::int from information_schema.columns where table_schema='public'
                    and table_name='action_send' and column_name='decided_units') as columns,
                  (select count(*)::int from pg_proc where pronamespace='public'::regnamespace
                    and proname='action_send_enqueue' and pronargs=25) as enqueues`,
            );
            expect(rows).toEqual([{ columns: 0, enqueues: 0 }]);
          },
          "0161_action_totals": async () => {
            const { rows } = await upgrade.query(
              `select to_regclass('public.action_total') as relation,
                  (select count(*)::int from pg_proc where pronamespace='public'::regnamespace
                    and starts_with(proname,'action_total_')) as functions`,
            );
            expect(rows).toEqual([{ relation: null, functions: 0 }]);
          },
          "0160_assigned_numbers": async () => {
            const { rows } = await upgrade.query(
              `select access_valid_attributes('{"limit":1000}') as number, access_valid_attributes('{"markets":["DK"]}') as list`,
            );
            expect(rows).toEqual([{ number: false, list: true }]);
          },
          "0159_action_release": async () => {
            const { rows } = await upgrade.query(
              `select (select count(*)::int from pg_proc where pronamespace='public'::regnamespace
                    and (starts_with(proname,'action_send_release') or proname in ('action_send_next','action_send_held'))) as releases,
                  (select count(*)::int from information_schema.columns where table_schema='public' and table_name='action_send'
                    and column_name=any(array['needs_release','release_wanted_at','released_until','requested_attributes'])) as columns`,
            );
            expect(rows).toEqual([{ releases: 0, columns: 0 }]);
          },
          "0107_record_budget_splits": async () => {
            const { rows } = await upgrade.query<{ column_name: string }>(
              "select column_name from information_schema.columns where table_schema='public' and table_name='record_published' order by ordinal_position",
            );
            expect(rows.map((row) => row.column_name)).toEqual([
              "id",
              "type",
              "entity_key",
              "fields",
              "author",
              "created_at",
              "updated_at",
            ]);
            const { rows: restored } = await upgrade.query<{
              body: string;
              readable: boolean;
            }>(
              "select pg_get_functiondef('public.record_target_check()'::regprocedure) as body,has_table_privilege('jobs_rw','public.record_published','SELECT') as readable",
            );
            expect(restored[0]?.body).toContain(
              "no dimension: a period record covers the whole metric",
            );
            expect(restored[0]?.readable).toBe(true);
          },
          "0106_quality_score": async () => {
            expect(
              (
                await upgrade.query(
                  "select to_regclass('public.quality_score') as score, to_regclass('public.quality_score_day') as day, to_regclass('public.quality_project_day') as project",
                )
              ).rows,
            ).toEqual([{ score: null, day: null, project: null }]);
          },
          "0105_questions_docs": async () => {
            expect(
              (
                await upgrade.query(
                  "select to_regprocedure('public.question_docs_close_by_commit(uuid[],text)') as closer, pg_get_constraintdef(oid) as bucket from pg_constraint where conname='query_rate_bucket_check'",
                )
              ).rows,
            ).toEqual([
              {
                closer: null,
                bucket:
                  "CHECK ((bucket = ANY (ARRAY['query'::text, 'ops_request'::text])))",
              },
            ]);
          },
          "0104_saved_usage_questions": async () => {
            expect(
              (
                await upgrade.query(
                  "select array_remove(array[to_regclass('public.pin')::text, to_regclass('public.saved_folder')::text, to_regclass('public.saved_item')::text, to_regclass('public.question')::text, to_regclass('public.answer')::text, to_regclass('public.usage_read')::text, to_regclass('public.usage_day')::text, to_regclass('public.usage_rollup_state')::text, to_regclass('public.search_miss')::text], null) as relations, to_regprocedure('public.usage_rollup(interval)') as rollup",
                )
              ).rows,
            ).toEqual([{ relations: [], rollup: null }]);
          },
          "0102_saved_views": async () => {
            expect(
              (
                await upgrade.query(
                  "select to_regclass('public.saved_view') as relation, to_regprocedure('public.saved_view_guard()') as guard",
                )
              ).rows,
            ).toEqual([{ relation: null, guard: null }]);
          },
          "0100_publish_intent_writer": async () => {
            expect(
              (
                await upgrade.query(
                  "select to_regprocedure('public.publish_intent_record(uuid,uuid,timestamptz)') as record, to_regprocedure('public.publish_intent_abandon(uuid,uuid,timestamptz)') as abandon",
                )
              ).rows,
            ).toEqual([{ record: null, abandon: null }]);
            expect(await intentInserts()).toBe(true);
            // An intent no longer names the run that wrote it.
            expect(
              (
                await upgrade.query(
                  "select column_name from information_schema.columns where table_schema = 'public' and table_name = 'publish_intent' and column_name = 'requested_by'",
                )
              ).rows,
            ).toEqual([]);
            // The 0097 writer is back: it no longer names the step setting.
            expect(
              (
                await upgrade.query<{ body: string }>(
                  "select prosrc as body from pg_proc where oid = 'public.policy_tag_lineage_record(uuid,boolean,jsonb,jsonb)'::regprocedure",
                )
              ).rows[0]?.body,
            ).not.toContain("metrics_book.step");
          },
          "0099_pending_intent_index": async () => {
            expect(
              (
                await upgrade.query(
                  "select to_regclass('run_step_served_idx') as served, to_regclass('publish_intent_requested_at_idx') as pending",
                )
              ).rows,
            ).toEqual([{ served: null, pending: null }]);
          },
          "0098_sync_unrecorded_column_refusal": async () => {
            expect(
              (
                await upgrade.query(
                  "select completed_at is not null as done, refusal from sync_authorization_request where id=$1",
                  [unrecorded],
                )
              ).rows,
            ).toEqual([{ done: true, refusal: null }]);
            await upgrade.query(
              "delete from sync_authorization_request where id=$1",
              [unrecorded],
            );
          },
          "0097_policy_tag_lineage_writer": async () => {
            expect(
              (
                await upgrade.query(
                  "select to_regprocedure('public.policy_tag_lineage_record(uuid,boolean,jsonb,jsonb)') as writer",
                )
              ).rows,
            ).toEqual([{ writer: null }]);
            expect(await jobsInserts()).toBe(true);
          },
          "0096_publish_intent": async () => {
            expect(
              (
                await upgrade.query(
                  "select to_regclass('publish_intent') as relation",
                )
              ).rows,
            ).toEqual([{ relation: null }]);
          },
          "0095_policy_tag_lineage": async () => {
            expect(await lineageTables()).toEqual([null, null, null]);
          },
          "0094_sync_lineage_refusal": async () => {
            expect(
              (
                await upgrade.query(
                  "select refusal from sync_authorization_request where id=$1",
                  [refused],
                )
              ).rows,
            ).toEqual([
              {
                refusal: {
                  code: "sync.field_denied",
                  field: "syncs.customers.columns.email",
                  value: "pii",
                },
              },
            ]);
            await expect(
              upgrade.query(
                `update sync_authorization_request set refusal=jsonb_set(refusal,'{code}','"policy_tags.lineage_untagged"') where id=$1`,
                [refused],
              ),
            ).rejects.toMatchObject({
              code: "23514",
              constraint: "sync_request_refusal_check",
            });
            // Older down files refuse to drop sync evidence that exists.
            await upgrade.query(
              "delete from sync_authorization_request where id=$1",
              [refused],
            );
            await upgrade.query("delete from run where id=any($1::uuid[])", [
              [lineageSource, lineageInvocation],
            ]);
          },
        };
        expect(await lineageTables()).toEqual([
          "policy_tag_lineage",
          "policy_tag_lineage_flag",
          "policy_tag_lineage_column",
        ]);
        const ran: string[] = [];
        for (const down of [
          ...allEntries
            .filter(({ idx }) => idx > 58)
            .reverse()
            .map(({ tag }) => `../../drizzle/down/${tag}.sql`),
          "../../drizzle/down/0058_action_send_check_roundtrip.sql",
          "../../drizzle/down/0057_page_export_result_grant.sql",
          "../../drizzle/down/0056_notification_digest_daily.sql",
          "../../drizzle/down/0055_delivery_reconciliation.sql",
          "../../drizzle/down/0054_action_send_recovery.sql",
          "../../drizzle/down/0053_page_export_results.sql",
          "../../drizzle/down/0041_sync_discard_preview.sql",
          "../../drizzle/down/0040_sync_caller.sql",
          "../../drizzle/down/0038_reverse_etl.sql",
        ]) {
          await upgrade.query(
            await readFile(new URL(down, import.meta.url), "utf8"),
          );
          const tag = down.slice(down.lastIndexOf("/") + 1, -".sql".length);
          const check = afterDown[tag];
          if (check === undefined) continue;
          await check();
          ran.push(tag);
        }
        // Every check above ran, in down order: a skipped down file fails here.
        expect(ran).toEqual([
          "0178_assistant_request",
          "0177_assistant_choice",
          "0176_list_fields",
          "0175_guest_sends",
          "0174_guest_visit",
          "0173_action_send_continue",
          "0172_app_visit",
          "0171_action_send_waits",
          "0170_action_send_steps",
          "0169_action_send_not_in_data",
          "0168_action_send_row",
          "0167_sensitive_permissions",
          "0165_paused",
          "0164_app_work",
          "0163_action_sent",
          "0162_action_units",
          "0161_action_totals",
          "0160_assigned_numbers",
          "0159_action_release",
          "0107_record_budget_splits",
          "0106_quality_score",
          "0105_questions_docs",
          "0104_saved_usage_questions",
          "0102_saved_views",
          "0100_publish_intent_writer",
          "0099_pending_intent_index",
          "0098_sync_unrecorded_column_refusal",
          "0097_policy_tag_lineage_writer",
          "0096_publish_intent",
          "0095_policy_tag_lineage",
          "0094_sync_lineage_refusal",
        ]);
        expect(
          (await upgrade.query("select to_regclass('sync_grant') as relation"))
            .rows,
        ).toEqual([{ relation: null }]);
        const remainingGrants = async () =>
          (
            await upgrade.query<{
              resource: string;
              rolname: string;
              privilege_type: string;
            }>(
              `select namespace.nspname as resource, role.rolname, acl.privilege_type
               from pg_namespace as namespace
               cross join lateral aclexplode(namespace.nspacl) as acl
               join pg_roles as role on role.oid=acl.grantee
               where namespace.nspname='public'
                 and role.rolname in ('sync_grant_consumer','sync_result_writer','sync_owner')
               union all
               select class.relname, role.rolname, acl.privilege_type
               from pg_class as class
               cross join lateral aclexplode(class.relacl) as acl
               join pg_roles as role on role.oid=acl.grantee
               where class.relkind in ('r','p','v','m','f')
                 and role.rolname in ('sync_grant_consumer','sync_result_writer','sync_owner')
               union all
               select class.relname, role.rolname, acl.privilege_type
               from pg_class as class
               cross join lateral aclexplode(class.relacl) as acl
               join pg_roles as role on role.oid=acl.grantee
               where class.relkind='S' and role.rolname in ('sync_grant_consumer','sync_result_writer','sync_owner')
               union all
               select class.relname || '.' || attribute.attname, role.rolname, acl.privilege_type
               from pg_attribute as attribute
               join pg_class as class on class.oid=attribute.attrelid
               cross join lateral aclexplode(attribute.attacl) as acl
               join pg_roles as role on role.oid=acl.grantee
               where attribute.attnum>0 and not attribute.attisdropped
                 and role.rolname in ('sync_grant_consumer','sync_result_writer','sync_owner')
               union all
               select function.oid::regprocedure::text, role.rolname, acl.privilege_type
               from pg_proc as function
               cross join lateral aclexplode(coalesce(function.proacl,acldefault('f',function.proowner))) as acl
               join pg_roles as role on role.oid=acl.grantee
               where role.rolname in ('sync_grant_consumer','sync_result_writer','sync_owner')
               order by resource, rolname, privilege_type`,
            )
          ).rows;
        // Action and notification delivery still exist at this point in the rollback.
        expect(await remainingGrants()).toEqual(
          [
            ["action_send_finish(uuid,text,text)", "EXECUTE"],
            ["action_send_pending", "SELECT"],
            ["action_send_take(uuid,text,text,text,text)", "EXECUTE"],
            ["notification_delivery_finish(uuid[],text,text)", "EXECUTE"],
            ["notification_delivery_take()", "EXECUTE"],
          ].map(([resource, privilege_type]) => ({
            resource,
            rolname: "sync_grant_consumer",
            privilege_type,
          })),
        );
        // Keep later tables in the grant sweep, then rewind them before replay.
        for (const down of [
          "../../drizzle/down/0052_record_declaration_guard.sql",
          "../../drizzle/down/0051_record_number_scale.sql",
          "../../drizzle/down/0050_record_publish.sql",
          "../../drizzle/down/0049_notification_delivery.sql",
          "../../drizzle/down/0048_page_export.sql",
          "../../drizzle/down/0047_action_send.sql",
          "../../drizzle/down/0046_alert_checks.sql",
          "../../drizzle/down/0045_page_previews.sql",
          "../../drizzle/down/0044_metric_owners.sql",
          "../../drizzle/down/0043_records.sql",
          "../../drizzle/down/0042_theme_chosen.sql",
        ])
          await upgrade.query(
            await readFile(new URL(down, import.meta.url), "utf8"),
          );
        expect(await remainingGrants()).toEqual([]);
        const firstSync = allEntries.find(
          (entry) => entry.tag === "0038_reverse_etl",
        );
        if (firstSync === undefined)
          throw new Error("0038_reverse_etl is missing from the journal");
        // Drizzle resumes by created_at, independently of sequence IDs or later migrations.
        await upgrade.query(
          "delete from drizzle.__drizzle_migrations where created_at >= $1",
          [firstSync.when],
        );
        expect(
          (
            await upgrade.query(
              "select hash from drizzle.__drizzle_migrations order by created_at",
            )
          ).rows,
        ).toEqual(migrationHashes.slice(0, firstSync.idx));
        // Readiness must not recreate the identity while this fixture is missing.
        await own.query(
          "select pg_advisory_lock(hashtextextended('metrics_book.provision.sync_roles',0))",
        );
        try {
          await own.query(
            "revoke connect on database warehouse from warehouse_export_reader; drop role warehouse_export_reader",
          );
          await expect(migrateDatabase(target.href)).rejects.toMatchObject({
            cause: {
              code: "42704",
              message: "Provision the sync identities before migrating",
            },
          });
          expect(
            (
              await upgrade.query(
                "select to_regclass('sync_grant') as relation",
              )
            ).rows,
          ).toEqual([{ relation: null }]);
        } finally {
          await own.query(
            "select pg_advisory_unlock(hashtextextended('metrics_book.provision.sync_roles',0))",
          );
          await own.query(
            await readFile(
              new URL(
                "../../../../stack/postgres/init/03_sync_roles.sql",
                import.meta.url,
              ),
              "utf8",
            ),
          );
        }
        await migrateDatabase(target.href);
      } finally {
        await upgrade.end();
        await own.query("drop database if exists sync_upgrade with (force)");
        await rm(folder, { recursive: true, force: true });
      }
    } finally {
      await own.end();
    }
  } finally {
    try {
      removeDatabase();
    } finally {
      useOwnServer(undefined);
    }
  }
}, 240_000);

it("rejects mismatches in every deployment binding and permanently revokes changed evidence", async () => {
  await verify();
  const request = await admit();
  for (const binding of [
    ["other/repository", "main", sha, digest, digest],
    ["example/repository", "other", sha, digest, digest],
    ["example/repository", "main", "c".repeat(40), digest, digest],
    ["example/repository", "main", sha, "c".repeat(64), digest],
    ["example/repository", "main", sha, digest, "c".repeat(64)],
  ])
    await expect(
      api.query(
        "select sync_decide($1,true,$2,$3,$4,$5,$6,'sync_customers',array['customer_id'],'https://recipient.example.com',$5,90,'{}')",
        [request, ...binding],
      ),
    ).rejects.toMatchObject({ code: "P0002" });
  const grant = await decide(request);
  await api.query(
    "select sync_verify(true,'example/repository','other',$1,$2,$2,300)",
    [sha, digest],
  );
  await verify();
  await expect(consume(grant)).rejects.toMatchObject({ code: "P0002" });
});

it("refuses late commits of decisions and consumption and rolls their audit/quota back", async () => {
  await readGrant();
  const grant = await sendGrant();
  await consumer.query("begin");
  await consume(grant);
  await consumer.query("select pg_sleep(2.01)");
  await expect(consumer.query("commit")).rejects.toMatchObject({
    code: "P0002",
  });
  expect(
    (
      await admin.query(
        "select attempted_requests from sync_quota where invocation_run_id=$1",
        [invocation],
      )
    ).rows,
  ).toEqual([{ attempted_requests: 0 }]);
  const request = await admit("preview");
  await api.query("begin");
  await decide(request);
  await api.query("select pg_sleep(2.01)");
  await expect(api.query("commit")).rejects.toMatchObject({ code: "P0002" });
  expect(
    (
      await admin.query(
        "select count(*)::int as n from audit_event where request_id=$1",
        [request],
      )
    ).rows,
  ).toEqual([{ n: 0 }]);
});

it("applies lower selection limits to previews without spending delivery quota", async () => {
  await verify();
  for (const limits of [{ max_rows: 1 }, { max_bytes: 1 }]) {
    const grant = await decide(await admit("preview"), true, 90, limits);
    await expect(consume(grant)).rejects.toMatchObject({ code: "23514" });
  }
  expect(
    (await admin.query("select count(*)::int as n from sync_quota")).rows,
  ).toEqual([{ n: 0 }]);
});

it("allows only audited API revocation and never accepts revoked grants", async () => {
  await verify();
  const grant = await decide(await admit());
  for (const client of [jobs, consumer, writer, reader])
    await expect(
      client.query("select sync_revoke($1)", [grant]),
    ).rejects.toMatchObject({ code: "42501" });
  await api.query("select sync_revoke($1)", [grant]);
  const first = (
    await api.query("select revoked_at from sync_grant where id=$1", [grant])
  ).rows;
  await api.query("select sync_revoke($1)", [grant]);
  expect(
    (await api.query("select revoked_at from sync_grant where id=$1", [grant]))
      .rows,
  ).toEqual(first);
  await expect(
    api.query("select sync_revoke($1)", [randomUUID()]),
  ).rejects.toMatchObject({ code: "P0002" });
  await expect(consume(grant)).rejects.toMatchObject({ code: "P0002" });
  expect(
    (
      await api.query(
        "select count(*)::int as n from audit_event where action='sync_revocation' and request_id=(select request_id from sync_grant where id=$1)",
        [grant],
      )
    ).rows,
  ).toEqual([{ n: 1 }]);
});

it("records the accepted immediate-check residual without permitting a second consumption", async () => {
  await readGrant();
  const grant = await sendGrant();
  await consumer.query("begin");
  await consumer.query("set constraints sync_grant_commit_check immediate");
  await consume(grant);
  await consumer.query("select pg_sleep(2.01)");
  await consumer.query("commit");
  expect(
    (
      await admin.query(
        "select authorized.consumed_at < pending.deadline as consumed_in_time, clock_timestamp() > pending.deadline as handoff_expired from sync_grant authorized inner join sync_authorization_request pending on pending.id=authorized.request_id where authorized.id=$1",
        [grant],
      )
    ).rows,
  ).toEqual([{ consumed_in_time: true, handoff_expired: true }]);
  await expect(consume(grant)).rejects.toMatchObject({ code: "P0002" });
});

it("refuses quota declarations outside every hard bound before granting authority", async () => {
  await verify();
  for (const limits of [
    { max_rows: 2001 },
    { max_bytes: 524289 },
    { max_requests: 33 },
    { max_attempts_24h: 97 },
    { min_interval_seconds: 899 },
    { max_bytes_24h: 67108865 },
    { timeout_seconds: 601 },
    { max_rows: "1" },
    { max_rows: null },
    { unknown: 1 },
  ]) {
    const request = await admit("preview");
    await expect(decide(request, true, 90, limits)).rejects.toMatchObject({
      code: "23514",
    });
    await decide(request, false);
  }
});

it("charges retries beyond the initial byte reservation against the rolling ceiling", async () => {
  await verify();
  const limits = { max_rows: 1, max_bytes: 1, max_bytes_24h: 2 };
  const counts = { rows: 1, bytes: 1, requests: 1, callback_requests: 1 };
  const read = await decide(await admit("read", 0, counts), true, 90, limits);
  await consume(read);
  await consumer.query("select sync_release_read($1)", [read]);
  for (const ordinal of [1, 2]) {
    const grant = await decide(
      await admit("send", ordinal, counts),
      true,
      90,
      limits,
    );
    await consume(grant);
  }
  const excess = await decide(await admit("send", 3, counts), true, 90, limits);
  await expect(consume(excess)).rejects.toMatchObject({ code: "23514" });
  expect(
    (
      await admin.query(
        "select attempted_requests,attempted_bytes from sync_quota where invocation_run_id=$1",
        [invocation],
      )
    ).rows,
  ).toEqual([{ attempted_requests: 2, attempted_bytes: 2 }]);
});

it("refuses a send that exceeds its reserved selection's row or byte bound", async () => {
  await verify();
  const limits = { max_rows: 1, max_bytes: 1 };
  const read = await decide(
    await admit("read", 0, {
      rows: 1,
      bytes: 1,
      requests: 1,
      callback_requests: 1,
    }),
    true,
    90,
    limits,
  );
  await consume(read);
  await consumer.query("select sync_release_read($1)", [read]);
  for (const counts of [
    { rows: 2, bytes: 1, requests: 1, callback_requests: 1 },
    { rows: 1, bytes: 2, requests: 1, callback_requests: 1 },
  ]) {
    const grant = await decide(
      await admit("send", nextOrdinal++, counts),
      true,
      90,
      limits,
    );
    await expect(consume(grant)).rejects.toMatchObject({ code: "23514" });
  }
  expect(
    (
      await admin.query(
        "select attempted_requests from sync_quota where invocation_run_id=$1",
        [invocation],
      )
    ).rows,
  ).toEqual([{ attempted_requests: 0 }]);
});

it("restricts API state writes to audited operations and preserves audit history", async () => {
  for (const statement of [
    "insert into sync_verification default values",
    "insert into sync_grant default values",
    "update sync_verification set is_current=false",
    "update sync_grant set consumed_at=null",
    "delete from sync_grant",
    "update audit_event set decision='allow'",
    "delete from audit_event",
  ])
    await expect(api.query(statement), statement).rejects.toMatchObject({
      code: "42501",
    });
});

it("returns the database handoff deadline for the jobs lane to enforce after commit", async () => {
  await readGrant();
  const grant = await sendGrant();
  const consumed = await consumer.query<{ deadline: Date }>(
    "select sync_consume($1) as deadline",
    [grant],
  );
  const expected = await admin.query<{ deadline: Date }>(
    "select deadline from sync_authorization_request where id=(select request_id from sync_grant where id=$1)",
    [grant],
  );
  expect(consumed.rows[0]?.deadline).toEqual(expected.rows[0]?.deadline);
});

it("bounds the returned send handoff by the whole invocation's quota deadline", async () => {
  await readGrant();
  const grant = await sendGrant();
  const expected = await admin.query<{ deadline: Date }>(
    "update sync_quota set deadline=(select deadline-interval '500 milliseconds' from sync_authorization_request where id=(select request_id from sync_grant where id=$1)) where invocation_run_id=$2 returning deadline",
    [grant, invocation],
  );
  const result = await consumer.query<{ deadline: Date }>(
    "select sync_consume($1) as deadline",
    [grant],
  );
  expect(result.rows[0]?.deadline).toEqual(expected.rows[0]?.deadline);
});

it("applies the same request-plan and full-callback reserve limits to previews", async () => {
  await verify();
  for (const plan of [
    { max_requests: 16, requests: 13, callback_requests: 1 },
    { max_requests: 16, requests: 9, callback_requests: 8 },
    { max_requests: 32, requests: 25, callback_requests: 1 },
    { max_requests: 32, requests: 17, callback_requests: 16 },
  ]) {
    const request = await admit("preview", nextOrdinal++, {
      rows: 1,
      bytes: 1,
      requests: plan.requests,
      callback_requests: plan.callback_requests,
    });
    const grant = await decide(request, true, 90, {
      max_requests: plan.max_requests,
    });
    await expect(consume(grant)).rejects.toMatchObject({ code: "23514" });
  }
  expect(
    (await admin.query("select count(*)::int as n from sync_quota")).rows,
  ).toEqual([{ n: 0 }]);
});

it("refuses a replayed ordinal before it can occupy the admission slot", async () => {
  await readGrant();
  await consume(await sendGrant(1));
  const counts = { rows: 10, bytes: 1000, requests: 1, callback_requests: 1 };
  await expect(admit("send", 1, counts)).rejects.toMatchObject({
    code: "23505",
  });
  const next = await admit("send", 2, counts);
  expect(await decide(next)).toBeTypeOf("string");
});

it("exposes only bounded generation lease booleans to jobs", async () => {
  for (const run of [source, randomUUID()])
    expect(
      (await jobs.query("select sync_generation_leased($1) as leased", [run]))
        .rows,
    ).toEqual([{ leased: false }]);
  for (const client of [api, consumer, writer, reader, auditor])
    await expect(
      client.query("select sync_generation_leased($1)", [source]),
    ).rejects.toMatchObject({ code: "42501" });
  await expect(jobs.query("select * from sync_grant")).rejects.toMatchObject({
    code: "42501",
  });
  await verify();
  const revoked = await decide(await admit());
  await api.query("select sync_revoke($1)", [revoked]);
  expect(
    (await jobs.query("select sync_generation_leased($1) as leased", [source]))
      .rows,
  ).toEqual([{ leased: true }]);
  await admin.query(
    "update sync_grant set issued_at=statement_timestamp()-interval '151 seconds',expires_at=statement_timestamp()-interval '1 second' where id=$1",
    [revoked],
  );
  expect(
    (await jobs.query("select sync_generation_leased($1) as leased", [source]))
      .rows,
  ).toEqual([{ leased: false }]);
  for (const operation of ["read", "preview"]) {
    const grant = await decide(await admit(operation));
    expect(
      (
        await jobs.query("select sync_generation_leased($1) as leased", [
          source,
        ])
      ).rows,
    ).toEqual([{ leased: true }]);
    await consume(grant);
    expect(
      (
        await jobs.query("select sync_generation_leased($1) as leased", [
          source,
        ])
      ).rows,
    ).toEqual([{ leased: true }]);
    await consumer.query("select sync_release_read($1)", [grant]);
    expect(
      (
        await jobs.query("select sync_generation_leased($1) as leased", [
          source,
        ])
      ).rows,
    ).toEqual([{ leased: false }]);
  }
});

it("holds prune exclusion until its transaction ends and refuses competing lease work", async () => {
  await verify();
  const request = await admit();
  await jobs.query("begin");
  try {
    expect(
      (
        await jobs.query("select sync_generation_leased($1) as leased", [
          source,
        ])
      ).rows,
    ).toEqual([{ leased: false }]);
    await expect(decide(request)).rejects.toMatchObject({ code: "55P03" });
  } finally {
    await jobs.query("rollback");
  }
  const grant = await decide(request);
  await consumer.query("begin");
  try {
    await consume(grant);
    await expect(
      jobs.query("select sync_generation_leased($1)", [source]),
    ).rejects.toMatchObject({ code: "55P03" });
  } finally {
    await consumer.query("rollback");
  }
  expect(
    (await jobs.query("select sync_generation_leased($1) as leased", [source]))
      .rows,
  ).toEqual([{ leased: true }]);
});

it("admits a discard only with zero counts and grants it only to a bound discard caller", async () => {
  for (const counts of [
    { rows: 1, bytes: 0, requests: 0, callback_requests: 0 },
    { rows: 0, bytes: 1, requests: 0, callback_requests: 0 },
    { rows: 0, bytes: 0, requests: 1, callback_requests: 0 },
    { rows: 0, bytes: 0, requests: 0, callback_requests: 1 },
  ])
    await expect(admit("discard", nextOrdinal++, counts)).rejects.toMatchObject(
      { code: "23514", constraint: "sync_request_metadata_check" },
    );
  await verify();
  const zero = { rows: 0, bytes: 0, requests: 0, callback_requests: 0 };
  // No person's discard caller is bound to this invocation; a refusal is still audited.
  await expect(
    decide(await admit("discard", nextOrdinal++, zero)),
  ).rejects.toMatchObject({ code: "P0002" });
  await admin.query(
    "update sync_authorization_request set completed_at=clock_timestamp() where completed_at is null",
  );
  expect(
    await decide(await admit("discard", nextOrdinal++, zero), false),
  ).toBeNull();
});

it("requires a failed run for resume and discard, allows one for preview and forbids one for run", async () => {
  const enqueue = (mode: string, failed: string | null) =>
    admin.query(
      "insert into job_request(job,args,trigger,requested_by) values('sync',$1,'manual','caller')",
      [
        {
          sync_name: "customers",
          definition_digest: digest,
          source_run_id: source,
          mode,
          ...(failed ? { failed_run_id: failed } : {}),
        },
      ],
    );
  try {
    for (const [mode, failed] of [
      ["run", invocation],
      ["resume", null],
      ["discard", null],
    ] as const)
      await expect(enqueue(mode, failed)).rejects.toMatchObject({
        code: "23514",
        constraint: "job_request_sync_args_check",
      });
    for (const [mode, failed] of [
      ["run", null],
      ["preview", null],
      ["preview", invocation],
      ["resume", invocation],
      ["discard", invocation],
    ] as const)
      await enqueue(mode, failed);
  } finally {
    await admin.query(
      "delete from job_request where job='sync' and args->>'source_run_id'=$1",
      [source],
    );
  }
});

/** A sync job request taken by run, as the dispatcher records one. */
async function taken(run: string, extra = {}, sync_name = "customers") {
  // Fixture history is restored as migrator, as production recovery does.
  const result = await admin.query<{ id: string }>(
    "insert into job_request(job,args,trigger,requested_by,taken_at,run_id) values('sync',$1,'manual','caller',now(),$2) returning id",
    [
      { sync_name, definition_digest: digest, source_run_id: source, ...extra },
      run,
    ],
  );
  const id = result.rows[0]?.id;
  if (!id) throw new Error("Insert returned no job request");
  return id;
}
async function syncRun(status: string, sync_name = "customers") {
  const id = randomUUID();
  runs.push(id);
  await jobs.query(
    "insert into run(id,job,trigger,git_sha,status) values($1,'sync','manual',$2,$3)",
    [id, sha, status],
  );
  await taken(id, {}, sync_name);
  return id;
}
/** A person's discard caller bound to the invocation, as sync_caller_decide leaves one. */
async function discardCaller(failed: string) {
  const request = await taken(invocation, {
    mode: "discard",
    failed_run_id: failed,
  });
  await admin.query(
    "insert into sync_caller(job_request_id,sync_name,source_run_id,mode,selection,principal_kind,principal_id,via,connection,invocation_run_id,created_at,expires_at) values($1,'customers',$2,'discard','named','person','person_1','cli',$3,$4,now(),now()+interval '10 minutes')",
    [request, source, { kind: "session", id: "session_1" }, invocation],
  );
}
const zero = { rows: 0, bytes: 0, requests: 0, callback_requests: 0 };
const completeRefused = () =>
  admin.query(
    "update sync_authorization_request set completed_at=clock_timestamp() where completed_at is null",
  );

it("grants an invocation naming a failed run only for a failed run of the same sync", async () => {
  await verify();
  const request = await taken(invocation, {
    mode: "resume",
    failed_run_id: randomUUID(),
  });
  const name = (failed: string) =>
    admin.query(
      "update job_request set args=jsonb_set(args,'{failed_run_id}',to_jsonb($2::text)) where id=$1",
      [request, failed],
    );
  for (const failed of [
    await syncRun("failed", "orders"),
    randomUUID(),
    await syncRun("passed"),
  ]) {
    await name(failed);
    await expect(decide(await admit())).rejects.toMatchObject({
      code: "P0002",
    });
    await completeRefused();
  }
  await name(await syncRun("failed"));
  expect(await decide(await admit())).toEqual(expect.any(String));
});

it("refuses a discard grant for a scheduled invocation even with a bound discard caller", async () => {
  await verify();
  await discardCaller(await syncRun("failed"));
  await jobs.query("update run set trigger='schedule' where id=$1", [
    invocation,
  ]);
  await expect(
    decide(await admit("discard", nextOrdinal++, zero)),
  ).rejects.toMatchObject({ code: "P0002" });
  await completeRefused();
  await jobs.query("update run set trigger='manual' where id=$1", [invocation]);
  expect(await decide(await admit("discard", nextOrdinal++, zero))).toEqual(
    expect.any(String),
  );
});

it("audits a discard decision whether it is allowed or denied", async () => {
  await verify();
  await discardCaller(await syncRun("failed"));
  const requests: string[] = [];
  for (const allowed of [true, false]) {
    const request = await admit("discard", nextOrdinal++, zero);
    requests.push(request);
    expect((await decide(request, allowed)) === null).toBe(!allowed);
  }
  const decisions = await admin.query(
    "select decision,status,principal_id,resource_id from audit_event where action='sync_decision' and request_id=any($1::uuid[]) order by id",
    [requests],
  );
  const row = { principal_id: "sync_customers", resource_id: "customers" };
  expect(decisions.rows).toEqual([
    { ...row, decision: "allow", status: "ok" },
    { ...row, decision: "deny", status: "forbidden" },
  ]);
});

it("refuses to consume a discard while a delivery of the same sync is in flight", async () => {
  await readGrant();
  invocation = randomUUID();
  runs.push(invocation);
  await jobs.query(
    "insert into run(id,job,trigger,git_sha,status) values($1,'sync','manual',$2,'running')",
    [invocation, sha],
  );
  await discardCaller(await syncRun("failed"));
  const discard = await decide(await admit("discard", nextOrdinal++, zero));
  await expect(consume(discard)).rejects.toMatchObject({
    code: "55P03",
    message: "Sync busy",
  });
  // Another sync's delivery does not hold this sync's discard.
  await admin.query("update sync_quota set sync_name='orders'");
  await consume(discard);
});
