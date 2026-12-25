/**
 * What was sent: everybody reads their own list, an administrator reads
 * everyone's, and the key of a row reaches nobody who may not see it now.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { noLimit } from "../../test/no-limit.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { publishRecordRowPolicy } from "../../test/records.js";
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
import { createAuthorizer } from "../access/authorize.js";
import type { CatalogAction } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createApp } from "../app.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createActionEffects } from "./action-effects.js";
import { CHANGED_ROW, HIDDEN_ROW, UNREAD_ROW } from "./action-sent.js";
import { createActionService } from "./actions.js";
import type { QueryService } from "./query.js";
import { createRateLimiter, type RateLimiter } from "./rate-limit.js";
import { createRecordStore } from "./record-store.js";
import { ServiceError } from "./service-error.js";

const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const database = syncDatabase();
const consumer = database.consumer;
const authorizer = createAuthorizer(cerbosUrl());
const DIGEST = "d".repeat(64);
const KEY = "p-4711";
const TYPED = "Call them about the rent";
const SAID = "The desk took it over from Kim";

const base = { roles: ["account_manager"], fields: [] };
const actions: CatalogAction[] = [
  {
    ...base,
    name: "send_task",
    label: "Send a task",
    entity: "tenants.tenant_id",
    fields: [{ name: "text", type: "text", required: true, max: 100 }],
    target: { connection: "crm", operation: "create_task" },
    done: "Task sent",
  },
  {
    ...base,
    name: "move_tenant",
    label: "Move a tenant",
    entity: "tenants.tenant_id",
    target: { connection: "crm", handler: "move_tenant" },
    uses: ["crm.create_task"],
    handler_digest: "a".repeat(64),
    limits: {
      timeout_seconds: 600,
      calls: 100,
      call_seconds: 15,
      request_bytes: 32768,
    },
  },
  {
    ...base,
    name: "open_desk",
    label: "Open a desk",
    does: "create",
    starts_from: "nothing",
    target: { connection: "crm", operation: "create_task" },
  },
];
const connections = [
  {
    name: "crm",
    kind: "http" as const,
    origin: "https://crm.example.com",
    secret_names: ["CONNECTION__CRM__TOKEN"],
    allow: [
      { operation: "create_task", method: "POST" as const, path: "/tasks" },
    ],
  },
];

/** The rows the row rule lets anybody see now, and whether they can be read. */
const visible = new Set<string>();
let unread = false;
/** What the rows are called, and how the reads of that go. */
const called = new Map<string, string>();
let naming: "clear" | "masked" | "denied" | "away" = "clear";
const namesAsked: (readonly string[])[] = [];
const named = (keys: readonly string[]) => {
  namesAsked.push(keys);
  if (naming === "away") return Promise.reject(new Error("the engine is away"));
  if (naming === "denied")
    return Promise.reject(
      new ServiceError(403, "masked_field_denied", "It is withheld."),
    );
  const mask = naming === "masked";
  return Promise.resolve({
    has_more: false,
    next_cursor: null,
    columns: [
      { name: "row_key", semantic_type: "text" },
      { name: "c0", semantic_type: "text" },
    ],
    masked_fields: mask ? [{ field: "c0", tag: "pii", mask: "sha256" }] : [],
    result: {
      fields: ["row_key", "c0"],
      records: keys.flatMap((key) => {
        const name = called.get(key);
        return name === undefined ? [] : [[key, mask ? "h4sh" : name]];
      }),
    },
  });
};
const queryDataset = (
  _: Principal,
  {
    aql,
    input,
  }: { aql: string; input: { filters: { values: readonly string[] }[] } },
) =>
  aql.includes("c0:")
    ? named(input.filters[0]?.values ?? [])
    : unread
      ? Promise.reject(new Error("the engine is away"))
      : Promise.resolve({
          has_more: false,
          next_cursor: null,
          result: {
            fields: ["entity_key"],
            records: (input.filters[0]?.values ?? [])
              .filter((key) => visible.has(key))
              .map((key) => [key]),
          },
        });
