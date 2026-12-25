/**
 * One press sends once, a value stays within what the person was given, a delete
 * is confirmed, and what a send gave back is read only by whoever asked.
 */
import { datasetAttributes } from "../../test/project-catalog.js";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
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
import { type CatalogAction, projectApp } from "../access/page-catalog.js";
import { createAuditLog } from "../audit/audit-log.js";
import { invalidName } from "../services/audit-name.js";
import { createActionService } from "../services/actions.js";
import { maskingKey } from "../services/masking.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { createRecordStore } from "../services/record-store.js";

const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const database = syncDatabase();
const consumer = database.consumer;
const authorizer = createAuthorizer(cerbosUrl());

const base = {
  label: "Action",
  entity: "partners.partner",
  roles: ["account_manager"],
  fields: [],
};
const actions: CatalogAction[] = [
  {
    ...base,
    name: "send_task",
    fields: [{ name: "text", type: "text", required: true, max: 100 }],
    target: { connection: "crm", operation: "create_task" },
  },
  {
    ...base,
    name: "refund_partner",
    target: { connection: "crm", handler: "refund_partner" },
    uses: ["crm.create_task"],
    handler_digest: "a".repeat(64),
    limits: {
      timeout_seconds: 600,
      calls: 100,
      call_seconds: 15,
      request_bytes: 32768,
    },
    result: [{ name: "note", type: "text", max: 100 }],
  },
  {
    ...base,
    name: "launch_product",
    does: "create",
    starts_from: "nothing",
    entity: undefined,
    target: { connection: "crm", handler: "launch_product" },
    uses: ["crm.create_task"],
    handler_digest: "b".repeat(64),
    steps: ["Create the product", "Add the pictures", "Publish"],
  },
  {
    ...base,
    name: "make_partner",
    does: "create",
    starts_from: "nothing",
    fields: [
      {
        name: "market",
        type: "choice",
        options: ["DK", "SE"],
        within: "markets",
        required: true,
      },
    ],
    target: { connection: "crm", operation: "create_partner" },
    result: [
      {
        name: "made",
        type: "table",
        columns: [
          { name: "id", type: "text" },
          { name: "email", type: "text", policy_tags: ["pii"] },
        ],
      },
    ],
  },
  {
    ...base,
    name: "drop_partner",
    label: "Delete partner",
    does: "delete",
    confirm: true,
    fields: [{ name: "why", type: "text", required: true, max: 100 }],
    target: { connection: "crm", operation: "delete_partner" },
  },
  {
    name: "look_rates",
    label: "Look up rates",
    roles: ["account_manager"],
    fields: [],
    does: "read",
    starts_from: "nothing",
    unscoped: "The same for everyone.",
    target: { connection: "crm", operation: "rates" },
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
      {
        operation: "create_partner",
        method: "POST" as const,
        path: "/partners",
      },
      {
        operation: "delete_partner",
        method: "DELETE" as const,
        path: "/partners/{entity_key}",
      },
      { operation: "rates", method: "GET" as const, path: "/rates" },
    ],
  },
];
const built = build([]);
const serve = (declared: CatalogAction[]) =>
  createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: "test",
    actionService: createActionService({
      assistants: "run_at_once",
      pool,
      logger,
      authorizer,
      audit: createAuditLog(auditPool, pool),
      actions: declared,
      connections,
      apps: [
        projectApp.parse({
          name: "desk",
          label: "Desk",
          owner: "owner@example.com",
          contract: "1",
          origin: "https://desk.example.com",
          permissions: { see: { label: "See it", roles: ["viewer"] } },
          screens: {},
          actions: ["make_partner", "launch_product"],
        }),
        projectApp.parse({
          name: "other_desk",
          label: "Other desk",
          owner: "owner@example.com",
          contract: "1",
          origin: "https://other-desk.example.com",
          permissions: { see: { label: "See it", roles: ["viewer"] } },
          screens: {},
          actions: ["send_task"],
        }),
      ],
      recordTypes: [],
      records: createRecordStore(pool, authorizer, {
        actions: declared,
        record_types: [],
      }),
      limiter: createRateLimiter(pool),
      maskingKey: maskingKey("a test secret of enough length"),
      catalog: {
        names: () => ["sales"],
        attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
      },
    }),
  });
const app = serve(actions);

const sender = (markets: string[] = ["DK"]) =>
  signIn(built, ["account_manager", "viewer"], { markets });
