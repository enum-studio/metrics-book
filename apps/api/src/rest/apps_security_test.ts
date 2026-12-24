import { randomUUID } from "node:crypto";
import type { GenericEndpointContext } from "@better-auth/core";
import { signJWT } from "better-auth/plugins/jwt";
import { Hono } from "hono";
import {
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  type JSONWebKeySet,
  jwtVerify,
} from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cerbosUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import {
  API,
  authorizer,
  BASE,
  body,
  build,
  type Built,
  from,
  MCP,
  migrator,
  pool,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import { anonymousPrincipal } from "../access/anonymous.js";
import {
  type Authorizer,
  AuthorizerUnavailable,
  createAuthorizer,
} from "../access/authorize.js";
import type { PageCatalog, ProjectApp } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditEvent } from "../audit/audit-log.js";
import { appTokenVerifier } from "../auth/app-token.js";
import {
  CONTENT_SECURITY_POLICY,
  securityHeaders,
  shellPolicy,
} from "../http/security-headers.js";
import { appTokenLimiter, createApps, servedApps } from "../services/apps.js";
import { liveColumns } from "../services/live-columns.js";
import { notInTheFile, viewNotInTheFile } from "../services/live-files.js";
import { heldOpens } from "../services/part-keys.js";
import { createPageService } from "../services/pages.js";
import { DEFAULT_UI, type Ui } from "../services/ui.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";