const serviceOf = (
  declared: CatalogAction[],
  by = authorizer,
  limiter: Pick<RateLimiter, "take"> = noLimit,
) =>
  createActionService({
    assistants: "run_at_once",
    pool,
    logger,
    authorizer: by,
    audit: createAuditLog(auditPool, pool),
    actions: declared,
    connections,
    recordTypes: [],
    records: createRecordStore(pool, by, {
      actions: declared,
      record_types: [],
    }),
    limiter,
    queries: { queryDataset } as unknown as Pick<
      QueryService,
      "queryDataset" | "metricReading"
    >,
    catalog: {
      names: () => ["sales"],
      attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
      semanticSourceDigest: DIGEST,
      rowRules: () => [{ field: "tenants.country", attribute: "markets" }],
    },
  });
const built = build([]);
const appOf = (
  declared: CatalogAction[],
  by = authorizer,
  limiter?: Pick<RateLimiter, "take">,
) =>
  createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: "test",
    actionService: serviceOf(declared, by, limiter),
  });
const app = appOf(actions);
const keepEffects = createActionEffects({
  actions,
  connections,
  pool,
  logger,
});

const somebody = (...roles: string[]) =>
  signIn(built, ["account_manager", "viewer", ...roles], { markets: ["DK"] });
async function send(cookie: string, name = "send_task", key: string = KEY) {
  const answer = await body(
    await from(app, `/api/v1/actions/${name}`, {
      method: "POST",
      headers: { origin: BASE, cookie, "content-type": "application/json" },
      body: JSON.stringify({
        ...(name !== "open_desk" && { entity_key: key }),
        fields: name === "send_task" ? { text: TYPED } : {},
        press_id: randomUUID(),
      }),
    }),
  );
  expect(answer).toMatchObject({ status: "pending" });
  return String(answer.send_id);
}
/** The sender's part: it takes the send and ends it, with what it wrote down. */
async function end(
  id: string,
  status: "done" | "failed",
  reason: string | null,
  calls: { status: number | null; started?: boolean }[],
) {
  await consumer.query(
    "select public.action_send_take(p.id,p.connection,p.operation,p.body_digest,p.operation_digest) from public.action_send_pending p where p.id=$1",
    [id],
  );
  await consumer.query(
    "select public.action_send_finish($1,$2,$3,null::jsonb,$4::jsonb)",
    [
      id,
      status,
      reason,
      JSON.stringify({
        status,
        cause: null,
        message: SAID,
        error: null,
        calls: calls.map((call) => ({
          operation: "crm.create_task",
          ms: 12,
          write: true,
          started: true,
          ...call,
        })),
      }),
    ],
  );
}
const aDayLater = async () => {
  await migrator.query(
    "update action_send_result set kept_at=now()-interval '25 hours'",
  );
  await consumer.query("select public.action_send_recover()");
};

type Line = {
  send_id: string;
  on: { label: string; visible: boolean } | null;
  opens: boolean;
  [field: string]: unknown;
};
async function list(cookie: string, query = "", on = app) {
  const response = await from(on, `/api/v1/action-sends${query}`, {
    headers: { cookie },
  });
  const answer = await body(response);
  const { rows: audit } = await migrator.query(
    "select action,resource_id,decision,status,rows::int,reason from audit_event where request_id=$1 and resource_kind='action'",
    [response.headers.get("x-request-id")],
  );
  return {
    status: response.status,
    answer,
    text: JSON.stringify(answer),
    sends: (answer.sends ?? []) as Line[],
    next: answer.next_cursor as string | null,
    audit,
  };
}
const statusOf = async (cookie: string, id: string) =>
  body(await from(app, `/api/v1/actions/sends/${id}`, { headers: { cookie } }));