const run = (
  cookie: string,
  name: string,
  payload: Record<string, unknown>,
  suffix = "",
) =>
  from(app, `/api/v1/actions/${name}${suffix}`, {
    method: "POST",
    headers: { origin: BASE, cookie, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
const task = (press_id = randomUUID(), text = "Follow up", key = "p1") => ({
  entity_key: key,
  fields: { text },
  press_id,
});
const sent = async (
  cookie: string,
  name: string,
  payload: Record<string, unknown>,
) => {
  const response = await run(cookie, name, payload);
  const answer = await body(response);
  expect(answer).toMatchObject({ status: "pending" });
  expect(response.status).toBe(202);
  if (typeof answer.send_id !== "string") throw new Error("missing send id");
  return answer.send_id;
};
const status = async (cookie: string, id: string, served = app) =>
  body(
    await from(served, `/api/v1/actions/sends/${id}`, { headers: { cookie } }),
  );
/** The same, as the page of an app is told it. */
const forApp = async (cookie: string, id: string, name: string) =>
  body(
    await from(app, `/api/v1/actions/sends/${id}?app=${name}`, {
      headers: { cookie },
    }),
  );
const sends = async (press: string) =>
  (
    await migrator.query<{ id: string }>(
      "select id from action_send where press_id=$1",
      [press],
    )
  ).rows.map((row) => row.id);
const take = async (id: string) => {
  const { rows } = await consumer.query<{ id: string | null }>(
    "select (public.action_send_take(p.id,p.connection,p.operation,p.body_digest,p.operation_digest)).id as id from public.action_send_pending p where p.id=$1",
    [id],
  );
  expect(rows[0]?.id).toBe(id);
};
const MADE = {
  made: [{ id: "n1", email: "someone@example.com" }],
};
const made = async (cookie: string) => {
  const id = await sent(cookie, "make_partner", {
    fields: { market: "DK" },
    press_id: randomUUID(),
  });
  // Its field has `within`, so it waits for a release (action-release_security_test.ts).
  const { rows } = await migrator.query<{ wanted: string }>(
    "update action_send set release_wanted_at=now() where id=$1 returning release_wanted_at::text as wanted",
    [id],
  );
  await pool.query("select public.action_send_release($1,$2)", [
    id,
    rows[0]?.wanted,
  ]);
  await take(id);
  await consumer.query(
    "select public.action_send_finish($1,'done',null,$2::jsonb)",
    [id, JSON.stringify(MADE)],
  );
  return id;
};

beforeAll(async () => {
  await database.start();
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,datasets) values ('dimension:partners.partner','dimension','semantic','partner',ARRAY['sales']) on conflict(id) do update set datasets=excluded.datasets",
  );
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, description, attrs)
     values ('policy_tag:pii', 'policy_tag', 'semantic', 'pii', 'Identifies a person.',
       jsonb_build_object('name', 'pii', 'description', 'Identifies a person.',
         'applies_when', 'At the source.', 'examples', '["email"]'::jsonb,
         'not_examples', '[]'::jsonb, 'owner', null, 'mask', 'sha256',
         'aggregates', 'count_only'))
     on conflict (id) do update set attrs = excluded.attrs`,
  );
});
afterAll(async () => {
  await migrator.query("delete from action_send_result");
  await migrator.query("delete from action_send_grant");
  await migrator.query("delete from action_send");
  await Promise.all([auditPool.end(), database.stop()]);
});

it("sends one press once, however often it is repeated", async () => {
  const cookie = await sender();
  const press = randomUUID();
  const id = await sent(cookie, "send_task", task(press));
  for (let at = 0; at < 2; at += 1) {
    const repeat = await run(cookie, "send_task", task(press));
    expect(repeat.status).toBe(202);
    expect(await body(repeat)).toMatchObject({ send_id: id, repeated: true });
  }
  await take(id);
  await consumer.query("select public.action_send_finish($1,'done',null)", [
    id,
  ]);
  expect(await body(await run(cookie, "send_task", task(press)))).toMatchObject(
    { send_id: id, repeated: true },
  );
  expect(await sends(press)).toEqual([id]);
  const { rows } = await migrator.query(
    "select count(*)::int as count from action_send_grant where send_id=$1",
    [id],
  );
  expect(rows).toEqual([{ count: 1 }]);
});

it("queues one send for presses that arrive at once", async () => {
  const cookie = await sender();
  const press = randomUUID();
  const answers = await Promise.all(
    Array.from({ length: 8 }, () => run(cookie, "send_task", task(press))),
  );
  const ids = await Promise.all(
    answers.map(async (answer) => (await body(answer)).send_id),
  );
  expect(answers.map((answer) => answer.status)).toEqual(Array(8).fill(202));
  expect(new Set(ids).size).toBe(1);
  expect(await sends(press)).toHaveLength(1);
});

it("refuses a press that was used for other values, and keeps it each person's own", async () => {
  const cookie = await sender();
  const press = randomUUID();
  const id = await sent(cookie, "send_task", task(press));
  for (const other of [task(press, "Twice"), task(press, "Follow up", "p2")]) {
    const refused = await run(cookie, "send_task", other);
    expect(refused.status).toBe(409);
    expect(await body(refused)).toMatchObject({
      error: "actions.press_reused",
      field: "press_id",
    });
  }
  expect(await sends(press)).toEqual([id]);
  const other = await sent(await sender(), "send_task", task(press));
  expect(other).not.toBe(id);
});

it("asks for a press before it queues, and for none before a dry run", async () => {
  const cookie = await sender();
  const unpressed = { entity_key: "p1", fields: { text: "Follow up" } };
  const refused = await run(cookie, "send_task", unpressed);
  expect(refused.status).toBe(400);
  expect(await body(refused)).toMatchObject({
    error: "actions.press_id_required",
  });
  expect(
    await body(await run(cookie, "send_task", unpressed, "?dry_run=true")),
  ).toMatchObject({ status: "dry_run" });
  // The database holds it too: there is no way to queue without a press.
  await expect(
    pool.query(
      "select public.action_send_enqueue('send_task','crm','create_task','p1','{}','person','x','{}','api',null,null,$1,'sales','[]',$2,'partners.partner',null,array['sales'],now(),'{}',null)",
      [randomUUID(), "a".repeat(64)],
    ),
  ).rejects.toMatchObject({ code: "42501" });
});

it("creates without a row, within the values the person was given", async () => {
  const cookie = await sender(["DK"]);
  for (const person of [cookie, await sender([])]) {
    const press = randomUUID();
    const refused = await run(person, "make_partner", {
      fields: { market: person === cookie ? "SE" : "DK" },
      press_id: press,
    });
    expect(refused.status).toBe(403);
    expect(await body(refused)).toMatchObject({
      error: "actions.outside_within",
      field: "market",
    });
    expect(await sends(press)).toEqual([]);
  }
  const keyed = await run(cookie, "make_partner", {
    entity_key: "p1",
    fields: { market: "DK" },
    press_id: randomUUID(),
  });
  expect(await body(keyed)).toMatchObject({ error: "invalid_body" });
  const id = await sent(cookie, "make_partner", {
    fields: { market: "DK" },
    press_id: randomUUID(),
  });
  const { rows } = await consumer.query(
    "select entity_key,body::jsonb->'entity_key' as in_body,person->'roles' as roles,person->>'email' like '%@%' as has_email from public.action_send_pending where id=$1",
    [id],
  );
  expect(rows).toEqual([
    {
      entity_key: null,
      in_body: null,
      roles: ["account_manager", "viewer"],
      has_email: true,
    },
  ]);
});

it("runs an action about nothing the warehouse holds", async () => {
  const cookie = await sender();
  const id = await sent(cookie, "look_rates", {
    fields: {},
    press_id: randomUUID(),
  });
  const { rows } = await migrator.query(
    "select action_entity,required_datasets from action_send where id=$1",
    [id],
  );
  expect(rows).toEqual([{ action_entity: null, required_datasets: [] }]);
  expect(await status(cookie, id)).toMatchObject({ status: "pending" });
  const outsider = await signIn(built, ["viewer"]);
  expect((await run(outsider, "look_rates", { fields: {} })).status).toBe(404);
});

it("deletes only with the confirmation of those exact values", async () => {
  const cookie = await sender();
  const press = randomUUID();
  const asked = { entity_key: "p1", fields: { why: "Closed" } };
  const refused = await run(cookie, "drop_partner", {
    ...asked,
    press_id: press,
  });
  expect(refused.status).toBe(409);
  const refusal = await body(refused);
  expect(refusal).toMatchObject({
    error: "actions.unconfirmed",
    field: "confirm",
  });
  const confirm = refusal.value;
  const dry = await body(
    await run(cookie, "drop_partner", asked, "?dry_run=true"),
  );
  expect(dry).toMatchObject({ status: "dry_run", confirm });
  for (const other of [
    { ...asked, confirm: "0".repeat(64) },
    { ...asked, entity_key: "p2", confirm },
    { ...asked, fields: { why: "Merged" }, confirm },
  ]) {
    const again = await run(cookie, "drop_partner", {
      ...other,
      press_id: press,
    });
    expect(await body(again)).toMatchObject({ error: "actions.unconfirmed" });
  }
  expect(await sends(press)).toEqual([]);
  await sent(cookie, "drop_partner", { ...asked, confirm, press_id: press });
});

it("shows a result to whoever asked, with its tagged column masked", async () => {
  const cookie = await sender();
  const id = await made(cookie);
  const answer = await status(cookie, id);
  expect(answer).toMatchObject({
    status: "done",
    masked: [{ result: "made", column: "email", tag: "pii", mask: "sha256" }],
  });
  const rows = (answer.result as typeof MADE).made;
  const hashed: unknown = expect.stringMatching(/^h_/);
  expect(rows).toEqual([{ id: "n1", email: hashed }]);
  expect(JSON.stringify(answer)).not.toContain("someone@example.com");
  // An administrator who may run it sees how it went, never what came back.
  const admin = await signIn(built, ["admin", "account_manager"]);
  const seen = await status(admin, id);
  expect(seen).toMatchObject({ status: "done" });
  expect(seen).not.toHaveProperty("result");
  // That there was one, and nothing else: not its columns either.
  expect(seen).toMatchObject({ answer: "theirs" });
  expect(seen).not.toHaveProperty("result_shape");
  expect(JSON.stringify(seen)).not.toMatch(/n1|h_/u);
  const other = await status(await sender(), id);
  expect(other).toMatchObject({ error: "action_not_found" });
  expect(other).not.toHaveProperty("result");
  expect(other).not.toHaveProperty("answer");
  // The lists carry no content, an administrator's or the person's own.
  for (const [who, query] of [
    [cookie, ""],
    [admin, "?everyone=true"],
  ] as const) {
    const list = JSON.stringify(
      await body(
        await from(app, `/api/v1/action-sends${query}`, {
          headers: { cookie: who },
        }),
      ),
    );
    expect(list).toContain(id);
    expect(list).not.toMatch(/n1|h_|someone@example|"result|"masked|"answer/u);
  }
});

it("says what each value of a result is, by the action's file and without its tags", async () => {
  const cookie = await sender();
  const answer = await status(cookie, await made(cookie));
  expect(answer).toMatchObject({ answer: "shown", does: "create" });
  expect(answer.result_shape).toEqual([
    {
      name: "made",
      type: "table",
      columns: [
        { name: "id", type: "text" },
        { name: "email", type: "text" },
      ],
    },
  ]);
});

it("masks a result by what the person may see when they look, not when they pressed", async () => {
  // Whoever may see the tag reads the column, until they no longer may.
  const cookie = await signIn(
    built,
    ["account_manager", "viewer", "pii_reader"],
    { markets: ["DK"] },
  );
  const id = await made(cookie);
  const clear = await status(cookie, id);
  expect(clear.result).toEqual(MADE);
  expect(clear).not.toHaveProperty("masked");
  await migrator.query(
    "update access_assignment a set roles=array_remove(a.roles,'pii_reader'),revision=revision+1 from \"user\" u, action_send s where s.id=$1 and u.id=s.requested_by and a.email=u.email",
    [id],
  );
  const later = await status(cookie, id);
  expect(later).toMatchObject({
    answer: "shown",
    masked: [{ result: "made", column: "email", tag: "pii" }],
  });
  expect(JSON.stringify(later)).not.toContain("someone@example.com");
});

it("tells the page of an app its own person's result, with every tagged column masked", async () => {
  // This person may see the column. The app is another origin.
  const cookie = await signIn(
    built,
    ["account_manager", "viewer", "pii_reader"],
    { markets: ["DK"] },
  );
  const id = await made(cookie);
  expect((await status(cookie, id)).result).toEqual(MADE);
  const told = await forApp(cookie, id, "desk");
  const hashed: unknown = expect.stringMatching(/^h_/);
  expect(told).toMatchObject({
    status: "done",
    result: { made: [{ id: "n1", email: hashed }] },
    masked: [{ result: "made", column: "email", tag: "pii", mask: "sha256" }],
  });
  expect(told).not.toHaveProperty("run");
  expect(JSON.stringify(told)).not.toContain("someone@example.com");
});

it("answers an app for no other action and no other person's send", async () => {
  const cookie = await sender();
  const id = await made(cookie);
  // Not in this app's file, and an app that is not there.
  for (const [name, error] of [
    ["other_desk", "action_not_found"],
    ["nowhere", "app_not_found"],
  ] as const) {
    const refused = await forApp(cookie, id, name);
    expect(refused).toMatchObject({ error });
    expect(refused).not.toHaveProperty("status");
    expect(refused).not.toHaveProperty("result");
  }
  // An administrator reads the status of another person's send, and an app's page
  // that they have open does not.
  const admin = await signIn(built, ["admin", "account_manager", "viewer"], {
    markets: ["DK"],
  });
  expect(await status(admin, id)).toMatchObject({ status: "done" });
  const refused = await forApp(admin, id, "desk");
  expect(refused).toMatchObject({ error: "action_not_found" });
  expect(refused).not.toHaveProperty("result");
});

it("tells the page of a paused app nothing, nor one its person may no longer open", async () => {
  // The app opens for a viewer. The sales data the action is about does for either.
  const cookie = await signIn(
    built,
    ["account_manager", "viewer", "sales_viewer"],
    { markets: ["DK"] },
  );
  const id = await made(cookie);
  expect(await forApp(cookie, id, "desk")).toMatchObject({ answer: "shown" });
  const unknown = randomUUID();
  await migrator.query(
    "insert into paused(name,paused_by) values('desk','operator')",
  );
  try {
    // The same for a send that is not there: the app is refused, not the send.
    for (const asked of [id, unknown]) {
      const response = await from(
        app,
        `/api/v1/actions/sends/${asked}?app=desk`,
        { headers: { cookie } },
      );
      expect(response.status).toBe(409);
      const told = await body(response);
      expect(told).toMatchObject({
        error: "apps.paused",
        message: "Desk is paused.",
      });
      expect(JSON.stringify(told)).not.toMatch(/n1|h_|someone@example/u);
      for (const key of ["status", "result", "masked", "answer"])
        expect(told).not.toHaveProperty(key);
    }
    // The person still reads their own send on our screens.
    expect(await status(cookie, id)).toMatchObject({ answer: "shown" });
  } finally {
    await migrator.query("delete from paused where name='desk'");
  }
  expect(await forApp(cookie, id, "desk")).toMatchObject({ answer: "shown" });
  // They keep the action and lose the app.
  await migrator.query(
    "update access_assignment a set roles=array_remove(a.roles,'viewer'),revision=revision+1 from \"user\" u, action_send s where s.id=$1 and u.id=s.requested_by and a.email=u.email",
    [id],
  );
  expect(await status(cookie, id)).toMatchObject({ answer: "shown" });
  const gone = await forApp(cookie, id, "desk");
  expect(gone).toMatchObject({ error: "app_not_found" });
  expect(gone).not.toHaveProperty("status");
  expect(gone).not.toHaveProperty("result");
  // Each read names the app it was for, beside how it was decided. The id a caller
  // sent is on record as its digest.
  const { rows } = await migrator.query(
    "select decision,status,reason from audit_event where action='status' and resource_id=$1 and reason is not null order by id",
    [invalidName(id)],
  );
  const reason = JSON.stringify({ app: "desk" });
  expect(rows).toEqual([
    { decision: "allow", status: "ok", reason },
    { decision: "deny", status: "apps.paused", reason },
    { decision: "allow", status: "ok", reason },
    { decision: "deny", status: "app_not_found", reason },
  ]);
});

it("names no service to the page of an app where a pause ended a wait", async () => {
  const cookie = await sender();
  const id = await made(cookie);
  await migrator.query(
    "update action_send set status='failed',reason='paused',paused_name='crm',waits=1,wakes_at=started_at+interval '5 seconds',waits_until=started_at+interval '10 minutes' where id=$1",
    [id],
  );
  expect((await forApp(cookie, id, "desk")).advice).toMatch(
    /^An app or a connection it uses was paused\./u,
  );
  expect((await status(cookie, id)).advice).toMatch(/^Crm was paused\./u);
});

it("keeps a result for a day, and only while the value is still the person's", async () => {
  const cookie = await sender();
  const id = await made(cookie);
  const narrowed = await made(cookie);
  await migrator.query(
    'update access_assignment a set attributes=\'{"markets":["SE"]}\',revision=revision+1 from "user" u, action_send s where s.id=$1 and u.id=s.requested_by and a.email=u.email',
    [narrowed],
  );
  const withheld = await status(cookie, narrowed);
  expect(withheld).not.toHaveProperty("result");
  expect(withheld).toMatchObject({ answer: "withheld" });
  await migrator.query(
    'update access_assignment a set attributes=\'{"markets":["DK"]}\',revision=revision+1 from "user" u, action_send s where s.id=$1 and u.id=s.requested_by and a.email=u.email',
    [narrowed],
  );
  await migrator.query(
    "update action_send_result set kept_at=now()-interval '25 hours' where send_id=$1",
    [id],
  );
  await migrator.query(
    "update action_send set requested_at=requested_at-interval '25 hours',started_at=started_at-interval '25 hours',finished_at=finished_at-interval '25 hours' where id=$1",
    [id],
  );
  const past = await status(cookie, id);
  expect(past).not.toHaveProperty("result");
  // What happened stays, and that its answer is over.
  expect(past).toMatchObject({
    status: "done",
    effect: "all",
    answer: "expired",
  });
  expect(await status(cookie, narrowed)).toHaveProperty("result");
  await consumer.query("select public.action_send_recover()");
  const { rows } = await migrator.query(
    "select send_id from action_send_result where send_id=any($1::uuid[])",
    [[id, narrowed]],
  );
  expect(rows).toEqual([{ send_id: narrowed }]);
});

it("says a send that may have gone through is unknown, never to try again", async () => {
  const cookie = await sender();
  for (const [reason, shown] of [
    ["sender_failed", "unknown"],
    ["destination_refused", "failed"],
    ["answer_refused", "failed"],
    ["token_refused", "failed"],
    ["token_changes", "failed"],
    ["handler_failed", "failed"],
  ] as const) {
    const id = await sent(cookie, "send_task", task());
    await take(id);
    await consumer.query(
      "select public.action_send_finish($1,'failed',$2::text)",
      [id, reason],
    );
    const answer = await status(cookie, id);
    expect(answer).toMatchObject({ status: shown, reason });
    expect(answer.advice).toBeTypeOf("string");
  }
});

it("gives the run of a handler to whoever asked", async () => {
  const cookie = await sender();
  const id = await sent(cookie, "send_task", task());
  await take(id);
  const ran = {
    status: "unknown",
    cause: "call_unanswered",
    message: null,
    error: null,
    calls: [{ operation: "crm.create_task", status: null, ms: 12 }],
  };
  await consumer.query(
    "select public.action_send_finish($1,'failed','sender_failed',null::jsonb,$2::jsonb)",
    [id, JSON.stringify(ran)],
  );
  expect(await status(cookie, id)).toMatchObject({
    status: "unknown",
    run: ran,
  });
  const admin = await signIn(built, ["admin", "account_manager"]);
  expect(await status(admin, id)).not.toHaveProperty("run");
});

const recorded = (status: number | null, write = true, started = true) => ({
  operation: "crm.create_task",
  status,
  ms: 12,
  write,
  started,
});
const ended = async (cookie: string, reason: string, run: unknown) => {
  const id = await sent(cookie, "send_task", task());
  await take(id);
  await consumer.query(
    "select public.action_send_finish($1,'failed',$2,null::jsonb,$3::jsonb)",
    [id, reason, JSON.stringify(run)],
  );
  return id;
};

it("tells whoever may see the status that a part was done, and only the requester the calls", async () => {
  const cookie = await sender();
  const id = await ended(cookie, "sender_failed", {
    status: "unknown",
    cause: "call_unanswered",
    message: "A private sentence",
    error: null,
    calls: [recorded(201), recorded(null)],
  });
  const own = await status(cookie, id);
  expect(own).toMatchObject({ status: "unknown", effect: "part" });
  const shown = { operation: "crm.create_task", ms: 12, write: true };
  expect(own.run).toMatchObject({
    calls: [
      { ...shown, status: 201 },
      { ...shown, status: null },
    ],
  });
  const seen = await status(
    await signIn(built, ["admin", "account_manager"]),
    id,
  );
  expect(seen).toMatchObject({ status: "unknown", effect: "part" });
  expect(seen).not.toHaveProperty("run");
  expect(JSON.stringify(seen)).not.toMatch(/create_task|private sentence/i);
  const other = await status(await sender(), id);
  expect(other).toMatchObject({ error: "action_not_found" });
  expect(other).not.toHaveProperty("effect");
  // Its record goes after a day, and then nobody can tell. Never that none was done.
  await migrator.query(
    "update action_send_result set kept_at=now()-interval '25 hours' where send_id=$1",
    [id],
  );
  expect(await status(cookie, id)).toMatchObject({ effect: "unknown" });
});

it("says that it cannot tell just now where a check fails, and hides nothing less", async () => {
  const cookie = await sender();
  const id = await made(cookie);
  const down = vi
    .spyOn(authorizer, "authorize")
    .mockRejectedValue(new Error("down"));
  expect(await status(cookie, id)).toMatchObject({ error: "unavailable" });
  // Somebody else's send is stopped by the database, before anything can fail.
  expect(await status(await sender(), id)).toMatchObject({
    error: "action_not_found",
  });
  down.mockRestore();
  expect(await status(cookie, id)).toMatchObject({ send_id: id });
});

it("never says that nothing was done where a write may have gone through", async () => {
  const cookie = await sender();
  const old = { operation: "crm.create_task", status: 404, ms: 12 };
  for (const [reason, calls, effect] of [
    ["sender_failed", [recorded(201), recorded(422)], "part"],
    ["sender_failed", [recorded(422), recorded(null)], "unknown"],
    ["sender_failed", [old], "unknown"],
    ["destination_refused", [recorded(408)], "unknown"],
    // It holds what it took of a total, so it says no more than that.
    ["sender_failed", [recorded(422)], "unknown"],
    ["sender_failed", [recorded(null, false)], "unknown"],
    ["sender_failed", [{ ...recorded(200), unclear: true }], "unknown"],
    // These may say it, and each gives back what the send held.
    ["handler_failed", [recorded(422)], "none"],
    ["destination_refused", [recorded(422)], "none"],
    ["destination_refused", [{ ...recorded(200), refused: true }], "none"],
  ] as const) {
    const answer = await status(cookie, await ended(cookie, reason, { calls }));
    expect(answer).toMatchObject({ reason, effect });
    // The sender's note on one operation is no handler's run.
    expect(answer).not.toHaveProperty("run");
  }
});

it("never gives what a handler said as what stands, where the calls say otherwise", async () => {
  const cookie = await sender();
  const said = { note: "Refunded" };
  const unnamed = { ...recorded(422), expected: false };
  for (const [ending, reason, calls, shown] of [
    ["failed", "destination_refused", [unnamed], "none"],
    ["done", null, [recorded(201), unnamed], "part"],
    ["done", null, [recorded(502)], "unknown"],
  ] as const) {
    const id = await sent(cookie, "refund_partner", {
      entity_key: "p1",
      fields: {},
      press_id: randomUUID(),
    });
    await take(id);
    const ran = {
      status: ending,
      cause: ending === "failed" ? "refusal_unnamed" : null,
      message: null,
      error: null,
      calls,
    };
    await consumer.query(
      "select public.action_send_finish($1,$2,$3,$4::jsonb,$5::jsonb)",
      [id, ending, reason, JSON.stringify(said), JSON.stringify(ran)],
    );
    const own = await status(cookie, id);
    expect(own).toMatchObject({ status: ending, effect: shown });
    expect(own.advice).toBeTypeOf("string");
    expect(own).not.toHaveProperty("result");
    // Beside the calls, for whoever asked, who may have to add the missing name.
    expect(own.run).toMatchObject({
      result: said,
      calls: calls.map(({ status: code }) => ({ status: code })),
    });
    const seen = await status(
      await signIn(built, ["admin", "account_manager"]),
      id,
    );
    expect(seen).toMatchObject({ status: ending, effect: shown });
    expect(JSON.stringify(seen)).not.toContain("Refunded");
  }
});

it("does not take a run for abandoned before the time its action may take", async () => {
  const cookie = await sender();
  const [short, long] = [
    await sent(cookie, "send_task", task()),
    await sent(cookie, "send_task", task()),
  ];
  await take(short);
  await take(long);
  await migrator.query("update action_send set run_seconds=600 where id=$1", [
    long,
  ]);
  await migrator.query(
    "update action_send set requested_at=now()-interval '3 minutes',started_at=now()-interval '2 minutes' where id=any($1::uuid[])",
    [[short, long]],
  );
  await consumer.query("select public.action_send_recover()");
  expect(await status(cookie, short)).toMatchObject({ status: "unknown" });
  expect(await status(cookie, long)).toMatchObject({ status: "sending" });
});

const LAUNCH = ["Create the product", "Add the pictures", "Publish"];
const launch = async (cookie: string, ...steps: number[]) => {
  const id = await sent(cookie, "launch_product", {
    fields: {},
    press_id: randomUUID(),
  });
  await take(id);
  for (const step of steps) {
    const { rows } = await consumer.query<{ kept: boolean }>(
      "select public.action_send_step($1,$2) as kept",
      [id, step],
    );
    expect(rows).toEqual([{ kept: true }]);
  }
  return id;
};
const finish = (
  id: string,
  ending: "done" | "failed",
  reason: string | null,
  calls: readonly (number | null)[],
) =>
  consumer.query(
    "select public.action_send_finish($1,$2,$3,null::jsonb,$4::jsonb)",
    [
      id,
      ending,
      reason,
      JSON.stringify({
        status: ending,
        cause: null,
        message: null,
        error: null,
        calls: calls.map((answered) => ({
          operation: "crm.create_task",
          status: answered,
          ms: 1,
          write: true,
          started: true,
        })),
      }),
    ],
  );
const line = async (cookie: string, id: string, served = app, query = "") => {
  const answer = z
    .object({ sends: z.array(z.looseObject({ send_id: z.string() })) })
    .parse(
      await body(
        await from(served, `/api/v1/action-sends${query}`, {
          headers: { cookie },
        }),
      ),
    );
  return answer.sends.find((each) => each.send_id === id);
};

it("tells an app's page of a send that can be continued no more than of any other", async () => {
  const cookie = await sender();
  const id = await launch(cookie, 1, 2);
  await consumer.query(
    `select public.action_send_finish_kept($1,'{"product":"p1"}',true,$2::jsonb)`,
    [
      id,
      JSON.stringify({
        status: "failed",
        cause: null,
        message: "The pictures were refused",
        error: null,
        calls: [recorded(201), recorded(422)],
      }),
    ],
  );
  expect(await status(cookie, id)).toHaveProperty("continue_until");
  const next = z.looseObject({ send_id: z.string() }).parse(
    await body(
      await from(app, `/api/v1/actions/sends/${id}/continue`, {
        method: "POST",
        headers: { origin: BASE, cookie, "content-type": "application/json" },
        body: JSON.stringify({ press_id: randomUUID() }),
      }),
    ),
  ).send_id;
  expect(await status(cookie, id)).toMatchObject({ continued_by: next });
  expect(await status(cookie, next)).toMatchObject({ continues: id });
  for (const send of [id, next]) {
    const told = await forApp(cookie, send, "desk");
    expect(told).toMatchObject({ send_id: send });
    for (const key of ["continue_until", "continued_by", "continues", "run"])
      expect(told).not.toHaveProperty(key);
    expect(JSON.stringify(told)).not.toMatch(/continue|p1|pictures/iu);
  }
});

it("says what is finished and what is running, and names no step not reached", async () => {
  const cookie = await sender();
  const id = await sent(cookie, "launch_product", {
    fields: {},
    press_id: randomUUID(),
  });
  expect((await status(cookie, id)).steps).toEqual([]);
  await take(id);
  for (const step of [1, 2, 2])
    await consumer.query("select public.action_send_step($1,$2)", [id, step]);
  const steps = [
    { name: LAUNCH[0], state: "finished", finished: 1 },
    { name: LAUNCH[1], state: "running", finished: 1 },
  ];
  const running = await status(cookie, id);
  expect(running).toMatchObject({ status: "sending", steps });
  expect(running).not.toHaveProperty("last_finished");
  expect(JSON.stringify(running)).not.toContain("Publish");
  expect(await line(cookie, id)).toMatchObject({ steps });
});

it.each([
  ["done", null, [201, 201, 201], "all", undefined],
  ["done", null, [201, 422], "part", "Publish"],
  ["failed", "sender_failed", [201, null], "part", LAUNCH[1]],
  ["failed", "sender_failed", [null], "unknown", LAUNCH[1]],
  ["failed", "destination_refused", [422], "none", LAUNCH[1]],
] as const)(
  "says the last step that finished of a run that ended %s (%s) after %j",
  async (ending, reason, calls, effect, last) => {
    const cookie = await sender();
    const id = await launch(cookie, 1, 2, 3);
    await finish(id, ending, reason, calls);
    for (const told of [await status(cookie, id), await line(cookie, id)]) {
      expect(told).toMatchObject({
        effect,
        steps: [
          { state: "finished", finished: 1 },
          { state: "finished", finished: 1 },
          ending === "done"
            ? { state: "finished", finished: 1 }
            : { state: "stopped", finished: 0 },
        ],
      });
      // What was done is still the api's word, by the calls and not by the steps.
      if (last === undefined) expect(told).not.toHaveProperty("last_finished");
      else expect(told).toHaveProperty("last_finished", last);
    }
  },
);

it("says of a run that finished no step that none did", async () => {
  const cookie = await sender();
  const id = await launch(cookie, 1);
  await finish(id, "failed", "handler_failed", []);
  expect(await status(cookie, id)).toMatchObject({
    effect: "none",
    steps: [{ name: LAUNCH[0], state: "stopped", finished: 0 }],
    last_finished: null,
  });
});

it("keeps the words a send was queued with, whatever the file says later", async () => {
  const cookie = await sender();
  const id = await launch(cookie, 1, 2);
  const changed = (change: Partial<CatalogAction>) =>
    serve(
      actions.map((action) =>
        action.name === "launch_product" ? { ...action, ...change } : action,
      ),
    );
  const steps = [
    { name: LAUNCH[0], state: "finished", finished: 1 },
    { name: LAUNCH[1], state: "running", finished: 0 },
  ];
  const other = changed({ steps: ["Publish", "Refund the buyer", "Pay"] });
  expect(await status(cookie, id, other)).toMatchObject({ steps });
  expect(await line(cookie, id, other)).toMatchObject({ steps });
  // Another handler: its status is not told any more, and its line keeps the words.
  const newer = changed({ handler_digest: "c".repeat(64), steps: ["Pay"] });
  expect(await status(cookie, id, newer)).not.toHaveProperty("steps");
  expect(await line(cookie, id, newer)).toMatchObject({ opens: false, steps });
  // Only on their own line: nobody can say who may read another person's.
  const admin = await signIn(built, ["admin", "account_manager"], {});
  const theirs = await line(admin, id, newer, "?everyone=true&limit=100");
  expect(theirs).toMatchObject({ opens: false });
  expect(theirs).not.toHaveProperty("steps");
  // And not for somebody who may no longer run the action, which is the same one.
  const closed = await line(
    cookie,
    id,
    changed({ roles: ["nobody_has_this"] }),
  );
  expect(closed).toMatchObject({ opens: false });
  expect(closed).not.toHaveProperty("steps");
});

it("tells the page of an app nothing of the steps", async () => {
  const cookie = await sender();
  const id = await launch(cookie, 1, 2);
  for (const ended of [false, true]) {
    if (ended) await finish(id, "failed", "sender_failed", [201, null]);
    const told = await forApp(cookie, id, "desk");
    expect(told).toMatchObject({ send_id: id });
    expect(told).not.toHaveProperty("steps");
    expect(told).not.toHaveProperty("last_finished");
    for (const word of LAUNCH) expect(JSON.stringify(told)).not.toContain(word);
  }
});

it("tells the page of an app that a send that waits is on its way, and no more", async () => {
  const cookie = await sender();
  const id = await launch(cookie, 1, 2);
  await consumer.query(
    `select public.action_send_wait($1,60,600,3,'{"job":"kept-between-runs"}',1,5,true,$2::jsonb)`,
    [id, JSON.stringify({ status: "waiting", calls: [] })],
  );
  expect(await status(cookie, id)).toMatchObject({
    status: "waiting",
    waits: 1,
    wakes_at: expect.any(String) as string,
  });
  const told = await forApp(cookie, id, "desk");
  expect(told).toMatchObject({ send_id: id, status: "sending", effect: null });
  expect(told).not.toHaveProperty("waits");
  expect(told).not.toHaveProperty("wakes_at");
  expect(JSON.stringify(told)).not.toContain("kept-between-runs");
});

it("says nothing of steps for an action whose file names none", async () => {
  const cookie = await sender();
  const id = await sent(cookie, "send_task", task());
  for (const told of [await status(cookie, id), await line(cookie, id)]) {
    expect(told).toMatchObject({ status: "pending" });
    expect(told).not.toHaveProperty("steps");
  }
});

it("holds the words and the counts of a send in the database", async () => {
  const id = await launch(await sender(), 1);
  for (const change of [
    "step_names=array_append(step_names,'Mine')",
    "step_names=array_fill(repeat('x',500),array[3])",
    "step_names=array['a',null,'c']",
    "step_counts='{0,-1,0}'",
    "step_counts='{0,1001,0}'",
    "step_now=4",
    "step_now=null,step_before=1",
    "step_names=null",
  ])
    await expect(
      migrator.query(`update action_send set ${change} where id=$1`, [id]),
      change,
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "action_send_steps_check",
    });
});
