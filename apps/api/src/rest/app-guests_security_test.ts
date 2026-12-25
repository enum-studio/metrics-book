import { randomInt, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createLocalJWKSet, decodeJwt, type JSONWebKeySet } from "jose";
import pg from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import {
  grantAccess,
  resetAccessFixtures,
} from "../../test/database-grants.js";
import { logger } from "../../test/log-sink.js";
import type { PolicyCerbos } from "../../test/policy-cerbos.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import {
  type AnonymousAccess,
  anonymousMayReach,
} from "../access/anonymous.js";
import { createAuthorizer } from "../access/authorize.js";
import type { PageCatalog, ProjectApp } from "../access/page-catalog.js";
import type { AssignmentRule } from "../access/project-access.js";
import { createApp, type AppDeps } from "../app.js";
import { type AuditEvent, createAuditLog } from "../audit/audit-log.js";
import { appTokenVerifier } from "../auth/app-token.js";
import { createAuth, type AuthDeps, sessionCookieName } from "../auth/auth.js";
import {
  GUEST_COOKIE,
  GUEST_SECONDS,
  guestKey,
  guestOf,
  newGuest,
} from "../auth/guest.js";
import {
  CONTENT_SECURITY_POLICY,
  shellPolicy,
} from "../http/security-headers.js";
import {
  createApps,
  guestAppsOf,
  guestTokenLimiter,
  servedApps,
} from "../services/apps.js";
import { GENERATION_HEADER } from "../services/answer-version.js";
import { clockDays } from "../services/clock-days.js";
import { createPageService } from "../services/pages.js";
import { createPreferences } from "../services/preferences.js";

// An open demo's visitor in an app that takes guests: who gets a token without a
// sign-in, what it says, and that every other door answers as it did before.

const BASE = "http://localhost:3000";
// The other tests' own, so the signing key they stored decrypts.
const SECRET = "the-oauth-tests-keep-one-secret-so-their-jwks-key-decrypts";
const DOMAIN = `app-guests-${randomUUID()}.example.com`;
const ORDERS = "https://orders.example.com";

/** The demo's own app file, with every contract beside it that no guest may get. */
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
    see_cost: { label: "See what suppliers charge", roles: ["viewer"] },
  },
  attributes: ["markets"],
  screens: {
    orders: { label: "Orders", path: "/orders", permission: "see_orders" },
    costs: { label: "Costs", path: "/costs", permission: "see_cost" },
  },
  opens: { order: { path: "/orders/{key}", permission: "see_orders" } },
  reads: {
    stock: {
      permission: "see_orders",
      metrics: [{ metric: "units", dataset: "stock" }],
    },
  },
  provides: {
    on_order: {
      path: "/provides/on_order",
      permission: "see_orders",
      columns: { units: { type: "integer", label: "On order" } },
    },
  },
  views: {
    open_orders: { path: "/views/open-orders", permission: "see_orders" },
  },
  records: ["product_note"],
  links: ["products/overview"],
  work: { order_to_receive: { label: "Orders to receive", screen: "orders" } },
};
/** Beside it, an app that takes none. */
const payroll: ProjectApp = {
  name: "payroll",
  label: "Payroll",
  owner: "people@example.com",
  contract: "trial-1",
  origin: "https://payroll.example.com",
  permissions: { see_pay: { label: "See pay", roles: ["viewer"] } },
  screens: { pay: { label: "Pay", path: "/pay", permission: "see_pay" } },
};
const withoutGuests = (app: ProjectApp): ProjectApp => ({
  ...app,
  permissions: Object.fromEntries(
    Object.entries(app.permissions).map(([name, permission]) => [
      name,
      { ...permission, guests: undefined },
    ]),
  ),
});

const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);

/** The policies the demo's sample ships, beside those every project has. */
const shipped = (file: string) =>
  readFileSync(
    new URL(
      `../../../cli/src/metrics_book/assets/demo_app/access/policies/${file}`,
      import.meta.url,
    ),
    "utf8",
  );
let cerbos: PolicyCerbos;

