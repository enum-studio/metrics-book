/**
 * What a person's assistant asks for is never done by it. It is kept, the person sees what
 * a press would do now, and their own browser session alone answers, once, for exactly what
 * was shown. Everything here is the real press, the real table and the real policies.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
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
import type { CatalogAction, PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createApp } from "../app.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createActionReleases } from "./action-release.js";
import { rowDigestKey } from "./action-row-shown.js";
import { type ActionAnswer, createActionService } from "./actions.js";
import type { RequestView } from "./assistant-request-shapes.js";
import { endGrant } from "./connections.js";
import {
  type AssistantRequests,
  createAssistantRequests,
} from "./assistant-requests.js";
import { type Refuser, createAssistantAccess } from "./assistant-tools.js";
import type { DatasetCatalog, QueryService } from "./query.js";
import { createRecordStore } from "./record-store.js";
import type { ServiceError } from "./service-error.js";

const KEY = "PO-1042";
const SECRET = "Crimson mugs 7341";
const approve: CatalogAction = {
  name: "approve_order",
  label: "Approve purchase order",
  roles: ["buyer"],
  entity: "orders.order_id",
  assistants: "ask",
  policy: "approve",
  decide_on: {
    fields: ["amount"],
    row: ["orders.status", "orders.total", "orders.currency"],
  },
  fields: [
    {
      name: "amount",
      type: "number",
      required: true,
      min: 0,
      unit: { column: "currency" },
    },
    { name: "note", type: "text", max: 500 },
  ],
  target: { connection: "shop", operation: "approve" },
};
/** Named by no level, so no connector may ask for it, and `mb` may. */
const unnamed: CatalogAction = {
  ...approve,
  name: "return_order",
  label: "Send back purchase order",
  assistants: undefined,
};
/** A handler whose file says nothing of deleting, whatever it may call. */
const tidy: CatalogAction = {
  name: "tidy_order",
  label: "Tidy up purchase order",
  roles: ["buyer"],
  entity: "orders.order_id",
  assistants: "ask",
  fields: [],
  handler_digest: "e".repeat(64),
  target: { connection: "shop", handler: "tidy" },
};
const POLICY = `
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: action
  version: approve
  rules:
    - name: approve
      actions: [submit]
      effect: EFFECT_ALLOW
      roles: [buyer]
      condition:
        match:
          all:
            of:
              - expr: R.attr.fields.amount <= 20000.0
              - expr: R.attr.row.status == "open"
      output:
        when:
          conditionNotMet: '"Orders over 20,000 need a second person."'
`;
const connections = [
  {
    name: "shop",
    label: "The shop",
    kind: "http" as const,
    origin: "https://shop.example.com",
    secret_names: ["CONNECTION__SHOP__TOKEN"],
    allow: [
      { operation: "approve", method: "POST" as const, path: "/approvals" },
      { operation: "drop", method: "DELETE" as const, path: "/approvals" },
    ],
  },
];

const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const database = syncDatabase();
const built = build([]);
const clients: string[] = [];
let policy: PolicyCerbos;
let authorizer: Authorizer;

/** The row as the person's own governed query answers it now. */
let row: Record<string, string | null> | undefined;
/** The file as it is deployed now, and what the company withholds. */
let level: "ask" | "look" | undefined;
let withheld: Refuser | null;
/** What the handler may call, as deployed now. */
let calls: string[];
/** The label of the action that no assistant may ask for. */
let other: string;
/** Runs once, before the row is read for the time after `skip` others. */
let meanwhile:
  { skip: number; run: () => Promise<unknown> | undefined } | undefined;
const queryDataset = vi.fn(
  async (
    _principal: Principal,
    {
      aql,
      input,
    }: { aql: string; input: { filters: { values: readonly string[] }[] } },
  ) => {
    if (meanwhile !== undefined && meanwhile.skip-- === 0) {
      const { run } = meanwhile;
      meanwhile = undefined;
      await run();
    }
    const columns = [...aql.matchAll(/(\w+): orders\.(\w+)/gu)].map(
      ([, name = "", column = ""]) => ({ name, column }),
    );
    const found =
      row?.order_id === input.filters[0]?.values[0] ? row : undefined;
    return {
      has_more: false,
      next_cursor: null,
      columns: columns.map(({ name, column }) => ({
        name,
        semantic_type: column === "total" ? "number" : "text",
      })),
      result: {
        fields: columns.map(({ name }) => name),
        records: found
          ? [columns.map(({ column }) => found[column] ?? null)]
          : [],
      },
      masked_fields: [],
    };
  },
);
const catalog: DatasetCatalog = {
  names: () => ["sales"],
  attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
};
const queries = { queryDataset } as unknown as Pick<
  QueryService,
  "queryDataset" | "metricReading"
>;