let unpublish: () => Promise<void>;
beforeAll(async () => {
  await database.start();
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,datasets,attrs) values
       ('model:tenants','model','semantic','tenants',array['sales'],'{}'),
       ('dimension:tenants.tenant_id','dimension','semantic','tenant_id',array['sales'],'{"primary_key":true}')
     on conflict(id) do update set datasets=excluded.datasets,attrs=excluded.attrs`,
  );
  await migrator.query(
    "insert into catalog_edge(child_id,parent_id,level,edge_type) values('dimension:tenants.tenant_id','model:tenants','column','contains') on conflict do nothing",
  );
  unpublish = await publishRecordRowPolicy(migrator, "sales", DIGEST);
}, 180_000);
const clear = async () => {
  await migrator.query("delete from action_send_result");
  await migrator.query("delete from action_send_grant");
  await migrator.query("delete from action_send");
};
beforeEach(async () => {
  await clear();
  visible.clear();
  for (const key of [KEY, "p-1", "p-2"]) visible.add(key);
  unread = false;
  called.clear();
  called.set(KEY, "Ada Example").set("p-1", "Bo Example");
  naming = "clear";
  namesAsked.length = 0;
});
afterEach(async () => {
  await migrator.query(
    `update catalog_node set attrs='{"primary_key":true}' where id='dimension:tenants.tenant_id'`,
  );
});
afterAll(async () => {
  await clear();
  await unpublish();
  await migrator.query(
    "delete from catalog_edge where parent_id='model:tenants'",
  );
  await migrator.query(
    "delete from catalog_node where id in ('model:tenants','dimension:tenants.tenant_id')",
  );
  await Promise.all([auditPool.end(), database.stop()]);
});

it("lists a person's own sends, and never another person's", async () => {
  const [cookie, other] = [await somebody(), await somebody()];
  const id = await send(cookie);
  const theirs = await send(other, "send_task", "p-1");
  const { answer, sends, text, audit } = await list(cookie);
  expect(answer.next_cursor).toBeNull();
  expect(sends).toEqual([
    expect.objectContaining({
      send_id: id,
      action: "send_task",
      label: "Send a task",
      on: { label: `Tenant ${KEY}`, visible: true },
      status: "pending",
      effect: null,
      when_done: { title: "Task sent", confirmed: true },
      opens: true,
    }),
  ]);
  expect(sends[0]).not.toHaveProperty("who");
  expect(text).not.toContain(theirs);
  expect(text).not.toContain("p-1");
  // What was typed is in no list.
  expect(text).not.toContain(TYPED);
  expect(audit).toEqual([
    {
      action: "status",
      resource_id: "sent:mine",
      decision: "allow",
      status: "ok",
      rows: 1,
      reason: null,
    },
  ]);
});

it("says of one send that it could not be decided, and still tells the others", async () => {
  const cookie = await somebody();
  const [good, bad] = [await send(cookie), await send(cookie, "move_tenant")];
  const broken = appOf(actions, {
    ...authorizer,
    authorize: (principal, action, resources, options) =>
      resources.some(({ id }) => id === "move_tenant")
        ? Promise.reject(new Error("no answer"))
        : authorizer.authorize(principal, action, resources, options),
  });

  const { status, sends, audit } = await list(cookie, "", broken);

  expect(status).toBe(200);
  expect(sends).toHaveLength(2);
  expect(sends).toContainEqual(
    expect.objectContaining({ send_id: good, opens: true }),
  );
  expect(sends).toContainEqual(
    expect.objectContaining({
      send_id: bad,
      on: { label: UNREAD_ROW, visible: false, unnamed: "unread" },
      opens: false,
    }),
  );
  expect(audit).toEqual([
    expect.objectContaining({
      decision: "allow",
      status: "ok",
      rows: 2,
      reason: "1 could not be decided",
    }),
  ]);
});

it("refuses everyone's sends to whoever is no administrator, and records it", async () => {
  await send(await somebody());
  const { status, answer, text, audit } = await list(
    await somebody(),
    "?everyone=true",
  );
  expect(status).toBe(403);
  expect(answer).toMatchObject({ error: "forbidden", field: "everyone" });
  expect(text).not.toContain(KEY);
  expect(audit).toEqual([
    expect.objectContaining({
      resource_id: "sent:everyone",
      decision: "deny",
      status: "forbidden",
    }),
  ]);
  expect((await from(app, "/api/v1/action-sends?everyone=true")).status).toBe(
    401,
  );
});

it("refuses everyone's sends to a service account and another client, whatever roles they hold", async () => {
  const service = serviceOf(actions);
  const asked = { everyone: true, limit: 25 };
  const account: Principal = {
    kind: "service_account",
    id: "reporting",
    roles: ["admin", "account_manager"],
    attributes: {},
    via: "api",
    client_id: null,
  };
  const now = Date.now();
  const client: Principal = {
    ...account,
    kind: "person",
    client_id: "a-connector",
    connection: {
      kind: "oauth",
      id: "a-connector",
      sessionId: null,
      issuedAt: now,
      expiresAt: now + 60_000,
    },
  };
  for (const principal of [account, client])
    await expect(
      service.sent(principal, randomUUID(), asked),
    ).rejects.toMatchObject({ status: 403 });
});

it("refuses everyone's sends to an administrator whose policy denies the audit log", async () => {
  await send(await somebody());
  const policy = startCerbosPolicy({
    "admin.yaml": `
    - actions: [read_audit]
      effect: EFFECT_DENY
      roles: [admin]
`,
  });
  try {
    const admin = await somebody("admin");
    const denied = appOf(actions, createAuthorizer(policy.url));
    const { status, answer, text, audit } = await list(
      admin,
      "?everyone=true",
      denied,
    );
    expect(status).toBe(403);
    expect(answer).toMatchObject({ error: "forbidden", field: "everyone" });
    expect(text).not.toContain(KEY);
    expect(audit).toEqual([
      expect.objectContaining({
        resource_id: "sent:everyone",
        decision: "deny",
        status: "forbidden",
      }),
    ]);
    // Their own list needs no such right.
    expect((await list(admin, "", denied)).status).toBe(200);
  } finally {
    policy.close();
  }
});

it("shows an administrator everyone's sends with who sent each, and no words of a handler", async () => {
  const cookie = await somebody();
  const id = await send(cookie, "move_tenant");
  await end(id, "done", null, [{ status: 201 }]);
  await migrator.query(
    `update "user" u set name='Robin Example' from action_send s where s.id=$1 and u.id=s.requested_by`,
    [id],
  );
  const admin = await somebody("admin");
  const own = await send(admin, "open_desk");
  const everyone = await list(admin, "?everyone=true");
  expect(everyone.sends).toEqual([
    expect.objectContaining({ send_id: own, on: null, opens: true }),
    expect.objectContaining({
      send_id: id,
      who: { kind: "person", name: "Robin Example" },
      status: "done",
      effect: "all",
      on: { label: `Tenant ${KEY}`, visible: true },
    }),
  ]);
  expect(everyone.text).not.toContain(SAID);
  expect(everyone.audit).toEqual([
    expect.objectContaining({
      resource_id: "sent:everyone",
      decision: "allow",
    }),
  ]);
  // Their own list holds their own alone.
  expect((await list(admin)).sends.map((each) => each.send_id)).toEqual([own]);
  // Whoever asked reads the sentence, for a day.
  expect((await list(cookie)).sends[0]).toMatchObject({ message: SAID });
  await aDayLater();
  expect((await list(cookie)).text).not.toContain(SAID);
});

it("names no row that the person can no longer see, in any field", async () => {
  const cookie = await somebody();
  const admin = await somebody("admin");
  const id = await send(cookie);
  const still = await send(cookie, "send_task", "p-1");
  await end(id, "failed", "destination_refused", [{ status: 422 }]);
  visible.delete(KEY);
  for (const [who, query] of [
    [cookie, ""],
    [admin, "?everyone=true"],
  ] as const) {
    const { sends, text } = await list(who, query);
    expect(sends).toEqual([
      expect.objectContaining({
        send_id: still,
        on: { label: "Tenant p-1", visible: true },
        opens: true,
      }),
      expect.objectContaining({
        send_id: id,
        on: { label: HIDDEN_ROW, visible: false, unnamed: "hidden" },
        effect: "none",
        opens: false,
      }),
    ]);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(SAID);
    // The line says what the status does: it opens for nobody it hides from.
    expect(await statusOf(who, id)).toMatchObject({
      error: "action_not_found",
    });
  }
});

it("names no row of an action that is gone or no longer the person's", async () => {
  const cookie = await somebody();
  const id = await send(cookie);
  // Nobody can tell what it did, so its advice says where to look.
  await end(id, "failed", "sender_failed", [{ status: null }]);
  // Whoever may run it is told the service by name.
  const [offered] = (await list(cookie)).sends;
  expect(offered?.advice).toBe("Check Crm before you do it again.");
  const others = actions.map((action) => ({ ...action, roles: ["buyer"] }));
  // What it calls, or the row it starts from, is not what the send was for.
  const changed = (more: Partial<CatalogAction>) =>
    actions.map((action) =>
      action.name === "send_task" ? { ...action, ...more } : action,
    );
  for (const [declared, label, unnamed] of [
    [[], CHANGED_ROW, "changed"],
    [
      changed({ target: { connection: "crm", operation: "close_task" } }),
      CHANGED_ROW,
      "changed",
    ],
    [changed({ entity: "tenants.contract_id" }), CHANGED_ROW, "changed"],
    // This action is as it was, and the person is refused it.
    [others, HIDDEN_ROW, "hidden"],
  ] as const) {
    const { sends, text } = await list(cookie, "", appOf([...declared]));
    expect(sends).toEqual([
      expect.objectContaining({
        on: { label, visible: false, unnamed },
        opens: false,
        // Who may not run it is not told what it calls.
        advice: "Check the service before you do it again.",
      }),
    ]);
    expect(text).not.toContain(KEY);
  }
});

it("holds back the key of a row whose key column is masked for the person", async () => {
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, description, attrs)
     values ('policy_tag:pii', 'policy_tag', 'semantic', 'pii', 'Identifies a person.',
       jsonb_build_object('name', 'pii', 'description', 'Identifies a person.',
         'applies_when', 'At the source.', 'examples', '["email"]'::jsonb,
         'not_examples', '[]'::jsonb, 'owner', null, 'mask', 'sha256',
         'aggregates', 'count_only'))
     on conflict (id) do update set attrs = excluded.attrs`,
  );
  const cookie = await somebody();
  const id = await send(cookie);
  await migrator.query(
    `update catalog_node set attrs='{"primary_key":true,"policy_tags":["pii"]}' where id='dimension:tenants.tenant_id'`,
  );
  const { sends, text } = await list(cookie);
  expect(sends).toEqual([
    expect.objectContaining({
      send_id: id,
      on: { label: HIDDEN_ROW, visible: false, unnamed: "hidden" },
      opens: true,
    }),
  ]);
  expect(text).not.toContain(KEY);
});

