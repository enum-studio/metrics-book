import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { cerbosUrl, createCliDatabase } from "../../test/database.js";
import { createAuthorizer, type Authorizer } from "../access/authorize.js";
import type { ProjectApp } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createAccessManagement } from "./access-management.js";
import { createNotifications } from "./alert-checks.js";
import type { DatasetCatalog } from "./query.js";
import { DEFAULT_UI } from "./ui-core.js";

// The rule on `sensitive` app permissions (docs/specs/2026-12-23-apps-and-their-contracts.md,
// D2), on a real Postgres of its own, since every administrator in it counts, and a real
// Cerbos: whoever gains one is recorded and the app's owner is told once, whichever way it
// came, and nobody gives one to themselves while another administrator could.

const app = (over: Partial<ProjectApp> = {}): ProjectApp => ({
  name: "purchasing",
  label: "Purchasing",
  owner: "Supply@example.com",
  contract: "trial-1",
  origin: "https://purchasing.example.com",
  permissions: {
    see_orders: { label: "See orders", roles: ["viewer", "lead"] },
    see_cost: {
      label: "See what suppliers charge",
      roles: ["lead"],
      sensitive: true,
    },
    edit_orders: { label: "Change orders", roles: ["buyer"], writes: true },
  },
  screens: {
    orders: { label: "Orders", path: "/", permission: "see_orders" },
  },
  ...over,
});
/** An app whose owner never signed in here. */
const payroll = app({
  name: "payroll",
  label: "Payroll",
  owner: "nobody@example.com",
  origin: "https://payroll.example.com",
  permissions: {
    see_pay: { label: "See pay", roles: ["pay"], sensitive: true },
  },
  screens: { pay: { label: "Pay", path: "/", permission: "see_pay" } },
});

let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let pool: pg.Pool;
let writer: pg.Pool;
let authorizer: Authorizer;
let service: ReturnType<typeof createAccessManagement>;
const actor: Principal = {
  kind: "person",
  id: "admin",
  roles: ["admin"],
  attributes: {},
  via: "browser",
  client_id: null,
  connection: { kind: "session", id: "admin-session" },
};
const managing = (apps: readonly ProjectApp[], decides = authorizer) =>
  createAccessManagement({
    pool,
    authorizer: decides,
    baseUrl: new URL("http://localhost:3000"),
    pausable: {
      apps,
      connections: [],
      actions: [],
      roles: () =>
        Promise.resolve([
          { role: "lead", heading: "Supply leads" },
        ] as unknown as Awaited<
          ReturnType<
            NonNullable<
              Parameters<typeof createAccessManagement>[0]["pausable"]
            >["roles"]
          >
        >),
    },
  });

/** A person who signed in; `facts` are what their provider proved. */
async function person(
  id: string,
  facts: {
    email?: string;
    provider?: string;
    domain?: boolean;
    groups?: string[];
  } = {},
) {
  await owner.query(
    `insert into "user"(id,name,email,provider,email_verified_at_sign_in,domain_verified,groups)
      values($1,$2,$3,$4,true,$5,$6)`,
    [
      id,
      `Example ${id}`,
      facts.email ?? `${id}@example.com`,
      facts.provider ?? "dev",
      facts.domain ?? false,
      facts.groups ?? [],
    ],
  );
}
/** An assignment made behind the api's back, as a restore or the operator would. */
const assigned = (id: string, roles: string[]) =>
  owner.query(
    `insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at)
      select email,provider,$2,'test',id,now() from "user" where id=$1`,
    [id, roles],
  );
const create = (over: Record<string, unknown>) => ({
  kind: "create",
  provider: "dev",
  attributes: {},
  ...over,
});
const apply = (change: unknown, using = service, request = randomUUID()) =>
  using.change(actor, request, change);
/** An edit of the administrator's own assignment. */
const grown = async (roles: string[]) => {
  const { rows } = await owner.query<{ id: string; revision: string }>(
    "select id,revision::text from access_assignment where accepted_user_id='admin'",
  );
  return { kind: "update", ...rows[0], roles, attributes: {} };
};
const gains = async () =>
  (
    await owner.query<Record<string, unknown>>(
      `select principal_kind as kind,principal_id as by,via,resource_id as what,"after"->>'person_id' as who,
          "after"->>'cause' as cause,"after"->'told' as told
        from audit_event where action='access_sensitive_gain' order by id`,
    )
  ).rows;
