/**
 * An action on an app's operation: a person who holds the operation's permission runs
 * it, and nobody else, by no other word and through no list.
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
  onTestFinished,
} from "vitest";
import { withheld } from "../../test/assistant-ceiling.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { noLimit } from "../../test/no-limit.js";
import type { PolicyCerbos } from "../../test/policy-cerbos.js";
import {
  BASE,
  body,
  build,
  from,
  migrator,
  pool,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import { syncDatabase } from "../../test/sync-database.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import { actionResource, type CatalogAction } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createApp } from "../app.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createActionReleases } from "./action-release.js";
import { createActionService } from "./actions.js";
import { shellApp } from "./apps.js";
import { deliveryDeclaration } from "./delivery-configuration.js";
import { createRecordStore } from "./record-store.js";
import { mayRunEach } from "./visibility.js";

const target = {
  app: "purchasing",
  operation: "approve_order",
  label: "Purchasing",
  object: "purchase_order",
  permission: "edit_orders",
  roles: ["buyer"],
  sensitive: false,
  digest: "a".repeat(64),
};
const approve: CatalogAction = {
  name: "approve_order",
  label: "Approve order",
  roles: [],
  fields: [{ name: "comment", type: "text", max: 500 }],
  target,
};
/** The same permission, and a rule on what is typed. */
const limited: CatalogAction = {
  ...approve,
  name: "approve_amount",
  policy: "approve",
  decide_on: { fields: ["amount"] },
  fields: [
    { name: "amount", type: "number", required: true, min: 0, unit: "EUR" },
  ],
  target: { ...target, operation: "approve_amount" },
};
/** Another permission of the same app. */
const closing: CatalogAction = {
  ...approve,
  name: "close_books",
  target: {
    ...target,
    operation: "close_books",
    permission: "close_books",
    roles: ["finance_lead"],
  },
};
/** A permission that the project's own policy narrows. */
const narrowed: CatalogAction = {
  ...approve,
  name: "release_order",
  target: {
    ...target,
    operation: "release_order",
    permission: "release_orders",
    policy: "north_desk",
  },
};
const actions = [approve, limited, closing];
const POLICY = `
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: action
  version: approve
  rules:
    - actions: [submit]
      effect: EFFECT_ALLOW
      roles: [buyer]
      condition:
        match:
          expr: R.attr.app == "purchasing" && R.attr.fields.amount <= 1000.0
`;

const NORTH_DESK = `
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: action
  version: north_desk
  rules:
    - actions: [submit]
      effect: EFFECT_ALLOW
      roles: ["*"]
      condition:
        match:
          expr: >-
            "north" in P.attr.desks && R.attr.app == "purchasing" &&
            R.attr.permission == "release_orders"
`;

const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const database = syncDatabase();
const built = build([]);
let policy: PolicyCerbos;
let authorizer: Authorizer;

const serve = (by = authorizer, declared: readonly CatalogAction[] = actions) =>
  createActionService({
    assistants: "run_at_once",
    pool,
    logger,
    authorizer: by,
    audit,
    actions: [...declared],
    connections: [],
    recordTypes: [],
    records: createRecordStore(pool, by, {
      actions: [...declared],
      record_types: [],
    }),
    limiter: noLimit,
    catalog: { names: () => [], attributes: () => Promise.resolve(null) },
  });
const appOf = (by = authorizer, auth = built.auth) =>
  createApp({
    pool,
    auth,
    logger,
    gitSha: "test",
    actionService: serve(by),
  });
type App = ReturnType<typeof appOf>;
const press = (
  app: App,
  who: Record<string, string>,
  name = approve.name,
  {
    query = "",
    ...payload
  }: { query?: string; fields?: object; entity_key?: string | undefined } = {},
) =>
  from(app, `/api/v1/actions/${name}${query}`, {
    method: "POST",
    headers: { origin: BASE, "content-type": "application/json", ...who },
    body: JSON.stringify({
      entity_key: "PO-1042",
      fields: {},
      press_id: randomUUID(),
      ...payload,
    }),
  });
