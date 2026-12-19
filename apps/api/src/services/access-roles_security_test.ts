import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { cerbosUrl, createCliDatabase } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { provenValues } from "../../test/metric-values-proof.js";
import {
  type AccessResource,
  type Authorizer,
  createAuthorizer,
} from "../access/authorize.js";
import type { ReportCatalog } from "../access/report-catalog.js";
import {
  createAccessRoles,
  folderRoles,
  HELD_WAITING,
  ROLE_LIMIT,
} from "./access-roles.js";

/**
 * As the catalog sends them: one open dataset, one of finance, the domain the
 * example restricts, and one that declares no domain, which is restricted.
 */
const DATASETS: Record<string, AccessResource["attr"]> = {
  sales: { domain: "sales", declared: true, restricted: false, tags: [] },
  profit: { domain: "finance", declared: true, restricted: true, tags: [] },
  untagged: { domain: "", declared: false, restricted: true, tags: [] },
};
const page = (path: string, audience: "everyone" | string[]) => ({
  path,
  title: path,
  parent: null,
  audience,
});
const pages = {
  pages: [page("overview", "everyone"), page("board", ["board_member"])],
  shell: { groups: [{ name: "Sales", teams: ["sales"], pages: [] }] },
  actions: [
    {
      name: "correct_order",
      roles: ["order_editor"],
      target: { records: "correction" },
    },
  ],
  record_types: [{ name: "correction", entity: "order", edit: "anyone" }],
} as unknown as Parameters<typeof createAccessRoles>[0]["pages"];
const reports = new Map([
  [
    "weekly.html",
    { label: "Weekly", audience: ["board_member"], owner: "a", datasets: [] },
  ],
]) as unknown as ReportCatalog;

const access = {
  serviceAccounts: new Map([
    ["crm", { name: "crm", roles: ["pii_reader", "held_role"] }],
  ]),
} as unknown as Parameters<typeof createAccessRoles>[0]["access"];

let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let pool: pg.Pool;
const rolesOf = (authorizer: Authorizer) =>
  createAccessRoles({
    logger,
    pool,
    authorizer,
    datasets: {
      names: () => Object.keys(DATASETS),
      attributes: (id) => Promise.resolve(DATASETS[id] ?? null),
    },
    pages,
    reports,
    access,
  });

beforeAll(async () => {
  isolated = await createCliDatabase();
  owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  pool = new pg.Pool({ connectionString: isolated.url("api_rw") });
  await owner.query(
    `insert into catalog_node (id, kind, layer, name, attrs)
     values ('policy_tag:pii', 'policy_tag', 'semantic', 'pii',
             '{"name":"pii","description":"Identifies a person.","applies_when":"At the source.","examples":["email"],"mask":"sha256","aggregates":"count_only"}')`,
  );
  await owner.query(
    `insert into access_assignment (domain, provider, roles, state, created_by, revoked_at) values
      ('example.com', 'dev', '{viewer,held_role}', 'active', 'test', null),
      ('example.org', 'dev', '{gone_role}', 'revoked', 'test', now())`,
  );
  // A home left for an access role makes it no team.
  await owner.query(
    `insert into team_home (role, heading, updated_by) values
      ('sales', 'Sales team', 'test'), ('viewer', 'Everyone', 'test')`,
  );
});
afterAll(async () => {
  await Promise.all([pool.end(), owner.end()]);
  await isolated.close();
});