const notices = async () =>
  (
    await owner.query<Record<string, unknown>>(
      `select recipient_user_id as to,"group"->>'app' as app,"group"->'people' as people,("group"->>'count')::int as count
        from notification where kind='access' order by created_at,id`,
    )
  ).rows;
const self = {
  status: 409,
  code: "access.sensitive_self",
  field: "administrators",
  value: "Example second",
};

beforeAll(async () => {
  isolated = await createCliDatabase();
  owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  pool = new pg.Pool({ connectionString: isolated.url("api_rw") });
  writer = new pg.Pool({ connectionString: isolated.url("audit_writer") });
  authorizer = createAuthorizer(cerbosUrl());
  for (const [id, role] of [
    ["admin", "admin"],
    ["second", "admin"],
    ["supply", "viewer"],
  ] as const) {
    await person(id);
    await assigned(id, [role]);
  }
  await owner.query(
    `insert into session(id,user_id,token,expires_at,updated_at)
      values('admin-session','admin','synthetic-test-session',now()+interval '1 day',now())`,
  );
  service = managing([app(), payroll]);
  await service.readSensitive();
}, 240_000);
afterEach(async () => {
  await owner.query(
    `delete from access_assignment where accepted_user_id is distinct from 'admin'
      and accepted_user_id is distinct from 'second' and accepted_user_id is distinct from 'supply'`,
  );
  await owner.query(
    `update access_assignment set roles=case when accepted_user_id='supply' then '{viewer}' else '{admin}' end::text[],attributes='{}'`,
  );
  await owner.query(`update "user" set groups='{}'`);
  await owner.query(
    `update "user" set banned=false,ban_reason=null,provider='dev' where id='second'`,
  );
  await owner.query(
    `delete from "user" where id not in ('admin','second','supply')`,
  );
  await owner.query("delete from notification");
  await owner.query("delete from audit_event");
  await service.readSensitive();
});
afterAll(async () => {
  await Promise.all([pool.end(), owner.end(), writer.end()]);
  await isolated.close();
});