const person = async (roles: string[], assigned = {}) => ({
  cookie: await signIn(built, roles, assigned),
});
const sends = async () =>
  (
    await migrator.query<{ status: string; reason: string | null }>(
      "select status,reason from action_send order by requested_at",
    )
  ).rows;
/** The sender's part, by its own database role: takes what is pending, or cannot. */
const take = async (digest = target.digest) =>
  (
    await database.consumer.query<{
      id: string | null;
      requested_attributes: unknown;
    }>(
      "select t.id,t.requested_attributes from public.action_send_pending p, public.action_send_take(p.id,p.connection,p.operation,p.body_digest,$1) t",
      [digest],
    )
  ).rows[0];
const change = async (roles: string[] | null, attributes: object | null) => {
  const { rowCount } = await migrator.query(
    'update access_assignment a set roles=coalesce($1::text[],a.roles),attributes=coalesce($2::jsonb,a.attributes),revision=revision+1 from "user" u, action_send s where u.id=s.requested_by and a.email=u.email',
    [roles, attributes === null ? null : JSON.stringify(attributes)],
  );
  expect(rowCount).toBe(1);
};
const clear = async () => {
  await migrator.query("delete from paused");
  await migrator.query("delete from action_send_grant");
  await migrator.query("delete from action_send");
  await migrator.query("delete from audit_event where resource_kind='action'");
};
beforeAll(async () => {
  policy = startCerbosPolicy(
    {},
    {
      "actions/approve.yaml": POLICY,
      "actions/north_desk.yaml": NORTH_DESK,
    },
  );
  authorizer = createAuthorizer(policy.url);
  await database.start();
}, 180_000);
beforeEach(clear);
afterAll(async () => {
  await clear();
  policy.close();
  await Promise.all([auditPool.end(), database.stop()]);
});