/** Two apps: one a buyer opens, one only payroll does. */
const purchasing: ProjectApp = {
  name: "purchasing",
  label: "Purchasing",
  owner: "supply@example.com",
  contract: "trial-1",
  origin: "https://purchasing.example.com",
  permissions: {
    see_orders: { label: "See purchase orders", roles: ["viewer", "buyer"] },
    edit_orders: {
      label: "Create and change purchase orders",
      roles: ["buyer"],
      writes: true,
    },
    see_cost: {
      label: "See what suppliers charge",
      roles: ["finance_lead"],
      sensitive: true,
    },
    nobody: { label: "Held by nobody", roles: [] },
  },
  attributes: ["markets", "regions"],
  screens: {
    costs: { label: "Costs", path: "/costs", permission: "see_cost" },
    orders: {
      label: "Purchase orders",
      path: "/orders",
      icon: "shopping-cart",
      permission: "see_orders",
    },
  },
  opens: { order: { path: "/orders/{key}", permission: "see_orders" } },
  operations: {
    approve_order: {
      path: "/metrics-book/operations/approve_order",
      object: "purchase_order",
      permission: "edit_orders",
    },
  },
  // In this order, whatever the catalog's own.
  actions: ["log_call", "approve_order", "add_note", "gone"],
  records: ["product_note"],
  links: ["products/overview", "finance/margins", "products/gone"],
};
const payroll: ProjectApp = {
  name: "payroll",
  label: "Payroll",
  owner: "people@example.com",
  contract: "trial-1",
  origin: "https://payroll.example.com",
  permissions: { see_pay: { label: "See pay", roles: ["payroll"] } },
  screens: { pay: { label: "Pay", path: "/pay", permission: "see_pay" } },
};
const apps = [purchasing, payroll];
/** A page these people read or do not, by the roles its file names. */
const page = (
  path: string,
  audience: "everyone" | string[],
): PageCatalog["pages"][number] => ({
  path,
  title: path,
  subtitle: "",
  parent: null,
  subpages: [],
  tab: path,
  kind: "dashboard",
  layout_definition: STANDARD_LAYOUT,
  parameter: null,
  dimension: null,
  filters: [],
  exports: [],
  csv: true,
  audience,
  sections: [{ blocks: [{ prose: { text: "Words" } }] }],
});
const catalog = {
  shell: {
    groups: [{ name: "Supply", pages: [] }],
    filters: [],
    exports: [],
    csv: true,
  },
  placed_apps: [
    [
      { app: "payroll" },
      { app: "purchasing" },
      { app: "purchasing", screen: "costs" },
      { app: "purchasing", screen: "orders" },
    ],
  ],
  pages: [
    page("products/overview", "everyone"),
    page("finance/margins", ["finance_lead"]),
  ],
  actions: [
    {
      name: "add_note",
      label: "Add a note",
      entity: "products.product_sku",
      fields: [],
      target: { records: "product_note" },
      roles: ["finance_lead"],
    },
    {
      name: "approve_order",
      label: "Approve order",
      fields: [],
      roles: [],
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
    {
      name: "log_call",
      label: "Log a call",
      does: "create",
      starts_from: "nothing",
      unscoped: "Everyone may log one.",
      fields: [],
      target: { connection: "crm", operation: "log_call" },
      roles: ["buyer"],
    },
  ],
  record_types: [],
  connections: [],
  alert_rules: [],
  apps,
} satisfies PageCatalog;

/** Lets every token through; its own test below counts them. */
const unlimited = { take: () => Promise.resolve({ allowed: true as const }) };
const events: AuditEvent[] = [];
const audit = {
  record: (event: AuditEvent) => {
    events.push(event);
    return Promise.resolve();
  },
};
/** Every question put to Cerbos, by the resources it named. */
const asked: string[][] = [];
let down = false;
const counting: Authorizer = {
  hasAdminPermission: (...input) => authorizer.hasAdminPermission(...input),
  authorize: (principal, action, resources, options) => {
    asked.push(resources.map(({ kind }) => kind));
    return down
      ? Promise.reject(new AuthorizerUnavailable())
      : authorizer.authorize(principal, action, resources, options);
  },
};

function withApps(
  declared: readonly ProjectApp[] = apps,
  over: Partial<Parameters<typeof createApps>[0]> = {},
  ui = DEFAULT_UI,
  listed: PageCatalog["pages"] = catalog.pages,
): Built {
  // The app signs with its own auth, which build makes: read when first used.
  const made: { built?: Built } = {};
  const pages: PageCatalog = {
    ...catalog,
    pages: listed,
    shell: {
      ...catalog.shell,
      ui,
      ...(over.filters !== undefined && { filters: over.filters }),
    },
    apps: [...declared],
  };
  const service = createApps({
    apps: servedApps(pages),
    authorizer: counting,
    audit,
    pool,
    limiter: unlimited,
    sign: async (statement) => {
      if (made.built === undefined) throw new Error("no auth yet");
      return made.built.auth.api.signAppToken({ body: statement });
    },
    ...over,
  });
  made.built = build([], {}, logger, {
    ...(declared.length > 0 && { apps: service }),
    pages,
    pageService: createPageService({
      pages:
        declared.length > 0
          ? pages
          : {
              ...pages,
              placed_apps: undefined,
              apps: undefined,
            },
      pool,
      authorizer: counting,
      catalog: { names: () => [], attributes: () => Promise.resolve(null) },
      // A page asks it to describe the dimensions of its tables, and nothing
      // else of what these pages hold: a table's `rows` is one.
      catalogService: {
        pageDescriptions: () =>
          Promise.resolve({ metrics: {}, dimensions: {} }),
      } as unknown as Parameters<typeof createPageService>[0]["catalogService"],
      audit,
    }),
    spa: {
      index: new TextEncoder().encode("<!doctype html><html></html>"),
      assets: new Map(),
    },
  });
  return made.built;
}

const built = withApps();
let buyer: { cookie: string; id: string };
let outsider: { cookie: string; id: string };
const personOf = async (cookie: string) => ({
  cookie,
  id: String(
    (await body(await from(built.app, "/api/v1/me", { headers: { cookie } })))
      .id,
  ),
});
beforeAll(async () => {
  buyer = await personOf(
    await signIn(built, ["buyer"], { markets: ["DK", "SE"], secret: ["x"] }),
  );
  outsider = await personOf(await signIn(built, ["sales_viewer"]));
});

const visit = randomUUID();
const ask = (
  person: { cookie?: string; id: string },
  {
    name = "purchasing",
    headers = {},
    ...over
  }: {
    name?: string;
    headers?: Record<string, string>;
    person?: string;
    origin?: string;
    visit?: string;
    part?: string;
  } = {},
  target: Built["app"] = built.app,
) =>
  from(target, `/api/v1/apps/${name}/token`, {
    method: "POST",
    headers: {
      ...(person.cookie !== undefined && { cookie: person.cookie }),
      origin: BASE,
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify({
      person: person.id,
      origin: purchasing.origin,
      visit,
      ...over,
    }),
  });

/** What the audit says of one visit: the database writes it with the visit, not `audit`. */
const visited = async (id: string) =>
  (
    await pool.query<{ action: string; principal_id: string; reason: string }>(
      `select action,principal_kind,principal_id,via,roles,session_id is not null as session,
         resource_kind,resource_id,decision,status,reason
       from audit_event where reason like '%'||$1||'%' order by id`,
      [id],
    )
  ).rows.map(({ reason, ...row }) => ({
    ...row,
    reason: JSON.parse(reason) as unknown,
  }));

/** A token of the issuer with these claims and this header type. */
const signedAs = async (typ: string, payload: Record<string, unknown>) =>
  signJWT({ context: await built.auth.$context } as GenericEndpointContext, {
    header: { typ },
    payload,
  });
const publishedKeys = async () =>
  createLocalJWKSet(
    (await (await from(built.app, "/api/auth/jwks")).json()) as JSONWebKeySet,
  );

describe("the token an app gets", () => {
  it("states the person, what they hold and the values the file asks for, for one minute and one origin", async () => {
    events.length = 0;
    const visit = randomUUID();
    const before = Math.floor(Date.now() / 1000);
    const response = await ask(buyer, { visit });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const answer = (await response.json()) as {
      token: string;
      expires_at: number;
      permissions: string[];
    };
    expect(Object.keys(answer).sort()).toEqual([
      "expires_at",
      "permissions",
      "token",
    ]);
    expect(answer.permissions).toEqual(["edit_orders", "see_orders"]);
    const { payload, protectedHeader } = await jwtVerify(
      answer.token,
      await publishedKeys(),
      {
        algorithms: ["EdDSA"],
        typ: "mb-app+jwt",
        issuer: BASE,
        audience: purchasing.origin,
      },
    );
    expect(protectedHeader.alg).toBe("EdDSA");
    const { iat = 0, exp, jti, email, name, ...claims } = payload;
    expect(claims).toEqual({
      iss: BASE,
      aud: purchasing.origin,
      contract: "trial-1",
      use: "app",
      sub: buyer.id,
      permissions: ["edit_orders", "see_orders"],
      // Only the two the file asks for, and none is said for one unset.
      attributes: { markets: ["DK", "SE"], regions: [] },
      visit,
    });
    expect(iat).toBeGreaterThanOrEqual(before);
    expect(exp).toBe(iat + 60);
    expect(answer.expires_at).toBe(exp);
    expect(jti).toMatch(/^[0-9a-f-]{36}$/u);
    expect(email).toContain("@");
    expect(typeof name).toBe("string");
    const next = (await (await ask(buyer, { visit })).json()) as {
      token: string;
    };
    expect(decodeJwt(next.token).jti).not.toBe(jti);
    // One row for the two tokens, and it says for which visit and what was held.
    expect(await visited(visit)).toEqual([
      {
        action: "open_app",
        principal_kind: "person",
        principal_id: buyer.id,
        via: "browser",
        roles: ["buyer"],
        session: true,
        resource_kind: "app",
        resource_id: "purchasing",
        decision: "allow",
        status: "ok",
        reason: { visit, permissions: ["edit_orders", "see_orders"] },
      },
    ]);
    expect(events).toEqual([]);
  });

  it.each([
    ["viewer", 200],
    ["buyer", 200],
    ["finance_lead", 200],
    ["payroll", 404],
    ["sales_viewer", 404],
    ["admin", 404],
    ["no_permissions", 404],
  ] as const)("answers %s with %i", async (role, status) => {
    const person = await personOf(await signIn(built, [role]));
    expect((await ask(person)).status).toBe(status);
  });

  it("gives a role only its own permissions, and no admin any by being one", async () => {
    const viewer = await personOf(await signIn(built, ["viewer"]));
    expect(await body(await ask(viewer))).toMatchObject({
      permissions: ["see_orders"],
    });
    const admin = await personOf(await signIn(built, ["admin"]));
    expect((await ask(admin)).status).toBe(404);
  });

  it("is refused by our own API and connector, as every token that is not theirs", async () => {
    const { token } = (await (await ask(buyer)).json()) as { token: string };
    const bearer = { authorization: `Bearer ${token}` };
    // Even one an app was given for our own addresses, with an access token's
    // issuer and claims, is no access token: its header type says so.
    const now = Math.floor(Date.now() / 1000);
    const dressed = (aud: string) =>
      signedAs("mb-app+jwt", {
        ...decodeJwt(token),
        iss: `${BASE}/api/auth`,
        aud,
        azp: "mb-cli",
        scope: "metrics:read",
        sid: randomUUID(),
        iat: now,
        exp: now + 60,
      });
    for (const authorization of [
      bearer.authorization,
      `Bearer ${await dressed(API)}`,
    ]) {
      for (const path of ["/api/v1/me", "/api/v1/shell"])
        expect(
          (await from(built.app, path, { headers: { authorization } })).status,
        ).toBe(401);
      // Not beside a good session either.
      const again = await ask(buyer, { headers: { authorization } });
      expect(again.status).toBe(401);
    }
    for (const authorization of [
      bearer.authorization,
      `Bearer ${await dressed(MCP)}`,
    ]) {
      const response = await from(built.app, "/api/mcp", {
        method: "POST",
        headers: {
          authorization,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(response.status).toBe(401);
    }
  });

  it("cannot be stood in for by an access token, or by another app's", async () => {
    const keys = await publishedKeys();
    const now = Math.floor(Date.now() / 1000);
    const access = await signedAs("at+jwt", {
      iss: BASE,
      aud: purchasing.origin,
      sub: buyer.id,
      iat: now,
      exp: now + 60,
    });
    expect(decodeProtectedHeader(access).typ).toBe("at+jwt");
    const asApp = { typ: "mb-app+jwt", audience: purchasing.origin };
    await expect(jwtVerify(access, keys, asApp)).rejects.toThrow('"typ"');
    const { token } = (await (await ask(buyer)).json()) as { token: string };
    await expect(jwtVerify(token, keys, asApp)).resolves.toBeDefined();
    await expect(
      jwtVerify(token, keys, { ...asApp, audience: payroll.origin }),
    ).rejects.toThrow('"aud"');
  });
});

describe("who gets none", () => {
  const session: Principal = {
    kind: "person",
    id: "someone",
    roles: ["buyer"],
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: "s1" },
  };

  it("answers 401 without a session, and with one that is not real", async () => {
    events.length = 0;
    for (const cookie of [undefined, "better-auth-3000.session_token=junk"])
      expect(
        (await ask({ id: buyer.id, ...(cookie && { cookie }) })).status,
      ).toBe(401);
    expect(events).toEqual([]);
  });

  it("refuses a service account that holds the very role", async () => {
    const account = await withApiKeys({ roles: ["buyer"] });
    const { key } = await account.make();
    const response = await from(
      build([account.declared], {}, logger, {
        apps: createApps({
          apps,
          authorizer: counting,
          audit,
          pool,
          limiter: unlimited,
          sign: () => Promise.reject(new Error("signed for an account")),
        }),
      }).app,
      "/api/v1/apps/purchasing/token",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          person: account.declared.name,
          origin: purchasing.origin,
          visit,
        }),
      },
    );
    expect(response.status).toBe(403);
  });

  const others: [string, Principal][] = [
    [
      "an assistant",
      {
        ...session,
        via: "mcp",
        connection: {
          kind: "oauth",
          id: "assistant",
          sessionId: "s1",
          issuedAt: 0,
          expiresAt: 1,
        },
      },
    ],
    [
      "the command line",
      {
        ...session,
        via: "api",
        client_id: "mb-cli",
        connection: {
          kind: "oauth",
          id: "mb-cli",
          sessionId: "s1",
          issuedAt: 0,
          expiresAt: 1,
        },
      },
    ],
    [
      "an admin viewing as someone",
      {
        ...session,
        impersonation: {
          id: "i1",
          actor_person_id: "admin",
          actor_session_id: "s2",
          expires_at: "2026-12-23T12:00:00Z",
        },
      },
    ],
    [
      "a visitor of an open demo",
      anonymousPrincipal({ version: 1, roles: ["viewer"] }, "browser"),
    ],
  ];
  it.each(others)(
    "refuses %s, frames nothing for them and shows them no app",
    async (_, principal) => {
      events.length = 0;
      asked.length = 0;
      const service = createApps({
        apps,
        authorizer: counting,
        audit,
        pool,
        limiter: unlimited,
        sign: () => Promise.reject(new Error("signed for them")),
      });
      await expect(
        service.token(principal, randomUUID(), "purchasing", {
          person: principal.id,
          origin: purchasing.origin,
          visit,
        }),
      ).rejects.toMatchObject({ status: 403, code: "forbidden" });
      expect(events).toEqual([
        expect.objectContaining({ decision: "deny", status: "forbidden" }),
      ]);
      expect(await service.frameOrigins(principal)).toEqual([]);
      expect(asked).toEqual([]);
    },
  );

  it("refuses a page of another origin, the app's own included, and a request that names none", async () => {
    events.length = 0;
    for (const origin of [
      purchasing.origin,
      "https://evil.example.com",
      "null",
    ])
      expect((await ask(buyer, { headers: { origin } })).status).toBe(403);
    expect(
      (await ask(buyer, { headers: { "sec-fetch-site": "same-site" } })).status,
    ).toBe(403);
    const unnamed = await from(built.app, "/api/v1/apps/purchasing/token", {
      method: "POST",
      headers: { cookie: buyer.cookie, "content-type": "application/json" },
      body: JSON.stringify({
        person: buyer.id,
        origin: purchasing.origin,
        visit,
      }),
    });
    expect(unnamed.status).toBe(403);
    expect(events).toEqual([]);
  });

  it("answers an app the person may not open exactly as one that does not exist", async () => {
    const answers = [];
    for (const name of ["payroll", "receiving", "constructor"]) {
      events.length = 0;
      asked.length = 0;
      const response = await ask(buyer, { name, origin: payroll.origin });
      expect(response.status).toBe(404);
      answers.push({
        text: await response.text(),
        cookies: response.headers.getSetCookie(),
        // The same work: one question to Cerbos, about every app, and one row.
        asked: asked.map((kinds) => kinds),
        rows: events.map(({ decision, status, reason }) => ({
          decision,
          status,
          reason,
        })),
      });
    }
    expect(answers[0]?.text).toContain("app_not_found");
    expect(answers[0]?.asked).toEqual([
      ["app", ...Array<string>(4).fill("app_permission"), "app"].concat(
        "app_permission",
      ),
    ]);
    expect(answers[0]?.rows).toEqual([
      { decision: "deny", status: "app_not_found", reason: "app_not_found" },
    ]);
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
    // The name in the log is the project's own, or a digest of what was sent.
    expect(events[0]?.resource.id).toMatch(/^\(invalid name\) [0-9a-f]{64}$/u);
  });

  it("signs a person so many a minute, over all their apps and names, and nobody else's", async () => {
    const limited = withApps(apps, { limiter: appTokenLimiter(pool, 3) });
    const [person, other] = [
      await personOf(await signIn(built, ["buyer"])),
      await personOf(await signIn(built, ["buyer"])),
    ];
    // A window that turns in between starts the count again.
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 10_000)
      await new Promise((resolve) => setTimeout(resolve, left + 100));
    events.length = 0;
    const statuses = [];
    for (const name of ["purchasing", "receiving", "payroll", "purchasing"])
      statuses.push((await ask(person, { name }, limited.app)).status);
    expect(statuses).toEqual([200, 404, 404, 429]);
    asked.length = 0;
    const refused = await ask(person, {}, limited.app);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    const text = await refused.text();
    expect(JSON.parse(text)).toMatchObject({ error: "rate_limited" });
    expect(text).not.toContain("eyJ");
    // Nothing is decided or signed for it, and a loop leaves one row.
    expect(asked).toEqual([]);
    expect(
      events.filter(({ status }) => status === "rate_limited"),
    ).toHaveLength(1);
    expect((await ask(other, {}, limited.app)).status).toBe(200);
    // It is not taken from what the person may query.
    const { rows } = await pool.query(
      "select 1 from query_rate where principal_id = $1",
      [person.id],
    );
    expect(rows).toEqual([]);
  }, 90_000);

  it("answers 503 and no token when the tokens cannot be counted", async () => {
    const uncounted = withApps(apps, {
      limiter: { take: () => Promise.reject(new Error("no count")) },
    });
    const response = await ask(buyer, {}, uncounted.app);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("eyJ");
  });

  it("says that the page is old when the person or the origin has changed, and signs nothing", async () => {
    for (const [person, over, field] of [
      [buyer, { person: outsider.id }, "person"],
      // The last person's tab, for someone who may not open the app.
      [outsider, { person: buyer.id }, "person"],
      [buyer, { origin: payroll.origin }, "origin"],
      [buyer, { origin: `${purchasing.origin}/` }, "origin"],
      // Whose tab it was is refused the same for a name that is none.
      [buyer, { person: outsider.id, name: "receiving" }, "person"],
    ] as const) {
      const response = await ask(person, over);
      expect(response.status).toBe(409);
      const text = await response.text();
      expect(JSON.parse(text)).toMatchObject({ error: "app_changed", field });
      expect(text).not.toContain("token");
    }
  });

  it("refuses a body that is not the three fields", async () => {
    for (const over of [
      { visit: "one" },
      { person: "" },
      { origin: "" },
      { extra: "x" } as object,
    ])
      expect((await ask(buyer, over)).status).toBe(400);
  });

  it("answers 503 and no token while Cerbos or the audit log is down", async () => {
    down = true;
    try {
      const response = await ask(buyer);
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain("eyJ");
    } finally {
      down = false;
    }
    // The row of an opening is the database's own, and of a refusal the audit log's.
    let signed = 0;
    const unrecorded = withApps(apps, {
      pool: {
        connect: pool.connect.bind(pool),
        query: ((text: string, values: unknown[]) =>
          text.includes("app_visit_record")
            ? Promise.reject(new Error("no audit"))
            : pool.query(text, values)) as typeof pool.query,
      },
      sign: () => {
        signed += 1;
        return Promise.reject(new Error("signed unrecorded"));
      },
    });
    const response = await ask(buyer, {}, unrecorded.app);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("eyJ");
    expect(signed).toBe(0);
    const silent = withApps(apps, {
      audit: { record: () => Promise.reject(new Error("no audit")) },
    });
    const refused = await ask(outsider, {}, silent.app);
    expect(refused.status).toBe(503);
  });

  it("writes one row when a person opens an app and one when what they hold changes, whatever the number of tokens", async () => {
    const visit = randomUUID();
    const grants = { edit: true };
    // The rule of a role changed, not the person: the next token is decided anew.
    const target = withApps(apps, {
      authorizer: {
        ...counting,
        authorize: async (principal, action, resources, options) =>
          (await counting.authorize(principal, action, resources, options)).map(
            (allowed, at) =>
              allowed &&
              (grants.edit || resources[at]?.id !== "purchasing.edit_orders"),
          ),
      },
    });
    const open = async () => {
      expect((await ask(buyer, { visit }, target.app)).status).toBe(200);
    };
    // Two at the same moment are one opening.
    await Promise.all([open(), open()]);
    await open();
    grants.edit = false;
    await open();
    await open();
    grants.edit = true;
    await open();
    const row = (action: string, permissions: string[]) => ({
      action,
      principal_id: buyer.id,
      decision: "allow",
      reason: { visit, permissions },
    });
    const both = ["edit_orders", "see_orders"];
    expect(await visited(visit)).toMatchObject([
      row("open_app", both),
      row("app_permissions_changed", ["see_orders"]),
      row("app_permissions_changed", both),
    ]);
  });

  it("keeps a visit to its person, and opens again a day after it was opened, however often it was used since", async () => {
    const visit = randomUUID();
    const other = await personOf(await signIn(built, ["buyer"]));
    // The same id from another browser is that person's own opening.
    for (const person of [buyer, other, buyer])
      expect((await ask(person, { visit })).status).toBe(200);
    expect(
      (await visited(visit)).map(({ principal_id }) => principal_id),
    ).toEqual([buyer.id, other.id]);

    // Twenty hours on it is the same opening, and five hours after that it is not.
    for (const age of ["20 hours", "5 hours"]) {
      await migrator.query(
        "update app_visit set opened_at=opened_at-$2::interval where id=$1",
        [visit, age],
      );
      expect((await ask(buyer, { visit })).status).toBe(200);
    }
    expect(
      (await visited(visit)).map(({ action, principal_id }) => [
        action,
        principal_id,
      ]),
    ).toEqual([
      ["open_app", buyer.id],
      ["open_app", other.id],
      ["open_app", buyer.id],
    ]);
    // The nightly job takes what is over, and what is left names no permission.
    await migrator.query("select app_visit_prune()");
    const { rows } = await migrator.query(
      "select person_id,octet_length(permissions_digest) as digest from app_visit where id=$1",
      [visit],
    );
    expect(rows).toEqual([{ person_id: buyer.id, digest: 32 }]);
  });

  it("writes an opening for each session that uses the id of a visit", async () => {
    const visit = randomUUID();
    const open = async () => {
      expect((await ask(buyer, { visit })).status).toBe(200);
    };
    await open();
    await open();
    expect(await visited(visit)).toHaveLength(1);
    // As if another session of the same person had opened it.
    await migrator.query(
      "update app_visit set session_id='another-session' where id=$1",
      [visit],
    );
    await open();
    await open();
    expect((await visited(visit)).map(({ action }) => action)).toEqual([
      "open_app",
      "open_app",
    ]);
  });

  it("keeps no visit whose audit row could not be written, and no row without its visit", async () => {
    const record = (visit: string, request: string | null, app: string) =>
      pool.query("select app_visit_record($1,$2,$3,$4,$5,$6,$7,$8,$9)", [
        buyer.id,
        ["buyer"],
        null,
        null,
        request,
        app,
        visit,
        "",
        ["see_orders"],
      ]);
    const [unaudited, unkept] = [randomUUID(), randomUUID()];
    await expect(record(unaudited, null, "purchasing")).rejects.toMatchObject({
      code: "23502",
    });
    await expect(
      record(unkept, randomUUID(), "Not a name"),
    ).rejects.toMatchObject({ constraint: "app_visit_app_check" });
    const { rows } = await migrator.query(
      "select 1 from app_visit where id=any($1)",
      [[unaudited, unkept]],
    );
    expect(rows).toEqual([]);
    expect(await visited(unaudited)).toEqual([]);
    expect(await visited(unkept)).toEqual([]);
  });

  it("is refused at the next ask once the person is suspended, signed out elsewhere or holds nothing there", async () => {
    const [suspended, out, moved] = [
      await personOf(await signIn(built, ["buyer"])),
      await personOf(await signIn(built, ["buyer"])),
      await personOf(await signIn(built, ["buyer"])),
    ];
    for (const person of [suspended, out, moved])
      expect((await ask(person)).status).toBe(200);
    await migrator.query(
      "update \"user\" set banned=true,ban_reason='Test suspension' where id=$1",
      [suspended.id],
    );
    await migrator.query("delete from session where user_id=$1", [out.id]);
    for (const [person, status] of [
      [suspended, 403],
      [out, 401],
    ] as const) {
      const refused = await ask(person);
      expect(refused.status).toBe(status);
      expect(await refused.text()).not.toContain("eyJ");
    }
    const closed = withApps(apps, {
      authorizer: {
        ...counting,
        authorize: (_principal, _action, resources) =>
          Promise.resolve(resources.map(({ kind }) => kind !== "app")),
      },
    });
    expect((await ask(moved, {}, closed.app)).status).toBe(404);
  });

  it("asks Cerbos, whose policy a project narrows, and not the file's roles alone", async () => {
    const denied: Authorizer = {
      ...createAuthorizer(cerbosUrl()),
      authorize: (_principal, _action, resources) =>
        Promise.resolve(resources.map(({ kind }) => kind === "app")),
    };
    // `open` allowed and no permission held is still no app.
    const target = withApps(apps, { authorizer: denied });
    expect((await ask(buyer, {}, target.app)).status).toBe(404);
  });
});