it("says what each role opens by itself, as the policies decide it", async () => {
  const answer = await rolesOf(createAuthorizer(cerbosUrl())).list();
  const by = Object.fromEntries(answer.roles.map((each) => [each.role, each]));
  expect(Object.keys(by)).toEqual([
    "admin",
    "viewer",
    "ops_reader",
    "sales",
    // Held by somebody, so before the roles nobody holds.
    "held_role",
    "pii_reader",
    "board_member",
    "finance_viewer",
    "order_editor",
  ]);
  // The dataset that declares no domain is restricted and counted in none.
  expect(answer).toMatchObject({
    datasets: 3,
    restricted_datasets: 2,
    restricted_domain_datasets: { finance: 1 },
    truncated: false,
  });
  expect(by.admin?.restricted_domain_datasets).toEqual({ finance: 1 });
  // Only an admin changes access, or does anything else of an admin's.
  expect(
    answer.roles
      .filter((each) => each.admin_actions.length > 0)
      .map(({ role }) => role),
  ).toEqual(["admin"]);
  expect(by.admin?.admin_actions).toEqual([
    "manage_access",
    "impersonate",
    "manage_credentials",
    "revoke_connection",
    "read_access",
    "read_audit",
    "test_alerts",
  ]);
  expect(by.admin?.ops_actions).toEqual([
    "read",
    "queue",
    "rollback",
    "discard",
  ]);
  expect(by.admin?.record_types).toEqual(["correction"]);
  // A declared team opens nothing by itself, and goes by its home's heading.
  expect(answer.roles.filter((each) => each.team)).toEqual([
    {
      role: "sales",
      team: true,
      heading: "Sales team",
      admin_actions: [],
      ops_actions: [],
      datasets: 0,
      restricted_datasets: 0,
      restricted_domains: [],
      restricted_domain_datasets: {},
      pages: ["overview"],
      reports: [],
      actions: [],
      record_types: [],
      target_folders: [],
      secrets: false,
      policy_tags: [],
      source: "project",
      scope: null,
      people: 0,
      invited: 0,
      service_accounts: 0,
    },
  ]);
  expect(by.viewer?.heading).toBeNull();
  expect(by.order_editor).toMatchObject({
    actions: ["correct_order"],
    record_types: ["correction"],
  });
  expect(by.viewer).toMatchObject({
    datasets: 1,
    restricted_datasets: 0,
    restricted_domains: [],
    restricted_domain_datasets: {},
    pages: ["overview"],
    reports: [],
    policy_tags: [],
    ops_actions: [],
  });
  expect(by.finance_viewer).toMatchObject({
    restricted_datasets: 1,
    restricted_domains: ["finance"],
    restricted_domain_datasets: { finance: 1 },
  });
  expect(by.ops_reader).toMatchObject({ ops_actions: ["read", "queue"] });
  expect(by.board_member).toMatchObject({ reports: ["Weekly"] });
  expect(by.board_member?.pages).toContain("board");
  expect(by.pii_reader).toMatchObject({ policy_tags: ["pii"] });
  expect(by.held_role).toMatchObject({
    admin_actions: [],
    ops_actions: [],
    datasets: 0,
    policy_tags: [],
  });
});

it("asks as a person who holds that role alone, and refuses when Cerbos does not answer", async () => {
  const asked = new Set<string>();
  const none: Authorizer = {
    ...createAuthorizer(cerbosUrl()),
    authorize: (principal, _action, resources) => {
      expect(principal).toMatchObject({ kind: "person", attributes: {} });
      expect(principal.roles).toHaveLength(1);
      asked.add(principal.roles.join());
      return Promise.resolve(resources.map(() => false));
    },
  };
  const answer = await rolesOf(none).list();
  expect(asked.size).toBe(answer.roles.length);
  expect(answer.roles.every((each) => each.datasets === 0)).toBe(true);
  await expect(
    rolesOf({
      ...none,
      authorize: () => Promise.reject(new Error("down")),
    }).list(),
  ).rejects.toThrow("down");
});

it("shares one run between calls that overlap, and asks again after it", async () => {
  let calls = 0;
  const roles = createAccessRoles({
    logger,
    pool,
    authorizer: {
      ...createAuthorizer(cerbosUrl()),
      authorize: (_principal, _action, resources) => {
        calls += 1;
        return Promise.resolve(resources.map(() => false));
      },
    },
    datasets: { names: () => [], attributes: () => Promise.resolve(null) },
    pages,
    reports,
    access,
  });
  const [one, two] = await Promise.all([roles.list(), roles.list()]);
  expect(two).toBe(one);
  const once = calls;
  await roles.list();
  expect(calls).toBe(2 * once);
});

it("says where each role's name comes from, and how many hold it", async () => {
  await owner.query(`insert into "user"(id,name,email,provider,email_verified_at_sign_in,banned,ban_reason) values
    ('lead','Lead','lead@example.net','dev',true,false,null),
    ('both','Both','both@example.net','dev',true,false,null),
    ('gone','Gone','gone@example.net','dev',true,true,'Test suspension')`);
  await owner.query(`insert into access_assignment(email,provider,roles,state,created_by,accepted_user_id,accepted_at,expires_at) values
    ('lead@example.net','dev','{finance_viewer}','active','test','lead',now(),null),
    ('both@example.net','dev','{finance_viewer,pii_reader}','active','test','both',now(),null),
    ('gone@example.net','dev','{finance_viewer}','active','test','gone',now(),null),
    ('soon@example.net','dev','{finance_viewer}','pending','test',null,null,now() + interval '1 day')`);
  const { roles } = await rolesOf(createAuthorizer(cerbosUrl())).list();
  const origin = Object.fromEntries(
    roles.map((each) => [each.role, [each.source, each.scope]]),
  );
  expect(origin).toEqual({
    admin: ["core", null],
    viewer: ["core", null],
    ops_reader: ["core", null],
    sales: ["project", null],
    board_member: ["project", null],
    order_editor: ["project", null],
    finance_viewer: ["restricted_data", "finance"],
    pii_reader: ["hidden_values", "pii"],
    held_role: ["assignment", null],
  });
  const held = (role: string) => {
    const found = roles.find((each) => each.role === role);
    return [found?.people, found?.invited, found?.service_accounts];
  };
  // The suspended person has no role now, and the invited one not yet.
  expect(held("finance_viewer")).toEqual([2, 1, 0]);
  expect(held("pii_reader")).toEqual([1, 0, 1]);
  expect(held("board_member")).toEqual([0, 0, 0]);
});

