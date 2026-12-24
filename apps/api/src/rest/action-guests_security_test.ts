import { randomInt, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { logger } from "../../test/log-sink.js";
import type { PolicyCerbos } from "../../test/policy-cerbos.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { anonymousMayReach } from "../access/anonymous.js";
import { createAuthorizer } from "../access/authorize.js";
import type {
  CatalogAction,
  PageCatalog,
  ProjectApp,
} from "../access/page-catalog.js";
import { createApp } from "../app.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createAuth } from "../auth/auth.js";
import { GUEST_COOKIE, guestKey, guestOf, newGuest } from "../auth/guest.js";
import { guestBindings } from "../db/delivery-configuration.js";
import { deployProjectConfiguration } from "../db/migrate.js";
import { createActionService } from "../services/actions.js";
import {
  createApps,
  guestActionsOf,
  guestAppsOf,
  guestTokenLimiter,
  servedApps,
} from "../services/apps.js";
import { deliveryDeclaration } from "../services/delivery-configuration.js";
import { createPageService } from "../services/pages.js";

// What a visitor of an open demo sends without a sign-in: one action, held to caps
// that no dropped cookie, other address or press at the same moment gets past.

const BASE = "http://localhost:3000";
const SECRET = "the-oauth-tests-keep-one-secret-so-their-jwks-key-decrypts";
const ORDERS = "https://orders.example.com";
const SEND = "app_starter_send_order";
const DAY_MS = 24 * 60 * 60 * 1000;

const orders: ProjectApp = {
  name: "app_starter",
  label: "Orders",
  owner: "owner@example.com",
  contract: "trial-1",
  origin: ORDERS,
  permissions: {
    see_orders: { label: "See orders", roles: ["viewer"], guests: true },
    edit_orders: {
      label: "Make orders",
      roles: ["buyer"],
      writes: true,
      guests: true,
    },
    receive_orders: { label: "Receive", roles: ["viewer"], writes: true },
  },
  screens: {
    orders: { label: "Orders", path: "/orders", permission: "see_orders" },
  },
  actions: [SEND, "receive_order", "limited", "about_row"],
};
const onApp = (
  name: string,
  permission: string,
  more: Partial<CatalogAction> = {},
): CatalogAction => ({
  name,
  label: name === SEND ? "Send order" : name,
  roles: [],
  fields: [
    { name: "supplier", type: "text", required: true, max: 100 },
    { name: "amount", type: "number", required: true, min: 0 },
  ],
  target: {
    app: "app_starter",
    operation: name === SEND ? "send_order" : name,
    label: "Orders",
    object: "purchase_order",
    permission,
    roles: orders.permissions[permission]?.roles ?? [],
    sensitive: false,
    digest: "a".repeat(64),
  },
  ...more,
});
const send = onApp(SEND, "edit_orders");
const actions: CatalogAction[] = [
  send,
  // On a permission that takes no guest.
  onApp("receive_order", "receive_orders"),
  // On one that does, and yet more than a key and its fields.
  onApp("limited", "edit_orders", {
    policy: "limited",
    decide_on: { fields: ["amount"] },
  }),
  onApp("about_row", "edit_orders", { entity: "products.sku" }),
  // Not in the app's own list.
  onApp("unlisted", "edit_orders"),
  {
    name: "note",
    label: "Note",
    roles: ["viewer"],
    fields: [],
    target: { records: "note" },
  },
];

const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);

const shipped = (file: string) =>
  readFileSync(
    new URL(
      `../../../cli/src/metrics_book/assets/demo_app/access/policies/${file}`,
      import.meta.url,
    ),
    "utf8",
  );
let cerbos: PolicyCerbos;

const catalogOf = (apps: ProjectApp[]): PageCatalog => ({
  shell: { groups: [], filters: [], exports: [], csv: true },
  placed_apps: [],
  pages: [],
  actions,
  record_types: [],
  connections: [],
  alert_rules: [],
  apps,
});
/** What the api writes as it starts: the bindings, and those of guests where it is open. */
const deploy = (open: boolean, apps = [orders]) => {
  const pages = catalogOf(apps);
  return deployProjectConfiguration(
    roleUrl("migrator"),
    pages,
    deliveryDeclaration("guests_test", pages, []),
    open ? guestBindings(pages) : [],
  );
};

