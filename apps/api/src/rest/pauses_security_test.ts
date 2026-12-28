import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import {
  authorizer,
  BASE,
  body,
  build,
  type Built,
  from,
  migrator,
  pool,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import { grantTimes } from "../../test/grant-times.js";
import pg from "pg";
import { createAuthorizer } from "../access/authorize.js";
import type { ProjectApp } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createAccessManagement } from "../services/access-management.js";
import { createAccessRoles } from "../services/access-roles.js";
import { decideApps } from "../services/apps.js";

// Pausing an app or a connection (docs/specs/2026-12-23-apps-and-their-contracts.md,
// D2), on real Postgres and Cerbos through the routes: who may read and who may change
// it, one audit row for a change and none for no change, what waits and goes through a
// connection, and what the database refuses whoever asks. What a pause holds back is proven
// beside each thing it holds: the token and the shell in apps_security_test.ts, work in
// app-work_security_test.ts and app-work-messages_security_test.ts, reads in
// app-reads_security_test.ts, sends in services/action-release_security_test.ts and the
// runner's lanes.

const PAUSES = "/api/v1/admin/access/pauses";
// Other test files share the database, so these roles are this file's alone.
const own = (role: string) =>
  `${role}_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
const BUYER = own("buyer");
const PLANNER = own("planner");
const LEAD = own("lead");
const AUDITOR = own("auditor");
const CLERK = own("clerk");
const purchasing = {
  name: "purchasing",
  label: "Purchasing",
  owner: "supply@example.com",
  contract: "trial-1",
  origin: "https://purchasing.example.com",
  permissions: {
    see_orders: { label: "See orders", roles: [PLANNER, BUYER] },
    approve_orders: { label: "Approve orders", roles: [BUYER], writes: true },
    change_cost: {
      label: "Change costs",
      roles: [LEAD],
      writes: true,
      sensitive: true,
    },
    closed: { label: "Close the books", roles: [] },
  },
  screens: {
    orders: { label: "Orders", path: "/", permission: "see_orders" },
  },
} satisfies ProjectApp;
const inWords = (role: string) =>
  role.charAt(0).toUpperCase() + role.slice(1).replaceAll("_", " ");
/** What the answer says of the app beside its pause, with this many people a role. */
const rightsOf = (people: Partial<Record<string, number>> = {}) => {
  const held = (...roles: string[]) =>
    roles.map((role) => ({
      role,
      label: inWords(role),
      people: people[role] ?? 0,
    }));
  const plain = { writes: false, sensitive: false };
  return {
    owner: "supply@example.com",
    permissions: [
      {
        ...plain,
        name: "see_orders",
        label: "See orders",
        roles: held(PLANNER, BUYER),
      },
      {
        ...plain,
        name: "approve_orders",
        label: "Approve orders",
        writes: true,
        roles: held(BUYER),
      },
      {
        name: "change_cost",
        label: "Change costs",
        writes: true,
        sensitive: true,
        roles: held(LEAD),
      },
      { ...plain, name: "closed", label: "Close the books", roles: [] },
    ],
  };
};
/** The roles as main.ts reads them, of a project that declares two teams. */
const { known } = createAccessRoles({
  pool,
  authorizer,
  datasets: { names: () => [], attributes: () => Promise.resolve(null) },
  pages: {
    pages: [],
    shell: { groups: [{ name: "Supply", teams: [LEAD, AUDITOR], pages: [] }] },
    actions: [],
    record_types: [],
  } as unknown as Parameters<typeof createAccessRoles>[0]["pages"],
  reports: new Map(),
  access: { serviceAccounts: new Map() },
});
const service = createAccessManagement({
  pool,
  authorizer,
  baseUrl: new URL(BASE),
  pausable: {
    apps: [purchasing],
    connections: [
      {
        name: "shop_api",
        kind: "http",
        origin: "https://shop.example.com",
        secret_names: ["CONNECTION__SHOP_API__TOKEN"],
        allow: [],
      },
      {
        name: "books",
        kind: "http",
        origin: "https://books.example.com:8443",
        secret_names: ["CONNECTION__BOOKS__TOKEN"],
        allow: [],
      },
    ],
    actions: [
      {
        name: "hide_product",
        label: "Hide product",
        target: { connection: "shop_api", operation: "hide" },
      },
      {
        name: "book_order",
        label: "Book order",
        target: { connections: ["books", "shop_api"], handler: "book_order" },
      },
      {
        name: "approve_order",
        label: "Approve order",
        target: {
          app: "purchasing",
          operation: "approve_order",
          label: "Purchasing",
          object: "purchase_order",
          permission: "edit_orders",
          roles: ["buyer"],
          sensitive: false,
          digest: "a".repeat(64),
        },
      },
    ],
    roles: known,
  },
});
let account: Awaited<ReturnType<typeof withApiKeys>>;
let key: string;
let built: Built;
let admin: { cookie: string; id: string; session: string };
let address: string;
let viewer: string;

beforeAll(async () => {
  account = await withApiKeys({ roles: ["admin"] });
  built = build([account.declared], {}, logger, { accessManagement: service });
  await built.sync();
  ({ key } = await account.make());
  const cookie = await signIn(built, ["admin"]);
  const id = String(
    (await body(await from(built.app, "/api/v1/me", { headers: { cookie } })))
      .id,
  );
  const { rows } = await migrator.query<{ id: string; email: string }>(
    `update "user" set name='Example Admin' where id=$1
      returning email,(select s.id from session s where s.user_id=$1 limit 1) as id`,
    [id],
  );
  admin = { cookie, id, session: rows[0]?.id ?? "" };
  address = rows[0]?.email ?? "";
  viewer = await signIn(built, ["viewer"]);
}, 240_000);
afterEach(async () => {
  await migrator.query("delete from paused");
  await migrator.query("delete from action_send");
});

const send = (
  method: "GET" | "PUT" | "DELETE",
  path: string,
  headers: Record<string, string> = { cookie: admin.cookie },
  text?: string,
) =>
  from(built.app, path === "" ? PAUSES : `${PAUSES}/${path}`, {
    method,
    headers: {
      origin: BASE,
      ...(text !== undefined && { "content-type": "application/json" }),
      ...headers,
    },
    ...(text !== undefined && { body: text }),
  });
const pauseFor = (path: string, payload: unknown) =>
  send("PUT", path, undefined, JSON.stringify(payload));
/** A send as the database keeps one; what a pause counts is what still waits. */
const queued = (action: string, connection: string, status = "pending") =>
  migrator.query(
    `insert into action_send(action,connection,operation,fields,requested_by,
        requested_by_kind,status,started_at,body_digest,operation_digest)
      values($1,$2,'write','{}','someone','person',$3,
        case when $3='sending' then clock_timestamp()+interval '1 second' end,
        encode(sha256(convert_to(jsonb_build_object('action',$1::text,'entity_key',null::text,
          'fields','{}'::jsonb)::text,'UTF8')),'hex'),repeat('a',64))`,
    [action, connection, status],
  );
const ok = async (response: Response) => {
  const answer = await body(response);
  expect(response.status, JSON.stringify(answer)).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return answer;
};
const held = async () =>
  (
    await migrator.query<{ name: string; paused_by: string }>(
      "select name,paused_by from paused order by name",
    )
  ).rows;
const recorded = async (actions = ["access_pause", "access_resume"]) =>
  (
    await migrator.query(
      `select action,resource_id,decision,status,"before","after",via,actor_person_id
        from audit_event where principal_id=$1 and action=any($2) order by id`,
      [admin.id, actions],
    )
  ).rows as Record<string, unknown>[];
const at = expect.stringMatching(/^\d{4}-\d\d-\d\dT.+Z$/u) as string;

describe("a person who manages access", () => {
  it("reads what can be paused, and pauses and resumes it with one audit row each", async () => {
    const shop = {
      name: "shop_api",
      label: "Shop API",
      host: "shop.example.com",
      actions: ["Book order", "Hide product"],
      paused: null,
      waiting: 0,
    };
    const running = {
      can_change: true,
      apps: [
        {
          name: "purchasing",
          label: "Purchasing",
          ...rightsOf(),
          paused: null,
          waiting: 0,
        },
      ],
      connections: [
        shop,
        {
          name: "books",
          label: "Books",
          host: "books.example.com:8443",
          actions: ["Book order"],
          paused: null,
          waiting: 0,
        },
      ],
    };
    expect(await ok(await send("GET", ""))).toEqual(running);
    const by = { name: "Example Admin", email: address };
    const item = {
      name: "purchasing",
      label: "Purchasing",
      paused: { by, at, reason: "Looking into double orders" },
      waiting: 0,
    };
    const first = await ok(
      await pauseFor("app/purchasing", {
        reason: " Looking into double orders ",
      }),
    );
    expect(first).toEqual(item);
    // Again: the same answer, with the first time and reason, and nothing changed.
    expect(
      await ok(await pauseFor("app/purchasing", { reason: "Another" })),
    ).toEqual(first);
    expect(await ok(await send("GET", ""))).toEqual({
      ...running,
      apps: [{ ...first, ...rightsOf() }],
    });
    // No body and an empty reason are both no reason.
    expect(
      await ok(await pauseFor("connection/shop_api", { reason: "" })),
    ).toEqual({ ...shop, paused: { by, at, reason: null } });
    expect(await held()).toEqual([
      { name: "purchasing", paused_by: admin.id },
      { name: "shop_api", paused_by: admin.id },
    ]);
    for (let twice = 0; twice < 2; twice++)
      expect(await ok(await send("DELETE", "app/purchasing"))).toEqual({
        ...item,
        paused: null,
      });
    const row = expect.objectContaining({
      name: "purchasing",
      paused_by: admin.id,
      reason: "Looking into double orders",
    }) as unknown;
    const event = {
      decision: "allow",
      status: "ok",
      via: "web",
      actor_person_id: admin.id,
    };
    expect(await recorded()).toEqual([
      {
        ...event,
        action: "access_pause",
        resource_id: "app/purchasing",
        before: null,
        after: row,
      },
      {
        ...event,
        action: "access_pause",
        resource_id: "connection/shop_api",
        before: null,
        after: expect.objectContaining({ name: "shop_api" }) as unknown,
      },
      {
        ...event,
        action: "access_resume",
        resource_id: "app/purchasing",
        before: row,
        after: null,
      },
    ]);
    expect(await recorded(["access_read"])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ resource_id: "pauses", status: "ok" }),
      ]),
    );
  });

  it("is told how many waiting sends a pause of a connection ends", async () => {
    // Its own, one of a handler that stands under another, and one on its way.
    await queued("hide_product", "shop_api");
    await queued("book_order", "books");
    await queued("hide_product", "shop_api", "sending");
    // An action with one operation calls its send's own connection alone.
    await queued("hide_product", "books");
    const counted = async () => {
      const { connections } = (await ok(await send("GET", ""))) as {
        connections: { name: string; waiting: number }[];
      };
      return connections.map(({ name, waiting }) => [name, waiting]);
    };
    expect(await counted()).toEqual([
      ["shop_api", 2],
      ["books", 2],
    ]);
    expect(await ok(await send("PUT", "connection/shop_api"))).toMatchObject({
      waiting: 2,
    });
  });

  it("is told how many waiting sends a pause of an app ends", async () => {
    await queued("approve_order", "purchasing");
    await queued("approve_order", "purchasing");
    await queued("approve_order", "purchasing", "sending");
    // Another name's send is none of its.
    await queued("hide_product", "shop_api");
    expect(await ok(await send("GET", ""))).toMatchObject({
      apps: [{ name: "purchasing", waiting: 2 }],
    });
    expect(await ok(await send("PUT", "app/purchasing"))).toMatchObject({
      waiting: 2,
    });
  });

  it("is refused a reason that is not one short line, and nothing is stored", async () => {
    for (const reason of [
      "x".repeat(201),
      "two\nlines",
      "\n",
      "a\ttab",
      "a\u0000nul",
      "a\u0085next line",
      "a\u2028separator",
      "turned \u202eround",
    ]) {
      const response = await pauseFor("app/purchasing", { reason });
      expect(response.status, JSON.stringify(reason)).toBe(400);
      expect(await body(response)).toMatchObject({
        error: "invalid_body",
        field: "reason",
      });
    }
    for (const text of [
      "not json",
      "null",
      '"why"',
      '{"reason":1}',
      '{"reason":"x","until":"later"}',
    ]) {
      const response = await send("PUT", "app/purchasing", undefined, text);
      expect(response.status, text).toBe(400);
      expect(await body(response)).toMatchObject({ error: "invalid_body" });
    }
    expect(await held()).toEqual([]);
    const longest = "y".repeat(200);
    expect(
      await ok(await pauseFor("app/purchasing", { reason: longest })),
    ).toMatchObject({ paused: { reason: longest } });
  });

  it("reads no name where a sign-in stored the address as one", async () => {
    await migrator.query('update "user" set name=email where id=$1', [
      admin.id,
    ]);
    try {
      expect(await ok(await send("PUT", "app/purchasing"))).toMatchObject({
        paused: { by: { name: null, email: address } },
      });
    } finally {
      await migrator.query(
        `update "user" set name='Example Admin' where id=$1`,
        [admin.id],
      );
    }
  });

  it("is told of a name the project does not have, and nothing is stored", async () => {
    for (const path of [
      "app/absent",
      "app/shop_api",
      "connection/purchasing",
      "team/purchasing",
      "app/Not%20a%20name",
    ])
      for (const method of ["PUT", "DELETE"] as const) {
        const response = await send(method, path);
        expect(response.status).toBe(404);
        expect(await body(response)).toMatchObject({
          error: "access.pause_not_found",
          suggestion: expect.stringContaining("mb access pauses") as string,
        });
      }
    expect(await held()).toEqual([]);
  });

  it("changes nothing when the change cannot be recorded", async () => {
    await migrator.query("revoke insert on audit_event from access_owner");
    try {
      expect((await send("PUT", "app/purchasing")).status).toBe(503);
    } finally {
      await migrator.query("grant insert on audit_event to access_owner");
    }
    expect(await held()).toEqual([]);
  });
});

describe("what people can do in an app", () => {
  const read = async () => {
    const { apps } = (await ok(await send("GET", ""))) as {
      apps: ReturnType<typeof rightsOf>[];
    };
    return apps[0];
  };

  it("counts who holds each role now, once a person and without the suspended", async () => {
    const people = [
      await signIn(built, [BUYER]),
      await signIn(built, [BUYER, PLANNER]),
    ];
    expect(await read()).toMatchObject(rightsOf({ [BUYER]: 2, [PLANNER]: 1 }));
    const { id } = await body(
      await from(built.app, "/api/v1/me", {
        headers: { cookie: people[1] ?? "" },
      }),
    );
    await migrator.query(
      `update "user" set banned=true,ban_reason='Test suspension' where id=$1`,
      [id],
    );
    expect(await read()).toMatchObject(rightsOf({ [BUYER]: 1 }));
  });

  it("names a declared team as its home does, and no other role by a home left for it", async () => {
    await migrator.query(
      `insert into team_home(role,heading,updated_by)
        values($1,'Purchasing leads','test'),($2,'An old home','test')`,
      [LEAD, PLANNER],
    );
    try {
      const said = (await read())?.permissions;
      expect(said?.[2]?.roles).toEqual([
        { role: LEAD, label: "Purchasing leads", people: 0 },
      ]);
      expect(said?.[0]?.roles[0]).toMatchObject({
        role: PLANNER,
        label: inWords(PLANNER),
      });
    } finally {
      await migrator.query("delete from team_home where role=any($1)", [
        [LEAD, PLANNER],
      ]);
    }
  });

  it("lists a role exactly where Cerbos lets a person with that role alone", async () => {
    const said = (await read())?.permissions ?? [];
    expect(said).toHaveLength(4);
    // An administrator, a viewer and a role nobody named hold nothing here.
    for (const role of [BUYER, PLANNER, LEAD, "admin", "viewer", own("no")]) {
      const [opened] = await decideApps(
        authorizer,
        {
          kind: "person",
          id: "one-role",
          roles: [role],
          attributes: {},
          via: "browser",
          client_id: null,
          connection: { kind: "session", id: "one-role" },
        },
        [purchasing],
      );
      const listed = said
        .filter(({ roles }) => roles.some((each) => each.role === role))
        .map(({ name }) => name);
      expect([...(opened?.held ?? [])].sort(), role).toEqual(listed.sort());
    }
  });
});

describe("what people can do in an app whose project has rules of its own", () => {
  const reader = (): Principal => ({
    kind: "person",
    id: admin.id,
    roles: ["admin"],
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: admin.session },
  });
  /** The roles of each permission, with the count of people, as this Cerbos decides. */
  const readBy = async (
    decides: typeof authorizer,
    app: ProjectApp,
    more: { most?: number; roles?: typeof known } = {},
  ) => {
    const { apps } = await createAccessManagement({
      pool,
      authorizer: decides,
      baseUrl: new URL(BASE),
      pausable: {
        apps: [app],
        connections: [],
        actions: [],
        roles: known,
        ...more,
      },
    }).pauses(reader(), randomUUID());
    return Object.fromEntries(
      (apps[0]?.permissions ?? []).map(({ name, roles }) => [
        name,
        roles.map(({ role, people }) => [role, people]),
      ]),
    );
  };
  const rule = (
    action: string,
    effect: "ALLOW" | "DENY",
    role: string,
    condition: string,
  ) => `
    - actions: [${action}]
      effect: EFFECT_${effect}
      roles: ["${role}"]
      condition:
        match:
          expr: >-
            ${condition}