describe("whoever gains a sensitive permission", () => {
  it("is recorded and told of once by a direct assignment, and not again by an edit", async () => {
    await person("buyer");
    const made = await apply(
      create({ email: "buyer@example.com", roles: ["lead"] }),
    );
    expect(made.warnings).toBeUndefined();
    const once = [
      {
        kind: "person",
        by: "admin",
        via: "web",
        what: "purchasing.see_cost",
        who: "buyer",
        cause: "change",
        told: ["supply"],
      },
    ];
    expect(await gains()).toEqual(once);
    const told = [
      { to: "supply", app: "purchasing", people: ["buyer"], count: 1 },
    ];
    expect(await notices()).toEqual(told);
    // It is in the inbox alone: nothing is queued to leave.
    expect(
      (await owner.query("select from notification_delivery")).rowCount,
    ).toBe(0);
    await apply({
      kind: "update",
      id: made.assignment?.id,
      revision: "1",
      roles: ["lead", "viewer"],
      attributes: { markets: ["DK"] },
    });
    await service.readSensitive();
    expect(await gains()).toEqual(once);
    expect(await notices()).toEqual(told);
    // Lost and gained again is a second gain.
    await apply({ kind: "revoke", id: made.assignment?.id, revision: "2" });
    await apply(create({ email: "buyer@example.com", roles: ["lead"] }));
    expect(await gains()).toHaveLength(2);
  });

  it("is told to the owner by name in their inbox, and never by address", async () => {
    await person("buyer");
    await owner.query(
      `update "user" set name='unnamed@example.com' where id='buyer'`,
    );
    await person("planner", { groups: ["supply"] });
    await apply(create({ idp_group: "supply", roles: ["lead"] }));
    await apply(create({ email: "buyer@example.com", roles: ["lead"] }));
    const { notifications, unread_count } = await createNotifications(pool, {
      ui: DEFAULT_UI,
      authorizer,
      datasets: {} as DatasetCatalog,
      audit: createAuditLog(writer, pool),
      gitSha: "test",
    }).list(
      { ...actor, id: "supply", roles: ["viewer"] },
      false,
      undefined,
      randomUUID(),
    );
    expect(unread_count).toBe(2);
    expect(notifications).toMatchObject([
      {
        kind: "access",
        people: [null],
        message:
          "1 person can now do this in Purchasing: See what suppliers charge. Example admin changed their access.",
      },
      {
        kind: "access",
        app: "purchasing",
        permission: "see_cost",
        people: ["Example planner"],
        count: 1,
        by: "Example admin",
        cause: "change",
        message:
          "Example planner can now do this in Purchasing: See what suppliers charge. Example admin changed their access.",
      },
    ]);
    expect(JSON.stringify(notifications)).not.toContain("@");
  });

  it("is caught through a team's group, a rule made and a rule edited, one notice a change", async () => {
    await person("one", { groups: ["supply-team"] });
    await person("two", { groups: ["supply-team"] });
    const made = await apply(
      create({ idp_group: "supply-team", roles: ["viewer"] }),
    );
    expect(await gains()).toEqual([]);
    await apply({
      kind: "update",
      id: made.assignment?.id,
      revision: "1",
      roles: ["viewer", "lead"],
      attributes: {},
    });
    expect((await gains()).map(({ who, by }) => [who, by])).toEqual([
      ["one", "admin"],
      ["two", "admin"],
    ]);
    expect(await notices()).toEqual([
      { to: "supply", app: "purchasing", people: ["one", "two"], count: 2 },
    ]);
  });

  it("is caught when a sign-in meets a rule or accepts an invitation", async () => {
    await apply(create({ domain: "team.test", roles: ["lead"] }));
    await apply(create({ email: "guest@example.com", roles: ["lead"] }));
    expect(await gains()).toEqual([]);
    await person("member", { email: "member@team.test", domain: true });
    await person("guest");
    expect((await gains()).map(({ who }) => who)).toEqual(["member"]);
    await pool.query("select access_admit_person('guest')");
    await pool.query("select access_admit_person('guest')");
    expect(await gains()).toMatchObject([
      { who: "member", by: "member", cause: "sign_in", told: ["supply"] },
      { who: "guest", by: "guest", cause: "sign_in", told: ["supply"] },
    ]);
    // A group that a later sign-in brings counts as well.
    await apply(create({ idp_group: "late", roles: ["lead"] }));
    await person("joiner");
    await pool.query(`update "user" set groups='{late}' where id='joiner'`);
    expect((await gains()).at(-1)).toMatchObject({
      who: "joiner",
      cause: "sign_in",
    });
  });

  it("is caught when the project's files give it to a role somebody holds", async () => {
    const deployed = managing([
      app({
        permissions: {
          see_orders: {
            label: "See orders",
            roles: ["viewer", "lead"],
            sensitive: true,
          },
        },
      }),
    ]);
    await deployed.readSensitive();
    await deployed.readSensitive();
    expect(await gains()).toEqual([
      {
        kind: "system",
        by: "sensitive_permissions",
        via: "api",
        what: "purchasing.see_orders",
        who: "supply",
        cause: "reading",
        told: ["supply"],
      },
    ]);
  });

  it("leaves nothing told, recorded or refused for a permission that is not sensitive", async () => {
    await person("buyer");
    await apply(
      create({ email: "buyer@example.com", roles: ["buyer", "viewer"] }),
    );
    await apply(create({ idp_group: "staff", roles: ["buyer"] }));
    const own = await owner.query<{ id: string; revision: string }>(
      "select id,revision::text from access_assignment where accepted_user_id='admin'",
    );
    await apply({
      kind: "update",
      ...own.rows[0],
      roles: ["admin", "buyer"],
      attributes: {},
    });
    expect(await gains()).toEqual([]);
    expect(await notices()).toEqual([]);
  });

  it("says where the owner has no account that nobody was told", async () => {
    await person("clerk");
    const made = await apply(
      create({ email: "clerk@example.com", roles: ["pay"] }),
    );
    expect(made.warnings).toEqual([
      expect.stringContaining("nobody@example.com was not told"),
    ]);
    expect(await gains()).toMatchObject([
      { who: "clerk", what: "payroll.see_pay", told: [] },
    ]);
    expect(await notices()).toEqual([]);
  });
});

