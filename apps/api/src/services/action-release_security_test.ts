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
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import { withDecisionScope } from "../access/decision-scope.js";
import type { CatalogAction } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createActionReleases } from "./action-release.js";
import { createActionService } from "./actions.js";
import type { QueryService } from "./query.js";
import { createRecordStore } from "./record-store.js";
import { ServiceError, unavailable } from "./service-error.js";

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
    columns: columns.map(({ name }) => ({ name, semantic_type: "text" })),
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
) => {
  const service = createActionService({
    pool,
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
  });
  return { service, releases };
};

const person = (markets = ["DK"], roles = ["account_manager", "viewer"]) =>
  signIn(built, roles, { markets });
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
  ).rows[0]?.id;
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
const requester = (change: string, id: string) =>
  migrator.query(
    `update access_assignment a set ${change},revision=revision+1 from "user" u, action_send s where s.id=$1 and u.id=s.requested_by and a.email=u.email`,
    [id],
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
  await migrator.query("delete from action_send_grant");
  await migrator.query("delete from action_send");
  await migrator.query("delete from audit_event where resource_kind='action'");
};
beforeEach(async () => {
  await clear();
  rows = [{ deal: "d1", status: "open", country: "DK", owner: null }];
  masked = [];
  denied = [];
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
    await pool.query("select public.action_send_release($1)", [id]);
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
    const outcomes = await Promise.all([
      serve().releases.drain(),
      serve().releases.drain(),
    ]);
    expect(outcomes.flat()).not.toContain("refused");
    const { rows: late } = await pool.query(
      "select public.action_send_release($1) as given",
      [id],
    );
    expect(late).toEqual([{ given: false }]);
    expect(await take(id)).toBe(id);
    // A no that comes late undoes nothing, and says nothing was undone.
    const { rows: refused } = await pool.query(
      "select public.action_send_release_refuse($1) as ended",
      [id],
    );
    expect(refused).toEqual([{ ended: false }]);
    expect(await state(id)).toMatchObject({ status: "sending" });
  });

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
    ["the role is gone", (id) => requester("roles='{viewer}'", id)],
    [
      "the market is gone",
      (id) => requester(`attributes='{"markets":["SE"]}'`, id),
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
    for (const changed of [
      serve(authorizer, []),
      serve(authorizer, actions, elsewhere),
      serve(
        authorizer,
        actions.map((each) => ({ ...each, fields: [note] })),
      ),
    ]) {
      const id = await waiting(await person());
      expect(await changed.releases.drain()).toEqual(["refused"]);
      expect(await state(id)).toMatchObject({ reason: "access_changed" });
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
    await requester(`attributes='{"markets":["SE"]}'`, lost);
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

it("an action without a policy leaves unasked, while the person keeps what they were given", async () => {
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
  // One market more takes nothing away.
  await requester(`attributes='{"markets":["DK","SE","NO"]}'`, id);
  expect(await take(id)).toBe(id);
  const lost = await plain();
  await requester(`attributes='{"markets":["DK"]}'`, lost);
  expect(await take(lost)).toBeNull();
  expect(await state(lost)).toEqual({
    status: "failed",
    reason: "access_changed",
  });
});

it("lets the api neither skip the flag nor lower it with a repeat", async () => {
  const arguments20 =
    "'refund_deal','crm','refund','d1','{}','person','x','{}','api',null,null,$1,'sales','[]',$2,'deals.deal',null,array['sales'],$3,null";
  const given = [randomUUID(), "a".repeat(64), randomUUID()];
  await expect(
    pool.query(`select public.action_send_enqueue(${arguments20})`, given),
  ).rejects.toMatchObject({ code: "42501" });
  const flags = async (flag: string) =>
    (
      await pool.query<{ id: string }>(
        `select public.action_send_enqueue(${arguments20},${flag}) as id`,
        given,
      )
    ).rows[0]?.id;
  // Only a clear no leaves without a release.
  const id = await flags("null");
  expect(await flags("false")).toBe(id);
  const { rows: held } = await migrator.query(
    "select needs_release from action_send where id=$1",
    [id],
  );
  expect(held).toEqual([{ needs_release: true }]);
  await expect(
    consumer.query("select public.action_send_release($1)", [id]),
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

it("writes no typed value, row value or address to Cerbos's log", async () => {
  const cookie = await person(["DK"]);
  const { rows: users } = await migrator.query<{ email: string }>(
    'select email from "user" order by created_at desc limit 1',
  );
  const sentinel = `row-${randomUUID()}`;
  rows = [{ deal: "d1", status: sentinel, country: "DK" }];
  expect((await run(cookie, "refund_deal", refund(734219))).status).toBe(403);
  rows = [{ deal: "d1", status: "open", country: "DK" }];
  const id = await queued(await run(cookie, "refund_deal", refund(734.219)));
  await next();
  await serve().releases.drain();
  expect(await take(id)).toBe(id);
  const written = cerbos.logs();
  // It did write, so silence proves something.
  expect(written).toContain("CheckResources");
  for (const value of [sentinel, "734219", "734.219", users[0]?.email ?? ""])
    expect(written).not.toContain(value);
});