`;
  let policy: ReturnType<typeof startCerbosPolicy>;
  let decides: typeof authorizer;
  /** A permission's own policy: the north desk alone. */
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
          expr: '"north" in P.attr.desk'
`;
  // Roles of these tests alone, so nobody signed in above holds one.
  const [REFUSED, SPLIT, SHUT, FREE, HALF, MATE, PAST] = [
    "refused",
    "split",
    "shut",
    "free",
    "half",
    "mate",
    "past",
  ].map(own) as [string, string, string, string, string, string, string];
  const app = (permissions: Record<string, string[]>): ProjectApp => ({
    ...purchasing,
    permissions: Object.fromEntries(
      Object.entries(permissions).map(([name, roles]) => [
        name,
        { label: name, roles },
      ]),
    ),
  });

  beforeAll(() => {
    policy = startCerbosPolicy(
      {
        "app_permission.yaml": [
          rule("hold", "DENY", REFUSED, 'R.attr.permission == "refused"'),
          rule(
            "hold",
            "DENY",
            SPLIT,
            'has(P.attr.desk) && "north" in P.attr.desk',
          ),
          // Whoever holds this role too is refused, whatever else they hold.
          rule("hold", "DENY", "*", `"${CLERK}" in P.roles`),
          rule("hold", "ALLOW", AUDITOR, 'R.attr.permission == "extra"'),
          rule("hold", "DENY", HALF, `!("${MATE}" in P.roles)`),
          rule(
            "hold",
            "DENY",
            PAST,
            'has(P.attr.desk) && "north" in P.attr.desk',
          ),
        ].join(""),
        "app.yaml": [
          rule("open", "DENY", SHUT, "true"),
          rule("open", "ALLOW", AUDITOR, "true"),
        ].join(""),
      },
      { "actions/north_desk.yaml": NORTH_DESK },
    );
    decides = createAuthorizer(policy.url);
  }, 120_000);
  afterAll(() => {
    policy.close();
  });

  it("lists a role the policies allow with its count, and one nobody holds yet", async () => {
    await signIn(built, [FREE]);
    expect(await readBy(decides, app({ see: [FREE, BUYER, LEAD] }))).toEqual({
      // The buyers are those who signed in above and are not suspended.
      see: [
        [FREE, 1],
        [BUYER, expect.any(Number)],
        [LEAD, 0],
      ],
    });
  });

  it("leaves a role out where a rule of the project refuses it, on the permission or the app", async () => {
    const asked = app({ refused: [REFUSED], other: [REFUSED], shut: [SHUT] });
    // The same while nobody holds them and once somebody does.
    expect(await readBy(decides, asked)).toEqual({
      refused: [],
      other: [[REFUSED, 0]],
      shut: [],
    });
    await signIn(built, [REFUSED]);
    await signIn(built, [SHUT]);
    expect(await readBy(decides, asked)).toEqual({
      refused: [],
      other: [[REFUSED, 1]],
      shut: [],
    });
  });

  it("gives no count where the answer differs between those who hold the role", async () => {
    const split = app({ see: [SPLIT] });
    await signIn(built, [SPLIT], { desk: ["south"] });
    expect(await readBy(decides, split)).toEqual({ see: [[SPLIT, 1]] });
    await signIn(built, [SPLIT], { desk: ["north"] });
    expect(await readBy(decides, split)).toEqual({ see: [[SPLIT, null]] });
    // Another role of theirs can refuse them too.
    const packer = own("packer");
    await signIn(built, [packer]);
    await signIn(built, [packer, CLERK]);
    expect(await readBy(decides, app({ see: [packer] }))).toEqual({
      see: [[packer, null]],
    });
  });

  it("lists a role the file does not name where a rule of the project allows it", async () => {
    const extra = app({ extra: [], see: [LEAD] });
    expect(await readBy(decides, extra)).toEqual({
      extra: [[AUDITOR, 0]],
      see: [[LEAD, 0]],
    });
    await signIn(built, [AUDITOR]);
    expect(await readBy(decides, extra)).toMatchObject({
      extra: [[AUDITOR, 1]],
    });
    // The shipped policies allow it to nobody.
    expect(await readBy(authorizer, extra)).toMatchObject({ extra: [] });
  });

  it("asks a permission's own policy about its holders", async () => {
    const mixed = own("desk_mixed");
    const south = own("desk_south");
    await signIn(built, [mixed], { desk: ["north"] });
    await signIn(built, [mixed], { desk: ["south"] });
    await signIn(built, [south], { desk: ["south"] });
    const asked = app({ see: [mixed, south] });
    const narrowed: ProjectApp = {
      ...asked,
      permissions: {
        see: { label: "see", roles: [mixed, south], policy: "north_desk" },
      },
    };
    expect(await readBy(decides, narrowed)).toEqual({ see: [[mixed, null]] });
    // Without its file nobody holds it, so no role is listed.
    expect(await readBy(authorizer, narrowed)).toEqual({ see: [] });
  });

  it("keeps a permission that needs two roles together, without a count", async () => {
    const joint = app({ see: [HALF] });
    await signIn(built, [HALF, MATE]);
    expect(await readBy(decides, joint)).toEqual({ see: [[HALF, null]] });
    // So too where the other role is never asked about.
    const roles = () => Promise.resolve([]);
    expect(await readBy(decides, joint, { roles })).toEqual({
      see: [[HALF, null]],
    });
  });

  it("keeps a listed role whose holders were not all asked about", async () => {
    await signIn(built, [PAST], { desk: ["north"] });
    await signIn(built, [PAST], { desk: ["north"] });
    const past = app({ see: [PAST] });
    const roles = () => Promise.resolve([]);
    expect(await readBy(decides, past, { most: 1, roles })).toEqual({
      see: [[PAST, null]],
    });
    // Once everyone is asked, nobody has it.
    expect(await readBy(decides, past, { roles })).toEqual({ see: [] });
  });

  it("asks about no more people than its bound, and then gives no count", async () => {
    const [ONE, TWO] = [own("one"), own("two")];
    await signIn(built, [ONE]);
    await signIn(built, [TWO]);
    await signIn(built, [TWO]);
    let asked = 0;
    const counting: typeof authorizer = {
      ...authorizer,
      authorize: (principal, action, resources, options) => {
        if (typeof action === "object") asked += 1;
        return authorizer.authorize(principal, action, resources, options);
      },
    };
    const roles = () => Promise.resolve([]);
    const both = app({ see: [ONE, TWO] });
    expect(await readBy(counting, both, { most: 1, roles })).toEqual({
      see: [
        [ONE, 1],
        [TWO, null],
      ],
    });
    expect(asked).toBe(2);
    expect(await readBy(counting, both, { roles })).toEqual({
      see: [
        [ONE, 1],
        [TWO, 2],
      ],
    });
  });
});