it("says that a row could not be checked, and still lists the send", async () => {
  const cookie = await somebody();
  await send(cookie);
  unread = true;
  const { status, sends, text, audit } = await list(cookie);
  expect(status).toBe(200);
  expect(audit).toEqual([
    expect.objectContaining({ rows: 1, reason: "1 could not be decided" }),
  ]);
  expect(sends).toEqual([
    expect.objectContaining({
      on: { label: UNREAD_ROW, visible: false, unnamed: "unread" },
      opens: false,
    }),
  ]);
  expect(text).not.toContain(KEY);
});

it("keeps what a send did, so it reads the same once its calls are gone", async () => {
  const cookie = await somebody();
  const [part, none, unkept] = [
    await send(cookie, "move_tenant"),
    await send(cookie, "move_tenant"),
    await send(cookie, "move_tenant"),
  ];
  await end(part, "failed", "sender_failed", [
    { status: 201 },
    { status: null },
  ]);
  await end(none, "failed", "destination_unavailable", [
    { status: null, started: false },
  ]);
  await keepEffects();
  await end(unkept, "failed", "destination_unavailable", [
    { status: null, started: false },
  ]);
  await aDayLater();
  const { sends } = await list(cookie);
  expect(sends.map(({ send_id, effect }) => [send_id, effect])).toEqual([
    [unkept, "unknown"],
    [none, "none"],
    [part, "part"],
  ]);
  for (const { send_id, effect, advice } of sends)
    expect(await statusOf(cookie, send_id)).toMatchObject({ effect, advice });
  // The next round keeps that nobody can tell, and changes nothing it kept.
  await keepEffects();
  const { rows } = await migrator.query(
    "select id,effect from action_send order by requested_at",
  );
  expect(rows).toEqual([
    { id: part, effect: "part" },
    { id: none, effect: "none" },
    { id: unkept, effect: "unknown" },
  ]);
});

