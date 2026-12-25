import { createMetricOwners } from "../src/services/metric-owners.js";
import { grantAccess, resetAccessFixtures } from "./database-grants.js";
import { createAdminPeople } from "../src/services/admin-people.js";
import { noAccessRoles, noAssistantRights } from "./no-access-roles.js";
import { noActionRights } from "./no-action-rights.js";
import { signInAudit } from "./sign-in-audit.js";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { symmetricDecrypt } from "better-auth/crypto";
import { Hono } from "hono";
import { decodeJwt, decodeProtectedHeader, importJWK, SignJWT } from "jose";
import pg from "pg";
import { afterAll, expect, vi } from "vitest";
import type {
  AppDeclaration,
  AssignmentRule,
} from "../src/access/project-access.js";
import { syncDeclaredApps } from "../src/auth/declared-apps.js";
import { createAuthorizer } from "../src/access/authorize.js";
import { createApp, type AppEnv } from "../src/app.js";
import { createAuditLog } from "../src/audit/audit-log.js";
import { createAdminActions } from "../src/services/admin-action.js";
import { createOpsAction } from "../src/services/ops-action.js";
import { createRateLimiter } from "../src/services/rate-limit.js";
import { createAuditRead } from "../src/services/audit-read.js";
import { createConnections } from "../src/services/connections.js";
import { createAuth } from "../src/auth/auth.js";
import { createAuthenticate, resourcesFor } from "../src/auth/authenticate.js";
import { logger } from "./log-sink.js";
import { cerbosUrl, roleUrl } from "./database.js";

// Each flow is a dozen requests, each through Postgres, and the suites run
// beside other agents' builds: 120 s passes on a machine with a load average
// of 40, where the 5 s default fails a flow that takes 2 s alone.
vi.setConfig({ testTimeout: 120_000 });

export const BASE = "http://localhost:3000";
export const ISSUER = `${BASE}/api/auth`;
export const MCP = `${BASE}/api/mcp`;
export const API = `${BASE}/api/v1`;
export const METADATA = `${BASE}/.well-known/oauth-protected-resource/api/mcp`;
const REDIRECT = "https://claude.example/callback";
// The same secret as the OAuth tests, so the signing key they stored decrypts.
export const SECRET =
  "the-oauth-tests-keep-one-secret-so-their-jwks-key-decrypts";
const DOMAIN = `authenticate-${randomUUID()}.example.com`;

export const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
export const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const clientIds: string[] = [];
const addresses: string[] = [];
export const assignments: AssignmentRule[] = [];
/** The apps this project declares (access/apps.yml): declareApp adds one. */
export const apps = new Map<string, AppDeclaration>();
export const auth = createAuth({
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
  access: { assignments, serviceAccounts: new Map(), apps },
  providers: {},
});
export const act = createAdminActions({
  baseUrl: new URL(BASE),
  authorizer: createAuthorizer(cerbosUrl()),
  audit: createAuditLog(auditPool, pool),
});
/** The stack's operations as services/ops-runtime.ts guards them, for a route that stands in for /api/v1/ops. */
export const opsAct = createOpsAction({
  authorizer: createAuthorizer(cerbosUrl()),
  audit: createAuditLog(auditPool, pool),
  limiter: createRateLimiter(pool),
});
export const app: Hono<AppEnv> = createApp({
  pool,
  gitSha: "3b5aa24".padEnd(40, "0"),
  engineHealth: () => Promise.resolve({ ok: true }),
  logger,
  auth,
  connections: createConnections({ pool, access: auth.access, act }),
  auditRead: createAuditRead({ pool, act }),
  adminPeople: createAdminPeople({
    accessRoles: noAccessRoles,
    assistantRights: noAssistantRights,
    actionRights: noActionRights,
    authorizer: createAuthorizer(cerbosUrl()),
    metricOwners: createMetricOwners({
      pool,
      logger,
      authorizer: createAuthorizer(cerbosUrl()),
      baseUrl: new URL("http://localhost:3000"),
      catalog: { names: () => [], attributes: () => Promise.resolve(null) },
    }),
    pool,
    access: auth.access,
    act,
    logger,
    audit: signInAudit,
  }),
});

// /api/v1 has no route yet. This one stands in for it, to try the resource
// that takes the session cookie and the api audience.
export const authenticate = createAuthenticate(auth, null);
export const resources = resourcesFor(new URL(BASE));
export const rest = new Hono();
rest.get("/api/v1/whoami", async (c) =>
  c.json(await authenticate(c, resources.api)),
);