function demo({
  open = true,
  apps = [orders],
  policies = true,
  perMinute = 6000,
}: {
  open?: boolean;
  apps?: ProjectApp[];
  policies?: boolean;
  perMinute?: number;
} = {}) {
  const authorizer = createAuthorizer(policies ? cerbos.url : cerbosUrl());
  const pages = catalogOf(apps);
  const catalog = { names: () => [], attributes: () => Promise.resolve(null) };
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    audit: signInAudit,
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    baseUrl: new URL(BASE),
    secret: SECRET,
    devSignIn: true,
    trustedProxies: ["127.0.0.1"],
    logger,
    access: { assignments: [], serviceAccounts: new Map(), apps: new Map() },
    providers: {},
    anonymous: open ? { version: 1, roles: ["viewer"] } : null,
    guestApps: guestAppsOf(servedApps(pages)),
    guestActions: guestActionsOf(servedApps(pages), pages.actions),
    readAnonymousDisk: () => Promise.resolve({ bavail: 500, blocks: 1000 }),
  });
  const guests = guestTokenLimiter(pool, perMinute);
  return createApp({
    pool,
    gitSha: "3b5aa24".padEnd(40, "0"),
    logger,
    auth,
    pages,
    apps: createApps({
      apps: servedApps(pages),
      authorizer,
      audit,
      pool,
      limiter: { take: () => Promise.resolve({ allowed: true }) },
      ...(open && { guests }),
      sign: (body) => auth.api.signAppToken({ body }),
    }),
    actionService: createActionService({
      assistants: "run_at_once",
      actions,
      apps: servedApps(pages),
      recordTypes: [],
      pool,
      logger,
      authorizer,
      catalog,
      audit,
      records: {} as Parameters<typeof createActionService>[0]["records"],
      limiter: { take: () => Promise.resolve({ allowed: true }) },
      ...(open && { guests }),
    }),
    pageService: createPageService({
      pages,
      pool,
      authorizer,
      audit,
      catalog,
      catalogService: {
        pageDescriptions: () =>
          Promise.resolve({ metrics: {}, dimensions: {} }),
      } as unknown as Parameters<typeof createPageService>[0]["catalogService"],
    }),
  });
}
type Demo = ReturnType<typeof demo>;

const freshAddress = () =>
  `10.${[0, 0, 0].map(() => String(randomInt(1, 255))).join(".")}`;