describe("giving one to yourself", () => {
  it("is refused with a second administrator, by an edit, a team, a rule and an edited rule", async () => {
    await owner.query(
      `update "user" set groups='{staff,crew}' where id='admin'`,
    );
    try {
      const rule = await apply(
        create({ idp_group: "staff", roles: ["viewer"] }),
      );
      for (const change of [
        await grown(["admin", "lead"]),
        create({ idp_group: "crew", roles: ["lead"] }),
        // Through another provider it is one sign-in away.
        create({
          email: "admin@example.com",
          provider: "oidc",
          roles: ["lead"],
        }),
        create({ domain: "example.com", provider: "oidc", roles: ["pay"] }),
        {
          kind: "update",
          id: rule.assignment?.id,
          revision: "1",
          roles: ["viewer", "lead"],
          attributes: {},
        },
      ])
        await expect(
          apply(change),
          JSON.stringify(change),
        ).rejects.toMatchObject(self);
    } finally {
      await owner.query(`update "user" set groups='{}' where id='admin'`);
    }
    expect(await gains()).toEqual([]);
    expect(await notices()).toEqual([]);
    expect(
      (
        await owner.query(
          "select from access_assignment where 'lead'=any(roles) or 'pay'=any(roles)",
        )
      ).rowCount,
    ).toBe(0);
    // Each refusal is in the audit, as every refused access change is.
    expect(
      (
        await owner.query(
          "select from audit_event where action='access_refusal' and status='access.sensitive_self'",
        )
      ).rowCount,
    ).toBe(5);
  });

  it("is refused for the value alone that the permission's own policy asks for", async () => {
    // Nobody holds the value yet, so no reading of who has it can find the role.
    const cerbos = startCerbosPolicy(
      {},
      {
        "actions/north_desk.yaml": `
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
          expr: '"north" in P.attr.desks'
`,
      },
    );
    try {
      const { see_orders, edit_orders } = app().permissions;
      if (see_orders === undefined || edit_orders === undefined)
        throw new Error("The app has both");
      const narrowed = managing(
        [
          app({
            permissions: {
              see_orders,
              edit_orders,
              see_cost: {
                label: "See what suppliers charge",
                roles: ["lead"],
                sensitive: true,
                policy: "north_desk",
              },
            },
          }),
        ],
        createAuthorizer(cerbos.url),
      );
      await owner.query(
        `update access_assignment set roles='{admin,lead}' where accepted_user_id='admin'`,
      );
      await owner.query(`update "user" set groups='{desk}' where id='admin'`);
      await narrowed.readSensitive();
      expect(
        (await owner.query("select role,sure from sensitive_role")).rows,
      ).toEqual([{ role: "lead", sure: false }]);
      await expect(
        apply(
          create({
            idp_group: "desk",
            roles: ["viewer"],
            attributes: { desks: ["north"] },
          }),
          narrowed,
        ),
      ).rejects.toMatchObject(self);
    } finally {
      await owner.query(`update "user" set groups='{}' where id='admin'`);
      cerbos.close();
    }
  }, 120_000);

  it("is allowed, recorded and told once no other administrator could do it", async () => {
    await apply({ kind: "suspend", person_id: "second", reason: "On leave" });
    await apply(await grown(["admin", "lead"]));
    expect(await gains()).toMatchObject([
      { who: "admin", by: "admin", told: ["supply"] },
    ]);
    expect(await notices()).toHaveLength(1);
    // Who has it already may keep changing their own rights.
    await apply({ kind: "unsuspend", person_id: "second" });
    await apply(await grown(["admin", "lead", "viewer"]));
    expect(await gains()).toHaveLength(1);
  });

  it("counts no administrator without a password, and none who is only invited", async () => {
    await owner.query(
      `update "user" set provider='password' where id='second'`,
    );
    await owner.query(
      "update access_assignment set provider='password' where accepted_user_id='second'",
    );
    await apply(create({ email: "third@example.com", roles: ["admin"] }));
    try {
      await owner.query(
        `insert into password_credential(user_id,password_hash) values('second',repeat('a',32)||':'||repeat('b',128))`,
      );
      await expect(apply(await grown(["admin", "lead"]))).rejects.toMatchObject(
        self,
      );
      await owner.query("delete from password_credential");
      await apply(await grown(["admin", "lead"]));
      expect(await gains()).toHaveLength(1);
    } finally {
      await owner.query("delete from password_credential");
      await owner.query(
        `with moved as (update "user" set provider='dev' where id='second')
          update access_assignment set provider='dev' where accepted_user_id='second'`,
      );
    }
  });

  it("is refused in the database whoever calls it, and only its functions write", async () => {
    await expect(
      pool.query(
        "select access_apply('admin','admin-session','cli','mb-cli',$1,$2)",
        [randomUUID(), JSON.stringify(await grown(["admin", "lead"]))],
      ),
    ).rejects.toMatchObject({ constraint: "access_sensitive_self_check" });
    // An answer for other roles or values than the change leaves proves nothing.
    await expect(
      pool.query(
        "select access_apply_answered('admin','admin-session','web',null,$1,$2,$3)",
        [
          randomUUID(),
          JSON.stringify(await grown(["admin", "lead"])),
          JSON.stringify([
            { id: "admin", roles: ["admin"], attributes: {}, held: [] },
            {
              id: "admin",
              roles: ["admin", "lead"],
              attributes: { desk: ["south"] },
              held: [],
            },
          ]),
        ],
      ),
    ).rejects.toMatchObject({ constraint: "access_sensitive_self_check" });
    for (const [text, values] of [
      ["select * from sensitive_role", []],
      ["delete from sensitive_holder", []],
      ["select * from access_suspended_admins('admin')", []],
      ["select access_admin_suspended_since('second')", []],
      [
        "select access_apply_change('admin','admin-session','web',null,$1,'{}')",
        [randomUUID()],
      ],
      ["select access_sensitive_settle(null,'reading','api')", []],
      [
        "insert into notification(recipient_user_id,kind,rule,\"group\",withheld,link) values('supply','access','access:a/b','{}',false,'/inbox')",
        [],
      ],
    ] as const)
      await expect(pool.query(text, [...values]), text).rejects.toMatchObject({
        code: "42501",
      });
  });
});

