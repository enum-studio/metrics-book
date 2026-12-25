import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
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
import type { ProjectApp } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditEvent } from "../audit/audit-log.js";
import {
  API_KEY_RATE_LIMIT,
  apiKeyRuntime,
  isAppRead,
  isAppWork,
} from "../auth/api-keys.js";
import { createAppHolders } from "../services/app-holders.js";
import {
  appPeopleLimiter,
  appWorkLimiter,
  appWorkPool,
  createAppWork,
  MY_WORK_MAX,
  openAddress,
  UNNAMED,
} from "../services/app-work.js";
import { createApps } from "../services/apps.js";
import { sha256 } from "../services/audit-name.js";
import { createRateLimiter } from "../services/rate-limit.js";

// What waits for people in an app, and who an app can give it to
// (docs/specs/2026-12-23-apps-and-their-contracts.md, D9 and D10), on real
// Postgres and Cerbos through the routes: the app's own account and no other
// sets, ends and lists; a person sees a title and a count only of what is for
// them and what they may open; and no address leaves.

let account: Awaited<ReturnType<typeof withApiKeys>>;
let other: Awaited<ReturnType<typeof withApiKeys>>;
let key: string;
let otherKey: string;
let purchasing: ProjectApp;
let payroll: ProjectApp;
let built: Built;
let work: ReturnType<typeof createAppWork>;
/** Moves the clock of the kept list of holders. */
let ahead = 0;
const events: AuditEvent[] = [];

type Person = { cookie: string; id: string };

function served(
  over: {
    most?: number;
    perMinute?: number;
    apps?: ProjectApp[];
    mostHolders?: number;
    /** Its connections, where a test has them full. */
    own?: typeof pool;
  } = {},
): Built {
  const apps = over.apps ?? [purchasing, payroll];
  const audit = {
    record: (event: AuditEvent) => {
      events.push(event);
      return Promise.resolve();
    },
  };
  work = createAppWork({
    apps,
    authorizer,
    audit,
    pool: over.own ?? pool,
    holders: createAppHolders({
      pool: over.own ?? pool,
      authorizer,
      now: () => Date.now() + ahead,
      ...(over.mostHolders !== undefined && { most: over.mostHolders }),
    }),
    limiter: appWorkLimiter(pool, over.perMinute ?? 6000),
    peopleLimiter: appPeopleLimiter(pool),
    ...(over.most !== undefined && { most: over.most }),
  });
  return build([account.declared, other.declared], {}, logger, {
    apps: createApps({
      apps,
      authorizer,
      audit,
      pool,
      limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 60 }),
      sign: () => Promise.reject(new Error("No token is asked for here")),
    }),
    appWork: work,
  });
}

async function person(
  roles: string[],
  attributes: Record<string, string[]> = {},
  name?: string,
): Promise<Person> {
  const cookie = await signIn(built, roles, attributes);
  const me = await body(
    await from(built.app, "/api/v1/me", { headers: { cookie } }),
  );
  const id = String(me.id);
  if (name !== undefined)
    await migrator.query('update "user" set name = $2 where id = $1', [
      id,
      name,
    ]);
  return { cookie, id };
}

beforeAll(async () => {
  account = await withApiKeys({ roles: ["viewer"] });
  other = await withApiKeys({ roles: ["viewer"] });
  purchasing = {
    name: "purchasing",
    label: "Purchasing",
    owner: "supply@example.com",
    contract: "trial-1",
    origin: "https://purchasing.example.com",
    service_account: account.declared.name,
    permissions: {
      see_orders: { label: "See orders", roles: ["viewer", "buyer"] },
      edit_orders: { label: "Change orders", roles: ["buyer"], writes: true },
      see_cost: { label: "See cost", roles: ["finance_lead"] },
    },
    attributes: ["markets"],
    screens: {
      orders: { label: "Orders", path: "/orders", permission: "see_orders" },
      costs: { label: "Costs", path: "/costs", permission: "see_cost" },
    },
    opens: {
      order: { path: "/orders/{key}", permission: "see_orders" },
      find: { path: "/find?q={key}", permission: "see_orders" },
      home: { path: "/", permission: "see_orders" },
      cost: { path: "/costs/{key}", permission: "see_cost" },
    },
    work: {
      order_to_approve: { label: "Orders to approve", screen: "orders" },
      order_late: { label: "Late orders", screen: "orders" },
      cost_to_check: { label: "Costs to check", screen: "costs" },
    },
  };
  payroll = {
    name: "payroll",
    label: "Payroll",
    owner: "people@example.com",
    contract: "trial-1",
    origin: "https://payroll.example.com",
    service_account: other.declared.name,
    permissions: { see_pay: { label: "See pay", roles: ["payroll"] } },
    screens: { pay: { label: "Pay", path: "/pay", permission: "see_pay" } },
    opens: { slip: { path: "/pay/{key}", permission: "see_pay" } },
    work: { slip_to_check: { label: "Slips to check", screen: "pay" } },
  };
  built = served();
  await built.sync();
  ({ key } = await account.make());
  ({ key: otherKey } = await other.make());
}, 240_000);