const guest = () => {
  const { id, cookie } = newGuest(guestKey(SECRET));
  return { id, cookie: cookie.split(";", 1)[0] ?? "" };
};
type Asked = {
  cookie?: string | undefined;
  address?: string;
  headers?: Record<string, string>;
};
const from = async (
  app: Demo,
  method: string,
  path: string,
  { cookie, address = freshAddress(), headers = {} }: Asked = {},
  body?: unknown,
) =>
  await app.request(
    path,
    {
      method,
      headers: {
        "x-forwarded-for": address,
        ...(method !== "GET" && {
          origin: BASE,
          "sec-fetch-site": "same-origin",
          "content-type": "application/json",
        }),
        ...(cookie !== undefined && { cookie }),
        ...headers,
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    },
    { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
  );
const order = (key = "PO-1041") => ({
  entity_key: key,
  fields: { supplier: "Nordic Knit", amount: 1200 },
  press_id: randomUUID(),
});
const press = (app: Demo, asked: Asked, body: unknown = order(), name = SEND) =>
  from(app, "POST", `/api/v1/actions/${name}`, asked, body);
const refusal = async (response: Response) => ({
  status: response.status,
  ...((await response.json()) as { error: string; message?: string }),
});
const queued = async (response: Response) => {
  expect(response.status).toBe(202);
  return ((await response.json()) as { send_id: string }).send_id;
};
const sends = async () =>
  (
    await migrator.query<{
      id: string;
      requested_by: string;
      status: string;
      reason: string | null;
      guest_address: string;
    }>(
      "select id,requested_by,status,reason,guest_address from action_send where requested_by_kind='anonymous' order by requested_at",
    )
  ).rows;
/** The sender's own functions, as its role calls them. */
const take = async (id: string) =>
  (
    await migrator.query<{ id: string | null }>(
      `select (public.action_send_take(p.id,p.connection,p.operation,p.body_digest,p.operation_digest,true)).id
         from action_send_pending p where p.id=$1`,
      [id],
    )
  ).rows[0]?.id ?? null;
const done = async (id: string) => {
  expect(await take(id)).toBe(id);
  await migrator.query(
    `select public.action_send_finish($1,'done',null,null,$2::jsonb)`,
    [
      id,
      JSON.stringify({
        calls: [
          {
            operation: "app_starter.send_order",
            status: 200,
            ms: 5,
            write: true,
            started: true,
          },
        ],
      }),
    ],
  );
};
/** Ends all that waits, as if the sender had been round. */
const endAll = () =>
  migrator.query(
    "update action_send set status='done',started_at=requested_at,finished_at=clock_timestamp() where status='pending'",
  );
const clear = async () => {
  await migrator.query(
    "delete from action_send_grant g using action_send s where s.id=g.send_id and s.requested_by_kind='anonymous'",
  );
  await migrator.query(
    "delete from action_send where requested_by_kind='anonymous'",
  );
  await migrator.query(
    "delete from query_rate where principal_kind='anonymous' and principal_id in ('action:guests','app_token:anonymous')",
  );
};
/** Rows of earlier sends, straight into the table: each a guest's, at a time. */
const earlier = async (
  count: number,
  ago: string,
  { who, address }: { who?: string; address?: string } = {},
) => {
  await migrator.query(
    `insert into action_send(action,connection,operation,entity_key,fields,requested_by,requested_by_kind,status,
        requested_at,started_at,finished_at,body_digest,operation_digest,required_datasets,press_id,guest_address)
      select $1,'app_starter','send_order','PO-1','{}',coalesce($2,'guest:'||gen_random_uuid()),'anonymous','done',
        at,at,at,encode(sha256(convert_to(jsonb_build_object('action',$1::text,'entity_key','PO-1','fields','{}'::jsonb)::text,'UTF8')),'hex'),
        repeat('a',64),'{}',gen_random_uuid(),coalesce($3,encode(sha256(convert_to(n::text,'UTF8')),'hex'))
      from generate_series(1,$4::int) n,lateral (select clock_timestamp()-$5::interval as at) t`,
    [SEND, who ?? null, address ?? null, count, ago],
  );
};

beforeAll(() => {
  cerbos = startCerbosPolicy(
    {},
    {
      "app_guest.yaml": shipped("app_guest.yaml"),
      "app_permission_guest.yaml": shipped("app_permission_guest.yaml"),
    },
  );
});
beforeEach(async () => {
  await clear();
  await deploy(true);
});
afterAll(async () => {
  cerbos.close();
  await clear();
  await migrator.query("delete from delivery_configuration");
  await migrator.query(
    "delete from audit_event where principal_kind='anonymous'",
  );
  await Promise.all([pool.end(), migrator.end(), auditPool.end()]);
});

describe("which action takes a guest", () => {
  it("is one on an operation whose permission says so, and is only a key and its fields", () => {
    expect([...guestActionsOf([orders], actions)]).toEqual([SEND]);
    const closed: ProjectApp = {
      ...orders,
      permissions: Object.fromEntries(
        Object.entries(orders.permissions).map(([name, each]) => [
          name,
          { ...each, guests: undefined },
        ]),
      ),
    };
    expect([...guestActionsOf([closed], actions)]).toEqual([]);
    expect(guestBindings(catalogOf([closed]))).toEqual([]);
    expect(guestBindings(catalogOf([orders]))).toEqual([
      `${SEND}/app_starter/send_order/${"a".repeat(64)}`,
    ]);
  });

  it("is reached by its exact name alone", () => {
    const [apps, taking] = [new Set(["app_starter"]), new Set([SEND])];
    const id = randomUUID();
    for (const [method, path, open] of [
      ["POST", `/api/v1/actions/${SEND}`, true],
      ["GET", `/api/v1/actions/${SEND}`, true],
      ["GET", `/api/v1/actions/sends/${id}`, true],
      ["DELETE", `/api/v1/actions/${SEND}`, false],
      ["POST", `/api/v1/actions/${SEND}/`, false],
      ["POST", "/api/v1/actions/receive_order", false],
      ["POST", `/api/v1/actions/sends/${id}`, false],
      ["POST", `/api/v1/actions/sends/${id}/continue`, false],
      ["GET", "/api/v1/actions/sends/PO-1", false],
      ["GET", "/api/v1/action-sends", false],
    ] as const) {
      expect(
        anonymousMayReach(method, path, apps, taking),
        `${method} ${path}`,
      ).toBe(open);
      for (const none of [undefined, new Set<string>()])
        expect(anonymousMayReach(method, path, apps, none), path).toBe(false);
    }
  });
});

describe("a press of a guest", () => {
  it("queues one send of the guest their cookie names, and keeps no address", async () => {
    const app = demo();
    const who = guest();
    const address = freshAddress();
    const response = await press(app, { cookie: who.cookie, address });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.getSetCookie()).toEqual([]);
    const id = await queued(response);
    const [row, ...others] = await sends();
    expect(others).toEqual([]);
    expect(row).toMatchObject({
      id,
      requested_by: `guest:${who.id}`,
      status: "pending",
    });
    expect(row?.guest_address).toMatch(/^[0-9a-f]{64}$/u);
    const { rows } = await migrator.query<{ all: string }>(
      `select row_to_json(s)::text||row_to_json(g)::text||(select string_agg(row_to_json(e)::text,'') from audit_event e
          where e.principal_id=s.requested_by) as all
        from action_send s join action_send_grant g on g.send_id=s.id where s.id=$1`,
      [id],
    );
    expect(rows[0]?.all).not.toContain(address);
    // The api may write it and never read it.
    await expect(
      pool.query("select guest_address from action_send"),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("tells the shell of the one action, and its dialog what it asks", async () => {
    const app = demo();
    const { cookie } = guest();
    const shell = (await (
      await from(app, "GET", "/api/v1/shell", { cookie })
    ).json()) as { sends?: unknown; apps: { actions: unknown[] }[] };
    expect(shell.apps[0]?.actions).toEqual([
      { name: SEND, label: "Send order", to: "Orders" },
    ]);
    expect(shell.sends ?? false).toBe(false);
    const limits = await from(
      app,
      "GET",
      `/api/v1/actions/${SEND}?entity_key=PO-1041`,
      { cookie },
    );
    expect(limits.status).toBe(200);
    expect(await limits.json()).toMatchObject({ allowed: true });
  });

  it("answers a repeat with the first send, also over every cap", async () => {
    const app = demo();
    const { cookie } = guest();
    const body = order();
    const id = await queued(await press(app, { cookie }, body));
    await earlier(500, "1 hour");
    const again = await press(app, { cookie }, body);
    expect(again.status).toBe(202);
    expect(await again.json()).toMatchObject({ send_id: id, repeated: true });
    expect(
      (
        await refusal(
          await press(
            app,
            { cookie },
            { ...body, fields: { supplier: "Nordic Knit", amount: 1 } },
          ),
        )
      ).error,
    ).toBe("actions.press_reused");
  });

  it("is refused without a cookie of ours, and sets none", async () => {
    const app = demo();
    const { cookie } = guest();
    const strange = newGuest(guestKey("another secret")).cookie.split(";")[0];
    const over = newGuest(guestKey(SECRET), Date.now() - DAY_MS).cookie.split(
      ";",
    )[0];
    for (const bad of [
      undefined,
      strange,
      over,
      `${cookie}x`,
      `${cookie}; ${cookie}`,
      `${GUEST_COOKIE}=${randomUUID()}`,
    ])
      for (const response of [
        await press(app, { cookie: bad }),
        await from(app, "GET", `/api/v1/actions/${SEND}`, { cookie: bad }),
        await from(
          app,
          "GET",
          `/api/v1/actions/sends/${randomUUID()}?app=app_starter`,
          { cookie: bad },
        ),
      ]) {
        expect(response.status, bad).toBe(401);
        expect(await response.text()).toBe('{"error":"unauthorized"}');
        expect(response.headers.getSetCookie()).toEqual([]);
      }
    expect(await sends()).toEqual([]);
  });

  it("is refused from another site's page, whatever cookie comes with it", async () => {
    const app = demo();
    const { cookie } = guest();
    for (const headers of [
      { origin: ORDERS },
      { origin: "https://elsewhere.example.com" },
      { origin: "null" },
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
    ] as Record<string, string>[])
      expect((await press(app, { cookie, headers })).status).toBe(403);
    expect(await sends()).toEqual([]);
  });

  it("runs no other action, whether or not there is one", async () => {
    const app = demo();
    const { cookie } = guest();
    for (const { name } of [...actions.slice(1), { name: "nothing" }]) {
      const response = await press(app, { cookie }, order(), name);
      expect(response.status, name).toBe(401);
      expect(await response.text()).toBe('{"error":"unauthorized"}');
    }
    for (const [method, path] of [
      ["GET", "/api/v1/action-sends"],
      ["POST", `/api/v1/actions/sends/${randomUUID()}/continue`],
    ] as const)
      expect(
        (
          await from(
            app,
            method,
            path,
            { cookie },
            method === "POST" ? {} : undefined,
          )
        ).status,
        path,
      ).toBe(401);
    expect(await sends()).toEqual([]);
  });

  it("takes an app's own id as the key and no text", async () => {
    const app = demo();
    const { cookie } = guest();
    for (const key of ["hello you", "<b>", "a".repeat(65), "-1"])
      expect((await press(app, { cookie }, order(key))).status, key).toBe(400);
    expect(await sends()).toEqual([]);
  });

  it("is refused by Cerbos where no policy for guests is deployed", async () => {
    const app = demo({ policies: false });
    expect(await refusal(await press(app, guest()))).toMatchObject({
      status: 404,
      error: "action_not_found",
    });
    expect(await sends()).toEqual([]);
  });

  it("comes in by no other function than the one with the caps", async () => {
    await expect(
      pool.query(
        `select public.action_send_enqueue($1,'app_starter','send_order','PO-1','{}','anonymous',$2,'{viewer}','api',null,null,
           $3,null,'[]',repeat('a',64),null,null,'{}',now(),null,null,$4,null,false,null)`,
        [SEND, `guest:${randomUUID()}`, randomUUID(), randomUUID()],
      ),
    ).rejects.toMatchObject({ constraint: "action_send_requester_check" });
    // And the table takes an anonymous send from nobody but a guest.
    for (const who of ["anonymous", "guest:", "guest:kim"])
      await expect(earlier(1, "1 hour", { who })).rejects.toMatchObject({
        constraint: "action_send_requester_check",
      });
  });
});

describe("where a guest's send stands", () => {
  const status = (
    app: Demo,
    id: string,
    cookie: string,
    query = "?app=app_starter",
  ) => from(app, "GET", `/api/v1/actions/sends/${id}${query}`, { cookie });

  it("is told to that guest for the app's page, and to no other guest", async () => {
    const app = demo();
    const [a, b] = [guest(), guest()];
    const id = await queued(await press(app, a));
    const waits = await status(app, id, a.cookie);
    expect(waits.headers.get("cache-control")).toBe("no-store");
    // The page was drawn for the shared visitor, and takes an answer for nobody else.
    expect(waits.headers.get("x-answered-for")).toMatch(
      /^anonymous:anonymous:/u,
    );
    expect(await waits.json()).toMatchObject({
      send_id: id,
      status: "pending",
    });
    await done(id);
    const ended = (await (await status(app, id, a.cookie)).json()) as object;
    expect(ended).toMatchObject({ status: "done", effect: "all" });
    for (const each of ["run", "steps", "continue_until", "waits"])
      expect(ended).not.toHaveProperty(each);
    const missing = await refusal(await status(app, randomUUID(), b.cookie));
    expect(missing).toMatchObject({ status: 404, error: "action_not_found" });
    expect(await refusal(await status(app, id, b.cookie))).toEqual(missing);
    // Without the app's name it is the web app's own answer, which says more.
    expect(await refusal(await status(app, id, a.cookie, ""))).toEqual(missing);
    expect((await status(app, id, a.cookie, "?app=payroll")).status).toBe(404);
  });

  it("is the same press of another guest's id only by its own cookie", async () => {
    const app = demo();
    const [a, b] = [guest(), guest()];
    const body = order();
    const first = await queued(await press(app, a, body));
    // The press's own id says nothing of whose it is.
    const second = await queued(await press(app, b, body));
    expect(second).not.toBe(first);
    expect((await sends()).map((each) => each.requested_by)).toEqual([
      `guest:${String(guestOf(guestKey(SECRET), a.cookie))}`,
      `guest:${b.id}`,
    ]);
  });
});

describe("the caps", () => {
  const codes = async (responses: Promise<Response>[]) => {
    const counted: Record<string, number> = {};
    for (const response of await Promise.all(responses)) {
      const code =
        response.status === 202 ? "queued" : (await refusal(response)).error;
      counted[code] = (counted[code] ?? 0) + 1;
    }
    return counted;
  };
  /** Straight to the database, where no slot or allowance of the api is in front. */
  const enqueue = (who: string, address: string) =>
    pool.query(
      "select public.action_send_enqueue_guest($1,$2,'{viewer}',$3,now(),$4,$5,'app_starter','send_order',repeat('a',64),'PO-1','{}','[]')",
      [who, address, randomUUID(), randomUUID(), SEND],
    );
  const digest = () =>
    [randomUUID(), randomUUID()].join("").replaceAll("-", "");
  const outcomes = async (all: Promise<unknown>[]) => {
    const counted: Record<string, number> = {};
    for (const each of await Promise.allSettled(all)) {
      const how =
        each.status === "fulfilled"
          ? "queued"
          : String((each.reason as { constraint?: string }).constraint);
      counted[how] = (counted[how] ?? 0) + 1;
    }
    return counted;
  };
  const FIFTY = Array.from({ length: 50 });

  it("lets one send of a guest wait, and says so", async () => {
    const app = demo();
    const who = guest();
    await queued(await press(app, who));
    expect(await refusal(await press(app, who))).toMatchObject({
      status: 429,
      error: "actions.guest_waiting",
      message: "Your last order is still being sent.",
    });
    await endAll();
    await queued(await press(app, who));
  });

  it("lets a guest send 5 a day, and says when to come back", async () => {
    const app = demo();
    const who = guest();
    await earlier(5, "23 hours", { who: `guest:${who.id}` });
    const refused = await press(app, who);
    expect(refused.headers.get("retry-after")).toBe("86400");
    expect(await refusal(refused)).toMatchObject({
      status: 429,
      error: "actions.guest_day",
      message: "That's 5 orders today. Come back tomorrow.",
    });
    await migrator.query(
      "update action_send set requested_at=requested_at-interval '2 hours',started_at=started_at-interval '2 hours',finished_at=finished_at-interval '2 hours'",
    );
    await queued(await press(app, who));
  });

  it("counts an address over all its guests, and an IPv6 network as one", async () => {
    const app = demo();
    const address = "2001:db8:1:2::1";
    await queued(await press(app, { ...guest(), address }));
    await endAll();
    const held = (await sends())[0]?.guest_address ?? "";
    await earlier(19, "59 minutes", { address: held });
    const other = "2001:db8:1:2:ffff::9";
    expect(
      await refusal(await press(app, { ...guest(), address: other })),
    ).toMatchObject({
      status: 429,
      error: "demo_busy",
      message: "The demo is busy. Try again later.",
    });
    await queued(await press(app, guest()));
  });

  it("holds the totals of all guests, wherever they come from", async () => {
    const app = demo();
    await earlier(500, "23 hours");
    expect(await refusal(await press(app, guest()))).toMatchObject({
      status: 429,
      error: "demo_busy",
      message: "The demo is busy. Try again later.",
    });
    const { rows } = await migrator.query(
      "select reason from audit_event where principal_kind='anonymous' and resource_id=$1 and decision='deny' order by id desc limit 1",
      [SEND],
    );
    // Which cap it was is for whoever reads the audit.
    expect(rows).toEqual([{ reason: "action_send_guests_day" }]);
  });

  it.each(["repeatable read", "serializable"])(
    "counts for no transaction under %s, whose count could be stale",
    async (level) => {
      const client = await pool.connect();
      try {
        await client.query(`begin isolation level ${level}`);
        await expect(
          client.query(
            "select public.action_send_enqueue_guest($1,$2,'{viewer}',$3,now(),$4,$5,'app_starter','send_order',repeat('a',64),'PO-1','{}','[]')",
            [randomUUID(), digest(), randomUUID(), randomUUID(), SEND],
          ),
        ).rejects.toMatchObject({ code: "25000" });
      } finally {
        await client.query("rollback");
        client.release();
      }
      expect(await sends()).toEqual([]);
    },
  );

  it("holds each when fifty press at the same moment", async () => {
    const who = randomUUID();
    expect(await outcomes(FIFTY.map(() => enqueue(who, digest())))).toEqual({
      queued: 1,
      action_send_guest_waiting: 49,
    });
    await clear();

    const address = digest();
    await earlier(18, "1 minute", { address });
    expect(
      await outcomes(FIFTY.map(() => enqueue(randomUUID(), address))),
    ).toEqual({ queued: 2, action_send_guest_address: 48 });
    await clear();

    expect(
      await outcomes(FIFTY.map(() => enqueue(randomUUID(), digest()))),
    ).toEqual({ queued: 20, action_send_guests_waiting: 30 });
    await clear();

    await earlier(490, "1 hour");
    expect(
      await outcomes(FIFTY.map(() => enqueue(randomUUID(), digest()))),
    ).toEqual({ queued: 10, action_send_guests_day: 40 });
  });

  it("counts what guests ask for together, whatever their cookies", async () => {
    const app = demo({ perMinute: 2 });
    const attempt = () => codes([1, 2, 3].map(() => press(app, guest())));
    const first = await attempt();
    // The minute the database counts in may turn once in between.
    const seen =
      first.demo_busy === 1 ? first : (await clear(), await attempt());
    expect(seen).toEqual({ queued: 2, demo_busy: 1 });
  });
});

describe("the take", () => {
  it("sends what a guest may still send", async () => {
    const id = await queued(await press(demo(), guest()));
    expect(await take(id)).toBe(id);
  });

  it.each([
    ["anonymous access is off", () => deploy(false)],
    [
      "the permission takes no guest any more",
      () =>
        deploy(true, [
          {
            ...orders,
            permissions: {
              ...orders.permissions,
              edit_orders: {
                label: "Make orders",
                roles: ["buyer"],
                writes: true,
              },
            },
          },
        ]),
    ],
    [
      "the app lists the action no more",
      () => deploy(true, [{ ...orders, actions: [] }]),
    ],
  ])("ends a send that waits once %s", async (_, change) => {
    const app = demo();
    const id = await queued(await press(app, guest()));
    await change();
    expect(await take(id)).toBeNull();
    expect(await sends()).toMatchObject([
      { status: "failed", reason: "access_changed" },
    ]);
    // An api that still runs with the old files queues no more either.
    expect(await refusal(await press(app, guest()))).toMatchObject({
      status: 404,
      error: "action_not_found",
    });
  });

  // An api from before guests writes its release without guest_actions, which keeps
  // what a later api wrote there.
  it("ends it once an older api has deployed another binding", async () => {
    const app = demo();
    const id = await queued(await press(app, guest()));
    const held = async () =>
      (
        await migrator.query<{ held: boolean }>(
          "select public.action_send_held($1) as held",
          [id],
        )
      ).rows[0]?.held;
    expect(await held()).toBe(true);
    await migrator.query(
      `insert into delivery_configuration(singleton,project_name,digest,action_bindings,channels)
        values(true,$1,$2,$3,'{}') on conflict(singleton) do update
        set digest=excluded.digest,action_bindings=excluded.action_bindings,channels=excluded.channels
        where delivery_configuration.project_name=excluded.project_name`,
      [
        "guests_test",
        "c".repeat(64),
        [`${SEND}/app_starter/send_order/${"b".repeat(64)}`],
      ],
    );
    // The guests' entry is still there, and is no longer the action's.
    const { rows } = await migrator.query(
      "select guest_actions from delivery_configuration",
    );
    expect(rows).toEqual([
      { guest_actions: guestBindings(catalogOf([orders])) },
    ]);
    expect(await held()).toBe(false);
    expect(await refusal(await press(app, guest()))).toMatchObject({
      status: 404,
      error: "action_not_found",
    });
    expect(await take(id)).toBeNull();
    expect(await sends()).toMatchObject([
      { status: "failed", reason: "access_changed" },
    ]);
  });

  it("ends it while the app is paused", async () => {
    const id = await queued(await press(demo(), guest()));
    await migrator.query(
      "insert into paused(name,paused_by,paused_at) values('app_starter','somebody',now())",
    );
    try {
      expect(await take(id)).toBeNull();
      expect(await sends()).toMatchObject([
        { status: "failed", reason: "paused" },
      ]);
    } finally {
      await migrator.query("delete from paused where name='app_starter'");
    }
  });

  it("never lets one wait for a wake, for steps or to be continued", async () => {
    const id = await queued(await press(demo(), guest()));
    for (const change of [
      "waits=1,started_at=requested_at,wakes_at=requested_at+interval '1 second',waits_until=requested_at+interval '1 minute'",
      "step_names='{A}',step_counts='{0}'",
      "action_entity='products.sku',required_datasets='{sales}'",
    ])
      await expect(
        migrator.query(`update action_send set ${change} where id=$1`, [id]),
        change,
      ).rejects.toMatchObject({ constraint: "action_send_guest_check" });
  });
});

describe("the cleanup of the day", () => {
  it("deletes what guests sent with its grant, before the audit rows, and nobody else's", async () => {
    const app = demo();
    const [ended, waits, young] = [
      await queued(await press(app, guest())),
      await queued(await press(app, guest())),
      await queued(await press(app, guest())),
    ];
    await done(ended);
    await done(young);
    const person = `${randomUUID()}-person`;
    const { rows: theirs } = await migrator.query<{ id: string }>(
      `select public.action_send_enqueue($1,'app_starter','send_order','PO-1','{}','person',$2,'{viewer}','web',null,null,
         $3,null,'[]',repeat('a',64),null,null,'{}',now(),'{}',null,$4,null,false,null) as id`,
      [SEND, person, randomUUID(), randomUUID()],
    );
    const kept = theirs[0]?.id;
    const day = "interval '25 hours'";
    const old = [ended, waits, kept];
    await migrator.query(
      `update action_send set requested_at=requested_at-${day},started_at=started_at-${day},finished_at=finished_at-${day} where id=any($1::uuid[])`,
      [old],
    );
    await migrator.query(
      `update audit_event e set at=e.at-${day} from action_send_grant g where g.audit_id=e.id and g.send_id=any($1::uuid[])`,
      [old],
    );
    const left = async () => {
      const { rows } = await migrator.query<{ id: string }>(
        `select s.id from action_send s join action_send_grant g on g.send_id=s.id join audit_event e on e.id=g.audit_id
           where s.id=any($1::uuid[])`,
        [[...old, young]],
      );
      return new Set(rows.map(({ id }) => id));
    };
    try {
      await migrator.query("select prune_anonymous_history()");
      // One that has not ended keeps its grant and its audit row, however old.
      expect(await left()).toEqual(new Set([waits, young, kept]));
      const { rows } = await migrator.query(
        "select 1 from action_send_result where send_id=$1",
        [ended],
      );
      expect(rows).toEqual([]);
      await endAll();
      await migrator.query("select prune_anonymous_history()");
      expect(await left()).toEqual(new Set([young, kept]));
    } finally {
      await migrator.query("delete from action_send_grant where send_id=$1", [
        kept,
      ]);
      await migrator.query("delete from action_send where id=$1", [kept]);
    }
  });
});

describe("with anonymous access off", () => {
  it("answers every action route as it did before there were guests", async () => {
    const app = demo({ open: false });
    const { cookie } = guest();
    for (const sent of [undefined, cookie])
      for (const response of [
        await press(app, { cookie: sent }),
        await from(app, "GET", `/api/v1/actions/${SEND}`, { cookie: sent }),
        await from(
          app,
          "GET",
          `/api/v1/actions/sends/${randomUUID()}?app=app_starter`,
          { cookie: sent },
        ),
      ]) {
        expect(response.status).toBe(401);
        expect(await response.text()).toBe('{"error":"unauthorized"}');
      }
    expect(await sends()).toEqual([]);
  });
});