describe("giving one to yourself after a suspension", () => {
  const suspend = (id: string) =>
    apply({ kind: "suspend", person_id: id, reason: "On leave" });
  /** What the audit, the owner's notice and its sentence say of the one gain. */
  const said = async () => {
    const { rows } = await owner.query<{ suspended: string[] }>(
      `select "after"->'suspended' as suspended from audit_event where action='access_sensitive_gain'`,
    );
    const { notifications } = await createNotifications(pool, {
      ui: DEFAULT_UI,
      authorizer,
      datasets: {} as DatasetCatalog,
      audit: createAuditLog(writer, pool),
      gitSha: "test",
    }).list(
      { ...actor, id: "supply", roles: ["viewer"] },
      false,
      undefined,
      randomUUID(),
    );
    const [notice] = notifications;
    if (rows.length !== 1 || notifications.length !== 1)
      throw new Error("One gain, one notice");
    if (notice?.kind !== "access") throw new Error("A notice of access");
    expect(notice.suspended_count).toBe(notice.suspended.length);
    return {
      audit: rows[0]?.suspended,
      notice: notice.suspended,
      message: notice.message,
    };
  };
  const plain =
    "Example admin can now do this in Purchasing: See what suppliers charge. Example admin changed their access.";
  const nothing = { audit: [], notice: [], message: plain };

  it("says who was suspended, beforehand, in the audit and to the owner", async () => {
    await suspend("second");
    const change = await grown(["admin", "lead"]);
    expect(await service.preview(actor, randomUUID(), change)).toMatchObject({
      refused: null,
      suspended: {
        administrators: ["Example second"],
        message:
          "This gives you a sensitive permission. It would be refused, had these administrators not been suspended in the last 24 hours: Example second.",
      },
    });
    await apply(change);
    expect(await said()).toEqual({
      audit: ["second"],
      notice: ["Example second"],
      message: `${plain} Example second was suspended shortly before.`,
    });
  });

  it("reads the time of a suspension for an administrator alone", async () => {
    await person("clerk");
    await assigned("clerk", ["viewer"]);
    const since = async () =>
      (
        await owner.query<{ id: string }>(
          `select id from "user" where access_admin_suspended_since(id) is not null order by id`,
        )
      ).rows.map(({ id }) => id);
    expect(await since()).toEqual([]);
    await suspend("clerk");
    await suspend("second");
    expect(await since()).toEqual(["second"]);
    await apply({ kind: "unsuspend", person_id: "second" });
    expect(await since()).toEqual([]);
  });

  it("names two, and one without a name here by no address", async () => {
    await person("third");
    await assigned("third", ["admin"]);
    await suspend("second");
    await suspend("third");
    const change = await grown(["admin", "lead"]);
    const away = async () =>
      (await service.preview(actor, randomUUID(), change)).suspended;
    expect(await away()).toMatchObject({
      administrators: ["Example second", "Example third"],
      unnamed: 0,
    });
    await owner.query(
      `update "user" set name='a.third@example.com' where id='third'`,
    );
    expect(await away()).toEqual({
      administrators: ["Example second"],
      unnamed: 1,
      message:
        "This gives you a sensitive permission. It would be refused, had these administrators not been suspended in the last 24 hours: Example second and 1 more without a name.",
    });
    await owner.query(
      `update "user" set name='Example third' where id='third'`,
    );
    await apply(change);
    expect(await said()).toEqual({
      audit: ["second", "third"],
      notice: ["Example second", "Example third"],
      message: `${plain} Example second and Example third were suspended shortly before.`,
    });
    await owner.query(
      `update "user" set name='third@example.com' where id='third'`,
    );
    const unnamed = await said();
    expect(unnamed.message).toBe(
      `${plain} Example second and 1 other were suspended shortly before.`,
    );
    expect(JSON.stringify(unnamed)).not.toContain("@");
  });

  it("is refused while a third administrator is there, whoever else was suspended", async () => {
    await person("third");
    await assigned("third", ["admin"]);
    await suspend("second");
    const change = await grown(["admin", "lead"]);
    expect(await service.preview(actor, randomUUID(), change)).toMatchObject({
      refused: { administrators: ["Example third"] },
      suspended: null,
    });
    await expect(apply(change)).rejects.toMatchObject({
      ...self,
      value: "Example third",
    });
  });

  it("says nothing of a suspension more than 24 hours old, also when it is repeated", async () => {
    await suspend("second");
    await owner.query(
      "update audit_event set at=now()-interval '24 hours 1 minute' where action='access_suspend'",
    );
    await suspend("second");
    const change = await grown(["admin", "lead"]);
    expect(await service.preview(actor, randomUUID(), change)).toMatchObject({
      refused: null,
      suspended: null,
    });
    await apply(change);
    expect(await said()).toEqual(nothing);
  });

  it("says nothing of a suspended person who could not have made the change", async () => {
    // No administrator, and an administrator who signs in with a password and has none.
    await person("clerk");
    await assigned("clerk", ["viewer"]);
    await person("locked", { provider: "password" });
    await assigned("locked", ["admin"]);
    await owner.query(
      "update access_assignment set roles='{viewer}' where accepted_user_id='second'",
    );
    for (const id of ["clerk", "locked", "second"]) await suspend(id);
    const change = await grown(["admin", "lead"]);
    expect(await service.preview(actor, randomUUID(), change)).toMatchObject({
      refused: null,
      suspended: null,
    });
    await apply(change);
    expect(await said()).toEqual(nothing);
  });

  it("says nothing where the change gives its maker nothing", async () => {
    await person("buyer");
    await suspend("second");
    const change = create({ email: "buyer@example.com", roles: ["lead"] });
    expect(await service.preview(actor, randomUUID(), change)).toMatchObject({
      suspended: null,
    });
    await apply(change);
    expect(await said()).toMatchObject({ audit: [], notice: [] });
  });
});

