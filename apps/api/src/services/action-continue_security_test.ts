/**
 * A person goes on with an action that stopped where its handler can go on. It is a
 * new press by the same person, of the same action, row and values, and the database
 * lets each send be continued once. What the handler kept reaches nobody but its next
 * run. The run itself: handler_resume_security_test.py of the runner.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { roleUrl } from "../../test/database.js";
import { noLimit } from "../../test/no-limit.js";
import type { PolicyCerbos } from "../../test/policy-cerbos.js";
import { datasetAttributes } from "../../test/project-catalog.js";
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
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import type { CatalogAction } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createApp } from "../app.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createLogger } from "../log.js";
import { type ActionDeps, createActionService } from "./actions.js";
import type { QueryService } from "./query.js";
import { createRecordStore } from "./record-store.js";

const KEY = "SKU-1";
const PRICE = "products.price";
/** What the handler keeps for its next run, as nothing else in a test does. */
const STATE = "only-for-the-next-run-5519";
const STEPS = ["Create the product", "Add the pictures", "Publish"];

const launch: CatalogAction = {
  name: "launch_product",
  label: "Launch in shop",
  roles: ["buyer"],
  entity: "products.sku",
  fields: [{ name: "note", type: "text", max: 100 }],
  from_row: [PRICE],
  steps: STEPS,
  target: { connection: "shop", handler: "launch_product" },
  uses: ["shop.update"],
  limits: {
    timeout_seconds: 60,
    calls: 10,
    call_seconds: 15,
    request_bytes: 32768,
  },
  handler_digest: "a".repeat(64),
};
/** Nothing of its row leaves, and at most 1,000 in a day. */
const pay: CatalogAction = {
  ...launch,
  name: "pay_supplier",
  from_row: undefined,
  policy: "pay",
  decide_on: { totals: ["paid"] },
  totals: { paid: { sum: "amount", per: "person", within: "1d" } },
  fields: [
    { name: "amount", type: "number", min: 1, required: true, unit: "EUR" },
  ],
};
const actions = [launch, pay];
const connections = [
  {
    name: "shop",
    label: "Example Shop",
    kind: "http" as const,
    origin: "https://shop.example.com",
    secret_names: ["CONNECTION__SHOP__TOKEN"],
    allow: [{ operation: "update", method: "POST" as const, path: "/items" }],
  },
];
const POLICY = `
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: action
  version: pay
  rules:
    - actions: [submit]
      effect: EFFECT_ALLOW
      roles: [buyer]
      condition:
        match:
          expr: R.attr.totals.paid <= 1000.0
`;

const logged: string[] = [];
const logger = createLogger("debug", (line) => logged.push(line));
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const database = syncDatabase();
const consumer = database.consumer;
const built = build([]);
let policy: PolicyCerbos;
let authorizer: Authorizer;

let row: Record<string, string | null>;
const queryDataset = vi.fn(
  (_principal: Principal, { aql }: { aql: string }) => {
    const columns = [...aql.matchAll(/(\w+): products\.(\w+)/gu)].map(
      ([, name = "", column = ""]) => ({ name, column }),
    );
    return Promise.resolve({
      has_more: false,
      next_cursor: null,
      columns: columns.map(({ name, column }) => ({
        name,
        semantic_type: column === "price" ? "number" : "text",
      })),
      result: {
        fields: columns.map(({ name }) => name),
        records: [columns.map(({ column }) => row[column] ?? null)],
      },
      masked_fields: [],
    });
  },
);
const pressing = (
  declared: CatalogAction[] = actions,
  assistants: ActionDeps["assistants"] = "run_at_once",
  via: typeof connections = connections,
) =>
  createActionService({
    assistants,
    pool,
    logger,
    authorizer,
    audit,
    actions: declared,
    connections: via,
    recordTypes: [],
    records: createRecordStore(pool, authorizer, {
      actions: declared,
      record_types: [],
    }),
    limiter: noLimit,
    queries: { queryDataset } as unknown as Pick<
      QueryService,
      "queryDataset" | "metricReading"
    >,
    catalog: {
      names: () => ["sales"],
      attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
    },
  });
const serve = (
  declared?: CatalogAction[],
  assistants?: ActionDeps["assistants"],
  via?: typeof connections,
) =>
  createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: "test",
    actionService: pressing(declared, assistants, via),
  });
let app: ReturnType<typeof createApp>;

const person = (...roles: string[]) =>
  signIn(built, ["buyer", "viewer", ...roles], { markets: ["DK"] });
const post = (cookie: string, path: string, payload: unknown, served = app) =>
  from(served, `/api/v1/actions/${path}`, {
    method: "POST",
    headers: { origin: BASE, "content-type": "application/json", cookie },
    body: JSON.stringify(payload),
  });
const go = (
  cookie: string,
  id: string,
  payload: Record<string, unknown> = {},
  query = "",
  served = app,
) =>
  post(
    cookie,
    `sends/${id}/continue${query}`,
    { press_id: randomUUID(), ...payload },
    served,
  );