/** As many more sends like this one, each ended a second before the next. */
const copies = (id: string, many: number, ended: string) =>
  migrator.query(
    `insert into action_send
       select (jsonb_populate_record(s,jsonb_build_object('id',gen_random_uuid(),'press_id',null,
         'requested_at',now()-$3::interval-interval '1 hour','started_at',now()-$3::interval-interval '1 hour',
         'finished_at',now()-$3::interval-n*interval '1 second'))).*
       from action_send s,generate_series(1,$2::int) n where s.id=$1`,
    [id, many, ended],
  );
const effectOf = async (id: string) =>
  (
    await migrator.query<{ effect: string | null }>(
      "select effect from action_send where id=$1",
      [id],
    )
  ).rows[0]?.effect;
const effects = (through: Pick<pg.Pool, "query"> = pool) =>
  createActionEffects({ actions, connections, pool: through, logger });

it("judges a new send at once, however many were done a day ago with no record left", async () => {
  const cookie = await somebody();
  const old = await send(cookie, "move_tenant");
  await end(old, "done", null, [{ status: 201 }]);
  await copies(old, 250, "25 hours");
  const fresh = await send(cookie, "move_tenant");
  await end(fresh, "done", null, [{ status: 201 }]);
  await effects()();
  expect(await effectOf(fresh)).toBe("all");
  const { rows } = await migrator.query(
    "select count(*)::int as left from action_send where effect is null",
  );
  expect(rows).toEqual([{ left: 250 }]);
});

