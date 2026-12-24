import { createMetricOwners } from "../src/services/metric-owners.js";
import { grantAccess, resetAccessFixtures } from "./database-grants.js";
import { createAdminPeople } from "../src/services/admin-people.js";
import { noAccessRoles, noAssistantRights } from "./no-access-roles.js";
import { noActionRights } from "./no-action-rights.js";
import { signInAudit } from "./sign-in-audit.js";
import { createPreferences } from "../src/services/preferences.js";
import { randomInt, randomUUID } from "node:crypto";
import { Hono } from "hono";
import {
  calculateJwkThumbprint,
  exportJWK,
  generateKeyPair,
  type JWK,
  SignJWT,
} from "jose";
import pg from "pg";
import { afterAll, expect } from "vitest";
import { createAdminActions } from "../src/services/admin-action.js";
import { createAuditRead } from "../src/services/audit-read.js";
import { createConnections } from "../src/services/connections.js";
import { createServiceAccountKeys } from "../src/services/service-account-keys.js";
import { createAuthorizer } from "../src/access/authorize.js";
import type {
  AssignmentRule,
  ServiceAccountDeclaration,
} from "../src/access/project-access.js";
import { createApp, type AppDeps, type AppEnv } from "../src/app.js";
import { createAuditLog } from "../src/audit/audit-log.js";
import { apiKeyRuntime } from "../src/auth/api-keys.js";
import { createAuth } from "../src/auth/auth.js";
import { createAuthenticate, resourcesFor } from "../src/auth/authenticate.js";
import {
  clientIdOf,
  syncServiceAccounts,
} from "../src/auth/service-accounts.js";
import { type Logger } from "../src/log.js";
import { logger } from "./log-sink.js";
import { cerbosUrl, roleUrl } from "./database.js";

export const BASE = "http://localhost:3000";
export const TOKEN_URL = `${BASE}/api/auth/oauth2/token`;
export const API = `${BASE}/api/v1`;
export const MCP = `${BASE}/api/mcp`;
export const AUDIENCES = [API, MCP];
const JWT_BEARER = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
// The same secret as the other OAuth tests, so the signing key they stored decrypts.
const SECRET = "the-oauth-tests-keep-one-secret-so-their-jwks-key-decrypts";
const DOMAIN = `service-account-${randomUUID()}.example.com`;

export const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
export const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
export const authorizer = createAuthorizer(cerbosUrl());
const people: AssignmentRule[] = [];
const names: string[] = [];
const addresses: string[] = [];