function services(most = 20) {
  const actions = [
    { ...approve, ...(level !== "ask" && { assistants: level }) },
    { ...unnamed, label: other },
    { ...tidy, uses: calls },
  ];
  const pages = {
    actions,
    connections,
    record_types: [],
    apps: [],
    shell: {},
  } as unknown as PageCatalog;
  const press = createActionService({
    assistants: { ask: (...asked) => requests.ask(...asked) },
    pool,
    logger,
    authorizer,
    audit,
    actions,
    connections,
    recordTypes: [],
    records: createRecordStore(pool, authorizer, { actions, record_types: [] }),
    limiter: noLimit,
    queries,
    catalog,
  });
  const access = createAssistantAccess({
    authorizer,
    pages,
    decision: press.decision,
  });
  const requests: AssistantRequests = createAssistantRequests({
    pool,
    audit,
    logger,
    authorizer,
    catalog,
    queries,
    pages,
    apps: [],
    access: {
      toolOf: access.toolOf,
      mayAsk: async (...asked) =>
        withheld === "ceiling" ? "ceiling" : access.mayAsk(...asked),
    },
    press: press.forRequest,
    status: press.status,
    history: () => Promise.reject(new Error("no records here")),
    digestKey: rowDigestKey("a".repeat(64)),
    baseUrl: new URL(BASE),
    most,
    calls: noLimit,
  });
  const releases = createActionReleases({
    actions,
    connections,
    pool,
    listener: () => pool.connect(),
    decision: press.decision,
    access: built.access,
    audit,
    logger,
    refuser: requests.refuser,
  });
  const app = createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: "test",
    actionService: press,
    assistantRequests: requests,
  });
  return { press, requests, releases, app };
}

/** A person in their browser, with an assistant they connected and switched on. */
async function buyer(choice: "ask" | "look" | null = "ask") {
  const cookie = await signIn(built, ["buyer", "viewer"]);
  const session = await body(
    await from(built.app, "/api/auth/get-session", { headers: { cookie } }),
  );
  const { id } = session.user as { id: string };
  const client = `assistant_${randomUUID()}`;
  clients.push(client);
  await migrator.query(
    "insert into oauth_client(id,client_id,name,redirect_uris,scopes) values($1,$1,'Claude','{}',$2)",
    [client, ["metrics:read", "apps:use"]],
  );
  await migrator.query(
    `insert into oauth_consent(id,client_id,user_id,scopes,created_at,updated_at)
       values($1,$1,$2,$3,now() at time zone 'utc',now() at time zone 'utc')`,
    [client, id, ["metrics:read", "apps:use"]],
  );
  const choose = async (given: "ask" | "look" | null) => {
    await migrator.query("delete from assistant_choice where consent_id=$1", [
      client,
    ]);
    if (given !== null)
      await migrator.query(
        "insert into assistant_choice(consent_id,app,level) values($1,'shop',$2)",
        [client, given],
      );
  };
  await choose(choice);
  /** As the person changes it (assistant-choices.ts). */
  const lower = async () => {
    const db = await pool.connect();
    try {
      await db.query("begin");
      await db.query(
        "select id from oauth_consent where user_id=$1 and client_id=$2 order by created_at desc,id for update",
        [id, client],
      );
      await db.query("delete from assistant_choice where consent_id=$1", [
        client,
      ]);
      await db.query(
        "insert into assistant_choice(consent_id,app,level) values($1,'shop','look')",
        [client],
      );
      await db.query("commit");
    } catch (cause) {
      await db.query("rollback");
      throw cause;
    } finally {
      db.release();
    }
  };
  const assistant: Principal = {
    kind: "person",
    id,
    roles: ["buyer", "viewer"],
    attributes: {},
    via: "mcp",
    client_id: client,
    scopes: ["metrics:read", "apps:use"],
    connection: {
      kind: "oauth",
      id: client,
      sessionId: null,
      issuedAt: 0,
      expiresAt: 0,
    },
  };
  return { id, cookie, client, assistant, choose, lower };
}
type Buyer = Awaited<ReturnType<typeof buyer>>;
const mbOf = ({ assistant }: Buyer): Principal => ({
  ...assistant,
  via: "api",
  client_id: "mb-cli",
  connection: {
    kind: "oauth",
    id: "mb-cli",
    sessionId: null,
    issuedAt: 0,
    expiresAt: 0,
  },
});
const PRESS = {
  entity_key: KEY,
  fields: { amount: 18000, note: "Within the plan for June." },
};
const ask = async (
  { assistant }: Buyer,
  over: Record<string, unknown> = {},
  { press } = services(),
  name = approve.name,
): Promise<ActionAnswer> =>
  press.run(
    assistant,
    randomUUID(),
    name,
    { ...PRESS, press_id: randomUUID(), ...over },
    false,
  );
const idOf = ({ status, request }: ActionAnswer) => {
  expect(status).toBe("waiting");
  return request?.id ?? "";
};
const call = (
  cookie: string,
  path: string,
  payload?: unknown,
  headers: Record<string, string> = { origin: BASE },
  { app } = services(),
) =>
  from(app, `/api/v1${path}`, {
    ...(payload !== undefined && {
      method: "POST",
      body: JSON.stringify(payload),
    }),
    headers: { cookie, "content-type": "application/json", ...headers },
  });
const view = async (cookie: string, id: string) => {
  const answer = await call(cookie, `/requests/${id}`);
  expect(answer.status).toBe(200);
  expect(answer.headers.get("cache-control")).toBe("no-store");
  return (await answer.json()) as RequestView;
};
const digestOf = async (cookie: string, id: string) =>
  (await view(cookie, id)).shown?.digest ?? "";
const answerOf = async (response: Response) => {
  expect(response.status).toBe(200);
  return (await response.json()) as { answered: boolean; request: RequestView };
};
const press = async (cookie: string, id: string, digest: string) =>
  answerOf(await call(cookie, `/requests/${id}/approve`, { digest }));