it("reads one page a round, past sends of today that get no effect", async () => {
  const cookie = await somebody();
  const lost = await send(cookie, "move_tenant");
  await end(lost, "done", null, [{ status: 201 }]);
  await copies(lost, 250, "1 hour");
  let asked = 0;
  const keep = effects({
    query: ((text: string, values: unknown[]) => {
      asked += 1;
      return pool.query(text, values);
    }) as typeof pool.query,
  });
  await keep();
  expect(asked).toBe(1);
  expect(await effectOf(lost)).toBeNull();
  await keep();
  expect(await effectOf(lost)).toBe("all");
});

it("keeps the others when one effect cannot be kept, and asks for that one again", async () => {
  const cookie = await somebody();
  const [bad, good] = [await send(cookie), await send(cookie)];
  for (const id of [bad, good]) await end(id, "done", null, [{ status: 201 }]);
  let fails = true;
  const keep = effects({
    query: ((text: string, values: unknown[]) =>
      fails && values[0] === bad
        ? Promise.reject(new Error("the row is locked"))
        : pool.query(text, values)) as typeof pool.query,
  });
  await keep();
  expect([await effectOf(bad), await effectOf(good)]).toEqual([null, "all"]);
  fails = false;
  await keep();
  expect(await effectOf(bad)).toBe("all");
});

it("holds an effect in the database to how the send ended", async () => {
  const cookie = await somebody();
  const [waits, done, lost] = [
    await send(cookie),
    await send(cookie),
    await send(cookie),
  ];
  await end(done, "done", null, [{ status: 201 }]);
  await end(lost, "failed", "sender_failed", [{ status: null }]);
  const keep = (id: string, effect: string) =>
    pool.query("select public.action_send_keep_effect($1,$2)", [id, effect]);
  for (const [id, effect] of [
    [done, "none"],
    [lost, "none"],
    [lost, "all"],
    [lost, "some"],
  ] as const)
    await expect(keep(id, effect)).rejects.toMatchObject({
      code: "23514",
      constraint: "action_send_effect_check",
    });
  await keep(waits, "all");
  await keep(done, "all");
  await keep(done, "part");
  const { rows } = await migrator.query(
    "select id,effect from action_send order by requested_at",
  );
  expect(rows).toEqual([
    { id: waits, effect: null },
    { id: done, effect: "all" },
    { id: lost, effect: null },
  ]);
  await expect(
    pool.query("update public.action_send set effect='all'"),
  ).rejects.toMatchObject({ code: "42501" });
});

