import { datasetAttributes } from "../../test/project-catalog.js";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  BASE,
  body,
  build,
  from,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { syncDatabase } from "../../test/sync-database.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import { createAuthorizer } from "../access/authorize.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createActionService } from "../services/actions.js";
import { createRecordStore } from "../services/record-store.js";

const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const database = syncDatabase();
const consumer = database.consumer;
const authorizer = createAuthorizer(cerbosUrl());
const actions = [
  {
    name: "send_task",
    label: "Send task",
    entity: "partners.partner",
    target: { connection: "crm", operation: "create_task" },
    roles: ["account_manager"],
    fields: [
      { name: "text", type: "text" as const, required: true, max: 20000 },
    ],
  },
];
const connections = [
  {
    name: "crm",
    kind: "http" as const,
    origin: "https://crm.example.test",
    secret_names: ["CONNECTION__CRM__TOKEN"],
    allow: [
      { operation: "create_task", method: "POST" as const, path: "/tasks" },
    ],
  },
];
const built = build([]);
const makeApp = (
  audit = createAuditLog(auditPool, pool),
  configured = connections,
) =>
  createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: "test",
    actionService: createActionService({
      pool,
      logger,
      authorizer,
      audit,
      actions,
      connections: configured,
      recordTypes: [],
      records: createRecordStore(pool, authorizer, {
        actions,
        record_types: [],
      }),
      catalog: {
        names: () => ["sales"],
        attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
      },
    }),
  });
const app = makeApp();
let writer: string;
const post = (
  key = randomUUID(),
  cookie = writer,
  suffix = "",
  target = app,
  text: string | number = "Follow up",
) =>
  from(target, `/api/v1/actions/send_task${suffix}`, {
    method: "POST",
    headers: { origin: BASE, cookie, "content-type": "application/json" },
    body: JSON.stringify({ entity_key: key, fields: { text } }),
  });
const get = (id: string, cookie = writer) =>
  from(app, `/api/v1/actions/sends/${id}`, { headers: { cookie } });
const queued = async () => {
  const response = await post();
  expect(response.status).toBe(202);
  const result = await body(response);
  const id = result.send_id;
  if (typeof id !== "string") throw new Error("missing send id");
  return id;
};
const take = async (id: string) =>
  consumer.query<{ id: string | null }>(
    "select * from public.action_send_take($1,'crm','create_task',(select body_digest from public.action_send_pending where id=$1),(select operation_digest from public.action_send_pending where id=$1))",
    [id],
  );