const heldBy = async (
  reader: ReturnType<typeof createAccessRoles>,
  person: Parameters<typeof reader.held>[0],
) => {
  const answer = await reader.held(person);
  if (answer === null) throw new Error("The line is full.");
  return answer;
};

it("names the roles that own a folder as the catalog does", () => {
  expect(folderRoles("sales.orders")).toEqual([
    ["sales_budget_owner", "sales"],
    ["sales__orders_budget_owner", "sales.orders"],
  ]);
  for (const tagged of ["", "Sales", "sales__x", "sales_", "sales..x", "1x"])
    expect(folderRoles(tagged)).toEqual([]);
});

it("gives a folder's targets to its role alone, and only where the policies do", async () => {
  await owner.query(
    `insert into catalog_node (id, kind, layer, name, dataset, datasets, attrs) values
      ('metric:sales.orders', 'metric', 'semantic', 'orders', 'sales', '{sales}',
       '{"tags":["domain:sales.orders","label:finance.x"]}'),
      ('metric:sales.doubled', 'metric', 'semantic', 'doubled', 'sales', '{sales}',
       '{"tags":["domain:twice"]}')`,
  );
  const owned = {
    ...pages,
    actions: [
      {
        name: "set_budget",
        roles: ["sales_budget_owner", "sales__orders_budget_owner"],
        target: { records: "budget" },
      },
    ],
    record_types: [
      {
        name: "budget",
        edit: "owner",
        owners_from: ["domain"],
        attach: {
          date: "period",
          metrics: [
            { dataset: "sales", metric: "orders" },
            { dataset: "sales", metric: "doubled" },
            { dataset: "profit", metric: "doubled" },
          ],
        },
      },
    ],
  } as unknown as typeof pages;
  const reader = createAccessRoles({
    logger,
    pool,
    authorizer: createAuthorizer(cerbosUrl()),
    datasets: {
      names: () => Object.keys(DATASETS),
      attributes: (id) => Promise.resolve(DATASETS[id] ?? null),
    },
    pages: owned,
    reports,
    access,
  });
  const { roles } = await reader.list();
  const folders = roles.filter((each) => each.source === "target_folder");
  // The label names no folder, and neither does a metric of two datasets.
  expect(folders.map((each) => [each.role, each.target_folders])).toEqual([
    ["sales__orders_budget_owner", ["sales.orders"]],
    ["sales_budget_owner", ["sales"]],
  ]);
  expect(roles.slice(-2)).toEqual(folders);
  expect(
    roles
      .filter((each) => each.record_types.includes("budget"))
      .map(({ role }) => role),
  ).toEqual(["admin"]);

  const person = {
    id: "lead",
    roles: ["finance_viewer", "sales_budget_owner", "viewer"],
    attributes: { department: ["finance"] },
  };
  const answer = await heldBy(reader, person);
  expect(answer.together).toMatchObject({
    datasets: 2,
    restricted_domains: ["finance"],
    target_folders: ["sales"],
    policy_tags: [],
    admin_actions: [],
  });
  expect(answer.hidden_policy_tags).toEqual(["pii"]);
  expect(
    answer.roles.map((each) => [each.role, each.datasets, each.target_folders]),
  ).toEqual([
    ["finance_viewer", 1, []],
    ["sales_budget_owner", 0, ["sales"]],
    ["viewer", 1, []],
  ]);
  // Without a role nothing opens, a page for everyone included, so a suspended
  // person, whom access_person gives none, is shown to open nothing.
  expect(
    (await heldBy(reader, { id: "none", roles: [], attributes: {} })).together,
  ).toEqual({
    admin_actions: [],
    ops_actions: [],
    datasets: 0,
    restricted_datasets: 0,
    restricted_domains: [],
    restricted_domain_datasets: {},
    pages: [],
    reports: [],
    actions: [],
    record_types: [],
    target_folders: [],
    secrets: false,
    policy_tags: [],
  });

  // Setting a target also takes the action, and the allow must name the role
  // it rests on: without either the api refuses the write, so no folder shows.
  const cerbos = createAuthorizer(cerbosUrl());
  const shown = async (
    over: Partial<Parameters<typeof createAccessRoles>[0]>,
  ) =>
    (
      await heldBy(
        createAccessRoles({
          logger,
          pool,
          authorizer: cerbos,
          datasets: {
            names: () => [],
            attributes: () => Promise.resolve(null),
          },
          pages: owned,
          reports,
          access,
          ...over,
        }),
        person,
      )
    ).together.target_folders;
  expect(await shown({})).toEqual(["sales"]);
  const [action] = owned.actions;
  if (action === undefined) throw new Error("The action is missing.");
  expect(
    await shown({
      pages: { ...owned, actions: [{ ...action, roles: ["order_editor"] }] },
    }),
  ).toEqual([]);
  expect(await shown({ pages: { ...owned, actions: [] } })).toEqual([]);
  expect(
    await shown({
      authorizer: {
        ...cerbos,
        decide: () => Promise.resolve({ allowed: true, outputs: [] }),
      },
    }),
  ).toEqual([]);
});