it("gives the database's caller only the calls of another person's run", async () => {
  const id = await send(await somebody(), "move_tenant");
  await end(id, "done", null, [{ status: 201 }]);
  const { rows } = await pool.query<{ run: object; fields: unknown }>(
    "select run,fields from public.action_send_list('nobody','person',true,null,null,10)",
  );
  expect(rows).toHaveLength(1);
  expect(Object.keys(rows[0]?.run ?? {})).toEqual(["calls"]);
  expect(rows[0]?.fields).toBeNull();
  expect(
    (
      await pool.query(
        "select id from public.action_send_list('nobody','person',null,null,null,10)",
      )
    ).rows,
  ).toEqual([]);
});

it("pages the list, each send once, also where two were asked for at one moment", async () => {
  const cookie = await somebody();
  const other = await send(await somebody());
  const ids = [];
  for (let at = 0; at < 5; at += 1) ids.push(await send(cookie));
  await migrator.query(
    "update action_send set requested_at=date_trunc('second',requested_at)-interval '1 minute' where id=any($1::uuid[])",
    [ids.slice(0, 3)],
  );
  const seen: string[] = [];
  let query = "?limit=2";
  for (let pages = 1; ; pages += 1) {
    const { sends, next } = await list(cookie, query);
    seen.push(...sends.map((each) => each.send_id));
    if (next === null) {
      expect(pages).toBe(3);
      break;
    }
    expect(sends).toHaveLength(2);
    query = `?limit=2&cursor=${encodeURIComponent(next)}`;
  }
  expect(seen).toHaveLength(5);
  expect(new Set(seen)).toEqual(new Set(ids));
  expect(seen).not.toContain(other);
  const cursor = (text: string) =>
    `?cursor=${Buffer.from(text).toString("base64url")}`;
  for (const [asked, field] of [
    ["?limit=0", "limit"],
    ["?limit=101", "limit"],
    ["?everyone=yes", "everyone"],
    ["?person=someone", "person"],
    ["?cursor=x", "cursor"],
    [cursor(`2026-02-30T10:00:00.000000Z|${randomUUID()}`), "cursor"],
  ] as const) {
    const { status, answer } = await list(cookie, asked);
    expect(status).toBe(400);
    expect(answer).toMatchObject({ error: "invalid_input", field });
  }
});

it("counts each read of either list against the caller's queries, and refuses past them", async () => {
  const admin = await somebody("admin");
  const limited = appOf(
    actions,
    authorizer,
    createRateLimiter(pool, { limit: 2, windowSeconds: 3600 }),
  );
  for (const query of ["", "?everyone=true"])
    expect((await list(admin, query, limited)).status).toBe(200);
  const first = await list(admin, "", limited);
  expect(first.status).toBe(429);
  expect(first.answer).toMatchObject({
    error: "rate_limited",
    message: expect.stringMatching(
      /^Rate limited\. Retry after \d+ s\.$/u,
    ) as string,
  });
  expect(first.sends).toEqual([]);
  expect(first.audit).toEqual([
    expect.objectContaining({
      resource_id: "sent:mine",
      decision: "deny",
      status: "rate_limited",
    }),
  ]);
  const second = await from(limited, "/api/v1/action-sends?everyone=true", {
    headers: { cookie: admin },
  });
  expect(second.status).toBe(429);
  expect(Number(second.headers.get("retry-after"))).toBeGreaterThan(0);
  // A window's first refusal is the only one audited.
  const { rows } = await migrator.query(
    "select 1 from audit_event where request_id=$1",
    [second.headers.get("x-request-id")],
  );
  expect(rows).toEqual([]);
  // Another person has an allowance of their own.
  expect((await list(await somebody(), "", limited)).status).toBe(200);
});

/**
 * The plan of the query inside action_send_list for these arguments. The function
 * is SECURITY DEFINER, so EXPLAIN of a call says nothing of what it reads: its own
 * body is prepared here and explained with its owner's rights.
 */