describe("a permission with a policy of its own", () => {
  // The shipped policies hold no such file, as after one was deleted.
  const narrowed: ProjectApp = {
    ...purchasing,
    permissions: {
      ...purchasing.permissions,
      see_orders: {
        label: "See purchase orders",
        roles: ["buyer"],
        policy: "not_there",
      },
    },
  };

  it("is in no token and shows no screen while its file is missing", async () => {
    const target = withApps([narrowed]);
    const answer = await body(await ask(buyer, {}, target.app));
    expect(answer.permissions).toEqual(["edit_orders"]);
    // They hold another permission, so a page may still show the app's views.
    const { groups, apps: shown } = (await shell(buyer.cookie, target.app))
      .answer;
    expect(shown).toMatchObject([
      { permissions: ["edit_orders"], screens: [] },
    ]);
    expect(groups.flatMap(({ pages }) => pages)).toEqual([]);
  });
});

type ShellAnswer = {
  groups: { name: string; pages: Record<string, unknown>[] }[];
  apps?: Record<string, unknown>[];
};
const shell = async (cookie: string, target: Built["app"] = built.app) => {
  const response = await from(target, "/api/v1/shell", { headers: { cookie } });
  expect(response.status).toBe(200);
  const text = await response.text();
  return { text, answer: JSON.parse(text) as ShellAnswer };
};