afterAll(async () => {
  await resetAccessFixtures();
  await migrator.query(
    `delete from query_rate where principal_id in
       (select 'api_key:' || id from service_account_api_key where account = any($1))`,
    [names],
  );
  await migrator.query(
    "delete from service_account_api_key where account = any($1)",
    [names],
  );
  await migrator.query("delete from service_account where name = any($1)", [
    names,
  ]);
  await migrator.query("delete from oauth_client where client_id = any($1)", [
    names.map((name) => `sa:${name}`),
  ]);
  await migrator.query("delete from audit_event where resource_id = any($1)", [
    names.map((name) => `service_account:${name}`),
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

export function declaration(
  over: Partial<ServiceAccountDeclaration> = {},
): ServiceAccountDeclaration {
  const name = `t${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  names.push(name);
  return {
    name,
    owner: "owner@example.com",
    roles: ["viewer"],
    attributes: { markets: ["DK"] },
    credential_kinds: ["key_pair"],
    max_key_age_days: 90,
    ...over,
  };
}

/** An app over the shared database that declares exactly these accounts, with the /api/v1/whoami stand-in. */
export function build(
  declarations: ServiceAccountDeclaration[],
  keyDeps: Partial<Parameters<typeof createServiceAccountKeys>[0]> = {},
  appLogger: Logger = logger,
  /** Services this test adds to the app. */
  extra: Partial<AppDeps> = {},
) {
  const access = {
    assignments: people,
    serviceAccounts: new Map(declarations.map((each) => [each.name, each])),
    apps: new Map(),
  };
  const act = createAdminActions({
    baseUrl: new URL(BASE),
    authorizer,
    audit: createAuditLog(auditPool, pool),
  });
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
    logger: appLogger,
    access,
    providers: {},
  });
  const app: Hono<AppEnv> = createApp({
    pool,
    gitSha: "3b5aa24".padEnd(40, "0"),
    logger: appLogger,
    auth,
    apiKeys: apiKeyRuntime(pool),
    serviceAccountKeys: createServiceAccountKeys({
      baseUrl: new URL(BASE),
      pool,
      authorizer,
      audit: createAuditLog(auditPool, pool),
      access,
      ...keyDeps,
    }),
    preferences: createPreferences({
      pool,
      authorizer,
      audit: createAuditLog(auditPool, pool),
    }),
    connections: createConnections({ pool, access, act }),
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
      access: access,
      act,
      logger,
      audit: signInAudit,
    }),
    ...extra,
  });
  // /api/v1 has no data route yet; this one stands in for it.
  const authenticate = createAuthenticate(auth, apiKeyRuntime(pool));
  const { api, mcp } = resourcesFor(new URL(BASE));
  const rest = new Hono();
  rest.get("/api/v1/whoami", async (c) => c.json(await authenticate(c, api)));
  // And the connector's, which takes tokens only.
  rest.get("/api/mcp/whoami", async (c) => c.json(await authenticate(c, mcp)));
  // What main.ts does at start, limited to these accounts' clients: the tests
  // share one database with others, and a full sync would disable theirs.
  // Starting auth first seeds the resources the clients link to, as
  // ensureSigningKey does in main.ts; a fresh database has none before it.
  const sync = async (
    scope = declarations.map((each) => clientIdOf(each.name)),
  ) => {
    await auth.$context;
    await syncServiceAccounts(pool, access, AUDIENCES, scope);
  };
  return { app, rest, sync, access, auth };
}
export type Built = ReturnType<typeof build>;

/** An address no other request has, cleared from the rate limits afterwards. */
export function freshAddress(): string {
  const address = `10.${[0, 0, 0].map(() => String(randomInt(1, 255))).join(".")}`;
  addresses.push(address);
  return address;
}

/** A request from this address through the trusted proxy (127.0.0.1). */
export async function from(
  target: Hono | Built["app"],
  path: string,
  init: RequestInit = {},
  address = freshAddress(),
) {
  const headers = new Headers(init.headers);
  headers.set("x-forwarded-for", address);
  return await target.request(
    path,
    { ...init, headers },
    { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
  );
}

export async function body(
  response: Response,
): Promise<Record<string, unknown>> {
  const parsed: unknown = await response.json();
  if (typeof parsed !== "object" || parsed === null)
    throw new Error("expected a JSON object");
  return Object.fromEntries(Object.entries(parsed));
}

/** A person a rule names, signed in with the dev sign-in: their cookie. */
export async function signIn(
  built: Built,
  roles: string[],
  attributes?: Record<string, string[]>,
): Promise<string> {
  // Empty fixture roles mean no policy permissions; database grants require a role.
  if (roles.length === 0) roles = ["no_permissions"];
  const email = `${randomUUID()}@${DOMAIN}`;
  people.push({
    email,
    provider: "dev",
    roles,
    ...(attributes && { attributes }),
  });
  await grantAccess(people);
  const signedIn = await from(built.app, "/api/auth/dev/sign-in", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
  expect(signedIn.status).toBe(200);
  return signedIn.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
}

/** What signs an assertion: a key pair's private half, or a secret for HS256. */
export type Signer = {
  alg: string;
  privateKey:
    Awaited<ReturnType<typeof generateKeyPair>>["privateKey"] | Uint8Array;
};

export type Pair = {
  alg: "EdDSA" | "ES256";
  privateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
  jwk: JWK;
  kid: string;
};

export async function newKey(alg: Pair["alg"] = "EdDSA"): Promise<Pair> {
  const { privateKey, publicKey } = await generateKeyPair(alg, {
    extractable: true,
  });
  const jwk = await exportJWK(publicKey);
  return { alg, privateKey, jwk, kid: await calculateJwkThumbprint(jwk) };
}

/** POST or DELETE on the key routes, as a signed-in person. */
export function keys(
  built: Built,
  cookie: string,
  name: string,
  method: "POST" | "DELETE",
  payload: unknown,
  kid = "",
) {
  return from(
    built.app,
    `/api/v1/admin/service-accounts/${name}/keys${kid === "" ? "" : `/${kid}`}`,
    {
      method,
      headers: { cookie, origin: BASE, "content-type": "application/json" },
      ...(method === "POST" && { body: JSON.stringify(payload) }),
    },
  );
}

/** POST or DELETE on the API key routes, as a signed-in person. */
export function apiKeys(
  built: Built,
  cookie: string,
  name: string,
  method: "POST" | "DELETE",
  payload?: unknown,
  id = "",
) {
  return from(
    built.app,
    `/api/v1/admin/service-accounts/${name}/api-keys${id === "" ? "" : `/${id}`}`,
    {
      method,
      headers: { cookie, origin: BASE, "content-type": "application/json" },
      ...(payload !== undefined && { body: JSON.stringify(payload) }),
    },
  );
}

/** An assertion of the account, signed by the pair; `over` changes what a test needs to break. */
export async function assertion(
  name: string,
  pair: Pair,
  over: {
    aud?: string | string[];
    jti?: string | null;
    kid?: string | null;
    sub?: string;
    exp?: number;
    signWith?: Signer;
  } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const signer = over.signWith ?? pair;
  const client = over.sub ?? `sa:${name}`;
  const claims = new SignJWT({})
    .setProtectedHeader({
      alg: signer.alg,
      ...(over.kid !== null && { kid: over.kid ?? pair.kid }),
    })
    .setIssuer(client)
    .setSubject(client)
    .setAudience(over.aud ?? TOKEN_URL)
    .setIssuedAt(now)
    .setExpirationTime(over.exp ?? now + 60);
  if (over.jti !== null) claims.setJti(over.jti ?? randomUUID());
  return claims.sign(signer.privateKey);
}

/** The assertion with its header changed and its signature kept: a header the signature was never made for. */
export function withHeader(
  signed: string,
  change: Record<string, unknown>,
): string {
  const [header = "", payload = "", signature = ""] = signed.split(".");
  const was: unknown = JSON.parse(Buffer.from(header, "base64url").toString());
  const changed: Record<string, unknown> = {
    ...(typeof was === "object" &&
      was !== null &&
      Object.fromEntries(Object.entries(was))),
    ...change,
  };
  return [
    Buffer.from(JSON.stringify(changed)).toString("base64url"),
    payload,
    signature,
  ].join(".");
}

/** The client_credentials request with this assertion. */
export function tokenRequest(
  built: Built,
  signed: string,
  fields: Record<string, string> = { resource: API },
) {
  return from(built.app, "/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_assertion_type: JWT_BEARER,
      client_assertion: signed,
      ...fields,
    }).toString(),
  });
}

/** A declared account with one live key uploaded by an admin, as an agent would set it up. */
export async function enrolled(
  over: Partial<ServiceAccountDeclaration> = {},
  alg: Pair["alg"] = "EdDSA",
) {
  const declared = declaration(over);
  const built = build([declared]);
  await built.sync();
  const cookie = await signIn(built, ["admin"]);
  const pair = await newKey(alg);
  const uploaded = await keys(built, cookie, declared.name, "POST", pair.jwk);
  expect(uploaded.status).toBe(201);
  const token = async (
    signed: string | Promise<string> = assertion(declared.name, pair),
    fields?: Record<string, string>,
  ) => tokenRequest(built, await signed, fields);
  const whoami = (accessToken: string, address = freshAddress()) =>
    from(
      built.rest,
      "/api/v1/whoami",
      { headers: { authorization: `Bearer ${accessToken}` } },
      address,
    );
  return { declared, name: declared.name, built, cookie, pair, token, whoami };
}

/** A declared account that may hold API keys, with an admin signed in to make them as an agent would. */
export async function withApiKeys(
  over: Partial<ServiceAccountDeclaration> = {},
) {
  const declared = declaration({ credential_kinds: ["api_key"], ...over });
  const built = build([declared]);
  await built.sync();
  const cookie = await signIn(built, ["admin"]);
  const make = async (payload?: unknown) => {
    const made = await apiKeys(built, cookie, declared.name, "POST", payload);
    expect(made.status).toBe(201);
    const answer = await body(made);
    const { id, key } = answer;
    if (typeof id !== "string" || typeof key !== "string")
      throw new Error("the answer holds no id and key");
    return { id, key, answer };
  };
  /** The stand-in /api/v1/whoami with this key, from an address of its own unless given. */
  const whoami = (key: string, address = freshAddress(), over = built.rest) =>
    from(
      over,
      "/api/v1/whoami",
      { headers: { authorization: `Bearer ${key}` } },
      address,
    );
  return { declared, name: declared.name, built, cookie, make, whoami };
}
