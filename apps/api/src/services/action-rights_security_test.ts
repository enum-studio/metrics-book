/**
 * Who may do what: each role's line says what the action's policy says, in the
 * pinned Cerbos, and "more rules apply" wherever that is not all. One person's
 * reading is the answer they get themselves.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { createCliDatabase } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { noAccessRoles } from "../../test/no-access-roles.js";
import { noLimit } from "../../test/no-limit.js";
import type { PolicyCerbos } from "../../test/policy-cerbos.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import type { CatalogAction } from "../access/page-catalog.js";
import type { AssignedValue, Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import {
  type ActionRightsReader,
  createActionRights,
  RIGHTS_WAITING,
} from "./action-rights.js";
import { createActionService } from "./actions.js";
import { createAdminActions } from "./admin-action.js";
import { createAdminPeople } from "./admin-people.js";
import type { DatasetCatalog } from "./query.js";
import { createRecordStore } from "./record-store.js";

const AMOUNT = "R.attr.fields.amount";
const OPEN = 'R.attr.row.status == "open"';
const OWN_MARKETS = "R.attr.row.country in P.attr.markets";
const TOTAL = "R.attr.totals.refunded <= 5000.0";
type Rule = { when: string[]; role?: string; effect?: "DENY" };
const POLICIES: Record<string, Rule[]> = {
  refund: [
    {
      role: "support",
      when: [OPEN, OWN_MARKETS, `${AMOUNT} <= 1000.0`, TOTAL],
    },
    { role: "lead", when: [OPEN, `${AMOUNT} <= P.attr.refund_limit`] },
    { role: "chief", when: [OPEN] },
  ],
  both: [{ when: [`${AMOUNT} <= 1000.0`, `${AMOUNT} <= P.attr.refund_limit`] }],
  computed: [{ when: [`${AMOUNT} <= P.attr.refund_limit * 2.0`] }],
  threshold: [{ when: ["P.attr.refund_limit >= 400.0"] }],
  named_market: [
    {
      when: [
        `${AMOUNT} <= 100.0 || ("DK" in P.attr.markets && ${AMOUNT} <= 1000.0)`,
      ],
    },
  ],
  named_person: [
    {
      when: [
        `${AMOUNT} <= 100.0 || (P.attr.email == "sam@example.com" && ${AMOUNT} <= 1000.0)`,
      ],
    },
  ],
  other_role: [{ when: [`${AMOUNT} <= 100.0 || "viewer" in P.roles`] }],
  per_door: [
    {
      when: [
        `(P.attr.asked_via == "assistant" && ${AMOUNT} <= 200.0) || (P.attr.asked_via != "assistant" && ${AMOUNT} <= 1000.0)`,
      ],
    },
  ],
  people_only: [
    { when: ['P.attr.asked_via != "assistant"', `${AMOUNT} <= 1000.0`] },
  ],
  function: [{ when: [`double(int(${AMOUNT})) <= 1000.0`] }],
  own_row: [{ when: ["R.attr.row.owner == P.attr.email"] }],
  often: [{ when: ["R.attr.totals.times <= 50.0"] }],
  free: [{ when: ["true"] }],
};
const policy = (version: string, rules: Rule[]) => `
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: action
  version: ${version}
  rules:
${rules
  .map(
    ({ when, role = "support", effect = "ALLOW" }) => `    - actions: [submit]
      effect: EFFECT_${effect}
      roles: [${role}]
      condition:
        match:
          all:
            of:
${when.map((each) => `              - expr: '${each}'`).join("\n")}
`,
  )
  .join("")}`;

const COLUMNS: Record<string, string[]> = {
  refund: ["orders.status", "orders.country"],
  own_row: ["orders.owner"],
};
const TOTALS: Record<string, CatalogAction["totals"]> = {
  refund: { refunded: { sum: "amount", per: "person", within: "7d" } },
  often: { times: { count: true, per: "person", within: "1d" } },
};
const action = (
  name: string,
  more: Partial<CatalogAction> = {},
): CatalogAction => {
  const totals = TOTALS[name];
  const numberless = name === "often" || name === "own_row";
  return {
    name,
    label: `Do ${name}`,
    entity: "orders.order_id",
    roles: ["support"],
    policy: name,
    fields: numberless
      ? []
      : [
          {
            name: "amount",
            type: "number",
            unit: "DKK",
            min: 1,
            required: true,
          },
        ],
    decide_on: {
      ...(!numberless && { fields: ["amount"] }),
      ...(COLUMNS[name] && { row: COLUMNS[name] }),
      ...(totals && { totals: Object.keys(totals) }),
    },
    ...(totals && { totals }),
    target: { connection: "shop", operation: "refund" },
    ...more,
  };
};
const ACTIONS = [
  ...Object.keys(POLICIES)
    .filter((name) => name !== "refund")
    .map((name) => action(name)),
  action("refund", {
    label: "Refund order",
    roles: ["support", "lead", "chief"],
  }),
];
const connections = [
  {
    name: "shop",
    label: "Example Shop",
    kind: "http" as const,
    origin: "https://shop.example.test",
    secret_names: ["CONNECTION__SHOP__TOKEN"],
    allow: [{ operation: "refund", method: "POST" as const, path: "/refunds" }],
  },
];
const catalog: DatasetCatalog = {
  names: () => ["sales"],
  semanticSourceDigest: "test-digest",
  attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
  rowRules: () => [{ field: "orders.country", attribute: "markets" }],
};

const PEOPLE: Record<
  string,
  { roles: string[]; attributes: Record<string, AssignedValue> }
> = {
  admin: { roles: ["admin"], attributes: {} },
  sam: { roles: ["support", "viewer"], attributes: { markets: ["DK"] } },
  lea: {
    roles: ["lead", "viewer"],
    attributes: { markets: ["DK", "SE"], refund_limit: 2500 },
  },
  nomarket: { roles: ["support", "viewer"], attributes: {} },
  blind: { roles: ["support"], attributes: { markets: ["DK"] } },
  viewer: { roles: ["viewer"], attributes: {} },
};

let cerbos: PolicyCerbos;
let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let pool: pg.Pool;
let auditPool: pg.Pool;
let authorizer: Authorizer;
let service: ReturnType<typeof createActionService>;
let rights: ActionRightsReader;
let people: ReturnType<typeof createAdminPeople>;

const personOf = (id: string): Principal => ({
  kind: "person",
  id,
  roles: PEOPLE[id]?.roles ?? [],
  attributes: PEOPLE[id]?.attributes ?? {},
  via: "browser",
  client_id: null,
});
const readerOf = (asked: Authorizer, actions = ACTIONS) => {
  const pages = { actions, connections, record_types: [] };
  const made = createActionService({
    pool,
    logger,
    authorizer: asked,
    audit: createAuditLog(auditPool, pool),
    actions,
    connections,
    recordTypes: [],
    records: createRecordStore(pool, asked, { actions, record_types: [] }),
    limiter: noLimit,
    queries: undefined,
    catalog,
  });
  return {
    service: made,
    rights: createActionRights({
      pool,
      authorizer: asked,
      catalog,
      pages,
      decision: made.decision,
    }),
  };
};

beforeAll(async () => {
  cerbos = startCerbosPolicy(
    {},
    Object.fromEntries(
      Object.entries(POLICIES).map(([name, rules]) => [
        `actions/${name}.yaml`,
        policy(name, rules),
      ]),
    ),
  );
  isolated = await createCliDatabase();
  owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  pool = new pg.Pool({ connectionString: isolated.url("api_rw") });
  auditPool = new pg.Pool({ connectionString: isolated.url("audit_writer") });
  for (const [id, { roles, attributes }] of Object.entries(PEOPLE)) {
    await owner.query(
      `insert into "user"(id,name,email,provider,email_verified_at_sign_in) values($1,$1,$2,'dev',true)`,
      [id, `${id}@example.com`],
    );
    await owner.query(
      `insert into access_assignment(email,provider,roles,attributes,created_by,accepted_user_id,accepted_at)
       values($1,'dev',$2,$3,'test',$4,now())`,
      [`${id}@example.com`, roles, JSON.stringify(attributes), id],
    );
  }
  await owner.query(
    `insert into catalog_node(id,kind,layer,name,datasets,attrs) values
       ('dataset:sales','dataset','semantic','sales',array[]::text[],
        '{"row_scoped":true,"semantic_source_digest":"test-digest"}'),
       ('model:orders','model','semantic','orders',array['sales'],'{}'),
       ('dimension:orders.order_id','dimension','semantic','order_id',array['sales'],'{"primary_key":true}')`,
  );
  await owner.query(
    `insert into catalog_edge(child_id,parent_id,level,edge_type)
     values('dimension:orders.order_id','model:orders','column','contains')`,
  );
  await owner.query(
    `insert into action_total(action,total,unit,amount,one_person,requested_by,requested_by_kind,press_id,reserved_at,expires_at,settled_at)
     values('refund','refunded','DKK',4360,true,'sam','person',$1,now()-interval '1 hour',now()+interval '1 hour',now())`,
    [randomUUID()],
  );
  authorizer = createAuthorizer(cerbos.url);
  ({ service, rights } = readerOf(authorizer));
  const audit = createAuditLog(auditPool, pool);
  people = createAdminPeople({
    authorizer,
    accessRoles: noAccessRoles,
    actionRights: rights,
    metricOwners: undefined as never,
    pool,
    access: {
      assignments: [],
      serviceAccounts: new Map(),
      apps: new Map(),
    },
    logger,
    audit,
    act: createAdminActions({
      baseUrl: new URL("http://localhost:3000"),
      authorizer,
      audit,
    }),
  });
}, 180_000);
afterAll(async () => {
  cerbos.close();
  await Promise.all([pool.end(), owner.end(), auditPool.end()]);
  await isolated.close();
});

const table = async () => {
  const read = await rights.table();
  return new Map(read?.actions.map((each) => [each.action, each]));
};
const heldBy = async (id: string, reader = rights) => {
  const { roles, attributes } = personOf(id);
  const read = await reader.held({ id, roles, attributes }, randomUUID());
  return new Map(read?.actions.map((each) => [each.action, each]));
};

describe("each role's line", () => {
  it("says which rows, how much each time and in total, the widest role first", async () => {
    const found = (await table()).get("refund");
    expect(found).toMatchObject({
      label: "Refund order",
      services: ["Example Shop"],
    });
    expect(found?.roles).toEqual([
      {
        role: "chief",
        everyone: false,
        people: 0,
        on: "Own markets, status is open",
        each_time: "No limit",
        in_total: [{ amount: "No limit", span: null }],
        more_rules: false,
        reads_data: false,
      },
      {
        role: "lead",
        everyone: false,
        people: 1,
        on: "Own markets, status is open",
        each_time: "Own refund limit",
        in_total: [{ amount: "No limit", span: null }],
        more_rules: false,
        reads_data: false,
      },
      {
        role: "support",
        everyone: false,
        people: 3,
        on: "Own markets, status is open",
        each_time: "1,000 DKK",
        in_total: [{ amount: "5,000 DKK", span: "in 7 days" }],
        more_rules: false,
        reads_data: false,
      },
    ]);
  });

  it("keeps every limit the policy states, and counts in times", async () => {
    const found = await table();
    const line = (name: string) => found.get(name)?.roles[0];
    expect(line("both")).toMatchObject({
      each_time: "Own refund limit, 1,000 DKK",
    });
    expect(line("often")).toMatchObject({
      on: "Own markets",
      each_time: "1 order",
      in_total: [{ amount: "50 times", span: "a day" }],
      more_rules: false,
    });
    expect(line("own_row")).toMatchObject({
      on: "Own markets, owner is their own",
      more_rules: false,
    });
    expect(line("free")).toMatchObject({
      each_time: "No limit",
      more_rules: false,
    });
  });

  it.each([
    // Worked out from a value, or hanging on one.
    "computed",
    "threshold",
    "function",
    // Wider for somebody who holds the role than a stand-in shows.
    "named_market",
    "named_person",
    "other_role",
    // Another answer by another door.
    "per_door",
    "people_only",
  ])("%s says that more rules apply, and never no limit", async (name) => {
    const [line] = (await table()).get(name)?.roles ?? [];
    expect(line?.more_rules).toBe(true);
    expect(JSON.stringify(line)).toMatch(/more rules apply/iu);
    expect(JSON.stringify(line)).not.toContain("No limit");
  });

  it("states no narrower figure than somebody who holds the role has", async () => {
    const found = await table();
    for (const name of ["named_market", "named_person", "other_role"])
      expect(found.get(name)?.roles[0]?.each_time, name).toBe(
        "More rules apply",
      );
  });

  it("never lets a stand-in's value out", async () => {
    const text = JSON.stringify([...(await table()).values()]);
    expect(text).not.toMatch(/own-[0-9a-f]{8}-|example\.invalid/u);
    // Neither of the numbers, however they are written.
    expect(text).not.toMatch(/\d{3},\d{3},\d{3}|\d{12}|0\.0000|e-\d/u);
  });

  it("says that more rules apply where the row rules are not published", async () => {
    await owner.query(
      `update catalog_node set attrs=attrs||'{"semantic_source_digest":"another"}' where id='dataset:sales'`,
    );
    try {
      expect((await table()).get("often")?.roles[0]).toMatchObject({
        more_rules: true,
      });
    } finally {
      await owner.query(
        `update catalog_node set attrs=attrs||'{"semantic_source_digest":"test-digest"}' where id='dataset:sales'`,
      );
    }
  });

  it("gives no answer where Cerbos gives none", async () => {
    const down = readerOf({
      ...authorizer,
      plan: () => Promise.reject(new Error("down")),
    }).rights;
    await expect(down.table()).rejects.toThrow("down");
    const { roles, attributes } = personOf("sam");
    await expect(
      down.held({ id: "sam", roles, attributes }, randomUUID()),
    ).rejects.toThrow();
  });
});

describe("one person's reading", () => {
  it("fills in their values and what is left, as their own answer does", async () => {
    const sam = (await heldBy("sam")).get("refund");
    expect(sam).toMatchObject({
      allowed: true,
      through: ["support"],
      more_rules: false,
      text: "Status is open, country is DK. Up to 1,000 DKK each time. 640 of 5,000 DKK left in 7 days.",
    });
    const own = await service.limits(
      personOf("sam"),
      randomUUID(),
      "refund",
      {},
    );
    expect(own).toMatchObject({ allowed: true, more_rules: false });
    expect(own.fields[0]).toMatchObject({
      per_press: { op: "<=", value: 1000 },
      left: { value: 640 },
    });
    expect((await heldBy("lea")).get("refund")).toMatchObject({
      through: ["lead"],
      text: "Status is open, country is one of DK, SE. Up to 2,500 DKK each time.",
    });
  });

  it("agrees with their own answer on every action", async () => {
    for (const id of ["sam", "lea", "viewer"]) {
      for (const [name, read] of await heldBy(id)) {
        const own = await service
          .limits(personOf(id), randomUUID(), name, {})
          .catch(() => null);
        expect(read.allowed, `${id} ${name}`).toBe(own?.allowed ?? false);
        if (read.allowed)
          expect(read.more_rules, `${id} ${name}`).toBe(own?.more_rules);
      }
    }
  });

  it("says why somebody may not", async () => {
    const text = async (id: string, name = "refund") =>
      (await heldBy(id)).get(name);
    expect(await text("viewer")).toMatchObject({
      allowed: false,
      through: [],
      text: "Not allowed. Support, lead and chief may.",
    });
    expect((await text("nomarket"))?.text).toBe(
      "Not allowed. They were given no markets.",
    );
    expect((await text("blind"))?.text).toBe(
      "Not allowed. They may not read its data.",
    );
    const none = await rights.held(
      { id: "gone", roles: [], attributes: {} },
      randomUUID(),
    );
    expect(none?.actions.every(({ allowed }) => !allowed)).toBe(true);
  });

  it("lets a few wait and turns the rest away", async () => {
    const { roles, attributes } = personOf("viewer");
    const asked = Array.from({ length: RIGHTS_WAITING + 2 }, () =>
      rights.held({ id: "viewer", roles, attributes }, randomUUID()),
    );
    expect(asked.at(-1)).toBeNull();
    await Promise.all(asked.filter((each) => each !== null));
  });
});

describe("the two reads", () => {
  const audited = async (requestId: string) =>
    (
      await owner.query<{ action: string; decision: string; reason: string }>(
        "select action,decision,reason from audit_event where request_id=$1 order by id",
        [requestId],
      )
    ).rows;

  it("answer an administrator, and are audited", async () => {
    const listed = randomUUID();
    const { actions } = await people.actionRights(personOf("admin"), listed);
    expect(actions).toHaveLength(ACTIONS.length);
    expect(await audited(listed)).toMatchObject([
      { action: "list_action_rights", decision: "allow" },
      { action: "list_action_rights", decision: "allow" },
    ]);
    const read = randomUUID();
    expect(
      await people.personActions(personOf("admin"), read, "sam"),
    ).toMatchObject({
      id: "sam",
      email: "sam@example.com",
      suspended: false,
      roles: ["support", "viewer"],
      attributes: { markets: ["DK"] },
      door: "browser",
    });
    expect(await audited(read)).toMatchObject([
      { action: "get_person_actions", decision: "allow", reason: "person:sam" },
      { action: "get_person_actions", decision: "allow" },
    ]);
  });

  it("tell nobody else that an action exists", async () => {
    const service_account = {
      ...personOf("admin"),
      kind: "service_account" as const,
    };
    for (const who of [personOf("sam"), personOf("viewer"), service_account])
      for (const read of [
        (id: string) => people.actionRights(who, id),
        (id: string) => people.personActions(who, id, "sam"),
        // Their own reading too: what is theirs, their own limits tell them.
        (id: string) => people.personActions(who, id, who.id),
      ]) {
        const requestId = randomUUID();
        const refusal: unknown = await read(requestId).catch(
          (error: unknown) => error,
        );
        expect(refusal).toMatchObject({ status: 403, code: "forbidden" });
        expect(JSON.stringify(refusal)).not.toMatch(/refund|Refund/u);
        expect(await audited(requestId)).toMatchObject([{ decision: "deny" }]);
      }
  });

  it("find nobody for an id that is nobody's", async () => {
    for (const id of ["missing", "sam@example.com", "a\0b"])
      await expect(
        people.personActions(personOf("admin"), randomUUID(), id),
      ).rejects.toMatchObject({ status: 404 });
  });

  it("give a suspended person nothing", async () => {
    await owner.query(
      `update "user" set banned=true,ban_reason='Test' where id='lea'`,
    );
    try {
      const read = await people.personActions(
        personOf("admin"),
        randomUUID(),
        "lea",
      );
      expect(read).toMatchObject({ suspended: true, roles: [] });
      expect(read.actions.every(({ allowed }) => !allowed)).toBe(true);
      const { actions } = await people.actionRights(
        personOf("admin"),
        randomUUID(),
      );
      const refund = actions.find((each) => each.action === "refund");
      expect(refund?.roles.find(({ role }) => role === "lead")).toMatchObject({
        people: 0,
      });
    } finally {
      await owner.query(
        `update "user" set banned=false,ban_reason=null where id='lea'`,
      );
    }
  });
});
