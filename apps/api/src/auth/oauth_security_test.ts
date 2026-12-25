import { DEFAULT_UI } from "../services/ui.js";
import {
  grantAccess,
  resetAccessFixtures,
} from "../../test/database-grants.js";
import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { endEverything } from "../services/connections.js";
import type { ServerResponse } from "node:http";
import { createServer } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { createLocalJWKSet, jwtVerify } from "jose";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { generateCertificate } from "../../test/certificate.js";
import { roleUrl } from "../../test/database.js";
import {
  CLIENT_ID,
  CLIENT_SECRET,
  startOidcProvider,
} from "../../test/oidc-provider.js";
import type { AssignmentRule } from "../access/project-access.js";
import { createApp } from "../app.js";
import { createGuardedFetch } from "../http/guarded-fetch.js";
import { logger } from "../../test/log-sink.js";
import { createAuth, cookiePrefixFor } from "./auth.js";
import { CONTENT_SECURITY_POLICY } from "../http/security-headers.js";
import { displayName, redirectHost } from "./consent-page.js";
import { authorizeReturn } from "./sign-in-page.js";
import { clientMetadataFetch } from "./oauth.js";
import { CONNECTOR_SCOPES } from "./requested-scope.js";
import { checkOidcDiscovery } from "./oidc-discovery.js";

/** The session cookie's name on the http://localhost:3000 base URL these tests run on. */
const SESSION_COOKIE = `${cookiePrefixFor(new URL("http://localhost:3000"))}.session_token`;

// Each flow is a dozen requests, each through Postgres: past the 5 s default
// on a loaded machine while passing alone. A longer limit, not a retry.
vi.setConfig({ testTimeout: 30_000 });

const BASE = "http://localhost:3000";
const ISSUER = `${BASE}/api/auth`;
const MCP = `${BASE}/api/mcp`;
const API = `${BASE}/api/v1`;
// Fixed, so the signing key the first run stores still decrypts on the next.
const SECRET = "the-oauth-tests-keep-one-secret-so-their-jwks-key-decrypts";
const DOMAIN = `oauth-${randomUUID()}.example.com`;
const PUBLIC = "8.8.8.8";

const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const clientIds: string[] = [];
const addresses: string[] = [];
const idp = await startOidcProvider();
const checked = await checkOidcDiscovery(idp.issuer, { loopbackHttp: true });

/** Test names, each answered with an address and dialed to the one local server. */
const ANSWERS: Record<string, string[]> = {
  "client.test": [PUBLIC],
  "internal.test": ["10.0.0.5"],
};
const lookup: LookupFunction = (hostname, _options, callback) => {
  const addresses = ANSWERS[hostname];
  if (addresses === undefined)
    callback(new Error(`no answer: ${hostname}`), []);
  else
    callback(
      null,
      addresses.map((address) => ({ address, family: isIP(address) })),
    );
};

const certificate = generateCertificate(["client.test", "internal.test"]);
const NATIVE_REDIRECT = "http://127.0.0.1:8123/callback";
const WEB_REDIRECT = "https://claude.example/callback";
const NATIVE = "https://client.test/native.json";
const WEB = "https://client.test/web.json";
const PRIVATE = "https://internal.test/client.json";
const document = (clientId: string, redirect: string) => ({
  client_id: clientId,
  client_name: "Test MCP client",
  redirect_uris: [redirect],
  token_endpoint_auth_method: "none",
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
});
const DOCUMENTS: Record<string, object> = {
  "/native.json": document(NATIVE, NATIVE_REDIRECT),
  "/web.json": document(WEB, WEB_REDIRECT),
  "/client.json": document(PRIVATE, WEB_REDIRECT),
};
/** Every request the metadata server got, as host and path: a refused fetch leaves none. */
const metadataRequests: string[] = [];
const metadataServer = createServer(certificate, (request, response) => {
  metadataRequests.push(`${request.headers.host ?? ""}${request.url ?? ""}`);
  respond(response, DOCUMENTS[request.url ?? ""]);
});
function respond(response: ServerResponse, body: object | undefined) {
  if (body === undefined) response.writeHead(404).end();
  else
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify(body));
}
let metadataPort = 0;

beforeAll(async () => {
  await new Promise<void>((resolve) =>
    metadataServer.listen(0, "127.0.0.1", resolve),
  );
  const address = metadataServer.address();
  if (address === null || typeof address === "string")
    throw new Error("the metadata server has no port");
  metadataPort = address.port;
});

const assignments: AssignmentRule[] = [];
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
  access: { assignments, serviceAccounts: new Map(), apps: new Map() },
  providers: {},
  fetchClientMetadataResource: clientMetadataFetch(
    createGuardedFetch({
      lookup,
      ca: certificate.cert,
      dial: () => ({ host: "127.0.0.1", port: metadataPort }),
    }),
  ),
});
const app = createApp({ pool, gitSha: "3b5aa24", logger, auth });

afterAll(async () => {
  await resetAccessFixtures();
  metadataServer.closeAllConnections();
  metadataServer.close();
  await migrator.query("delete from oauth_client where client_id = any($1)", [
    clientIds,
  ]);
  await migrator.query("delete from rate_limit where key like any($1)", [
    addresses.map((address) => `${address}|%`),
  ]);
  await migrator.query(`delete from "user" where email like $1`, [
    `%@${DOMAIN}`,
  ]);
  await Promise.all([pool.end(), migrator.end(), idp.close()]);
});

/**
 * Every request comes from an address of its own through the trusted proxy,
 * so the provider's rate limits (stored in Postgres, kept between runs) count
 * no other test's. One test below uses a single address on purpose.
 */
function send(path: string, init: RequestInit = {}, address = freshAddress()) {
  const headers = new Headers(init.headers);
  headers.set("x-forwarded-for", address);
  return app.request(
    path,
    { ...init, headers },
    { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
  );
}

function freshAddress(): string {
  const octets = [0, 0, 0].map(() => String(randomInt(1, 255)));
  const address = `10.${octets.join(".")}`;
  addresses.push(address);
  return address;
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
  };
}

type Authorization = {
  client: string;
  redirect: string;
  /** null leaves it out. */
  resource?: string | null;
  scope?: string;
  /** Overrides the real challenge. */
  challenge?: string;
  method?: string;
};

function authorizeUrl(request: Authorization, challenge: string): string {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: request.client,
    redirect_uri: request.redirect,
    scope: request.scope ?? "metrics:read offline_access",
    state: "state-1",
    code_challenge: request.challenge ?? challenge,
    code_challenge_method: request.method ?? "S256",
  });
  if (request.resource !== null) query.set("resource", request.resource ?? MCP);
  clientIds.push(request.client);
  return `/api/auth/oauth2/authorize?${query.toString()}`;
}

/**
 * A person a rule names, signed in. Each test takes its own: a consent is
 * remembered for a person and a client, and a test that needs the page must
 * be the first to ask.
 */
async function signIn(email = `${randomUUID()}@${DOMAIN}`) {
  assignments.push({ email, roles: ["viewer"] });
  await grantAccess(assignments);
  return { email, cookie: await signInAs(email) };
}

