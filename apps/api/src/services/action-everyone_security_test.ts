/**
 * `roles: everyone`: the action's own policy decides alone, for every signed-in
 * person and never for a service account, by any door.
 */
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
  declaration,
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
import { apiKeyRuntime } from "../auth/api-keys.js";
import { createActionReleases } from "./action-release.js";
import { createActionService } from "./actions.js";
import type { QueryService } from "./query.js";
import { createRecordStore } from "./record-store.js";

const SHARED = readFileSync(
  new URL(
    "../../../../examples/ecommerce/access/policies/actions.yaml",
    import.meta.url,
  ),
  "utf8",
);
const [LISTED = ""] = SHARED.split(/(?<=P\.roles\)\n)/u);
const PERSON = '              - expr: P.attr.principal_kind == "person"\n';

const submit = (version: string, condition: string) => `
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: action
  version: ${version}
  rules:
    - actions: [submit]
      effect: EFFECT_ALLOW
      roles: ["*"]
      condition:
        match:
          expr: ${condition}
`;
const target = { connection: "crm", operation: "ask" };
const ask: CatalogAction = {
  name: "ask_for_access",
  label: "Ask",
  does: "create",
  starts_from: "nothing",
  unscoped: "Anyone may ask.",
  roles: "everyone",
  policy: "ask",
  decide_on: { fields: ["days"] },
  fields: [{ name: "days", type: "number", required: true, unit: "count" }],
  target,
};
const listed: CatalogAction = {
  ...ask,
  name: "ask_as_manager",
  roles: ["account_manager"],
};
const own: CatalogAction = {
  name: "close_own_deal",
  label: "Close",
  entity: "deals.deal",
  roles: "everyone",
  policy: "own",
  decide_on: { row: ["deals.owner"] },
  fields: [],
  target,
};
const connections = [
  {
    name: "crm",
    kind: "http" as const,
    origin: "https://crm.example.test",
    secret_names: ["CONNECTION__CRM__TOKEN"],
    allow: [{ operation: "ask", method: "POST" as const, path: "/asks" }],
  },
];

const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const database = syncDatabase();
const built = build([]);
/** Whose deal the one row is. */
let owner = "nobody@example.com";
const queries = {
  queryDataset: (_: Principal, input: { aql: string }) => {
    const columns = [...input.aql.matchAll(/(\w+): deals\.(\w+)/gu)].map(
      ([, name = "", column = ""]) => ({ name, column }),
    );
    return Promise.resolve({
      has_more: false,
      next_cursor: null,
      columns: columns.map(({ name }) => ({ name, semantic_type: "text" })),
      result: {
        fields: columns.map(({ name }) => name),
        records: [
          columns.map(({ column }) => (column === "owner" ? owner : "d1")),
        ],
      },
      masked_fields: [],
    });
  },
} as unknown as Pick<QueryService, "queryDataset" | "metricReading">;

/** The project's shared policy as it ships, from before the word, and without its person. */
type Shared = "shipped" | "before" | "loose";
const policies = {} as Record<Shared, PolicyCerbos>;
const authorizers = {} as Record<Shared, Authorizer>;
const serve = (shared: Shared = "shipped", actions = [ask, listed, own]) => {
  const authorizer = authorizers[shared];
  const service = createActionService({
    assistants: "run_at_once",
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
    catalog: {
      names: () => ["sales"],
      attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
    },
  });
  return service;
};
const appOf = (shared?: Shared, auth = built.auth) =>
  createApp({
    pool,
    auth,
    logger,
    gitSha: "test",
    apiKeys: apiKeyRuntime(pool),
    actionService: serve(shared),
  });
type App = ReturnType<typeof appOf>;
const asking = (days = 5) => ({ fields: { days }, press_id: randomUUID() });
const press = (
  app: App,
  who: Record<string, string>,
  name = ask.name,
  payload: unknown = asking(),
  query = "",
) =>
  from(app, `/api/v1/actions/${name}${query}`, {
    method: "POST",
    headers: { origin: BASE, "content-type": "application/json", ...who },
    body: JSON.stringify(payload),
  });
/** The id of whoever is signed in with these headers. */
const idOf = async (headers: Record<string, string>) =>
  (await body(await from(built.rest, "/api/v1/whoami", { headers }))).id;
const shown = (app: App, who: Record<string, string>, name = ask.name) =>
  from(app, `/api/v1/actions/${name}`, { headers: who });
const sends = async () =>
  (
    await migrator.query<{ status: string; reason: string | null }>(
      "select status,reason from action_send order by requested_at",
    )
  ).rows;
/** What the audit says of the last decision of this kind. */
const reason = async (action: string) =>
  (
    await migrator.query<{ reason: string | null }>(
      "select reason from audit_event where resource_kind='action' and action=$1 order by id desc limit 1",
      [action],
    )
  ).rows[0]?.reason;