type Settings = {
  /** Without it, access is closed: ALLOW_ANONYMOUS_ACCESS is not 1. */
  anonymous?: AnonymousAccess | null;
  apps?: ProjectApp[];
  /** Cerbos with the guest policies, or without. */
  policies?: boolean;
  perMinute?: number;
  budget?: AuthDeps["anonymousReadBudget"];
  recorded?: AuditEvent[];
  over?: Partial<Parameters<typeof createApps>[0]>;
};
function demo({
  anonymous = { version: 1, roles: ["viewer"] },
  apps = [orders, payroll],
  policies = true,
  perMinute,
  budget,
  recorded,
  over = {},
}: Settings = {}) {
  const asked: { kind: string; version: string | undefined; who: string }[] =
    [];
  const decider = createAuthorizer(policies ? cerbos.url : cerbosUrl());
  const authorizer = {
    hasAdminPermission: decider.hasAdminPermission.bind(decider),
    authorize: ((principal, action, resources, options) => {
      for (const { kind, policyVersion } of resources)
        asked.push({ kind, version: policyVersion, who: principal.id });
      return decider.authorize(principal, action, resources, options);
    }) as typeof decider.authorize,
  };
  const pages: PageCatalog = {
    shell: {
      groups: [{ name: "Purchasing", pages: [] }],
      filters: [],
      exports: [],
      csv: true,
    },
    placed_apps: [
      [{ app: "app_starter", screen: "orders" }, { app: "payroll" }],
    ],
    pages: [],
    actions: [],
    record_types: [],
    connections: [],
    alert_rules: [],
    apps,
  };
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
    anonymous,
    guestApps: guestAppsOf(servedApps(pages)),
    ...(budget !== undefined && { anonymousReadBudget: budget }),
    readAnonymousDisk: () => Promise.resolve({ bavail: 500, blocks: 1000 }),
  });
  const log =
    recorded === undefined
      ? audit
      : {
          record: (event: AuditEvent) => {
            recorded.push(event);
            return Promise.resolve();
          },
        };
  const deps: AppDeps = {
    pool,
    gitSha: "3b5aa24".padEnd(40, "0"),
    logger,
    auth,
    pages,
    apps: createApps({
      apps: servedApps(pages),
      authorizer,
      audit: log,
      pool,
      limiter: { take: () => Promise.resolve({ allowed: true }) },
      ...(anonymous !== null && {
        guests: guestTokenLimiter(pool, perMinute),
      }),
      sign: (body) => auth.api.signAppToken({ body }),
      ...over,
    }),
    preferences: createPreferences({ pool, authorizer, audit }),
    pageService: createPageService({
      pages,
      pool,
      authorizer,
      audit,
      // A day that stands still, so that an answer can be written out.
      days: clockDays(() => new Date("2026-12-24T12:00:00Z")),
      catalog: { names: () => [], attributes: () => Promise.resolve(null) },
      catalogService: {
        pageDescriptions: () =>
          Promise.resolve({ metrics: {}, dimensions: {} }),
      } as unknown as Parameters<typeof createPageService>[0]["catalogService"],
    }),
    spa: {
      index: new TextEncoder().encode("<!doctype html><html></html>"),
      assets: new Map(),
    },
  };
  return { app: createApp(deps), auth, asked };
}
type Demo = ReturnType<typeof demo>;

const freshAddress = () =>
  `10.${[0, 0, 0].map(() => String(randomInt(1, 255))).join(".")}`;