const emptied = () =>
  migrator.query("delete from app_work where app in ('purchasing','payroll')");
beforeEach(async () => {
  await emptied();
  events.length = 0;
  // Nobody kept from an earlier test.
  ahead += 61_000;
  built = served();
});
afterAll(emptied);

const EVERY_BUYER = {
  for: { permission: "edit_orders" } as Record<string, unknown>,
  title: "PO-1042 to Example Supplier",
  open: { name: "order", key: "PO-1042" } as Record<string, unknown>,
};
const at = (id: string, kind = "order_to_approve", app = "purchasing") =>
  `/api/v1/apps/${app}/work/${kind}/${encodeURIComponent(id)}`;
const byKey = (credential = key) => ({ authorization: `Bearer ${credential}` });
const set = (
  id: string,
  sent: unknown = EVERY_BUYER,
  headers: Record<string, string> = byKey(),
  path = at(id),
  target = built,
) =>
  from(target.app, path, {
    method: "PUT",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(sent),
  });
const end = (id: string, headers: Record<string, string> = byKey()) =>
  from(built.app, at(id), { method: "DELETE", headers });
const people = (
  permission = "edit_orders",
  headers: Record<string, string> = byKey(),
  target = built,
) =>
  from(target.app, `/api/v1/apps/purchasing/people?permission=${permission}`, {
    headers,
  });

type Mine = {
  items: { title: string; link: string; screen: string; app: string }[];
  counts: { app: string; screen: string; count: number }[];
};
async function mine(who: Person, target = built): Promise<Mine> {
  const response = await from(target.app, "/api/v1/me/work", {
    headers: { cookie: who.cookie },
  });
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(text) as Mine;
}
const titles = async (who: Person) =>
  (await mine(who)).items.map(({ title }) => title);
const ok = async (response: Response) => {
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(text) as Record<string, unknown>;
};
const refused = async (response: Response) => {
  const answer = await body(response);
  return [response.status, answer.error, answer.field];
};
const NOTHING: Mine = { items: [], counts: [] };

