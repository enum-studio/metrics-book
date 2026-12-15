import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { cerbosUrl, createCliDatabase } from "../../test/database.js";
import {
  type AccessResource,
  type Authorizer,
  createAuthorizer,
} from "../access/authorize.js";
import type { ReportCatalog } from "../access/report-catalog.js";
import { createAccessRoles, ROLE_LIMIT } from "./access-roles.js";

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

let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let pool: pg.Pool;
const rolesOf = (authorizer: Authorizer) =>
  createAccessRoles({
    pool,
    authorizer,
    datasets: {
      names: () => Object.keys(DATASETS),
      attributes: (id) => Promise.resolve(DATASETS[id] ?? null),
    },
    pages,
    reports,
  })();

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
  const answer = await rolesOf(createAuthorizer(cerbosUrl()));
  const by = Object.fromEntries(answer.roles.map((each) => [each.role, each]));
  expect(Object.keys(by)).toEqual([
    "admin",
    "viewer",
    "ops_reader",
    "sales",
    "board_member",
    "finance_viewer",
    "held_role",
    "order_editor",
    "pii_reader",
  ]);
  expect(answer).toMatchObject({
    datasets: 3,
    restricted_datasets: 2,
    truncated: false,
  });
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
      pages: ["overview"],
      reports: [],
      actions: [],
      record_types: [],
      policy_tags: [],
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
    pages: ["overview"],
    reports: [],
    policy_tags: [],
    ops_actions: [],
  });
  expect(by.finance_viewer).toMatchObject({
    restricted_datasets: 1,
    restricted_domains: ["finance"],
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
  const answer = await rolesOf(none);
  expect(asked.size).toBe(answer.roles.length);
  expect(answer.roles.every((each) => each.datasets === 0)).toBe(true);
  await expect(
    rolesOf({ ...none, authorize: () => Promise.reject(new Error("down")) }),
  ).rejects.toThrow("down");
});

it("shares one run between calls that overlap, and asks again after it", async () => {
  let calls = 0;
  const roles = createAccessRoles({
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
  });
  const [one, two] = await Promise.all([roles(), roles()]);
  expect(two).toBe(one);
  const once = calls;
  await roles();
  expect(calls).toBe(2 * once);
});

it("describes a bounded number of roles, the core's own first, and says when some are left out", async () => {
  await owner.query(
    `insert into access_assignment (domain, provider, roles, state, created_by)
     select 'n' || n || '.example', 'dev', array['a' || n], 'active', 'test'
       from generate_series(1, $1::int) as n`,
    [ROLE_LIMIT],
  );
  const none: Authorizer = {
    ...createAuthorizer(cerbosUrl()),
    authorize: (_principal, _action, resources) =>
      Promise.resolve(resources.map(() => false)),
  };
  const answer = await rolesOf(none);
  expect(answer.truncated).toBe(true);
  expect(answer.roles).toHaveLength(ROLE_LIMIT);
  expect(answer.roles.slice(0, 3).map(({ role }) => role)).toEqual([
    "admin",
    "viewer",
    "ops_reader",
  ]);
});