describe("who only reads access", () => {
  it("is told that they change nothing, as Cerbos decides", async () => {
    const reading = createAccessManagement({
      pool,
      authorizer: {
        ...authorizer,
        authorize: (principal, action, resources, options) =>
          action === "manage_access"
            ? Promise.resolve(resources.map(() => false))
            : authorizer.authorize(principal, action, resources, options),
      },
      baseUrl: new URL(BASE),
      pausable: {
        apps: [purchasing],
        connections: [],
        actions: [],
        roles: known,
      },
    });
    const reader: Principal = {
      kind: "person",
      id: admin.id,
      roles: ["admin"],
      attributes: {},
      via: "browser",
      client_id: null,
      connection: { kind: "session", id: admin.session },
    };
    expect(await reading.pauses(reader, randomUUID())).toMatchObject({
      can_change: false,
      apps: [{ name: "purchasing" }],
    });
    await expect(
      reading.setPaused(reader, randomUUID(), "app", "purchasing", true),
    ).rejects.toMatchObject({ status: 403 });
    expect(await held()).toEqual([]);
  });
});

describe("nobody else", () => {
  const all = [
    ["GET", ""],
    ["PUT", "app/purchasing"],
    ["DELETE", "app/purchasing"],
    // The same for a name that is not there: it is refused before it is looked up.
    ["PUT", "app/absent"],
  ] as const;

  it("reads or changes a pause: no credential, no admin, a service account or another origin", async () => {
    await ok(await send("PUT", "connection/shop_api"));
    const before = await held();
    for (const [method, path] of all) {
      expect((await send(method, path, {})).status).toBe(401);
      expect((await send(method, path, { cookie: viewer })).status).toBe(403);
      expect(
        (await send(method, path, { authorization: `Bearer ${key}` })).status,
      ).toBe(403);
    }
    for (const [method, path] of all.slice(1))
      expect(
        (
          await send(method, path, {
            cookie: admin.cookie,
            origin: "https://evil.example.com",
          })
        ).status,
      ).toBe(403);
    expect(await held()).toEqual(before);
  });

  const mb = (scopes: string[], lives = 3_600_000): Principal => ({
    kind: "person",
    id: admin.id,
    roles: ["admin"],
    attributes: {},
    via: "api",
    client_id: "mb-cli",
    scopes,
    connection: {
      kind: "oauth",
      id: "mb-cli",
      sessionId: admin.session,
      ...grantTimes(lives),
    },
  });
  const change = (principal: Principal, name = "purchasing") =>
    service.setPaused(principal, randomUUID(), "app", name, true);

  it("changes one through mb without access:write, and is told how to get it", async () => {
    for (const scopes of [["metrics:read"], ["metrics:read", "ops:write"]])
      for (const name of ["purchasing", "absent"])
        await expect(change(mb(scopes), name)).rejects.toMatchObject({
          status: 403,
          code: "access.scope_required",
          suggestion: expect.stringContaining(
            "mb login --scopes access:write",
          ) as string,
        });
    // A grant that lives longer than an hour is not one for changes.
    await expect(
      change(mb(["metrics:read", "access:write"], 7_200_000)),
    ).rejects.toMatchObject({ status: 403 });
    for (const principal of [
      { ...mb(["metrics:read", "access:write"]), via: "mcp" as const },
      { ...mb(["metrics:read", "access:write"]), client_id: "other" },
    ])
      await expect(change(principal)).rejects.toMatchObject({ status: 403 });
    expect(await held()).toEqual([]);
  });

  it("changes one while viewing as someone, also not in the database itself", async () => {
    const target = String(
      (
        await body(
          await from(built.app, "/api/v1/me", { headers: { cookie: viewer } }),
        )
      ).id,
    );
    const session = randomUUID();
    await migrator.query(
      "insert into session(id,user_id,token,expires_at,updated_at) values($1,$2,$1,now()+interval '10 minutes',now())",
      [session, target],
    );
    const pause = () =>
      pool.query(
        "select access_pause($1,$2,'web',null,$3,'app','purchasing',true,null)",
        [target, session, randomUUID()],
      );
    // The session is good until somebody views through it.
    await pause();
    expect(await held()).toHaveLength(1);
    await migrator.query("delete from paused");
    await migrator.query(
      "insert into access_impersonation(actor_person_id,target_person_id,actor_session_id,target_session_id,expires_at) values($1,$2,$3,$4,now()+interval '10 minutes')",
      [admin.id, target, admin.session, session],
    );
    await expect(pause()).rejects.toMatchObject({ code: "42501" });
    await expect(
      change({
        kind: "person",
        id: target,
        roles: ["viewer"],
        attributes: {},
        via: "browser",
        client_id: null,
        connection: { kind: "session", id: session },
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(await held()).toEqual([]);
  });
});

describe("the table", () => {
  it("refuses a name no file can have, a pause by nobody, one without a time and a bad reason", async () => {
    for (const reason of [
      "",
      " padded ",
      "x".repeat(201),
      "two\nlines",
      "a\u0085next line",
      "a\u2029paragraph",
      "turned \u2066round",
    ])
      await expect(
        migrator.query(
          "insert into paused(name,paused_by,reason) values('shop','x',$1)",
          [reason],
        ),
        JSON.stringify(reason),
      ).rejects.toMatchObject({
        code: "23514",
        constraint: "paused_reason_check",
      });
    for (const [values, constraint] of [
      ["('Shop','x',now())", "paused_name_check"],
      ["('1shop','x',now())", "paused_name_check"],
      ["('','x',now())", "paused_name_check"],
      [`('${"a".repeat(64)}','x',now())`, "paused_name_check"],
      ["('shop','',now())", "paused_by_check"],
      [`('shop','${"x".repeat(257)}',now())`, "paused_by_check"],
      ["('shop','x','infinity')", "paused_at_check"],
    ] as const)
      await expect(
        migrator.query(
          `insert into paused(name,paused_by,paused_at) values${values}`,
        ),
      ).rejects.toMatchObject({ code: "23514", constraint });
    await expect(
      migrator.query("insert into paused(name) values('shop')"),
    ).rejects.toMatchObject({ code: "23502" });
    await migrator.query(
      "insert into paused(name,paused_by) values('shop','x')",
    );
    // One name is paused once, whatever kind it is.
    await expect(
      migrator.query("insert into paused(name,paused_by) values('shop','y')"),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("is written by nobody who reads it, and its function takes nothing unsaid", async () => {
    for (const role of ["api_rw", "jobs_rw"] as const) {
      const reader = new pg.Client({ connectionString: roleUrl(role) });
      await reader.connect();
      try {
        await reader.query("select name from paused");
        // The jobs ask whether a name is paused, and read no person and no reason.
        const whole = reader.query("select paused_by,reason from paused");
        if (role === "api_rw") await whole;
        else await expect(whole).rejects.toMatchObject({ code: "42501" });
        for (const statement of [
          "insert into paused(name,paused_by) values('shop','x')",
          "update paused set paused_by='x'",
          "delete from paused",
          "truncate paused",
        ])
          await expect(reader.query(statement)).rejects.toMatchObject({
            code: "42501",
          });
      } finally {
        await reader.end();
      }
    }
    for (const [kind, name, hold, code] of [
      ["team", "purchasing", true, "23514"],
      [null, "purchasing", true, "23514"],
      ["app", "purchasing", null, "23514"],
      ["app", "Not a name", true, "23514"],
      ["app", null, true, "23502"],
    ] as const)
      await expect(
        pool.query("select access_pause($1,$2,'web',null,$3,$4,$5,$6,null)", [
          admin.id,
          admin.session,
          randomUUID(),
          kind,
          name,
          hold,
        ]),
      ).rejects.toMatchObject({ code });
    await expect(
      pool.query(
        "select access_pause($1,$2,'web',null,$3,'app','shop',true,null)",
        [admin.id, "no-session", randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await held()).toEqual([]);
  });
});