const sends = async () =>
  (
    await migrator.query<{
      id: string;
      requested_by: string;
      via: string;
      asked_via: string | null;
      needs_release: boolean;
      status: string;
    }>(
      // Through which door it was pressed stands in the audit row of its grant.
      `select s.id,s.requested_by,e.via,s.asked_via,s.needs_release,s.status from action_send s
         left join action_send_grant g on g.send_id=s.id left join audit_event e on e.id=g.audit_id`,
    )
  ).rows;
const kept = async (id: string) =>
  (
    await migrator.query<{
      state: string;
      body: unknown;
      shown: unknown;
      send_id: string | null;
    }>("select state,body,shown,send_id from assistant_request where id=$1", [
      id,
    ])
  ).rows[0];
const audits = async (action: string) =>
  (
    await migrator.query<{
      decision: string;
      status: string;
      told: Record<string, unknown> | null;
    }>(
      `select decision,status,"after"->'assistant_request' as told from audit_event
        where resource_kind='assistant_request' and action=$1 order by id`,
      [action],
    )
  ).rows;
const COLUMNS = ["order_id", "status", "total", "currency"];
/** The policy tags on the order's number, which is what names it. */
const tag = (tags: string[]) =>
  migrator.query(
    "update catalog_node set attrs=$1::jsonb where id='dimension:orders.order_id'",
    [
      JSON.stringify({
        type: "text",
        primary_key: true,
        ...(tags.length > 0 && { policy_tags: tags }),
      }),
    ],
  );
const clear = async () => {
  await migrator.query("delete from assistant_request");
  await migrator.query("delete from action_send_grant");
  await migrator.query("delete from action_send");
  await migrator.query(
    "delete from audit_event where resource_kind in ('action','assistant_request')",
  );
};