it("asks about a person with their own id and attributes, and says which data a row rule limits", async () => {
  const cerbos = createAuthorizer(cerbosUrl());
  const asked = new Set<string>();
  const reader = createAccessRoles({
    logger,
    pool,
    authorizer: {
      ...cerbos,
      authorize: (principal, action, resources) => {
        asked.add(JSON.stringify([principal.id, principal.attributes]));
        return cerbos.authorize(principal, action, resources);
      },
    },
    datasets: {
      names: () => Object.keys(DATASETS),
      attributes: (id) => Promise.resolve(DATASETS[id] ?? null),
      rowRules: (id) =>
        ["market", "brand"].map((attribute) => ({
          field: `${id}.${attribute}`,
          attribute,
          table: id,
          column: attribute,
        })),
    },
    pages,
    reports,
    access,
  });
  const attributes = { market: ["dk"], typo: ["x"] };
  const { row_limits: limits } = await heldBy(reader, {
    id: "lead",
    roles: ["viewer"],
    attributes,
  });
  // Only a dataset they query counts, a missing value is said, and an
  // attribute no rule reads limits nothing.
  expect(limits).toEqual([
    { attribute: "brand", values: [], datasets: ["sales"] },
    { attribute: "market", values: ["dk"], datasets: ["sales"] },
  ]);
  expect([...asked]).toEqual([JSON.stringify(["lead", attributes])]);
});

it("reads one person's rights at a time and turns a full line away", async () => {
  const cerbos = createAuthorizer(cerbosUrl());
  let open = 0;
  let most = 0;
  const reader = createAccessRoles({
    logger,
    pool: {
      query: (async (text: string, values?: unknown[]) => {
        open += 1;
        most = Math.max(most, open);
        try {
          return await pool.query(text, values);
        } finally {
          open -= 1;
        }
      }) as unknown as typeof pool.query,
      connect: () => pool.connect(),
    },
    authorizer: cerbos,
    datasets: { names: () => [], attributes: () => Promise.resolve(null) },
    pages: { ...pages, record_types: [] },
    reports,
    access,
  });
  const person = { id: "lead", roles: ["viewer"], attributes: {} };
  const line = Array.from({ length: HELD_WAITING + 1 }, () =>
    reader.held(person),
  );
  expect(line).not.toContain(null);
  expect(reader.held(person)).toBeNull();
  await Promise.all(line.flatMap((each) => (each === null ? [] : [each])));
  expect(most).toBe(1);
  // The line moved on, so the next one is taken.
  await heldBy(reader, person);
});

it("shows who opens the Secrets section, as secret.yaml decides", async () => {
  const { roles } = await rolesOf(createAuthorizer(cerbosUrl())).list();
  expect(
    roles.filter(({ secrets }) => secrets).map(({ role }) => role),
  ).toEqual(["admin"]);
});