beforeAll(async () => {
  await database.start();
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,datasets) values ('dimension:partners.partner','dimension','semantic','partner',ARRAY['sales']) on conflict(id) do update set datasets=excluded.datasets",
  );
  writer = await signIn(built, ["account_manager", "viewer"]);
});
afterAll(async () => {
  await migrator.query("delete from action_send_grant");
  await migrator.query("delete from action_send");
  await Promise.all([auditPool.end(), database.stop()]);
});
it("requires a credential on both routes", async () => {
  expect((await post(randomUUID(), "")).status).toBe(401);
  expect((await get(randomUUID(), "")).status).toBe(401);
});
it("answers a hidden action like a missing action without enqueuing", async () => {
  const key = randomUUID();
  const cookie = await signIn(built, ["viewer"]);
  const response = await post(key, cookie);
  const absent = await from(app, "/api/v1/actions/missing", {
    method: "POST",
    headers: { origin: BASE, cookie },
    body: "{}",
  });
  expect(response.status).toBe(404);
  expect(await body(response)).toEqual(await body(absent));
  expect(
    (
      await migrator.query("select id from action_send where entity_key=$1", [
        key,
      ])
    ).rows,
  ).toEqual([]);
});
it("refuses an undeclared operation like a missing action", async () => {
  expect(
    (await post(randomUUID(), writer, "", makeApp(undefined, []))).status,
  ).toBe(404);
});
it("fails closed on audit failure with neither send nor grant", async () => {
  const key = randomUUID();
  const dead = new pg.Pool({ connectionString: roleUrl("audit_writer") });
  await dead.end();
  expect(
    (await post(key, writer, "", makeApp(createAuditLog(dead, pool)))).status,
  ).toBe(503);
  expect(
    (
      await migrator.query("select id from action_send where entity_key=$1", [
        key,
      ])
    ).rows,
  ).toEqual([]);
  // Refuse the audit INSERT inside enqueue too, after the initial decision succeeded.
  await migrator.query(
    "create function public.refuse_action_queue_audit() returns trigger language plpgsql as $$ begin if new.status='pending' and new.resource_kind='action' then raise exception 'audit refused'; end if; return new; end $$",
  );
  await migrator.query(
    "create trigger refuse_action_queue_audit before insert on audit_event for each row execute function public.refuse_action_queue_audit()",
  );
  try {
    const before = await migrator.query(
      "select count(*)::int as count from action_send_grant",
    );
    expect((await post(key)).status).toBe(503);
    expect(
      (
        await migrator.query("select id from action_send where entity_key=$1", [
          key,
        ])
      ).rows,
    ).toEqual([]);
    expect(
      (
        await migrator.query(
          "select count(*)::int as count from action_send_grant",
        )
      ).rows,
    ).toEqual(before.rows);
  } finally {
    await migrator.query(
      "drop trigger refuse_action_queue_audit on audit_event",
    );
    await migrator.query("drop function public.refuse_action_queue_audit()");
  }
});
it("denies direct writes by API and consumer roles", async () => {
  for (const client of [pool, consumer]) {
    await expect(
      client.query("insert into action_send(id) values ($1)", [randomUUID()]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      client.query("insert into action_send_grant(send_id) values ($1)", [
        randomUUID(),
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      client.query(
        "update action_send_grant set expires_at=now()+interval '1 day'",
      ),
    ).rejects.toMatchObject({ code: "42501" });
  }
  await expect(
    pool.query(
      "select public.action_send_take($1,'crm','create_task','x','x')",
      [randomUUID()],
    ),
  ).rejects.toMatchObject({ code: "42501" });
});
it("binds a grant to its operation and body and consumes it once", async () => {
  const id = await queued();
  const digest = (
    await migrator.query<{ body_digest: string }>(
      "select body_digest from action_send where id=$1",
      [id],
    )
  ).rows[0]?.body_digest;
  for (const [connection, operation, bodyDigest] of [
    ["other", "create_task", digest],
    ["crm", "delete_task", digest],
    ["crm", "create_task", "0".repeat(64)],
  ]) {
    const result = await consumer.query<{ id: string | null }>(
      "select (public.action_send_take($1,$2,$3,$4,(select operation_digest from public.action_send_pending where id=$1))).id",
      [id, connection, operation, bodyDigest],
    );
    expect(result.rows[0]?.id).toBeNull();
  }
  const results = await Promise.all([take(id), take(id)]);
  expect(
    results.flatMap((result) => result.rows).filter((row) => row.id === id),
  ).toHaveLength(1);
  await consumer.query("select public.action_send_finish($1,'done',null)", [
    id,
  ]);
  expect(await body(await get(id))).toMatchObject({
    send_id: id,
    status: "done",
    reason: null,
  });
  await expect(
    consumer.query(
      "select public.action_send_finish($1,'failed','sender_failed')",
      [id],
    ),
  ).rejects.toMatchObject({ code: "P0002" });
});
it("never consumes an expired grant and records why it failed", async () => {
  const id = await queued();
  await migrator.query(
    "update action_send_grant set issued_at=now()-interval '11 minutes',expires_at=now()-interval '1 minute' where send_id=$1",
    [id],
  );
  expect((await take(id)).rows[0]?.id).toBeNull();
  expect(await body(await get(id))).toMatchObject({
    status: "failed",
    reason: "grant_expired",
  });
  expect(
    (
      await migrator.query<{ consumed_at: Date | null }>(
        "select consumed_at from action_send_grant where send_id=$1",
        [id],
      )
    ).rows[0]?.consumed_at,
  ).toBeNull();
});
it("returns status only to a requester or admin who can still run the action", async () => {
  const id = await queued();
  for (const roles of [["account_manager", "viewer"], ["admin"]]) {
    const cookie = await signIn(built, roles);
    const hidden = await get(id, cookie);
    expect(hidden.status).toBe(404);
    expect(await body(hidden)).toEqual(
      await body(await get(randomUUID(), cookie)),
    );
  }
  expect((await get(id)).status).toBe(200);
  const admin = await signIn(built, ["admin", "account_manager"]);
  expect((await get(id, admin)).status).toBe(200);
});
it("audits dry runs without creating sends or grants", async () => {
  const key = randomUUID();
  const before = await migrator.query(
    "select count(*)::int as count from action_send_grant",
  );
  expect(await body(await post(key, writer, "?dry_run=true"))).toMatchObject({
    status: "dry_run",
  });
  expect(
    (
      await migrator.query("select id from action_send where entity_key=$1", [
        key,
      ])
    ).rows,
  ).toEqual([]);
  expect(
    (
      await migrator.query(
        "select count(*)::int as count from action_send_grant",
      )
    ).rows,
  ).toEqual(before.rows);
});

it("enforces the database body bound on real writes and dry runs", async () => {
  for (const suffix of ["", "?dry_run=true"]) {
    const key = randomUUID();
    const response = await post(key, writer, suffix, app, "é".repeat(17000));
    expect(response.status).toBe(400);
    expect(await body(response)).toMatchObject({
      error: "invalid_body",
      field: "body",
    });
    expect(
      (
        await migrator.query("select id from action_send where entity_key=$1", [
          key,
        ])
      ).rows,
    ).toEqual([]);
  }
});

it.each([3, "x".repeat(20001)])(
  "checks declared field types and limits in Postgres",
  async (text) => {
    for (const suffix of ["", "?dry_run=true"]) {
      const key = randomUUID();
      const response = await post(key, writer, suffix, app, text);
      expect(response.status).toBe(400);
      expect(await body(response)).toMatchObject({
        error:
          typeof text === "number"
            ? "records.field_type"
            : "records.field_too_long",
        field: "text",
      });
      expect(
        (
          await migrator.query(
            "select id from action_send where entity_key=$1",
            [key],
          )
        ).rows,
      ).toEqual([]);
    }
  },
);

it("refuses a deployment binding change before consuming the grant", async () => {
  const id = await queued();
  const changed = await consumer.query<{ id: string | null }>(
    "select (public.action_send_take($1,'crm','create_task',(select body_digest from public.action_send_pending where id=$1),$2)).id",
    [id, "0".repeat(64)],
  );
  expect(changed.rows[0]?.id).toBeNull();
  const grant = await migrator.query<{ consumed_at: Date | null }>(
    "select consumed_at from action_send_grant where send_id=$1",
    [id],
  );
  expect(grant.rows[0]?.consumed_at).toBeNull();
  const pending = await consumer.query<{ body: string }>(
    "select body from action_send_pending where id=$1",
    [id],
  );
  expect(JSON.parse(pending.rows[0]?.body ?? "null")).toMatchObject({
    action: "send_task",
  });
  expect((await take(id)).rows[0]?.id).toBe(id);
});