type Asked = {
  row: { digest: string; columns: { name: string; value: unknown }[] };
  continues: Record<string, unknown>;
};
const asked = async (cookie: string, id: string) => {
  const answer = await go(cookie, id, {}, "?dry_run=true");
  const told = await body(answer);
  expect([answer.status, told.error]).toEqual([200, undefined]);
  return told as unknown as Asked;
};
/** A Continue as a person makes it: shown, then confirmed. */
const continued = async (cookie: string, id: string) => {
  const { row: shown } = await asked(cookie, id);
  const answer = await go(cookie, id, { row_digest: shown.digest });
  const told = await body(answer);
  expect([answer.status, told.error]).toEqual([202, undefined]);
  return String(told.send_id);
};
const pressed = async (cookie: string, fields: object = { note: "Mugs" }) => {
  const shown = (await body(
    await from(app, `/api/v1/actions/${launch.name}?entity_key=${KEY}`, {
      headers: { cookie },
    }),
  )) as unknown as Asked;
  const answer = await post(cookie, launch.name, {
    entity_key: KEY,
    fields,
    press_id: randomUUID(),
    row_digest: shown.row.digest,
  });
  expect(answer.status).toBe(202);
  return String((await body(answer)).send_id);
};
const paid = async (cookie: string, amount: number) =>
  post(cookie, pay.name, {
    entity_key: KEY,
    fields: { amount },
    press_id: randomUUID(),
  });

const take = async (id: string, knows: boolean | null = true) =>
  (
    await consumer.query<{ id: string | null }>(
      `select (public.action_send_take(p.id,p.connection,p.operation,p.body_digest,p.operation_digest${
        knows === null ? "" : `,${String(knows)}`
      })).id as id from public.action_send_pending p where p.id=$1`,
      [id],
    )
  ).rows[0]?.id ?? null;
const recorded = (status: number | null, write = true) => ({
  operation: "shop.update",
  status,
  ms: 3,
  write,
  started: true,
});
const ran = (calls: object[], message: string | null = null) =>
  JSON.stringify({
    status: "failed",
    cause: null,
    message,
    error: null,
    calls,
  });
const step = (id: string, number: number) =>
  consumer.query("select public.action_send_step($1,$2)", [id, number]);
const keep = (id: string, wrote = true, state: string = `{"job":"${STATE}"}`) =>
  consumer.query<{ may: boolean }>(
    "select public.action_send_finish_kept($1,$2,$3,$4::jsonb) as may",
    [
      id,
      state,
      wrote,
      ran(wrote ? [recorded(201), recorded(422)] : [recorded(422)], "Refused"),
    ],
  );
/** Taken by the sender, and in its second step. */
const runs = async (id: string) => {
  // The api's yes, for an action with a policy of its own.
  await consumer.query("select id from public.action_send_next(true)");
  await migrator.query(
    "select public.action_send_release(id,release_wanted_at) from action_send where id=$1 and needs_release",
    [id],
  );
  expect(await take(id)).toBe(id);
  await step(id, 1);
  await step(id, 2);
  return id;
};
/** The handler made the product and stopped in its second step, where it can go on. */
const stop = async (id: string) => {
  expect((await keep(await runs(id))).rows).toEqual([{ may: true }]);
  return id;
};
const stopped = async (cookie: string) => stop(await pressed(cookie));
const queuedPay = async (cookie: string, amount: number) => {
  const answer = await paid(cookie, amount);
  expect(answer.status).toBe(202);
  return String((await body(answer)).send_id);
};
const stoppedPay = async (cookie: string, amount: number) =>
  stop(await queuedPay(cookie, amount));
const read = async (cookie: string, id: string, served = app) =>
  body(
    await from(served, `/api/v1/actions/sends/${id}`, { headers: { cookie } }),
  );
const line = async (cookie: string, id: string, query = "") => {
  const { sends } = (await body(
    await from(app, `/api/v1/action-sends${query}`, { headers: { cookie } }),
  )) as { sends: Record<string, unknown>[] };
  return sends.find(({ send_id }) => send_id === id);
};
const refused = async (answer: Response) => {
  const { error, value, suggestion } = await body(answer);
  return { status: answer.status, error, value, told: typeof suggestion };
};
const not = (value: string) => ({
  status: 409,
  error: "actions.not_continued",
  value,
  told: "string",
});
const sends = async () =>
  (await migrator.query<{ id: string }>("select id from action_send")).rows
    .length;
/** What is left to go on with: the state, and the values of the row. */
const held = async () =>
  (
    await migrator.query<{ states: number; rows: number }>(
      "select (select count(*)::int from action_send_wait) as states,(select count(*)::int from action_send_row) as rows",
    )
  ).rows[0];
/** As if so many hours had passed since it stopped. */
const older = (id: string, hours: number) =>
  migrator.query(
    `update action_send set requested_at=requested_at-d,started_at=started_at-d,finished_at=finished_at-d,
       continue_until=continue_until-d from (select make_interval(hours=>$2) as d) gone where id=$1`,
    [id, hours],
  );
const clear = async () => {
  for (const table of [
    "action_total",
    "action_send_wait",
    "action_send_row",
    "action_send_result",
    "action_send_grant",
    "action_send",
    "paused",
  ])
    await migrator.query(`delete from ${table}`);
  await migrator.query("delete from audit_event where resource_kind='action'");
};