const clear = async () => {
  await migrator.query("delete from action_send_grant");
  await migrator.query("delete from action_send");
  await migrator.query("delete from audit_event where resource_kind='action'");
};
beforeAll(async () => {
  expect(LISTED).not.toBe(SHARED);
  expect(SHARED).toContain(PERSON);
  const decided = {
    "actions/ask.yaml": submit("ask", "R.attr.fields.days <= 10.0"),
    "actions/own.yaml": submit("own", "R.attr.row.owner == P.attr.email"),
  };
  policies.shipped = startCerbosPolicy({}, decided);
  policies.before = startCerbosPolicy(
    {},
    { ...decided, "actions.yaml": LISTED },
  );
  policies.loose = startCerbosPolicy(
    {},
    { ...decided, "actions.yaml": SHARED.replace(PERSON, "") },
  );
  for (const shared of ["shipped", "before", "loose"] as const)
    authorizers[shared] = createAuthorizer(policies[shared].url);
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
}, 180_000);
beforeEach(clear);
afterAll(async () => {
  await clear();
  await migrator.query(
    "delete from catalog_node where id in ('dimension:deals.deal','model:deals')",
  );
  for (const policy of Object.values(policies)) policy.close();
  await Promise.all([auditPool.end(), database.stop()]);
});

describe("a signed-in person", () => {
  // `no_permissions` is a role that no policy, page or action names: access
  // admits nobody without one.
  it.each([["no_permissions"], ["account_manager"], ["everyone"]])(
    "who holds only %s runs it while its policy says yes",
    async (role) => {
      const app = appOf();
      const who = { cookie: await signIn(built, [role]) };
      const limits = await shown(app, who);
      expect(limits.status).toBe(200);
      expect(await body(limits)).toMatchObject({ allowed: true });
      const dry = await press(app, who, ask.name, asking(), "?dry_run=true");
      expect(dry.status).toBe(200);
      expect((await press(app, who)).status).toBe(202);
      const refused = await press(app, who, ask.name, asking(11));
      expect(refused.status).toBe(403);
      expect(await body(refused)).toMatchObject({ error: "actions.refused" });
      expect(await sends()).toHaveLength(1);
    },
  );

  it("still needs the dataset and the row, and then its policy decides on the row", async () => {
    const app = appOf();
    const row = { entity_key: "d1", fields: {}, press_id: randomUUID() };
    const stranger = { cookie: await signIn(built, ["no_permissions"]) };
    expect((await press(app, stranger, own.name, row)).status).toBe(404);
    expect(await reason("run")).toBe("dataset_not_queryable");
    const viewer = { cookie: await signIn(built, ["viewer"]) };
    expect((await press(app, viewer, own.name, row)).status).toBe(403);
    const { rows } = await migrator.query<{ email: string }>(
      'select email from "user" where id=$1',
      [await idOf(viewer)],
    );
    owner = rows[0]?.email ?? "";
    expect((await press(app, viewer, own.name, row)).status).toBe(202);
  });

  it("gets nothing else from a role that is named everyone", async () => {
    const who = { cookie: await signIn(built, ["everyone"]) };
    expect((await press(appOf(), who, listed.name)).status).toBe(404);
    expect((await shown(appOf(), who, listed.name)).status).toBe(404);
  });

  it("is refused without a credential, a role or while suspended", async () => {
    const app = appOf();
    expect((await press(app, {})).status).toBe(401);
    expect((await shown(app, {})).status).toBe(401);
    for (const change of [
      "update \"user\" set banned=true,ban_reason='Test' where id=$1",
      `update access_assignment a set state='revoked',revoked_at=now() from "user" u where u.id=$1 and a.email=u.email`,
    ]) {
      const who = { cookie: await signIn(built, ["no_permissions"]) };
      const id = await idOf(who);
      expect((await shown(app, who)).status).toBe(200);
      expect((await migrator.query(change, [id])).rowCount).toBe(1);
      // Whose session outlives their access is known, and still let in nowhere.
      expect([401, 403]).toContain((await press(app, who)).status);
      expect([401, 403]).toContain((await shown(app, who)).status);
    }
    expect(await sends()).toEqual([]);
  });

  it("runs it nowhere under a shared policy from before the word", async () => {
    const app = appOf("before");
    for (const role of ["no_permissions", "everyone"]) {
      const who = { cookie: await signIn(built, [role]) };
      expect((await press(app, who)).status).toBe(404);
      expect((await shown(app, who)).status).toBe(404);
    }
    const manager = { cookie: await signIn(built, ["account_manager"]) };
    expect((await press(app, manager, listed.name)).status).toBe(202);
  });
});

/** Every role that could pass for the word, on an account that may do much else. */
const ROLES = ["account_manager", "viewer", "everyone"];