describe("who runs it", () => {
  it("is whoever holds the permission, on the key alone", async () => {
    const buyer = await person(["buyer"], { markets: ["DK"] });
    const dry = await press(appOf(), buyer, approve.name, {
      query: "?dry_run=true",
    });
    expect(dry.status).toBe(200);
    expect(await sends()).toEqual([]);
    expect((await press(appOf(), buyer)).status).toBe(202);
    const { rows } = await migrator.query(
      "select connection,operation,operation_digest,entity_key,action_entity,key_dimension,required_datasets,requested_attributes from action_send",
    );
    expect(rows).toEqual([
      {
        connection: "purchasing",
        operation: "approve_order",
        operation_digest: target.digest,
        entity_key: "PO-1042",
        action_entity: null,
        key_dimension: null,
        required_datasets: [],
        requested_attributes: { markets: ["DK"] },
      },
    ]);
  });

  it("is nobody else, not an administrator and not another permission's holder", async () => {
    for (const roles of [["viewer"], ["admin"], ["finance_lead"]]) {
      const who = await person(roles);
      for (const query of ["", "?dry_run=true"]) {
        const refused = await press(appOf(), who, approve.name, { query });
        expect(refused.status).toBe(404);
        expect(await body(refused)).toMatchObject({
          error: "action_not_found",
        });
      }
      const limits = await from(appOf(), "/api/v1/actions/approve_order", {
        headers: who,
      });
      expect(limits.status).toBe(404);
    }
    expect(await sends()).toEqual([]);
  });

  it("is refused without a key", async () => {
    const buyer = await person(["buyer"]);
    const refused = await press(appOf(), buyer, approve.name, {
      entity_key: undefined,
    });
    expect(refused.status).toBe(400);
    expect(await body(refused)).toMatchObject({ field: "entity_key" });
  });

  it("is never whom only `run` lets in", async () => {
    // A project whose shared policy lets everybody run every action.
    const runs: Authorizer = {
      ...authorizer,
      authorize: async (principal, action, resources, options) => {
        const answers = await authorizer.authorize(
          principal,
          action,
          resources,
          options,
        );
        return resources.map(
          ({ kind }, index) => kind === "action" || answers[index] === true,
        );
      },
    };
    const viewer = await person(["viewer"]);
    expect((await press(appOf(runs), viewer)).status).toBe(404);
    const principal: Principal = {
      kind: "person",
      id: "somebody",
      roles: ["viewer"],
      attributes: {},
      via: "browser",
      client_id: null,
    };
    expect(await mayRunEach(runs, principal, actions, actions)).toEqual([
      false,
      false,
      false,
    ]);
    // Asked as another action is, it opens to nobody.
    expect(
      await authorizer.authorize(
        { ...principal, roles: ["buyer", "admin"] },
        "run",
        [actionResource(approve)],
      ),
    ).toEqual([false]);
  });

  it("is only whom the permission's own policy lets in too, at the press and in a list", async () => {
    const app = createApp({
      pool,
      auth: built.auth,
      logger,
      gitSha: "test",
      actionService: serve(authorizer, [approve, narrowed]),
    });
    const listed = (roles: string[], desks: string[], action = narrowed) =>
      mayRunEach(
        authorizer,
        {
          kind: "person",
          id: "somebody",
          roles,
          attributes: { desks },
          via: "browser",
          client_id: null,
        },
        [approve, action],
        [approve, action],
      );
    const north = await person(["buyer"], { desks: ["north"] });
    expect((await press(app, north, narrowed.name)).status).toBe(202);
    expect(await listed(["buyer"], ["north"])).toEqual([true, true]);
    await clear();
    // The role alone does not do, and neither does the value alone.
    for (const [roles, desk] of [
      ["buyer", "south"],
      ["viewer", "north"],
    ] as const) {
      const who = await person([roles], { desks: [desk] });
      for (const query of ["", "?dry_run=true"])
        expect((await press(app, who, narrowed.name, { query })).status).toBe(
          404,
        );
      expect(await listed([roles], [desk])).toEqual([roles === "buyer", false]);
    }
    expect(await sends()).toEqual([]);
    // Without its file nobody holds it.
    const missing = {
      ...narrowed,
      target: { ...narrowed.target, policy: "not_there" },
    } as CatalogAction;
    expect(await listed(["buyer"], ["north"], missing)).toEqual([true, false]);
  });

  it("is decided once for two operations with one permission", async () => {
    const buyer: Principal = {
      kind: "person",
      id: "somebody",
      roles: ["buyer"],
      attributes: {},
      via: "browser",
      client_id: null,
    };
    expect(await mayRunEach(authorizer, buyer, actions, actions)).toEqual([
      true,
      true,
      false,
    ]);
  });
});

describe("a ceiling on assistants", () => {
  const buyer: Principal = {
    kind: "person",
    id: "somebody",
    roles: ["buyer"],
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: "s-1" },
  };
  /** The same person through mb. */
  const theirs: Principal = {
    ...buyer,
    via: "api",
    client_id: "mb-cli",
    connection: {
      kind: "oauth",
      id: "mb-cli",
      sessionId: "s-1",
      issuedAt: 0,
      expiresAt: 4_102_444_800,
    },
  };
  const dryRun = (by: Authorizer, who: Principal) =>
    serve(by).run(
      who,
      randomUUID(),
      approve.name,
      { entity_key: "PO-1042", fields: {}, press_id: randomUUID() },
      true,
    );

  it("takes nothing from a press as shipped", async () => {
    await expect(dryRun(authorizer, theirs)).resolves.toBeDefined();
  });

  it.each([
    'R.attr.kind == "app_permission" && R.attr.name == "purchasing.edit_orders"',
    'R.attr.action == "approve_order"',
  ])(
    "refuses an assistant's press where it says %s",
    async (rule) => {
      const lower = startCerbosPolicy({
        "assistant.yaml": withheld(rule, "ask"),
      });
      onTestFinished(() => {
        lower.close();
      });
      const by = createAuthorizer(lower.url);
      await expect(dryRun(by, buyer)).resolves.toBeDefined();
      await expect(dryRun(by, theirs)).rejects.toMatchObject({
        code: "action_not_found",
      });
      expect(await sends()).toEqual([]);
    },
    120_000,
  );
});

