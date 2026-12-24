import pg from "pg";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  API,
  authorizer,
  BASE,
  body,
  build,
  declaration,
  from,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { roleUrl } from "../../test/database.js";
import type { Principal } from "../access/principal.js";
import { createAskLimits } from "../ask/limits.js";
import { createAuditLog } from "../audit/audit-log.js";
import { requireOAuthGrant } from "../services/admin-action.js";
import { deadlinedPool } from "../services/deadlined-pool.js";
import { ServiceError } from "../services/query.js";

// The three routes of AI spend over HTTP, and what a limits:write token opens.

const account = declaration({
  credential_kinds: ["api_key"],
  roles: ["admin"],
});
const audit = createAuditLog(
  new pg.Pool({ connectionString: roleUrl("audit_writer") }),
  pool,
);
// The routes mount only with both services; no test here sends a question.
const notAsked = () => Promise.reject(new Error("no question is asked here"));
const on = build([account], {}, undefined, {
  ask: { ask: notAsked, read: notAsked, rate: notAsked },
  askLimits: createAskLimits({
    pool: deadlinedPool(roleUrl("api_rw")),
    authorizer,
    audit,
    baseUrl: new URL(BASE),
    provider: "anthropic",
  }),
});
/** A project that does not turn Ask AI in search on. */
const off = build([account]);

const ROUTES = [
  ["GET", "/ask-in-search/use", undefined],
  ["GET", "/ask-in-search/limits", undefined],
  ["PUT", "/ask-in-search/limits", { project_month_micro_usd: 10_000_000 }],
] as const;
/** The routes a person's question goes through, each with a body it takes. */
const ASKS = [
  ["POST", "/ask-in-search/ask", { question: "How much did we sell?" }],
  [
    "POST",
    "/ask-in-search/ask/read",
    {
      kind: "kpi_tiles",
      metrics: ["ecommerce_sales.total_net_sales_excl_vat"],
      rows: null,
      columns: null,
      values: [],
      period: null,
      compare: null,
    },
  ],
  [
    "POST",
    "/ask-in-search/00000000-0000-4000-8000-000000000000/rating",
    { right: true },
  ],
] as const;