/** One request, from an address nobody else has unless one is given. */
const from = async (
  { app }: Demo,
  path: string,
  init: RequestInit = {},
  address = freshAddress(),
) => {
  const headers = new Headers(init.headers);
  headers.set("x-forwarded-for", address);
  return await app.request(
    path,
    { ...init, headers },
    { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
  );
};
const ask = (
  target: Demo,
  {
    cookie,
    name = "app_starter",
    headers = {},
    address,
    ...over
  }: {
    cookie?: string;
    name?: string;
    headers?: Record<string, string>;
    address?: string;
    person?: string;
    origin?: string;
    visit?: string;
    part?: string;
  } = {},
) =>
  from(
    target,
    `/api/v1/apps/${name}/token`,
    {
      method: "POST",
      headers: {
        origin: BASE,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
        ...(cookie !== undefined && { cookie }),
        ...headers,
      },
      body: JSON.stringify({
        person: "anonymous",
        origin: ORDERS,
        visit: randomUUID(),
        ...over,
      }),
    },
    address,
  );
const tokenOf = async (response: Response) => {
  expect(response.status).toBe(200);
  return ((await response.json()) as { token: string }).token;
};
/** The guest cookie an answer sets, as a browser sends it back; undefined without one. */
const given = (response: Response) =>
  response.headers
    .getSetCookie()
    .find((each) => each.startsWith(`${GUEST_COOKIE}=`))
    ?.split(";")[0];

/** The same where the answer must set one. */
const cookieOf = (response: Response): string => {
  const cookie = given(response);
  if (cookie === undefined) throw new Error("The answer sets no guest cookie");
  return cookie;
};

/** The pair a browser sends of a cookie that was set. */
const pairOf = (set: string) => set.split(";", 1)[0] ?? "";

/** An answer whole, but for what differs between any two. */
const whole = async (response: Response) => {
  return {
    status: response.status,
    // The generation is the catalog's digest: another app file, another digest.
    headers: Object.fromEntries(
      [...response.headers].filter(
        ([name]) =>
          ![
            "date",
            "x-request-id",
            "server-timing",
            GENERATION_HEADER,
          ].includes(name),
      ),
    ) as Partial<Record<string, string>>,
    body: await response.text(),
  };
};

const people: AssignmentRule[] = [];
async function signIn(target: Demo, roles: string[]) {
  const email = `${randomUUID()}@${DOMAIN}`;
  people.push({ email, provider: "dev", roles });
  await grantAccess(people);
  const signedIn = await from(target, "/api/auth/dev/sign-in", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
  expect(signedIn.status).toBe(200);
  const cookie = signedIn.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
  const me = (await (
    await from(target, "/api/v1/me", { headers: { cookie } })
  ).json()) as { id: string };
  return { cookie, id: me.id };
}
/** The guests' counts are the database's, so each test starts its own. */
const forgetCount = () =>
  migrator.query(
    "delete from query_rate where principal_kind='anonymous' and principal_id in ('app_token:anonymous','app_refused:anonymous')",
  );
/** The minute the database counts in: it can turn while the asks are made. */
const minute = async () =>
  (
    await migrator.query<{ at: string }>(
      "select date_trunc('minute',now())::text as at",
    )
  ).rows[0]?.at;

beforeAll(() => {
  cerbos = startCerbosPolicy(
    {},
    {
      "app_guest.yaml": shipped("app_guest.yaml"),
      "app_permission_guest.yaml": shipped("app_permission_guest.yaml"),
    },
  );
});
beforeEach(forgetCount);
afterAll(async () => {
  cerbos.close();
  await forgetCount();
  await resetAccessFixtures();
  await migrator.query(
    "delete from audit_event where principal_kind='anonymous' and resource_kind='app'",
  );
  await migrator.query('delete from "user" where email like $1', [
    `%@${DOMAIN}`,
  ]);
  await Promise.all([pool.end(), migrator.end(), auditPool.end()]);
});

describe("the guest cookie", () => {
  const key = guestKey(SECRET);
  const now = Date.parse("2027-01-04T09:00:00Z");
  const { id, cookie } = newGuest(key, now);
  const sent = pairOf(cookie);
  const value = sent.slice(GUEST_COOKIE.length + 1);

  it("is a random id that only this browser and this host hold, for a day", () => {
    expect(id).toMatch(/^[0-9a-f-]{36}$/u);
    expect(newGuest(key, now).id).not.toBe(id);
    expect(cookie.split("; ").slice(1)).toEqual([
      "Path=/",
      `Max-Age=${String(24 * 60 * 60)}`,
      "HttpOnly",
      "Secure",
      "SameSite=Strict",
    ]);
    expect(sent.startsWith("__Host-mb_guest=")).toBe(true);
    expect(guestOf(key, sent, now)).toBe(id);
    expect(guestOf(key, `a=1; ${sent}; b=2`, now)).toBe(id);
  });

  it("is over a day after it was made, to the second", () => {
    const over = now + GUEST_SECONDS * 1000;
    expect(guestOf(key, sent, over - 1)).toBe(id);
    expect(guestOf(key, sent, over)).toBeUndefined();
  });

  it("has a key of its own", () => {
    // Another secret's, and the secret itself: neither is the key.
    expect(guestOf(guestKey(`${SECRET}x`), sent, now)).toBeUndefined();
    expect(guestOf(Buffer.from(SECRET), sent, now)).toBeUndefined();
  });

  it("is nobody's when it was forged, altered, doubled or written in another way", () => {
    const [guest = "", expires = "", mac = ""] = value.split(".");
    const other = pairOf(newGuest(key, now).cookie);
    // The last letter of 43 holds two bits that decode to nothing.
    const letters =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const last = letters.indexOf(mac.slice(-1));
    const twin = `${mac.slice(0, -1)}${letters.charAt((last & ~3) | ((last + 1) & 3))}`;
    expect(Buffer.from(twin, "base64url")).toEqual(
      Buffer.from(mac, "base64url"),
    );
    const as = (text: string) => `${GUEST_COOKIE}=${text}`;
    for (const header of [
      undefined,
      "",
      as(""),
      as(guest),
      as(`${guest}.${expires}`),
      as(`${guest}.${expires}.`),
      as(`${randomUUID()}.${expires}.${mac}`),
      as(`${guest}.${String(Number(expires) + 1)}.${mac}`),
      as(`${guest}.${expires}.${"A".repeat(43)}`),
      as(`${guest}.${expires}.${twin}`),
      as(`${guest}.${expires}.${mac}=`),
      as(`${guest.toUpperCase()}.${expires}.${mac}`),
      as(`${guest}.0${expires}.${mac}`),
      as(`"${value}"`),
      as(encodeURIComponent(value).replaceAll("-", "%2D")),
      as(`${value}.`),
      as(` ${value}`),
      `\u00a0${sent}`,
      `x${sent}`,
      sent.toLowerCase(),
      // Nothing says which of two is the browser's own, the same one twice included.
      `${sent}; ${other}`,
      `${sent}; ${sent}`,
      `${sent}; ${as("")}`,
    ])
      expect(guestOf(key, header, now), String(header)).toBeUndefined();
  });
});

describe("the token a guest gets", () => {
  it("says guest, names no person and holds what is open to guests alone", async () => {
    const target = demo();
    const visit = randomUUID();
    const response = await ask(target, { visit });
    expect(response.headers.get("cache-control")).toBe("no-store");
    const cookie = cookieOf(response);
    const id = guestOf(guestKey(SECRET), cookie);
    expect(response.headers.getSetCookie()).toEqual([
      `${cookie}; Path=/; Max-Age=86400; HttpOnly; Secure; SameSite=Strict`,
    ]);
    const { iat = 0, exp, jti, ...claims } = decodeJwt(await tokenOf(response));
    expect(claims).toEqual({
      iss: BASE,
      aud: ORDERS,
      contract: "trial-1",
      use: "guest",
      sub: `guest:${String(id)}`,
      email: "",
      name: "Guest",
      permissions: ["edit_orders", "see_orders"],
      attributes: {},
      visit,
    });
    expect(exp).toBe(iat + 60);
    expect(jti).toBeDefined();
  });

  it("keeps the guest of a good cookie and makes a new one for any other", async () => {
    const target = demo();
    const first = await ask(target);
    const cookie = cookieOf(first);
    const sub = decodeJwt(await tokenOf(first)).sub;
    const again = await ask(target, { cookie });
    expect(again.headers.getSetCookie()).toEqual([]);
    expect(decodeJwt(await tokenOf(again)).sub).toBe(sub);
    const over = pairOf(
      newGuest(guestKey(SECRET), Date.now() - GUEST_SECONDS * 1000).cookie,
    );
    const forged = pairOf(newGuest(guestKey("another secret")).cookie);
    for (const bad of [
      over,
      forged,
      `${cookie}x`,
      `${cookie}; ${cookie}`,
      `${GUEST_COOKIE}=guest`,
    ]) {
      const answer = await ask(target, { cookie: bad });
      const fresh = given(answer);
      expect(fresh, bad).toBeDefined();
      expect(fresh).not.toBe(cookie);
      const next = decodeJwt(await tokenOf(answer)).sub;
      expect(next).toBe(`guest:${String(guestOf(guestKey(SECRET), fresh))}`);
      expect(next).not.toBe(sub);
    }
  });

  it("is refused by this API's own reads", async () => {
    const target = demo();
    const token = await tokenOf(await ask(target));
    const keys = createLocalJWKSet(
      (await (await from(target, "/api/auth/jwks")).json()) as JSONWebKeySet,
    );
    const verify = appTokenVerifier(new URL(BASE), () => Promise.resolve(keys));
    expect(
      await verify(token, { origin: ORDERS, contract: "trial-1" }),
    ).toBeNull();
    // It is no access token either.
    for (const path of ["/api/v1/me", "/api/v1/shell"])
      expect(
        (
          await from(target, path, {
            headers: { authorization: `Bearer ${token}` },
          })
        ).status,
        path,
      ).toBe(401);
  });

  it("is given for no part, view, other app, other person or other origin", async () => {
    const target = demo();
    for (const part of ["on_order", "open_orders", "nothing"]) {
      const response = await ask(target, { part });
      expect(response.status, part).toBe(404);
      expect(given(response)).toBeUndefined();
    }
    const changed = await ask(target, { person: "somebody" });
    expect(changed.status).toBe(409);
    expect(given(changed)).toBeUndefined();
    for (const headers of [
      { origin: ORDERS },
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
    ] as Record<string, string>[]) {
      const response = await ask(target, { headers });
      expect(response.status).toBe(403);
      expect(given(response)).toBeUndefined();
    }
    // An app without guests answers as one that is not there, which is as always.
    for (const name of ["payroll", "nothing"]) {
      const response = await ask(target, { name });
      expect(response.status, name).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
    }
  });

  it("never makes a guest of a person, whatever cookie comes with their session", async () => {
    const target = demo();
    const cookie = cookieOf(await ask(target));
    const buyer = await signIn(target, ["buyer"]);
    const response = await ask(target, {
      cookie: `${buyer.cookie}; ${cookie}`,
      person: buyer.id,
    });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(decodeJwt(await tokenOf(response))).toMatchObject({
      use: "app",
      sub: buyer.id,
      permissions: ["edit_orders"],
    });
    // The page still says it was drawn for the visitor: the person is not signed for.
    expect((await ask(target, { cookie: buyer.cookie })).status).toBe(409);
    // A session that is over is a dead credential, and no guest.
    const dead = await ask(target, {
      cookie: `${sessionCookieName(target.auth)}=gone; ${cookie}`,
    });
    expect(dead.status).toBe(401);
    expect(given(dead)).toBeUndefined();
  });
});

describe("what a visitor is shown", () => {
  const html = (target: Demo, path: string, cookie?: string) =>
    from(target, path, {
      headers: { accept: "text/html", ...(cookie && { cookie }) },
    });

  it("lists the app with its open screens and no other contract of its file", async () => {
    const shell = (await (
      await from(demo(), "/api/v1/shell")
    ).json()) as Record<string, unknown> & { apps: Record<string, unknown>[] };
    expect(shell.groups).toMatchObject([
      {
        name: "Purchasing",
        pages: [{ app: "app_starter", screen: "orders", label: "Orders" }],
      },
    ]);
    const [{ version, ...app } = {}, ...others] = shell.apps;
    expect(others).toEqual([]);
    expect(version).toMatch(/^[0-9a-f]{16}$/u);
    expect(app).toEqual({
      name: "app_starter",
      label: "Orders",
      origin: ORDERS,
      guest: true,
      screens: [
        { name: "orders", label: "Orders", icon: null, path: "/orders" },
      ],
      permissions: ["edit_orders", "see_orders"],
      labels: { see_orders: "See orders", edit_orders: "Make orders" },
      actions: [],
      reads: [],
      records: [],
      pages: [],
      opens: {},
    });
  });

  it("frames the app in the same page for every visitor, with nobody's id in it", async () => {
    const target = demo();
    const cookie = cookieOf(await ask(target));
    for (const path of ["/", "/apps/app_starter/orders/PO-1001"]) {
      const plain = await whole(await html(target, path));
      expect(plain.status, path).toBe(200);
      expect(plain.headers["content-security-policy"], path).toBe(
        shellPolicy([ORDERS]),
      );
      expect(plain.headers["cache-control"], path).toBe("public, max-age=60");
      expect(plain.headers["set-cookie"]).toBeUndefined();
      // A cache may keep it, so a guest's own page is the same to the byte.
      expect(await whole(await html(target, path, cookie))).toEqual(plain);
    }
    expect((await html(target, "/apps/payroll/pay")).status).toBe(302);
  });

  it("waits for a Cerbos that hangs once in ten seconds, and lets no cache keep the page", async () => {
    let asked = 0;
    let answer: (allowed: boolean[] | Error) => void = () => undefined;
    const target = demo({
      over: {
        authorizer: {
          hasAdminPermission: () => Promise.resolve(false),
          authorize: () => {
            asked += 1;
            return new Promise((resolve, reject) => {
              answer = (allowed) => {
                if (allowed instanceof Error) reject(allowed);
                else resolve(allowed);
              };
            });
          },
        },
      },
    });
    const pages = () =>
      Promise.all(
        ["/", "/catalog", "/apps/app_starter/orders", "/"].map((path) =>
          html(target, path),
        ),
      );
    const each = async (found: Promise<Response[]>) =>
      (await found).map(({ status, headers }) => [
        status,
        headers.get("cache-control"),
        headers.get("content-security-policy"),
      ]);
    const undecided = Array(4).fill([200, "no-store", CONTENT_SECURITY_POLICY]);
    const decided = Array(4).fill([
      200,
      "public, max-age=60",
      shellPolicy([ORDERS]),
    ]);
    const began = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(began);
    try {
      // All that open while nobody has answered wait for the one question.
      const first = pages();
      await vi.waitFor(() => {
        expect(asked).toBe(1);
      });
      answer(new Error("Cerbos hangs"));
      expect(await each(first)).toEqual(undecided);
      // Nor does the failure make the next page ask, for as long as it is kept.
      clock.mockReturnValue(began + 9_999);
      expect(await each(pages())).toEqual(undecided);
      expect(asked).toBe(1);
      clock.mockReturnValue(began + 10_000);
      const second = pages();
      await vi.waitFor(() => {
        expect(asked).toBe(2);
      });
      // The app, and the two permissions open to guests.
      answer([true, true, true]);
      expect(await each(second)).toEqual(decided);
      clock.mockReturnValue(began + 19_999);
      expect(await each(pages())).toEqual(decided);
      expect(asked).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("asks Cerbos with the guest policies, for the one shared visitor", async () => {
    const target = demo();
    await tokenOf(await ask(target));
    const apps = target.asked.filter(({ kind }) => kind.startsWith("app"));
    expect(apps.length).toBeGreaterThan(0);
    expect(new Set(apps.map(({ version }) => version))).toEqual(
      new Set(["guest"]),
    );
    expect(new Set(apps.map(({ who }) => who))).toEqual(new Set(["anonymous"]));
  });

  it("opens nothing where no policy of that version is deployed", async () => {
    const target = demo({ policies: false });
    const refused = await ask(target);
    expect(refused.status).toBe(404);
    expect(given(refused)).toBeUndefined();
    const shell = (await (await from(target, "/api/v1/shell")).json()) as {
      apps?: unknown[];
    };
    expect(shell.apps ?? []).toEqual([]);
    expect(
      (await html(target, "/")).headers.get("content-security-policy"),
    ).toBe(CONTENT_SECURITY_POLICY);
  });
});

describe("every other door", () => {
  /** The routes this touches, and one that it does not. */
  const REQUESTS: [string, (target: Demo) => Promise<Response>][] = [
    ["the token", (target) => ask(target, { visit: VISIT })],
    [
      "a screen of the app",
      (target) =>
        from(target, "/apps/app_starter/orders", {
          headers: { accept: "text/html" },
        }),
    ],
    [
      "home",
      (target) => from(target, "/", { headers: { accept: "text/html" } }),
    ],
    ["the shell", (target) => from(target, "/api/v1/shell")],
    ["the account", (target) => from(target, "/api/v1/me")],
  ];
  const VISIT = randomUUID();

  it("answers as before with anonymous access off, or without a permission open to guests", async () => {
    const plain = [withoutGuests(orders), payroll];
    for (const [says, request] of REQUESTS) {
      // Closed: the word in the file changes nothing.
      const closed = await whole(
        await request(demo({ anonymous: null, apps: plain })),
      );
      expect(
        await whole(await request(demo({ anonymous: null }))),
        says,
      ).toEqual(closed);
      expect([401, 302], says).toContain(closed.status);
      // Open, without the word: the same whether or not the policies are there.
      const open = await whole(await request(demo({ apps: plain })));
      expect(
        await whole(await request(demo({ apps: plain, policies: false }))),
        says,
      ).toEqual(open);
      expect(open.body, says).not.toContain("app_starter");
      expect(open.headers["content-security-policy"], says).not.toContain(
        ORDERS,
      );
    }
    const target = demo({ apps: plain });
    const token = await ask(target);
    expect(token.status).toBe(401);
    expect(await token.text()).toBe('{"error":"unauthorized"}');
    const screen = await from(target, "/apps/app_starter/orders", {
      headers: { accept: "text/html" },
    });
    expect(screen.status).toBe(302);
    expect(screen.headers.get("location")).toBe(
      "/sign-in?return=%2Fapps%2Fapp_starter%2Forders",
    );
    // Nothing more is asked of Cerbos for a project whose apps take no guest.
    await from(target, "/api/v1/shell");
    expect(target.asked.filter(({ kind }) => kind.startsWith("app"))).toEqual(
      [],
    );
  });

  it("answers with the very bytes and headers it had before there were guests", async () => {
    const always = {
      "content-security-policy": CONTENT_SECURITY_POLICY,
      "referrer-policy": "strict-origin-when-cross-origin",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
    };
    const json = {
      ...always,
      "cache-control": "no-store",
      "content-type": "application/json",
      vary: "Accept-Encoding",
    };
    const refused = {
      status: 401,
      headers: json,
      body: '{"error":"unauthorized"}',
    };
    const signIn = (path: string) => ({
      status: 302,
      headers: { ...always, location: `/sign-in?return=${path}` },
      body: "",
    });
    const visitor = {
      ...json,
      "x-answered-for": "anonymous:anonymous:<version>",
    };
    // Read off this api as it was, and not made by the code under test.
    const before = {
      closed: {
        "the token": refused,
        "a screen of the app": signIn("%2Fapps%2Fapp_starter%2Forders"),
        home: signIn("%2F"),
        "the shell": refused,
        "the account": refused,
      },
      open: {
        "the token": refused,
        "a screen of the app": signIn("%2Fapps%2Fapp_starter%2Forders"),
        home: {
          status: 200,
          headers: {
            ...always,
            "cache-control": "public, max-age=60",
            "content-type": "text/html; charset=utf-8",
            "cross-origin-opener-policy": "same-origin",
            vary: "Accept-Encoding",
          },
          body: "<!doctype html><html></html>",
        },
        "the shell": {
          status: 200,
          headers: visitor,
          body: '{"days":{"today":"2026-12-24","through":"2026-12-23"},"groups":[],"guides":[],"guide_jobs":[],"filters":[],"exports":[],"csv":true,"ui":{"enabled":true,"sections":{"off":[]},"links":{}}}',
        },
        "the account": {
          status: 200,
          headers: visitor,
          body: '{"kind":"anonymous","id":"anonymous","email":"","name":"Public demo","theme":"system","may_admin":false,"may_open_secrets":false,"access_version":"<version>"}',
        },
      },
    };
    const answers = async (settings: Settings) => {
      const found: Record<string, unknown> = {};
      for (const [says, request] of REQUESTS)
        // The version is a digest of what the visitor may see.
        found[says] = JSON.parse(
          JSON.stringify(await whole(await request(demo(settings)))).replaceAll(
            /(?<![0-9a-f])[0-9a-f]{16}(?![0-9a-f])/gu,
            "<version>",
          ),
        );
      return found;
    };
    // The word in the file changes nothing while access is off.
    for (const apps of [
      [orders, payroll],
      [withoutGuests(orders), payroll],
    ])
      expect(await answers({ anonymous: null, apps })).toEqual(before.closed);
    expect(await answers({ apps: [withoutGuests(orders), payroll] })).toEqual(
      before.open,
    );
  });

  it("answers a person the same with guests on, but for the app's own version", async () => {
    const closed = demo({ anonymous: null, apps: [withoutGuests(orders)] });
    const buyer = await signIn(closed, ["buyer", "viewer"]);
    const shellOf = async (target: Demo) => {
      const answer = (await (
        await from(target, "/api/v1/shell", {
          headers: { cookie: buyer.cookie },
        })
      ).json()) as { apps: { version: string }[] };
      return {
        ...answer,
        apps: answer.apps.map((app) => ({ ...app, version: null })),
      };
    };
    const shell = await shellOf(closed);
    expect(shell.apps).toHaveLength(1);
    expect(shell.apps[0]).not.toHaveProperty("guest");
    const open = demo({ apps: [orders] });
    expect({ ...(await shellOf(open)), generation: null }).toEqual({
      ...shell,
      generation: null,
    });
    const asked = open.asked.filter(({ kind }) => kind.startsWith("app"));
    expect(new Set(asked.map(({ version }) => version))).toEqual(
      new Set([undefined]),
    );
  });

  it("keeps the one shared visitor, and refuses what it refused, with a guest's cookie", async () => {
    const target = demo();
    const cookie = cookieOf(await ask(target));
    const me = await whole(await from(target, "/api/v1/me"));
    expect(JSON.parse(me.body)).toMatchObject({
      kind: "anonymous",
      id: "anonymous",
    });
    expect(
      await whole(await from(target, "/api/v1/me", { headers: { cookie } })),
    ).toEqual(me);
    const json = { origin: BASE, "content-type": "application/json", cookie };
    for (const [method, path] of [
      ["POST", "/api/v1/apps/app_starter/reads/stock"],
      ["GET", "/api/v1/apps/app_starter/metrics"],
      ["PUT", "/api/v1/apps/app_starter/work/order_to_receive/PO-1"],
      ["DELETE", "/api/v1/apps/app_starter/work/order_to_receive/PO-1"],
      ["GET", "/api/v1/apps/app_starter/people?permission=see_orders"],
      ["GET", "/api/v1/me/work"],
      ["GET", "/api/v1/action-sends"],
      ["GET", "/api/v1/apps/app_starter/token"],
      ["PUT", "/api/v1/apps/app_starter/token"],
      ["POST", "/api/v1/apps/app_starter/token/more"],
      ["POST", "/api/v1/apps/App_Starter/token"],
      ["POST", "/apps/app_starter/orders"],
    ] as const)
      expect(
        (
          await from(target, path, {
            method,
            headers: json,
            ...(method !== "GET" && { body: "{}" }),
          })
        ).status,
        `${method} ${path}`,
      ).toBe(401);
  });

  it("opens a screen and a token by the app's exact name", () => {
    const guests = new Set(["app_starter"]);
    for (const [method, path, open] of [
      ["GET", "/apps/app_starter", true],
      ["HEAD", "/apps/app_starter/orders/PO-1", true],
      ["POST", "/api/v1/apps/app_starter/token", true],
      ["GET", "/apps", false],
      ["GET", "/apps/", false],
      ["GET", "/apps/app_starter2", false],
      ["GET", "/apps/payroll", false],
      ["GET", "/apps/%61pp_starter", false],
      ["GET", "/api/v1/apps/app_starter/token", false],
      ["POST", "/api/v1/apps/payroll/token", false],
      ["POST", "/api/v1/apps/app_starter/token/", false],
      ["POST", "/apps/app_starter", false],
    ] as const) {
      expect(anonymousMayReach(method, path, guests), `${method} ${path}`).toBe(
        open,
      );
      expect(anonymousMayReach(method, path), `${method} ${path}`).toBe(false);
    }
  });
});

describe("the audit of a guest's visit", () => {
  const visited = async (visit: string) =>
    (
      await migrator.query<{ reason: string }>(
        `select principal_kind,principal_id,roles,via,session_id,action,resource_kind,resource_id,
           decision,status,reason from audit_event where reason like '%'||$1||'%' order by id`,
        [visit],
      )
    ).rows;

  it("has one row for each visit, however many tokens it asks for, and no user", async () => {
    const target = demo();
    const visit = randomUUID();
    const cookie = cookieOf(await ask(target, { visit }));
    const id = String(guestOf(guestKey(SECRET), cookie));
    // Two at the same moment are one visit too.
    await Promise.all([
      ask(target, { visit, cookie }),
      ask(target, { visit, cookie }),
    ]);
    const rows = (await visited(visit)).map((row) => ({
      ...row,
      reason: JSON.parse(row.reason) as unknown,
    }));
    expect(rows).toEqual([
      {
        principal_kind: "anonymous",
        principal_id: `guest:${id}`,
        roles: ["viewer"],
        via: "api",
        session_id: null,
        action: "open_app",
        resource_kind: "app",
        resource_id: "app_starter",
        decision: "allow",
        status: "ok",
        reason: { visit, permissions: ["edit_orders", "see_orders"] },
      },
    ]);
    // Another opening by the same guest is another row, and another guest's too.
    const next = randomUUID();
    await ask(target, { visit: next, cookie });
    expect(await visited(next)).toHaveLength(1);
    await ask(target, { visit });
    expect(await visited(visit)).toHaveLength(2);
    const { rows: kept } = await migrator.query(
      'select 1 from "user" where id like $1 union all select 1 from app_visit where person_id like $1',
      ["guest:%"],
    );
    expect(kept).toEqual([]);
  });

  it("goes with the anonymous history a day later", async () => {
    const [old, recent] = [randomUUID(), randomUUID()];
    const target = demo();
    await ask(target, { visit: old });
    await ask(target, { visit: recent });
    await migrator.query(
      "update audit_event set at=now()-interval '25 hours' where reason like '%'||$1||'%'",
      [old],
    );
    await migrator.query("select prune_anonymous_history()");
    expect(await visited(old)).toEqual([]);
    expect(await visited(recent)).toHaveLength(1);
  });

  it("is written before a token is signed, or there is none", async () => {
    let signed = 0;
    const response = await ask(
      demo({
        over: {
          pool: {
            connect: pool.connect.bind(pool),
            query: ((text: string, values: unknown[]) =>
              text.includes("app_visit_record_guest")
                ? Promise.reject(new Error("no audit"))
                : pool.query(text, values)) as typeof pool.query,
          },
          sign: () => {
            signed += 1;
            return Promise.reject(new Error("signed unrecorded"));
          },
        },
      }),
    );
    expect(response.status).toBe(503);
    expect(given(response)).toBeUndefined();
    expect(signed).toBe(0);
  });

  it("takes no visit without its guest, or of something that is no app's name", async () => {
    const record = (guest: string | null, app: string, held: unknown[]) =>
      pool.query("select app_visit_record_guest($1,$2,$3,$4,$5,$6)", [
        guest,
        ["viewer"],
        randomUUID(),
        app,
        randomUUID(),
        held,
      ]);
    await expect(
      record(null, "app_starter", ["see_orders"]),
    ).rejects.toMatchObject({ code: "22004" });
    await expect(
      record(randomUUID(), "app_starter", [null]),
    ).rejects.toMatchObject({ code: "22004" });
    await expect(
      record(randomUUID(), "Not a name", ["see_orders"]),
    ).rejects.toMatchObject({ code: "23514" });
  });
});

describe("the caps", () => {
  it("counts only a token that would be signed, and records no more refusals than that", async () => {
    const attempt = async () => {
      await forgetCount();
      const recorded: AuditEvent[] = [];
      const target = demo({ perMinute: 2, recorded });
      const started = await minute();
      const refused = [];
      for (let at = 0; at < 3; at += 1)
        for (const wrong of [
          { person: "somebody" },
          { origin: "https://elsewhere.example.com" },
          { part: "on_order" },
        ])
          refused.push((await ask(target, wrong)).status);
      const signed = [];
      for (let at = 0; at < 3; at += 1) signed.push((await ask(target)).status);
      return (await minute()) === started
        ? { refused, signed, recorded: recorded.map(({ status }) => status) }
        : undefined;
    };
    expect((await attempt()) ?? (await attempt())).toEqual({
      refused: [409, 409, 404, 409, 409, 404, 409, 409, 404],
      signed: [200, 200, 429],
      recorded: ["app_changed", "app_changed", "rate_limited"],
    });
  });

  it("counts all guests together in the database, whatever their cookies and addresses", async () => {
    const attempt = async () => {
      await forgetCount();
      const recorded: AuditEvent[] = [];
      // Two processes of the api, as after a restart: the count is neither's own.
      const one = demo({ perMinute: 2, recorded });
      const two = demo({ perMinute: 2, recorded });
      const started = await minute();
      const answers = [await ask(one)];
      const cookie = given(answers[0] ?? Response.error());
      for (const [target, sent] of [
        [two, undefined],
        [one, undefined],
        [two, undefined],
        // Nor does a guest who is known get past it.
        [one, cookie],
      ] as const)
        answers.push(
          await ask(target, sent === undefined ? {} : { cookie: sent }),
        );
      return (await minute()) === started ? { answers, recorded } : undefined;
    };
    const made = (await attempt()) ?? (await attempt());
    expect(made?.answers.map(({ status }) => status)).toEqual([
      200, 200, 429, 429, 429,
    ]);
    for (const refused of made?.answers.slice(2) ?? []) {
      expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(given(refused)).toBeUndefined();
      expect(await refused.json()).toMatchObject({
        error: "demo_busy",
        message: "The demo is busy. Try again in a moment.",
      });
    }
    // Only the first refusal of the minute is recorded.
    expect(made?.recorded).toEqual([
      expect.objectContaining({ decision: "deny", status: "rate_limited" }),
    ]);
  });

  it("holds an address to the demo's own allowance, whatever its cookies", async () => {
    const target = demo({
      budget: {
        requests: 2,
        queries: 180,
        bodiesPerAddress: 2,
        minimumFreeRatio: 0.15,
      },
    });
    const address = freshAddress();
    await tokenOf(await ask(target, { address }));
    await tokenOf(await ask(target, { address }));
    const refused = await ask(target, { address });
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: "demo_rate_limited" });
    // Another address is not held to it.
    await tokenOf(await ask(target));
  });

  it("closes with the demo when its disk is low", async () => {
    const target = demo({
      budget: {
        requests: 120,
        queries: 180,
        bodiesPerAddress: 2,
        minimumFreeRatio: 0.9,
      },
    });
    const refused = await ask(target);
    expect(refused.status).toBeGreaterThanOrEqual(429);
    expect(await refused.json()).toMatchObject({ error: "demo_disk_low" });
  });
});