beforeAll(async () => {
  policy = startCerbosPolicy({}, { "actions/approve.yaml": POLICY });
  authorizer = createAuthorizer(policy.url);
  await database.start();
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,datasets,attrs) values('model:orders','model','semantic','orders',array['sales'],'{}')
     on conflict(id) do update set datasets=excluded.datasets,attrs=excluded.attrs`,
  );
  for (const [kind, layer] of [
    ["dimension", "semantic"],
    ["dbt_column", "mart"],
  ])
    await migrator.query(
      `insert into catalog_node(id,kind,layer,name,datasets,attrs)
         select $1||':orders.'||c,$1,$2,c,array['sales'],'{"type":"text"}'::jsonb from unnest($3::text[]) c
       on conflict(id) do update set datasets=excluded.datasets,attrs=excluded.attrs`,
      [kind, layer, COLUMNS],
    );
  await tag([]);
  await migrator.query(
    `insert into catalog_edge(child_id,parent_id,level,edge_type)
       select 'dimension:orders.'||c,'model:orders','column','contains' from unnest($1::text[]) c
       union all
       select 'dimension:orders.'||c,'dbt_column:orders.'||c,'column','reads' from unnest($1::text[]) c
     on conflict do nothing`,
    [COLUMNS],
  );
}, 180_000);
beforeEach(async () => {
  await clear();
  await tag([]);
  row = {
    order_id: KEY,
    status: "open",
    total: "18000",
    currency: "DKK",
  };
  level = "ask";
  withheld = null;
  calls = ["shop.approve"];
  other = unnamed.label;
  meanwhile = undefined;
  queryDataset.mockClear();
});
afterAll(async () => {
  await clear();
  await migrator.query(
    "delete from catalog_edge where parent_id='model:orders' or parent_id like 'dbt_column:orders.%'",
  );
  await migrator.query(
    "delete from catalog_node where id='model:orders' or id like 'dimension:orders.%' or id like 'dbt_column:orders.%'",
  );
  await migrator.query("delete from oauth_client where client_id=any($1)", [
    clients,
  ]);
  policy.close();
  await Promise.all([auditPool.end(), database.stop()]);
});

describe("asking", () => {
  it("changes nothing: the press is kept and the answer is a link", async () => {
    const who = await buyer();
    const answer = await ask(who);
    const id = idOf(answer);
    expect(answer).toMatchObject({
      status: "waiting",
      record: null,
      request: { link: `${BASE}/requests/${id}` },
    });
    expect(await sends()).toEqual([]);
    expect(await view(who.cookie, id)).toMatchObject({
      state: "waiting",
      label: approve.label,
      key: KEY,
      asked_by: { name: "Claude", kind: "assistant", not_checked: true },
      shown: {
        fields: [{ name: "amount", unit: "DKK" }],
        texts: [{ name: "note", text: "Within the plan for June." }],
        changed: [],
      },
    });
    expect(await audits("ask_person")).toEqual([
      {
        decision: "allow",
        status: "asked",
        told: {
          action: approve.name,
          client: who.client,
          door: "assistant",
          level: "ask",
        },
      },
    ]);
  });

  it("holds for every sign-in the person gave away, whatever it says of itself", async () => {
    const who = await buyer();
    const { press: service } = services();
    const another: Principal = {
      ...mbOf(who),
      client_id: "another-client",
      connection: {
        kind: "oauth",
        id: "another-client",
        sessionId: null,
        issuedAt: 0,
        expiresAt: 0,
      },
    };
    for (const principal of [who.assistant, mbOf(who), another]) {
      const answer = await service.run(
        principal,
        randomUUID(),
        approve.name,
        { ...PRESS, press_id: randomUUID() },
        false,
      );
      expect(answer.status).toBe("waiting");
    }
    expect(await sends()).toEqual([]);
    // The browser's own press is an ordinary one.
    const answer = await call(who.cookie, `/actions/${approve.name}`, {
      ...PRESS,
      press_id: randomUUID(),
    });
    expect(answer.status).toBe(202);
    expect(await sends()).toMatchObject([{ via: "browser", asked_via: null }]);
  });

  it("answers with the first one where the same is asked again while it waits", async () => {
    const who = await buyer();
    const pressId = randomUUID();
    const id = idOf(await ask(who, { press_id: pressId }));
    for (const again of [pressId, randomUUID()])
      expect(await ask(who, { press_id: again })).toMatchObject({
        repeated: true,
        request: { id },
      });
    await expect(
      ask(who, { press_id: pressId, fields: { amount: 17000 } }),
    ).rejects.toMatchObject({ status: 409, code: "actions.press_reused" });
    const other = idOf(await ask(who, { fields: { amount: 17000 } }));
    expect(other).not.toBe(id);
    // Answered, the same change is a new request.
    await call(who.cookie, `/requests/${id}/decline`, {});
    expect(idOf(await ask(who))).not.toBe(id);
  });

  it("takes twenty that wait and refuses the next, also where all arrive together", async () => {
    const who = await buyer();
    const all = services();
    const settled = await Promise.allSettled(
      Array.from({ length: 21 }, (_, index) =>
        ask(who, { fields: { amount: index + 1 } }, all),
      ),
    );
    const refused = settled.filter((each) => each.status === "rejected");
    expect(refused).toHaveLength(1);
    expect(refused[0]?.reason).toMatchObject({
      status: 429,
      code: "assistants.requests_open",
      value: 20,
    });
    const [first] = settled.flatMap((each) =>
      each.status === "fulfilled" ? [idOf(each.value)] : [],
    );
    await call(who.cookie, `/requests/${first ?? ""}/decline`, {});
    expect((await ask(who, { fields: { amount: 99 } }, all)).status).toBe(
      "waiting",
    );
    // Another person's own twenty are theirs.
    expect((await ask(await buyer(), {}, all)).status).toBe("waiting");
  });

  it("asks the four, and says to the assistant no more than that there is no such action", async () => {
    const who = await buyer();
    const refused = async (by: Refuser, over: Partial<Principal> = {}) => {
      const { press: service } = services();
      const missing = await service
        .run(who.assistant, randomUUID(), "no_such_action", PRESS, false)
        .catch((cause: unknown) => cause);
      await expect(
        service.run(
          { ...who.assistant, ...over },
          randomUUID(),
          approve.name,
          { ...PRESS, press_id: randomUUID() },
          false,
        ),
      ).rejects.toMatchObject({
        status: 404,
        code: (missing as { code: string }).code,
        message: (missing as Error).message,
      });
      expect((await audits("ask_person")).at(-1)?.told?.refused_by).toBe(by);
    };
    await refused("person", { roles: ["viewer"] });
    withheld = "ceiling";
    await refused("ceiling");
    withheld = null;
    level = "look";
    await refused("file");
    level = undefined;
    await refused("file");
    level = "ask";
    await who.choose("look");
    await refused("choice");
    await who.choose(null);
    await refused("choice");
    expect(
      (await migrator.query("select 1 from assistant_request")).rowCount,
    ).toBe(0);
  });

  it("asks no more than a press may do: the action's policy says no at once", async () => {
    const who = await buyer();
    await expect(ask(who, { fields: { amount: 20001 } })).rejects.toMatchObject(
      { status: 403 },
    );
    row = undefined;
    await expect(ask(who)).rejects.toBeDefined();
    expect(
      (await migrator.query("select 1 from assistant_request")).rowCount,
    ).toBe(0);
  });

  it("shows what the assistant wrote as it was written, less the marks that draw nothing", async () => {
    const who = await buyer();
    const note =
      "Fine\u202E\u2066 by me\u0007\u200B.\n[Approve](https://bad.example.com) <a href=x>here</a>";
    const id = idOf(await ask(who, { fields: { amount: 1, note } }));
    const { shown } = await view(who.cookie, id);
    expect(shown?.texts).toEqual([
      {
        name: "note",
        text: "Fine by me.\n[Approve](https://bad.example.com) <a href=x>here</a>",
      },
    ]);
    const { answered } = await press(who.cookie, id, shown?.digest ?? "");
    expect(answered).toBe(true);
    // What was read is what goes.
    const { rows } = await migrator.query<{ fields: { note: string } }>(
      "select fields from action_send",
    );
    expect(rows[0]?.fields.note).toBe(shown?.texts[0]?.text);
  });
});

it("adds the action's name where another action reads the same, on the page and in the list", async () => {
  const who = await buyer();
  const id = idOf(await ask(who));
  const alone = await view(who.cookie, id);
  expect(alone.label).toBe("Approve purchase order");
  other = "approve  Purchase order ";
  const beside = await view(who.cookie, id);
  expect(beside.label).toBe("Approve purchase order (approve_order)");
  expect(await (await call(who.cookie, "/me/requests")).json()).toMatchObject({
    requests: [{ id, label: beside.label }],
  });
  // The page before said something else, so its yes is to nothing.
  expect(await press(who.cookie, id, alone.shown?.digest ?? "")).toMatchObject({
    answered: false,
    request: { label: beside.label },
  });
  expect(await sends()).toEqual([]);
});

describe("answering", () => {
  it("makes one send of the person's own, which is asked about again before it leaves", async () => {
    const who = await buyer();
    const id = idOf(await ask(who));
    const { answered, request } = await press(
      who.cookie,
      id,
      await digestOf(who.cookie, id),
    );
    expect(answered).toBe(true);
    expect(request).toMatchObject({
      state: "approved",
      key: KEY,
      sent: { status: "pending" },
    });
    const [send, ...more] = await sends();
    expect(more).toEqual([]);
    expect(send).toMatchObject({
      requested_by: who.id,
      via: "browser",
      asked_via: "assistant",
      needs_release: true,
    });
    // Nothing that was typed is kept with the request.
    expect(await kept(id)).toEqual({
      state: "approved",
      body: null,
      shown: null,
      send_id: send?.id,
    });
    expect(
      (await audits("approve_request")).map(({ status }) => status),
    ).toEqual(["decided", "ok"]);
    const { requests } = services();
    expect(await requests.read(who.assistant, randomUUID(), id)).toMatchObject({
      state: "approved",
      sent: "pending",
    });
  });

  it("counts once: two approvals, and an approval beside a decline", async () => {
    const who = await buyer();
    const all = services();
    const post = (id: string, verb: string, payload: unknown) =>
      call(
        who.cookie,
        `/requests/${id}/${verb}`,
        payload,
        { origin: BASE },
        all,
      ).then(answerOf);
    const twice = idOf(await ask(who));
    const digest = await digestOf(who.cookie, twice);
    const both = await Promise.all([
      post(twice, "approve", { digest }),
      post(twice, "approve", { digest }),
    ]);
    expect(both.filter(({ answered }) => answered)).toHaveLength(1);
    expect(await sends()).toHaveLength(1);
    for (let round = 0; round < 5; round += 1) {
      await clear();
      const id = idOf(await ask(who));
      const shown = await digestOf(who.cookie, id);
      const [approved, declined] = await Promise.all([
        post(id, "approve", { digest: shown }),
        post(id, "decline", {}),
      ]);
      expect([approved.answered, declined.answered].sort()).toEqual([
        false,
        true,
      ]);
      expect(await sends()).toHaveLength(approved.answered ? 1 : 0);
      expect((await kept(id))?.state).toBe(
        approved.answered ? "approved" : "declined",
      );
    }
  });

  type Change = [string, (who: Buyer) => Promise<unknown> | undefined];
  /** Each makes the page of a waiting request another one. */
  const shownAnew: Change[] = [
    [
      "the row's total",
      () => {
        row = { ...row, total: "24000" };
        return undefined;
      },
    ],
    [
      "the unit of what was typed",
      () => {
        row = { ...row, currency: "EUR" };
        return undefined;
      },
    ],
    [
      "what the policy decides",
      () => {
        row = { ...row, status: "closed" };
        return undefined;
      },
    ],
  ];
  /** Each makes it one the person may do no more, or that is not theirs to see. */
  const over: Change[] = [
    [
      "the row, which is gone",
      () => {
        row = undefined;
        return undefined;
      },
    ],
    [
      "the level in the file",
      () => {
        level = "look";
        return undefined;
      },
    ],
    [
      "the ceiling",
      () => {
        withheld = "ceiling";
        return undefined;
      },
    ],
    ["what the person chose", (who) => who.choose("look")],
  ];
  it.each([...shownAnew, ...over])(
    "sends nothing where %s changed after the page was read",
    async (_, change) => {
      const who = await buyer();
      const id = idOf(await ask(who));
      const digest = await digestOf(who.cookie, id);
      await change(who);
      const { answered, request } = await press(who.cookie, id, digest);
      expect(answered).toBe(false);
      expect(request.shown?.digest).not.toBe(digest);
      expect(await sends()).toEqual([]);
      expect((await kept(id))?.state).toBe("waiting");
      expect((await audits("approve_request")).at(-1)?.decision).toBe("deny");
      // It can always be declined.
      expect(
        await answerOf(await call(who.cookie, `/requests/${id}/decline`, {})),
      ).toMatchObject({ answered: true, request: { state: "declined" } });
    },
  );

  it.each(shownAnew)(
    "sends nothing where %s changed in the middle of the press",
    async (_, change) => {
      const who = await buyer();
      const id = idOf(await ask(who));
      const digest = await digestOf(who.cookie, id);
      // The page is worked out once more before the press, which reads it as often.
      const before = queryDataset.mock.calls.length;
      await view(who.cookie, id);
      const skip = queryDataset.mock.calls.length - before;
      expect(skip).toBeGreaterThan(0);
      meanwhile = { skip, run: () => change(who) };
      const { answered } = await press(who.cookie, id, digest);
      expect(meanwhile).toBeUndefined();
      expect(answered).toBe(false);
      expect(await sends()).toEqual([]);
      expect((await kept(id))?.state).toBe("waiting");
    },
  );

  it("says what changed with the old value under the new one, and takes the new digest", async () => {
    const who = await buyer();
    const id = idOf(await ask(who));
    row = { ...row, total: "19500" };
    const { shown } = await view(who.cookie, id);
    expect(shown?.changed).toHaveLength(1);
    expect(shown?.thing?.columns).toContainEqual(
      expect.objectContaining({ name: "orders.total", was: "18000" }),
    );
    expect((await press(who.cookie, id, shown?.digest ?? "")).answered).toBe(
      true,
    );
  });

  it("says why the action's policy stops it now", async () => {
    const who = await buyer();
    const id = idOf(await ask(who));
    row = { ...row, status: "closed" };
    expect(await view(who.cookie, id)).toMatchObject({
      state: "waiting",
      key: KEY,
      blocked: { message: expect.any(String) as string },
    });
  });

  it("runs out: also in the middle of the press, and its values are cleared and written down", async () => {
    const who = await buyer();
    const id = idOf(await ask(who));
    const digest = await digestOf(who.cookie, id);
    const end = () =>
      migrator.query(
        "update assistant_request set created_at=created_at-interval '2 days',expires_at=clock_timestamp()-interval '1 second' where id=$1",
        [id],
      );
    // The view is worked out while it waits, and the send is queued when it does not.
    meanwhile = { skip: 0, run: end };
    const { answered, request } = await press(who.cookie, id, digest);
    expect(answered).toBe(false);
    expect(request.state).toBe("expired");
    expect(await sends()).toEqual([]);
    const { requests } = services();
    expect(await requests.sweep()).toBe(1);
    expect(await kept(id)).toMatchObject({
      state: "expired",
      body: null,
      shown: null,
    });
    expect(await audits("expire_request")).toMatchObject([
      { status: "expired", told: { client: who.client } },
    ]);
    expect(await requests.sweep()).toBe(0);
    expect(
      (await answerOf(await call(who.cookie, `/requests/${id}/decline`, {})))
        .answered,
    ).toBe(false);
  });

  // One sign-in of a client that holds several, such as mb on another machine, ends what
  // waits for the whole client: the request does not say which of them asked.
  it.each([
    "deleting the consent",
    "revoking its tokens",
    "revoking one of its sign-ins",
  ])("ends with the connection: %s", async (how) => {
    const who = await buyer();
    const id = idOf(await ask(who));
    const digest = await digestOf(who.cookie, id);
    if (how === "deleting the consent")
      await migrator.query("delete from oauth_consent where client_id=$1", [
        who.client,
      ]);
    else
      await migrator.query(
        "insert into oauth_revocation(user_id,client_id,session_id,revoked_at) values($1,$2,$3,now())",
        [
          who.id,
          who.client,
          how === "revoking one of its sign-ins" ? "another-sign-in" : null,
        ],
      );
    expect(await kept(id)).toMatchObject({ state: "gone", body: null });
    expect(await press(who.cookie, id, digest)).toMatchObject({
      answered: false,
      request: { state: "gone" },
    });
    expect(await sends()).toEqual([]);
  });
});

it("says that a handler deletes as soon as it may, and takes no approval of the page before", async () => {
  const who = await buyer();
  const id = idOf(await ask(who, { fields: {} }, undefined, tidy.name));
  const before = await view(who.cookie, id);
  expect(before.shown?.deletes).toBeNull();
  calls = ["shop.approve", "shop.drop"];
  const refused = await press(who.cookie, id, before.shown?.digest ?? "");
  expect(refused).toMatchObject({
    answered: false,
    request: {
      state: "waiting",
      shown: { deletes: "delete", action_changed: true },
    },
  });
  expect(await sends()).toEqual([]);
  // Said, the approval confirms it as a press of the person's own is confirmed.
  expect(
    (await press(who.cookie, id, refused.request.shown?.digest ?? "")).answered,
  ).toBe(true);
  expect(await sends()).toHaveLength(1);
});

it("beside a disconnect or a lower choice it is approved or it is over, and nobody waits for the other", async () => {
  const all = services();
  const deadlocks = async () =>
    Number(
      (
        await migrator.query<{ deadlocks: string }>(
          "select deadlocks from pg_stat_database where datname=current_database()",
        )
      ).rows[0]?.deadlocks,
    );
  const before = await deadlocks();
  for (let round = 0; round < 24; round += 1) {
    await clear();
    const who = await buyer();
    const id = idOf(await ask(who, {}, all));
    const digest = await digestOf(who.cookie, id);
    const lowers = round % 3 === 2;
    const other = async () => {
      if (lowers) {
        await who.lower();
        return;
      }
      // As every way to end a connection does it (connections.ts).
      const db = await pool.connect();
      try {
        await db.query("begin");
        await db.query('select id from "user" where id=$1 for update', [
          who.id,
        ]);
        await endGrant(db, {
          userId: who.id,
          clientId: who.client,
          sessionId: null,
        });
        await db.query("commit");
      } catch (cause) {
        await db.query("rollback");
        throw cause;
      } finally {
        db.release();
      }
    };
    const [approved] = await Promise.all([
      call(
        who.cookie,
        `/requests/${id}/approve`,
        { digest },
        { origin: BASE },
        all,
      ).then(answerOf),
      new Promise((resolve) =>
        setTimeout(resolve, round * 4 * Math.random()),
      ).then(other),
    ]);
    expect(await sends()).toHaveLength(approved.answered ? 1 : 0);
    expect((await kept(id))?.state).toBe(
      approved.answered ? "approved" : lowers ? "waiting" : "gone",
    );
  }
  expect(await deadlocks()).toBe(before);
}, 180_000);

describe("a person who may no longer be here", () => {
  it("is suspended: what waits for them is over, and coming back brings none of it back", async () => {
    const who = await buyer();
    const id = idOf(await ask(who));
    const digest = await digestOf(who.cookie, id);
    const admin = (await body(
      await from(built.app, "/api/auth/get-session", {
        headers: { cookie: await signIn(built, ["admin"]) },
      }),
    )) as { user: { id: string }; session: { id: string } };
    const change = (kind: string) =>
      pool.query("select access_apply($1,$2,'web',null,$3,$4)", [
        admin.user.id,
        admin.session.id,
        randomUUID(),
        { kind, person_id: who.id, reason: "They left." },
      ]);
    await change("suspend");
    expect(await kept(id)).toMatchObject({
      state: "gone",
      body: null,
      shown: null,
    });
    expect(
      (await call(who.cookie, `/requests/${id}/approve`, { digest })).status,
    ).toBe(401);
    await change("unsuspend");
    expect((await kept(id))?.state).toBe("gone");
    expect(await sends()).toEqual([]);
  });

  it("is deleted: nothing of what waited is left, and nothing was sent", async () => {
    const who = await buyer();
    const id = idOf(await ask(who));
    const digest = await digestOf(who.cookie, id);
    await migrator.query(
      "delete from access_assignment where accepted_user_id=$1",
      [who.id],
    );
    await migrator.query('delete from "user" where id=$1', [who.id]);
    expect(await kept(id)).toBeUndefined();
    expect(
      (await call(who.cookie, `/requests/${id}/approve`, { digest })).status,
    ).toBe(401);
    expect(await sends()).toEqual([]);
    expect(await services().requests.sweep()).toBe(0);
  });
});

it("ends each approved send that has not left where the api goes back to one that asks nobody again", async () => {
  const who = await buyer();
  const ids: string[] = [];
  for (const amount of [1, 2, 3]) {
    const id = idOf(await ask(who, { fields: { amount } }));
    await press(who.cookie, id, await digestOf(who.cookie, id));
    ids.push((await kept(id))?.send_id ?? "");
  }
  const [, waits, leaves] = ids;
  const own = await call(who.cookie, `/actions/${approve.name}`, {
    ...PRESS,
    press_id: randomUUID(),
  });
  const { send_id } = (await own.json()) as { send_id: string };
  const down = await readFile(
    new URL("../../drizzle/down/0179_assistant_request.sql", import.meta.url),
    "utf8",
  );
  const db = await migrator.connect();
  try {
    await db.query("begin");
    await db.query(
      `update action_send set status='waiting',waits=1,started_at=clock_timestamp(),
         wakes_at=clock_timestamp()+interval '1 minute',waits_until=clock_timestamp()+interval '2 minutes' where id=$1`,
      [waits],
    );
    await db.query(
      "update action_send set status='sending',started_at=clock_timestamp() where id=$1",
      [leaves],
    );
    for (const statement of down.split("--> statement-breakpoint"))
      await db.query(statement);
    const { rows } = await db.query<{
      id: string;
      status: string;
      reason: string | null;
    }>("select id,status,reason from action_send");
    const found = new Map(
      rows.map(({ id, status, reason }) => [id, [status, reason]]),
    );
    expect([...ids, send_id].map((id) => found.get(id))).toEqual([
      ["failed", "access_changed"],
      ["failed", "access_changed"],
      // Nobody can say whether that one arrived.
      ["failed", "sender_failed"],
      // The person's own press is asked about by nobody else.
      ["pending", null],
    ]);
  } finally {
    await db.query("rollback");
    db.release();
  }
});

describe("the release asks again", () => {
  const wanted = async (id: string) => {
    await database.consumer.query("select public.action_send_next()");
    const { rows } = await migrator.query<{ status: string }>(
      "select status from action_send where id=$1",
      [id],
    );
    expect(rows[0]?.status).toBe("pending");
  };
  const approved = async (who: Buyer) => {
    const id = idOf(await ask(who));
    await press(who.cookie, id, await digestOf(who.cookie, id));
    const [send] = await sends();
    await wanted(send?.id ?? "");
    return { id, send: send?.id ?? "" };
  };
  const reasons = async () =>
    (
      await migrator.query<{ reason: string | null }>(
        "select reason from audit_event where resource_kind='action' and action='release'",
      )
    ).rows.map(({ reason }) => reason);

  it("lets it go while all four say yes", async () => {
    await approved(await buyer());
    expect(await services().releases.drain()).toEqual(["released"]);
  });

  it.each([
    ["choice", (who: Buyer) => who.choose("look")],
    [
      "ceiling",
      () => {
        withheld = "ceiling";
        return undefined;
      },
    ],
    [
      "file",
      () => {
        level = "look";
        return undefined;
      },
    ],
    [
      "choice",
      (who: Buyer) =>
        migrator.query("delete from oauth_consent where client_id=$1", [
          who.client,
        ]),
    ],
  ] as const)("holds it back where the %s says no by then", async (by, end) => {
    const who = await buyer();
    await approved(who);
    await end(who);
    expect(await services().releases.drain()).toEqual(["refused"]);
    expect(await reasons()).toEqual([`assistant_${by}`]);
    expect(await sends()).toMatchObject([{ status: "failed" }]);
  });

  it("holds it back where nobody can say who asked", async () => {
    await approved(await buyer());
    await migrator.query("delete from assistant_request");
    expect(await services().releases.drain()).toEqual(["refused"]);
  });
});

describe("for everybody else it is as one that is not there", () => {
  it("another person, an administrator who views as them, a connector, mb and an API key", async () => {
    const who = await buyer();
    const id = idOf(await ask(who));
    const digest = await digestOf(who.cookie, id);
    const { requests } = services();
    const session: Principal = {
      ...who.assistant,
      via: "browser",
      client_id: null,
      connection: { kind: "session", id: "s-1" },
    };
    // A view as them that is really under way, or nothing of it could be written down.
    const viewing = randomUUID();
    const admin = (await buyer()).id;
    const { rows: views } = await migrator.query<{ id: string }>(
      `insert into access_impersonation(actor_person_id,target_person_id,actor_session_id,target_session_id,expires_at)
         values($1,$2,$3,$4,now()+interval '10 minutes') returning id`,
      [admin, who.id, randomUUID(), viewing],
    );
    onTestFinished(async () => {
      await migrator.query(
        "delete from access_impersonation where target_session_id=$1",
        [viewing],
      );
    });
    const others: Record<string, Principal> = {
      "another person": { ...session, id: (await buyer()).id },
      "an administrator who views as them": {
        ...session,
        connection: { kind: "session", id: viewing },
        sid: viewing,
        impersonation: {
          id: views[0]?.id ?? "",
          actor_person_id: admin,
          actor_session_id: "s-2",
        },
      } as Principal,
      "another assistant of theirs": mbOf(who),
      "an API key": {
        ...session,
        kind: "service_account",
        via: "api",
        connection: undefined,
      } as unknown as Principal,
    };
    const refusal = (work: Promise<unknown>) =>
      work.then(
        () => "answered",
        (cause: unknown) => {
          const { status, code, message } = cause as ServiceError;
          return { status, code, message };
        },
      );
    const missing = await refusal(
      requests.decline(session, randomUUID(), randomUUID()),
    );
    expect(missing).toMatchObject({ status: 404, code: "request_not_found" });
    // One after the other, so that no refusal is left unheard while another is read.
    const tries: ((other: Principal) => Promise<unknown>)[] = [
      (other) => requests.read(other, randomUUID(), id),
      (other) => requests.approve(other, randomUUID(), id, digest, new Date()),
      (other) => requests.decline(other, randomUUID(), id),
    ];
    for (const [name, other] of Object.entries(others))
      for (const attempt of tries)
        expect(await refusal(attempt(other)), name).toEqual(missing);
    // The assistant that asked reads the outcome alone, and answers nothing.
    expect(await requests.read(who.assistant, randomUUID(), id)).toEqual({
      id,
      state: "waiting",
      expires_at: expect.any(String) as string,
      link: `${BASE}/requests/${id}`,
    });
    for (const attempt of tries.slice(1))
      expect(await refusal(attempt(who.assistant))).toEqual(missing);
    await expect(
      requests.mine(who.assistant, randomUUID()),
    ).rejects.toMatchObject({
      status: 403,
    });
    expect((await kept(id))?.state).toBe("waiting");
    expect(await sends()).toEqual([]);
  });

  it("is answered from our own pages alone", async () => {
    const who = await buyer();
    const id = idOf(await ask(who));
    const digest = await digestOf(who.cookie, id);
    for (const origin of ["https://other.example.com", "null"])
      for (const verb of ["approve", "decline"])
        expect(
          (
            await call(
              who.cookie,
              `/requests/${id}/${verb}`,
              { digest },
              { origin },
            )
          ).status,
        ).toBe(403);
    expect((await kept(id))?.state).toBe("waiting");
  });

  it("lists to the person what waits, and leaves out what they may no longer do or see", async () => {
    const who = await buyer();
    const id = idOf(await ask(who));
    const list = async () =>
      (
        (await (await call(who.cookie, "/me/requests")).json()) as {
          requests: { id: string }[];
        }
      ).requests;
    expect(await list()).toMatchObject([
      { id, label: approve.label, key: KEY, in: { label: "The shop" } },
    ]);
    withheld = "ceiling";
    expect(await list()).toEqual([]);
    withheld = null;
    await who.choose(null);
    expect(await list()).toEqual([]);
    await who.choose("ask");
    // Its row is not there any more, so its page is closed too.
    const held = row;
    row = undefined;
    expect(await list()).toEqual([]);
    expect((await view(who.cookie, id)).state).toBe("not_allowed");
    row = held;
    expect(await list()).toHaveLength(1);
    // Its number is one they may not see any more.
    await tag(["pii"]);
    expect(await list()).toEqual([]);
    expect(await view(who.cookie, id)).toMatchObject({
      state: "not_allowed",
      label: null,
      key: null,
    });
  });
});

it("tells no audit row and no log what was typed or what the row holds", async () => {
  const who = await buyer();
  const id = idOf(await ask(who, { fields: { amount: 18000, note: SECRET } }));
  await press(who.cookie, id, await digestOf(who.cookie, id));
  const { rows } = await migrator.query<{ whole: string }>(
    "select row_to_json(a)::text as whole from audit_event a where resource_kind in ('action','assistant_request')",
  );
  expect(rows.length).toBeGreaterThan(3);
  expect(rows.map(({ whole }) => whole).join("\n")).not.toContain(SECRET);
});