function call(
  app: typeof on.app,
  [method, path, sent]: readonly [string, string, object | undefined],
  headers: Record<string, string>,
) {
  return from(app, `${API}${path}`, {
    method,
    headers: {
      ...headers,
      ...(sent === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(sent === undefined ? {} : { body: JSON.stringify(sent) }),
  });
}

const form = (values: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(values).toString(),
});

/** mb's token for a person, from the device flow, holding these scopes. */
async function cliToken(cookie: string, scope: string): Promise<string> {
  const device = await body(
    await from(
      on.app,
      "/api/auth/device/code",
      form({ client_id: "mb-cli", resource: API, scope }),
    ),
  );
  const userCode = z.string().parse(device.user_code);
  const steps: Record<string, string>[] = [
    { user_code: userCode },
    { user_code: userCode, decision: "approve" },
  ];
  for (const fields of steps) {
    const posted = form(fields);
    const approved = await from(on.app, "/device", {
      ...posted,
      headers: { ...posted.headers, cookie, origin: BASE },
    });
    expect(approved.status).toBe(200);
  }
  const token = await body(
    await from(
      on.app,
      "/api/auth/oauth2/token",
      form({
        client_id: "mb-cli",
        resource: API,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: z.string().parse(device.device_code),
      }),
    ),
  );
  return z.string().parse(token.access_token);
}

it.each([...ROUTES, ...ASKS])("%s %s needs a credential", async (...route) => {
  const response = await call(on.app, route, { origin: BASE });
  expect(response.status).toBe(401);
});

it.each([...ROUTES, ...ASKS])(
  "%s %s refuses a signed-in browser's request from another site",
  async (...route) => {
    const cookie = await signIn(on, ["admin"]);
    const response = await call(on.app, route, {
      cookie,
      origin: "https://elsewhere.example.com",
      "sec-fetch-site": "cross-site",
    });
    expect(response.status).toBe(403);
  },
);

it.each(ROUTES)("%s %s is not there where Ask AI is off", async (...route) => {
  const cookie = await signIn(off, ["admin"]);
  const response = await call(off.app, route, { cookie, origin: BASE });
  expect(response.status).toBe(404);
});

it("audits a person who may not read or change the limits", async () => {
  const cookie = await signIn(on, ["viewer"]);
  const me = await body(
    await from(on.app, `${API}/me`, { headers: { cookie } }),
  );
  for (const route of ROUTES.slice(1)) {
    const response = await call(on.app, route, { cookie, origin: BASE });
    expect(response.status).toBe(403);
  }
  const { rows } = await migrator.query(
    `select action, decision, reason from audit_event
     where principal_id=$1 and resource_id='ask_in_search' order by at`,
    [me.id],
  );
  expect(rows).toEqual(
    ["get_ask_limits", "set_ask_limits"].map((action) => ({
      action,
      decision: "deny",
      reason: "ask_in_search.admin_required",
    })),
  );
});

it("refuses an admin viewing as someone else, and audits it", async () => {
  const admin = await signIn(on, ["admin"]);
  const viewer = await signIn(on, ["viewer"]);
  const target = await body(
    await from(on.app, `${API}/me`, { headers: { cookie: viewer } }),
  );
  const entered = await from(on.app, "/api/auth/impersonation/start", {
    method: "POST",
    headers: {
      cookie: admin,
      origin: BASE,
      "content-type": "application/json",
    },
    body: JSON.stringify({ person_id: target.id }),
  });
  expect(entered.status).toBe(200);
  const viewing = entered.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
  for (const route of ROUTES) {
    const response = await call(on.app, route, {
      cookie: viewing,
      origin: BASE,
    });
    expect(response.status).toBe(403);
    expect((await body(response)).code).toBe("access.impersonation_read_only");
  }
  const { rows } = await migrator.query(
    `select resource_id, decision from audit_event
     where principal_id=$1 and status='access.impersonation_read_only'
     order by id`,
    [target.id],
  );
  expect(rows).toEqual(
    ROUTES.map(([method]) => ({
      resource_id: `${method} ${new URL(API).pathname}/ask-in-search`,
      decision: "deny",
    })),
  );
});

it("opens nothing of access:write with limits:write, and no limit with access:write", async () => {
  await on.sync();
  const cookie = await signIn(on, ["admin"]);
  const limitsToken = await cliToken(cookie, "metrics:read limits:write");
  const accessToken = await cliToken(cookie, "metrics:read access:write");
  const keys = `/admin/service-accounts/${account.name}/api-keys`;
  const limit = ROUTES[2];
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
  const code = async (response: Response) =>
    (await body(response)).error ?? response.status;

  const keyWithLimits = await call(
    on.app,
    ["POST", keys, {}],
    bearer(limitsToken),
  );
  expect(keyWithLimits.status).toBe(403);
  const limitWithAccess = await call(on.app, limit, bearer(accessToken));
  expect(limitWithAccess.status).toBe(403);
  expect(await code(limitWithAccess)).toBe("access.scope_required");

  expect((await call(on.app, limit, bearer(limitsToken))).status).toBe(200);
  expect(
    (await call(on.app, ["POST", keys, {}], bearer(accessToken))).status,
  ).toBe(201);
});

describe("one scope for one kind of change", () => {
  const holding = (scopes: string[]): Principal => ({
    kind: "person",
    id: "p",
    roles: ["admin"],
    attributes: {},
    via: "api",
    client_id: "mb-cli",
    scopes,
    connection: {
      kind: "oauth",
      id: "mb-cli",
      sessionId: "s",
      issuedAt: Date.now() - 1000,
      expiresAt: Date.now() + 60_000,
    },
  });
  const refuse = () => new ServiceError(403, "forbidden", "no");
  const may = (
    held: string,
    needed: "access:write" | "limits:write",
    curation = false,
  ) => {
    try {
      requireOAuthGrant(holding(["metrics:read", held]), refuse, {
        baseUrl: new URL(BASE),
        scope: needed,
        curation,
      });
      return true;
    } catch {
      return false;
    }
  };

  it("lets access:write change access and curation and no limit", () => {
    expect(may("access:write", "access:write")).toBe(true);
    expect(may("access:write", "access:write", true)).toBe(true);
    expect(may("access:write", "limits:write")).toBe(false);
  });

  it("lets limits:write change a limit and neither access nor curation", () => {
    expect(may("limits:write", "limits:write")).toBe(true);
    expect(may("limits:write", "access:write")).toBe(false);
    expect(may("limits:write", "access:write", true)).toBe(false);
  });
});
