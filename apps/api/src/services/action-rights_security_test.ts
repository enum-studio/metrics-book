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
import {
  noAccessRoles,
  noAssistantRights,
} from "../../test/no-access-roles.js";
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
  RIGHTS_ASKING,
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
  clock: [{ when: ['now() > timestamp("2020-01-01T00:00:00Z")'] }],
  capped: [{ when: [`${AMOUNT} <= 1000.0`] }],
  listed: [{ when: [`${AMOUNT} in [100.0, 250.0, 600.0]`] }],
  shared: [{ when: ["R.attr.totals.shared <= 5000.0"] }],
  // A value of one market, which nobody who holds the role shows.
  market_wider: [
    {
      role: "spare",
      when: [
        `${AMOUNT} <= 100.0 || ("DK" in P.attr.markets && ${AMOUNT} <= 1000.0)`,
      ],
    },
  ],
  market_denied: [
    { role: "spare", when: ["true"] },
    { role: "spare", effect: "DENY", when: ['"DK" in P.attr.markets'] },
  ],
  // Worked out from what a stand-in was given.
  counted: [
    {
      role: "spare",
      when: [`${AMOUNT} <= double(size(P.attr.markets)) * 100.0`],
    },
  ],
  email_domain: [
    {
      role: "spare",
      when: ['R.attr.row.domain == P.attr.email.split("@")[1]'],
    },
  ],
  email_end: [
    {
      role: "spare",
      when: ['R.attr.row.domain == P.attr.email.split("@")[1].split(".")[1]'],
    },
  ],
  either_limit: [
    {
      role: "lead",
      when: [
        `${AMOUNT} <= P.attr.refund_limit || ${AMOUNT} <= P.attr.team_limit`,
      ],
    },
  ],
  lacking: [{ role: "clerk", when: [`${AMOUNT} <= P.attr.refund_limit`] }],
  lacking_wider: [
    {
      role: "clerk",
      when: [
        `${AMOUNT} <= P.attr.refund_limit || (P.id == "ned" && ${AMOUNT} <= 1000.0)`,
      ],
    },
  ],
  pair: [
    { role: "buyer", when: [`${AMOUNT} <= 1000.0`] },
    { role: "approver", when: [OPEN, `${AMOUNT} <= 5000.0`] },
  ],
  pair_denied: [
    { role: "buyer", when: [`${AMOUNT} <= 1000.0`] },
    { role: "approver", when: [`${AMOUNT} <= 5000.0`] },
    {
      role: '"*"',
      effect: "DENY",
      when: ['"buyer" in P.roles && "approver" in P.roles'],
    },
  ],
  pair_wider: [
    { role: "buyer", when: [`${AMOUNT} <= 1000.0`] },
    { role: "approver", when: [`${AMOUNT} <= 5000.0`] },
    {
      role: "buyer",
      when: ['"approver" in P.roles', `${AMOUNT} <= 9000.0`],
    },
  ],
};
const ROLES: Record<string, string[]> = {
  market_wider: ["spare"],
  market_denied: ["spare"],
  counted: ["spare"],
  email_domain: ["spare"],
  email_end: ["spare"],
  either_limit: ["lead"],
  lacking: ["clerk"],
  lacking_wider: ["clerk"],
  pair: ["buyer", "approver"],
  pair_denied: ["buyer", "approver"],
  pair_wider: ["buyer", "approver"],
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
  email_domain: ["orders.domain"],
  email_end: ["orders.domain"],
  pair: ["orders.status"],
};
const TOTALS: Record<string, CatalogAction["totals"]> = {
  refund: { refunded: { sum: "amount", per: "person", within: "7d" } },
  often: { times: { count: true, per: "person", within: "1d" } },
  shared: { shared: { sum: "amount", per: "everyone", within: "7d" } },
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
    roles: ROLES[name] ?? ["support"],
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
    .filter((name) => !["refund", "capped", "listed", "shared"].includes(name))
    .map((name) => action(name)),
  action("capped", {
    fields: [
      {
        name: "amount",
        type: "number",
        unit: "DKK",
        min: 1,
        max: 500,
        required: true,
      },
    ],
  }),
  action("shared", { starts_from: "nothing" }),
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
    attributes: { markets: ["DK", "SE"], refund_limit: 2500, team_limit: 9000 },
  },
  ned: { roles: ["clerk", "viewer"], attributes: { markets: ["DK"] } },
  duo: {
    roles: ["buyer", "approver", "viewer"],
    attributes: { markets: ["DK"] },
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
const readerOf = (
  asked: Authorizer,
  actions = ACTIONS,
  // Each read asks again, since the tests change what is behind it.
  { keptMs = 0, holderQuestions = 2_000 } = {},
) => {
  const pages = { actions, connections, record_types: [] };
  const made = createActionService({
    assistants: "run_at_once",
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
      keptMs,
      holderQuestions,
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
  authorizer = createAuthorizer(cerbos.url, {
    readsMore: (name) => name === "clock",
  });
  ({ service, rights } = readerOf(authorizer));
  const audit = createAuditLog(auditPool, pool);
  people = createAdminPeople({
    authorizer,
    accessRoles: noAccessRoles,
    assistantRights: noAssistantRights,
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
        // Nobody holds it, so nobody shows a rule that names one value.
        each_time: "More rules apply",
        in_total: [{ amount: "More rules apply", span: null }],
        more_rules: true,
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
    // Cerbos works it out while it plans, so its plan says yes.
    "clock",
    // Nobody holds the role, so nobody shows what the rule names.
    "market_wider",
    "market_denied",
    "counted",
    "email_domain",
    "email_end",
    // The larger of two values of their own.
    "either_limit",
    // Somebody without the value the others need may do it all the same.
    "lacking_wider",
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
    const given = new Set<string>();
    const texts = (value: unknown): string[] =>
      typeof value === "string"
        ? value.split(/[@.]/u)
        : value !== null && typeof value === "object"
          ? Object.values(value).flatMap(texts)
          : [];
    const spied = readerOf({
      ...authorizer,
      plan: (question) => {
        const { id, attr } = question.principal;
        if (!Object.hasOwn(PEOPLE, id))
          for (const each of texts([id, attr.email, attr.markets]))
            given.add(each);
        return authorizer.plan?.(question) ?? Promise.reject(new Error("none"));
      },
    }).rights;
    const text = JSON.stringify(await spied.table());
    expect(given.size).toBeGreaterThan(10);
    for (const each of given) expect(text).not.toContain(each);
    expect(text).not.toMatch(/own-[0-9a-f]{8}-|example\.invalid/u);
    // Nor what is worked out from how many values they were given.
    for (const name of ["counted", "email_domain", "email_end"])
      expect((await table()).get(name)?.roles[0], name).toMatchObject({
        on: "Own markets",
        each_time: "More rules apply",
      });
    // Neither of the numbers, however they are written.
    expect(text).not.toMatch(/\d{3},\d{3},\d{3}|\d{12}|0\.0000|e-\d/u);
  });

  it("leaves somebody without the value to the words, which refuse them", async () => {
    // Ned holds the role and has no refund limit.
    expect((await table()).get("lacking")?.roles[0]).toMatchObject({
      people: 1,
      each_time: "Own refund limit",
      more_rules: false,
    });
  });

  it("says where two of the action's roles together are not what each gives", async () => {
    const found = await table();
    const more = (name: string) =>
      found.get(name)?.roles.map(({ role, more_rules }) => [role, more_rules]);
    expect(more("pair")?.sort()).toEqual([
      ["approver", false],
      ["buyer", false],
    ]);
    for (const name of ["pair_denied", "pair_wider"])
      expect(more(name)?.sort(), name).toEqual([
        ["approver", true],
        ["buyer", true],
      ]);
  });

  it("says no figure of the policy that the field never reaches", async () => {
    expect((await table()).get("capped")?.roles[0]).toMatchObject({
      each_time: "500 DKK",
      more_rules: false,
    });
  });

  it("says a list as what the field takes of it, and no most beside it", async () => {
    const [amount] = action("listed").fields;
    if (amount === undefined) throw new Error("no amount");
    const { rights: reader } = readerOf(authorizer, [
      action("listed", { fields: [{ ...amount, max: 500 }] }),
    ]);
    const read = await reader.table();
    expect(read?.actions[0]?.roles[0]?.each_time).toBe(
      "Amount is one of 100 DKK or 250 DKK",
    );
  });

  it("counts a shared file's clock also for an action without a policy", async () => {
    const plain = action("free");
    delete plain.policy;
    delete plain.decide_on;
    const { rights: reader } = readerOf(
      { ...authorizer, sharedReadsMore: true },
      [plain],
    );
    const read = await reader.table();
    expect(read?.actions[0]?.roles[0]).toMatchObject({ more_rules: true });
    expect((await heldBy("sam", reader)).get("free")).toMatchObject({
      more_rules: true,
    });
  });

  it("says so where Cerbos refuses what its own plan allows", async () => {
    const { rights: reader } = readerOf({
      ...authorizer,
      ask: (question) =>
        question.resource.policyVersion === "free"
          ? Promise.resolve({ allowed: false, outputs: [] })
          : (authorizer.ask?.(question) ?? Promise.reject(new Error("none"))),
    });
    const read = await reader.table();
    expect(
      read?.actions.find((each) => each.action === "free")?.roles[0],
    ).toMatchObject({ each_time: "More rules apply", more_rules: true });
  });

  it("says so where the shared policy refuses somebody who holds the role", async () => {
    const { rights: reader } = readerOf({
      ...authorizer,
      decide: (principal, asked, resource) =>
        principal.id === "sam" && asked === "run"
          ? Promise.resolve({ allowed: false, outputs: [] })
          : (authorizer.decide?.(principal, asked, resource) ??
            Promise.reject(new Error("none"))),
    });
    const read = await reader.table();
    const line = (name: string) =>
      read?.actions.find((each) => each.action === name)?.roles[0];
    expect(line("often")).toMatchObject({ more_rules: true });
    expect(line("lacking")).toMatchObject({ more_rules: false });
  });

  it("stops asking about real people once nothing they say can change", async () => {
    const asked: [string | undefined, string][] = [];
    const counting: Authorizer = {
      ...authorizer,
      plan: (question) => {
        if (Object.hasOwn(PEOPLE, question.principal.id))
          asked.push([question.resource.policyVersion, question.principal.id]);
        return authorizer.plan?.(question) ?? Promise.reject(new Error("none"));
      },
    };
    await readerOf(counting).rights.table();
    expect(asked.some(([name]) => name === "refund")).toBe(true);
    expect(asked.filter(([name]) => name === "computed")).toEqual([]);

    // Without any question left, nobody is asked about and each line says so.
    asked.length = 0;
    const spent = await readerOf(counting, ACTIONS, {
      holderQuestions: 0,
    }).rights.table();
    expect(asked).toEqual([]);
    for (const { action: name, roles } of spent?.actions ?? [])
      for (const line of roles)
        expect(line.more_rules, `${name} ${line.role}`).toBe(true);
  });

  it("keeps a finished table for a while, and no failed one", async () => {
    let plans = 0;
    let down = true;
    const { rights: reader } = readerOf(
      {
        ...authorizer,
        plan: (question) => {
          plans += 1;
          return down || authorizer.plan === undefined
            ? Promise.reject(new Error("down"))
            : authorizer.plan(question);
        },
      },
      ACTIONS,
      { keptMs: 60_000 },
    );
    await expect(reader.table()).rejects.toThrow("down");
    down = false;
    const first = await reader.table();
    const asked = plans;
    expect(await reader.table()).toEqual(first);
    expect(plans).toBe(asked);
  });

  it("takes at most its share of Cerbos, for a table and for a person", async () => {
    let now = 0;
    let most = 0;
    const counted = async <T>(work: Promise<T> | undefined): Promise<T> => {
      if (work === undefined) throw new Error("none");
      now += 1;
      most = Math.max(most, now);
      try {
        return await work;
      } finally {
        now -= 1;
      }
    };
    const { rights: reader } = readerOf({
      ...authorizer,
      authorize: (...asked) => counted(authorizer.authorize(...asked)),
      decide: (...asked) => counted(authorizer.decide?.(...asked)),
      ask: (question) => counted(authorizer.ask?.(question)),
      plan: (question) => counted(authorizer.plan?.(question)),
    });
    await reader.table();
    await heldBy("sam", reader);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(RIGHTS_ASKING);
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
      text: "Up to 1,000 DKK each time, 640 of 5,000 DKK left in 7 days. Only where status is open and country is DK.",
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
      text: "Up to 2,500 DKK each time. Only where status is open and country is one of DK or SE.",
    });
  });

  it("agrees with their own answer on every action", async () => {
    for (const id of ["sam", "lea", "ned", "duo", "viewer"]) {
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

  it("says the cap of everyone's total and not what is left of it", async () => {
    const used = (amount: number) =>
      owner.query(
        `insert into action_total(action,total,unit,amount,one_person,requested_by,requested_by_kind,press_id,reserved_at,expires_at,settled_at)
         values('shared','shared','DKK',$2,false,'lea','person',$1,now()-interval '1 hour',now()+interval '1 hour',now())`,
        [randomUUID(), amount],
      );
    const own = () =>
      service.limits(personOf("sam"), randomUUID(), "shared", {});
    try {
      await used(4360);
      expect((await own()).fields[0]?.left).toMatchObject({ value: 640 });
      const read = (await heldBy("sam")).get("shared");
      expect(read).toMatchObject({ allowed: true, more_rules: false });
      expect(read?.text).toContain("Everyone's limit of 5,000 DKK in 7 days.");
      expect(read?.text).not.toMatch(/640|left/u);
      // Half a krone is left, and a press takes one at least.
      await used(639.5);
      expect((await own()).allowed).toBe(false);
      expect((await heldBy("sam")).get("shared")).toMatchObject({
        allowed: false,
        text: "Not now. Nothing left of everyone's 5,000 DKK in 7 days.",
      });
    } finally {
      await owner.query("delete from action_total where action='shared'");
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