beforeAll(async () => {
  policy = startCerbosPolicy({}, { "actions/pay.yaml": POLICY });
  authorizer = createAuthorizer(policy.url);
  await database.start();
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,datasets,attrs) values
       ('model:products','model','semantic','products',array['sales'],'{}'),
       ('dimension:products.sku','dimension','semantic','sku',array['sales'],'{"primary_key":true,"type":"text"}'),
       ('dimension:products.price','dimension','semantic','price',array['sales'],'{"type":"number"}'),
       ('dbt_column:products.sku','dbt_column','mart','sku',array['sales'],'{}'),
       ('dbt_column:products.price','dbt_column','mart','price',array['sales'],'{}')
     on conflict(id) do update set datasets=excluded.datasets,attrs=excluded.attrs`,
  );
  await migrator.query(
    `insert into catalog_edge(child_id,parent_id,level,edge_type)
       select 'dimension:products.'||c,parent||case when parent like 'dbt%' then c else '' end,'column',kind
       from unnest(array['sku','price']) c,
         (values('model:products','contains'),('dbt_column:products.','reads')) e(parent,kind)
       on conflict do nothing`,
  );
  app = serve();
}, 180_000);
beforeEach(async () => {
  await clear();
  row = { sku: KEY, price: "120.50" };
  logged.length = 0;
});
afterAll(async () => {
  await clear();
  await migrator.query(
    "delete from catalog_edge where child_id like 'dimension:products.%'",
  );
  await migrator.query(
    "delete from catalog_node where id='model:products' or id like 'dimension:products.%' or id like 'dbt_column:products.%'",
  );
  policy.close();
  await Promise.all([auditPool.end(), database.stop()]);
});

describe("what a person confirms", () => {
  it("is the first send's action, row and values, with what of the row changed since", async () => {
    const cookie = await person();
    const id = await stopped(cookie);
    expect((await asked(cookie, id)).continues).toEqual({
      finished: ["Create the product"],
      fields: [{ name: "note", type: "text", value: "Mugs", unit: null }],
      changed: [],
      services: ["Example Shop"],
    });
    const { row: before } = await asked(cookie, id);
    row.price = "99.00";
    const now = await asked(cookie, id);
    expect(now.continues.changed).toEqual([{ name: PRICE, was: "120.50" }]);
    expect(now.row.columns).toMatchObject([{ name: PRICE, value: "99.00" }]);
    // Neither without looking nor with what was shown before.
    for (const row_digest of [undefined, before.digest])
      expect((await go(cookie, id, { row_digest })).status).toBe(409);
    expect([await sends(), await held()]).toEqual([1, { states: 1, rows: 1 }]);
    const next = await go(cookie, id, { row_digest: now.row.digest });
    const { send_id } = await body(next);
    const { rows } = await migrator.query(
      "select r.columns,s.fields,s.entity_key,s.action from action_send_row r join action_send s on s.id=r.send_id where s.id=$1",
      [send_id],
    );
    expect(rows).toEqual([
      {
        columns: { [PRICE]: "99.00" },
        fields: { note: "Mugs" },
        entity_key: KEY,
        action: launch.name,
      },
    ]);
  });

  it("is nothing the request may name", async () => {
    const cookie = await person();
    const id = await stopped(cookie);
    for (const extra of [
      { fields: { note: "Other" } },
      { entity_key: "SKU-2" },
      { state: {} },
    ])
      expect(await body(await go(cookie, id, extra))).toMatchObject({
        error: "invalid_body",
      });
    expect(await sends()).toBe(1);
  });
});

it("is continued by the person's own browser and by nothing they gave their sign-in to", async () => {
  const cookie = await person();
  const id = await stopped(cookie);
  const { user } = (await body(
    await from(app, "/api/auth/get-session", { headers: { cookie } }),
  )) as { user: { id: string } };
  const ask = vi.fn(() => Promise.reject(new Error("nothing is asked for")));
  const guarded = pressing(actions, { ask });
  // The row's digest is one service's own, so the same one shows it and is pressed.
  const served = serve(actions, { ask });
  const { row: shown } = (await body(
    await go(cookie, id, {}, "?dry_run=true", served),
  )) as unknown as Asked;
  const signIn = (client: string, via: "mcp" | "api"): Principal => ({
    kind: "person",
    id: user.id,
    roles: ["buyer", "viewer"],
    attributes: { markets: ["DK"] },
    via,
    client_id: client,
    connection: {
      kind: "oauth",
      id: client,
      sessionId: null,
      issuedAt: 0,
      expiresAt: 0,
    },
  });
  const press = { press_id: randomUUID(), row_digest: shown.digest };
  for (const [client, via] of [
    ["https://assistant.example.com/client.json", "mcp"],
    ["mb-cli", "api"],
    ["another-client", "api"],
  ] as const) {
    await expect(
      guarded.continueSend(signIn(client, via), randomUUID(), id, press, false),
      client,
    ).rejects.toMatchObject({
      status: 403,
      code: "assistants.press_required",
    });
    expect([await sends(), await held()]).toEqual([1, { states: 1, rows: 1 }]);
  }
  expect(ask).not.toHaveBeenCalled();
  const { rows } = await migrator.query(
    "select distinct decision,status from audit_event where resource_kind='action' and status='assistants.press_required'",
  );
  expect(rows).toEqual([
    { decision: "deny", status: "assistants.press_required" },
  ]);
  // The same press from the person's own browser goes on.
  const answer = await go(cookie, id, press, "", served);
  expect([answer.status, (await body(answer)).error]).toEqual([202, undefined]);
  expect(await sends()).toBe(2);
});

describe("a send that is continued", () => {
  it("is one more send, decided and granted anew, whose audit row names the first", async () => {
    const cookie = await person();
    const first = await stopped(cookie);
    const second = await stop(await continued(cookie, first));
    const third = await continued(cookie, second);
    const { rows } = await migrator.query<{
      id: string;
      after: unknown;
      grants: number;
    }>(
      // The api's own row of the press, under the request of the row its grant names.
      `select s.id,said.after,(select count(*)::int from action_send_grant) as grants
         from action_send s join action_send_grant g on g.send_id=s.id join audit_event e on e.id=g.audit_id
         join audit_event said on said.request_id=e.request_id and said.status='accepted'
         order by s.requested_at`,
    );
    expect(rows.map(({ id }) => id)).toEqual([first, second, third]);
    expect(rows[0]?.grants).toBe(3);
    expect(rows[0]?.after ?? {}).not.toHaveProperty("continues");
    expect(rows[1]?.after).toMatchObject({
      continues: { send: first, first },
    });
    expect(rows[2]?.after).toMatchObject({
      continues: { send: second, first },
    });
    const { rows: chain } = await migrator.query(
      "select chain_id,continued from action_send where id=$1",
      [third],
    );
    expect(chain).toEqual([{ chain_id: first, continued: 2 }]);
  });

  it("keeps the steps that finished, and counts none of them twice", async () => {
    const cookie = await person();
    const id = await stopped(cookie);
    expect(await read(cookie, id)).toMatchObject({
      effect: "part",
      steps: [
        { name: STEPS[0], state: "finished", finished: 1 },
        { name: STEPS[1], state: "stopped", finished: 0 },
      ],
      last_finished: STEPS[0],
    });
    const next = await continued(cookie, id);
    const waiting = await read(cookie, next);
    expect(waiting).toMatchObject({
      continues: id,
      steps: [{ name: STEPS[0], state: "finished", finished: 1 }],
    });
    expect(await take(next)).toBe(next);
    // One that ends before its handler names a step: the last that finished stands.
    await consumer.query(
      "select public.action_send_finish($1,'failed','handler_failed',null,$2::jsonb)",
      [next, ran([recorded(201), recorded(422)])],
    );
    expect(await read(cookie, next)).toMatchObject({
      // Never "none": the first send made the product.
      effect: "part",
      last_finished: STEPS[0],
      steps: [{ name: STEPS[0], state: "finished", finished: 1 }],
    });
  });

  it("counts a step that stopped once it finishes in the new one", async () => {
    const cookie = await person();
    const next = await continued(cookie, await stopped(cookie));
    expect(await take(next)).toBe(next);
    await step(next, 2);
    await step(next, 3);
    await consumer.query(
      "select public.action_send_finish($1,'done',null,null,$2::jsonb)",
      [
        next,
        JSON.stringify({
          status: "done",
          cause: null,
          message: null,
          error: null,
          calls: [
            recorded(201),
            { ...recorded(422), expected: true },
            recorded(200),
          ],
        }),
      ],
    );
    expect(await read(cookie, next)).toMatchObject({
      status: "done",
      effect: "all",
      steps: STEPS.map((name) => ({ name, state: "finished", finished: 1 })),
    });
  });

  it("gives what was kept to the next run once, and to nobody else", async () => {
    const cookie = await person("admin");
    const id = await stopped(cookie);
    const answers = [
      await read(cookie, id),
      await line(cookie, id),
      await line(cookie, id, "?everyone=true"),
      await asked(cookie, id),
    ];
    const next = await continued(cookie, id);
    answers.push(await read(cookie, id), await read(cookie, next));
    const { rows: written } = await migrator.query(
      "select t::text from audit_event t union all select t::text from action_send t union all select t::text from action_send_result t",
    );
    expect(JSON.stringify([answers, written, logged])).not.toContain(STATE);
    for (const query of [
      "select state from public.action_send_wait",
      `select state from public.action_send_wake('${next}')`,
      `select public.action_send_finish_kept('${next}','{"a":1}',false,'{}')`,
      `select public.action_send_held('${next}')`,
    ])
      await expect(pool.query(query)).rejects.toMatchObject({ code: "42501" });
    const wake = () =>
      consumer.query<{ state: string }>(
        "select state,calls,ran_ms,wrote,step_now from public.action_send_wake($1)",
        [next],
      );
    // Not before the new one is taken.
    expect((await wake()).rows).toEqual([]);
    expect(await take(next)).toBe(next);
    expect((await wake()).rows).toEqual([
      {
        state: `{"job":"${STATE}"}`,
        // A run that was allowed anew has all its calls and time.
        calls: 0,
        ran_ms: 0,
        wrote: true,
        step_now: null,
      },
    ]);
    expect((await wake()).rows).toEqual([]);
  });

  it("is told only to whoever sent it, while it can be done", async () => {
    const cookie = await person("admin");
    const other = await person("admin");
    const id = await stopped(cookie);
    const until = { continue_until: expect.any(String) as string };
    expect(await read(cookie, id)).toMatchObject(until);
    expect(await line(cookie, id)).toMatchObject(until);
    expect(await read(other, id)).not.toHaveProperty("continue_until");
    expect(await line(other, id, "?everyone=true")).not.toHaveProperty(
      "continue_until",
    );
    const next = await continued(cookie, id);
    const told = await read(cookie, id);
    expect(told).toMatchObject({ continued_by: next });
    expect(told).not.toHaveProperty("continue_until");
  });
});

describe("a Continue is refused", () => {
  it("to anybody else, as a send that is not there", async () => {
    const id = await stopped(await person());
    for (const cookie of [await person(), await person("admin")]) {
      expect(await refused(await go(cookie, id))).toMatchObject({
        status: 404,
        error: "action_not_found",
      });
    }
    expect((await go(await person(), randomUUID())).status).toBe(404);
    await expect(
      pool.query(
        "select public.action_send_continue_problem($1,$2,'service_account') as problem",
        [id, "reporting"],
      ),
    ).resolves.toMatchObject({ rows: [{ problem: "missing" }] });
    expect([await sends(), await held()]).toEqual([1, { states: 1, rows: 1 }]);
  });

  it("where they signed out everywhere since, and the send that goes on too", async () => {
    const cookie = await person();
    const id = await stopped(cookie);
    const { id: who } = await body(
      await from(built.rest, "/api/v1/whoami", { headers: { cookie } }),
    );
    // As after they signed in again.
    const signedOut = () =>
      migrator.query("insert into oauth_revocation(user_id) values($1)", [who]);
    await signedOut();
    expect(await refused(await go(cookie, id))).toEqual(not("access"));
    expect(await read(cookie, id)).not.toHaveProperty("continue_until");
    // What they ask for after it counts as theirs again.
    await migrator.query(
      "update oauth_revocation set revoked_at=now()-interval '1 day' where user_id=$1",
      [who],
    );
    const next = await continued(cookie, id);
    await signedOut();
    expect(await take(next)).toBeNull();
    expect(
      (
        await migrator.query("select reason from action_send where id=$1", [
          next,
        ])
      ).rows,
    ).toEqual([{ reason: "access_changed" }]);
  });

  it("where a value is another one or a role is gone", async () => {
    const cookie = await person("no_permissions");
    const id = await stopped(cookie);
    const { id: who } = await body(
      await from(built.rest, "/api/v1/whoami", { headers: { cookie } }),
    );
    const holds = (roles: string[], attributes: object) =>
      migrator.query(
        `update access_assignment a set roles=$2,attributes=$3,revision=revision+1 from "user" u where u.id=$1 and a.email=u.email`,
        [who, roles, JSON.stringify(attributes)],
      );
    // One role the action does not ask for: they still may press it, and not continue.
    const all = ["buyer", "viewer", "no_permissions"];
    for (const [roles, attributes] of [
      [all, { markets: ["SE"] }],
      // One market more is refused as well: it is not what the first send was asked with.
      [all, { markets: ["DK", "SE"] }],
      [["buyer", "viewer"], { markets: ["DK"] }],
    ] as const) {
      await holds([...roles], attributes);
      expect(await refused(await go(cookie, id))).toEqual(not("access"));
      // Nor is it offered to them meanwhile.
      expect(await read(cookie, id)).not.toHaveProperty("continue_until");
      expect(await line(cookie, id)).not.toHaveProperty("continue_until");
    }
    // Without the action's own role, or the one that reads the row, as any press of it is.
    for (const role of ["viewer", "buyer"]) {
      await holds([role], { markets: ["DK"] });
      expect([403, 404], role).toContain((await go(cookie, id)).status);
    }
    await holds(all, { markets: ["DK"] });
    await continued(cookie, id);
  });

  it("after a call nobody can tell of, and where it did not stop to go on", async () => {
    const cookie = await person();
    const lost = await pressed(cookie);
    expect(await refused(await go(cookie, lost))).toEqual(not("nothing"));
    await take(lost);
    expect(await refused(await go(cookie, lost))).toEqual(not("nothing"));
    await consumer.query(
      "select public.action_send_finish($1,'failed','sender_failed',null,$2::jsonb)",
      [lost, ran([recorded(201), recorded(null)])],
    );
    expect(await refused(await go(cookie, lost))).toEqual(not("untold"));
    expect(await read(cookie, lost)).not.toHaveProperty("continue_until");
    const plain = await pressed(cookie);
    await take(plain);
    await consumer.query(
      "select public.action_send_finish($1,'failed','destination_refused',null,$2::jsonb)",
      [plain, ran([recorded(422)])],
    );
    expect(await refused(await go(cookie, plain))).toEqual(not("nothing"));
    // Nor does the database hold one for a send that ended any other way.
    await expect(
      migrator.query(
        "update action_send set continue_until=finished_at+interval '1 hour' where id=$1",
        [lost],
      ),
    ).rejects.toMatchObject({ constraint: "action_send_continue_until_check" });
    // Kept beside such a call all the same, by a sender in error: it is not offered.
    const odd = await pressed(cookie);
    await take(odd);
    await consumer.query(
      `select public.action_send_finish_kept($1,'{"a":1}',true,$2::jsonb)`,
      [odd, ran([recorded(201), recorded(null)])],
    );
    expect(await read(cookie, odd)).not.toHaveProperty("continue_until");
  });

  it("where the calls do not bear it out, whatever the sender keeps or the row says", async () => {
    const cookie = await person();
    for (const calls of [
      [recorded(201), recorded(null)],
      [recorded(201), recorded(500)],
      [recorded(201), recorded(408)],
      [recorded(201), recorded(500, false)],
      [recorded(201), { ...recorded(200), refused: true }],
      [recorded(201), { ...recorded(200), unclear: true }],
      // Nothing was done: starting again is the same.
      [recorded(422)],
      [recorded(200, false), recorded(422)],
      [],
    ]) {
      const id = await pressed(cookie);
      expect(await take(id)).toBe(id);
      const { rows } = await consumer.query(
        `select public.action_send_finish_kept($1,'{"a":1}',true,$2::jsonb) as may`,
        [id, ran(calls)],
      );
      expect(rows).toEqual([{ may: false }]);
      expect(await held()).toEqual({ states: 0, rows: 0 });
      // As if it had been kept: it is judged again where it is offered and at the press.
      await migrator.query(
        "update action_send set continue_until=finished_at+interval '1 hour' where id=$1",
        [id],
      );
      await migrator.query(
        `insert into action_send_wait(send_id,state,calls,ran_ms) values($1,'{"a":1}',0,0)`,
        [id],
      );
      expect(await read(cookie, id)).not.toHaveProperty("continue_until");
      expect(await line(cookie, id)).not.toHaveProperty("continue_until");
      expect(await refused(await go(cookie, id))).toEqual(not("untold"));
      await clear();
    }
  });

  it("where what it kept is gone within its day, and not for its time", async () => {
    const cookie = await person();
    for (const table of ["action_send_wait", "action_send_result"]) {
      const id = await stopped(cookie);
      await migrator.query(`delete from ${table} where send_id=$1`, [id]);
      expect(await read(cookie, id)).not.toHaveProperty("continue_until");
      expect(await refused(await go(cookie, id))).toEqual(not("nothing"));
    }
  });

  it("where its action, its handler or its connection is another one now", async () => {
    const cookie = await person();
    const id = await stopped(cookie);
    const others = [
      { handler_digest: "b".repeat(64) },
      { steps: [...STEPS, "Tell the team"] },
      { target: { connection: "shop", handler: "other_product" } },
    ].map((over) => serve([{ ...launch, ...over }, pay]));
    // The files are the same, and CONNECTION_ORIGINS gives another origin.
    const moved = connections.map((each) => ({
      ...each,
      deployed_origin: "https://shop.elsewhere.test",
    }));
    for (const other of [...others, serve(undefined, undefined, moved)]) {
      expect(await read(cookie, id, other)).not.toHaveProperty(
        "continue_until",
      );
      const { row: shown } = (await body(
        await go(cookie, id, {}, "?dry_run=true", other),
      )) as unknown as Partial<Asked>;
      expect(
        await refused(
          await go(cookie, id, { row_digest: shown?.digest }, "", other),
        ),
      ).toEqual(not("changed"));
    }
    expect((await go(cookie, id, {}, "", serve([pay]))).status).toBe(409);
    expect([await sends(), await held()]).toEqual([1, { states: 1, rows: 1 }]);
    // Its words may change: a label is not what it does.
    const words = serve([{ ...launch, label: "Put in the shop" }, pay]);
    const { row: shown } = (await body(
      await go(cookie, id, {}, "?dry_run=true", words),
    )) as unknown as Asked;
    expect(
      (await go(cookie, id, { row_digest: shown.digest }, "", words)).status,
    ).toBe(202);
  });

  it("while its service is paused, and afterwards it goes on", async () => {
    const cookie = await person();
    const id = await stopped(cookie);
    const { row: shown } = await asked(cookie, id);
    await migrator.query(
      "insert into paused(name,paused_by) values('shop','operator')",
    );
    // It stays on offer, since a pause ends: the press says that it is paused.
    expect(await read(cookie, id)).toHaveProperty("continue_until");
    expect(
      await refused(await go(cookie, id, { row_digest: shown.digest })),
    ).toMatchObject({ error: "actions.paused" });
    expect(await held()).toEqual({ states: 1, rows: 1 });
    await migrator.query("delete from paused");
    await continued(cookie, id);
  });

  it("after 24 hours, and not a moment before", async () => {
    const cookie = await person();
    const [early, late] = [await stopped(cookie), await stopped(cookie)];
    await older(early, 23);
    await older(late, 24);
    expect(await refused(await go(cookie, late))).toEqual(not("late"));
    expect(await read(cookie, late)).not.toHaveProperty("continue_until");
    await continued(cookie, early);
  });

  it("the second time, also of two at the same moment", async () => {
    const cookie = await person();
    const id = await stopped(cookie);
    const { row: shown } = await asked(cookie, id);
    const press = { press_id: randomUUID(), row_digest: shown.digest };
    const both = await Promise.all([
      go(cookie, id, press),
      go(cookie, id, { row_digest: shown.digest }),
    ]);
    expect(both.map(({ status }) => status).sort()).toEqual([202, 409]);
    const lost = both.find(({ status }) => status === 409);
    if (lost === undefined) throw new Error("both ran");
    expect(await refused(lost)).toEqual(not("again"));
    expect(await sends()).toBe(2);
    expect(await refused(await go(cookie, id))).toEqual(not("again"));
  });

  it("not for the same press again, which names the send it queued", async () => {
    const cookie = await person();
    const id = await stopped(cookie);
    const { row: shown } = await asked(cookie, id);
    const press = { press_id: randomUUID(), row_digest: shown.digest };
    const first = await body(await go(cookie, id, press));
    expect(await body(await go(cookie, id, press))).toMatchObject({
      send_id: first.send_id,
      repeated: true,
    });
    // That press is a Continue, and never an ordinary one of the same values.
    const plain = await post(cookie, launch.name, {
      entity_key: KEY,
      fields: { note: "Mugs" },
      ...press,
    });
    expect(plain.status).toBe(409);
    expect(await sends()).toBe(2);
  });

  it("not for the same press twice at the same moment, which is told the one send", async () => {
    const cookie = await person();
    const id = await stopped(cookie);
    const { row: shown } = await asked(cookie, id);
    const press = { press_id: randomUUID(), row_digest: shown.digest };
    // The first is queued between the second's look for its own press and its next question.
    const query = pool.query.bind(pool) as (...asked: unknown[]) => unknown;
    let first: Awaited<ReturnType<typeof body>> | undefined;
    let began = false;
    const asks = async (...given: unknown[]) => {
      if (!began && String(given[0]).includes("continue_problem($1")) {
        began = true;
        first = await body(await go(cookie, id, press));
      }
      return query(...given);
    };
    const between = vi
      .spyOn(pool, "query")
      .mockImplementation((...given: unknown[]) => asks(...given) as never);
    const second = await body(await go(cookie, id, press)).finally(() => {
      between.mockRestore();
    });
    expect(first?.send_id).toEqual(expect.any(String));
    expect(second).toMatchObject({ send_id: first?.send_id, repeated: true });
    expect(await sends()).toBe(2);
  });

  it("once it was continued five times, and the sixth stop keeps nothing", async () => {
    const cookie = await person();
    let id = await stopped(cookie);
    for (let time = 1; time <= 4; time++)
      id = await stop(await continued(cookie, id));
    id = await continued(cookie, id);
    expect(await take(id)).toBe(id);
    expect((await keep(id)).rows).toEqual([{ may: false }]);
    expect(await refused(await go(cookie, id))).toEqual(not("often"));
    expect(await read(cookie, id)).not.toHaveProperty("continue_until");
    expect(await held()).toEqual({ states: 0, rows: 0 });
    await expect(
      migrator.query("update action_send set continued=6 where id=$1", [id]),
    ).rejects.toMatchObject({ constraint: "action_send_continues_check" });
  });

  it("by the database too, whatever the api asks of it", async () => {
    const cookie = await person();
    const id = await stopped(cookie);
    // Another action, other values: the two are compared there, not on the api's word.
    const other = await pressed(cookie, { note: "Other" });
    const later = async (send: string) => {
      const client = await migrator.connect();
      try {
        await client.query("begin");
        await client.query(
          "update action_send_grant set issued_at=issued_at where send_id=$1",
          [send],
        );
        return await client.query("select public.action_send_continue($1,$2)", [
          send,
          id,
        ]);
      } finally {
        await client.query("rollback");
        client.release();
      }
    };
    await expect(later(other)).rejects.toMatchObject({
      constraint: "action_send_continue_changed",
    });
    // A send of its own from before is not made to go on from one either.
    await expect(
      pool.query("select public.action_send_continue($1,$2)", [
        await pressed(cookie),
        id,
      ]),
    ).rejects.toMatchObject({ constraint: "action_send_press_used" });
    // Nor one that was queued since this transaction began, by another one.
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("select now()");
      const plain = await pressed(cookie);
      await expect(
        client.query("select public.action_send_continue($1,$2)", [plain, id]),
      ).rejects.toMatchObject({ constraint: "action_send_press_used" });
    } finally {
      await client.query("rollback");
      client.release();
    }
    for (const state of [
      "{}",
      " { } ",
      "[1]",
      "not json",
      `{"a":"${"x".repeat(8192)}"}`,
    ]) {
      const send = await pressed(cookie);
      await take(send);
      await expect(keep(send, true, state)).rejects.toMatchObject({
        constraint: "action_send_wait_state_check",
        // No word of it for the server's log.
        detail: undefined,
      });
    }
    // What jsonb cannot hold is never read as that. The sender refuses it in words.
    const odd = await pressed(cookie);
    await take(odd);
    await expect(
      keep(odd, true, String.raw`{"a":"\u0000"}`),
    ).resolves.toMatchObject({ rows: [{ may: true }] });
  });

  it("nor is a state a wait cannot keep written to the server's log", async () => {
    const cookie = await person();
    for (const [state, calls] of [
      ["[1]", 1],
      [`{"a":"${"x".repeat(8192)}"}`, 1],
      ['{"a":1}', 1001],
    ] as const) {
      const id = await pressed(cookie);
      await take(id);
      await expect(
        consumer.query(
          "select public.action_send_wait($1,5,600,3,$2,$3,1,true,$4::jsonb)",
          [id, state, calls, ran([recorded(201)])],
        ),
      ).rejects.toMatchObject({
        constraint: "action_send_wait_state_check",
        detail: undefined,
      });
    }
  });
});

describe("the totals of an action", () => {
  const used = async () =>
    (
      await migrator.query<{ used: string }>(
        "select public.action_total_used('pay_supplier','paid','EUR','person',(select min(requested_by) from action_send),true,86400)::text as used",
      )
    ).rows[0]?.used;

  it("count a chain once, in the place of the send it goes on from", async () => {
    const cookie = await person();
    const id = await stoppedPay(cookie, 600);
    expect(await used()).toBe("600");
    // The same amount as another press is over the limit, and as a Continue it is not.
    expect((await paid(cookie, 600)).status).toBe(403);
    const next = String((await body(await go(cookie, id, {}))).send_id);
    expect(await used()).toBe("600");
    expect((await paid(cookie, 401)).status).toBe(403);
    expect((await paid(cookie, 400)).status).toBe(202);
    expect(await used()).toBe("1000");
    // And once more, after it stopped again.
    await stop(next);
    expect((await go(cookie, next)).status).toBe(202);
    expect(await used()).toBe("1000");
  });

  it("hold nothing for a first send that did nothing, which has no Continue", async () => {
    const cookie = await person();
    const id = await runs(await queuedPay(cookie, 600));
    expect((await keep(id, false)).rows).toEqual([{ may: false }]);
    expect(await used()).toBe("0");
    expect(await refused(await go(cookie, id))).toEqual(not("nothing"));
    expect((await paid(cookie, 1000)).status).toBe(202);
    expect(await used()).toBe("1000");
    expect(await held()).toMatchObject({ states: 0 });
  });

  it("are asked anew where the first send no longer counts", async () => {
    const cookie = await person();
    const id = await stoppedPay(cookie, 600);
    // Its amount has left the window of a day, and what it kept has not run out.
    await migrator.query(
      "update action_total set reserved_at=reserved_at-interval '25 hours'",
    );
    expect(await used()).toBe("0");
    expect((await paid(cookie, 500)).status).toBe(202);
    expect((await go(cookie, id)).status).toBe(403);
    expect(await used()).toBe("500");
    expect(await held()).toMatchObject({ states: 1 });
  });

  it("let no two presses at the same moment past a limit", async () => {
    const cookie = await person();
    const id = await stoppedPay(cookie, 600);
    await Promise.all([
      go(cookie, id),
      go(cookie, id),
      paid(cookie, 300),
      paid(cookie, 300),
    ]);
    expect(Number(await used())).toBeLessThanOrEqual(1000);
  });
});

describe("a sender from before", () => {
  it("is given no send that goes on from another, and the rest as always", async () => {
    const cookie = await person();
    const next = await continued(cookie, await stopped(cookie));
    const old = async () =>
      (
        await consumer.query<{ id: string }>(
          "select id from public.action_send_next()",
        )
      ).rows[0]?.id ?? null;
    expect(await old()).toBeNull();
    expect(await take(next, null)).toBeNull();
    expect(await take(next, false)).toBeNull();
    const plain = await pressed(cookie);
    expect(await old()).toBe(plain);
    expect(await take(plain, null)).toBe(plain);
    // What it was not given has not begun, and a newer sender takes it.
    const { rows } = await consumer.query(
      "select id from public.action_send_next(true)",
    );
    expect(rows).toEqual([{ id: next }]);
    expect(await take(next)).toBe(next);
  });

  it("lets it run out in words where no newer one comes", async () => {
    const cookie = await person();
    const next = await continued(cookie, await stopped(cookie));
    await migrator.query(
      "update action_send_grant set expires_at=now() where send_id=$1",
      [next],
    );
    await consumer.query("select id from public.action_send_next()");
    const told = await read(cookie, next);
    // What the first send did is still so, so this one is no plain failure.
    expect(told).toMatchObject({
      status: "unknown",
      reason: "grant_expired",
      effect: "part",
      last_finished: STEPS[0],
    });
    expect(told.advice).toMatch(
      /^It waited too long for the sender\. It cannot be continued any more\. /u,
    );
  });

  it("does not run one whose state is gone, as after a restore", async () => {
    const cookie = await person();
    const next = await continued(cookie, await stopped(cookie));
    await migrator.query("delete from action_send_wait");
    expect(await take(next)).toBeNull();
    expect(await read(cookie, next)).toMatchObject({
      status: "unknown",
      reason: "sender_failed",
    });
  });
});