describe("the shell", () => {
  it("shows a person the apps and screens they hold, and what the file declares", async () => {
    const { text, answer } = await shell(buyer.cookie);
    expect(answer.groups).toEqual([
      {
        name: "Supply",
        pages: [
          {
            app: "purchasing",
            screen: null,
            label: "Purchasing",
            icon: "shopping-cart",
            path: "/orders",
          },
          {
            app: "purchasing",
            screen: "orders",
            label: "Purchase orders",
            icon: "shopping-cart",
            path: "/orders",
          },
        ],
      },
    ]);
    expect(answer.apps).toEqual([
      {
        name: "purchasing",
        label: "Purchasing",
        origin: purchasing.origin,
        version: expect.stringMatching(/^[0-9a-f]{16}$/u) as string,
        screens: [
          {
            name: "orders",
            label: "Purchase orders",
            icon: "shopping-cart",
            path: "/orders",
          },
        ],
        permissions: ["edit_orders", "see_orders"],
        labels: {
          see_orders: "See purchase orders",
          edit_orders: "Create and change purchase orders",
          see_cost: "See what suppliers charge",
          nobody: "Held by nobody",
        },
        // Neither the one of another role nor one that is not there.
        actions: [
          {
            name: "log_call",
            label: "Log a call",
            starts_from: "nothing",
          },
          // Its target by the name people know, for the shell's own dialog.
          { name: "approve_order", label: "Approve order", to: "Purchasing" },
        ],
        records: ["product_note"],
        reads: [],
        // Not the one kept from them, nor one that is not there.
        pages: ["products/overview"],
        opens: { order: { path: "/orders/{key}", permission: "see_orders" } },
      },
    ]);
    expect(text).not.toContain("payroll");
    // Who else holds what stays here.
    expect(text).not.toContain("finance_lead");
    expect(text).not.toMatch(/margins|products\/gone/u);
    const lead = await signIn(built, ["finance_lead"]);
    expect((await shell(lead)).answer.apps?.[0]).toMatchObject({
      pages: ["products/overview", "finance/margins"],
      actions: [{ name: "add_note", label: "Add a note" }],
    });
  });

  it("names no app, signs nothing and frames none while the section is off", async () => {
    const ui: Ui = { ...DEFAULT_UI, sections: { off: ["apps"] } };
    const closed = withApps(apps, {}, ui);
    const { answer, text } = await shell(buyer.cookie, closed.app);
    expect(answer.apps).toBeUndefined();
    expect(answer.groups).toEqual([]);
    expect(text).not.toContain("purchasing");
    expect((await ask(buyer, {}, closed.app)).status).toBe(404);
    const screen = await from(closed.app, "/apps/purchasing/orders", {
      headers: { cookie: buyer.cookie, accept: "text/html" },
    });
    expect(screen.status).toBe(404);
    const home = await from(closed.app, "/", {
      headers: { cookie: buyer.cookie, accept: "text/html" },
    });
    expect(home.status).toBe(200);
    expect(home.headers.get("content-security-policy")).toBe(
      CONTENT_SECURITY_POLICY,
    );
  });

  it("opens an app while the project's pages are off", async () => {
    const ui: Ui = { ...DEFAULT_UI, sections: { off: ["pages"] } };
    const { app } = withApps(apps, {}, ui);
    expect((await shell(buyer.cookie, app)).answer.apps).toHaveLength(1);
    expect((await ask(buyer, {}, app)).status).toBe(200);
    expect((await ask(outsider, {}, app)).status).toBe(404);
  });

  it("answers someone who may open none as a project without apps", async () => {
    const none = withApps([]);
    const { text } = await shell(outsider.cookie);
    expect(text).toBe((await shell(outsider.cookie, none.app)).text);
    expect(text).not.toMatch(/apps|purchasing|payroll/u);
  });

  it("changes the version with the file, the origin, the person and what they hold", async () => {
    const versionOf = async (
      person: { cookie: string },
      declared = purchasing,
    ) =>
      (await shell(person.cookie, withApps([declared]).app)).answer.apps?.[0]
        ?.version;
    const now = await versionOf(buyer);
    expect(await versionOf(buyer)).toBe(now);
    const others = [
      await versionOf(buyer, { ...purchasing, label: "Buying" }),
      await versionOf(buyer, {
        ...purchasing,
        origin: "https://purchasing.staging.example.com",
      }),
      await versionOf(await personOf(await signIn(built, ["viewer"]))),
      await versionOf(
        await personOf(await signIn(built, ["buyer"], { markets: ["DK"] })),
      ),
    ];
    expect(new Set([now, ...others]).size).toBe(5);
  });

  it("asks Cerbos nothing of apps in a project without any", async () => {
    const none = withApps([]);
    asked.length = 0;
    await shell(buyer.cookie, none.app);
    expect(asked.flat()).not.toContain("app");
  });
});

it("tells an app of no number a person was given", async () => {
  const person = await personOf(
    await signIn(built, ["buyer"], { regions: ["north"] }),
  );
  await migrator.query(
    `update access_assignment a set attributes='{"markets":1000,"regions":["north"]}' from "user" u where u.id=$1 and a.email=u.email`,
    [person.id],
  );
  const { token } = (await (await ask(person)).json()) as { token: string };
  expect(decodeJwt(token).attributes).toEqual({
    markets: [],
    regions: ["north"],
  });
});

describe("a session somebody else planted in the browser", () => {
  // Both sessions are real and signed: a sibling host sets its own person's
  // cookie, under a name the browser does not take for ours.
  const answersTo = async (cookie: string) => {
    const get = (path: string, accept = "application/json") =>
      from(built.app, path, { headers: { cookie, accept } });
    const [me, session, screen] = [
      await get("/api/v1/me"),
      await get("/api/auth/get-session"),
      await get("/apps/purchasing/orders", "text/html"),
    ];
    const { id } = (await me.json()) as { id?: string };
    const read = (await session.json()) as { user: { id: string } } | null;
    return {
      me: id,
      session: read?.user.id,
      screen: screen.status,
      frames: screen.headers
        .get("content-security-policy")
        ?.includes(purchasing.origin),
    };
  };

  it("changes nothing ahead of the person's own", async () => {
    const own = {
      me: outsider.id,
      session: outsider.id,
      screen: 200,
      frames: false,
    };
    expect(await answersTo(outsider.cookie)).toEqual(own);
    const [name = "", value = ""] = buyer.cookie.split(/=(.*)/su);
    for (const planted of [
      `\u00a0${buyer.cookie}`,
      `\t\u00a0 ${buyer.cookie}`,
      `${name}\u00a0=${value}`,
      `\u00a0${name}\u00a0=${value}`,
    ])
      expect(
        await answersTo(`${planted}; ${outsider.cookie}`),
        JSON.stringify(planted.slice(0, 4)),
      ).toEqual(own);
  });

  it("signs nobody in alone, or as a second cookie of the very name", async () => {
    for (const cookie of [
      `\u00a0${buyer.cookie}`,
      `${buyer.cookie}; ${outsider.cookie}`,
      `${outsider.cookie}; ${buyer.cookie}`,
    ])
      expect(await answersTo(cookie)).toMatchObject({
        me: undefined,
        session: undefined,
        screen: 302,
      });
  });
});