describe("under a rule of the project's own", () => {
  /** Who shows no desk in the north is refused, and so is every trainee. */
  let policy: ReturnType<typeof startCerbosPolicy>;
  let ruled: typeof service;
  beforeAll(() => {
    policy = startCerbosPolicy({
      "app_permission.yaml": `
    - actions: [hold]
      effect: EFFECT_DENY
      roles: ["*"]
      condition:
        match:
          any:
            of:
              - expr: R.attr.sensitive && "trainee" in P.roles
              - expr: R.attr.sensitive && !(has(P.attr.desk) && "north" in P.attr.desk)
`,
    });
    ruled = managing([app()], createAuthorizer(policy.url));
  }, 120_000);
  afterAll(() => {
    policy.close();
  });
  const north = { desk: ["north"] };
  /** Both administrators as leads, and a rule for everyone in the staff group. */
  const leads = async (
    direct: Record<string, unknown>,
    rule: { roles: string[]; attributes: Record<string, unknown> },
  ) => {
    await owner.query(`update "user" set groups='{staff}' where id<>'supply'`);
    await owner.query(
      `update access_assignment set roles='{admin,lead}',attributes=$1 where accepted_user_id in ('admin','second')`,
      [JSON.stringify(direct)],
    );
    const { rows } = await owner.query<{ id: string }>(
      `insert into access_assignment(idp_group,provider,roles,attributes,created_by)
        values('staff','dev',$1,$2,'test') returning id`,
      [rule.roles, JSON.stringify(rule.attributes)],
    );
    await ruled.readSensitive();
    await owner.query("delete from audit_event");
    return rows[0]?.id;
  };

  it("refuses the role that a value from an earlier change of one's own completes", async () => {
    await owner.query(`update "user" set groups='{staff}' where id='admin'`);
    await ruled.readSensitive();
    expect(
      (await owner.query("select role,sure from sensitive_role")).rows,
    ).toEqual([{ role: "lead", sure: false }]);
    await apply(
      create({ idp_group: "staff", roles: ["viewer"], attributes: north }),
      ruled,
    );
    expect(await gains()).toEqual([]);
    const second = await grown(["admin", "lead"]);
    await expect(apply(second, ruled)).rejects.toMatchObject(self);
    expect(await ruled.preview(actor, randomUUID(), second)).toMatchObject({
      refused: { administrators: ["Example second"] },
    });
    expect(await gains()).toEqual([]);
  });

  it("lets one of two administrators under one rule narrow and revoke it, and gain nothing by it", async () => {
    const id = await leads(
      {},
      { roles: ["viewer"], attributes: { desk: ["north", "south"] } },
    );
    const edit = (revision: string, desk: string[]) =>
      apply(
        {
          kind: "update",
          id,
          revision,
          roles: ["viewer"],
          attributes: { desk },
        },
        ruled,
      );
    // They hold it before and after, then lose it.
    await edit("1", ["north"]);
    await edit("2", ["south"]);
    // To have it back is a gain, though the other would gain it too.
    await expect(edit("3", ["north"])).rejects.toMatchObject(self);
    await apply({ kind: "revoke", id, revision: "3" }, ruled);
    for (const change of [
      create({ idp_group: "staff", roles: ["viewer"], attributes: north }),
      // They have the role already, and through another provider the value too.
      create({
        email: "admin@example.com",
        provider: "oidc",
        roles: ["lead"],
        attributes: north,
      }),
    ])
      await expect(
        apply(change, ruled),
        JSON.stringify(change),
      ).rejects.toMatchObject(self);
  });

  it("lets a revoke that gives it to every administrator pass, and no other", async () => {
    const id = await leads(north, {
      roles: ["viewer", "trainee"],
      attributes: {},
    });
    const revoke = { kind: "revoke", id, revision: "1" };
    // The other one has it already, so they could make the change.
    await owner.query(`update "user" set groups='{}' where id='second'`);
    await expect(apply(revoke, ruled)).rejects.toMatchObject(self);
    await owner.query(`update "user" set groups='{staff}' where id='second'`);
    await owner.query("delete from audit_event");
    await apply(revoke, ruled);
    expect(await gains()).toMatchObject([
      { who: "admin", by: "admin", cause: "change", told: ["supply"] },
      { who: "second", by: "admin", cause: "change", told: ["supply"] },
    ]);
  });

  it("names a suspended administrator who could have made a revoke, and none who would gain by it", async () => {
    const id = await leads(north, {
      roles: ["viewer", "trainee"],
      attributes: {},
    });
    const revoke = { kind: "revoke", id, revision: "1" };
    await apply(
      { kind: "suspend", person_id: "second", reason: "On leave" },
      ruled,
    );
    // Not suspended, they would have gained it too, so it would have passed.
    expect(await ruled.preview(actor, randomUUID(), revoke)).toMatchObject({
      refused: null,
      suspended: null,
    });
    // Outside the rule they have it already, so they could have made the change.
    await owner.query(`update "user" set groups='{}' where id='second'`);
    expect(await ruled.preview(actor, randomUUID(), revoke)).toMatchObject({
      refused: null,
      suspended: { administrators: ["Example second"] },
    });
  });
});