afterAll(async () => {
  await resetAccessFixtures();
  await migrator.query("delete from oauth_client where client_id = any($1)", [
    clientIds,
  ]);
  await migrator.query("delete from rate_limit where key like any($1)", [
    addresses.map((address) => `${address}|%`),
  ]);
  await migrator.query(
    'delete from audit_event where preview_actor_id in (select id from "user" where email like $1)',
    [`%@${DOMAIN}`],
  );
  await migrator.query(`delete from "user" where email like $1`, [
    `%@${DOMAIN}`,
  ]);
  await Promise.all([pool.end(), migrator.end(), auditPool.end()]);
});

/** Every request from an address of its own through the trusted proxy, so the provider's rate limits count no other test's. */
export function send(
  path: string,
  init: RequestInit = {},
  address = freshAddress(),
  target: Hono | Hono<AppEnv> = app,
) {
  const headers = new Headers(init.headers);
  headers.set("x-forwarded-for", address);
  return target.request(
    path,
    { ...init, headers },
    { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
  );
}

/** An address no other request has, cleared from the rate limits afterwards. */
export function freshAddress(): string {
  const octets = [0, 0, 0].map(() => String(randomInt(1, 255)));
  const address = `10.${octets.join(".")}`;
  addresses.push(address);
  return address;
}

export async function json(
  response: Response,
): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null)
    throw new Error("expected a JSON object");
  return Object.fromEntries(Object.entries(body));
}

/** A person a rule names who has not signed in yet, so their assignment is pending. */
export async function invitePerson(roles = ["viewer"]) {
  // Empty fixture roles mean no policy permissions; database grants require a role.
  if (roles.length === 0) roles = ["no_permissions"];
  const email = `${randomUUID()}@${DOMAIN}`;
  const rule: AssignmentRule = { email, roles };
  assignments.push(rule);
  await grantAccess(assignments);
  return { email, rule };
}

/** A person a rule names, signed in with the dev sign-in: their address, rule and cookie. */
export async function signIn(roles = ["viewer"]) {
  const { email, rule } = await invitePerson(roles);
  const signedIn = await send("/api/auth/dev/sign-in", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
  expect(signedIn.status).toBe(200);
  const cookie = signedIn.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
  return { email, rule, cookie };
}

/** A public client, registered as a connector registers itself. */
export async function register(scope?: string): Promise<string> {
  const registered = await send("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Test MCP client",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      ...(scope === undefined ? {} : { scope }),
    }),
  });
  expect(registered.status).toBe(201);
  const client = String((await json(registered)).client_id);
  clientIds.push(client);
  return client;
}

/** Where a declared app's sign-in comes back to, the same as a registered client's. */
export const APP_REDIRECT = REDIRECT;

/**
 * An app the project declares, with its client made as main.ts makes it at
 * start: only this app's client, since the tests share one database.
 */
export async function declareApp(
  over: Partial<AppDeclaration> = {},
): Promise<AppDeclaration & { client: string }> {
  const name = over.name ?? `t${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const declared: AppDeclaration = {
    name,
    redirect_uris: [REDIRECT],
    origins: [`https://${name}.example.com`],
    scopes: ["profile", "offline_access", "metrics:read"],
    ...over,
  };
  apps.set(name, declared);
  clientIds.push(`app:${name}`);
  await auth.$context;
  await syncDeclaredApps(pool, auth.access, API, [`app:${name}`]);
  return { ...declared, client: `app:${name}` };
}

/** The project no longer declares the app, and the api has started again. */
export async function undeclareApp(name: string): Promise<void> {
  apps.delete(name);
  await syncDeclaredApps(pool, auth.access, API, [`app:${name}`]);
}

/**
 * The headers a browser puts on a form posted from `page`, which is what the
 * Fetch spec gives them: the page's own origin, except under Referrer-Policy
 * no-referrer, which makes it "null". A test that posts a page's form sends
 * these, so a page whose policy hides the Origin fails here as it would for a
 * person.
 */
export function formPostHeaders(page: Response): Record<string, string> {
  const policy = page.headers.get("referrer-policy");
  return {
    origin: policy === "no-referrer" ? "null" : BASE,
    "sec-fetch-site": "same-origin",
  };
}

/** The consent page a person is sent to for the client, as they see it. */
export async function consentPageFor(
  client: string,
  cookie: string,
  scope: string,
  resource = MCP,
  redirect = REDIRECT,
) {
  const verifier = randomBytes(32).toString("base64url");
  const authorized = await send(
    `/api/auth/oauth2/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: client,
      redirect_uri: redirect,
      scope,
      state: "state-1",
      resource,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    }).toString()}`,
    { headers: { cookie } },
  );
  expect(authorized.status).toBe(302);
  const consent = new URL(authorized.headers.get("location") ?? "", BASE);
  // A client already allowed is sent straight back with its code.
  if (consent.pathname !== "/consent") return { verifier, consent };
  const page = await send(`${consent.pathname}${consent.search}`, {
    headers: { cookie },
  });
  expect(page.status).toBe(200);
  return { verifier, consent, page };
}