describe("the browser policy of a page", () => {
  const page = (cookie?: string, path = "/", target = built.app) =>
    from(target, path, {
      headers: { accept: "text/html", ...(cookie && { cookie }) },
    });

  it("frames the apps the person may open, on every screen, and keeps the rest of the policy", async () => {
    for (const path of [
      "/",
      "/pages/sales/overview",
      "/apps/purchasing/orders",
    ]) {
      const response = await page(buyer.cookie, path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-security-policy"), path).toBe(
        `${CONTENT_SECURITY_POLICY}; frame-src 'self' ${purchasing.origin}; connect-src 'self' ${purchasing.origin}`,
      );
      // One person's list, so no cache keeps it.
      expect(response.headers.get("cache-control"), path).toBe("no-store");
      expect(response.headers.get("cross-origin-opener-policy"), path).toBe(
        "same-origin",
      );
      expect(response.headers.get("x-frame-options"), path).toBe("DENY");
    }
  });

  it("names no app to someone who may open none, to a visitor or on any other answer", async () => {
    const own = await page(outsider.cookie, "/apps/purchasing/orders");
    expect(own.status).toBe(200);
    expect(own.headers.get("content-security-policy")).toBe(
      CONTENT_SECURITY_POLICY,
    );
    for (const [cookie, path] of [
      [undefined, "/"],
      [undefined, "/apps/purchasing/orders"],
      [undefined, "/apps/receiving"],
      [undefined, "/sign-in"],
      [buyer.cookie, "/no-such-screen"],
      [buyer.cookie, "/api/v1/me"],
      [buyer.cookie, "/device"],
    ] as const)
      expect(
        (await page(cookie, path)).headers.get("content-security-policy"),
        path,
      ).not.toContain("purchasing.example.com");
    // A signed-out browser is sent to sign in from a real app and from none alike.
    const [real, none] = await Promise.all([
      page(undefined, "/apps/purchasing"),
      page(undefined, "/apps/receiving"),
    ]);
    expect(real.status).toBe(none.status);
  });

  it("opens the page without its apps while Cerbos is down", async () => {
    down = true;
    try {
      const response = await page(buyer.cookie);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-security-policy")).toBe(
        CONTENT_SECURITY_POLICY,
      );
    } finally {
      down = false;
    }
  });

  it("leaves sign-in and consent to a client that opens them in a window of its own", async () => {
    for (const path of ["/sign-in", "/consent", "/device"])
      expect(
        (await page(buyer.cookie, path)).headers.get(
          "cross-origin-opener-policy",
        ),
        path,
      ).toBeNull();
  });

  it("lets no route frame an origin the project does not declare, or loosen anything beside", async () => {
    const app = new Hono();
    app.use(securityHeaders(undefined, undefined, [purchasing.origin]));
    const policies: Record<string, string> = {
      "/declared": shellPolicy([purchasing.origin]),
      "/undeclared": shellPolicy([
        purchasing.origin,
        "https://evil.example.com",
      ]),
      "/more": `${shellPolicy([purchasing.origin])}; script-src *`,
      "/other": `frame-src ${purchasing.origin}`,
    };
    for (const [path, policy] of Object.entries(policies))
      app.get(path, (c) =>
        c.text("x", 200, { "content-security-policy": policy }),
      );
    for (const [path, policy] of Object.entries(policies)) {
      const sent = (await app.request(path)).headers.get(
        "content-security-policy",
      );
      expect(sent, path).toBe(
        path === "/declared" ? policy : `${CONTENT_SECURITY_POLICY}, ${policy}`,
      );
    }
  });
});

/** Purchasing answers two parts, one behind a permission the buyer lacks. */
const provided = (permission: string) => ({
  path: `/metrics-book/provides/${permission}`,
  by: "products.product_sku",
  permission,
  columns: {
    units: { type: "integer" as const, label: "On order", unit: "units" },
    expected: { type: "date" as const, label: "Expected" },
  },
});
const liveApps: ProjectApp[] = [
  {
    ...purchasing,
    provides: {
      on_order: provided("see_orders"),
      cost: provided("see_cost"),
    },
  },
  { ...payroll, provides: { pay: provided("see_pay") } },
];
const liveSections: PageCatalog["pages"][number]["sections"] = [
  {
    blocks: [
      {
        table: {
          rows: "products.product_sku",
          columns: [],
          live: [
            { from: "purchasing.on_order", column: "units" },
            { from: "purchasing.cost", column: "units" },
            { from: "payroll.pay", column: "units" },
          ],
        },
      },
    ],
  },
];

/** What liveColumns reads with: shell.yml's filters, and the links they open. */
const unlinked = (
  filters: PageCatalog["shell"]["filters"] = [],
  linked: string[] = [],
) => ({
  authorizer: counting,
  pool,
  filters,
  mayOpen: (paths: readonly string[]) =>
    Promise.resolve(new Set(paths.filter((path) => linked.includes(path)))),
});

/** Every caller but a person's own browser session, made from such a person. */
const strangers = (person: Principal): [string, Principal][] =>
  [
    [
      "an assistant",
      {
        ...person,
        via: "mcp",
        connection: {
          kind: "oauth",
          id: "assistant",
          sessionId: "s1",
          issuedAt: 0,
          expiresAt: 1,
        },
      },
    ],
    [
      "an admin viewing as someone",
      {
        ...person,
        impersonation: {
          id: "i1",
          actor_person_id: "admin",
          actor_session_id: "s2",
          expires_at: "2026-12-23T12:00:00Z",
        },
      },
    ],
    [
      "an API key",
      {
        ...person,
        kind: "service_account",
        via: "api",
        connection: { kind: "api_key", id: "k1" },
      },
    ],
    [
      "a visitor of an open demo",
      anonymousPrincipal({ version: 1, roles: ["viewer"] }, "browser"),
    ],
  ] as [string, Principal][];

/** A part without `by`: one figure, which takes no key. */
const oneFigure = (permission: string) => {
  const { path, columns } = provided(permission);
  return { path, permission, columns };
};
/** Purchasing answers one figure a buyer sees, one they do not, and by key. */
const tileApps: ProjectApp[] = [
  {
    ...purchasing,
    provides: {
      ad_spend: oneFigure("see_orders"),
      on_order: provided("see_orders"),
      cost: oneFigure("see_cost"),
    },
  },
  { ...payroll, provides: { pay: oneFigure("see_pay") } },
];
const tileSections = (
  ...parts: string[]
): PageCatalog["pages"][number]["sections"] => [
  {
    blocks: [
      {
        kpi_tiles: {
          metrics: [],
          live: parts.map((from) => ({ from, column: "units" })),
        },
      },
    ],
  },
];

describe("the token for one live part", () => {
  const live = withApps(liveApps);
  const forPart = async (part: string, name = "purchasing") =>
    ask(buyer, { part, name }, live.app);

  it("names that part alone, with its permission alone, and is audited with it", async () => {
    const visit = randomUUID();
    const response = await ask(buyer, { part: "on_order", visit }, live.app);
    expect(response.status).toBe(200);
    const answer = (await response.json()) as {
      token: string;
      permissions: string[];
    };
    expect(answer.permissions).toEqual(["see_orders"]);
    const claims = decodeJwt(answer.token);
    expect(claims).toMatchObject({
      use: "part:on_order",
      permissions: ["see_orders"],
      aud: purchasing.origin,
      sub: buyer.id,
      attributes: { markets: ["DK", "SE"], regions: [] },
      visit,
    });
    expect(claims).not.toHaveProperty("part");
    expect(decodeProtectedHeader(answer.token).typ).toBe("mb-app+jwt");
    expect(await visited(visit)).toMatchObject([
      {
        action: "open_app",
        decision: "allow",
        reason: { visit, part: "on_order", permissions: ["see_orders"] },
      },
    ]);
  });

  it("is not taken by this API, which reads for a whole app's token alone", async () => {
    const tokenOf = async (response: Response) =>
      ((await response.json()) as { token: string }).token;
    const part = await tokenOf(await forPart("on_order"));
    const whole = await tokenOf(await ask(buyer, {}, live.app));
    const keys = await publishedKeys();
    const verify = appTokenVerifier(new URL(BASE), () => Promise.resolve(keys));
    expect(await verify(whole, purchasing)).toBe(buyer.id);
    expect(await verify(part, purchasing)).toBeNull();
    for (const path of ["/api/v1/me", "/api/v1/shell"])
      expect(
        (
          await from(live.app, path, {
            headers: { authorization: `Bearer ${part}` },
          })
        ).status,
      ).toBe(401);
  });

  it.each([
    ["a part it does not provide", "purchasing", "stock", 404],
    ["a name of the prototype", "purchasing", "constructor", 404],
    ["a part behind a permission they lack", "purchasing", "cost", 403],
    ["a part of an app they may not open", "payroll", "pay", 404],
  ] as const)("signs nothing for %s", async (_, name, part, status) => {
    events.length = 0;
    const response = await forPart(part, name);
    expect(response.status).toBe(status);
    const text = await response.text();
    expect(text).not.toContain("eyJ");
    const code = {
      404: name === "payroll" ? "app_not_found" : "app_part_not_found",
      403: "forbidden",
    }[status];
    expect(JSON.parse(text)).toMatchObject({ error: code });
    expect(events).toEqual([
      expect.objectContaining({ decision: "deny", status: code }),
    ]);
  });

  it("counts in the same allowance as the app's own token", async () => {
    const limited = withApps(liveApps, {
      limiter: appTokenLimiter(pool, 1),
    });
    const person = await personOf(await signIn(built, ["buyer"]));
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 10_000)
      await new Promise((resolve) => setTimeout(resolve, left + 100));
    expect((await ask(person, {}, limited.app)).status).toBe(200);
    expect((await ask(person, { part: "on_order" }, limited.app)).status).toBe(
      429,
    );
  }, 90_000);
});