describe("a service account", () => {
  /** Whatever a project made of its policies. */
  const everything = (): Authorizer => ({
    ...authorizer,
    authorize: (_who, _what, resources) =>
      Promise.resolve(resources.map(() => true)),
  });

  it("is refused with its key, a dry run too, though the policy says yes", async () => {
    const account = await withApiKeys({ roles: ["buyer"] });
    const { key } = await account.make();
    const app = appOf(everything(), account.built.auth);
    const who = { authorization: `Bearer ${key}` };
    for (const query of ["", "?dry_run=true"])
      expect(
        (await press(app, who, approve.name, { query })).status,
      ).toBeGreaterThanOrEqual(400);
    expect(await sends()).toEqual([]);
  });

  it.each(["api", "mcp", "cli", "browser"] as const)(
    "runs nothing and is offered nothing through %s",
    async (via) => {
      const account: Principal = {
        kind: "service_account",
        id: "purchasing_backend",
        roles: ["buyer"],
        attributes: { principal_kind: ["person"] },
        via,
        client_id: "sa:test",
      };
      const by = everything();
      expect(await mayRunEach(by, account, actions, actions)).toEqual([
        false,
        false,
        false,
      ]);
      const service = serve(by);
      for (const dryRun of [true, false])
        await expect(
          service.run(
            account,
            randomUUID(),
            approve.name,
            { entity_key: "PO-1", fields: {}, press_id: randomUUID() },
            dryRun,
          ),
        ).rejects.toMatchObject({ status: 404 });
      await expect(
        service.limits(account, randomUUID(), approve.name, {}),
      ).rejects.toMatchObject({ status: 404 });
      expect(await sends()).toEqual([]);
    },
  );
});

describe("between the click and the send", () => {
  it("a role that was taken away stops it", async () => {
    const buyer = await person(["buyer", "viewer"]);
    expect((await press(appOf(), buyer)).status).toBe(202);
    await change(["viewer"], null);
    expect((await take())?.id).toBeNull();
    expect(await sends()).toEqual([
      { status: "failed", reason: "access_changed" },
    ]);
  });

  it("an assigned value that changed stops it", async () => {
    const buyer = await person(["buyer"], { markets: ["DK"] });
    expect((await press(appOf(), buyer)).status).toBe(202);
    await change(null, { markets: ["SE"] });
    expect((await take())?.id).toBeNull();
    expect(await sends()).toEqual([
      { status: "failed", reason: "access_changed" },
    ]);
  });

  it("another declaration is not taken, and the values that were checked come with the right one", async () => {
    const buyer = await person(["buyer"], { markets: ["DK"] });
    expect((await press(appOf(), buyer)).status).toBe(202);
    expect((await take("b".repeat(64)))?.id).toBeNull();
    const taken = await take();
    expect(taken?.id).not.toBeNull();
    expect(taken?.requested_attributes).toEqual({ markets: ["DK"] });
  });

  it("a deployment that changed it cancels what waits", () => {
    const declare = (declared: CatalogAction[]) =>
      deliveryDeclaration("shop", { actions: declared, connections: [] }, []);
    const before = declare([approve]);
    expect(before.actions).toEqual([
      `approve_order/purchasing/approve_order/${target.digest}`,
    ]);
    const moved = { ...approve, target: { ...target, digest: "b".repeat(64) } };
    expect(declare([moved]).digest).not.toBe(before.digest);
  });

  it("one with a policy is asked about again, the permission first", async () => {
    const drain = () =>
      createActionReleases({
        actions,
        connections: [],
        pool,
        listener: () => pool.connect(),
        decision: serve().decision,
        access: built.access,
        audit,
        logger,
      }).drain();
    const buyer = await person(["buyer"]);
    const over = await press(appOf(), buyer, limited.name, {
      fields: { amount: 1001 },
    });
    expect(over.status).toBe(403);
    for (const outcome of ["released", "refused"]) {
      await clear();
      const answer = await press(appOf(), buyer, limited.name, {
        fields: { amount: 900 },
      });
      expect(answer.status).toBe(202);
      // Nothing leaves before the api answered.
      expect((await take())?.id).toBeNull();
      await database.consumer.query("select public.action_send_next()");
      if (outcome === "refused") await change(["viewer"], null);
      expect(await drain()).toEqual([outcome]);
    }
  });
});

