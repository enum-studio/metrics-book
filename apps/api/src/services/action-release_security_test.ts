/**
 * An action with a policy of its own is decided on what is typed and on the row,
 * and asked about again just before it is sent. The database, not the api, holds
 * back a send that was not released.
 */
import { datasetAttributes } from "../../test/project-catalog.js";
import pg from "pg";
import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  BASE,
  body,
  build,
  declaration,
  from,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import type { PolicyCerbos } from "../../test/policy-cerbos.js";
import { syncDatabase } from "../../test/sync-database.js";
import { roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { noLimit } from "../../test/no-limit.js";
import { createApp } from "../app.js";
import {
  type Authorizer,
  createAuthorizer,
  type Question,
} from "../access/authorize.js";
import { withDecisionScope } from "../access/decision-scope.js";
import type { CatalogAction } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createActionEffects } from "./action-effects.js";
import {
  type ActionReleaseDeps,
  createActionReleases,
} from "./action-release.js";
import { readActionRow } from "./action-row-scope.js";
import { createActionService } from "./actions.js";
import type { DatasetCatalog, QueryService } from "./query.js";
import { createRecordStore } from "./record-store.js";
import { notFound, ServiceError, unavailable } from "./service-error.js";

const policy = (version: string, conditions: string[]) => `
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: action
  version: ${version}
  rules:
    - name: ${version}
      actions: [submit]
      effect: EFFECT_ALLOW
      roles: [account_manager]
      condition:
        match:
          all:
            of:
${conditions.map((each) => `              - expr: ${each}`).join("\n")}
      output:
        when:
          conditionNotMet: '"Over 1,000 needs a team lead."'
`;
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const database = syncDatabase();
const consumer = database.consumer;
const audit = createAuditLog(auditPool, pool);

const deal = {
  label: "Action",
  entity: "deals.deal",
  roles: ["account_manager"],
};
const note = { name: "note", type: "text" as const, max: 100 };
const actions: CatalogAction[] = [
  {
    ...deal,
    name: "refund_deal",
    policy: "refund",
    decide_on: { fields: ["amount"], row: ["deals.status", "deals.country"] },
    fields: [{ name: "amount", type: "number", required: true }, note],
    target: { connection: "crm", operation: "refund" },
  },
  {
    ...deal,
    name: "credit_deal",
    policy: "credit",
    decide_on: { fields: ["amount"] },
    fields: [{ name: "amount", type: "number", required: true }],
    target: { connection: "crm", operation: "refund" },
  },
  {
    ...deal,
    name: "pay_deal",
    policy: "pay",
    decide_on: { fields: ["amount"], row: ["deals.country", "deals.currency"] },
    fields: [
      {
        name: "amount",
        type: "number",
        min: 1,
        max: 5000,
        required: true,
        unit: { column: "currency" },
      },
      // Named as the column, so a typed one would show if it were ever read.
      { name: "currency", type: "text", max: 100 },
    ],
    target: { connection: "crm", operation: "refund" },
  },
  {
    ...deal,
    name: "tab_deal",
    policy: "credit",
    decide_on: { fields: ["amount"], row: ["deals.currency"] },
    fields: [
      {
        name: "amount",
        type: "number",
        required: true,
        unit: { column: "currency" },
      },
    ],
    target: { connection: "crm", operation: "refund" },
  },
  {
    ...deal,
    name: "spend_deal",
    policy: "spend",
    decide_on: { row: ["deals.currency"], totals: ["spent"] },
    totals: { spent: { sum: "amount", per: "person", within: "1d" } },
    fields: [
      {
        name: "amount",
        type: "number",
        min: 0,
        required: true,
        unit: { column: "currency" },
      },
    ],
    target: { connection: "crm", operation: "refund" },
  },
  {
    ...deal,
    name: "share_deal",
    policy: "share",
    decide_on: { fields: ["amount"], totals: ["shared"] },
    totals: { shared: { sum: "amount", per: "everyone", within: "7d" } },
    fields: [
      { name: "amount", type: "number", min: 1, required: true, unit: "EUR" },
    ],
    target: { connection: "crm", operation: "refund" },
  },
  {
    ...deal,
    name: "either_deal",
    policy: "either",
    decide_on: {
      fields: ["amount"],
      row: ["deals.country"],
      totals: ["spent"],
    },
    totals: { spent: { sum: "amount", per: "person", within: "1d" } },
    fields: [
      { name: "amount", type: "number", min: 1, required: true, unit: "EUR" },
    ],
    target: { connection: "crm", operation: "refund" },
  },
  {
    ...deal,
    name: "twice_deal",
    policy: "twice",
    decide_on: { totals: ["times"] },
    totals: { times: { count: true, per: "person", within: "1d" } },
    fields: [{ name: "amount", type: "number", required: true }],
    target: { connection: "crm", operation: "refund" },
  },
  {
    ...deal,
    name: "own_deal",
    policy: "own",
    decide_on: { row: ["deals.owner"] },
    fields: [],
    target: { connection: "crm", operation: "refund" },
  },
  {
    ...deal,
    name: "make_deal",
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
    target: { connection: "crm", operation: "refund" },
  },
  {
    ...deal,
    name: "plain_deal",
    fields: [note],
    target: { connection: "crm", operation: "refund" },
  },
];
const connections = [
  {
    name: "crm",
    kind: "http" as const,
    origin: "https://crm.example.test",
    secret_names: ["CONNECTION__CRM__TOKEN"],
    allow: [{ operation: "refund", method: "POST" as const, path: "/refunds" }],
  },
];

/** The warehouse as the reader's own governed query answers it. */
type Row = Record<string, string | null>;
let rows: Row[] = [];
let masked: string[] = [];
let denied: string[] = [];
let types: Record<string, string> = {};
const read = vi.fn((_principal: Principal, input: { aql: string }) => {
  const columns = [...input.aql.matchAll(/(\w+): deals\.(\w+)/gu)].map(
    ([, name = "", column = ""]) => ({ name, column }),
  );
  if (columns.some(({ column }) => denied.includes(column)))
    return Promise.reject(
      new ServiceError(403, "masked_field_denied", "It is withheld."),
    );
  return Promise.resolve({
    has_more: false,
    next_cursor: null,
    columns: columns.map(({ name, column }) => ({
      name,
      semantic_type: types[column] ?? "text",
    })),
    result: {
      fields: columns.map(({ name }) => name),
      records: rows.map((row) =>
        columns.map(({ column }) => row[column] ?? null),
      ),
    },
    masked_fields: columns
      .filter(({ column }) => masked.includes(column))
      .map(({ name }) => ({ field: name, tag: "pii", mask: "sha256" })),
  });
});
const queries = { queryDataset: read } as unknown as Pick<
  QueryService,
  "queryDataset" | "metricReading"
>;

const built = build([]);
let cerbos: PolicyCerbos;
let authorizer: Authorizer;
let app: ReturnType<typeof createApp>;
/** The api's own services, over another authorizer, reader or project. */
const serve = (
  by: Authorizer = authorizer,
  declared = actions,
  via: typeof connections = connections,
  over: {
    catalog?: Partial<DatasetCatalog>;
    releases?: Partial<ActionReleaseDeps>;
  } = {},
  on: pg.Pool = pool,
) => {
  const service = createActionService({
    assistants: "run_at_once",
    pool: on,
    logger,
    authorizer: by,
    audit,
    actions: declared,
    connections: via,
    recordTypes: [],
    records: createRecordStore(pool, by, {
      actions: declared,
      record_types: [],
    }),
    limiter: noLimit,
    queries,
    catalog: {
      names: () => ["sales"],
      attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
      ...over.catalog,
    },
  });
  const releases = createActionReleases({
    actions: declared,
    connections: via,
    pool,
    listener: () => pool.connect(),
    decision: service.decision,
    access: built.access,
    audit,
    logger,
    ...over.releases,
  });
  return { service, releases };
};

const person = (markets = ["DK"], roles = ["account_manager", "viewer"]) =>
  signIn(built, roles, { markets });
/** A signed-in person who was given exactly these values, until the next one signs in. */
const holding = async (attributes: unknown) => {
  const cookie = await person();
  const { id } = await body(
    await from(built.rest, "/api/v1/whoami", { headers: { cookie } }),
  );
  const { rowCount } = await migrator.query(
    `update access_assignment a set attributes=$2,revision=revision+1 from "user" u where u.id=$1 and a.email=u.email`,
    [id, JSON.stringify(attributes)],
  );
  expect(rowCount).toBe(1);
  return cookie;
};
/**
 * A second assignment that fits the same person, through a group of theirs.
 * Returns what takes it away again.
 */
const alsoHolding = async (cookie: string, attributes: unknown) => {
  const { id } = await body(
    await from(built.rest, "/api/v1/whoami", { headers: { cookie } }),
  );
  const group = `leads-${randomUUID()}`;
  await migrator.query(
    `insert into access_assignment(idp_group,provider,roles,attributes,created_by)
      values($1,'dev',array['viewer'],$2,'operator')`,
    [group, JSON.stringify(attributes)],
  );
  const { rowCount } = await migrator.query(
    'update "user" set groups=$2::text[] where id=$1',
    [id, [group]],
  );
  expect(rowCount).toBe(1);
  return () =>
    migrator.query(
      "update access_assignment set state='revoked',revoked_at=now() where idp_group=$1",
      [group],
    );
};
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
const refund = (amount: unknown = 800, press_id = randomUUID()) => ({
  entity_key: "d1",
  fields: { amount },
  press_id,
});
const queued = async (response: Response) => {
  const answer = await body(response);
  expect(answer).toMatchObject({ status: "pending" });
  if (typeof answer.send_id !== "string") throw new Error("missing send id");
  return answer.send_id;
};
const refunded = async (cookie: string) =>
  queued(await run(cookie, "refund_deal", refund()));
/** The sender's turn: what it may take now, asking for what it may not. */
const next = async () =>
  (
    await consumer.query<{ id: string }>(
      "select id from public.action_send_next()",
    )
  ).rows[0]?.id ?? undefined;
/** Which request for a release is open, as the api is told it. */
const wantedAt = async (id: string) =>
  (
    await migrator.query<{ wanted: string | null }>(
      "select release_wanted_at::text as wanted from action_send where id=$1",
      [id],
    )
  ).rows[0]?.wanted;
/** The api's answer to one request; whether it had any effect. */
const answer = async (
  how: "release" | "release_refuse",
  id: string,
  wanted: string | null | undefined,
) =>
  (
    await pool.query<{ held: boolean }>(
      `select public.action_send_${how}($1,$2) as held`,
      [id, wanted],
    )
  ).rows[0]?.held;
const take = async (id: string) =>
  (
    await consumer.query<{ id: string | null }>(
      "select (public.action_send_take(p.id,p.connection,p.operation,p.body_digest,p.operation_digest)).id as id from public.action_send_pending p where p.id=$1",
      [id],
    )
  ).rows[0]?.id ?? null;
const state = async (id: string) =>
  (
    await migrator.query<{ status: string; reason: string | null }>(
      "select status,reason from action_send where id=$1",
      [id],
    )
  ).rows[0];
const count = async () =>
  (await migrator.query("select from action_send")).rowCount;
/** A send that waits, and that the sender has asked the api about. */
const waiting = async (cookie: string) => {
  const id = await refunded(cookie);
  expect(await next()).toBeUndefined();
  return id;
};
const decisions = async (action = "release") =>
  (
    await migrator.query<{
      decision: string;
      status: string;
      reason: string | null;
      after: unknown;
    }>(
      "select decision,status,reason,after from audit_event where resource_kind='action' and action=$1 order by id",
      [action],
    )
  ).rows;
const requester = (
  change: { roles?: string[]; attributes?: Record<string, unknown> },
  id: string,
) =>
  migrator.query(
    'update access_assignment a set roles=coalesce($2::text[],a.roles),attributes=coalesce($3::jsonb,a.attributes),revision=revision+1 from "user" u, action_send s where s.id=$1 and u.id=s.requested_by and a.email=u.email',
    [
      id,
      change.roles ?? null,
      change.attributes === undefined
        ? null
        : JSON.stringify(change.attributes),
    ],
  );