describe("what waits for a person", () => {
  it("is in the list and the count of everyone who holds the permission, with the way to it", async () => {
    const buyer = await person(["buyer"]);
    expect(
      await ok(await set("PO-1042", { ...EVERY_BUYER, due: "2027-01-04" })),
    ).toEqual({
      app: "purchasing",
      work: "order_to_approve",
      key: "PO-1042",
      waiting: true,
    });
    expect(await mine(buyer)).toEqual({
      items: [
        {
          app: "purchasing",
          app_label: "Purchasing",
          work: "order_to_approve",
          label: "Orders to approve",
          screen: "orders",
          title: "PO-1042 to Example Supplier",
          due: "2027-01-04",
          open: { name: "order", key: "PO-1042" },
          link: "/apps/purchasing/orders/PO-1042",
        },
      ],
      counts: [{ app: "purchasing", screen: "orders", count: 1 }],
    });
  });

  it("is hidden, title and count alike, from who lacks the permission, what it opens or its screen", async () => {
    const viewer = await person(["viewer"]);
    const buyer = await person(["buyer"]);
    const finance = await person(["finance_lead"]);
    const both = await person(["buyer", "finance_lead"]);
    await ok(await set("held-by-buyers"));
    expect(await mine(viewer)).toEqual(NOTHING);
    await emptied();

    // For a buyer, but it opens what only finance may see.
    await ok(
      await set("opens-cost", {
        ...EVERY_BUYER,
        open: { name: "cost", key: "1" },
      }),
    );
    expect(await mine(buyer)).toEqual(NOTHING);
    expect((await mine(both)).items).toHaveLength(1);
    await emptied();

    // For a buyer, but its work stands on a screen only finance may see.
    await ok(
      await set("on-costs", EVERY_BUYER, byKey(), at("1", "cost_to_check")),
    );
    expect(await mine(buyer)).toEqual(NOTHING);
    expect((await mine(both)).counts).toEqual([
      { app: "purchasing", screen: "costs", count: 1 },
    ]);
    await emptied();

    // By name, to people who may not open what it opens.
    await ok(
      await set("named", { ...EVERY_BUYER, for: { people: [finance.id] } }),
    );
    expect(await mine(finance)).toEqual(NOTHING);
    expect(await mine(buyer)).toEqual(NOTHING);
  });

  it("reaches only those whose assigned values match every name of where", async () => {
    const danish = await person(["buyer"], { markets: ["DK", "SE"] });
    const german = await person(["buyer"], { markets: ["DE"] });
    const nowhere = await person(["buyer"]);
    // Has a value under a name the app's file does not list.
    const elsewhere = await person(["buyer"], { regions: ["DK"] });
    await ok(
      await set("dk", {
        ...EVERY_BUYER,
        for: { permission: "edit_orders", where: { markets: ["DK", "NO"] } },
      }),
    );
    expect((await mine(danish)).counts).toEqual([
      { app: "purchasing", screen: "orders", count: 1 },
    ]);
    for (const who of [german, nowhere, elsewhere])
      expect(await mine(who)).toEqual(NOTHING);
    // The file stops listing the name: then nobody is known to match.
    const narrower = served({ apps: [{ ...purchasing, attributes: [] }] });
    expect(await mine(danish, narrower)).toEqual(NOTHING);
  });

  it("reaches the people named and nobody else, and never says whether one exists", async () => {
    const one = await person(["buyer"]);
    const two = await person(["buyer"]);
    const real = await set("a", { ...EVERY_BUYER, for: { people: [one.id] } });
    const unknown = await set("a", {
      ...EVERY_BUYER,
      for: { people: ["nobody-has-this-id"] },
    });
    expect(unknown.status).toBe(real.status);
    expect(await unknown.text()).toBe(await real.text());
    expect(await mine(one)).toEqual(NOTHING);
    await ok(await set("a", { ...EVERY_BUYER, for: { people: [one.id] } }));
    expect((await mine(one)).items).toHaveLength(1);
    expect(await mine(two)).toEqual(NOTHING);
  });

  it("is there for who joins after it was set, and gone for who lost the role", async () => {
    await ok(await set("PO-1"));
    const joined = await person(["buyer"]);
    expect((await mine(joined)).items).toHaveLength(1);
    await migrator.query(
      "update access_assignment set roles='{viewer}' where accepted_user_id=$1",
      [joined.id],
    );
    expect(await mine(joined)).toEqual(NOTHING);
  });

  it("is updated by a second set of its key, ended once, and ended again with the same answer", async () => {
    const buyer = await person(["buyer"]);
    await ok(await set("PO-1"));
    await ok(await set("PO-1", { ...EVERY_BUYER, title: "PO-1, changed" }));
    expect(await titles(buyer)).toEqual(["PO-1, changed"]);
    const first = await end("PO-1");
    const again = await end("PO-1");
    expect([first.status, await first.text()]).toEqual([
      again.status,
      await again.text(),
    ]);
    const never = await ok(await end("never-set"));
    expect(never).toEqual({
      app: "purchasing",
      work: "order_to_approve",
      key: "never-set",
      waiting: false,
    });
    expect(await mine(buyer)).toEqual(NOTHING);
    await ok(await set("PO-1"));
    expect((await mine(buyer)).items).toHaveLength(1);
  });

  it("answers 200 of a longer list and counts them all, the earliest due first", async () => {
    const buyer = await person(["buyer"]);
    await migrator.query(
      `insert into app_work(app,work,key,for_permission,title,open_name)
        select 'purchasing',case when n%2=0 then 'order_to_approve' else 'order_late' end,n::text,'edit_orders','Order '||n,'home'
          from generate_series(1,$1::int) n`,
      [MY_WORK_MAX + 5],
    );
    await ok(await set("due", { ...EVERY_BUYER, due: "2027-01-04" }));
    const found = await mine(buyer);
    expect(found.items).toHaveLength(MY_WORK_MAX);
    expect(found.items[0]?.title).toBe(EVERY_BUYER.title);
    expect(found.items[1]?.link).toBe("/apps/purchasing");
    expect(found.counts).toEqual([
      { app: "purchasing", screen: "orders", count: MY_WORK_MAX + 6 },
    ]);
  });

  it("is read by a person's own browser alone, and recorded", async () => {
    const buyer = await person(["buyer"]);
    events.length = 0;
    await mine(buyer);
    expect(
      events.map(({ principal, action, resource, status }) => [
        principal.id,
        action,
        resource.kind,
        status,
      ]),
    ).toEqual([[buyer.id, "view", "app_work", "ok"]]);
    expect(
      (await from(built.app, "/api/v1/me/work", { headers: byKey() })).status,
    ).toBe(403);
    expect((await from(built.app, "/api/v1/me/work")).status).toBe(401);
    const session: Principal = {
      kind: "person",
      id: buyer.id,
      roles: ["buyer"],
      attributes: {},
      via: "browser",
      client_id: null,
      connection: { kind: "session", id: "s1" },
    };
    const refusals: Principal[] = [
      {
        ...session,
        impersonation: {
          id: randomUUID(),
          actor_person_id: "admin",
          actor_session_id: "s2",
          expires_at: new Date().toISOString(),
        },
      },
      { ...session, via: "mcp" },
      { ...session, via: "api", client_id: "mb-cli" },
      { ...session, kind: "anonymous", id: "anonymous" },
    ];
    for (const principal of refusals)
      await expect(work.mine(principal, randomUUID())).rejects.toMatchObject({
        status: 403,
      });
  });
});