describe("a paused app", () => {
  const pause = (by = "gone") =>
    migrator.query(
      "insert into paused(name,paused_by) values('purchasing',$1)",
      [by],
    );
  const drain = () =>
    createActionReleases({
      actions,
      connections: [],
      pool,
      listener: () => pool.connect(),
      decision: serve().decision,
      access: built.access,
      audit,
      logger,
    }).drain();

  it("is refused at the press, by its label, and a person is told who paused it", async () => {
    const buyer = await person(["buyer"]);
    await person(["admin"]);
    const { rows } = await migrator.query<{ id: string }>(
      `update "user" set name='Example Admin'
        where id=(select id from "user" order by created_at desc limit 1)
        returning id`,
    );
    await pause(rows[0]?.id);
    for (const answer of [
      await press(appOf(), buyer),
      await press(appOf(), buyer, approve.name, { query: "?dry_run=true" }),
      await from(appOf(), "/api/v1/actions/approve_order", { headers: buyer }),
    ]) {
      expect(answer.status).toBe(409);
      expect(await body(answer)).toMatchObject({
        error: "actions.paused",
        message:
          "Purchasing is paused by Example Admin, so nothing is sent to it.",
        field: "app",
        value: "purchasing",
      });
    }
    // Who may not run it still learns nothing of it.
    const viewer = await person(["viewer"]);
    expect((await press(appOf(), viewer)).status).toBe(404);
    expect(await sends()).toEqual([]);
    await migrator.query("delete from paused");
    expect((await press(appOf(), buyer)).status).toBe(202);
  });

  it("ends a send that waits for its release as paused", async () => {
    const buyer = await person(["buyer"]);
    const answer = await press(appOf(), buyer, limited.name, {
      fields: { amount: 900 },
    });
    expect(answer.status).toBe(202);
    await database.consumer.query("select public.action_send_next()");
    await pause();
    expect(await drain()).toEqual(["refused"]);
    expect(await sends()).toEqual([{ status: "failed", reason: "paused" }]);
    const { rows } = await migrator.query(
      "select decision,status,reason from audit_event where resource_kind='action' and action='release'",
    );
    expect(rows).toEqual([
      { decision: "deny", status: "paused", reason: "paused" },
    ]);
  });

  it("is not handed to the sender: the take ends it unsent, its grant unspent", async () => {
    const buyer = await person(["buyer"]);
    expect((await press(appOf(), buyer)).status).toBe(202);
    await pause();
    expect((await take())?.id).toBeNull();
    expect(await sends()).toEqual([{ status: "failed", reason: "paused" }]);
    const { rows } = await migrator.query(
      "select s.started_at,g.consumed_at from action_send s join action_send_grant g on g.send_id=s.id",
    );
    expect(rows).toEqual([{ started_at: null, consumed_at: null }]);
  });
});

it("a sent line names the app and the key to who may still run it, and opens", async () => {
  const buyer = await person(["buyer", "viewer"]);
  const sent = await body(await press(appOf(), buyer));
  const line = async () => {
    const answer = await body(
      await from(appOf(), "/api/v1/action-sends", { headers: buyer }),
    );
    return (answer.sends as Record<string, unknown>[])[0];
  };
  expect(await line()).toMatchObject({
    label: "Approve order",
    on: { label: "Purchasing PO-1042", visible: true },
    when_done: { confirmed: true },
    opens: true,
  });
  const status = () =>
    from(appOf(), `/api/v1/actions/sends/${String(sent.send_id)}`, {
      headers: buyer,
    });
  expect(await body(await status())).toMatchObject({ status: "pending" });
  await change(["viewer"], null);
  const after = await line();
  expect(after).toMatchObject({ opens: false });
  expect(JSON.stringify(after)).not.toContain("PO-1042");
  expect((await status()).status).toBe(404);
});

