import { datasetAttributes } from "../../test/project-catalog.js";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  BASE,
  body,
  apiKeys,
  assertion,
  build,
  enrolled,
  from,
  withApiKeys,
  keys,
  type Built,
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
import { createRateLimiter } from "../services/rate-limit.js";
import { createRecordStore } from "../services/record-store.js";
import { endEverything } from "../services/connections.js";
import { apiKeyRuntime } from "../auth/api-keys.js";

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
const makeActions = (
  audit = createAuditLog(auditPool, pool),
  configured = connections,
) =>
  createActionService({
    assistants: "run_at_once",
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
    limiter: createRateLimiter(pool),
    catalog: {
      names: () => ["sales"],
      attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
    },
  });
const makeApp = (
  audit = createAuditLog(auditPool, pool),
  configured = connections,
  auth = built.auth,
) =>
  createApp({
    pool,
    auth,
    apiKeys: apiKeyRuntime(pool),
    logger,
    gitSha: "test",
    actionService: makeActions(audit, configured),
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
    body: JSON.stringify({
      entity_key: key,
      fields: { text },
      press_id: randomUUID(),
    }),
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
it("requires a credential on every route", async () => {
  expect((await from(app, "/api/v1/actions/send_task")).status).toBe(401);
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

/** A new person who may send. */
const sender = () => signIn(built, ["account_manager", "viewer"]);
const sent = async (cookie: string) => {
  const response = await post(randomUUID(), cookie);
  expect(response.status).toBe(202);
  const { send_id: id } = await body(response);
  if (typeof id !== "string") throw new Error("missing send id");
  return id;
};

const senderOf = async (send: string) => {
  const { rows } = await migrator.query<{ requested_by: string }>(
    "select requested_by from action_send where id=$1",
    [send],
  );
  return rows[0]?.requested_by ?? "";
};

it("lets one caller hold 20 waiting sends, and others send meanwhile", async () => {
  const cookie = await sender();
  const ids: string[] = [];
  for (let at = 0; at < 20; at += 1) ids.push(await sent(cookie));
  for (const suffix of ["", "?dry_run=true"]) {
    const refused = await post(randomUUID(), cookie, suffix);
    expect(refused.status).toBe(429);
    expect(await body(refused)).toMatchObject({ error: "rate_limited" });
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
  }
  await sent(await sender());
  // One that left the queue, or whose permission ran out, makes room.
  const [first = "", second = ""] = ids;
  expect((await take(first)).rows[0]?.id).toBe(first);
  await sent(cookie);
  expect((await post(randomUUID(), cookie)).status).toBe(429);
  await migrator.query(
    "update action_send_grant set issued_at=now()-interval '11 minutes',expires_at=now()-interval '1 minute' where send_id=$1",
    [second],
  );
  await sent(cookie);
});

it("counts a send whose handler waits among a caller's 20", async () => {
  const cookie = await sender();
  const ids: string[] = [];
  for (let at = 0; at < 20; at += 1) ids.push(await sent(cookie));
  const set = (status: string, of: string[]) =>
    migrator.query(
      "update action_send set status=$1,waits=1,started_at=now(),wakes_at=now()+interval '1 minute',waits_until=now()+interval '10 minutes' where id=any($2)",
      [status, of],
    );
  // Waiting, woken and in the queue with a grant that ran out, and being run.
  await set("waiting", ids.slice(0, 10));
  await set("pending", ids.slice(10, 15));
  await set("sending", ids.slice(15));
  await migrator.query(
    "update action_send_grant set issued_at=now()-interval '11 minutes',expires_at=now()-interval '1 minute' where send_id=any($1)",
    [ids],
  );
  expect((await post(randomUUID(), cookie)).status).toBe(429);
  await sent(await sender());
});

it("holds the bound when a caller's sends arrive at once", async () => {
  const cookie = await sender();
  const answers = await Promise.all(
    Array.from({ length: 30 }, () => post(randomUUID(), cookie)),
  );
  expect(answers.filter(({ status }) => status === 202)).toHaveLength(20);
  expect(answers.filter(({ status }) => status === 429)).toHaveLength(10);
});

it.each([
  [
    "a suspended person",
    (id: string) =>
      migrator.query(
        'update "user" set banned=true,ban_reason=$2 where id=$1',
        [id, "Test suspension"],
      ),
  ],
  [
    "a person who lost a role they sent with",
    (id: string) =>
      migrator.query(
        "update access_assignment a set roles=array['viewer'],revision=revision+1 from \"user\" u where u.id=$1 and a.email=u.email",
        [id],
      ),
  ],
  [
    "a person who signed out everywhere",
    async (id: string) => {
      const db = await pool.connect();
      try {
        await endEverything(db, id);
      } finally {
        db.release();
      }
    },
  ],
  [
    "a person whose row attributes changed",
    (id: string) =>
      migrator.query(
        'update access_assignment a set attributes=\'{"markets":["SE"]}\',revision=revision+1 from "user" u where u.id=$1 and a.email=u.email',
        [id],
      ),
  ],
  [
    "a person who asked before the upgrade that compares this",
    (id: string) =>
      migrator.query(
        "update action_send_grant g set asked_at=null,caller_attributes=null from action_send s where s.id=g.send_id and s.requested_by=$1",
        [id],
      ),
  ],
  [
    "a person who is gone",
    (id: string) =>
      migrator.query(
        "update action_send set requested_by=$2 where requested_by=$1",
        [id, randomUUID()],
      ),
  ],
])("never sends what %s had waiting", async (_, change) => {
  const send = await sent(await sender());
  await change(await senderOf(send));
  expect((await take(send)).rows[0]?.id).toBeNull();
  const { rows } = await migrator.query(
    "select s.status,s.reason,g.consumed_at from action_send s join action_send_grant g on g.send_id=s.id where s.id=$1",
    [send],
  );
  expect(rows).toEqual([
    { status: "failed", reason: "access_changed", consumed_at: null },
  ]);
});

it("sends for a person who only signed out of the browser", async () => {
  const send = await sent(await sender());
  await migrator.query("delete from session where user_id=$1", [
    await senderOf(send),
  ]);
  expect((await take(send)).rows[0]?.id).toBe(send);
});

it("never sends what a revoked sign-in of mb had waiting, and sends for the others", async () => {
  const person = await senderOf(await sent(await sender()));
  await migrator.query(
    "insert into oauth_client(id,client_id,redirect_uris,created_at,updated_at) select $1,'mb-cli','{}',now(),now() where not exists(select from oauth_client where client_id='mb-cli')",
    [randomUUID()],
  );
  // As authenticate() names a person's sign-in of mb.
  const asked = async (session: string) => {
    const now = Date.now();
    const answer = await makeActions().run(
      {
        kind: "person",
        id: person,
        roles: ["account_manager", "viewer"],
        attributes: {},
        via: "api",
        client_id: "mb-cli",
        sid: session,
        connection: {
          kind: "oauth",
          id: "mb-cli",
          sessionId: session,
          issuedAt: now,
          expiresAt: now + 3_600_000,
        },
      },
      randomUUID(),
      "send_task",
      {
        entity_key: randomUUID(),
        fields: { text: "Follow up" },
        press_id: randomUUID(),
      },
      false,
    );
    if (!("send_id" in answer)) throw new Error("missing send id");
    return String(answer.send_id);
  };
  const revoked = await asked("revoked-session");
  const live = await asked("live-session");
  await pool.query(
    "insert into oauth_revocation(user_id,client_id,session_id) values($1,'mb-cli','revoked-session')",
    [person],
  );
  expect((await take(revoked)).rows[0]?.id).toBeNull();
  expect((await take(live)).rows[0]?.id).toBe(live);
});

it("sends for a service account only while the key it asked with is not revoked", async () => {
  const roles = ["account_manager", "viewer"];
  const askWith = async (account: Built, bearer: string) => {
    const response = await from(
      makeApp(undefined, undefined, account.auth),
      "/api/v1/actions/send_task",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          entity_key: randomUUID(),
          fields: { text: "Follow up" },
          press_id: randomUUID(),
        }),
      },
    );
    expect(response.status).toBe(202);
    return String((await body(response)).send_id);
  };

  const account = await withApiKeys({ roles });
  const [first, second] = [await account.make(), await account.make()];
  const ended = await askWith(account.built, first.key);
  const kept = await askWith(account.built, second.key);
  const revoked = await apiKeys(
    account.built,
    account.cookie,
    account.name,
    "DELETE",
    undefined,
    first.id,
  );
  expect(revoked.status).toBe(200);
  expect((await take(ended)).rows[0]?.id).toBeNull();
  expect((await take(kept)).rows[0]?.id).toBe(kept);

  const signer = await enrolled({ roles });
  const issued = await body(
    await signer.token(assertion(signer.name, signer.pair)),
  );
  const bearer = String(issued.access_token);
  const sentFirst = await askWith(signer.built, bearer);
  const waiting = await askWith(signer.built, bearer);
  expect((await take(sentFirst)).rows[0]?.id).toBe(sentFirst);
  const removed = await keys(
    signer.built,
    signer.cookie,
    signer.name,
    "DELETE",
    undefined,
    signer.pair.kid,
  );
  expect(removed.status).toBe(200);
  expect((await take(waiting)).rows[0]?.id).toBeNull();
});

it("sends for a person who gained a role meanwhile", async () => {
  const send = await sent(await sender());
  await migrator.query(
    "update access_assignment a set roles=array['account_manager','viewer','finance_viewer'],revision=revision+1 from \"user\" u where u.id=$1 and a.email=u.email",
    [await senderOf(send)],
  );
  expect((await take(send)).rows[0]?.id).toBe(send);
});

it("runs 120 actions a minute for a caller and audits the first refusal", async () => {
  const cookie = await sender();
  const id = await senderOf(await sent(cookie));
  // This minute's and the next one's, in case the minute turns meanwhile.
  await migrator.query(
    "insert into query_rate(principal_kind,principal_id,window_start,count,bucket) select 'person',$1,date_trunc('minute',now())+n*interval '1 minute',119,'action' from generate_series(0,1) n on conflict (bucket,principal_kind,principal_id,window_start) do update set count=119",
    [id],
  );
  await sent(cookie);
  for (let at = 0; at < 2; at += 1) {
    const key = randomUUID();
    const refused = await post(key, cookie);
    expect(refused.status).toBe(429);
    expect(await body(refused)).toMatchObject({ error: "rate_limited" });
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(
      (
        await migrator.query("select id from action_send where entity_key=$1", [
          key,
        ])
      ).rows,
    ).toEqual([]);
  }
  // What they may do is counted with what they do.
  const limits = await from(app, "/api/v1/actions/send_task", {
    headers: { cookie },
  });
  expect(limits.status).toBe(429);
  const { rows } = await migrator.query<{ count: number }>(
    "select count(*)::int as count from audit_event where principal_id=$1 and resource_kind='action' and decision='deny' and status='rate_limited'",
    [id],
  );
  expect(rows[0]?.count).toBe(1);
  await sent(await sender());
});