async function listPlan(session: pg.PoolClient, args: string) {
  const { rows } = await session.query<{ body: string; names: string[] }>(
    `select prosrc as body,proargnames[1:pronargs] as names from pg_proc
     where oid='public.action_send_list(text,text,boolean,timestamptz,uuid,integer)'::regprocedure`,
  );
  const { body: sql = "", names = [] } = rows[0] ?? {};
  const prepared = names.reduce(
    (text, name, at) =>
      text.replace(new RegExp(`\\b${name}\\b`, "gu"), `$${String(at + 1)}`),
    sql,
  );
  await session.query(
    `prepare sent_list(text,text,boolean,timestamptz,uuid,integer) as ${prepared}`,
  );
  const plan = await session.query<{ "QUERY PLAN": string }>(
    `explain execute sent_list(${args})`,
  );
  await session.query("deallocate sent_list");
  return plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
}

it("reads each of the two lists through its own index", async () => {
  const id = await send(await somebody());
  const session = await migrator.connect();
  try {
    await session.query("begin");
    // Many senders, so one person's own are few among everyone's.
    await session.query(
      `insert into action_send
         select (jsonb_populate_record(s,jsonb_build_object('id',gen_random_uuid(),'press_id',null,
           'requested_by','sender-'||(n%100),'requested_at',s.requested_at-n*interval '1 second'))).*
         from action_send s,generate_series(1,5000) n where s.id=$1`,
      [id],
    );
    await session.query("analyze action_send");
    // Planned for the arguments given, so the arm that is not asked for drops out.
    await session.query("set local plan_cache_mode = force_custom_plan");
    await session.query("set local enable_seqscan = off");
    const mine = await listPlan(
      session,
      "'sender-1','person',false,null,null,26",
    );
    expect(mine).toContain("action_send_requester_idx");
    expect(mine).not.toContain("action_send_requested_idx");
    const everyone = await listPlan(
      session,
      "'sender-1','person',true,null,null,26",
    );
    expect(everyone).toContain("action_send_requested_idx");
    expect(everyone).not.toContain("action_send_requester_idx");
    for (const plan of [mine, everyone])
      expect(plan).not.toMatch(/Seq Scan on action_send\b/u);
  } finally {
    await session.query("rollback");
    session.release(true);
  }
});

/** The same actions, on tenants whose pages say what each is called. */
const withNames = appOf(
  actions.map((action) =>
    action.entity === undefined
      ? action
      : {
          ...action,
          entity_label: { dimension: "tenants.name", datasets: ["sales"] },
        },
  ),
);

it("names the rows of a page in one read, and never one they no longer see", async () => {
  const cookie = await somebody();
  for (const key of [KEY, "p-1", "p-2"]) await send(cookie, "send_task", key);
  await send(cookie, "move_tenant");
  visible.delete("p-1");
  const { sends, text } = await list(cookie, "", withNames);
  const ada = {
    label: `Tenant ${KEY}`,
    visible: true,
    key: KEY,
    name: "Ada Example",
  };
  expect(sends.map(({ on }) => on)).toEqual([
    ada,
    // The data has no name for it.
    { label: "Tenant p-2", visible: true },
    { label: HIDDEN_ROW, visible: false, unnamed: "hidden" },
    ada,
  ]);
  expect(text).not.toContain("Bo Example");
  expect(namesAsked).toHaveLength(1);
  expect([...(namesAsked[0] ?? [])].sort()).toEqual([KEY, "p-2"].sort());
});

it.each(["masked", "denied"] as const)(
  "says that a %s name is hidden, and gives nothing of it",
  async (how) => {
    const cookie = await somebody();
    await send(cookie);
    naming = how;
    const { sends, text } = await list(cookie, "", withNames);
    expect(sends[0]?.on).toEqual({
      label: `Tenant ${KEY}`,
      visible: true,
      name_hidden: true,
    });
    for (const value of ["Ada Example", "h4sh"])
      expect(text).not.toContain(value);
  },
);

it("keeps a line without its name where the names could not be read", async () => {
  const cookie = await somebody();
  await send(cookie);
  naming = "away";
  const { status, sends } = await list(cookie, "", withNames);
  expect(status).toBe(200);
  expect(sends[0]?.on).toEqual({ label: `Tenant ${KEY}`, visible: true });
  expect(sends[0]?.opens).toBe(true);
});