it("suspends and revokes while the roles cannot be read, and gives nothing then", async () => {
  await person("buyer");
  const made = await apply(
    create({ email: "buyer@example.com", roles: ["lead"] }),
  );
  const unread = managing([app(), payroll], {
    ...authorizer,
    authorize: (who, action, resources) =>
      resources.some(({ kind }) => kind === "app")
        ? Promise.reject(new Error("Not read"))
        : authorizer.authorize(who, action, resources),
  });
  await apply(
    { kind: "suspend", person_id: "buyer", reason: "Access review" },
    unread,
  );
  await apply(
    { kind: "revoke", id: made.assignment?.id, revision: "1" },
    unread,
  );
  await expect(
    apply(create({ idp_group: "late", roles: ["lead"] }), unread),
  ).rejects.toMatchObject({ status: 503 });
});

describe("the preview", () => {
  const state = async () =>
    (
      await owner.query<Record<string, unknown>>(
        `select (select revision::text from access_state) as revision,
            (select count(*)::int from access_assignment) as rules,
            (select count(*)::int from audit_event where action<>'access_read') as audited,
            (select count(*)::int from notification) as told`,
      )
    ).rows;
  const preview = (change: unknown, using = service) =>
    using.preview(actor, randomUUID(), change);
  const cost = {
    app: "purchasing",
    app_label: "Purchasing",
    permission: "see_cost",
    label: "See what suppliers charge",
    writes: false,
    sensitive: true,
  };
  const orders = {
    ...cost,
    permission: "see_orders",
    label: "See orders",
    sensitive: false,
  };

  it("says for each person what a change opens, sensitive first, and changes nothing", async () => {
    await person("one", { groups: ["supply-team"] });
    const before = await state();
    expect(
      await preview(create({ idp_group: "supply-team", roles: ["lead"] })),
    ).toEqual({
      people: [
        {
          id: "one",
          name: "Example one",
          email: "one@example.com",
          roles_added: [{ role: "lead", label: "Supply leads" }],
          roles_removed: [],
          opens: [cost, orders],
        },
      ],
      complete: true,
      later: [cost, orders],
      told: [
        {
          app: "purchasing",
          app_label: "Purchasing",
          owner: { name: "Example supply", email: "Supply@example.com" },
          has_account: true,
          now: true,
        },
      ],
      refused: null,
      suspended: null,
    });
    expect(
      await preview(create({ email: "new@example.com", roles: ["pay"] })),
    ).toMatchObject({
      people: [{ id: null, email: "new@example.com", opens: [{}] }],
      later: null,
      told: [{ app: "payroll", has_account: false, now: false }],
    });
    expect(await state()).toEqual(before);
  });

  it("names who could make a change that is refused for oneself, and refuses as the change does", async () => {
    const { rows } = await owner.query<{ id: string; revision: string }>(
      "select id,revision::text from access_assignment where accepted_user_id='admin'",
    );
    const mine = { kind: "update", ...rows[0], attributes: {} };
    expect(await preview({ ...mine, roles: ["admin", "lead"] })).toMatchObject({
      people: [{ id: "admin", opens: [cost, orders] }],
      refused: {
        code: "access.sensitive_self",
        administrators: ["Example second"],
        unnamed: 0,
      },
    });
    // Who has no name of their own counts, after those who have, and by no address.
    await person("third");
    await assigned("third", ["admin"]);
    await owner.query(
      `update "user" set name='a.third@example.com' where id='third'`,
    );
    const grow = { ...mine, roles: ["admin", "lead"] };
    expect((await preview(grow)).refused).toMatchObject({
      administrators: ["Example second"],
      unnamed: 1,
    });
    await expect(apply(grow)).rejects.toMatchObject({
      ...self,
      value: "Example second and 1 more without a name",
    });
    await owner.query(
      "delete from access_assignment where accepted_user_id='third'",
    );
    await owner.query(`delete from "user" where id='third'`);
    await expect(
      preview({ ...mine, revision: "999", roles: ["admin"] }),
    ).rejects.toMatchObject({ code: "access.stale_revision" });
    await expect(
      preview({ kind: "suspend", person_id: "admin", reason: "x" }),
    ).rejects.toMatchObject({ code: "access.self_suspend" });
    expect(await state()).toMatchObject([{ rules: 3, told: 0 }]);
    // Nobody who may not change access reads one.
    await owner.query(
      `insert into session(id,user_id,token,expires_at,updated_at)
        values('supply-session','supply','synthetic-supply-session',now()+interval '1 day',now())`,
    );
    await expect(
      service.preview(
        {
          ...actor,
          id: "supply",
          roles: ["viewer"],
          connection: { kind: "session", id: "supply-session" },
        },
        randomUUID(),
        create({ email: "new@example.com", roles: ["viewer"] }),
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});

it("follows a rule of the project's own that needs an assigned value", async () => {
  const policy = startCerbosPolicy({
    "app_permission.yaml": `
    - actions: [hold]
      effect: EFFECT_DENY
      roles: [lead]
      condition:
        match:
          expr: R.attr.sensitive && !(has(P.attr.desk) && "north" in P.attr.desk)
`,
  });
  try {
    const ruled = managing([app()], createAuthorizer(policy.url));
    await person("buyer");
    // Without the value the role gives it to nobody, but a value may come from
    // anywhere, so the owner hears of the role already.
    const made = await apply(
      create({ email: "buyer@example.com", roles: ["lead"] }),
      ruled,
    );
    const gained = { who: "buyer", what: "purchasing.see_cost" };
    expect(await gains()).toMatchObject([gained]);
    // The change that brings the value is a gain of its own.
    await apply(
      {
        kind: "update",
        id: made.assignment?.id,
        revision: "1",
        roles: ["lead"],
        attributes: { desk: ["north"] },
      },
      ruled,
    );
    expect(await gains()).toMatchObject([gained, gained]);
  } finally {
    policy.close();
  }
}, 120_000);