describe("the app's own account", () => {
  it("alone sets, ends and lists: not another account, not on another app, not a person", async () => {
    const admin = await person(["admin", "buyer"]);
    await ok(await set("PO-1"));
    const inBrowser = { cookie: admin.cookie, origin: BASE };
    const attempts = (headers: Record<string, string>) => [
      set("PO-1", { ...EVERY_BUYER, title: "Taken over" }, headers),
      end("PO-1", headers),
      people("edit_orders", headers),
    ];
    for (const response of await Promise.all(attempts(byKey(otherKey))))
      expect(await refused(response)).toEqual([404, "app_not_found", "app"]);
    for (const response of await Promise.all(attempts(inBrowser)))
      expect((await refused(response)).slice(0, 2)).toEqual([403, "forbidden"]);
    for (const response of await Promise.all(attempts({})))
      expect(response.status).toBe(401);
    // The account of one app on another, and on none.
    for (const app of ["payroll", "nothing"])
      expect(
        await refused(
          await set("1", EVERY_BUYER, byKey(), at("1", "slip_to_check", app)),
        ),
      ).toEqual([404, "app_not_found", "app"]);
    expect(await titles(admin)).toEqual([EVERY_BUYER.title]);
  });

  it("is nobody where the app's file names no account", async () => {
    const unnamed = { ...purchasing };
    delete unnamed.service_account;
    const target = served({ apps: [unnamed] });
    expect(
      await refused(await set("1", EVERY_BUYER, byKey(), at("1"), target)),
    ).toEqual([404, "app_not_found", "app"]);
    expect((await people("edit_orders", byKey(), target)).status).toBe(404);
  });

  it("names only what the app's file has, and sends plain text", async () => {
    const cases: [unknown, string][] = [
      [{ ...EVERY_BUYER, for: { permission: "nobody" } }, "for.permission"],
      [{ ...EVERY_BUYER, for: { permission: "toString" } }, "for.permission"],
      [
        {
          ...EVERY_BUYER,
          for: { permission: "edit_orders", where: { regions: ["DK"] } },
        },
        "for.where",
      ],
      [{ ...EVERY_BUYER, open: { name: "elsewhere" } }, "open.name"],
      [{ ...EVERY_BUYER, open: { name: "order" } }, "open.key"],
      [{ ...EVERY_BUYER, open: { name: "order", key: ".." } }, "open.key"],
      [
        { ...EVERY_BUYER, open: { name: "order", key: "%2e%2e/x" } },
        "open.key",
      ],
    ];
    for (const [sent, field] of cases)
      expect(await refused(await set("1", sent)), field).toEqual([
        400,
        "invalid_body",
        field,
      ]);
    expect(
      await refused(await set("1", EVERY_BUYER, byKey(), at("1", "gone"))),
    ).toEqual([400, "invalid_body", "work"]);
    const shapes: unknown[] = [
      { ...EVERY_BUYER, title: "" },
      { ...EVERY_BUYER, title: "x".repeat(141) },
      { ...EVERY_BUYER, title: "two\nlines" },
      { ...EVERY_BUYER, title: "turned \u202e round" },
      { ...EVERY_BUYER, title: "See https://example.com/pay" },
      { ...EVERY_BUYER, title: "Pay at WWW.example.com" },
      { ...EVERY_BUYER, for: { people: [] } },
      {
        ...EVERY_BUYER,
        for: { people: Array.from({ length: 51 }, () => randomUUID()) },
      },
      { ...EVERY_BUYER, for: { people: ["a"], permission: "edit_orders" } },
      { ...EVERY_BUYER, for: { people: ["a"], where: { markets: ["DK"] } } },
      {
        ...EVERY_BUYER,
        for: { permission: "edit_orders", where: { markets: [] } },
      },
      { ...EVERY_BUYER, open: { name: "order", url: "https://example.com" } },
      { ...EVERY_BUYER, due: "2027-02-30" },
      { ...EVERY_BUYER, link: "https://example.com" },
    ];
    for (const sent of shapes)
      expect((await set("1", sent)).status, JSON.stringify(sent)).toBe(400);
    expect((await set("x".repeat(201))).status).toBe(400);
    const linked = await body(
      await set("1", { ...EVERY_BUYER, title: "See www.example.com" }),
    );
    expect(linked).toMatchObject({ field: "title" });
    expect(linked.rule).toMatch(/out of the title\. .* open names\.$/u);
    // The database holds the same line for a caller that is not this route.
    await expect(
      pool.query(
        "select app_work_set('purchasing','order_to_approve','1',array['x'],null,'{}','ftp://example.com','order','1',null,10)",
      ),
    ).rejects.toMatchObject({ constraint: "app_work_title_check" });
    const where = (values: number) => ({
      ...EVERY_BUYER,
      for: {
        permission: "edit_orders",
        where: {
          markets: Array.from({ length: values }, (_, value) =>
            String(value).padStart(96, "x"),
          ),
        },
      },
    });
    expect(await refused(await set("1", where(21)))).toEqual([
      400,
      "invalid_body",
      "for.where",
    ]);
    expect(
      (await migrator.query("select 1 from app_work where app='purchasing'"))
        .rowCount,
    ).toBe(0);
  });

  it("holds the open pieces of an app to the limit, two at once included", async () => {
    built = served({ most: 2 });
    await ok(await set("1"));
    const answers = await Promise.all(["2", "3", "4"].map((id) => set(id)));
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409, 409]);
    const full = answers.find(({ status }) => status === 409);
    if (full === undefined) throw new Error("none was refused");
    expect((await refused(full)).slice(0, 2)).toEqual([409, "app_work_limit"]);
    // One that is open is still updated, and an ended one makes room.
    await ok(await set("1", { ...EVERY_BUYER, title: "Changed" }));
    await ok(await end("1"));
    await ok(await set("5"));
  });

  it("is held to its own count of calls, refused ones too, and the first refusal is recorded", async () => {
    built = served({ perMinute: 2 });
    await migrator.query("delete from query_rate where principal_id=$1", [
      `app_work:${account.declared.name}`,
    ]);
    const statuses: number[] = [];
    // Two windows at most, so four calls hold at least one refusal's pair.
    for (let call = 0; call < 6; call += 1)
      statuses.push(
        (await set("1", EVERY_BUYER, byKey(), at("1", "gone"))).status,
      );
    expect(statuses).toContain(429);
    const limited = events.filter(({ status }) => status === "rate_limited");
    expect(limited.length).toBeLessThan(
      statuses.filter((status) => status === 429).length + 1,
    );
    expect(limited.length).toBeGreaterThan(0);
    // The people have a count of their own.
    expect((await people()).status).toBe(200);
  });

  it("counts a call that is refused for its shape, before its shape is looked at", async () => {
    built = served({ perMinute: 2 });
    await migrator.query("delete from query_rate where principal_id=$1", [
      `app_work:${account.declared.name}`,
    ]);
    const malformed = [
      () => set("1", { title: 7 }),
      () => set("x".repeat(201)),
      () =>
        from(built.app, at("1"), {
          method: "PUT",
          headers: { "content-type": "application/json", ...byKey() },
          body: "{",
        }),
      () => end("x".repeat(201)),
    ];
    const statuses: number[] = [];
    // Two windows at most, so eight calls hold at least four refusals for the count.
    for (const call of [...malformed, ...malformed])
      statuses.push((await call()).status);
    expect(new Set(statuses)).toEqual(new Set([400, 429]));
    expect(statuses.filter((status) => status === 400).length).toBeLessThan(5);
  });

  it("is refused clearly when its own few connections are taken, and nothing else waits for them", async () => {
    const own = appWorkPool(roleUrl("api_rw"));
    own.maxWaiting = 1;
    const holding = await Promise.all([1, 2, 3].map(() => own.connect()));
    try {
      built = served({ own });
      const [waits, full] = await Promise.all([set("1"), set("2")]);
      for (const each of [waits, full]) {
        expect(each.headers.get("retry-after")).toBe("5");
        expect(await body(each)).toMatchObject({
          error: "unavailable",
          message: expect.stringContaining(
            "Too many calls about apps' work",
          ) as string,
        });
      }
      // A person's other requests go on.
      const buyer = await person(["buyer"]);
      expect(buyer.id).not.toBe("");
    } finally {
      for (const each of holding) each.release();
      await own.end();
    }
  });

  it("spends none of its key's count for other requests, and only on these routes", async () => {
    const spent = async () =>
      (
        await migrator.query<{ spent: number }>(
          `select coalesce(sum(count),0)::int as spent from query_rate
            where principal_id in (select 'api_key:'||id from service_account_api_key where account=$1)`,
          [account.declared.name],
        )
      ).rows[0]?.spent;
    const before = await spent();
    await ok(await set("PO/1"));
    await ok(await end("PO/1"));
    await ok(await people());
    expect(await spent()).toBe(before);
    expect(API_KEY_RATE_LIMIT.limit).toBe(120);
    for (const [method, path] of [
      ["POST", "/api/v1/apps/purchasing/work/a/1"],
      ["GET", "/api/v1/apps/purchasing/work/a/1"],
      ["PUT", "/api/v1/apps/purchasing/work/a/1/2"],
      ["GET", "/api/v1/apps/purchasing/people/1"],
      ["GET", "/api/v1/me/work"],
      ["POST", "/api/v1/apps/purchasing/token"],
    ] as const)
      expect(isAppWork(method, path), `${method} ${path}`).toBe(false);
  });

  it("has a ceiling of its own at the key, and raises none of the reads'", () => {
    const set = "/api/v1/apps/purchasing/work/a/1";
    expect(isAppWork("PUT", set)).toBe(true);
    expect(isAppRead("PUT", set)).toBe(false);
    expect(isAppWork("POST", "/api/v1/apps/purchasing/reads/open")).toBe(false);
    const runtime = apiKeyRuntime(pool);
    expect(runtime.appReads.perMinute).toBe(12_000);
    expect(runtime.appWork.perMinute).toBe(6_000);
  });

  it("is in the log for every set, end and read of the people, without the key or a name nobody declared", async () => {
    await ok(await set("PO-1042"));
    await ok(await end("PO-1042"));
    await ok(await people());
    await people("someone@example.com");
    const text = JSON.stringify(events);
    expect(text).not.toContain("PO-1042");
    expect(text).not.toContain("someone@example.com");
    expect(
      events.map(({ principal, action, resource, decision, status }) => [
        principal.id,
        action,
        resource.id,
        decision,
        status,
      ]),
    ).toEqual(
      [
        ["set_app_work", "allow", "decided"],
        ["set_app_work", "allow", "ok"],
        ["end_app_work", "allow", "decided"],
        ["end_app_work", "allow", "ok"],
        ["list_app_people", "allow", "decided"],
        ["list_app_people", "allow", "ok"],
        ["list_app_people", "deny", "invalid_body"],
      ].map(([action, ...rest]) => [
        account.declared.name,
        action,
        "purchasing",
        ...rest,
      ]),
    );
    expect(JSON.parse(events[0]?.reason ?? "{}")).toEqual({
      work: "order_to_approve",
      key: sha256("PO-1042"),
    });
  });

  it("takes what ended over 30 days ago away with a later set", async () => {
    await ok(await set("old"));
    await ok(await set("recent"));
    await ok(await end("old"));
    await ok(await end("recent"));
    await migrator.query(
      "update app_work set ended_at=now()-interval '31 days' where key='old'",
    );
    await ok(await set("new"));
    const { rows } = await migrator.query<{ key: string }>(
      "select key from app_work where app='purchasing' order by key",
    );
    expect(rows.map((row) => row.key)).toEqual(["new", "recent"]);
  });
});