beforeAll(async () => {
  cerbos = startCerbosPolicy(
    {},
    {
      "actions/refund.yaml": policy("refund", [
        "R.attr.fields.amount <= 1000.0",
        'R.attr.row.status == "open"',
        "R.attr.row.country in P.attr.markets",
      ]),
      "actions/credit.yaml": policy("credit", [
        "R.attr.fields.amount <= P.attr.refund_limit",
      ]),
      "actions/pay.yaml": policy("pay", [
        `(R.attr.row.country == "DK" && R.attr.fields.amount <= 1000.0) || (R.attr.row.country != "DK" && R.attr.fields.amount <= 200.0)`,
        'R.attr.row.currency in ["DKK", "EUR"]',
      ]),
      "actions/spend.yaml": policy("spend", [
        "R.attr.totals.spent <= 1000.0",
        'R.attr.row.currency in ["DKK", "EUR"]',
      ]),
      "actions/share.yaml": policy("share", [
        "R.attr.fields.amount <= 800.0",
        "R.attr.totals.shared <= 1000.0",
      ]),
      "actions/either.yaml": policy("either", [
        "R.attr.fields.amount <= 800.0",
        'R.attr.totals.spent <= 1000.0 || R.attr.row.country == "DK"',
      ]),
      "actions/twice.yaml": policy("twice", ["R.attr.totals.times <= 2.0"]),
      "actions/own.yaml": policy("own", [
        "R.attr.row.owner == P.attr.email",
        'P.attr.via == "browser"',
      ]),
    },
  );
  authorizer = createAuthorizer(cerbos.url);
  await database.start();
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,datasets,attrs) values
       ('model:deals','model','semantic','deals',array['sales'],'{}'),
       ('dimension:deals.deal','dimension','semantic','deal',array['sales'],'{"primary_key":true}')
     on conflict(id) do update set datasets=excluded.datasets,attrs=excluded.attrs`,
  );
  await migrator.query(
    "insert into catalog_edge(child_id,parent_id,level,edge_type) values('dimension:deals.deal','model:deals','column','contains') on conflict do nothing",
  );
  app = createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: "test",
    actionService: serve().service,
  });
}, 120_000);
const clear = async () => {
  await migrator.query("delete from action_total");
  await migrator.query("delete from action_send_grant");
  await migrator.query("delete from action_send");
  await migrator.query("delete from audit_event where resource_kind='action'");
};
beforeEach(async () => {
  await clear();
  rows = [{ deal: "d1", status: "open", country: "DK", owner: null }];
  masked = [];
  denied = [];
  types = {};
  read.mockClear();
});
afterAll(async () => {
  await clear();
  await migrator.query(
    "delete from catalog_node where id in ('dimension:deals.deal','model:deals')",
  );
  cerbos.close();
  await Promise.all([auditPool.end(), database.stop()]);
});

describe("a press", () => {
  it("is decided on the value and the row, and a refusal says why", async () => {
    const cookie = await person();
    await refunded(cookie);
    const refused = await run(cookie, "refund_deal", refund(1200));
    expect(refused.status).toBe(403);
    expect(await body(refused)).toMatchObject({
      error: "actions.refused",
      message: "Over 1,000 needs a team lead.",
    });
    for (const [change, by] of [
      [{ status: "closed" }, cookie],
      [{}, await person(["SE"])],
    ] as const) {
      rows = [{ deal: "d1", status: "open", country: "DK", ...change }];
      expect((await run(by, "refund_deal", refund())).status).toBe(403);
    }
    expect(await count()).toBe(1);
  });

  it("refuses where a value is missing, masked, withheld or of another type", async () => {
    const cookie = await person();
    const refused = async (amount: unknown = 800) =>
      (await run(cookie, "refund_deal", refund(amount))).status;
    expect(await refused("a lot")).toBe(403);
    rows = [{ deal: "d1", status: null, country: "DK" }];
    expect(await refused()).toBe(403);
    rows = [{ deal: "d1", status: "open", country: "DK" }];
    masked = ["country"];
    expect(await refused()).toBe(403);
    masked = [];
    denied = ["status"];
    expect(await refused()).toBe(403);
    expect(await count()).toBe(0);
    denied = [];
    expect(await refused()).toBe(202);
  });

  it("answers as a missing action unless exactly one row has the key", async () => {
    const cookie = await person();
    const missing = await body(await run(cookie, "absent", refund()));
    const row = { deal: "d1", status: "open", country: "DK" };
    for (const held of [[], [row, row], [{ ...row, deal: "D1" }]]) {
      rows = held;
      // A value over the limit too: the row is asked about first.
      const hidden = await run(cookie, "refund_deal", refund(1200));
      expect(hidden.status).toBe(404);
      expect(await body(hidden)).toEqual(missing);
    }
    rows = [row];
    masked = ["deal"];
    expect((await run(cookie, "refund_deal", refund())).status).toBe(404);
  });

  it("asks the same of a dry run, and queues nothing", async () => {
    const cookie = await person();
    const dry = (amount: number) =>
      run(cookie, "refund_deal", refund(amount), "?dry_run=true");
    expect((await dry(1200)).status).toBe(403);
    expect(await body(await dry(800))).toMatchObject({ status: "dry_run" });
    expect(await count()).toBe(0);
  });

  it("repeated answers with the first send, whatever became of the row", async () => {
    const cookie = await person();
    const press = randomUUID();
    const id = await queued(
      await run(cookie, "refund_deal", refund(800, press)),
    );
    rows = [];
    read.mockClear();
    const again = await run(cookie, "refund_deal", refund(800, press));
    expect(await body(again)).toMatchObject({ send_id: id, repeated: true });
    expect(read).not.toHaveBeenCalled();
    expect(await count()).toBe(1);
  });

  it("knows a person by the address their sign-in verified", async () => {
    const cookie = await person();
    const { rows: users } = await migrator.query<{ id: string; email: string }>(
      'select id,email from "user" order by created_at desc limit 1',
    );
    const [user] = users;
    const press = () =>
      run(cookie, "own_deal", {
        entity_key: "d1",
        fields: {},
        press_id: randomUUID(),
      });
    rows = [{ deal: "d1", owner: "someone@example.com" }];
    expect((await press()).status).toBe(403);
    rows = [{ deal: "d1", owner: user?.email ?? "" }];
    expect((await press()).status).toBe(202);
  });

  it("sends no address that the sign-in did not verify", async () => {
    const id = `unverified_${randomUUID()}`;
    const email = `${id}@example.com`;
    await migrator.query(
      `insert into "user"(id,name,email,provider,email_verified_at_sign_in) values($1,'Unverified',$2,'oidc',false)`,
      [id, email],
    );
    rows = [{ deal: "d1", owner: email }];
    const asked: Question[] = [];
    const { service } = serve({
      ...authorizer,
      ask: (question) => {
        asked.push(question);
        if (authorizer.ask === undefined) throw new Error("no whole question");
        return authorizer.ask(question);
      },
    });
    const press = () =>
      service.run(
        {
          kind: "person",
          id,
          roles: ["account_manager", "viewer"],
          attributes: { markets: ["DK"] },
          via: "browser",
          client_id: null,
        },
        randomUUID(),
        "own_deal",
        { entity_key: "d1", fields: {}, press_id: randomUUID() },
        false,
      );
    try {
      await expect(press()).rejects.toMatchObject({ code: "actions.refused" });
      expect(asked[0]?.principal.attr).not.toHaveProperty("email");
      // The address was all that was missing.
      await migrator.query(
        'update "user" set email_verified_at_sign_in=true where id=$1',
        [id],
      );
      expect(await press()).toMatchObject({ status: "pending" });
    } finally {
      await migrator.query('delete from "user" where id=$1', [id]);
    }
  });

  it("says that it could not be decided when the row cannot be read, and logs it", async () => {
    const cookie = await person();
    const logged = vi.spyOn(logger, "error");
    try {
      read.mockImplementationOnce(() =>
        Promise.reject(
          new ServiceError(400, "engine_query_failed", "It failed."),
        ),
      );
      expect((await run(cookie, "refund_deal", refund())).status).toBe(503);
      expect(logged).toHaveBeenCalledWith(
        "Action submit decision failed",
        expect.objectContaining({
          error: "ServiceError engine_query_failed",
        }),
      );
      expect(await count()).toBe(0);
    } finally {
      logged.mockRestore();
    }
  });

  it("answers a word for a numbered row as a missing action, never as try again", async () => {
    const cookie = await person();
    const typed = async (type: string) =>
      migrator.query(
        "update catalog_node set attrs=$1 where id='dimension:deals.deal'",
        [JSON.stringify({ primary_key: true, type })],
      );
    const unreadable = () =>
      read.mockImplementationOnce(() =>
        Promise.reject(
          new ServiceError(400, "engine_query_failed", "It failed."),
        ),
      );
    try {
      await typed("number");
      unreadable();
      expect((await run(cookie, "refund_deal", refund())).status).toBe(404);
      unreadable();
      const numbered = { ...refund(), entity_key: "17" };
      expect((await run(cookie, "refund_deal", numbered)).status).toBe(503);
      // A whole column of numbers holds 19 digits, and a decimal one 38.
      unreadable();
      const long = { ...refund(), entity_key: "9".repeat(19) };
      expect((await run(cookie, "refund_deal", long)).status).toBe(503);
      unreadable();
      const longer = { ...refund(), entity_key: "1".repeat(39) };
      expect((await run(cookie, "refund_deal", longer)).status).toBe(404);
      expect(await count()).toBe(0);
    } finally {
      await migrator.query(
        `update catalog_node set attrs='{"primary_key":true}' where id='dimension:deals.deal'`,
      );
    }
  });

  describe("on a row whose key is a number", () => {
    const digest = "f".repeat(64);
    const ruled = {
      catalog: {
        rowRules: () => [{ field: "deals.country", attribute: "markets" }],
        semanticSourceDigest: digest,
      },
    };
    const press = (
      name: string,
      entity_key: string,
      by = authorizer,
      over = {},
    ) =>
      serve(by, actions, connections, over).service.run(
        {
          kind: "person",
          id: "somebody",
          roles: ["account_manager", "viewer"],
          attributes: { markets: ["DK"] },
          via: "browser",
          client_id: null,
        },
        randomUUID(),
        name,
        {
          entity_key,
          fields: name === "plain_deal" ? {} : { amount: 800 },
          press_id: randomUUID(),
        },
        false,
      );
    beforeEach(async () => {
      await migrator.query(
        `update catalog_node set attrs='{"primary_key":true,"type":"number"}' where id='dimension:deals.deal'`,
      );
    });
    afterEach(async () => {
      await migrator.query(
        `update catalog_node set attrs='{"primary_key":true}' where id='dimension:deals.deal'`,
      );
      await migrator.query("delete from catalog_node where id='dataset:sales'");
    });
    const published = () =>
      migrator.query(
        `insert into catalog_node(id,kind,layer,name,datasets,attrs) values('dataset:sales','dataset','semantic','sales',array['sales'],$1)
           on conflict(id) do update set attrs=excluded.attrs`,
        [JSON.stringify({ row_scoped: true, semantic_source_digest: digest })],
      );

    it("a word is missing and a number is asked again when the row rules cannot be read", async () => {
      await published();
      for (const [key, status] of [
        ["d1", 404],
        ["17", 503],
      ] as const) {
        read.mockClear();
        read.mockImplementationOnce(() =>
          Promise.reject(
            new ServiceError(400, "engine_query_failed", "It failed."),
          ),
        );
        await expect(
          press("plain_deal", key, authorizer, ruled),
        ).rejects.toMatchObject({ status });
        // It was the row rules' read that failed.
        expect(read).toHaveBeenCalledTimes(1);
      }
      expect(await count()).toBe(0);
    });

    it("a word ends nothing while Cerbos is down or the row rules are unpublished", async () => {
      const down = {
        ...authorizer,
        ask: () => Promise.reject(new Error("Cerbos is down")),
      };
      await expect(press("refund_deal", "d1", down)).rejects.toMatchObject({
        status: 503,
      });
      await expect(
        press("plain_deal", "d1", authorizer, ruled),
      ).rejects.toMatchObject({ status: 503 });
    });
  });

  it("is not answered while Cerbos is down, and queues nothing", async () => {
    const cookie = await person();
    const { service } = serve({
      ...authorizer,
      ask: () => Promise.reject(new Error("Cerbos is down")),
    });
    const id = (
      await migrator.query<{ id: string }>(
        'select id from "user" order by created_at desc limit 1',
      )
    ).rows[0]?.id;
    expect(cookie).not.toBe("");
    await expect(
      service.run(
        {
          kind: "person",
          id: id ?? "",
          roles: ["account_manager", "viewer"],
          attributes: { markets: ["DK"] },
          via: "browser",
          client_id: null,
        },
        randomUUID(),
        "refund_deal",
        refund(),
        false,
      ),
    ).rejects.toMatchObject({ status: 503 });
    expect(await count()).toBe(0);
  });

  it("records the policy and the names it was asked about, never a value", async () => {
    const cookie = await person();
    rows = [{ deal: "d1", status: "open", country: "DK" }];
    await run(cookie, "refund_deal", refund(801));
    await run(cookie, "refund_deal", refund(1201));
    const submitted = {
      policy: "refund",
      fields: ["amount"],
      row: ["deals.status", "deals.country"],
    };
    const made = await decisions("run");
    expect(made).toContainEqual({
      decision: "allow",
      status: "accepted",
      reason: null,
      after: { submitted },
    });
    expect(made).toContainEqual({
      decision: "deny",
      status: "actions.refused",
      reason: "submit_not_allowed",
      after: { submitted },
    });
  });
});

describe("a send that waits", () => {
  it("is held by the database until the api released it, and then leaves once", async () => {
    const id = await refunded(await person());
    // Even a sender that skips its turn gets nothing.
    expect(await take(id)).toBeNull();
    expect(await state(id)).toEqual({ status: "pending", reason: null });
    // Nor is there a release that the sender did not ask for.
    expect(await answer("release", id, new Date().toISOString())).toBe(false);
    expect(await answer("release", id, null)).toBe(false);
    expect(await take(id)).toBeNull();
    expect(await next()).toBeUndefined();
    expect(await serve().releases.drain()).toEqual(["released"]);
    expect(await next()).toBe(id);
    expect(await Promise.all([take(id), take(id)])).toContain(id);
    expect(await take(id)).toBeNull();
    expect(await state(id)).toEqual({ status: "sending", reason: null });
    const [released] = await decisions();
    expect(released).toMatchObject({
      decision: "allow",
      status: "released",
      after: { submitted: { policy: "refund" } },
    });
  });

  it("is released once however many scans meet over it", async () => {
    const id = await waiting(await person());
    const wanted = await wantedAt(id);
    const outcomes = await Promise.all([
      serve().releases.drain(),
      serve().releases.drain(),
    ]);
    expect(outcomes.flat()).not.toContain("refused");
    expect(outcomes.flat()).toContain("released");
    expect(await answer("release", id, wanted)).toBe(false);
    expect(await take(id)).toBe(id);
    // A no that comes late undoes nothing, and says nothing was undone.
    expect(await answer("release_refuse", id, wanted)).toBe(false);
    expect(await state(id)).toMatchObject({ status: "sending" });
  });

  it("takes no answer to an older request", async () => {
    const id = await waiting(await person());
    const old = await wantedAt(id);
    await migrator.query(
      "update action_send set release_wanted_at=now()-interval '11 seconds' where id=$1",
      [id],
    );
    expect(await next()).toBeUndefined();
    expect(await wantedAt(id)).not.toBe(old);
    expect(await answer("release", id, old)).toBe(false);
    expect(await take(id)).toBeNull();
    expect(await answer("release_refuse", id, old)).toBe(false);
    expect(await state(id)).toEqual({ status: "pending", reason: null });
    expect(await serve().releases.drain()).toEqual(["released"]);
    // A no still ends one that was released and not taken yet.
    expect(await answer("release_refuse", id, old)).toBe(true);
    expect(await take(id)).toBeNull();
  });

  it("puts on record that a decision came too late to have an effect", async () => {
    const id = await waiting(await person());
    const answered = read.getMockImplementation();
    if (answered === undefined) throw new Error("the reader answers nothing");
    read.mockImplementationOnce(async (...asked) => {
      await migrator.query(
        "update action_send_grant set issued_at=now()-interval '11 minutes',expires_at=now()-interval '1 minute' where send_id=$1",
        [id],
      );
      return answered(...asked);
    });
    expect(await serve().releases.drain()).toEqual(["unused"]);
    expect(await take(id)).toBeNull();
    expect((await decisions()).map(({ status }) => status)).toEqual([
      "released",
      "unused",
    ]);
  });

  it.each([
    ["unavailable", Object.assign(new Error("down"), { severity: "ERROR" })],
    ["outcome_unknown", new Error("connection lost")],
  ])(
    "puts on record that a release was not given: %s",
    async (reason, failure) => {
      const id = await waiting(await person());
      const failing = new Proxy(pool, {
        get(target, name) {
          const value: unknown = Reflect.get(target, name, target);
          if (typeof value !== "function") return value;
          const bound = value.bind(target) as (...asked: unknown[]) => unknown;
          return name !== "query"
            ? bound
            : (text: string, ...rest: unknown[]) =>
                text.startsWith("select public.action_send_release(")
                  ? Promise.reject(failure)
                  : bound(text, ...rest);
        },
      });
      const { releases } = serve(authorizer, actions, connections, {
        releases: { pool: failing },
      });
      expect(await releases.drain()).toEqual(["undecided"]);
      expect(await state(id)).toEqual({ status: "pending", reason: null });
      expect(await take(id)).toBeNull();
      expect(await decisions()).toMatchObject([
        { status: "released", reason: null },
        { status: "unavailable", reason, after: null },
      ]);
    },
  );

  it("asks again when its release ran out before it was taken", async () => {
    const id = await waiting(await person());
    await serve().releases.drain();
    await migrator.query(
      "update action_send set released_until=now()-interval '1 second' where id=$1",
      [id],
    );
    expect(await take(id)).toBeNull();
    expect(await next()).toBeUndefined();
    rows = [{ deal: "d1", status: "closed", country: "DK" }];
    expect(await serve().releases.drain()).toEqual(["refused"]);
    expect(await state(id)).toEqual({
      status: "failed",
      reason: "access_changed",
    });
  });

  it.each<[string, (id: string) => unknown]>([
    [
      "the row closed",
      () => (rows = [{ deal: "d1", status: "closed", country: "DK" }]),
    ],
    ["the row is hidden or gone", () => (rows = [])],
    ["the column is masked now", () => (masked = ["status"])],
    ["the role is gone", (id) => requester({ roles: ["viewer"] }, id)],
    [
      "the market is gone",
      (id) => requester({ attributes: { markets: ["SE"] } }, id),
    ],
    [
      "the person is suspended",
      (id) =>
        migrator.query(
          `update "user" set banned=true,ban_reason='Test' where id=(select requested_by from action_send where id=$1)`,
          [id],
        ),
    ],
  ])("does not leave once %s", async (_, change) => {
    const id = await waiting(await person());
    await change(id);
    expect(await serve().releases.drain()).toEqual(["refused"]);
    expect(await state(id)).toEqual({
      status: "failed",
      reason: "access_changed",
    });
    expect(await take(id)).toBeNull();
    expect((await decisions())[0]).toMatchObject({
      decision: "deny",
      status: "access_changed",
    });
  });

  it("does not leave once its action is gone or calls something else", async () => {
    const elsewhere = connections.map((each) => ({
      ...each,
      origin: "https://elsewhere.example.test",
    }));
    // The files are the same, and CONNECTION_ORIGINS gives another origin.
    const moved = connections.map((each) => ({
      ...each,
      deployed_origin: "https://elsewhere.example.test",
    }));
    // Its fields are looked at last, once the dataset is known.
    for (const [changed, dataset] of [
      [serve(authorizer, []), null],
      [serve(authorizer, actions, elsewhere), null],
      [serve(authorizer, actions, moved), null],
      [
        serve(
          authorizer,
          actions.map((each) => ({ ...each, fields: [note] })),
        ),
        "sales",
      ],
    ] as const) {
      const id = await waiting(await person());
      expect(await changed.releases.drain()).toEqual(["refused"]);
      expect(await state(id)).toMatchObject({ reason: "access_changed" });
      const { rows } = await migrator.query(
        `select decision,status,reason,dataset,after from audit_event
          where resource_kind='action' and action='release' order by id desc limit 1`,
      );
      expect(rows).toEqual([
        {
          decision: "deny",
          status: "access_changed",
          reason: "action_changed",
          dataset,
          after: null,
        },
      ]);
    }
  });

  it("waits on while Cerbos, anfra or the audit is down, and is asked about again", async () => {
    const id = await waiting(await person());
    const down = () => Promise.reject(new Error("down"));
    for (const broken of [
      serve({ ...authorizer, authorize: down }),
      serve({ ...authorizer, ask: down }),
    ])
      expect(await broken.releases.drain()).toEqual(["undecided"]);
    const { releases } = serve();
    read.mockImplementationOnce(() => Promise.reject(unavailable()));
    expect(await releases.drain()).toEqual(["undecided"]);
    expect(await state(id)).toEqual({ status: "pending", reason: null });
    // One answer to one request: this api asks no more until the sender does.
    expect(await releases.drain()).toEqual([]);
    await migrator.query(
      "update action_send set release_wanted_at=now()-interval '11 seconds' where id=$1",
      [id],
    );
    expect(await next()).toBeUndefined();
    expect(await releases.drain()).toEqual(["released"]);
    expect(await take(id)).toBe(id);
  });

  it("waits on while the row cannot be read, and ends on a refusal of the read", async () => {
    const id = await waiting(await person());
    const asked = async (failure: ServiceError) => {
      read.mockImplementationOnce(() => Promise.reject(failure));
      return serve().releases.drain();
    };
    // A mart that is not built, a full disk, a busy engine: 400 at the query service.
    for (const code of ["engine_query_failed", "invalid_query"] as const)
      expect(await asked(new ServiceError(400, code, "It failed."))).toEqual([
        "undecided",
      ]);
    expect(await state(id)).toEqual({ status: "pending", reason: null });
    expect(
      await asked(
        new ServiceError(403, "row_scoped_expression", "A row rule holds."),
      ),
    ).toEqual(["refused"]);
    const hidden = await waiting(await person());
    expect(await asked(notFound("dataset_not_found"))).toEqual(["refused"]);
    expect(await state(hidden)).toMatchObject({ reason: "access_changed" });
  });

  it("waits on between a deployment and the publish of its row rules", async () => {
    const id = await waiting(await person());
    const deployed = serve(authorizer, actions, connections, {
      catalog: {
        rowRules: () => [{ field: "deals.country", attribute: "markets" }],
        semanticSourceDigest: "f".repeat(64),
      },
    });
    expect(await deployed.releases.drain()).toEqual(["undecided"]);
    expect(await state(id)).toEqual({ status: "pending", reason: null });
  });

  it("waits on when the decision cannot be put on record, or came too late", async () => {
    const id = await waiting(await person());
    const over = (releases: Partial<ActionReleaseDeps>) =>
      serve(authorizer, actions, connections, { releases }).releases.drain();
    expect(
      await over({
        audit: { ...audit, record: () => Promise.reject(new Error("down")) },
      }),
    ).toEqual(["undecided"]);
    let clock = 0;
    expect(await over({ now: () => (clock += 20_001) })).toEqual(["undecided"]);
    expect(await state(id)).toEqual({ status: "pending", reason: null });
    expect(await take(id)).toBeNull();
    expect(await decisions()).toEqual([]);
  });

  it("holds a service account to what its declaration says now", async () => {
    const declared = declaration({
      roles: ["account_manager", "viewer"],
      attributes: { markets: ["DK"] },
    });
    // Its sends leave only while the key it asks with is live.
    await migrator.query(
      "insert into service_account(name,api_keys_allowed) values($1,true) on conflict(name) do update set api_keys_allowed=true",
      [declared.name],
    );
    const { rows: keys } = await migrator.query<{ id: string }>(
      "insert into service_account_api_key(account,slot,key_digest,created_by,expires_at) values($1,1,$2,'fixture',now()+interval '1 day') returning id",
      [declared.name, randomUUID().replaceAll("-", "").repeat(2)],
    );
    const key = keys[0]?.id;
    if (key === undefined) throw new Error("missing key");
    const queue = async () => {
      const { send_id } = await serve().service.run(
        {
          kind: "service_account",
          id: declared.name,
          roles: declared.roles,
          attributes: declared.attributes,
          via: "api",
          client_id: `sa:${declared.name}`,
          connection: { kind: "api_key", id: key },
        },
        randomUUID(),
        "refund_deal",
        refund(),
        false,
      );
      if (send_id === undefined) throw new Error("missing send id");
      expect(await next()).toBeUndefined();
      return send_id;
    };
    const drain = (accounts: (typeof declared)[]) =>
      serve(authorizer, actions, connections, {
        releases: {
          access: {
            serviceAccounts: new Map(accounts.map((each) => [each.name, each])),
          },
        },
      }).releases.drain();
    const kept = await queue();
    expect(await drain([declared])).toEqual(["released"]);
    expect(await take(kept)).toBe(kept);
    const revoked = await queue();
    expect(await drain([declared])).toEqual(["released"]);
    await migrator.query(
      "update service_account_api_key set revoked_at=now() where id=$1",
      [key],
    );
    expect(await take(revoked)).toBeNull();
    expect(await state(revoked)).toMatchObject({ reason: "access_changed" });
    for (const now of [
      [],
      [{ ...declared, attributes: { markets: ["SE"] } }],
      [{ ...declared, roles: ["viewer"] }],
    ]) {
      const id = await queue();
      expect(await drain(now)).toEqual(["refused"]);
      expect(await state(id)).toMatchObject({ reason: "access_changed" });
    }
  });

  it("ends when nobody released it in time, and holds up no other send", async () => {
    const cookie = await person();
    const held = await refunded(cookie);
    const free = await queued(
      await run(cookie, "plain_deal", {
        entity_key: "d1",
        fields: {},
        press_id: randomUUID(),
      }),
    );
    // The first is older, and no api answers for it.
    expect(await next()).toBe(free);
    expect(await take(free)).toBe(free);
    await migrator.query(
      "update action_send_grant set issued_at=now()-interval '11 minutes',expires_at=now()-interval '1 minute' where send_id=$1",
      [held],
    );
    expect(await next()).toBeUndefined();
    expect(await state(held)).toEqual({
      status: "failed",
      reason: "grant_expired",
    });
    await serve().releases.drain();
    expect(await take(held)).toBeNull();
  });

  it("asks for a few releases at a time, and in turn", async () => {
    for (let at = 0; at < 7; at += 1) await refunded(await person());
    const wanted = async () =>
      (
        await migrator.query<{ id: string }>(
          "select id from action_send where release_wanted_at is not null order by requested_at",
        )
      ).rows.map((row) => row.id);
    await next();
    const first = await wanted();
    expect(first).toHaveLength(5);
    await next();
    expect(await wanted()).toEqual(first);
    await migrator.query(
      "update action_send set release_wanted_at=release_wanted_at-interval '11 seconds' where release_wanted_at is not null",
    );
    await next();
    // The two never asked about go before the five that got no answer.
    expect(await wanted()).toHaveLength(7);
  });

  it("holds a create to the values the person still has", async () => {
    const make = async () =>
      queued(
        await run(await person(["DK"]), "make_deal", {
          fields: { market: "DK" },
          press_id: randomUUID(),
        }),
      );
    const lost = await make();
    expect(await take(lost)).toBeNull();
    expect(await next()).toBeUndefined();
    await requester({ attributes: { markets: ["SE"] } }, lost);
    expect(await serve().releases.drain()).toEqual(["refused"]);
    const kept = await make();
    expect(await next()).toBeUndefined();
    expect(await serve().releases.drain()).toEqual(["released"]);
    expect(await take(kept)).toBe(kept);
    expect(read).not.toHaveBeenCalled();
  });

  it("is found by the running service without a drain", async () => {
    const id = await refunded(await person());
    const { releases } = serve();
    releases.start();
    try {
      await next();
      await vi.waitFor(
        async () => {
          expect(await next()).toBe(id);
        },
        { timeout: 15_000, interval: 200 },
      );
    } finally {
      await releases.stop();
    }
  });
});

/** Signed out everywhere, or a password set from a link, and signed in again since. */
const signedOut = (id: string) =>
  migrator.query(
    "insert into oauth_revocation(user_id) select requested_by from action_send where id=$1",
    [id],
  );

it("ends a send that waits for its release, or has it, when the person signed out everywhere", async () => {
  const ended = async (id: string) => {
    expect(await take(id)).toBeNull();
    expect(await state(id)).toEqual({
      status: "failed",
      reason: "access_changed",
    });
  };
  const before = await waiting(await person());
  await signedOut(before);
  // The rules say yes to the person of today. The database holds the press.
  expect(await serve().releases.drain()).toEqual(["released"]);
  await ended(before);
  const after = await waiting(await person());
  expect(await serve().releases.drain()).toEqual(["released"]);
  await signedOut(after);
  await ended(after);
});

it("an action without a policy leaves unasked, while the person has what they were given", async () => {
  const plain = async () =>
    queued(
      await run(await person(["DK", "SE"]), "plain_deal", {
        entity_key: "d1",
        fields: {},
        press_id: randomUUID(),
      }),
    );
  const id = await plain();
  expect(read).not.toHaveBeenCalled();
  expect(await next()).toBe(id);
  expect(await take(id)).toBe(id);
  // One market more is another set than the send was decided with, as one less is.
  for (const markets of [["DK", "SE", "NO"], ["DK"]]) {
    const changed = await plain();
    await requester({ attributes: { markets } }, changed);
    expect(await take(changed)).toBeNull();
    expect(await state(changed)).toEqual({
      status: "failed",
      reason: "access_changed",
    });
  }
});

describe("a limit that belongs to the person", () => {
  const credit = async (cookie: string, amount: number) =>
    run(cookie, "credit_deal", refund(amount));

  it("is what each may do, under one rule for everyone", async () => {
    for (const limit of [1000, 5000]) {
      const cookie = await holding({ refund_limit: limit });
      await queued(await credit(cookie, limit));
      expect((await credit(cookie, limit + 1)).status).toBe(403);
    }
    expect(await count()).toBe(2);
  });

  it("refuses everyone who was given none, or a text", async () => {
    for (const attributes of [
      {},
      { refund_limit: [] },
      { refund_limit: ["1000"] },
      { other_limit: 1000 },
    ])
      // Not even nothing, which a limit of 0 would let through.
      for (const amount of [1, 0]) {
        const refused = await credit(await holding(attributes), amount);
        expect(refused.status).toBe(403);
        expect(await body(refused)).toMatchObject({ error: "actions.refused" });
      }
    expect(await count()).toBe(0);
  });

  it("is the larger of two assignments, and the smaller at once when that one is taken away", async () => {
    const cookie = await holding({ refund_limit: 1000 });
    const takeAway = await alsoHolding(cookie, { refund_limit: 5000 });
    const waits = await queued(await credit(cookie, 5000));
    expect((await credit(cookie, 5001)).status).toBe(403);
    expect(await next()).toBeUndefined();
    await takeAway();
    expect((await credit(cookie, 1001)).status).toBe(403);
    expect(await serve().releases.drain()).toEqual(["refused"]);
    expect(await state(waits)).toEqual({
      status: "failed",
      reason: "access_changed",
    });
    await queued(await credit(cookie, 1000));
  });

  it("is asked again before the send, with the limit of today", async () => {
    const queue = async () => {
      const id = await queued(
        await credit(await holding({ refund_limit: 1000 }), 800),
      );
      expect(await next()).toBeUndefined();
      return id;
    };
    const lowered = await queue();
    await requester({ attributes: { refund_limit: 500 } }, lowered);
    expect(await serve().releases.drain()).toEqual(["refused"]);
    expect(await state(lowered)).toEqual({
      status: "failed",
      reason: "access_changed",
    });
    // The policy says yes to a raised one. The send ends all the same, since the
    // person holds something else than it was asked with: they press again.
    const raised = await queue();
    await requester({ attributes: { refund_limit: 2000 } }, raised);
    expect(await serve().releases.drain()).toEqual(["released"]);
    expect(await take(raised)).toBeNull();
    expect(await state(raised)).toEqual({
      status: "failed",
      reason: "access_changed",
    });
    const kept = await queue();
    expect(await serve().releases.drain()).toEqual(["released"]);
    expect(await take(kept)).toBe(kept);
  });

  // No policy and no release here, so the database alone ends the send.
  it.each([
    ["lowered", { refund_limit: 999.5 }, false],
    ["taken away", {}, false],
    ["made a list", { refund_limit: ["1000"] }, false],
    ["kept", { refund_limit: 1000 }, true],
    ["raised", { refund_limit: 5000 }, false],
    ["kept beside a new value", { refund_limit: 1000, extra: ["x"] }, false],
  ])("lets a waiting send go or not when it was %s", async (_, now, goes) => {
    const id = await queued(
      await run(await holding({ refund_limit: 1000 }), "plain_deal", {
        entity_key: "d1",
        fields: {},
        press_id: randomUUID(),
      }),
    );
    await requester({ attributes: now }, id);
    expect(await take(id)).toBe(goes ? id : null);
    expect(await state(id)).toEqual(
      goes
        ? { status: "sending", reason: null }
        : { status: "failed", reason: "access_changed" },
    );
  });

  it("ends a send when a list became a number", async () => {
    const id = await queued(
      await run(await holding({ markets: [] }), "plain_deal", {
        entity_key: "d1",
        fields: {},
        press_id: randomUUID(),
      }),
    );
    await requester({ attributes: { markets: 1000 } }, id);
    expect(await take(id)).toBeNull();
  });

  it("stands for no market where `within` names it", async () => {
    const refused = await run(await holding({ markets: 1000 }), "make_deal", {
      fields: { market: "DK" },
      press_id: randomUUID(),
    });
    expect(refused.status).toBe(403);
    expect(await body(refused)).toMatchObject({
      error: "actions.outside_within",
      rule: "one of your markets: you have none",
    });
    expect(await count()).toBe(0);
  });
});

it("lets the api neither skip the flag nor lower it with a repeat", async () => {
  // The same arguments, as an api before the flag, one before the units and this one send them.
  const older =
    "select public.action_send_enqueue('refund_deal','crm','refund','d1','{}','person','x','{}','api',null,null,$1,'sales','[]',$2,'deals.deal',null,array['sales'],now(),'{}',null,$3,null)";
  const unitless =
    "select public.action_send_enqueue('refund_deal','crm','refund','d1','{}','person','x','{}','api',null,null,$1,'sales','[]',$2,'deals.deal',null,array['sales'],now(),'{}',null,$3,null,true)";
  const whole =
    "select public.action_send_enqueue('refund_deal','crm','refund','d1','{}','person','x','{}','api',null,null,$1,'sales','[]',$2,'deals.deal',null,array['sales'],now(),'{}',null,$3,null,$4::boolean,'{}') as id";
  const given = [randomUUID(), "a".repeat(64), randomUUID()];
  await expect(pool.query(older, given)).rejects.toMatchObject({
    code: "42501",
  });
  // Nor may it leave out what the numbers count.
  await expect(pool.query(unitless, given)).rejects.toMatchObject({
    code: "42501",
  });
  const flags = async (flag: boolean | null) =>
    (await pool.query<{ id: string }>(whole, [...given, flag])).rows[0]?.id;
  // Only a clear no leaves without a release.
  const id = await flags(null);
  expect(await flags(false)).toBe(id);
  const { rows: held } = await migrator.query(
    "select needs_release from action_send where id=$1",
    [id],
  );
  expect(held).toEqual([{ needs_release: true }]);
  await expect(
    consumer.query("select public.action_send_release($1,now())", [id]),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    pool.query("select * from public.action_send_next()"),
  ).rejects.toMatchObject({ code: "42501" });
});

it("keeps the answers of two policy versions apart", async () => {
  const who: Principal = {
    kind: "person",
    id: "versions",
    roles: ["account_manager"],
    attributes: { markets: ["DK"] },
    via: "browser",
    client_id: null,
  };
  const about = (policyVersion?: string) => [
    {
      kind: "action" as const,
      id: "refund_deal",
      ...(policyVersion !== undefined && { policyVersion }),
      attr: { fields: { amount: 1 }, row: { status: "open", country: "DK" } },
    },
  ];
  await withDecisionScope(async () => {
    // Twice, so the second round is answered from what was kept.
    for (let at = 0; at < 2; at += 1) {
      expect(await authorizer.authorize(who, "submit", about())).toEqual([
        false,
      ]);
      expect(
        await authorizer.authorize(who, "submit", about("refund")),
      ).toEqual([true]);
      expect(await authorizer.authorize(who, "submit", about("own"))).toEqual([
        false,
      ]);
    }
  });
});

it("tells a policy a number, a day and no whole number it would round", async () => {
  rows = [
    {
      deal: "d1",
      price: "1299.50",
      stock: "12",
      ledger: "9007199254740993",
      due: "2026-12-23T00:00:00",
      status: "0012",
    },
  ];
  types = { price: "number", stock: "number", ledger: "number", due: "date" };
  const row = await readActionRow(
    queries,
    {
      kind: "person",
      id: "columns",
      roles: ["account_manager"],
      attributes: {},
      via: "browser",
      client_id: null,
    },
    randomUUID(),
    "sales",
    "deals.deal",
    "d1",
    ["price", "stock", "ledger", "due", "status"].map(
      (each) => `deals.${each}`,
    ),
  );
  expect(row).toEqual({
    price: 1299.5,
    stock: 12,
    due: "2026-12-23",
    status: "0012",
  });
});

it("writes no typed value, row value or address to Cerbos's log", async () => {
  const cookie = await person(["DK"]);
  const { rows: users } = await migrator.query<{ email: string }>(
    'select email from "user" order by created_at desc limit 1',
  );
  const sentinel = `row-${randomUUID()}`;
  rows = [{ deal: "d1", status: sentinel, country: "DK" }];
  // Long enough that no time, port or size in a log line holds the same digits.
  const [over, under] = [734219008351, 734.219008351];
  expect((await run(cookie, "refund_deal", refund(over))).status).toBe(403);
  rows = [{ deal: "d1", status: "open", country: "DK" }];
  const id = await queued(await run(cookie, "refund_deal", refund(under)));
  await next();
  await serve().releases.drain();
  expect(await take(id)).toBe(id);
  const written = cerbos.logs();
  // It did write, so silence proves something.
  expect(written).toContain("CheckResources");
  for (const value of [
    sentinel,
    String(over),
    String(under),
    users[0]?.email ?? "",
  ])
    expect(written).not.toContain(value);
});

describe("a total whose unit the row says", () => {
  const spend = async (
    cookie: string,
    currency: string | null,
    amount = 1000,
  ) => {
    rows = [{ deal: "d1", currency }];
    return (await run(cookie, "spend_deal", refund(amount))).status;
  };

  it("is the whole limit in each, and one however the row writes it", async () => {
    const cookie = await person();
    expect(await spend(cookie, "EUR")).toBe(202);
    expect(await spend(cookie, "DKK", 600)).toBe(202);
    expect(await spend(cookie, " dkk ", 401)).toBe(403);
    expect(await spend(cookie, "dkk", 400)).toBe(202);
    expect(await spend(cookie, "eur", 1)).toBe(403);
  });

  it("is not begun on a row that says none", async () => {
    const cookie = await person();
    expect(await spend(cookie, null, 1)).toBe(403);
    expect((await decisions("run"))[0]).toMatchObject({
      reason: "unit_missing",
      // Its policy was never asked, so the row names none.
      after: null,
    });
    expect((await migrator.query("select from action_total")).rowCount).toBe(0);
  });

  it("is read for a send in the unit it was pressed in", async () => {
    const cookie = await person();
    expect(await spend(cookie, "EUR")).toBe(202);
    expect(await spend(cookie, "DKK")).toBe(202);
    await next();
    // One of both together would be 2,000, over the limit of either.
    const asked: unknown[] = [];
    const { releases } = serve({
      ...authorizer,
      ask: ({ resource }) => {
        asked.push(resource.attr.totals);
        return Promise.resolve({ allowed: true, outputs: [] });
      },
    });
    // They are decided side by side, so their answers come in either order.
    expect((await releases.drain()).sort()).toEqual(["refused", "released"]);
    // The older one, in EUR, on a row that now says DKK.
    const { rows: left } = await migrator.query<{ waits: boolean }>(
      "select status='pending' as waits from action_send order by requested_at desc limit 2",
    );
    expect(left.map(({ waits }) => waits)).toEqual([true, false]);
    expect(asked).toEqual([{ spent: 1000 }, { spent: 1000 }]);
    expect((await decisions()).map(({ reason }) => reason).sort()).toEqual([
      null,
      "unit_changed",
    ]);
  });
});

describe("the limits shown", () => {
  const ask = (cookie: string, name: string, query = "", target = app) =>
    from(target, `/api/v1/actions/${name}${query}`, { headers: { cookie } });
  const limits = async (cookie: string, name: string, query = "") => {
    const response = await ask(cookie, name, query);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return body(response);
  };
  const ON_ROW = "?entity_key=d1";
  const paid = { deal: "d1", country: "DK", currency: "EUR" };
  const pay = (amount: number, fields = {}) => ({
    ...refund(amount),
    fields: { amount, ...fields },
  });

  it("are another number on another row, and submit agrees at each", async () => {
    const cookie = await person();
    for (const [country, currency, most] of [
      ["DK", "EUR", 1000],
      ["SE", " dkk ", 200],
    ] as const) {
      rows = [{ deal: "d1", country, currency }];
      const unit = currency.trim().toUpperCase();
      expect(await limits(cookie, "pay_deal", ON_ROW)).toEqual({
        action: "pay_deal",
        allowed: true,
        limits: [{ subject: "fields.amount", op: "<=", value: most, unit }],
        more_rules: false,
        fields: [
          {
            name: "amount",
            unit,
            unit_column: "currency",
            per_press: { op: "<=", value: most },
            left: null,
            tighter: "per_press",
          },
        ],
        presses_left: null,
        text: `Amount at most ${most === 1000 ? "1,000" : "200"} ${unit}.`,
      });
      await queued(await run(cookie, "pay_deal", pay(most)));
      expect((await run(cookie, "pay_deal", pay(most + 0.01))).status).toBe(
        403,
      );
    }
  });

  it("are each person's own, and never a free hand without the number", async () => {
    for (const refund_limit of [1000, 5000]) {
      const cookie = await holding({ refund_limit });
      const answer = await limits(cookie, "credit_deal");
      // The field declares no unit, so the number stays out.
      expect(answer).toMatchObject({
        allowed: true,
        more_rules: false,
        limits: [{ subject: "fields.amount", op: "<=", value: null }],
      });
      const { service } = serve(
        authorizer,
        actions.map((each) => ({
          ...each,
          fields: each.fields.map((field) =>
            field.type === "number" ? { ...field, unit: "EUR" } : field,
          ),
        })),
      );
      const with_unit = createApp({
        pool,
        auth: built.auth,
        logger,
        gitSha: "test",
        actionService: service,
      });
      expect(
        await body(await ask(cookie, "credit_deal", "", with_unit)),
      ).toMatchObject({
        limits: [{ op: "<=", value: refund_limit, unit: "EUR" }],
      });
    }
    for (const attributes of [{}, { refund_limit: ["1000"] }]) {
      const answer = await limits(await holding(attributes), "credit_deal");
      expect(answer.allowed === false || answer.more_rules === true).toBe(true);
      expect(answer.limits).toEqual([]);
    }
  });

  it("name no number where the row says the unit and none was named", async () => {
    // Without the row the country decides too, so nothing certain is left.
    const answer = await limits(await person(), "pay_deal");
    expect(answer).toMatchObject({ allowed: true, more_rules: true });
    expect(answer.fields).toEqual([]);
    expect(answer.text).not.toMatch(/\d/u);
    expect(read).not.toHaveBeenCalled();
  });

  it("say before anything is typed that this row is not for them", async () => {
    rows = [{ deal: "d1", status: "closed", country: "DK" }];
    expect(await limits(await person(), "refund_deal", ON_ROW)).toMatchObject({
      allowed: false,
      limits: [],
      text: "You may not use Action on this row.",
    });
  });

  it("name no number where a column the policy reads is masked, withheld or empty", async () => {
    const cookie = await person();
    const none = { allowed: true, more_rules: true, limits: [], fields: [] };
    rows = [paid];
    masked = ["country"];
    expect(await limits(cookie, "pay_deal", ON_ROW)).toMatchObject(none);
    masked = [];
    denied = ["currency"];
    expect(await limits(cookie, "pay_deal", ON_ROW)).toMatchObject(none);
    denied = [];
    rows = [{ ...paid, currency: " " }];
    expect(await limits(cookie, "pay_deal", ON_ROW)).toMatchObject(none);
    expect((await run(cookie, "pay_deal", pay(1))).status).toBe(403);
  });

  it("name nothing certain on a row whose unit is no text, as a press on it is refused", async () => {
    const cookie = await holding({ refund_limit: 1000 });
    types = { currency: "number" };
    rows = [{ deal: "d1", currency: "12" }];
    expect(await limits(cookie, "tab_deal", ON_ROW)).toMatchObject({
      allowed: true,
      more_rules: true,
      limits: [],
      fields: [],
    });
    expect((await run(cookie, "tab_deal", refund(1))).status).toBe(403);
    expect((await decisions("run"))[0]).toMatchObject({
      reason: "unit_missing",
    });
    types = {};
    rows = [{ deal: "d1", currency: "EUR" }];
    expect(await limits(cookie, "tab_deal", ON_ROW)).toMatchObject({
      more_rules: false,
      limits: [{ op: "<=", value: 1000, unit: "EUR" }],
    });
  });

  it("say that a value must be one of their own, and that nobody without one may", async () => {
    const make = (cookie: string) =>
      run(cookie, "make_deal", {
        fields: { market: "DK" },
        press_id: randomUUID(),
      });
    const given = await person(["DK"]);
    expect(await limits(given, "make_deal")).toMatchObject({
      allowed: true,
      more_rules: true,
      limits: [],
      text: "More rules apply.",
    });
    await queued(await make(given));
    for (const attributes of [{}, { markets: [] }]) {
      const none = await holding(attributes);
      expect(await limits(none, "make_deal")).toMatchObject({
        allowed: false,
        more_rules: false,
        text: "You cannot run Action.",
      });
      expect((await make(none)).status).toBe(403);
    }
  });

  it("read the row as the caller, and put the names on record without a value", async () => {
    const cookie = await person();
    const { id } = await body(
      await from(built.rest, "/api/v1/whoami", { headers: { cookie } }),
    );
    rows = [paid];
    await limits(cookie, "pay_deal", ON_ROW);
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0]?.[0]).toMatchObject({ id });
    const recorded = await decisions("limits");
    expect(recorded).toMatchObject([
      {
        decision: "allow",
        status: "accepted",
        after: {
          submitted: {
            policy: "pay",
            fields: ["amount"],
            row: ["deals.country", "deals.currency"],
          },
        },
      },
    ]);
    expect(JSON.stringify(recorded)).not.toContain("EUR");
    expect(await count()).toBe(0);
  });

  it("answer a hidden action, dataset or row like a missing action, and nobody without a credential", async () => {
    const cookie = await person();
    const missing = await ask(cookie, "absent");
    expect(missing.status).toBe(404);
    const said = await body(missing);
    const hidden = await ask(await person(["DK"], ["viewer"]), "refund_deal");
    expect(hidden.status).toBe(404);
    expect(await body(hidden)).toEqual(said);
    const { service } = serve(authorizer, actions, connections, {
      catalog: { attributes: () => Promise.resolve(null) },
    });
    const unqueryable = createApp({
      pool,
      auth: built.auth,
      logger,
      gitSha: "test",
      actionService: service,
    });
    // A metric it does not take is refused only to who may see the action.
    for (const query of ["", "?metric=revenue"]) {
      const withheld = await ask(cookie, "refund_deal", query, unqueryable);
      expect(withheld.status).toBe(404);
      expect(await body(withheld)).toEqual(said);
    }
    rows = [];
    const gone = await ask(cookie, "refund_deal", ON_ROW);
    expect(gone.status).toBe(404);
    expect(await body(gone)).toEqual(said);
    expect((await ask("", "refund_deal")).status).toBe(401);
    expect((await ask("", "absent")).status).toBe(401);
    expect((await decisions("limits")).map(({ reason }) => reason)).toEqual([
      "action_not_found",
      "run_not_allowed",
      "dataset_not_queryable",
      "dataset_not_queryable",
      "row_not_queryable",
    ]);
  });

  it("answer 503 while Cerbos is down, for an action that exists and one that does not", async () => {
    const cookie = await person();
    const down = () => Promise.reject(new Error("down"));
    for (const [broken, name] of [
      [{ authorize: down }, "refund_deal"],
      [{ authorize: down }, "absent"],
      [{ plan: down }, "refund_deal"],
      [{ ask: down }, "refund_deal"],
    ] as const) {
      const target = createApp({
        pool,
        auth: built.auth,
        logger,
        gitSha: "test",
        actionService: serve({ ...authorizer, ...broken }).service,
      });
      expect((await ask(cookie, name, "", target)).status).toBe(503);
    }
  });

  it("are none for an action without a policy, and refuse a row where there is none", async () => {
    const cookie = await person();
    expect(await limits(cookie, "plain_deal")).toEqual({
      action: "plain_deal",
      allowed: true,
      limits: [],
      more_rules: false,
      fields: [],
      presses_left: null,
      text: "You may run Action.",
    });
    for (const [name, query] of [
      ["make_deal", ON_ROW],
      ["plain_deal", "?metric=revenue"],
      ["plain_deal", "?entity_key="],
    ] as const)
      expect((await ask(cookie, name, query)).status).toBe(400);
  });

  describe("of a total", () => {
    const left = async (cookie: string, name: string, query = "") => {
      const answer = await limits(cookie, name, query);
      const [field] = answer.fields as {
        left: { value: number } | null;
        tighter: string | null;
      }[];
      return {
        allowed: answer.allowed,
        left: field?.left?.value ?? null,
        tighter: field?.tighter ?? null,
      };
    };
    const held = async () =>
      (await migrator.query("select from action_total")).rowCount;

    it("are what is left after each press, and submit agrees", async () => {
      const cookie = await person();
      const shown = await limits(cookie, "share_deal", ON_ROW);
      expect(shown).toMatchObject({
        allowed: true,
        more_rules: false,
        presses_left: null,
        fields: [
          {
            name: "amount",
            unit: "EUR",
            per_press: { op: "<=", value: 800 },
            left: { total: "shared", op: "<=", value: 1000, within: "7d" },
            tighter: "per_press",
          },
        ],
        text: "Amount at most 800 EUR; 1,000 of everyone's 1,000 EUR left in 7 days.",
      });
      // Asking holds nothing.
      expect(await held()).toBe(0);
      await queued(await run(cookie, "share_deal", refund(699.9)));
      expect(await left(cookie, "share_deal", ON_ROW)).toEqual({
        allowed: true,
        left: 300.1,
        tighter: "left",
      });
      expect((await run(cookie, "share_deal", refund(300.11))).status).toBe(
        403,
      );
      await queued(await run(cookie, "share_deal", refund(300.1)));
      // Nothing is left, and the field takes at least 1.
      expect(await limits(cookie, "share_deal", ON_ROW)).toMatchObject({
        allowed: false,
        text: "You cannot run Action: nothing left of everyone's 1,000 EUR in 7 days.",
      });
      expect((await run(cookie, "share_deal", refund(1))).status).toBe(403);
    });

    it("come back after a send that surely failed, and not after one nobody knows of", async () => {
      const cookie = await person();
      const id = await queued(await run(cookie, "share_deal", refund(800)));
      const ended = (reason: string) =>
        migrator.query(
          `update action_send set status='failed',reason=$2,
              started_at=clock_timestamp(),finished_at=clock_timestamp() where id=$1`,
          [id, reason],
        );
      await ended("sender_failed");
      expect((await left(cookie, "share_deal", ON_ROW)).left).toBe(200);
      await ended("request_refused");
      expect((await left(cookie, "share_deal", ON_ROW)).left).toBe(1000);
    });

    it("are of each currency on its own, and none without the row", async () => {
      const cookie = await person();
      rows = [{ deal: "d1", currency: "EUR" }];
      await queued(await run(cookie, "spend_deal", refund(1000)));
      expect(await left(cookie, "spend_deal", ON_ROW)).toMatchObject({
        left: 0,
      });
      rows = [{ deal: "d1", currency: " dkk" }];
      expect(await limits(cookie, "spend_deal", ON_ROW)).toMatchObject({
        fields: [
          {
            unit: "DKK",
            unit_column: "currency",
            per_press: null,
            left: { op: "<=", value: 1000 },
            tighter: "left",
          },
        ],
        text: "1,000 of 1,000 DKK left in 1 day.",
      });
      expect(await limits(cookie, "spend_deal")).toMatchObject({
        allowed: true,
        fields: [{ unit: null, per_press: null, left: null, tighter: null }],
      });
    });

    it("are one's own, or everyone's together", async () => {
      const [one, two] = [await person(), await person()];
      rows = [{ deal: "d1", currency: "EUR", country: "SE" }];
      await queued(await run(one, "spend_deal", refund(400)));
      await queued(await run(one, "share_deal", refund(400)));
      expect((await left(one, "spend_deal", ON_ROW)).left).toBe(600);
      expect((await left(two, "spend_deal", ON_ROW)).left).toBe(1000);
      expect((await left(two, "share_deal", ON_ROW)).left).toBe(600);
    });

    it("are how many presses, and none left is a no", async () => {
      const cookie = await person();
      for (const presses_left of [2, 1]) {
        expect(await limits(cookie, "twice_deal")).toMatchObject({
          allowed: true,
          presses_left,
          fields: [],
        });
        await queued(await run(cookie, "twice_deal", refund(5)));
      }
      expect(await limits(cookie, "twice_deal")).toMatchObject({
        allowed: false,
        presses_left: 0,
      });
      expect((await run(cookie, "twice_deal", refund(5))).status).toBe(403);
    });

    it("are not said of a total in an or, nor of the field it sums", async () => {
      const cookie = await person();
      const open = await limits(cookie, "either_deal");
      expect(open).toMatchObject({
        allowed: true,
        more_rules: true,
        limits: [],
        fields: [],
        text: "More rules apply.",
      });
      rows = [{ deal: "d1", country: "SE" }];
      expect((await left(cookie, "either_deal", ON_ROW)).left).toBe(1000);
      rows = [{ deal: "d1", country: "DK" }];
      expect(await left(cookie, "either_deal", ON_ROW)).toEqual({
        allowed: true,
        left: null,
        tighter: "per_press",
      });
    });

    it("are not read for somebody the action or its row is hidden from", async () => {
      const cookie = await person();
      await queued(await run(cookie, "share_deal", refund(800)));
      const sums: unknown[] = [];
      const watched = {
        query: (...asked: [string, unknown[]]) => {
          if (JSON.stringify(asked).includes("action_total")) sums.push(asked);
          return pool.query(...asked);
        },
        connect: () => pool.connect(),
      } as unknown as typeof pool;
      const target = createApp({
        pool,
        auth: built.auth,
        logger,
        gitSha: "test",
        actionService: serve(authorizer, actions, connections, {}, watched)
          .service,
      });
      const hidden = await person(["DK"], ["viewer"]);
      expect((await ask(hidden, "share_deal", "", target)).status).toBe(404);
      rows = [];
      expect((await ask(cookie, "either_deal", ON_ROW, target)).status).toBe(
        404,
      );
      expect(sums).toEqual([]);
      // Nor is everyone's before a row is named.
      expect((await ask(cookie, "share_deal", "", target)).status).toBe(200);
      expect(sums).toEqual([]);
      // It does see a read where there is one.
      rows = [{ deal: "d1", country: "DK" }];
      expect((await ask(cookie, "share_deal", ON_ROW, target)).status).toBe(
        200,
      );
      expect(sums).toHaveLength(1);
    });

    it("are of everyone's only beside a row that is named", async () => {
      const cookie = await person();
      await queued(await run(cookie, "share_deal", refund(800)));
      expect(await limits(cookie, "share_deal")).toMatchObject({
        allowed: true,
        presses_left: null,
        fields: [{ per_press: { value: 800 }, left: null }],
        text: "Amount at most 800 EUR; everyone's limit of 1,000 EUR in 7 days.",
      });
      expect((await left(cookie, "share_deal", ON_ROW)).left).toBe(200);
      // An action that starts from no row has none to name.
      const { service } = serve(
        authorizer,
        actions.map((each) =>
          each.name === "share_deal"
            ? { ...each, starts_from: "nothing" as const }
            : each,
        ),
      );
      const target = createApp({
        pool,
        auth: built.auth,
        logger,
        gitSha: "test",
        actionService: service,
      });
      expect(
        await body(await ask(cookie, "share_deal", "", target)),
      ).toMatchObject({ fields: [{ left: { value: 200 } }] });
    });
  });

  describe("a unit from the row", () => {
    it("is never what was typed", async () => {
      const cookie = await person();
      rows = [paid];
      const id = await queued(
        await run(cookie, "pay_deal", pay(800, { currency: "DKK" })),
      );
      const { rows: sent } = await migrator.query(
        "select decided_units from action_send where id=$1",
        [id],
      );
      expect(sent).toEqual([{ decided_units: { amount: "EUR" } }]);
      // A row that says none takes no press, whatever was typed.
      rows = [{ ...paid, currency: null }];
      const refused = await run(
        cookie,
        "pay_deal",
        pay(800, { currency: "EUR" }),
      );
      expect(refused.status).toBe(403);
    });

    it("refuses a press the policy allows without hearing the unit", async () => {
      rows = [{ ...paid, currency: null }];
      const { service } = serve({
        ...authorizer,
        ask: () => Promise.resolve({ allowed: true, outputs: ["Fine."] }),
      });
      const target = createApp({
        pool,
        auth: built.auth,
        logger,
        gitSha: "test",
        actionService: service,
      });
      const refused = await from(target, "/api/v1/actions/pay_deal", {
        method: "POST",
        headers: {
          origin: BASE,
          cookie: await person(),
          "content-type": "application/json",
        },
        body: JSON.stringify(pay(1)),
      });
      expect(refused.status).toBe(403);
      expect(await body(refused)).toMatchObject({
        message: "You may not run Action with these values.",
      });
      expect((await decisions("run"))[0]).toMatchObject({
        reason: "unit_missing",
      });
    });

    it.each([
      ["DKK", ["refused"]],
      [" eur", ["released"]],
    ])("that reads %j by the release: %j", async (currency, outcome) => {
      rows = [paid];
      await queued(await run(await person(), "pay_deal", pay(800)));
      expect(await next()).toBeUndefined();
      // The policy allows 800 of either, so the unit alone decides.
      rows = [{ ...paid, currency }];
      expect(await serve().releases.drain()).toEqual(outcome);
      expect((await decisions())[0]).toMatchObject({
        reason: outcome[0] === "refused" ? "unit_changed" : null,
      });
    });
  });

  it.each([
    ["DKK", ["refused"]],
    [undefined, ["refused"]],
    ["EUR", ["released"]],
  ])(
    "a fixed unit that a deployment made %s by the release: %j",
    async (unit, outcome) => {
      const counting = (by: string | undefined) =>
        serve(
          authorizer,
          actions.map((each) =>
            each.name === "refund_deal"
              ? {
                  ...each,
                  fields: each.fields.map((field) =>
                    field.name === "amount" && by !== undefined
                      ? { ...field, unit: by }
                      : field,
                  ),
                }
              : each,
          ),
        );
      const pressed = createApp({
        pool,
        auth: built.auth,
        logger,
        gitSha: "test",
        actionService: counting("EUR").service,
      });
      const id = await queued(
        await from(pressed, "/api/v1/actions/refund_deal", {
          method: "POST",
          headers: {
            origin: BASE,
            cookie: await person(),
            "content-type": "application/json",
          },
          body: JSON.stringify(refund()),
        }),
      );
      const { rows: kept } = await migrator.query(
        "select decided_units from action_send where id=$1",
        [id],
      );
      expect(kept).toEqual([{ decided_units: { amount: "EUR" } }]);
      expect(await next()).toBeUndefined();
      expect(await counting(unit).releases.drain()).toEqual(outcome);
      expect((await decisions())[0]).toMatchObject({
        reason: outcome[0] === "refused" ? "unit_changed" : null,
      });
    },
  );
});

describe("a paused connection", () => {
  const erp = {
    name: "erp",
    kind: "http" as const,
    origin: "https://erp.example.test",
    secret_names: ["CONNECTION__ERP__TOKEN"],
    allow: [{ operation: "book", method: "POST" as const, path: "/books" }],
  };
  const both: CatalogAction = {
    ...deal,
    name: "both_deal",
    uses: ["crm.refund", "erp.book"],
    fields: [note],
    target: { connections: ["crm", "erp"], handler: "both_deal" },
    limits: {
      timeout_seconds: 60,
      calls: 10,
      call_seconds: 10,
      request_bytes: 32768,
    },
    handler_digest: "b".repeat(64),
  };
  const wide = () =>
    serve(authorizer, [...actions, both], [...connections, erp]);
  let target: ReturnType<typeof createApp>;
  beforeAll(() => {
    target = createApp({
      pool,
      auth: built.auth,
      logger,
      gitSha: "test",
      actionService: wide().service,
    });
  });
  const pause = (name: string) =>
    migrator.query("insert into paused(name,paused_by) values($1,'operator')", [
      name,
    ]);
  const resume = () => migrator.query("delete from paused");
  afterEach(resume);
  const press = (
    cookie: string,
    name: string,
    payload: unknown = {
      entity_key: "d1",
      fields: {},
      press_id: randomUUID(),
    },
    suffix = "",
  ) =>
    from(target, `/api/v1/actions/${name}${suffix}`, {
      method: "POST",
      headers: { origin: BASE, cookie, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  const PAUSED = {
    error: "actions.paused",
    field: "connection",
    suggestion: expect.any(String) as string,
  };

  it.each([
    ["crm", "plain_deal", true],
    ["crm", "both_deal", true],
    // Any of the connections a handler may call, not only its first.
    ["erp", "both_deal", true],
    ["erp", "plain_deal", false],
  ])("%s holds a press of %s: %s", async (name, action, holds) => {
    const cookie = await person();
    await pause(name);
    const answers = [
      await press(cookie, action),
      await press(cookie, action, undefined, "?dry_run=true"),
      await from(target, `/api/v1/actions/${action}`, { headers: { cookie } }),
    ];
    if (!holds) {
      expect(answers.map(({ status }) => status)).toEqual([202, 200, 200]);
      return;
    }
    for (const answer of answers) {
      expect(answer.status).toBe(409);
      expect(await body(answer)).toMatchObject({ ...PAUSED, value: name });
    }
    expect(await count()).toBe(0);
    for (const verb of ["run", "dry_run", "limits"])
      expect(await decisions(verb)).toMatchObject([
        { decision: "deny", status: "actions.paused" },
      ]);
    await resume();
    expect((await press(cookie, action)).status).toBe(202);
  });

  it("tells a person the name of who paused it, never their address or reason, and an account no name", async () => {
    const cookie = await person();
    const reason = "The ledger is booking everything twice";
    const admin = await person(["DK"], ["admin"]);
    const { id } = (await body(
      await from(built.rest, "/api/v1/whoami", { headers: { cookie: admin } }),
    )) as { id: string };
    const { rows: people } = await migrator.query<{ email: string }>(
      `update "user" set name='Example Admin' where id=$1 returning email`,
      [id],
    );
    await migrator.query(
      "insert into paused(name,paused_by,reason) values('crm',$1,$2)",
      [id, reason],
    );
    for (const answer of [
      await press(cookie, "plain_deal"),
      await press(cookie, "plain_deal", undefined, "?dry_run=true"),
      await from(target, "/api/v1/actions/plain_deal", { headers: { cookie } }),
    ]) {
      const told = await answer.text();
      expect(told).toContain("is paused by Example Admin, so nothing is sent");
      expect(told).not.toContain(people[0]?.email);
      expect(told).not.toContain(reason);
    }
    // What a service account is told goes to another system.
    const account: Principal = {
      kind: "service_account",
      id: "example_service",
      roles: ["account_manager", "viewer"],
      attributes: { markets: ["DK"] },
      via: "api",
      client_id: null,
      connection: { kind: "api_key", id: randomUUID() },
    };
    const { service } = wide();
    const sent = { entity_key: "d1", fields: {}, press_id: randomUUID() };
    for (const ask of [
      () => service.run(account, randomUUID(), "plain_deal", sent, false),
      () => service.limits(account, randomUUID(), "plain_deal", {}),
    ])
      await expect(ask()).rejects.toMatchObject({
        code: "actions.paused",
        message: expect.stringMatching(
          /^\w+ is paused, so nothing is sent to it\.$/u,
        ) as string,
      });
  });

  it("says try again where nobody can say whether it is paused, and records it", async () => {
    const cookie = await person();
    const broken = {
      query: (...asked: [string, unknown[]]) =>
        JSON.stringify(asked).includes("from paused")
          ? Promise.reject(new Error("down"))
          : pool.query(...asked),
      connect: () => pool.connect(),
    } as unknown as typeof pool;
    const unsure = createApp({
      pool,
      auth: built.auth,
      logger,
      gitSha: "test",
      actionService: serve(authorizer, actions, connections, {}, broken)
        .service,
    });
    const at = "/api/v1/actions/plain_deal";
    const pressed = await from(unsure, at, {
      method: "POST",
      headers: { origin: BASE, cookie, "content-type": "application/json" },
      body: JSON.stringify({
        entity_key: "d1",
        fields: {},
        press_id: randomUUID(),
      }),
    });
    const asked = await from(unsure, at, { headers: { cookie } });
    expect([pressed.status, asked.status]).toEqual([503, 503]);
    expect(await count()).toBe(0);
    for (const verb of ["run", "limits"])
      expect(await decisions(verb)).toMatchObject([
        { decision: "deny", status: "unavailable", reason: "unavailable" },
      ]);
  });

  it("is not told to who may not run the action, or not on this row", async () => {
    const cookie = await person();
    const viewer = await person(["DK"], ["viewer"]);
    await pause("crm");
    const missing = await body(await press(cookie, "absent"));
    expect(await body(await press(viewer, "plain_deal"))).toEqual(missing);
    // Its policy reads the row, so a row that is not there is noticed, by both doors.
    rows = [];
    expect(await body(await press(cookie, "refund_deal", refund()))).toEqual(
      missing,
    );
    expect(
      await body(
        await from(target, "/api/v1/actions/refund_deal?entity_key=d1", {
          headers: { cookie },
        }),
      ),
    ).toEqual(missing);
  });

  it("does not make a press that was accepted read as refused", async () => {
    const cookie = await person();
    const again = { entity_key: "d1", fields: {}, press_id: randomUUID() };
    const id = await queued(await press(cookie, "plain_deal", again));
    await pause("crm");
    expect(await body(await press(cookie, "plain_deal", again))).toMatchObject({
      send_id: id,
      repeated: true,
    });
  });

  it("ends what is queued at the take, before the grant is spent, and says nothing was sent", async () => {
    const cookie = await person();
    const id = await queued(await press(cookie, "plain_deal"));
    const sending = await queued(await press(cookie, "plain_deal"));
    expect(await take(sending)).toBe(sending);
    await pause("crm");
    // Handed over by a sender that looked at nothing.
    expect(await take(id)).toBeNull();
    expect(await state(id)).toEqual({ status: "failed", reason: "paused" });
    const { rows: grants } = await migrator.query(
      "select consumed_at from action_send_grant where send_id=$1",
      [id],
    );
    expect(grants).toEqual([{ consumed_at: null }]);
    expect(
      await body(
        await from(target, `/api/v1/actions/sends/${id}`, {
          headers: { cookie },
        }),
      ),
    ).toMatchObject({
      status: "failed",
      reason: "paused",
      effect: "none",
      advice: expect.stringContaining("Nothing was sent") as string,
    });
    // One that is on its way is left alone, and one that ended does not come back.
    expect(await state(sending)).toMatchObject({ status: "sending" });
    await resume();
    expect(await take(id)).toBeNull();
    expect(await state(id)).toMatchObject({ status: "failed" });
  });

  it("ends one that waits for its release as paused, also for a later connection of a handler", async () => {
    const id = await waiting(await person());
    await pause("crm");
    expect(await wide().releases.drain()).toEqual(["refused"]);
    expect(await state(id)).toEqual({ status: "failed", reason: "paused" });
    expect(await decisions()).toMatchObject([
      { decision: "deny", status: "paused", reason: "paused" },
    ]);
    await resume();
    const handled = await queued(await press(await person(), "both_deal"));
    await migrator.query(
      "update action_send set needs_release=true where id=$1",
      [handled],
    );
    expect(await next()).toBeUndefined();
    await pause("erp");
    expect(await wide().releases.drain()).toEqual(["refused"]);
    expect(await state(handled)).toEqual({
      status: "failed",
      reason: "paused",
    });
  });

  it("gives back what the send held of a total", async () => {
    const cookie = await person();
    rows = [{ deal: "d1", currency: "EUR" }];
    const spend = () => press(cookie, "spend_deal", refund(800));
    const id = await queued(await spend());
    expect((await spend()).status).toBe(403);
    expect(await next()).toBeUndefined();
    await pause("crm");
    expect(await take(id)).toBeNull();
    expect(await state(id)).toEqual({ status: "failed", reason: "paused" });
    await resume();
    expect((await spend()).status).toBe(202);
  });

  it("is what alone lets the database end a send as paused", async () => {
    const id = await queued(await press(await person(), "both_deal"));
    const end = async (by: pg.Pool | pg.Client, names: string[] | null) =>
      (
        await by.query<{ held: boolean }>(
          "select public.action_send_pause($1,$2) as held",
          [id, names],
        )
      ).rows[0]?.held;
    for (const names of [["crm", "erp"], [], null])
      expect(await end(pool, names)).toBe(false);
    expect(await state(id)).toEqual({ status: "pending", reason: null });
    await pause("erp");
    // The send's own connection is crm, so the names say what else it calls.
    expect(await end(consumer, ["crm"])).toBe(false);
    expect(await end(consumer, ["crm", "erp"])).toBe(true);
    expect(await end(consumer, ["crm", "erp"])).toBe(false);
    expect(await state(id)).toEqual({ status: "failed", reason: "paused" });
  });
});

describe("a handler that waits", () => {
  const STATE = "only-for-the-next-run";
  const LOOK = "Wait for the label";
  const erp = {
    name: "erp",
    label: "The till",
    kind: "http" as const,
    origin: "https://erp.example.test",
    secret_names: ["CONNECTION__ERP__TOKEN"],
    allow: [{ operation: "book", method: "POST" as const, path: "/books" }],
  };
  const label: CatalogAction = {
    ...deal,
    name: "label_deal",
    uses: ["crm.refund", "erp.book"],
    fields: [note],
    target: { connections: ["crm", "erp"], handler: "label_deal" },
    limits: {
      timeout_seconds: 60,
      calls: 10,
      call_seconds: 10,
      request_bytes: 32768,
    },
    waits: { pause_seconds: 5, wakes: 3, total_seconds: 600 },
    handler_digest: "b".repeat(64),
    steps: ["Ask for the label", LOOK],
  };
  /** The same with a policy of its own, which reads the row. */
  const later: CatalogAction = {
    ...label,
    name: "later_deal",
    policy: "refund",
    decide_on: { fields: ["amount"], row: ["deals.status", "deals.country"] },
    fields: [{ name: "amount", type: "number", required: true }],
    target: { connections: ["crm", "erp"], handler: "later_deal" },
  };
  const declared = [...actions, label, later];
  const wide = (
    over: Partial<CatalogAction> = {},
    by = authorizer,
    via: typeof connections = [...connections, erp],
  ) =>
    serve(
      by,
      declared.map((each) =>
        "handler" in each.target ? { ...each, ...over } : each,
      ),
      via,
    );
  const appOf = (over: Partial<CatalogAction> = {}) =>
    createApp({
      pool,
      auth: built.auth,
      logger,
      gitSha: "test",
      actionService: wide(over).service,
    });
  let target: ReturnType<typeof createApp>;
  beforeAll(() => {
    target = appOf();
  });
  afterEach(() => migrator.query("delete from paused"));

  const wait = (id: string, wrote: boolean, after = 5) =>
    consumer.query<{ wakes: Date | null }>(
      "select public.action_send_wait($1,$2,600,3,$3,1,20,$4,$5::jsonb) as wakes",
      [
        id,
        after,
        JSON.stringify({ job: STATE }),
        wrote,
        JSON.stringify({
          status: "waiting",
          cause: null,
          message: null,
          error: null,
          calls: [
            {
              operation: wrote ? "erp.book" : "crm.refund",
              status: 200,
              ms: 3,
              write: wrote,
              started: true,
            },
          ],
        }),
      ],
    );
  /** A send whose handler has run once and asked to be run again. */
  const begun = async (cookie: string, wrote = true, name = "later_deal") => {
    const id = await queued(
      await from(target, `/api/v1/actions/${name}`, {
        method: "POST",
        headers: { origin: BASE, cookie, "content-type": "application/json" },
        body: JSON.stringify(
          name === "later_deal"
            ? refund()
            : { entity_key: "d1", fields: {}, press_id: randomUUID() },
        ),
      }),
    );
    if (name === "later_deal") {
      expect(await next()).toBeUndefined();
      expect(await wide().releases.drain()).toEqual(["released"]);
    }
    expect(await take(id)).toBe(id);
    for (const step of [1, 2])
      await consumer.query("select public.action_send_step($1,$2)", [id, step]);
    await wait(id, wrote);
    return id;
  };
  /** As if so much time had passed for it, and the sender looks. */
  const passed = async (id: string, seconds = 6) => {
    await migrator.query(
      `update action_send set requested_at=requested_at-d,started_at=started_at-d,woken_at=woken_at-d,
         wakes_at=wakes_at-d,waits_until=waits_until-d from (select make_interval(secs=>$2) as d) gone where id=$1`,
      [id, seconds],
    );
    return next();
  };
  const status = async (cookie: string, id: string) =>
    body(
      await from(target, `/api/v1/actions/sends/${id}`, {
        headers: { cookie },
      }),
    );
  const line = async (cookie: string, id: string, query = "") => {
    const { sends } = (await body(
      await from(target, `/api/v1/action-sends${query}`, {
        headers: { cookie },
      }),
    )) as { sends: Record<string, unknown>[] };
    return sends.find((each) => each.send_id === id);
  };

  it("says when it looks again and what it is on, and nothing of what it keeps", async () => {
    const cookie = await person();
    const id = await begun(cookie);
    const { rows: held } = await migrator.query<{ wakes_at: Date }>(
      "select wakes_at from action_send where id=$1",
      [id],
    );
    const answers = [await status(cookie, id), await line(cookie, id)];
    for (const told of answers)
      expect(told).toMatchObject({
        status: "waiting",
        effect: null,
        advice: null,
        waits: 1,
        wakes_at: held[0]?.wakes_at.toISOString(),
        steps: [
          { name: "Ask for the label", state: "finished" },
          { name: LOOK, state: "running", finished: 0 },
        ],
      });
    const { rows: written } = await migrator.query(
      "select t::text from audit_event t union all select t::text from action_send t union all select t::text from action_send_result t",
    );
    expect(JSON.stringify([answers, written])).not.toContain(STATE);
    // No grant and no reading reaches the state from the api's own login.
    for (const query of [
      "select state from public.action_send_wait",
      `select state from public.action_send_wake('${id}')`,
    ])
      await expect(pool.query(query)).rejects.toMatchObject({ code: "42501" });
    // A pause would end it, so whoever pauses is told of it.
    const { rows: ended } = await pool.query(
      "select public.action_send_waiting('crm','{}') as many",
    );
    expect(ended).toEqual([{ many: 1 }]);
  });

  it("asks everything again at each wake, also of an action that needs no release", async () => {
    const cookie = await person();
    for (const name of ["later_deal", "label_deal"]) {
      const id = await begun(cookie, true, name);
      const before = (await decisions()).length;
      for (const round of [1, 2]) {
        expect(await passed(id)).toBeUndefined();
        expect(await state(id)).toEqual({ status: "pending", reason: null });
        // Nobody has said yes yet.
        expect(await take(id)).toBeNull();
        read.mockClear();
        expect(await wide().releases.drain()).toEqual(["released"]);
        if (name === "later_deal") expect(read).toHaveBeenCalled();
        expect(await decisions()).toHaveLength(before + round);
        expect(await take(id)).toBe(id);
        expect(await take(id)).toBeNull();
        if (round === 1) {
          await wait(id, false);
          // What an earlier run may have done is not forgotten.
          expect(
            (
              await migrator.query(
                "select wrote from action_send where id=$1",
                [id],
              )
            ).rows,
          ).toEqual([{ wrote: true }]);
        }
      }
      await clear();
    }
  });

  it("is released at a wake however the clock ticks", async () => {
    const id = await begun(await person());
    expect(await passed(id)).toBeUndefined();
    // Two readings of the clock made a grant a microsecond too long, now and then.
    await migrator.query(`do $$ begin for i in 1..500 loop
      update action_send set release_wanted_at='2026-01-01' where id='${id}';
      if not action_send_release('${id}','2026-01-01') then raise 'not released'; end if;
    end loop; end $$`);
    expect(await take(id)).toBe(id);
  });

  const pause = (name: string) =>
    migrator.query("insert into paused(name,paused_by) values($1,'operator')", [
      name,
    ]);
  const CHANGED = "The action changed while it waited.";
  const LOST =
    "It is no longer allowed: the access, the sign-in or the row changed.";

  it.each([
    [
      "the handler is another one",
      "connection_changed",
      CHANGED,
      () => Promise.resolve(wide({ handler_digest: "c".repeat(64) })),
    ],
    [
      "the action is gone",
      "connection_changed",
      CHANGED,
      () => Promise.resolve(serve(authorizer, actions, [...connections, erp])),
    ],
    [
      "CONNECTION_ORIGINS gives a connection it calls another origin",
      "connection_changed",
      CHANGED,
      () =>
        Promise.resolve(
          wide({}, authorizer, [
            ...connections,
            { ...erp, ...{ deployed_origin: "https://erp.elsewhere.test" } },
          ]),
        ),
    ],
    [
      "a connection it calls is paused",
      "paused",
      "The till was paused.",
      async () => {
        await pause("erp");
        return wide();
      },
    ],
    [
      "the role is lost",
      "access_changed",
      LOST,
      async (id: string) => {
        await requester({ roles: ["viewer"] }, id);
        return wide();
      },
    ],
    [
      "the market is lost",
      "access_changed",
      LOST,
      async (id: string) => {
        await requester({ attributes: { markets: ["SE"] } }, id);
        return wide();
      },
    ],
    [
      "the row is closed",
      "access_changed",
      LOST,
      () => {
        rows = [{ deal: "d1", status: "closed", country: "DK", owner: null }];
        return Promise.resolve(wide());
      },
    ],
    [
      "the row is not theirs any more",
      "access_changed",
      LOST,
      () => {
        rows = [];
        return Promise.resolve(wide());
      },
    ],
  ])(
    "ends at its next wake where %s, and says what was done",
    async (_, reason, why, change) => {
      for (const wrote of [true, false]) {
        rows = [{ deal: "d1", status: "open", country: "DK", owner: null }];
        const cookie = await person();
        const id = await begun(cookie, wrote);
        const before = (await decisions()).length;
        const { releases } = await change(id);
        // Not before: until it is due it waits.
        expect(await next()).toBeUndefined();
        expect(await releases.drain()).toEqual([]);
        expect((await state(id))?.status).toBe("waiting");
        expect(await passed(id)).toBeUndefined();
        expect(await releases.drain()).toEqual(["refused"]);
        expect(await state(id)).toEqual({ status: "failed", reason });
        expect((await decisions()).slice(before)).toMatchObject([
          { decision: "deny", status: reason },
        ]);
        expect(await take(id)).toBeNull();
        const told = await line(cookie, id);
        expect(told).toMatchObject({
          status: wrote ? "unknown" : "failed",
          effect: wrote ? "part" : "none",
          reason,
        });
        const advice = String(told?.advice);
        const where = "Check what is missing before you do the rest.";
        // To press again does nothing twice only where nothing was done.
        const again =
          reason === "access_changed"
            ? `${why} Press again if it is still wanted.`
            : why;
        expect(advice).toBe(wrote ? `${why} ${where}` : again);
        expect(
          (await migrator.query("select from action_send_wait")).rowCount,
        ).toBe(0);
        await migrator.query("delete from paused");
        await clear();
      }
    },
  );

  it.each([
    ["signed out everywhere", signedOut],
    [
      "was given one market more",
      (id: string) => requester({ attributes: { markets: ["DK", "SE"] } }, id),
    ],
  ])(
    "holds a wake to the first press, though the rules say yes, when the person %s",
    async (_, change) => {
      const kept = await begun(await person());
      await passed(kept);
      expect(await wide().releases.drain()).toEqual(["released"]);
      expect(await take(kept)).toBe(kept);
      const cookie = await person();
      const id = await begun(cookie);
      await change(id);
      expect(await passed(id)).toBeUndefined();
      expect(await wide().releases.drain()).toEqual(["released"]);
      expect(await take(id)).toBeNull();
      expect(await state(id)).toEqual({
        status: "failed",
        reason: "access_changed",
      });
      expect((await line(cookie, id))?.advice).toBe(
        `${LOST} Check what is missing before you do the rest.`,
      );
    },
  );

  it("tells an administrator about somebody else, not about themselves", async () => {
    const cookie = await person();
    const id = await begun(cookie);
    await requester({ roles: ["viewer"] }, id);
    await passed(id);
    expect(await wide().releases.drain()).toEqual(["refused"]);
    const admin = await person(["DK"], ["admin", "account_manager"]);
    const told = await line(admin, id, "?everyone=true&limit=100");
    expect(told?.advice).toMatch(/^It is no longer allowed: /u);
  });

  it("ends when its whole time is over, though nobody could decide", async () => {
    const cookie = await person();
    const id = await begun(cookie, false);
    const down = wide(
      {},
      {
        ...authorizer,
        authorize: () => Promise.reject(new Error("no answer")),
      },
    );
    expect(await passed(id)).toBeUndefined();
    expect(await down.releases.drain()).toEqual(["undecided"]);
    // Longer than a grant lives and still within its time: it waits for an answer.
    expect((await state(id))?.status).toBe("pending");
    expect(await passed(id, 601)).toBeUndefined();
    expect(await state(id)).toEqual({ status: "failed", reason: "wait_over" });
    expect(await status(cookie, id)).toMatchObject({
      status: "failed",
      effect: "none",
      advice: "It was not ready in the time the action gives it.",
    });
  });

  it("says of a run lost after its wake that nobody can tell, and names no service", async () => {
    const cookie = await person();
    for (const wrote of [true, false]) {
      const id = await begun(cookie, wrote);
      await passed(id);
      expect(await wide().releases.drain()).toEqual(["released"]);
      expect(await take(id)).toBe(id);
      await passed(id, 121);
      await consumer.query("select public.action_send_recover()");
      expect(await status(cookie, id)).toMatchObject({
        status: "unknown",
        reason: "sender_failed",
        effect: wrote ? "part" : "unknown",
        advice: wrote
          ? "Check what is missing before you do the rest."
          : "Check the service before you do it again.",
      });
      await clear();
    }
  });

  it("is never kept as one that did nothing where an earlier run wrote", async () => {
    const cookie = await person();
    const id = await begun(cookie);
    await pause("crm");
    await passed(id);
    expect(await wide().releases.drain()).toEqual(["refused"]);
    await expect(
      pool.query("select public.action_send_keep_effect($1,'none')", [id]),
    ).rejects.toMatchObject({ constraint: "action_send_effect_check" });
    await createActionEffects({
      actions: declared,
      connections: [...connections, erp],
      pool,
      logger,
    })();
    // After its day the record of the calls is gone, and the words still hold.
    await migrator.query("delete from action_send_result");
    expect(await line(cookie, id)).toMatchObject({
      status: "unknown",
      effect: "part",
      advice: expect.stringMatching(/^Crm was paused\./u) as string,
    });
  });
});