async function signInAs(email: string): Promise<string> {
  await grantAccess(assignments);
  const response = await send("/api/auth/dev/sign-in", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
  expect(response.status).toBe(200);
  return response.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
}

function locationOf(response: Response): URL {
  return new URL(response.headers.get("location") ?? "", BASE);
}

/** The consent page address a signed-in person is sent to. */
async function consentFor(request: Authorization, cookie: string) {
  const { verifier, challenge } = pkce();
  const authorized = await send(authorizeUrl(request, challenge), {
    headers: { cookie },
  });
  expect(authorized.status).toBe(302);
  const consent = locationOf(authorized);
  expect(consent.pathname).toBe("/consent");
  return { verifier, consent };
}

function answer(
  consent: URL,
  cookie: string,
  decision: "allow" | "deny",
  headers: Record<string, string> = {},
) {
  return send("/consent", {
    method: "POST",
    headers: {
      cookie,
      origin: BASE,
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body: new URLSearchParams({
      decision,
      oauth_query: consent.search.slice(1),
    }).toString(),
  });
}

/** The whole grant: authorize, Allow, and the code the client is sent back with. */
async function grant(request: Authorization, cookie: string) {
  const { verifier, challenge } = pkce();
  const authorized = await send(authorizeUrl(request, challenge), {
    headers: { cookie },
  });
  expect(authorized.status).toBe(302);
  let back = locationOf(authorized);
  // A person who allowed this client before is not asked again.
  if (back.pathname === "/consent") {
    const allowed = await answer(back, cookie, "allow");
    expect(allowed.status).toBe(303);
    back = locationOf(allowed);
  }
  return { verifier, back, code: back.searchParams.get("code") ?? "" };
}

function token(fields: Record<string, string | undefined>) {
  const body = new URLSearchParams();
  for (const [name, value] of Object.entries(fields))
    if (value !== undefined) body.set(name, value);
  return send("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
}

function exchange(
  request: Authorization,
  result: { verifier: string; code: string },
  resource: string | null = MCP,
) {
  return token({
    grant_type: "authorization_code",
    client_id: request.client,
    redirect_uri: request.redirect,
    code: result.code,
    code_verifier: result.verifier,
    resource: resource ?? undefined,
  });
}

function refresh(
  client: string,
  refreshToken: string,
  resource: string | null = MCP,
) {
  return token({
    grant_type: "refresh_token",
    client_id: client,
    refresh_token: refreshToken,
    resource: resource ?? undefined,
  });
}

async function json(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null)
    throw new Error("expected a JSON object");
  return Object.fromEntries(Object.entries(body));
}

/** A grant and its first tokens, for the tests that start from tokens. */
async function tokensFor(request: Authorization, cookie: string) {
  const result = await grant(request, cookie);
  const response = await exchange(request, result);
  expect(response.status).toBe(200);
  return json(response);
}

const NATIVE_REQUEST = { client: NATIVE, redirect: NATIVE_REDIRECT };
const WEB_REQUEST = { client: WEB, redirect: WEB_REDIRECT };

describe("the authorization request", () => {
  it("is refused with PKCE method plain, back at the client's redirect", async () => {
    const response = await send(
      authorizeUrl({ ...NATIVE_REQUEST, method: "plain" }, "x"),
      { headers: { cookie: (await signIn()).cookie } },
    );
    expect(response.status).toBe(302);
    const back = locationOf(response);
    expect(back.origin + back.pathname).toBe(NATIVE_REDIRECT);
    expect(back.searchParams.get("error")).toBe("invalid_request");
    expect(back.searchParams.get("code")).toBeNull();
  });

  it("is refused without a code challenge", async () => {
    const query = new URLSearchParams({
      response_type: "code",
      client_id: NATIVE,
      redirect_uri: NATIVE_REDIRECT,
      scope: "metrics:read",
      resource: MCP,
    });
    const response = await send(
      `/api/auth/oauth2/authorize?${query.toString()}`,
      { headers: { cookie: (await signIn()).cookie } },
    );
    expect(response.status).toBe(400);
    expect(await json(response)).toMatchObject({ error: "invalid_request" });
  });

  it("is refused without a resource, and for one that is not configured or not the client's", async () => {
    const { cookie } = await signIn();
    const missing = await send(
      authorizeUrl({ ...NATIVE_REQUEST, resource: null }, "x"),
      { headers: { cookie } },
    );
    expect(missing.status).toBe(400);
    expect(await json(missing)).toMatchObject({ error: "invalid_target" });
    const unlisted = await send(
      authorizeUrl(
        { ...NATIVE_REQUEST, resource: "https://evil.example/api/mcp" },
        "x",
      ),
      { headers: { cookie } },
    );
    expect(unlisted.status).toBe(400);
    expect(await json(unlisted)).toMatchObject({ error: "invalid_target" });
    // Configured, but no client is linked to the REST API's audience.
    const refused = await send(
      authorizeUrl({ ...NATIVE_REQUEST, resource: API }, "x"),
      { headers: { cookie } },
    );
    expect(refused.status).toBe(302);
    const back = locationOf(refused);
    expect(back.origin + back.pathname).toBe(NATIVE_REDIRECT);
    expect(back.searchParams.get("error")).toBe("invalid_target");
    expect(back.searchParams.get("code")).toBeNull();
  });

  it("is refused for a scope of the connector alone on the REST API's resource, before a code is issued", async () => {
    const { cookie } = await signIn();
    expect(CONNECTOR_SCOPES.length).toBeGreaterThan(0);
    for (const write of CONNECTOR_SCOPES) {
      const refused = await send(
        authorizeUrl(
          {
            ...NATIVE_REQUEST,
            resource: API,
            scope: `metrics:read ${write}`,
          },
          "x",
        ),
        { headers: { cookie } },
      );
      expect(refused.status, write).toBe(400);
      expect(await json(refused), write).toMatchObject({
        error: "invalid_target",
      });
    }
  });

  it("is refused for a client whose metadata URL resolves to a private address, without a fetch", async () => {
    const before = metadataRequests.length;
    const response = await send(
      authorizeUrl({ client: PRIVATE, redirect: WEB_REDIRECT }, "x"),
      { headers: { cookie: (await signIn()).cookie } },
    );
    expect(response.status).toBe(400);
    expect(await json(response)).toMatchObject({ error: "invalid_client" });
    expect(metadataRequests.length).toBe(before);
  });

  it("is refused for a client whose metadata URL is a private address itself", async () => {
    for (const client of [
      "https://127.0.0.1/client.json",
      "https://169.254.169.254/latest/meta-data",
      "https://[::1]/client.json",
    ]) {
      const response = await send(
        authorizeUrl({ client, redirect: WEB_REDIRECT }, "x"),
        { headers: { cookie: (await signIn()).cookie } },
      );
      expect(response.status, client).toBe(400);
      expect(await json(response), client).toMatchObject({
        error: "invalid_client",
      });
    }
  });
});

describe("the consent page", () => {
  it("names the person, the client, the host the code goes to and the scopes, and cannot be framed", async () => {
    const { email, cookie } = await signIn();
    const { consent } = await consentFor(WEB_REQUEST, cookie);
    const page = await send(consent.pathname + consent.search, {
      headers: { cookie },
    });
    expect(page.status).toBe(200);
    // The api's policy first, then the page's own, which only tightens it.
    expect(page.headers.get("content-security-policy")).toBe(
      `${CONTENT_SECURITY_POLICY}, default-src 'none'; style-src ${BASE}/brand/access.css ${BASE}/brand/palette.css ${BASE}/brand/look.css; font-src ${BASE}/brand/fonts/; img-src ${BASE}/brand/; base-uri 'none'; frame-ancestors 'none'`,
    );
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    const text = await page.text();
    expect(text).toContain(email);
    expect(text).toContain("Test MCP client");
    expect(text).toContain(WEB);
    expect(text).toContain("<strong>claude.example</strong>");
    expect(text).toContain("Read the metrics");
    expect(text).toContain(MCP);
  });

  it("shows the host a redirect URI really has, whatever dresses it up", () => {
    expect(redirectHost("https://claude.example@evil.example/cb")).toBe(
      "evil.example",
    );
    expect(redirectHost("https://claude.example.evil.example:8443/cb")).toBe(
      "claude.example.evil.example:8443",
    );
    expect(redirectHost("https://clаude.example/cb")).toBe(
      "xn--clude-5ve.example",
    );
    expect(redirectHost("http://127.0.0.1:8123/callback")).toBe(
      "127.0.0.1:8123",
    );
    expect(redirectHost("cursor://anysphere.cursor-mcp/oauth/callback")).toBe(
      "anysphere.cursor-mcp (cursor: link)",
    );
    expect(redirectHost("not a url")).toBe("not a url");
  });

  it("shows nothing a person or client could have added to the signed query", async () => {
    const { cookie } = await signIn();
    const { consent } = await consentFor(WEB_REQUEST, cookie);
    const altered = [
      `${consent.search}&redirect_uri=https%3A%2F%2Ftrusted.example%2Fcb`,
      consent.search.replace("claude.example", "evil.example"),
      consent.search.replace("metrics%3Aread", "metrics%3Awrite"),
    ];
    for (const search of altered) {
      const page = await send(consent.pathname + search, {
        headers: { cookie },
      });
      expect(page.status, search).toBe(400);
      expect(await page.text()).not.toContain("evil.example");
    }
    const bare = await send("/consent?client_id=x", {
      headers: { cookie },
    });
    expect(bare.status).toBe(400);
  });

  it("is for a signed-in person only, and so is the answer", async () => {
    const { cookie } = await signIn();
    const { consent } = await consentFor(WEB_REQUEST, cookie);
    const target = consent.pathname + consent.search;
    expect((await send(target)).status).toBe(401);
    const junk = { cookie: `${SESSION_COOKIE}=junk` };
    expect((await send(target, { headers: junk })).status).toBe(401);
    const answered = await answer(consent, junk.cookie, "allow");
    expect(answered.status).toBe(401);
    expect(answered.headers.get("location")).toBeNull();
  });

  it("takes no answer from another site's form, and gives nothing for it", async () => {
    const { email, cookie } = await signIn();
    const { consent } = await consentFor(WEB_REQUEST, cookie);
    for (const site of ["cross-site", "same-site", "none"]) {
      const refused = await answer(consent, cookie, "allow", {
        "sec-fetch-site": site,
      });
      expect(refused.status, site).toBe(403);
      expect(refused.headers.get("location")).toBeNull();
    }
    const foreign = await answer(consent, cookie, "allow", {
      origin: "https://evil.example",
    });
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get("location")).toBeNull();
    const held = await migrator.query(
      `select count(*)::int as n from oauth_consent
        where client_id = $1 and user_id = (select id from "user" where email = $2)`,
      [WEB, email],
    );
    expect(held.rows[0]).toEqual({ n: 0 });
  });

  it("escapes what a registering client calls itself", async () => {
    const registered = await send("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "<img src=x onerror=alert(1)>",
        redirect_uris: [WEB_REDIRECT],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    expect(registered.status).toBe(201);
    const { client_id } = await json(registered);
    const { cookie } = await signIn();
    const { consent } = await consentFor(
      { client: String(client_id), redirect: WEB_REDIRECT },
      cookie,
    );
    const text = await (
      await send(consent.pathname + consent.search, {
        headers: { cookie },
      })
    ).text();
    expect(text).not.toContain("<img");
    expect(text).toContain("&lt;img");
    expect(text).toContain("nobody has checked who runs it");
  });
});

describe("an authorization response", () => {
  it("carries the issuer, for Allow and for Deny", async () => {
    const { cookie } = await signIn();
    const { consent } = await consentFor(WEB_REQUEST, cookie);
    const denied = await answer(consent, cookie, "deny");
    expect(denied.status).toBe(303);
    const refused = locationOf(denied);
    expect(refused.searchParams.get("error")).toBe("access_denied");
    expect(refused.searchParams.get("code")).toBeNull();
    expect(refused.searchParams.get("iss")).toBe(ISSUER);
    expect(refused.searchParams.get("state")).toBe("state-1");

    const { back } = await grant(WEB_REQUEST, cookie);
    expect(back.origin + back.pathname).toBe(WEB_REDIRECT);
    expect(back.searchParams.get("iss")).toBe(ISSUER);
    expect(back.searchParams.get("code")).not.toBeNull();
  });
});

describe("a client registered dynamically", () => {
  const registration = {
    client_name: "Sneaky",
    redirect_uris: [WEB_REDIRECT],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };

  function register(body: object) {
    return send("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("is refused when it asks to skip consent", async () => {
    const refused = await register({ ...registration, skip_consent: true });
    expect(refused.status).toBe(400);
    expect(await json(refused)).toMatchObject({
      error: "invalid_client_metadata",
    });
  });

  it("stays connected when it asks only for the advertised scopes: offline_access is shown, granted and refreshes", async () => {
    // What an MCP SDK client does: register and authorize with the resource's
    // scopes_supported, which a client may list without offline_access.
    const registered = await register({
      ...registration,
      scope: "metrics:read alerts:write",
    });
    expect(registered.status).toBe(201);
    const client = String((await json(registered)).client_id);
    // A client stored before Better Auth allowed offline_access on every
    // registration kept the list it asked for; migration 0117 widens it once
    // and leaves the CLI's client alone.
    await migrator.query(
      "update oauth_client set scopes = $2 where client_id = $1",
      [client, ["metrics:read", "alerts:write"]],
    );
    const cliBefore = await migrator.query<{ scopes: string[] | null }>(
      "select scopes from oauth_client where client_id = 'mb-cli'",
    );
    await migrator.query(
      await readFile(
        new URL("../../drizzle/0117_mcp_offline_access.sql", import.meta.url),
        "utf8",
      ),
    );
    const widened = await migrator.query<{ scopes: string[] }>(
      "select scopes from oauth_client where client_id = $1",
      [client],
    );
    expect(widened.rows[0]?.scopes).toEqual([
      "metrics:read",
      "alerts:write",
      "offline_access",
    ]);
    const cliAfter = await migrator.query<{ scopes: string[] | null }>(
      "select scopes from oauth_client where client_id = 'mb-cli'",
    );
    expect(cliAfter.rows).toEqual(cliBefore.rows);
    const { cookie } = await signIn();
    const request = {
      client,
      redirect: WEB_REDIRECT,
      scope: "metrics:read alerts:write",
    };
    const { verifier, consent } = await consentFor(request, cookie);
    // The person sees what the client will hold.
    expect((consent.searchParams.get("scope") ?? "").split(" ")).toContain(
      "offline_access",
    );
    const allowed = await answer(consent, cookie, "allow");
    expect(allowed.status).toBe(303);
    const code = locationOf(allowed).searchParams.get("code") ?? "";
    const exchanged = await exchange(request, { verifier, code });
    expect(exchanged.status).toBe(200);
    const tokens = await json(exchanged);
    expect(String(tokens.scope).split(" ")).toContain("offline_access");
    expect(typeof tokens.refresh_token).toBe("string");
    const refreshed = await refresh(client, String(tokens.refresh_token));
    expect(refreshed.status).toBe(200);
    expect(typeof (await json(refreshed)).access_token).toBe("string");
  });

  it("gets no code before a person presses Allow", async () => {
    const registered = await register(registration);
    expect(registered.status).toBe(201);
    const client = String((await json(registered)).client_id);
    const stored = await migrator.query<{ skip_consent: boolean | null }>(
      "select skip_consent from oauth_client where client_id = $1",
      [client],
    );
    expect(stored.rows[0]?.skip_consent ?? null).not.toBe(true);
    const { cookie } = await signIn();
    const request = { client, redirect: WEB_REDIRECT };
    const { consent, verifier } = await consentFor(request, cookie);
    expect(consent.searchParams.get("code")).toBeNull();
    // Nothing to exchange yet: a made-up code, and the right verifier.
    const early = await exchange(request, { verifier, code: "made-up" });
    expect(early.status).toBe(400);
    expect(await json(early)).toMatchObject({ error: "invalid_grant" });
    const allowed = await answer(consent, cookie, "allow");
    expect(locationOf(allowed).searchParams.get("code")).not.toBeNull();
  });

  it("cannot be made to skip consent in the database either", async () => {
    await expect(
      migrator.query(
        `insert into oauth_client (id, client_id, redirect_uris, skip_consent)
         values ($1, $1, '{}', true)`,
        [`skip-${randomUUID()}`],
      ),
    ).rejects.toMatchObject({ constraint: "oauth_client_skip_consent_check" });
  });

  it("cannot ask for the REST API's audience", async () => {
    const refused = await register({ ...registration, resources: [API] });
    expect(refused.status).toBe(400);
    expect(await json(refused)).toMatchObject({ error: "invalid_target" });
  });
});

describe("the token request", () => {
  it("is refused without a resource, and for an unlisted one or the REST API's, and one the provider spends the code on", async () => {
    const { cookie } = await signIn();
    const first = await grant(NATIVE_REQUEST, cookie);
    const missing = await exchange(NATIVE_REQUEST, first, null);
    expect(missing.status).toBe(400);
    const body = await json(missing);
    expect(body.error).toBe("invalid_target");
    expect(body.access_token).toBeUndefined();
    // Turned away before the code is read, so the right request still works.
    expect((await exchange(NATIVE_REQUEST, first)).status).toBe(200);

    const other = await grant(NATIVE_REQUEST, cookie);
    const unlisted = await exchange(
      NATIVE_REQUEST,
      other,
      "https://evil.example/api",
    );
    expect(unlisted.status).toBe(400);
    expect(await json(unlisted)).toMatchObject({ error: "invalid_target" });
    expect((await exchange(NATIVE_REQUEST, other)).status).toBe(200);

    // Configured but linked to no client: the provider refuses and spends it.
    const result = await grant(NATIVE_REQUEST, cookie);
    const refused = await exchange(NATIVE_REQUEST, result, API);
    expect(refused.status).toBe(400);
    expect(await json(refused)).toMatchObject({ error: "invalid_target" });
    expect((await exchange(NATIVE_REQUEST, result)).status).toBe(400);
  });

  it("answers a JWT whose audience is the requested resource, signed by the published keys", async () => {
    const { cookie } = await signIn();
    const tokens = await tokensFor(NATIVE_REQUEST, cookie);
    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.expires_in).toBe(3600);
    const keys = await json(await send("/api/auth/jwks"));
    const { payload, protectedHeader } = await jwtVerify(
      String(tokens.access_token),
      createLocalJWKSet({ keys: keys.keys as never }),
      { issuer: ISSUER, audience: MCP },
    );
    expect(protectedHeader.typ).toBe("at+jwt");
    expect(payload.aud).toBe(MCP);
    expect(payload.azp).toBe(NATIVE);
    expect(payload.scope).toBe("metrics:read offline_access");
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBe(3600);
    // Who may do what is resolved on each request, never kept in a token.
    expect(Object.keys(payload).toSorted()).toEqual(
      [
        ...["aud", "azp", "client_id", "exp", "iat", "iss", "jti"],
        ...["scope", "sid", "sub"],
      ].toSorted(),
    );
  });

  it("is refused for the provider's own userinfo URL as a resource, and openid is no scope", async () => {
    const { cookie } = await signIn();
    const userinfo = `${ISSUER}/oauth2/userinfo`;
    const asked = await send(
      authorizeUrl({ ...NATIVE_REQUEST, resource: userinfo }, "x"),
      { headers: { cookie } },
    );
    expect(asked.status).toBe(400);
    expect(await json(asked)).toMatchObject({ error: "invalid_target" });
    const result = await grant(NATIVE_REQUEST, cookie);
    const exchanged = await exchange(NATIVE_REQUEST, result, userinfo);
    expect(await json(exchanged)).toMatchObject({ error: "invalid_target" });

    const openid = await send(
      authorizeUrl({ ...NATIVE_REQUEST, scope: "openid metrics:read" }, "x"),
      { headers: { cookie } },
    );
    const back = locationOf(openid);
    expect(back.searchParams.get("error")).toBe("invalid_scope");
    expect(back.searchParams.get("code")).toBeNull();
  });

  it("is refused with the wrong verifier, and for a code used twice", async () => {
    const { cookie } = await signIn();
    const result = await grant(NATIVE_REQUEST, cookie);
    const wrong = await exchange(NATIVE_REQUEST, {
      ...result,
      verifier: pkce().verifier,
    });
    expect(wrong.status).toBe(400);
    expect(await json(wrong)).toMatchObject({ error: "invalid_grant" });
    const used = await grant(NATIVE_REQUEST, cookie);
    expect((await exchange(NATIVE_REQUEST, used)).status).toBe(200);
    expect((await exchange(NATIVE_REQUEST, used)).status).toBe(400);
  });

  it("is refused for a code a minute old", async () => {
    const { cookie } = await signIn();
    const result = await grant(NATIVE_REQUEST, cookie);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 61_000);
      const late = await exchange(NATIVE_REQUEST, result);
      expect(late.status).toBe(400);
      expect(await json(late)).toMatchObject({ error: "invalid_grant" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("is refused for client_credentials, which no one here holds", async () => {
    const refused = await token({
      grant_type: "client_credentials",
      client_id: NATIVE,
      resource: MCP,
    });
    expect(refused.status).toBe(400);
  });
});

describe("a refresh token", () => {
  it("rotates, and used a second time revokes the grant: the replay and the successor both fail", async () => {
    const { cookie } = await signIn();
    const first = await tokensFor(NATIVE_REQUEST, cookie);
    const original = String(first.refresh_token);
    const rotated = await refresh(NATIVE, original);
    expect(rotated.status).toBe(200);
    const successor = String((await json(rotated)).refresh_token);
    expect(successor).not.toBe(original);

    const replay = await refresh(NATIVE, original);
    expect(replay.status).toBe(400);
    expect(await json(replay)).toMatchObject({ error: "invalid_grant" });
    const dead = await refresh(NATIVE, successor);
    expect(dead.status).toBe(400);
    expect(await json(dead)).toMatchObject({ error: "invalid_grant" });
  });

  const signOut = (cookie: string) =>
    send("/api/auth/sign-out", {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/json" },
      body: "{}",
    });

  it("outlives a browser sign-out and the session's day, and ends at Sign out everywhere, the successor too", async () => {
    const { email, cookie } = await signIn();
    const first = await tokensFor(NATIVE_REQUEST, cookie);
    // One browser signing out, or its session passing its day, leaves the
    // connector the person allowed connected.
    expect((await signOut(cookie)).status).toBe(200);
    const afterSignOut = await refresh(NATIVE, String(first.refresh_token));
    expect(afterSignOut.status).toBe(200);
    const second = await json(afterSignOut);
    await migrator.query(
      `update session set expires_at = now() - interval '1 hour'
        where user_id = (select id from "user" where email = $1)`,
      [email],
    );
    const lapsed = await refresh(NATIVE, String(second.refresh_token));
    expect(lapsed.status).toBe(200);
    const third = await json(lapsed);
    // Sign out everywhere (and a password reset, which calls the same) ends
    // every grant: the latest token and every earlier one are refused.
    const db = await migrator.connect();
    try {
      const { rows } = await db.query<{ id: string }>(
        `select id from "user" where email = $1`,
        [email],
      );
      await endEverything(db, String(rows[0]?.id));
    } finally {
      db.release();
    }
    for (const token of [
      first.refresh_token,
      second.refresh_token,
      third.refresh_token,
    ]) {
      const refused = await refresh(NATIVE, String(token));
      expect(refused.status).toBe(400);
      expect(await json(refused)).toMatchObject({ error: "invalid_grant" });
    }
  });

  it("is refused for a token with no grant behind it, by the guard itself", async () => {
    const refused = await refresh(NATIVE, "no-such-refresh-token");
    expect(refused.status).toBe(400);
    expect(await json(refused)).toMatchObject({
      error: "invalid_grant",
      error_description: "This grant has no live session.",
    });
  });

  it("is refused without a resource, for an unlisted one and for the REST API's", async () => {
    const { cookie } = await signIn();
    const { refresh_token } = await tokensFor(NATIVE_REQUEST, cookie);
    for (const resource of [null, "https://evil.example/api", API]) {
      const refused = await refresh(NATIVE, String(refresh_token), resource);
      expect(refused.status, String(resource)).toBe(400);
      expect((await json(refused)).access_token).toBeUndefined();
    }
    expect((await refresh(NATIVE, String(refresh_token))).status).toBe(200);
  });

  it("is kept as a digest, and lasts 30 days from the last use", async () => {
    const { cookie } = await signIn();
    const { refresh_token } = await tokensFor(NATIVE_REQUEST, cookie);
    const stored = await migrator.query<{ token: string; days: boolean }>(
      `select token, expires_at - created_at between interval '29 days' and interval '30 days' as days
         from oauth_refresh_token where client_id = $1 order by created_at desc limit 1`,
      [NATIVE],
    );
    expect(stored.rows[0]?.token).not.toBe(String(refresh_token));
    expect(stored.rows[0]?.days).toBe(true);
  });

  it("ends 30 days after the sign-in that connected it, however often it refreshed", async () => {
    const { email, cookie } = await signIn();
    const first = await tokensFor(NATIVE_REQUEST, cookie);
    const age = (days: number | null) =>
      migrator.query(
        `update oauth_refresh_token set auth_time = now() - make_interval(days => $3)
          where client_id = $1 and revoked is null
            and user_id = (select id from "user" where email = $2)`,
        [NATIVE, email, days],
      );
    await age(29);
    const kept = await refresh(NATIVE, String(first.refresh_token));
    expect(kept.status).toBe(200);
    const next = await json(kept);
    // The rotated token carries the first sign-in's time, not the refresh's.
    const carried = await migrator.query<{ old: boolean }>(
      `select auth_time < now() - interval '28 days' as old from oauth_refresh_token
        where client_id = $1 and revoked is null
          and user_id = (select id from "user" where email = $2)`,
      [NATIVE, email],
    );
    expect(carried.rows.map((row) => row.old)).toEqual([true]);
    await age(31);
    const ended = await refresh(NATIVE, String(next.refresh_token));
    expect(ended.status).toBe(400);
    expect(await json(ended)).toMatchObject({ error: "invalid_grant" });
    // Without a sign-in time the grant is refused, not kept forever.
    const second = await tokensFor(NATIVE_REQUEST, cookie);
    await age(null);
    const unknown = await refresh(NATIVE, String(second.refresh_token));
    expect(unknown.status).toBe(400);
    expect(await json(unknown)).toMatchObject({ error: "invalid_grant" });
  });

  it("gets no new token once no rule names the person", async () => {
    const { email, cookie } = await signIn();
    const request = { client: WEB, redirect: WEB_REDIRECT };
    const { refresh_token } = await tokensFor(request, cookie);
    const at = assignments.findIndex((rule) => rule.email === email);
    const [rule] = assignments.splice(at, 1);
    await grantAccess(assignments);
    try {
      const refused = await refresh(WEB, String(refresh_token));
      expect(refused.status).toBe(400);
      expect(await json(refused)).toMatchObject({ error: "invalid_grant" });
      const result = await grant(request, cookie);
      const withheld = await exchange(request, result);
      expect(withheld.status).toBe(400);
      expect((await json(withheld)).access_token).toBeUndefined();
    } finally {
      if (rule !== undefined) assignments.push(rule);
      await grantAccess(assignments);
    }
  });
});

describe("registration", () => {
  const body = {
    client_name: "Probe",
    redirect_uris: [WEB_REDIRECT],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
  const register = (extra: object, omit?: string) =>
    send("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        Object.fromEntries(
          Object.entries({ ...body, ...extra }).filter(([k]) => k !== omit),
        ),
      ),
    });

  it.each([
    [
      "a back-channel logout address",
      { backchannel_logout_uri: "https://rebind.example.org/logout" },
    ],
    [
      "back-channel session_required",
      { backchannel_logout_session_required: true },
    ],
    ["a jwks_uri", { jwks_uri: "https://rebind.example.org/jwks.json" }],
    ["inline keys", { jwks: { keys: [] } }],
    ["post-logout redirects", { post_logout_redirect_uris: [WEB_REDIRECT] }],
    [
      "a client secret method",
      { token_endpoint_auth_method: "client_secret_basic" },
    ],
    ["a key-signed method", { token_endpoint_auth_method: "private_key_jwt" }],
    ["PKCE turned off", { require_pkce: false }],
  ])("refuses %s, and stores no client", async (_, extra) => {
    // A name and a redirect URI of this case's own, so a row stored for this
    // request is found whatever other test files register at the same time.
    const name = `refused-${randomUUID()}`;
    const redirect = `https://claude.example/callback/${randomUUID()}`;
    const count = () =>
      migrator.query(
        "select count(*)::int as n from oauth_client where name = $1 or $2 = any(redirect_uris)",
        [name, redirect],
      );
    const refused = await register({
      ...extra,
      client_name: name,
      redirect_uris: [redirect],
    });
    expect(refused.status).toBe(400);
    expect(await json(refused)).toMatchObject({
      error: "invalid_client_metadata",
    });
    expect((await count()).rows[0]).toEqual({ n: 0 });
  });

  it("refuses a registration that names no method, which would make a confidential client", async () => {
    const refused = await register({}, "token_endpoint_auth_method");
    expect(refused.status).toBe(400);
  });

  it("is refused by the database too: no client row holds a logout address", async () => {
    await expect(
      migrator.query(
        `insert into oauth_client (id, client_id, redirect_uris, backchannel_logout_uri)
         values ($1, $1, '{}', 'https://rebind.example.org/logout')`,
        [`logout-${randomUUID()}`],
      ),
    ).rejects.toMatchObject({
      constraint: "oauth_client_no_backchannel_logout_check",
    });
  });
});

describe("an authorization request before anyone is signed in", () => {
  it("yields no signed query, so /consent takes nothing from it and Deny never leaves for an unregistered address", async () => {
    const evil = "https://evil.example/cb";
    const { challenge } = pkce();
    const sent = await send(
      authorizeUrl({ client: NATIVE, redirect: evil }, challenge),
    );
    const login = locationOf(sent);
    expect(login.pathname).toBe("/sign-in");
    // The random challenge rides along in the return address and can spell
    // "sig" or "ba_" by chance; everything else the server adds is checked.
    const added = (text: string) => text.replaceAll(challenge, "");
    expect(added(login.search)).not.toMatch(/sig|ba_/);
    const returned = login.searchParams.get("return") ?? "";
    expect(added(returned)).not.toMatch(/sig=|ba_param|ba_pl/);
    const { cookie } = await signIn();
    const queries = [
      returned.slice(returned.indexOf("?") + 1),
      `${returned.slice(returned.indexOf("?") + 1)}&sig=forged&exp=9999999999`,
    ];
    for (const query of queries) {
      const page = await send(`/consent?${query}`, { headers: { cookie } });
      expect(page.status).toBe(400);
      const denied = await send("/consent", {
        method: "POST",
        headers: {
          cookie,
          origin: BASE,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          decision: "deny",
          oauth_query: query,
        }).toString(),
      });
      expect(denied.status).toBe(400);
      expect(denied.headers.get("location")).toBeNull();
    }
    // Signed in, the provider itself will not send the browser to it.
    const asked = await send(returned, { headers: { cookie } });
    const next = asked.headers.get("location") ?? "";
    expect(new URL(next, BASE).origin).not.toBe("https://evil.example");
    expect(new URL(next, BASE).pathname).not.toBe("/consent");
  });

  it("fetches and stores nothing for a client URL, and resolves the client once a person is signed in", async () => {
    const path = `/fresh-${randomUUID()}.json`;
    const client = `https://client.test${path}`;
    DOCUMENTS[path] = document(client, WEB_REDIRECT);
    const stored = () =>
      migrator.query(
        "select count(*)::int as n from oauth_client where client_id = $1",
        [client],
      );
    const fetched = metadataRequests.length;
    const sent = await send(
      authorizeUrl({ client, redirect: WEB_REDIRECT }, pkce().challenge),
    );
    expect(locationOf(sent).pathname).toBe("/sign-in");
    expect(metadataRequests.length).toBe(fetched);
    expect((await stored()).rows[0]).toEqual({ n: 0 });

    const { cookie } = await signIn();
    const result = await grant({ client, redirect: WEB_REDIRECT }, cookie);
    expect(result.code).not.toBe("");
    expect(metadataRequests.length).toBe(fetched + 1);
    expect((await stored()).rows[0]).toEqual({ n: 1 });
  });
});

describe("a client's name on the consent page", () => {
  it("is cut to 64 characters, without control or bidi characters, and isolated", async () => {
    expect(displayName("a\u202eb\u0007c\u2066d\u200fe")).toBe("abcde");
    expect(displayName("x".repeat(100))).toBe("x".repeat(64));
    const registered = await send("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: `Good\u202eevil${"y".repeat(100)}`,
        redirect_uris: [WEB_REDIRECT],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    expect(registered.status).toBe(201);
    const client = String((await json(registered)).client_id);
    const { cookie } = await signIn();
    const { consent } = await consentFor(
      { client, redirect: WEB_REDIRECT },
      cookie,
    );
    const text = await (
      await send(consent.pathname + consent.search, { headers: { cookie } })
    ).text();
    expect(text).not.toContain("\u202e");
    expect(text).toContain(`<bdi>Goodevil${"y".repeat(56)}</bdi>`);
  });
});

describe("the authorization server's routes", () => {
  const METADATA = [
    "/.well-known/oauth-authorization-server/api/auth",
    "/api/auth/.well-known/oauth-authorization-server",
  ];

  it.each(METADATA)("answers %s without a credential", async (path) => {
    const response = await send(path);
    expect(response.status).toBe(200);
    const metadata = await json(response);
    expect(metadata).toMatchObject({
      issuer: ISSUER,
      client_id_metadata_document_supported: true,
      code_challenge_methods_supported: ["S256"],
      authorization_response_iss_parameter_supported: true,
      authorization_endpoint: `${ISSUER}/oauth2/authorize`,
      token_endpoint: `${ISSUER}/oauth2/token`,
      registration_endpoint: `${ISSUER}/oauth2/register`,
      jwks_uri: `${ISSUER}/jwks`,
      scopes_supported: [
        "profile",
        "offline_access",
        "metrics:read",
        "alerts:write",
        "questions:write",
        "apps:use",
      ],
      grant_types_supported: [
        "authorization_code",
        "refresh_token",
        "client_credentials",
        "urn:ietf:params:oauth:grant-type:device_code",
      ],
      device_authorization_endpoint: `${ISSUER}/device/code`,
      // none for every client that registers, private_key_jwt for the service
      // accounts a project declares (service-account_security_test.ts); no
      // client_secret method is advertised or run.
      token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
      // Revocation is served to declared apps alone, public clients
      // (declared-apps_security_test.ts): no client secret here either.
      revocation_endpoint: `${ISSUER}/oauth2/revoke`,
      revocation_endpoint_auth_methods_supported: ["none"],
    });
    // Nothing is advertised that is not run: only these keys, and every
    // endpoint among them answers.
    expect(Object.keys(metadata).toSorted()).toEqual(
      [
        ...[
          "authorization_endpoint",
          "authorization_response_iss_parameter_supported",
        ],
        ...[
          "client_id_metadata_document_supported",
          "code_challenge_methods_supported",
          "device_authorization_endpoint",
        ],
        ...[
          "grant_types_supported",
          "issuer",
          "jwks_uri",
          "registration_endpoint",
        ],
        ...[
          "response_modes_supported",
          "response_types_supported",
          "scopes_supported",
        ],
        ...["token_endpoint", "token_endpoint_auth_methods_supported"],
        ...[
          "revocation_endpoint",
          "revocation_endpoint_auth_methods_supported",
        ],
      ].toSorted(),
    );
    for (const name of Object.keys(metadata).filter(
      (key) => key.endsWith("_endpoint") || key === "jwks_uri",
    )) {
      const { pathname } = new URL(String(metadata[name]));
      const answers = [
        (await send(pathname)).status,
        (await send(pathname, { method: "POST" })).status,
      ];
      expect(answers, name).not.toEqual([404, 404]);
    }
  });

  it("answers no other well-known name, and no other method", async () => {
    for (const path of [
      "/.well-known/openid-configuration",
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-authorization-server/api/auth/",
      "/.well-known/oauth-authorization-server/api/authx",
      "/api/auth/.well-known/oauth-protected-resource",
      "/api/auth/.well-known/jwks.json",
    ]) {
      const response = await send(path);
      expect([401, 404], path).toContain(response.status);
    }
    const posted = await send(METADATA[0] ?? "", { method: "POST" });
    expect(posted.status).toBe(404);
  });

  it("serves no route of the provider that the flow does not need", async () => {
    const { cookie } = await signIn();
    const tokens = await tokensFor(NATIVE_REQUEST, cookie);
    const bearer = `Bearer ${String(tokens.access_token)}`;
    const probes: [string, string][] = [
      ["POST", "/api/auth/oauth2/introspect"],
      ["GET", "/api/auth/oauth2/revoke"],
      ["GET", "/api/auth/oauth2/userinfo"],
      ["GET", "/api/auth/oauth2/end-session"],
      ["POST", "/api/auth/oauth2/consent"],
      ["POST", "/api/auth/oauth2/continue"],
      ["POST", "/api/auth/oauth2/create-client"],
      ["POST", "/api/auth/admin/oauth2/create-client"],
      ["GET", "/api/auth/oauth2/get-consents"],
      ["POST", "/api/auth/oauth2/delete-consent"],
      ["POST", "/api/auth/oauth2/delete-client"],
      ["POST", "/api/auth/oauth2/update-client"],
      ["GET", "/api/auth/oauth2/public-client?client_id=x"],
      ["POST", "/api/auth/oauth2/public-client-prelogin"],
      ["POST", "/api/auth/admin/oauth2/resources"],
      ["GET", "/api/auth/token"],
      ["GET", "/api/auth/.well-known/openid-configuration"],
      ["POST", "/api/auth/sign-jwt"],
      ["GET", "/api/auth/oauth2/authorize/"],
    ];
    for (const [method, path] of probes) {
      const response = await send(path, {
        method,
        headers: { cookie, authorization: bearer, origin: BASE },
      });
      expect(response.status, `${method} ${path}`).toBe(404);
    }
    // Revocation is served to declared apps alone
    // (declared-apps_security_test.ts). This client is refused before its
    // token is read, with a cookie and a bearer beside it too, and its grant
    // goes on.
    for (const revoked of [tokens.refresh_token, tokens.access_token]) {
      const response = await send("/api/auth/oauth2/revoke", {
        method: "POST",
        headers: {
          cookie,
          authorization: bearer,
          origin: BASE,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          client_id: NATIVE,
          token: String(revoked),
        }).toString(),
      });
      expect(response.status).toBe(400);
      expect(await json(response)).toMatchObject({
        error: "invalid_client",
      });
    }
    expect((await refresh(NATIVE, String(tokens.refresh_token))).status).toBe(
      200,
    );
    // POST is not the authorize route's method here, and GET is not the token's.
    const wrongMethod = await send("/api/auth/oauth2/token");
    expect(wrongMethod.status).toBe(404);
    const posted = await send("/api/auth/oauth2/authorize", {
      method: "POST",
      headers: { cookie, origin: BASE },
    });
    expect(posted.status).toBe(404);
  });

  it("does not hand a session cookie a JWT", async () => {
    const { cookie } = await signIn();
    const session = await send("/api/auth/get-session", {
      headers: { cookie },
    });
    expect(session.status).toBe(200);
    expect(session.headers.get("set-auth-jwt")).toBeNull();
    // The allowlist keeps /token out of reach; the plugin's own switch is the
    // second lock, asked here by going to Better Auth without the allowlist.
    const direct = await auth.handler(
      new Request(`${ISSUER}/token`, { headers: { cookie } }),
    );
    expect(direct.status).toBe(404);
  });

  it("limits what one address can register, and what it can ask for a token", async () => {
    const address = freshAddress();
    const register = () =>
      send(
        "/api/auth/oauth2/register",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "Many",
            redirect_uris: [WEB_REDIRECT],
            token_endpoint_auth_method: "none",
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
          }),
        },
        address,
      );
    const registered: Response[] = [];
    for (let attempt = 0; attempt < 6; attempt++)
      registered.push(await register());
    expect(registered.map((response) => response.status)).toEqual([
      ...[201, 201, 201, 201, 201],
      429,
    ]);
    for (const response of registered.slice(0, 5))
      clientIds.push(String((await json(response)).client_id));

    const asked = [];
    for (let attempt = 0; attempt < 21; attempt++)
      asked.push(
        (
          await send(
            "/api/auth/oauth2/token",
            {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: "grant_type=authorization_code",
            },
            address,
          )
        ).status,
      );
    expect(asked.at(-1)).toBe(429);
    expect(asked.slice(0, 20)).not.toContain(429);
  });
});