it("tells the shell the app an action is sent to, so its dialog can name it", () => {
  const app = {
    name: "stockroom",
    label: "Stockroom",
    origin: "https://stockroom.example.com",
    owner: "ops@example.com",
    contract: "1",
    screens: {},
    permissions: {},
    actions: ["approve_order", "add_note", "send_order"],
  };
  const shown = shellApp(
    { app, held: [] },
    { id: "p-1", attributes: {} } as unknown as Principal,
    new Set(),
    new Map<
      string,
      { label: string; target?: object; fields?: CatalogAction["fields"] }
    >([
      ["approve_order", approve],
      [
        "send_order",
        {
          label: "Send order",
          target: { app: "purchasing", label: "Purchasing" },
          fields: [
            { name: "supplier", type: "text" },
            { name: "wanted_by", type: "date" },
            {
              name: "amount",
              type: "number",
              unit: "DKK",
            },
          ],
        },
      ],
      [
        "add_note",
        { label: "Add a note", target: { records: "product_note" } },
      ],
    ]),
    new Map(),
    [],
  );
  expect(shown.actions).toEqual([
    { name: "approve_order", label: "Approve order", to: "Purchasing" },
    { name: "add_note", label: "Add a note" },
    // And what a date and an amount need to be written out. A text needs nothing.
    {
      name: "send_order",
      label: "Send order",
      to: "Purchasing",
      fields: [
        { name: "wanted_by", type: "date" },
        { name: "amount", type: "number", unit: "DKK" },
      ],
    },
  ]);
});

it("names the other apps' entries an app may open apart from its pages", () => {
  const link = { app: "suppliers", opens: "supplier" };
  const shown = (
    links?: (string | typeof link)[],
    openable = new Set(["purchasing", "suppliers"]),
  ) =>
    shellApp(
      {
        app: {
          name: "purchasing",
          label: "Purchasing",
          origin: "https://purchasing.example.com",
          owner: "ops@example.com",
          contract: "1",
          screens: {},
          permissions: {},
          ...(links !== undefined && { links }),
        },
        held: [],
      },
      { id: "p-1", attributes: {} } as unknown as Principal,
      new Set(["products/overview"]),
      new Map(),
      new Map(),
      [],
      openable,
    );
  expect(shown(["products/overview", "finance/margins", link])).toMatchObject({
    pages: ["products/overview"],
    app_links: [link],
  });
  expect(shown()).not.toHaveProperty("app_links");
  // An app the person may not open is not named, and gaining it ends the frame.
  expect(shown([link], new Set(["purchasing"]))).not.toHaveProperty(
    "app_links",
  );
  expect(shown([link], new Set(["purchasing"])).version).not.toBe(
    shown([link]).version,
  );
  // A link added or taken away makes a drawn menu old.
  expect(shown([link]).version).not.toBe(shown([]).version);
});

it("makes a drawn menu old where an action on the app sends something else", () => {
  const app = {
    name: "purchasing",
    label: "Purchasing",
    origin: "https://purchasing.example.com",
    owner: "ops@example.com",
    contract: "1",
    screens: {},
    permissions: {},
  };
  const action = (to: string, digest: string, entity?: string) => ({
    name: "approve_order",
    label: "Approve order",
    fields: [],
    roles: [],
    ...(entity !== undefined && { entity }),
    target: {
      app: to,
      operation: "approve_order",
      label: "Purchasing",
      object: "purchase_order",
      permission: "edit_orders",
      roles: ["buyer"],
      sensitive: false,
      digest: digest.repeat(64),
    },
  });
  // The person runs none, and the app's file lists none: a table's row may
  // still carry one, so each counts.
  const version = (...declared: ReturnType<typeof action>[]) =>
    shellApp(
      { app, held: [] },
      { id: "p-1", attributes: {} } as unknown as Principal,
      new Set(),
      new Map(),
      new Map(),
      declared,
    ).version;
  const drawn = version(action("purchasing", "a"));

  expect(version(action("purchasing", "b"))).not.toBe(drawn);
  expect(version(action("purchasing", "a", "orders.order_id"))).not.toBe(drawn);
  expect(version()).not.toBe(drawn);
  // Another app's action is none of this one's.
  expect(version(action("purchasing", "a"), action("stockroom", "b"))).toBe(
    drawn,
  );
});