it("describes a bounded number of roles, the core's own and the held first, and says when some are left out", async () => {
  await owner.query(
    `insert into access_assignment (domain, provider, roles, state, created_by)
     select 'n' || n || '.example', 'dev', array['a' || n], 'active', 'test'
       from generate_series(1, $1::int) as n`,
    [ROLE_LIMIT - 7],
  );
  const none: Authorizer = {
    ...createAuthorizer(cerbosUrl()),
    authorize: (_principal, _action, resources) =>
      Promise.resolve(resources.map(() => false)),
  };
  const answer = await rolesOf(none).list();
  expect(answer.truncated).toBe(true);
  expect(answer.roles).toHaveLength(ROLE_LIMIT);
  expect(answer.roles.slice(0, 3).map(({ role }) => role)).toEqual([
    "admin",
    "viewer",
    "ops_reader",
  ]);
  // A role in use is never left out for one nobody holds.
  const names = answer.roles.map(({ role }) => role);
  expect(names).toContain("held_role");
  expect(names).toContain("pii_reader");
  expect(names).not.toContain("board_member");
});

it("counts the datasets of a restricted domain that open in part", async () => {
  const cerbos = createAuthorizer(cerbosUrl());
  const three: Record<string, AccessResource["attr"]> = {
    ...DATASETS,
    margin: { domain: "finance", declared: true, restricted: true, tags: [] },
  };
  const reader = createAccessRoles({
    logger,
    pool,
    // As a project's own policy may: one dataset of the domain alone.
    authorizer: {
      ...cerbos,
      authorize: async (principal, action, resources) => {
        const allowed = await cerbos.authorize(principal, action, resources);
        return allowed.map(
          (each, index) => each && resources[index]?.id !== "margin",
        );
      },
    },
    datasets: {
      names: () => Object.keys(three),
      attributes: (id) => Promise.resolve(three[id] ?? null),
    },
    pages,
    reports,
    access,
  });
  const answer = await heldBy(reader, {
    id: "lead",
    roles: ["finance_viewer"],
    attributes: {},
  });
  expect(answer.restricted_domain_datasets).toEqual({ finance: 2 });
  expect(answer.together.restricted_domain_datasets).toEqual({ finance: 1 });
});

it("names no folder whose metric's value is withheld, as the write refuses it", async () => {
  await owner.query(
    `insert into catalog_node (id, kind, layer, name, dataset, datasets, attrs) values
      ('policy_tag:cost', 'policy_tag', 'semantic', 'cost', null, '{}',
       '{"name":"cost","description":"What the company pays.","applies_when":"At the source.","examples":["fee"],"mask":"deny","aggregates":"deny"}'),
      ('metric:sales.visits', 'metric', 'semantic', 'visits', 'sales', '{sales}',
       '{"tags":["domain:sales.visits"]}'),
      ('metric:sales.fees', 'metric', 'semantic', 'fees', 'sales', '{sales}',
       '{"tags":["domain:sales"],"policy_tags":["cost"]}')`,
  );
  const owned = {
    ...pages,
    actions: [
      {
        name: "set_budget",
        roles: ["sales_budget_owner", "sales__visits_budget_owner"],
        target: { records: "budget" },
      },
    ],
    record_types: [
      {
        name: "budget",
        edit: "owner",
        owners_from: ["domain"],
        attach: {
          date: "period",
          metrics: [
            { dataset: "sales", metric: "visits" },
            { dataset: "sales", metric: "fees" },
          ],
        },
      },
    ],
  } as unknown as typeof pages;
  const cerbos = createAuthorizer(cerbosUrl());
  const reading = (
    queries: NonNullable<Parameters<typeof createAccessRoles>[0]["queries"]>,
  ) =>
    createAccessRoles({
      logger,
      pool,
      authorizer: cerbos,
      queries,
      datasets: {
        names: () => Object.keys(DATASETS),
        attributes: (id) => Promise.resolve(DATASETS[id] ?? null),
      },
      pages: owned,
      reports,
      access,
    });
  const reader = reading(provenValues({ pool, authorizer: cerbos }));
  const roles = ["sales__visits_budget_owner", "sales_budget_owner", "viewer"];
  const person = { id: "lead", roles, attributes: {} };

  // The sales folder holds the fees too, so it is not theirs to set in full.
  const hidden = await heldBy(reader, person);
  expect(hidden.together.target_folders).toEqual(["sales.visits"]);
  expect(hidden.roles.map((each) => [each.role, each.target_folders])).toEqual([
    ["sales__visits_budget_owner", ["sales.visits"]],
    ["sales_budget_owner", []],
    ["viewer", []],
  ]);
  const seen = await heldBy(reader, {
    ...person,
    roles: [...roles, "cost_reader"],
  });
  expect(seen.together.target_folders).toEqual(["sales", "sales.visits"]);

  // Nobody can decide the value: the write would fail, so nothing is claimed.
  const down = reading({
    metricReading: () => Promise.reject(new Error("anfra is down")),
  });
  expect((await heldBy(down, person)).together.target_folders).toEqual([]);
});