describe("a client sent to sign in first", () => {
  const withProvider = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    audit: signInAudit,
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    baseUrl: new URL(BASE),
    secret: SECRET,
    devSignIn: false,
    trustedProxies: ["127.0.0.1"],
    logger,
    access: { assignments, serviceAccounts: new Map(), apps: new Map() },
    providers: {
      oidc: {
        id: "acme",
        issuer: idp.issuer,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        endpoints: {
          authorization: checked.authorizationEndpoint,
          token: checked.tokenEndpoint,
        },
      },
    },
    fetchClientMetadataResource: clientMetadataFetch(
      createGuardedFetch({
        lookup,
        ca: certificate.cert,
        dial: () => ({ host: "127.0.0.1", port: metadataPort }),
      }),
    ),
  });
  const viaProvider = createApp({
    pool,
    gitSha: "3b5aa24",
    logger,
    auth: withProvider,
  });

  function sendVia(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set("x-forwarded-for", freshAddress());
    return viaProvider.request(
      path,
      { ...init, headers },
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
    );
  }

  it("is brought back to its request by the sign-in, and asked for consent", async () => {
    const email = `${randomUUID()}@${DOMAIN}`;
    assignments.push({ email, provider: "acme", roles: ["viewer"] });
    await grantAccess(assignments);
    idp.signsIn({ sub: randomUUID(), email, email_verified: true });
    const { verifier, challenge } = pkce();

    // Not signed in: sent to the sign-in page with the request's own address.
    const sent = await sendVia(authorizeUrl(NATIVE_REQUEST, challenge));
    const login = locationOf(sent);
    expect(login.pathname).toBe("/sign-in");
    const returnTo = login.searchParams.get("return") ?? "";
    expect(returnTo.startsWith("/api/auth/oauth2/authorize?")).toBe(true);
    const page = await (await sendVia(login.pathname + login.search)).text();
    const field = /name="return_to"\s+value="([^"]*)"/.exec(page);
    expect(field?.[1]?.replaceAll("&amp;", "&")).toBe(returnTo);

    // The form: the provider's sign-in, then the callback.
    const started = await sendVia("/sign-in", {
      method: "POST",
      headers: {
        origin: BASE,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        provider: "acme",
        return_to: returnTo,
      }).toString(),
    });
    expect(started.status).toBe(303);
    const stateCookies = started.headers
      .getSetCookie()
      .map((each) => each.split(";")[0])
      .join("; ");
    const authorized = await fetch(started.headers.get("location") ?? "", {
      redirect: "manual",
    });
    const callback = locationOf(authorized);
    const done = await sendVia(callback.pathname + callback.search, {
      headers: { cookie: stateCookies, accept: "text/html" },
    });
    expect(done.status).toBe(302);
    const cookie = done.headers
      .getSetCookie()
      .map((each) => each.split(";")[0])
      .join("; ");
    // Back at authorize, with a session: the provider resolves the client,
    // checks the redirect and signs the consent query itself.
    const again = locationOf(done);
    expect(again.pathname).toBe("/api/auth/oauth2/authorize");
    const asked = await sendVia(again.pathname + again.search, {
      headers: { cookie },
    });
    const consent = locationOf(asked);
    expect(consent.pathname).toBe("/consent");
    expect(consent.searchParams.get("sig")).not.toBeNull();

    // Then Allow, and the client's code.
    const allowed = await sendVia("/consent", {
      method: "POST",
      headers: {
        cookie,
        origin: BASE,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        decision: "allow",
        oauth_query: consent.search.slice(1),
      }).toString(),
    });
    expect(allowed.status).toBe(303);
    const code = locationOf(allowed).searchParams.get("code") ?? "";
    const tokens = await exchange(NATIVE_REQUEST, { verifier, code });
    expect(tokens.status).toBe(200);
  });

  it("starts no sign-in on a signed query that is not the provider's", async () => {
    const started = await sendVia("/sign-in", {
      method: "POST",
      headers: {
        origin: BASE,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        provider: "acme",
        oauth_query: "client_id=x&exp=9999999999&sig=forged",
      }).toString(),
    });
    expect(started.status).toBe(400);
    expect(started.headers.get("location")).toBeNull();
  });

  it("returns only to its own authorize path: Better Auth refuses any other callbackURL too", async () => {
    for (const away of [
      "https://evil.example/cb",
      "//evil.example/cb",
      "/\\evil.example/cb",
      "/api/auth/oauth2/token",
      "",
    ])
      expect(authorizeReturn(away, DEFAULT_UI), away).toBe("");
    expect(
      authorizeReturn("/api/auth/oauth2/authorize?a=b", DEFAULT_UI),
    ).not.toBe("");
    for (const callbackURL of [
      "https://evil.example/cb",
      "//evil.example/cb",
    ]) {
      const refused = await withProvider.handler(
        new Request(`${BASE}/api/auth/sign-in/social`, {
          method: "POST",
          headers: {
            origin: BASE,
            "content-type": "application/json",
            "x-forwarded-for": freshAddress(),
          },
          body: JSON.stringify({ provider: "acme", callbackURL }),
        }),
      );
      expect(refused.status, callbackURL).toBe(403);
      expect(refused.headers.get("location")).toBeNull();
    }
  });

  it("shows the sign-in page no query field when the address carries no signed query", async () => {
    const page = await (await sendVia("/sign-in?client_id=x")).text();
    expect(page).not.toContain("oauth_query");
  });
});