describe("what a page says of its live columns", () => {
  const live = () => unlinked();
  const person: Principal = {
    kind: "person",
    id: "someone",
    roles: ["buyer"],
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: "s1" },
  };
  const both = [
    { app: "purchasing", label: "Purchasing" },
    { app: "payroll", label: "Payroll" },
  ];
  const onOrder = {
    app: "purchasing",
    part: "on_order",
    label: "Purchasing",
    origin: purchasing.origin,
    url: `${purchasing.origin}/metrics-book/provides/see_orders`,
    contract: "trial-1",
    by: "products.product_sku",
    // Only the column the table asks for.
    columns: {
      units: { type: "integer", label: "On order", unit: "units" },
    },
  };

  it("gives a person's own browser the parts they hold, and names the rest", async () => {
    expect(await liveColumns(live(), person, liveApps, liveSections)).toEqual({
      live_parts: { "purchasing.on_order": onOrder },
      live_left_out: both,
    });
  });

  it.each(strangers(person))(
    "gives %s no address of any app",
    async (_, principal) => {
      asked.length = 0;
      const told = await liveColumns(live(), principal, liveApps, liveSections);
      expect(told).toEqual({ live_left_out: both });
      expect(JSON.stringify(told)).not.toContain("example.com");
      expect(asked).toEqual([]);
    },
  );

  it("names no address while what names the rows cannot be checked, and says so", async () => {
    // A catalog the api cannot read: the page still has its own numbers.
    const unreadable = {
      connect: () => Promise.reject(new Error("no connection")),
    } as unknown as typeof pool;
    const told = await liveColumns(
      { ...unlinked(), pool: unreadable },
      person,
      liveApps,
      liveSections,
    );
    expect(told).toEqual({
      live_left_out: both,
      live_unchecked: ["purchasing.on_order"],
    });
    expect(JSON.stringify(told)).not.toContain("example.com");
  });

  it("says nothing without live columns, or while the apps are off", async () => {
    expect(await liveColumns(live(), person, liveApps, [])).toEqual({});
    expect(await liveColumns(live(), person, [], liveSections)).toEqual({});
  });

  it("is in the page's answer, for that person alone", async () => {
    const shown = withApps(liveApps, {}, DEFAULT_UI, [
      { ...page("products/overview", "everyone"), sections: liveSections },
    ]);
    const read = async (cookie: string) =>
      body(
        await from(shown.app, "/api/v1/pages/products/overview", {
          headers: { cookie },
        }),
      );
    expect(await read(buyer.cookie)).toMatchObject({
      live_parts: { "purchasing.on_order": onOrder },
      live_left_out: both,
    });
    const theirs = await read(outsider.cookie);
    expect(theirs).toMatchObject({ live_left_out: both });
    expect(theirs).not.toHaveProperty("live_parts");
  });

  it("is said in a file as not there, once for each app", () => {
    const live = liveSections[0]?.blocks[0]?.table?.live ?? [];
    expect(
      notInTheFile(live, { live_left_out: both }, (label) => label),
    ).toEqual([
      "Live columns from Purchasing are not in this file.",
      "Live columns from Payroll are not in this file.",
    ]);
    expect(notInTheFile(live, {}, (label) => label)).toEqual([]);
  });
});

describe("a key column a run has tagged since the build", () => {
  const tagged = (unmask?: string[]): ProjectApp[] => [
    {
      ...purchasing,
      provides: {
        on_order: { ...provided("see_orders"), ...(unmask && { unmask }) },
      },
    },
  ];
  const reader: Principal = {
    kind: "person",
    id: "reader",
    roles: ["buyer", "pii_reader"],
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: "s1" },
  };
  const id = "dimension:products.product_sku";
  const columns = {
    rows: "products.product_sku",
    columns: [],
    live: [{ from: "purchasing.on_order", column: "units" }],
  };
  /** The three places of a page that send a part its keys. */
  const surfaces: [string, PageCatalog["pages"][number]["sections"]][] = [
    ["a table", [{ blocks: [{ table: columns }] }]],
    ["a drawing", [{ blocks: [{ table: { ...columns, draw: "orders" } }] }]],
    ["a tile", tileSections("purchasing.on_order")],
  ];
  const told = (
    apps: ProjectApp[],
    principal: Principal,
    sections = surfaces[0]?.[1] ?? [],
  ) => liveColumns(unlinked(), principal, apps, sections);
  const token = async (apps: ProjectApp[], roles: string[]) => {
    const person = await personOf(await signIn(built, roles));
    return ask(person, { part: "on_order" }, withApps(apps).app);
  };

  // The catalog is the sync's to write; the api's role only reads it.
  beforeAll(async () => {
    await migrator.query(
      `insert into catalog_node (id, kind, layer, name, attrs)
       values ($1, 'dimension', 'semantic', 'product_sku', $2::jsonb)`,
      [id, JSON.stringify({ type: "text", policy_tags: ["pii"] })],
    );
  });
  afterAll(async () => {
    await migrator.query("delete from catalog_node where id = $1", [id]);
  });

  describe.each(surfaces)("for %s", (_, sections) => {
    it.each([
      ["the part does not list the tag", undefined, ["buyer", "pii_reader"]],
      ["the reader may not unmask it", ["pii"], ["buyer"]],
    ])(
      "gives no address and signs nothing while %s",
      async (_, unmask, roles) => {
        expect(
          await told(tagged(unmask), { ...reader, roles }, sections),
        ).toEqual({
          live_left_out: [{ app: "purchasing", label: "Purchasing" }],
          live_tagged: ["purchasing.on_order"],
        });
        const response = await token(tagged(unmask), roles);
        expect(response.status).toBe(403);
        expect(await body(response)).toMatchObject({ field: "part" });
      },
    );

    it("gives both once the tag is listed and the reader sees it", async () => {
      expect(await told(tagged(["pii"]), reader, sections)).toHaveProperty([
        "live_parts",
        "purchasing.on_order",
      ]);
      const response = await token(tagged(["pii"]), ["buyer", "pii_reader"]);
      expect(response.status).toBe(200);
    });
  });

  it("leaves out what a table's row opens where its key may not leave", async () => {
    const opening = (unmask?: string[]): ProjectApp[] => [
      {
        ...purchasing,
        opens: {
          product: {
            path: "/products/{key}",
            permission: "see_orders",
            entity: "products.product_sku",
            ...(unmask && { unmask }),
          },
        },
      },
    ];
    const open = { app: "purchasing", name: "product" };
    const table = { rows: "products.product_sku", columns: [], open };
    const shown = async (apps: ProjectApp[], roles: string[]) => {
      const [section] = await heldOpens(
        unlinked(),
        { ...reader, roles },
        apps,
        [{ blocks: [{ table }] }],
      );
      return section?.blocks[0]?.table;
    };
    const both = ["buyer", "pii_reader"];
    expect(await shown(opening(["pii"]), both)).toHaveProperty("open", open);
    expect(await shown(opening(), both)).not.toHaveProperty("open");
    expect(await shown(opening(["pii"]), ["buyer"])).not.toHaveProperty("open");
    expect(await shown([], both)).not.toHaveProperty("open");
  });

  it("tells nothing of a table's open to a person without the entry's permission", async () => {
    const apps: ProjectApp[] = [
      {
        ...purchasing,
        opens: {
          product: {
            path: "/products/{key}",
            permission: "see_cost",
            entity: "products.product_sku",
            unmask: ["pii"],
          },
        },
      },
    ];
    const open = { app: "purchasing", name: "product" };
    const table = { rows: "products.product_sku", columns: [], open };
    const shown = async (principal: Principal) => {
      const [section] = await heldOpens(unlinked(), principal, apps, [
        { blocks: [{ table }] },
      ]);
      return section?.blocks[0]?.table;
    };
    // A buyer opens the app and may send the key, and does not hold see_cost.
    expect(await shown(reader)).not.toHaveProperty("open");
    const finance = { ...reader, roles: [...reader.roles, "finance_lead"] };
    expect(await shown(finance)).toHaveProperty("open", open);
    // The menu shows an app to a person's own browser alone, and so does this.
    for (const [, stranger] of strangers(finance))
      expect(await shown(stranger)).not.toHaveProperty("open");
  });

  it("holds a tile's keyed part as a table's, and not a part that takes no key", async () => {
    const [app] = tagged();
    const apps: ProjectApp[] = [
      {
        ...purchasing,
        provides: { ...app?.provides, ad_spend: oneFigure("see_orders") },
      },
    ];
    const told = await liveColumns(
      unlinked(),
      reader,
      apps,
      tileSections("purchasing.on_order", "purchasing.ad_spend"),
    );
    expect(told).toMatchObject({
      live_left_out: [{ app: "purchasing", label: "Purchasing" }],
      live_tagged: ["purchasing.on_order"],
    });
    expect(Object.keys(told.live_parts ?? {})).toEqual(["purchasing.ad_spend"]);
  });
});