describe("an app's people", () => {
  type People = {
    people: { id: string; name: string; permissions: string[] }[];
    complete: boolean;
  };
  const list = async (permission?: string, target = built) => {
    const response = await people(permission, byKey(), target);
    const text = await response.text();
    expect(response.status, text).toBe(200);
    return { text, answer: JSON.parse(text) as People };
  };

  it("are those who hold the permission, by id, name and what they hold, and never an address", async () => {
    const ada = await person(["buyer", "finance_lead"], {}, "Ada Example");
    const nameless = await person(["buyer"], {}, "");
    // Some sign-ins give the address as the name.
    const addressed = await person(["buyer"], {}, "someone@example.com");
    const viewer = await person(["viewer"], {}, "Vera Example");
    const outsider = await person(["payroll"], {}, "Olaf Example");
    const suspended = await person(["buyer"], {}, "Sam Example");
    await migrator.query(
      `update "user" set banned = true, ban_reason = 'Test suspension' where id = $1`,
      [suspended.id],
    );
    ahead += 61_000;
    const { text, answer } = await list();
    const found = (who: Person) =>
      answer.people.find(({ id }) => id === who.id);
    expect(found(ada)).toEqual({
      id: ada.id,
      name: "Ada Example",
      permissions: ["edit_orders", "see_cost", "see_orders"],
    });
    for (const who of [nameless, addressed])
      expect(found(who)).toEqual({
        id: who.id,
        name: UNNAMED,
        permissions: ["edit_orders", "see_orders"],
      });
    for (const who of [viewer, outsider, suspended])
      expect(found(who)).toBeUndefined();
    // On the raw body: no field of it holds an address.
    expect(text).not.toContain("@");
    expect(text).not.toMatch(/email/iu);
    for (const each of answer.people)
      expect(Object.keys(each).sort()).toEqual(["id", "name", "permissions"]);
    const { text: seers, answer: all } = await list("see_orders");
    expect(seers).not.toContain("@");
    expect(all.people.some(({ id }) => id === viewer.id)).toBe(true);
    expect(all.people.some(({ id }) => id === outsider.id)).toBe(false);
  });

  it("lose someone within a minute of the role being taken away", async () => {
    const buyer = await person(["buyer"], {}, "Bo Example");
    const has = async () =>
      (await list()).answer.people.some(({ id }) => id === buyer.id);
    expect(await has()).toBe(true);
    await migrator.query(
      "update access_assignment set roles='{viewer}' where accepted_user_id=$1",
      [buyer.id],
    );
    ahead += 61_000;
    expect(await has()).toBe(false);
  });

  it("are refused for a permission the file does not have, and say when some were not looked at", async () => {
    expect(await refused(await people("toString"))).toEqual([
      400,
      "invalid_body",
      "permission",
    ]);
    await person(["buyer"], {}, "One Example");
    await person(["buyer"], {}, "Two Example");
    // Only buyers have a role this file names, so the one person asked about is a buyer.
    const buyersOnly = {
      ...purchasing,
      permissions: {
        edit_orders: { label: "Change orders", roles: ["buyer"], writes: true },
      },
    };
    const { answer } = await list(
      "edit_orders",
      served({ mostHolders: 1, apps: [buyersOnly] }),
    );
    expect(answer.complete).toBe(false);
    expect(answer.people).toHaveLength(1);
  });

  it("are a 503 and never a shorter list while Cerbos cannot answer, which is not kept", async () => {
    let failing = true;
    const holders = createAppHolders({
      pool,
      authorizer: {
        ...authorizer,
        authorize: (...asked) =>
          failing
            ? Promise.reject(new Error("no answer"))
            : authorizer.authorize(...asked),
      },
    });
    await person(["buyer"]);
    await expect(holders(purchasing)).rejects.toMatchObject({ status: 503 });
    failing = false;
    expect((await holders(purchasing)).holders.length).toBeGreaterThan(0);
  });
});