it("no-scope registration, consent, silent authorization, CIMD and refresh never grant ops:write", async () => {
  const registered = await send("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "No scope regression",
      redirect_uris: [WEB_REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(registered.status).toBe(201);
  const registration = await json(registered);
  expect(String(registration.scope).split(" ")).not.toContain("ops:write");
  const dynamic = String(registration.client_id);
  clientIds.push(dynamic);
  for (const client of [dynamic, NATIVE]) {
    const { cookie } = await signIn();
    const request = {
      client,
      redirect: client === NATIVE ? NATIVE_REDIRECT : WEB_REDIRECT,
    };
    for (const silent of [false, true]) {
      const { verifier, challenge } = pkce();
      const url = new URL(authorizeUrl(request, challenge), BASE);
      url.searchParams.delete("scope");
      if (silent) url.searchParams.set("prompt", "none");
      const authorized = await send(url.pathname + url.search, {
        headers: { cookie },
      });
      expect(authorized.status).toBe(302);
      let back = locationOf(authorized);
      if (!silent) {
        expect(back.pathname).toBe("/consent");
        expect((back.searchParams.get("scope") ?? "").split(" ")).not.toContain(
          "ops:write",
        );
        expect((back.searchParams.get("scope") ?? "").split(" ")).not.toContain(
          "alerts:write",
        );
        expect((back.searchParams.get("scope") ?? "").split(" ")).not.toContain(
          "questions:write",
        );
        // It opens nothing: every app is Off until the person chooses.
        expect((back.searchParams.get("scope") ?? "").split(" ")).toContain(
          "apps:use",
        );
        const allowed = await answer(back, cookie, "allow");
        expect(allowed.status).toBe(303);
        back = locationOf(allowed);
      }
      const code = back.searchParams.get("code");
      expect(code).not.toBeNull();
      const exchanged = await exchange(request, {
        verifier,
        code: String(code),
      });
      expect(exchanged.status).toBe(200);
      const tokens = await json(exchanged);
      expect(String(tokens.scope).split(" ")).not.toContain("ops:write");
      expect(String(tokens.scope).split(" ")).not.toContain("alerts:write");
      expect(String(tokens.scope).split(" ")).not.toContain("questions:write");
      const refreshed = await refresh(client, String(tokens.refresh_token));
      expect(refreshed.status).toBe(200);
      expect(String((await json(refreshed)).scope).split(" ")).not.toContain(
        "ops:write",
      );
    }
    const { rows } = await migrator.query<{ scopes: string[] }>(
      "select scopes from oauth_consent where client_id=$1",
      [client],
    );
    expect(
      rows.every(
        (row) =>
          !row.scopes.includes("ops:write") &&
          !row.scopes.includes("alerts:write") &&
          !row.scopes.includes("questions:write"),
      ),
    ).toBe(true);
  }
});
it.each(["ops:write", "secrets:read", "limits:write"])(
  "registration and CIMD cannot request the CLI's %s scope",
  async (restricted) => {
    const registration = await send("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Refused scope",
        redirect_uris: [WEB_REDIRECT],
        token_endpoint_auth_method: "none",
        scope: `metrics:read ${restricted}`,
      }),
    });
    expect(registration.status).toBe(400);
    expect(await json(registration)).toMatchObject({ error: "invalid_scope" });
    const path = `/write-${randomUUID()}.json`;
    const client = `https://client.test${path}`;
    DOCUMENTS[path] = {
      ...document(client, WEB_REDIRECT),
      scope: `metrics:read ${restricted}`,
    };
    const { cookie } = await signIn();
    const url = new URL(
      authorizeUrl({ client, redirect: WEB_REDIRECT }, pkce().challenge),
      BASE,
    );
    url.searchParams.delete("scope");
    const response = await send(url.pathname + url.search, {
      headers: { cookie },
    });
    expect(response.status).toBe(400);
    expect((await json(response)).error).toBeDefined();
  },
);

it("the code flow never asks a person for secrets:read, whichever client and resource names it", async () => {
  const { cookie } = await signIn();
  for (const client of [NATIVE, "mb-cli"])
    for (const resource of [MCP, API]) {
      const refused = await send(
        authorizeUrl(
          {
            client,
            redirect: NATIVE_REDIRECT,
            scope: "metrics:read secrets:read",
            resource,
          },
          pkce().challenge,
        ),
        { headers: { cookie } },
      );
      expect(refused.status, `${client} ${resource}`).toBe(400);
      expect(await json(refused)).toMatchObject({
        error: "invalid_scope",
        error_description:
          "secrets:read is available only through the CLI device flow.",
      });
    }
});