describe("a live figure in a tile", () => {
  const person: Principal = {
    kind: "person",
    id: "someone",
    roles: ["buyer"],
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: "s1" },
  };
  const sections = tileSections(
    "purchasing.ad_spend",
    "purchasing.on_order",
    "purchasing.cost",
    "payroll.pay",
  );
  const both = [
    { app: "purchasing", label: "Purchasing" },
    { app: "payroll", label: "Payroll" },
  ];
  const columns = {
    units: { type: "integer", label: "On order", unit: "units" },
  };
  const shared = {
    app: "purchasing",
    label: "Purchasing",
    origin: purchasing.origin,
    url: `${purchasing.origin}/metrics-book/provides/see_orders`,
    contract: "trial-1",
    columns,
  };
  const parts = {
    // No `by`: the part takes no key.
    "purchasing.ad_spend": { ...shared, part: "ad_spend" },
    "purchasing.on_order": {
      ...shared,
      part: "on_order",
      by: "products.product_sku",
    },
  };

  it("gives a person's own browser the parts they hold, with and without by", async () => {
    const told = await liveColumns(unlinked(), person, tileApps, sections);
    expect(told).toStrictEqual({ live_parts: parts, live_left_out: both });
  });

  it.each(strangers(person))(
    "gives %s no address of any app",
    async (_, principal) => {
      asked.length = 0;
      const told = await liveColumns(unlinked(), principal, tileApps, sections);
      expect(told).toEqual({ live_left_out: both });
      expect(JSON.stringify(told)).not.toContain("example.com");
      expect(asked).toEqual([]);
    },
  );

  it("still leaves a part without by out of a table, whose rows' keys it would be sent", async () => {
    const table: PageCatalog["pages"][number]["sections"] = [
      {
        blocks: [
          {
            table: {
              rows: "products.product_sku",
              columns: [],
              live: [{ from: "purchasing.ad_spend", column: "units" }],
            },
          },
        ],
      },
    ];
    const left = { live_left_out: [both[0]] };
    expect(await liveColumns(unlinked(), person, tileApps, table)).toEqual(
      left,
    );
    // Beside a tile of the same part as well.
    expect(
      await liveColumns(unlinked(), person, tileApps, [
        ...tileSections("purchasing.ad_spend"),
        ...table,
      ]),
    ).toEqual(left);
  });

  it("is in the page's answer, for that person alone", async () => {
    const shown = withApps(tileApps, {}, DEFAULT_UI, [
      { ...page("products/overview", "everyone"), sections },
    ]);
    const read = async (cookie: string) =>
      body(
        await from(shown.app, "/api/v1/pages/products/overview", {
          headers: { cookie },
        }),
      );
    expect(await read(buyer.cookie)).toMatchObject({
      live_parts: parts,
      live_left_out: both,
    });
    const theirs = await read(outsider.cookie);
    expect(theirs).toMatchObject({ live_left_out: both });
    expect(theirs).not.toHaveProperty("live_parts");
  });

  it("is signed for with its permission alone, and only for who holds it", async () => {
    const app = withApps(tileApps).app;
    const signed = await ask(buyer, { part: "ad_spend" }, app);
    expect(signed.status).toBe(200);
    expect(await body(signed)).toMatchObject({ permissions: ["see_orders"] });
    expect((await ask(buyer, { part: "cost" }, app)).status).toBe(403);
  });
});

/** Purchasing frames two views, one behind a permission the buyer lacks. */
const viewApps: ProjectApp[] = [
  {
    ...purchasing,
    views: {
      timeline: {
        path: "/views/timeline?sku={key}",
        entity: "products.product_sku",
        permission: "see_orders",
        takes: ["period", "region"],
      },
      cost: { path: "/views/cost", permission: "see_cost" },
    },
  },
  {
    ...payroll,
    views: { pay: { path: "/views/pay", permission: "see_pay" } },
  },
];
const viewFilters: PageCatalog["shell"]["filters"] = [
  { name: "period", kind: "period" },
  { name: "region", kind: "dimension", dimension: "suppliers.region" },
];
const viewSections: PageCatalog["pages"][number]["sections"] = [
  {
    blocks: ["purchasing.timeline", "purchasing.cost", "payroll.pay"].map(
      (view) => ({ app: { view, height: 400 } }),
    ),
  },
];
const timeline = {
  app: "purchasing",
  view: "timeline",
  label: "Purchasing",
  origin: purchasing.origin,
  path: "/views/timeline?sku={key}",
  contract: "trial-1",
  entity: "products.product_sku",
  takes: ["period", "region"],
  permission: "see_orders",
  permission_label: "See purchase orders",
  // Of the three the app lists, the one this person may open.
  links: ["products/overview"],
};
const viewsLeftOut = [
  { app: "purchasing", label: "Purchasing" },
  { app: "payroll", label: "Payroll" },
];

describe("a view of an app on a page", () => {
  const framing = () => withApps(viewApps, { filters: viewFilters });
  const person: Principal = {
    kind: "person",
    id: "someone",
    roles: ["buyer"],
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: "s1" },
  };
  const read = () => unlinked(viewFilters, ["products/overview"]);

  it("gives a person's own browser the views they hold, and names the rest", async () => {
    expect(await liveColumns(read(), person, viewApps, viewSections)).toEqual({
      live_views: { "purchasing.timeline": timeline },
      live_left_out: viewsLeftOut,
    });
  });

  it.each(strangers(person))(
    "gives %s no address of any view",
    async (_, principal) => {
      asked.length = 0;
      const told = await liveColumns(read(), principal, viewApps, viewSections);
      expect(told).toEqual({ live_left_out: viewsLeftOut });
      expect(JSON.stringify(told)).not.toContain("example.com");
      expect(asked).toEqual([]);
    },
  );

  it("says nothing while the apps are off", async () => {
    expect(await liveColumns(read(), person, [], viewSections)).toEqual({});
  });

  it("names a view only the linked apps this person may open", async () => {
    const link = { app: "payroll", opens: "pay" };
    const linking = viewApps.map((app) =>
      app.name === "purchasing" ? { ...app, links: [link] } : app,
    );
    const view = async (roles: string[]) =>
      (await liveColumns(read(), { ...person, roles }, linking, viewSections))
        .live_views?.["purchasing.timeline"];
    expect(await view(["buyer"])).not.toHaveProperty("app_links");
    expect(await view(["buyer", "payroll"])).toHaveProperty("app_links", [
      link,
    ]);
  });

  it("is in the page's answer with the links that person may open", async () => {
    const shown = withApps(viewApps, { filters: viewFilters }, DEFAULT_UI, [
      { ...page("products/overview", "everyone"), sections: viewSections },
      page("finance/margins", ["finance_lead"]),
    ]);
    const answered = async (cookie: string) =>
      body(
        await from(shown.app, "/api/v1/pages/products/overview", {
          headers: { cookie },
        }),
      );
    expect(await answered(buyer.cookie)).toMatchObject({
      live_views: { "purchasing.timeline": timeline },
      live_left_out: viewsLeftOut,
    });
    const theirs = await answered(outsider.cookie);
    expect(theirs).toMatchObject({ live_left_out: viewsLeftOut });
    expect(theirs).not.toHaveProperty("live_views");
    expect(JSON.stringify(theirs)).not.toContain("/views/");
  });

  it("signs for the one view, with its permission alone, and audits it", async () => {
    const visit = randomUUID();
    const target = framing();
    const response = await ask(buyer, { part: "timeline", visit }, target.app);
    expect(response.status).toBe(200);
    const answer = (await response.json()) as {
      token: string;
      permissions: string[];
    };
    expect(answer.permissions).toEqual(["see_orders"]);
    expect(decodeJwt(answer.token)).toMatchObject({
      use: "part:timeline",
      permissions: ["see_orders"],
      aud: purchasing.origin,
      sub: buyer.id,
    });
    expect(await visited(visit)).toMatchObject([
      {
        action: "open_app",
        decision: "allow",
        reason: { visit, part: "timeline", permissions: ["see_orders"] },
      },
    ]);
    const keys = await publishedKeys();
    const verify = appTokenVerifier(new URL(BASE), () => Promise.resolve(keys));
    expect(await verify(answer.token, purchasing)).toBeNull();
  });

  it.each([
    ["a view it does not declare", "purchasing", "calendar", 404],
    ["a view behind a permission they lack", "purchasing", "cost", 403],
    ["a view of an app they may not open", "payroll", "pay", 404],
  ] as const)("signs nothing for %s", async (_, name, part, status) => {
    const response = await ask(buyer, { part, name }, framing().app);
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain("eyJ");
  });

  it("signs for nobody while the apps are off", async () => {
    const off: Ui = {
      ...DEFAULT_UI,
      sections: { ...DEFAULT_UI.sections, off: ["apps"] },
    };
    const target = withApps(viewApps, { filters: viewFilters }, off);
    const response = await ask(buyer, { part: "timeline" }, target.app);
    expect(response.status).toBe(404);
  });

  it("is said in a file as not there, and names no app while apps are off", () => {
    const written = (label: string) => label;
    expect(
      viewNotInTheFile(
        "purchasing.timeline",
        { live_left_out: viewsLeftOut },
        written,
      ),
    ).toEqual({
      app: "purchasing",
      line: "A view from Purchasing is not in this file.",
    });
    expect(
      viewNotInTheFile("purchasing.timeline", {}, written),
    ).toBeUndefined();
  });
});