it("writes a key into the address so that it stays in the app's path", () => {
  const link = (name: string, id?: string) => openAddress(purchasing, name, id);
  expect(link("order", "PO 1/2")).toBe("/apps/purchasing/orders/PO%201%2F2");
  expect(link("order", "50% (new)!")).toBe(
    "/apps/purchasing/orders/50%25%20%28new%29%21",
  );
  expect(link("find", "../a&b=c")).toBe(
    "/apps/purchasing/find?q=..%2Fa%26b%3Dc",
  );
  expect(link("home", "ignored")).toBe("/apps/purchasing");
  for (const id of [
    ".",
    "..",
    "a/../b",
    "a/%2e%2e/b",
    "a/%252e%252e/b",
    "a//b",
    "/a",
    "a/",
    "a\\b",
    "%5cb",
  ])
    expect(link("order", id), id).toBeNull();
  expect(link("order")).toBeNull();
  expect(link("constructor", "1")).toBeNull();
});

describe("a paused app", () => {
  const pause = (name: string) =>
    migrator.query("insert into paused(name,paused_by) values($1,'operator')", [
      name,
    ]);
  const resume = () =>
    migrator.query("delete from paused where name in ('purchasing','payroll')");
  afterEach(resume);

  it("shows and counts nothing that waits, keeps it, and lists it again after", async () => {
    const buyer = await person(["buyer", "payroll"]);
    await ok(await set("PO-1"));
    await ok(
      await set(
        "slip",
        {
          for: { permission: "see_pay" },
          title: "A slip",
          open: { name: "slip", key: "1" },
        },
        byKey(otherKey),
        at("slip", "slip_to_check", "payroll"),
      ),
    );
    await pause("purchasing");
    // The other app's work stays.
    expect(await mine(buyer)).toMatchObject({
      items: [{ app: "payroll" }],
      counts: [{ app: "payroll", count: 1 }],
    });
    await resume();
    expect((await mine(buyer)).counts).toHaveLength(2);
  });

  it("is refused through its account at every route, and changes nothing", async () => {
    await ok(await set("PO-1"));
    await pause("purchasing");
    events.length = 0;
    for (const response of [
      await set("PO-2"),
      await end("PO-1"),
      await people(),
    ]) {
      // The app's server is told that it is paused, and not by whom.
      expect(await body(response.clone())).toMatchObject({
        message: "Purchasing is paused.",
      });
      expect(await refused(response)).toEqual([409, "apps.paused", "name"]);
    }
    expect(events.map(({ decision, status }) => [decision, status])).toEqual(
      Array.from({ length: 3 }, () => ["deny", "apps.paused"]),
    );
    // Another app's account learns nothing of it.
    for (const response of [
      await set("PO-3", EVERY_BUYER, byKey(otherKey)),
      await people("edit_orders", byKey(otherKey)),
    ])
      expect((await refused(response)).slice(0, 2)).toEqual([
        404,
        "app_not_found",
      ]);
    const { rows } = await migrator.query(
      "select key,ended_at from app_work where app='purchasing'",
    );
    expect(rows).toEqual([{ key: "PO-1", ended_at: null }]);
  });
});