// `loose`: the core holds this whatever the project made of its shared policy.
describe.each(["shipped", "loose"] as const)(
  "a service account, under the %s shared policy",
  (shared) => {
    it("is refused with its API key, as an action that is not there", async () => {
      const account = await withApiKeys({ roles: ROLES });
      const { key } = await account.make();
      const app = appOf(shared, account.built.auth);
      const who = { authorization: `Bearer ${key}` };
      // The key works, and the account runs what lists its role.
      expect((await press(app, who, listed.name)).status).toBe(202);
      const absent = await body(await press(app, who, "absent"));
      for (const answer of [
        await press(app, who),
        await press(app, who, ask.name, asking(), "?dry_run=true"),
        await shown(app, who),
      ]) {
        expect(answer.status).toBe(404);
        expect(await body(answer)).toEqual(absent);
      }
      expect(await sends()).toHaveLength(1);
    });

    it.each(["api", "mcp", "cli", "browser"] as const)(
      "is offered nothing and presses nothing through %s",
      async (via) => {
        const account: Principal = {
          kind: "service_account",
          id: declaration().name,
          roles: ROLES,
          // Cerbos is told the kind last, so an assigned value cannot say it.
          attributes: { principal_kind: ["person"] },
          via,
          client_id: "sa:test",
        };
        const authorizer = authorizers[shared];
        // What a page, a report and a list ask before they draw a button.
        const resources = [ask, listed, own].map(actionResource);
        expect(await authorizer.authorize(account, "run", resources)).toEqual([
          false,
          true,
          false,
        ]);
        const question = {
          principal: {
            id: account.id,
            roles: ROLES,
            attr: { principal_kind: account.kind },
          },
          resource: { ...actionResource(ask), policyVersion: "ask" },
          action: "submit",
        };
        expect(await authorizer.plan?.(question)).toEqual({ kind: "denied" });
        expect(
          await authorizer.ask?.({
            ...question,
            resource: {
              ...question.resource,
              attr: { ...question.resource.attr, fields: { days: 1 } },
            },
          }),
        ).toEqual({ allowed: false, outputs: [] });
        const service = serve(shared);
        const id = randomUUID();
        for (const dryRun of [true, false])
          await expect(
            service.run(account, id, ask.name, asking(), dryRun),
          ).rejects.toMatchObject({ status: 404 });
        await expect(
          service.limits(account, id, ask.name, {}),
        ).rejects.toMatchObject({ status: 404 });
        expect(await sends()).toEqual([]);
      },
    );

    it("gets no release for a send it queued while the action listed its role", async () => {
      const declared = declaration({ roles: ROLES });
      const principal: Principal = {
        kind: "service_account",
        id: declared.name,
        roles: ROLES,
        attributes: declared.attributes,
        via: "api",
        client_id: `sa:${declared.name}`,
      };
      const drain = (actions: CatalogAction[]) =>
        createActionReleases({
          actions,
          connections,
          pool,
          listener: () => pool.connect(),
          decision: serve(shared, actions).decision,
          access: { serviceAccounts: new Map([[declared.name, declared]]) },
          audit,
          logger,
        }).drain();
      const before = [{ ...ask, roles: ["account_manager"] }];
      for (const [actions, outcome] of [
        [before, "released"],
        [[ask], "refused"],
      ] as const) {
        await clear();
        await serve(shared, before).run(
          principal,
          randomUUID(),
          ask.name,
          asking(),
          false,
        );
        await database.consumer.query("select public.action_send_next()");
        expect(await drain([...actions])).toEqual([outcome]);
      }
      expect(await sends()).toEqual([
        { status: "failed", reason: "access_changed" },
      ]);
      expect(await reason("release")).toBe("run_not_allowed");
    });
  },
);

it("a send of a person is released, and not once they are suspended", async () => {
  const drain = () =>
    createActionReleases({
      actions: [ask],
      connections,
      pool,
      listener: () => pool.connect(),
      decision: serve().decision,
      access: built.access,
      audit,
      logger,
    }).drain();
  for (const suspended of [false, true]) {
    await clear();
    const who = { cookie: await signIn(built, ["no_permissions"]) };
    expect((await press(appOf(), who)).status).toBe(202);
    await database.consumer.query("select public.action_send_next()");
    if (suspended)
      await migrator.query(
        `update "user" set banned=true,ban_reason='Test' where id=(select requested_by from action_send)`,
      );
    expect(await drain()).toEqual([suspended ? "refused" : "released"]);
  }
});

it.each(["anonymous", "channel"] as const)(
  "%s is no person, whatever the shared policy says",
  async (kind) => {
    const reader: Principal = {
      kind,
      id: kind,
      roles: ["viewer"],
      attributes: {},
      via: "browser",
      client_id: null,
    };
    expect(
      await authorizers.loose.authorize(reader, "run", [actionResource(ask)]),
    ).toEqual([false]);
  },
);