describe("what a view's address holds, tagged by a run since the build", () => {
  const unmasking = (unmask?: string[]): ProjectApp[] => [
    {
      ...purchasing,
      views: {
        timeline: {
          path: "/views/timeline?sku={key}",
          entity: "products.product_sku",
          permission: "see_orders",
          takes: ["region"],
          ...(unmask && { unmask }),
        },
      },
    },
  ];
  const reader: Principal = {
    kind: "person",
    id: "reader",
    roles: ["buyer", "pii_reader"],
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: "s1" },
  };
  const sections: PageCatalog["pages"][number]["sections"] = [
    { blocks: [{ app: { view: "purchasing.timeline", height: 400 } }] },
  ];
  const nodes = [
    "dimension:products.product_sku",
    "dimension:suppliers.region",
  ];
  const told = (apps: ProjectApp[], principal: Principal) =>
    liveColumns(unlinked(viewFilters), principal, apps, sections);
  const token = async (apps: ProjectApp[], roles: string[]) => {
    const person = await personOf(await signIn(built, roles));
    const target = withApps(apps, { filters: viewFilters });
    return ask(person, { part: "timeline" }, target.app);
  };
  /** Both dimensions in the catalog, the named one tagged. */
  const tag = async (tagged: string) => {
    for (const id of nodes)
      await migrator.query(
        `insert into catalog_node (id, kind, layer, name, attrs)
         values ($1, 'dimension', 'semantic', $2, $3::jsonb)`,
        [
          id,
          id.split(".")[1],
          JSON.stringify({
            type: "text",
            policy_tags: id === tagged ? ["pii"] : [],
          }),
        ],
      );
  };
  afterEach(async () => {
    await migrator.query("delete from catalog_node where id = any($1)", [
      nodes,
    ]);
  });

  describe.each([
    ["the open entity's key", "dimension:products.product_sku"],
    ["a taken filter", "dimension:suppliers.region"],
  ])("on %s", (_, tagged) => {
    it.each([
      ["the view does not list the tag", undefined, ["buyer", "pii_reader"]],
      ["the reader may not unmask it", ["pii"], ["buyer"]],
    ])(
      "gives no address and signs nothing while %s",
      async (_, unmask, roles) => {
        await tag(tagged);
        expect(await told(unmasking(unmask), { ...reader, roles })).toEqual({
          live_left_out: [{ app: "purchasing", label: "Purchasing" }],
          live_tagged: ["purchasing.timeline"],
        });
        const response = await token(unmasking(unmask), roles);
        expect(response.status).toBe(403);
        expect(await body(response)).toMatchObject({ field: "part" });
      },
    );

    it("gives both once the tag is listed and the reader sees it", async () => {
      await tag(tagged);
      const roles = ["buyer", "pii_reader"];
      expect(await told(unmasking(["pii"]), reader)).toHaveProperty([
        "live_views",
        "purchasing.timeline",
      ]);
      expect((await token(unmasking(["pii"]), roles)).status).toBe(200);
    });
  });
});

it("holds a press to the version that the person's own menu shows", async () => {
  const service = createPageService({
    pages: catalog,
    pool,
    authorizer: counting,
    catalog: { names: () => [], attributes: () => Promise.resolve(null) },
    catalogService: {} as unknown as Parameters<
      typeof createPageService
    >[0]["catalogService"],
    audit,
  });
  const person: Principal = {
    kind: "person",
    id: buyer.id,
    roles: ["buyer"],
    attributes: { markets: ["DK"] },
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: "s1" },
  };
  const shown = async (who: Principal) =>
    (await service.getWebShell(who)).apps?.find(
      ({ name }) => name === "purchasing",
    )?.version;
  const now = (who: Principal, name = "purchasing") =>
    service.appVersion(who, name);
  const version = await now(person);
  expect(version).toBeDefined();
  expect(await shown(person)).toBe(version);
  // Other permissions, values or another person: another menu.
  for (const other of [
    { ...person, roles: ["viewer"] },
    { ...person, attributes: { markets: ["SE"] } },
    { ...person, id: outsider.id },
  ])
    expect(await now(other)).not.toBe(version);
  // Whoever is shown no app has no version to press with.
  expect(await now({ ...person, roles: ["sales_viewer"] })).toBeUndefined();
  expect(await now({ ...person, via: "cli" })).toBeUndefined();
  expect(await now(person, "payroll")).toBeUndefined();
  expect(await now(person, "nowhere")).toBeUndefined();
});

it("names the menu only the linked apps it may open, and holds a press to that", async () => {
  const link = { app: "payroll", opens: "pay" };
  const service = createPageService({
    pages: { ...catalog, apps: [{ ...purchasing, links: [link] }, payroll] },
    pool,
    authorizer: counting,
    catalog: { names: () => [], attributes: () => Promise.resolve(null) },
    catalogService: {} as unknown as Parameters<
      typeof createPageService
    >[0]["catalogService"],
    audit,
  });
  for (const [roles, sent] of [
    [["buyer"], undefined],
    [["buyer", "payroll"], [link]],
  ] as const) {
    const who: Principal = {
      kind: "person",
      id: buyer.id,
      roles: [...roles],
      attributes: {},
      via: "browser",
      client_id: null,
      connection: { kind: "session", id: "s1" },
    };
    const shown = (await service.getWebShell(who)).apps?.find(
      ({ name }) => name === "purchasing",
    );
    expect(shown?.app_links).toEqual(sent);
    expect(await service.appVersion(who, "purchasing")).toBe(shown?.version);
  }
});

describe("a paused app", () => {
  const pause = (name: string) =>
    migrator.query(
      "insert into paused(name,paused_by) values($1,'operator') on conflict do nothing",
      [name],
    );
  const resume = () =>
    migrator.query("delete from paused where name in ('purchasing','payroll')");
  afterEach(resume);

  it("signs for nobody, and answers who may not open it as an app that is not there", async () => {
    await pause("purchasing");
    await pause("payroll");
    events.length = 0;
    const refused = await ask(buyer);
    expect(refused.status).toBe(409);
    expect(await body(refused)).toMatchObject({
      error: "apps.paused",
      field: "name",
    });
    expect(events).toEqual([
      expect.objectContaining({ decision: "deny", status: "apps.paused" }),
    ]);
    // Also where the page names another origin or a part that is not there.
    for (const over of [{ origin: payroll.origin }, { part: "absent" }])
      expect((await body(await ask(buyer, over))).error).toBe("apps.paused");
    // A pause says nothing to who could not open it before.
    const missing = await ask(outsider, { name: "absent" });
    for (const [who, name] of [
      [outsider, "purchasing"],
      [outsider, "payroll"],
      [buyer, "payroll"],
    ] as const) {
      const hidden = await ask(who, { name });
      expect(hidden.status).toBe(missing.status);
      expect((await body(hidden)).error).toBe("app_not_found");
    }
    await resume();
    expect((await ask(buyer)).status).toBe(200);
  });

  it("signs for nobody while the database cannot say whether it is paused", async () => {
    const target = withApps(apps, {
      pool: {
        query: () => Promise.reject(new Error("down")),
        connect: () => Promise.reject(new Error("down")),
      } as unknown as typeof pool,
    });
    expect((await ask(buyer, {}, target.app)).status).toBe(503);
  });

  it("names who paused it in the navigation alone, never with their address or reason", async () => {
    const admin = await personOf(await signIn(built, ["admin"]));
    const reason = "Seen ordering the same stock twice";
    const named = async (name: string | null) => {
      const { rows } = await migrator.query<{ email: string }>(
        'update "user" set name=coalesce($2,email) where id=$1 returning email',
        [admin.id, name],
      );
      return rows[0]?.email ?? "";
    };
    await named("Example Admin");
    await migrator.query(
      "insert into paused(name,paused_by,reason) values('purchasing',$1,$2)",
      [admin.id, reason],
    );
    // The second is a sign-in without a name, which stores the address as one.
    for (const [name, told] of [
      ["Example Admin", "Example Admin"],
      [null, "An administrator"],
    ] as const) {
      const email = await named(name);
      const refused = await (await ask(buyer)).text();
      expect(JSON.parse(refused)).toMatchObject({
        // The web app hands this on to the app's own page, so it names nobody.
        message: "Purchasing is paused.",
      });
      expect(refused).not.toContain(told);
      const { answer, text } = await shell(buyer.cookie);
      expect(answer.apps).toEqual([
        expect.objectContaining({
          paused: { by: told, at: expect.any(String) as string },
        }),
      ]);
      for (const seen of [refused, text]) {
        expect(seen).not.toContain(email);
        expect(seen).not.toContain(reason);
      }
    }
  });

  it("is marked in the navigation and among the apps, and its frame is another version", async () => {
    const before = await shell(buyer.cookie);
    expect(before.text).not.toContain('"paused"');
    await pause("purchasing");
    await pause("payroll");
    const { answer, text } = await shell(buyer.cookie);
    // Who paused it has no row here, so no name either.
    const paused = {
      by: "An administrator",
      at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.+Z$/u) as string,
    };
    expect(answer.apps).toEqual([
      expect.objectContaining({ name: "purchasing", paused }),
    ]);
    expect(answer.apps?.[0]?.version).not.toBe(
      before.answer.apps?.[0]?.version,
    );
    expect(answer.groups[0]?.pages).toHaveLength(2);
    for (const entry of answer.groups[0]?.pages ?? [])
      expect(entry).toMatchObject({ app: "purchasing", paused });
    // Nobody is told of the pause of an app they may not open.
    expect(text).not.toContain("payroll");
    expect((await shell(outsider.cookie)).text).not.toContain('"paused"');
  });
});