/** The person presses Allow for the client: an authorization code not yet redeemed, and the verifier that redeems it. */
export async function approve(
  client: string,
  cookie: string,
  scope: string,
  resource = MCP,
) {
  const { verifier, consent, page } = await consentPageFor(
    client,
    cookie,
    scope,
    resource,
  );
  if (page === undefined)
    return {
      code: consent.searchParams.get("code") ?? "",
      verifier,
      askedForConsent: false,
    };
  const allowed = await send("/consent", {
    method: "POST",
    headers: {
      cookie,
      ...formPostHeaders(page),
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      decision: "allow",
      oauth_query: consent.search.slice(1),
    }).toString(),
  });
  expect(allowed.status).toBe(303);
  const code = new URL(allowed.headers.get("location") ?? "", BASE)
    .searchParams;
  return { code: code.get("code") ?? "", verifier, askedForConsent: true };
}

/** The token endpoint's answer to an authorization code. */
export const redeem = (
  client: string,
  code: string,
  verifier: string,
  resource = MCP,
) =>
  send("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client,
      redirect_uri: REDIRECT,
      code,
      code_verifier: verifier,
      resource,
    }).toString(),
  });

/**
 * The whole OAuth flow of a person a rule names: sign in, register a client,
 * authorize, press Allow, exchange the code. What the client holds at the end.
 * `again` connects a person already signed in to a client already registered.
 */
export async function connect(
  scope = "metrics:read offline_access",
  again?: { signedIn: Awaited<ReturnType<typeof signIn>>; client: string },
) {
  const { email, rule, cookie } = again?.signedIn ?? (await signIn());
  const client = again?.client ?? (await register());
  const { code, verifier, askedForConsent } = await approve(
    client,
    cookie,
    scope,
  );
  const exchanged = await redeem(client, code, verifier);
  expect(exchanged.status).toBe(200);
  const tokens = await json(exchanged);
  const accessToken = String(tokens.access_token);
  return {
    email,
    rule,
    cookie,
    client,
    accessToken,
    askedForConsent,
    refreshToken: String(tokens.refresh_token),
    claims: decodeJwt(accessToken),
    header: decodeProtectedHeader(accessToken),
  };
}

export type Connection = Awaited<ReturnType<typeof connect>>;

/**
 * A token signed with the provider's real key, with the claims of a real one
 * changed as asked (undefined leaves a claim out), so a refusal can only be
 * for the change.
 */
export async function forge(
  from: Pick<Connection, "header" | "claims">,
  changes: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
): Promise<string> {
  const { rows } = await pool.query<{ private_key: string }>(
    "select private_key from jwks where id = $1",
    [from.header.kid],
  );
  const encrypted: unknown = JSON.parse(rows[0]?.private_key ?? "null");
  const stored = await symmetricDecrypt({
    key: (await auth.$context).secretConfig,
    data: String(encrypted),
  });
  const key = await importJWK(JSON.parse(stored), "EdDSA");
  const claims = Object.fromEntries(
    Object.entries({ ...from.claims, ...changes }).filter(
      ([, value]) => value !== undefined,
    ),
  );
  return new SignJWT(claims)
    .setProtectedHeader({
      alg: "EdDSA",
      kid: String(from.header.kid),
      typ: "at+jwt",
      ...header,
    })
    .sign(key);
}

export const INITIALIZE = (protocolVersion: string) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  },
});

export function mcp(
  token: string | null,
  init: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    path?: string;
    app?: typeof app;
  } = {},
) {
  return send(
    init.path ?? "/api/mcp",
    {
      method: init.method ?? "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        host: "localhost:3000",
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        ...init.headers,
      },
      body:
        init.method === "GET" || init.method === "DELETE"
          ? undefined
          : JSON.stringify(init.body ?? INITIALIZE(LATEST_PROTOCOL_VERSION)),
    },
    freshAddress(),
    init.app,
  );
}

/** Only the challenge and the status: every refusal of a token reads the same. */
export async function refusal(response: Response) {
  expect(await response.json()).toEqual({
    error: response.status === 401 ? "unauthorized" : "forbidden",
  });
  return [response.status, response.headers.get("www-authenticate")];
}

export const INVALID = [
  401,
  `Bearer error="invalid_token", resource_metadata="${METADATA}"`,
];
