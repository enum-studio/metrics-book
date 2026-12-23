import { createHash, randomBytes, randomUUID } from "node:crypto";
import { serve } from "@hono/node-server";
import { decodeJwt } from "jose";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import {
  API,
  APP_REDIRECT,
  BASE,
  INVALID,
  MCP,
  apps,
  approve,
  auth,
  authenticate,
  connect,
  consentPageFor,
  declareApp,
  forge,
  formPostHeaders,
  freshAddress,
  invitePerson,
  json,
  mcp,
  migrator,
  opsAct,
  pool,
  redeem,
  refusal,
  register,
  resources,
  rest,
  send,
  signIn,
  undeclareApp,
} from "../../test/mcp-harness.js";
import { cerbosUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { ApiError, createApi, read } from "@metrics-book/client";
import type { Principal } from "../access/principal.js";
import { createAuthorizer } from "../access/authorize.js";
import { createApp } from "../app.js";
import type { createPageService } from "../services/pages.js";
import { createPreferences } from "../services/preferences.js";
import type { QueryService } from "../services/query.js";
import { MCP_WRITE_SCOPES } from "./requested-scope.js";
import { ServiceError, notFound } from "../services/service-error.js";

// A declared app (access/apps.yml, docs/decisions/auth.md): a public client
// app:<name> with PKCE, a token for /api/v1 alone and read scopes only, CORS
// for its declared origins and for nothing else.

const API_INVALID = [401, 'Bearer error="invalid_token"'];
const SCOPE = "metrics:read offline_access";

type App = Awaited<ReturnType<typeof declareApp>>;

/** A person signed in (`signedIn`, or someone new), who allows the app: its tokens for /api/v1. */
async function appTokens(
  app: App,
  scope = SCOPE,
  signedIn?: Awaited<ReturnType<typeof signIn>>,
) {
  const person = signedIn ?? (await signIn());
  const { code, verifier, askedForConsent } = await approve(
    app.client,
    person.cookie,
    scope,
    API,
  );
  expect(askedForConsent).toBe(true);
  const exchanged = await redeem(app.client, code, verifier, API);
  expect(exchanged.status).toBe(200);
  const tokens = await json(exchanged);
  const accessToken = String(tokens.access_token);
  return {
    ...person,
    accessToken,
    refreshToken: String(tokens.refresh_token),
    claims: decodeJwt(accessToken),
    header: JSON.parse(
      Buffer.from(accessToken.split(".")[0] ?? "", "base64url").toString(),
    ) as Record<string, unknown>,
  };
}

const whoami = (token: string, headers: Record<string, string> = {}) =>
  send(
    "/api/v1/whoami",
    { headers: { authorization: `Bearer ${token}`, ...headers } },
    undefined,
    rest,
  );

/** The authorization request of a declared app, with these fields changed (undefined leaves one out). */
function authorize(
  app: App,
  cookie: string,
  change: Record<string, string | undefined> = {},
) {
  const verifier = randomBytes(32).toString("base64url");
  const fields: Record<string, string | undefined> = {
    response_type: "code",
    client_id: app.client,
    redirect_uri: APP_REDIRECT,
    scope: SCOPE,
    state: "state-1",
    resource: API,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    ...change,
  };
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(fields))
    if (value !== undefined) query.set(name, value);
  return send(`/api/auth/oauth2/authorize?${query.toString()}`, {
    headers: { cookie },
  });
}

/** Refused with no code, and never sent to a redirect URI the app does not declare. */
async function refusedAuthorization(response: Response, error: string) {
  if (response.status === 302) {
    const back = new URL(response.headers.get("location") ?? "", BASE);
    expect(back.origin + back.pathname).toBe(APP_REDIRECT);
    expect(back.searchParams.get("error")).toBe(error);
    expect(back.searchParams.get("code")).toBeNull();
  } else {
    expect(response.status).toBe(400);
    expect(await json(response)).toMatchObject({ error });
  }
}

function tokenRequest(
  fields: Record<string, string>,
  headers: Record<string, string> = {},
) {
  return send("/api/auth/oauth2/token", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body: new URLSearchParams(fields).toString(),
  });
}

describe("a declared app's sign-in", () => {
  it("names the app on the consent page and gets a token for /api/v1 that acts as the person", async () => {
    const app = await declareApp();
    const person = await signIn();
    const { page } = await consentPageFor(
      app.client,
      person.cookie,
      SCOPE,
      API,
    );
    const text = await page?.text();
    expect(text).toContain(app.name);
    expect(text).toContain(app.client);
    expect(text).not.toContain("registered itself");
    expect(text).not.toContain("Not owned or operated");

    const tokens = await appTokens(app);
    expect(tokens.claims.aud).toBe(API);
    expect(tokens.claims.azp).toBe(app.client);
    const asApp = await whoami(tokens.accessToken);
    expect(asApp.status).toBe(200);
    const asSession = await send(
      "/api/v1/whoami",
      { headers: { cookie: tokens.cookie } },
      undefined,
      rest,
    );
    expect(asSession.status).toBe(200);
    const [fromApp, fromSession] = [await json(asApp), await json(asSession)];
    // The same person, with the same roles and attributes: whatever a row
    // rule or a masked column gives the person, it gives the app's token.
    expect(fromApp.id).toBe(fromSession.id);
    expect(fromApp.kind).toBe("person");
    expect(fromApp.roles).toEqual(fromSession.roles);
    expect(fromApp.attributes).toEqual(fromSession.attributes);

    const refreshed = await tokenRequest({
      grant_type: "refresh_token",
      client_id: app.client,
      refresh_token: tokens.refreshToken,
      resource: API,
    });
    expect(refreshed.status).toBe(200);
    expect(
      (await whoami(String((await json(refreshed)).access_token))).status,
    ).toBe(200);
  });

  it("keeps working on its live consent after the person's session ends", async () => {
    const app = await declareApp();
    const tokens = await appTokens(app);
    const signedOut = await send("/api/auth/sign-out", {
      method: "POST",
      headers: { cookie: tokens.cookie, origin: BASE },
    });
    expect(signedOut.status).toBe(200);
    const refreshed = await tokenRequest({
      grant_type: "refresh_token",
      client_id: app.client,
      refresh_token: tokens.refreshToken,
      resource: API,
    });
    expect(refreshed.status).toBe(200);
    expect(
      (await whoami(String((await json(refreshed)).access_token))).status,
    ).toBe(200);
  });
});

describe("the sign-in page names an app only from a query the provider signed", () => {
  it("shows the generic line for an address a stranger wrote, and for a tampered signed query", async () => {
    const app = await declareApp();
    const query = new URLSearchParams({
      response_type: "code",
      client_id: app.client,
      redirect_uri: APP_REDIRECT,
      scope: SCOPE,
      state: "state-1",
      resource: API,
    });
    const forged = await (await send(`/sign-in?${query.toString()}`)).text();
    expect(forged).not.toContain(`<bdi>${app.name}</bdi>`);
    const signed = new URLSearchParams({
      response_type: "code",
      client_id: app.client,
      redirect_uri: APP_REDIRECT,
      scope: SCOPE,
      state: "state-1",
      resource: API,
      exp: String(Math.floor(Date.now() / 1000) + 600),
      sig: "not-a-signature",
    });
    const tampered = await (await send(`/sign-in?${signed.toString()}`)).text();
    expect(tampered).not.toContain(`<bdi>${app.name}</bdi>`);
    expect(tampered).toContain("An MCP client asks to connect as you.");
  });
});

// The person's first sign-in starts inside the client's request: the sign-in
// page hands the provider's signed query back, so the provider carries on to
// the consent page instead of the site's home.
describe("a first sign-in inside a client's request", () => {
  it.each([
    [
      "a declared app",
      async () => {
        const app = await declareApp();
        return {
          client: app.client,
          resource: API,
          says: `<bdi>${app.name}</bdi> (an app of`,
        };
      },
    ],
    [
      "a registered connector",
      async () => ({
        client: await register(),
        resource: MCP,
        says: "An MCP client asks to connect as you.",
      }),
    ],
  ])("goes on to the consent page for %s", async (_, made) => {
    const { client, resource, says } = await made();
    const { email } = await invitePerson();
    const states = () =>
      migrator.query<{ state: string }>(
        "select state from access_assignment where email=$1",
        [email],
      );
    expect((await states()).rows.map((row) => row.state)).toEqual(["pending"]);
    const query = new URLSearchParams({
      response_type: "code",
      client_id: client,
      redirect_uri: APP_REDIRECT,
      scope: SCOPE,
      state: "state-1",
      resource,
      code_challenge: createHash("sha256")
        .update(randomBytes(32).toString("base64url"))
        .digest("base64url"),
      code_challenge_method: "S256",
    });
    const asked = await send(`/api/auth/oauth2/authorize?${query.toString()}`);
    expect(asked.status).toBe(302);
    const login = new URL(asked.headers.get("location") ?? "", BASE);
    expect(login.pathname).toBe("/sign-in");
    const page = await send(login.pathname + login.search);
    const text = await page.text();
    expect(text).toContain(says);
    const handed = [...text.matchAll(/name="oauth_query" value="([^"]*)"/g)]
      .map(([, value = ""]) => value.replaceAll("&amp;", "&"))
      .filter((value) => value !== "");
    expect(handed).toEqual([login.search.slice(1)]);

    const signedIn = await send("/sign-in", {
      method: "POST",
      headers: {
        ...formPostHeaders(page),
        "content-type": "application/x-www-form-urlencoded",
        "sec-fetch-mode": "navigate",
        accept: "text/html",
      },
      body: new URLSearchParams({
        dev_email: email,
        oauth_query: handed[0] ?? "",
      }).toString(),
    });
    expect(signedIn.status).toBe(303);
    const consent = new URL(signedIn.headers.get("location") ?? "", BASE);
    expect(consent.pathname).toBe("/consent");
    const cookie = signedIn.headers
      .getSetCookie()
      .map((each) => each.split(";")[0])
      .join("; ");
    const consentPage = await send(consent.pathname + consent.search, {
      headers: { cookie },
    });
    expect(consentPage.status).toBe(200);
    expect(await consentPage.text()).toContain(email);
    expect((await states()).rows.map((row) => row.state)).toEqual(["active"]);
  });
});

describe("a declared app's audience", () => {
  it("is /api/v1 alone: its token is refused at /api/mcp, and a connector's at /api/v1", async () => {
    const app = await declareApp();
    const tokens = await appTokens(app);
    expect(await refusal(await mcp(tokens.accessToken))).toEqual(INVALID);
    // Even signed for the MCP audience, an app's token is refused there.
    const forged = await forge(tokens, { aud: MCP });
    expect(await refusal(await mcp(forged))).toEqual(INVALID);

    const connector = await connect();
    expect(await refusal(await whoami(connector.accessToken))).toEqual(
      API_INVALID,
    );
  });

  it("is refused for the MCP resource at authorize and at the token endpoint", async () => {
    const app = await declareApp();
    const { cookie } = await signIn();
    await refusedAuthorization(
      await authorize(app, cookie, { resource: MCP }),
      "invalid_target",
    );
    const tokens = await appTokens(app);
    const refreshed = await tokenRequest({
      grant_type: "refresh_token",
      client_id: app.client,
      refresh_token: tokens.refreshToken,
      resource: MCP,
    });
    expect(refreshed.status).toBe(400);
    expect(await json(refreshed)).toMatchObject({ error: "invalid_target" });
  });

  it("checks the live declaration on every request: an app gone from it is refused before any start-up sync, and back in it works again", async () => {
    const app = await declareApp();
    const tokens = await appTokens(app);
    expect((await whoami(tokens.accessToken)).status).toBe(200);
    // Only the declaration the api holds changes: the client, the consent
    // and the tokens all stay in the database.
    const declared = apps.get(app.name);
    apps.delete(app.name);
    try {
      expect(await refusal(await whoami(tokens.accessToken))).toEqual(
        API_INVALID,
      );
    } finally {
      if (declared !== undefined) apps.set(app.name, declared);
    }
    expect((await whoami(tokens.accessToken)).status).toBe(200);
  });

  it("ends when the project no longer declares the app: its token, its refresh and a token naming an undeclared app", async () => {
    const app = await declareApp();
    const tokens = await appTokens(app);
    expect((await whoami(tokens.accessToken)).status).toBe(200);
    const ghost = await forge(tokens, { azp: "app:never_declared" });
    expect(await refusal(await whoami(ghost))).toEqual(API_INVALID);

    await undeclareApp(app.name);
    expect(await refusal(await whoami(tokens.accessToken))).toEqual(
      API_INVALID,
    );
    const refreshed = await tokenRequest({
      grant_type: "refresh_token",
      client_id: app.client,
      refresh_token: tokens.refreshToken,
      resource: API,
    });
    expect(refreshed.status).toBeGreaterThanOrEqual(400);
    const { cookie } = await signIn();
    await refusedAuthorization(await authorize(app, cookie), "invalid_client");
    // Declared again, the old grant stays gone.
    await declareApp({ name: app.name });
    expect(await refusal(await whoami(tokens.accessToken))).toEqual(
      API_INVALID,
    );
  });
});

describe("a declared app's scopes", () => {
  it("are refused beyond read at authorize: access:write, ops:write, secrets:read, an MCP write scope and an undeclared scope", async () => {
    const app = await declareApp({
      scopes: ["metrics:read", "offline_access"],
    });
    const { cookie } = await signIn();
    expect(MCP_WRITE_SCOPES.length).toBeGreaterThan(0);
    for (const scope of [
      "metrics:read access:write",
      "metrics:read ops:write",
      "metrics:read secrets:read",
      "metrics:read limits:write",
      ...MCP_WRITE_SCOPES.map((write) => `metrics:read ${write}`),
      "metrics:read profile",
    ]) {
      const response = await authorize(app, cookie, { scope });
      expect(response.status, scope).not.toBe(200);
      if (response.status === 302) {
        const back = new URL(response.headers.get("location") ?? "", BASE);
        expect(back.pathname, scope).not.toBe("/consent");
        expect(back.searchParams.get("code"), scope).toBeNull();
      }
    }
  });

  it("are refused beyond read at the token endpoint", async () => {
    const app = await declareApp();
    const tokens = await appTokens(app);
    for (const scope of [
      "metrics:read access:write",
      "metrics:read ops:write",
      "metrics:read secrets:read",
      "metrics:read limits:write",
      ...MCP_WRITE_SCOPES.map((write) => `metrics:read ${write}`),
    ]) {
      const refreshed = await tokenRequest({
        grant_type: "refresh_token",
        client_id: app.client,
        refresh_token: tokens.refreshToken,
        resource: API,
        scope,
      });
      expect(refreshed.status, scope).toBe(400);
      expect(await json(refreshed), scope).toMatchObject({
        error: "invalid_scope",
      });
    }
  });

  it("are re-checked on every request: a token signed with a write scope or one the app does not declare is refused", async () => {
    const app = await declareApp({
      scopes: ["metrics:read", "offline_access"],
    });
    const tokens = await appTokens(app);
    for (const scope of [
      "metrics:read access:write",
      "metrics:read ops:write",
      "metrics:read secrets:read",
      "metrics:read limits:write",
      ...MCP_WRITE_SCOPES.map((write) => `metrics:read ${write}`),
      "metrics:read profile",
    ]) {
      const forged = await forge(tokens, { scope });
      expect(await refusal(await whoami(forged)), scope).toEqual(API_INVALID);
    }
  });

  it("write nothing: a token that reaches a write route of /api/v1 is refused there, and the reads pass", async () => {
    const app = await declareApp();
    const tokens = await appTokens(app);
    // Every route checks its own credential: this one stands in for any of them.
    const routes = new Hono();
    routes.all("/api/v1/*", async (c) =>
      c.json(await authenticate(c, resources.api)),
    );
    const call = (method: string, path: string) =>
      send(
        path,
        {
          method,
          headers: {
            authorization: `Bearer ${tokens.accessToken}`,
            "content-type": "application/json",
          },
          body: method === "GET" ? undefined : "{}",
        },
        undefined,
        routes,
      );
    for (const [method, path] of [
      ["PUT", "/api/v1/me/pins"],
      ["POST", "/api/v1/me/alerts"],
      ["DELETE", "/api/v1/me/connections/1"],
      ["PATCH", "/api/v1/questions/1"],
      ["POST", "/api/v1/pages/sales/export"],
      ["POST", "/api/v1/query/extra"],
      ["POST", "/api/v1/metrics/sales/rows"],
      ["POST", "/api/v1/pages/read"],
    ] as const)
      expect((await call(method, path)).status, `${method} ${path}`).toBe(403);
    for (const [method, path] of [
      ["GET", "/api/v1/catalog"],
      ["POST", "/api/v1/query"],
      ["POST", "/api/v1/pages/sales/overview/read"],
    ] as const)
      expect((await call(method, path)).status, `${method} ${path}`).toBe(200);
  });
});

describe("a declared app's reach", () => {
  /** A stand-in for an ops read route: the person's credential, then the ops guard of services/ops-action.ts. */
  const ops = new Hono();
  ops.get("/api/v1/ops/doctor", async (c) => {
    const principal = await authenticate(c, resources.api);
    try {
      return c.json(
        await opsAct(
          { principal, requestId: randomUUID() },
          "read",
          "doctor",
          () => Promise.resolve({ ok: true }),
        ),
      );
    } catch (error) {
      if (error instanceof ServiceError)
        return c.json({ error: error.code }, error.status);
      throw error;
    }
  });

  it("reads neither the audit log nor the stack's operations, for an admin or an operator", async () => {
    const app = await declareApp();
    for (const role of ["admin", "ops_reader"]) {
      const person = await signIn([role]);
      const { code, verifier } = await approve(
        app.client,
        person.cookie,
        SCOPE,
        API,
      );
      const exchanged = await redeem(app.client, code, verifier, API);
      expect(exchanged.status, role).toBe(200);
      const bearer = {
        authorization: `Bearer ${String((await json(exchanged)).access_token)}`,
      };
      const audit = await send("/api/v1/admin/audit", { headers: bearer });
      expect(audit.status, role).toBe(403);
      expect(await json(audit), role).toMatchObject({ error: "forbidden" });
      const asApp = await send(
        "/api/v1/ops/doctor",
        { headers: bearer },
        undefined,
        ops,
      );
      expect(asApp.status, role).toBe(403);
      // The same person in the browser reads them: the refusal is the app's.
      const asSession = await send(
        "/api/v1/ops/doctor",
        { headers: { cookie: person.cookie } },
        undefined,
        ops,
      );
      expect(asSession.status, role).toBe(200);
      if (role === "admin")
        expect(
          (
            await send("/api/v1/admin/audit", {
              headers: { cookie: person.cookie },
            })
          ).status,
        ).toBe(200);
    }
  });
});

describe("a declared app's PKCE and redirect URIs", () => {
  it("are refused without PKCE, with plain, and for a redirect URI not exactly declared", async () => {
    const app = await declareApp();
    const { cookie } = await signIn();
    await refusedAuthorization(
      await authorize(app, cookie, {
        code_challenge: undefined,
        code_challenge_method: undefined,
      }),
      "invalid_request",
    );
    await refusedAuthorization(
      await authorize(app, cookie, {
        code_challenge: "a".repeat(43),
        code_challenge_method: "plain",
      }),
      "invalid_request",
    );
    await refusedAuthorization(
      await authorize(app, cookie, { code_challenge_method: undefined }),
      "invalid_request",
    );
    for (const redirect of [
      `${APP_REDIRECT}/`,
      `${APP_REDIRECT}?next=1`,
      APP_REDIRECT.toUpperCase(),
      "https://evil.example/callback",
    ]) {
      const response = await authorize(app, cookie, { redirect_uri: redirect });
      expect(response.status, redirect).toBe(400);
      expect(response.headers.get("location"), redirect).toBeNull();
    }
  });

  it("are refused at the token endpoint for a code exchanged without its verifier", async () => {
    const app = await declareApp();
    const { cookie } = await signIn();
    const { code } = await approve(app.client, cookie, SCOPE, API);
    const exchanged = await tokenRequest({
      grant_type: "authorization_code",
      client_id: app.client,
      redirect_uri: APP_REDIRECT,
      code,
      resource: API,
    });
    expect(exchanged.status).toBe(400);
  });
});

describe("registration", () => {
  it("never makes an app: client, by dynamic registration or as a metadata document's client", async () => {
    const registered = await send("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_id: "app:portal",
        client_name: "portal",
        redirect_uris: [APP_REDIRECT],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    if (registered.status === 201) {
      const clientId = String((await json(registered)).client_id);
      await migrator.query("delete from oauth_client where client_id = $1", [
        clientId,
      ]);
      expect(clientId.startsWith("app:")).toBe(false);
    } else expect(registered.status).toBe(400);
    // The database refuses every app: client that is not a declared app's
    // shape: one a metadata document or a registration would store.
    const base = {
      token_endpoint_auth_method: "none",
      grant_types: "{authorization_code,refresh_token}",
      response_types: "{code}",
      require_pkce: true,
      scopes: "{metrics:read}",
      skip_consent: false,
      client_discovery_id: null as string | null,
      client_secret: null as string | null,
    };
    for (const shape of [
      { ...base, client_discovery_id: "cimd" },
      { ...base, client_secret: "digest" },
      { ...base, skip_consent: true },
      { ...base, require_pkce: false },
      { ...base, scopes: "{metrics:read,ops:write}" },
      { ...base, scopes: "{metrics:read,limits:write}" },
      { ...base, grant_types: "{authorization_code,client_credentials}" },
    ]) {
      await expect(
        migrator.query(
          `insert into oauth_client (id, client_id, redirect_uris,
             token_endpoint_auth_method, grant_types, response_types,
             require_pkce, scopes, skip_consent, client_discovery_id,
             client_secret, created_at, updated_at)
           values (gen_random_uuid()::text, 'app:refused_shape', $1, $2, $3,
             $4, $5, $6, $7, $8, $9, now(), now())`,
          [
            [APP_REDIRECT],
            shape.token_endpoint_auth_method,
            shape.grant_types,
            shape.response_types,
            shape.require_pkce,
            shape.scopes,
            shape.skip_consent,
            shape.client_discovery_id,
            shape.client_secret,
          ],
        ),
        JSON.stringify(shape),
      ).rejects.toThrow(/oauth_client_(declared_app|service_account)_check/u);
    }
    // A registered client's own id is never one an app could take.
    expect((await register()).startsWith("app:")).toBe(false);
  });
});

describe("CORS", () => {
  const preflight = (path: string, origin: string) =>
    send(path, {
      method: "OPTIONS",
      headers: {
        origin,
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization, content-type",
      },
    });

  it("answers a declared origin with that origin exactly, never credentials", async () => {
    const app = await declareApp();
    const origin = app.origins?.[0] ?? "";
    const tokens = await appTokens(app);
    const read = await send("/api/v1/openapi.json", {
      headers: { origin, authorization: `Bearer ${tokens.accessToken}` },
    });
    expect(read.status).toBe(200);
    expect(read.headers.get("access-control-allow-origin")).toBe(origin);
    expect(read.headers.get("access-control-allow-credentials")).toBeNull();
    expect(read.headers.get("vary")).toMatch(/\bOrigin\b/u);
    // A refusal of the app's token carries it too, so the app can read why
    // and refresh: here its token, expired an hour ago.
    const expired = await forge(tokens, {
      exp: Math.floor(Date.now() / 1000) - 3600,
    });
    const refused = await send("/api/v1/openapi.json", {
      headers: { origin, authorization: `Bearer ${expired}` },
    });
    expect(refused.status).toBe(401);
    expect(refused.headers.get("access-control-allow-origin")).toBe(origin);
    // A bearer that is no app's token gets none (see "keys CORS to the app's
    // own token" below).
    const junk = await send("/api/v1/openapi.json", {
      headers: { origin, authorization: "Bearer junk" },
    });
    expect(junk.status).toBe(401);
    expect(junk.headers.get("access-control-allow-origin")).toBeNull();

    for (const path of ["/api/v1/query", "/api/auth/oauth2/token"]) {
      const answered = await preflight(path, origin);
      expect(answered.status, path).toBe(204);
      expect(await answered.text(), path).toBe("");
      expect(answered.headers.get("access-control-allow-origin"), path).toBe(
        origin,
      );
      expect(answered.headers.get("access-control-allow-headers"), path).toBe(
        "Authorization, Content-Type",
      );
      expect(
        answered.headers.get("access-control-allow-credentials"),
        path,
      ).toBeNull();
    }
  });

  it("lets a declared app's browser code exchange its code and refresh at the token endpoint", async () => {
    const app = await declareApp();
    const origin = app.origins?.[0] ?? "";
    const person = await signIn();
    const { code, verifier } = await approve(
      app.client,
      person.cookie,
      SCOPE,
      API,
    );
    const exchanged = await tokenRequest(
      {
        grant_type: "authorization_code",
        client_id: app.client,
        redirect_uri: APP_REDIRECT,
        code,
        code_verifier: verifier,
        resource: API,
      },
      { origin },
    );
    expect(exchanged.status).toBe(200);
    expect(exchanged.headers.get("access-control-allow-origin")).toBe(origin);
    expect(
      exchanged.headers.get("access-control-allow-credentials"),
    ).toBeNull();
    const refreshed = await tokenRequest(
      {
        grant_type: "refresh_token",
        client_id: app.client,
        refresh_token: String((await json(exchanged)).refresh_token),
        resource: API,
      },
      { origin },
    );
    expect(refreshed.status).toBe(200);
    expect(refreshed.headers.get("access-control-allow-origin")).toBe(origin);
  });

  it("ties the token endpoint's CORS to the app the form names: another app's client_id, none, a repeated one or a client that is no app gets no CORS headers", async () => {
    const app = await declareApp();
    const other = await declareApp();
    const origin = app.origins?.[0] ?? "";
    const others = await appTokens(other);
    const refreshing = (fields: Record<string, string>) =>
      tokenRequest(
        {
          grant_type: "refresh_token",
          resource: API,
          refresh_token: others.refreshToken,
          ...fields,
        },
        { origin },
      );
    const connector = await register();
    for (const [what, answered] of [
      [
        "another app's client_id",
        await refreshing({ client_id: other.client }),
      ],
      ["no client_id", await refreshing({})],
      ["the CLI's client_id", await refreshing({ client_id: "mb-cli" })],
      ["a connector's client_id", await refreshing({ client_id: connector })],
      [
        "a service account's client_id",
        await refreshing({ client_id: "sa:anything" }),
      ],
      [
        "an app nobody declares",
        await refreshing({ client_id: "app:never_declared" }),
      ],
      [
        "a repeated client_id",
        await send("/api/auth/oauth2/token", {
          method: "POST",
          headers: {
            origin,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: `grant_type=refresh_token&client_id=${encodeURIComponent(app.client)}&client_id=${encodeURIComponent(app.client)}&refresh_token=x`,
        }),
      ],
      [
        "a JSON body",
        await send("/api/auth/oauth2/token", {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify({ client_id: app.client }),
        }),
      ],
    ] as const) {
      expect(
        answered.headers.get("access-control-allow-origin"),
        what,
      ).toBeNull();
      expect(
        answered.headers.get("access-control-allow-credentials"),
        what,
      ).toBeNull();
    }
    // The app's own client_id gets them, a refusal included, so its page can
    // read why.
    const own = await refreshing({ client_id: app.client });
    expect(own.status).toBe(400);
    expect(own.headers.get("access-control-allow-origin")).toBe(origin);
    // And the other app's from its own origin.
    const theirs = await tokenRequest(
      {
        grant_type: "refresh_token",
        client_id: other.client,
        refresh_token: "not-a-live-token",
        resource: API,
      },
      { origin: other.origins?.[0] ?? "" },
    );
    expect(theirs.headers.get("access-control-allow-origin")).toBe(
      other.origins?.[0],
    );
  });

  it("refuses another app's client_id from an app's origin before the route: the other app's refresh token neither rotates nor ends", async () => {
    const app = await declareApp();
    const other = await declareApp();
    const origin = app.origins?.[0] ?? "";
    const others = await appTokens(other);
    for (const [what, answered] of [
      [
        "a refresh",
        await tokenRequest(
          {
            grant_type: "refresh_token",
            client_id: other.client,
            refresh_token: others.refreshToken,
            resource: API,
          },
          { origin },
        ),
      ],
      [
        "a revocation",
        await send("/api/auth/oauth2/revoke", {
          method: "POST",
          headers: {
            origin,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            client_id: other.client,
            token: others.refreshToken,
          }).toString(),
        }),
      ],
      [
        "a form with no client_id",
        await tokenRequest(
          {
            grant_type: "refresh_token",
            refresh_token: others.refreshToken,
            resource: API,
          },
          { origin },
        ),
      ],
      [
        "a form longer than the origin check reads",
        await tokenRequest(
          {
            grant_type: "refresh_token",
            client_id: app.client,
            refresh_token: others.refreshToken,
            resource: API,
            padding: "x".repeat(17 * 1024),
          },
          { origin },
        ),
      ],
    ] as const) {
      expect(answered.status, what).toBe(403);
      expect(await json(answered), what).toMatchObject({
        error: "origin_refused",
      });
      expect(answered.headers.get("access-control-allow-origin"), what).toBe(
        null,
      );
    }
    await nextSecond();
    expect((await whoami(others.accessToken)).status).toBe(200);
    expect((await refreshOf(other, others.refreshToken)).status).toBe(200);
  });

  it("serves the authorization server metadata to a declared origin and to no other, so an app's page can discover the endpoints", async () => {
    const app = await declareApp();
    const origin = app.origins?.[0] ?? "";
    for (const path of [
      "/.well-known/oauth-authorization-server/api/auth",
      "/api/auth/.well-known/oauth-authorization-server",
    ]) {
      const read = await send(path, {
        headers: { origin, accept: "application/json" },
      });
      expect(read.status, path).toBe(200);
      expect(read.headers.get("access-control-allow-origin"), path).toBe(
        origin,
      );
      expect(
        read.headers.get("access-control-allow-credentials"),
        path,
      ).toBeNull();
      expect(read.headers.get("vary"), path).toMatch(/\bOrigin\b/u);
      expect((await json(read)).issuer, path).toBe(`${BASE}/api/auth`);
      const asked = await send(path, {
        method: "OPTIONS",
        headers: { origin, "access-control-request-method": "GET" },
      });
      expect(asked.status, path).toBe(204);
      expect(asked.headers.get("access-control-allow-methods"), path).toBe(
        "GET, HEAD",
      );
      for (const [what, headers] of [
        ["an undeclared origin", { origin: "https://undeclared.example.com" }],
        ["no origin", {}],
        ["our session cookie", { origin, cookie: (await signIn()).cookie }],
      ] as const) {
        const answered = await send(path, { headers });
        expect(
          answered.headers.get("access-control-allow-origin"),
          `${path} ${what}`,
        ).toBeNull();
      }
    }
    // The other well-known documents are for connectors, which are no
    // browser page: none gets CORS.
    const resource = await send(
      "/.well-known/oauth-protected-resource/api/mcp",
      { headers: { origin } },
    );
    expect(resource.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("gives an undeclared origin no CORS headers, a preflight included", async () => {
    const app = await declareApp();
    const tokens = await appTokens(app);
    const origin = "https://undeclared.example.com";
    const read = await send("/api/v1/openapi.json", {
      headers: { origin, authorization: `Bearer ${tokens.accessToken}` },
    });
    expect(read.headers.get("access-control-allow-origin")).toBeNull();
    for (const path of ["/api/v1/query", "/api/auth/oauth2/token"]) {
      const answered = await preflight(path, origin);
      expect(
        answered.headers.get("access-control-allow-origin"),
        path,
      ).toBeNull();
      expect(
        answered.headers.get("access-control-allow-methods"),
        path,
      ).toBeNull();
    }
    // And a write from it is refused by the origin check.
    const write = await send("/api/v1/query", {
      method: "POST",
      headers: {
        origin,
        authorization: `Bearer ${tokens.accessToken}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(write.status).toBe(403);
    expect(await json(write)).toMatchObject({ error: "origin_refused" });
  });

  it("serves no CORS on /api/auth paths but the token endpoint, on /api/mcp or on screens", async () => {
    const app = await declareApp();
    const origin = app.origins?.[0] ?? "";
    for (const path of [
      "/api/auth/oauth2/authorize",
      "/api/auth/oauth2/register",
      "/api/auth/sign-out",
      "/api/auth/get-session",
      "/api/auth/oauth2/token/",
      "/api/mcp",
      "/api/v1",
      "/consent",
      "/sign-in",
      "/",
    ]) {
      const answered = await preflight(path, origin);
      expect(
        answered.headers.get("access-control-allow-origin"),
        path,
      ).toBeNull();
      const read = await send(path, { headers: { origin } });
      expect(read.headers.get("access-control-allow-origin"), path).toBeNull();
    }
    // A post to them from the app's origin is refused by the origin check.
    for (const path of [
      "/api/auth/oauth2/register",
      "/api/auth/sign-out",
      "/consent",
    ]) {
      const posted = await send(path, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: "{}",
      });
      expect(posted.status, path).toBe(403);
      expect(
        posted.headers.get("access-control-allow-origin"),
        path,
      ).toBeNull();
    }
  });

  it("refuses a declared origin that carries our session cookie, and gives it no CORS headers", async () => {
    const app = await declareApp();
    const origin = app.origins?.[0] ?? "";
    const tokens = await appTokens(app);
    for (const path of ["/api/v1/query", "/api/auth/oauth2/token"]) {
      const posted = await send(path, {
        method: "POST",
        headers: {
          origin,
          cookie: tokens.cookie,
          authorization: `Bearer ${tokens.accessToken}`,
          "content-type": "application/json",
        },
        body: "{}",
      });
      expect(posted.status, path).toBe(403);
      expect(await json(posted), path).toMatchObject({
        error: "origin_refused",
      });
      expect(
        posted.headers.get("access-control-allow-origin"),
        path,
      ).toBeNull();
    }
    const read = await send("/api/v1/openapi.json", {
      headers: { origin, cookie: tokens.cookie },
    });
    expect(read.headers.get("access-control-allow-origin")).toBeNull();
    // Without a bearer token, /api/v1 from the app's origin is refused too.
    const bare = await send("/api/v1/query", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: "{}",
    });
    expect(bare.status).toBe(403);
    expect(await json(bare)).toMatchObject({ error: "origin_refused" });
  });

  it("keys CORS and the origin check to the app's own token: an API key, a page export's token, the CLI's token or another app's token gets neither", async () => {
    const app = await declareApp();
    const other = await declareApp();
    const origin = app.origins?.[0] ?? "";
    const tokens = await appTokens(app);
    const others = await appTokens(other);
    const bearers: [string, string][] = [
      ["an API key", `mb_sk_${randomBytes(32).toString("base64url")}`],
      ["a page export's token", `mb_pr_${randomBytes(32).toString("hex")}`],
      ["the CLI's token", await forge(tokens, { azp: "mb-cli" })],
      ["another app's token", others.accessToken],
      [
        "a token naming no declared app",
        await forge(tokens, { azp: "app:never_declared" }),
      ],
      ["no JWT at all", "junk"],
    ];
    for (const [what, bearer] of bearers) {
      const read = await send("/api/v1/openapi.json", {
        headers: { origin, authorization: `Bearer ${bearer}` },
      });
      expect(read.headers.get("access-control-allow-origin"), what).toBeNull();
      const posted = await send("/api/v1/query", {
        method: "POST",
        headers: {
          origin,
          authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
        },
        body: "{}",
      });
      expect(posted.status, what).toBe(403);
      expect(await json(posted), what).toMatchObject({
        error: "origin_refused",
      });
      expect(
        posted.headers.get("access-control-allow-origin"),
        what,
      ).toBeNull();
    }
    // Any credential header at the token endpoint is held to the same test.
    const basic = await tokenRequest(
      {
        grant_type: "refresh_token",
        client_id: app.client,
        refresh_token: tokens.refreshToken,
        resource: API,
      },
      {
        origin,
        authorization: `Basic ${Buffer.from(`${app.client}:x`).toString("base64")}`,
      },
    );
    expect(basic.status).toBe(403);
    expect(basic.headers.get("access-control-allow-origin")).toBeNull();
    // The other app's token works from its own origin.
    const own = await send("/api/v1/openapi.json", {
      headers: {
        origin: other.origins?.[0] ?? "",
        authorization: `Bearer ${others.accessToken}`,
      },
    });
    expect(own.headers.get("access-control-allow-origin")).toBe(
      other.origins?.[0],
    );
  });

  it("gives an origin that nearly matches a declared one no CORS headers, and the origin check refuses it", async () => {
    const app = await declareApp();
    const origin = app.origins?.[0] ?? "";
    const host = new URL(origin).host;
    const tokens = await appTokens(app);
    for (const near of [
      `https://${host.toUpperCase()}`,
      `https://${host}:443`,
      `https://${host}:8443`,
      `${origin}/`,
      `https://www.${host}`,
      `https://${host}.evil.example`,
      `http://${host}`,
      "null",
    ]) {
      const read = await send("/api/v1/openapi.json", {
        headers: {
          origin: near,
          authorization: `Bearer ${tokens.accessToken}`,
        },
      });
      expect(read.headers.get("access-control-allow-origin"), near).toBeNull();
      for (const path of ["/api/v1/query", "/api/auth/oauth2/token"]) {
        const answered = await preflight(path, near);
        expect(
          answered.headers.get("access-control-allow-origin"),
          `${near} ${path}`,
        ).toBeNull();
      }
      const posted = await send("/api/v1/query", {
        method: "POST",
        headers: {
          origin: near,
          authorization: `Bearer ${tokens.accessToken}`,
          "content-type": "application/json",
        },
        body: "{}",
      });
      expect(posted.status, near).toBe(403);
      expect(await json(posted), near).toMatchObject({
        error: "origin_refused",
      });
      const exchanged = await tokenRequest(
        {
          grant_type: "refresh_token",
          client_id: app.client,
          refresh_token: tokens.refreshToken,
          resource: API,
        },
        { origin: near },
      );
      expect(exchanged.status, near).toBe(403);
      expect(
        exchanged.headers.get("access-control-allow-origin"),
        near,
      ).toBeNull();
    }
  });
});

describe("a repeated client_id", () => {
  it("is refused at authorize and at the token endpoint, an empty second value included", async () => {
    const app = await declareApp();
    const tokens = await appTokens(app);
    for (const body of [
      `client_id=${encodeURIComponent(app.client)}&client_id=`,
      `client_id=&client_id=${encodeURIComponent(app.client)}`,
      `client_id=${encodeURIComponent(app.client)}&client_id=mb-cli`,
    ]) {
      const refreshed = await send("/api/auth/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `grant_type=refresh_token&${body}&refresh_token=${encodeURIComponent(tokens.refreshToken)}&resource=${encodeURIComponent(API)}`,
      });
      expect(refreshed.status, body).toBe(400);
      expect(await json(refreshed), body).toMatchObject({
        error: "invalid_request",
      });
    }
    const { cookie } = await signIn();
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({
      response_type: "code",
      client_id: app.client,
      redirect_uri: APP_REDIRECT,
      scope: SCOPE,
      state: "state-1",
      resource: API,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    for (const second of ["", "mb-cli", app.client]) {
      const repeated = new URLSearchParams(query);
      repeated.append("client_id", second);
      const response = await send(
        `/api/auth/oauth2/authorize?${repeated.toString()}`,
        { headers: { cookie } },
      );
      expect(response.status, second).toBe(400);
      expect(response.headers.get("location"), second).toBeNull();
      expect(await json(response), second).toMatchObject({
        error: "invalid_request",
      });
    }
  });
});

/** A token's issue time is in whole seconds, so a revocation is only seen by tokens issued a second before it. */
const nextSecond = () => new Promise((done) => setTimeout(done, 1100));

const refreshOf = (app: App, refreshToken: string) =>
  tokenRequest({
    grant_type: "refresh_token",
    client_id: app.client,
    refresh_token: refreshToken,
    resource: API,
  });

const consentsOf = async (client: string) =>
  (
    await migrator.query("select 1 from oauth_consent where client_id = $1", [
      client,
    ])
  ).rowCount;

describe("ending a declared app's connection under Settings", () => {
  it("stops its access token at the next request and refuses its refresh token, and leaves the person's other grants alone", async () => {
    const app = await declareApp();
    const kept = await declareApp();
    const tokens = await appTokens(app);
    const other = await appTokens(kept, SCOPE, tokens);
    const connector = await connect(SCOPE, {
      signedIn: tokens,
      client: await register(),
    });
    await nextSecond();

    const listed = await send("/api/v1/me/connections", {
      headers: { cookie: tokens.cookie, origin: BASE },
    });
    expect(listed.status).toBe(200);
    const connection = (
      (await json(listed)).connections as {
        id: string;
        client: { id: string };
      }[]
    ).find((each) => each.client.id === app.client);
    expect(connection).toBeDefined();
    const ended = await send(
      `/api/v1/me/connections/${String(connection?.id)}`,
      { method: "DELETE", headers: { cookie: tokens.cookie, origin: BASE } },
    );
    expect(ended.status).toBe(200);

    const refused = await whoami(tokens.accessToken);
    expect([refused.status, refused.headers.get("www-authenticate")]).toEqual(
      API_INVALID,
    );
    expect(await json(await refreshOf(app, tokens.refreshToken))).toMatchObject(
      { error: "invalid_grant" },
    );
    expect(await consentsOf(app.client)).toBe(0);
    // The person's other app and connector are untouched.
    expect((await whoami(other.accessToken)).status).toBe(200);
    expect((await refreshOf(kept, other.refreshToken)).status).toBe(200);
    expect((await mcp(connector.accessToken)).status).toBe(200);
  });
});

describe("GET /api/v1/me", () => {
  const withMe = createApp({
    pool,
    auth,
    gitSha: "declared-apps",
    logger,
    preferences: createPreferences({
      pool,
      authorizer: createAuthorizer(cerbosUrl()),
      audit: signInAudit,
    }),
  });
  const me = (headers: Record<string, string>, method = "GET") =>
    send(
      "/api/v1/me" + (method === "GET" ? "" : "/preferences"),
      {
        method,
        headers: { ...headers, "content-type": "application/json" },
        ...(method === "GET" ? {} : { body: '{"theme":"dark"}' }),
      },
      undefined,
      withMe,
    );

  it("answers a declared app's token that holds profile with the person a session gets, and refuses every other bearer token", async () => {
    const app = await declareApp();
    const tokens = await appTokens(app, `profile ${SCOPE}`);
    expect(String(tokens.claims.scope).split(" ")).toContain("profile");
    const session = await me({ cookie: tokens.cookie, origin: BASE });
    expect(session.status).toBe(200);
    const fromSession = await json(session);
    const asApp = await me({ authorization: `Bearer ${tokens.accessToken}` });
    expect(asApp.status).toBe(200);
    expect(await json(asApp)).toEqual(fromSession);
    expect(fromSession).toMatchObject({ kind: "person", email: tokens.email });

    // The same person's token from another app, without profile, and the
    // other bearer tokens a person can hold: none reads the profile. An API
    // key and a service account's token are refused at both routes in
    // services/preferences_security_test.ts.
    const without = await appTokens(await declareApp(), SCOPE, tokens);
    const connector = await connect();
    for (const [what, token, status] of [
      ["an app token without profile", without.accessToken, 403],
      [
        "a connector's token, made out to /api/v1",
        await forge(connector, { aud: API }),
        403,
      ],
      ["the CLI's token", await forge(tokens, { azp: "mb-cli" }), 403],
      [
        "a token naming no declared app",
        await forge(tokens, { azp: "app:gone" }),
        401,
      ],
      ["no JWT at all", "junk", 401],
    ] as const) {
      const refused = await me({ authorization: `Bearer ${token}` });
      expect(refused.status, what).toBe(status);
      expect(await refused.text(), what).not.toContain(tokens.email);
    }
    // The app's read is on record as the app's, and the refusal without
    // profile as a refusal.
    const { rows } = await migrator.query<Record<string, string>>(
      `select decision, status, reason, client_id from audit_event
       where action in ('get_me', 'preferences') and principal_id = $1`,
      [String(tokens.claims.sub)],
    );
    expect(rows).toContainEqual({
      decision: "allow",
      status: "decided",
      reason: "app_profile",
      client_id: app.client,
    });
    expect(rows).toContainEqual({
      decision: "deny",
      status: "forbidden",
      reason: "session_required",
      client_id: without.claims.azp,
    });
  });

  it("keeps the personal write session-only: an app's token with profile cannot change preferences", async () => {
    const app = await declareApp();
    const tokens = await appTokens(app, `profile ${SCOPE}`);
    const write = await me(
      { authorization: `Bearer ${tokens.accessToken}` },
      "PUT",
    );
    expect(write.status).toBe(403);
    const after = await json(
      await me({ authorization: `Bearer ${tokens.accessToken}` }),
    );
    expect(after.theme).toBe("system");
  });

  it("is read by the published client, over a real socket, with an app's token: /me and a read route", async () => {
    const app = await declareApp();
    const tokens = await appTokens(app, `profile ${SCOPE}`);
    const server = serve({
      fetch: withMe.fetch,
      port: 0,
      hostname: "127.0.0.1",
    });
    try {
      await new Promise((resolve) => server.once("listening", resolve));
      const address = server.address();
      if (address === null || typeof address === "string")
        throw new Error("expected a TCP address");
      const api = createApi({
        baseUrl: `http://127.0.0.1:${String(address.port)}`,
        token: () => tokens.accessToken,
        // Through the trusted proxy, from an address of its own, so the rate
        // limits count no other test's requests.
        fetch: (request) => {
          request.headers.set("x-forwarded-for", freshAddress());
          return fetch(request);
        },
      });
      const person = await read(api.GET("/api/v1/me"));
      expect(person).toMatchObject({ kind: "person", email: tokens.email });
      const contract = await read(api.GET("/api/v1/openapi.json"));
      expect(contract).toMatchObject({ openapi: "3.1.0" });
    } finally {
      server.close();
    }
  });
});

describe("a declared app's revocation (RFC 7009)", () => {
  const revoke = (
    fields: Record<string, string>,
    headers: Record<string, string> = {},
  ) =>
    send("/api/auth/oauth2/revoke", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      body: new URLSearchParams(fields).toString(),
    });

  it("is advertised, and the app's refresh token ends its grant: both tokens stop, the person's other grants stay, and the audit has it", async () => {
    const metadata = await json(
      await send("/.well-known/oauth-authorization-server/api/auth"),
    );
    expect(metadata.revocation_endpoint).toBe(`${BASE}/api/auth/oauth2/revoke`);
    expect(metadata.revocation_endpoint_auth_methods_supported).toEqual([
      "none",
    ]);

    const app = await declareApp();
    const kept = await declareApp();
    const origin = app.origins?.[0] ?? "";
    const tokens = await appTokens(app);
    const other = await appTokens(kept, SCOPE, tokens);
    const connector = await connect(SCOPE, {
      signedIn: tokens,
      client: await register(),
    });
    const { rows: consents } = await migrator.query<{ id: string }>(
      "select id from oauth_consent where client_id = $1",
      [app.client],
    );
    await nextSecond();

    const revoked = await revoke(
      {
        client_id: app.client,
        token: tokens.refreshToken,
        token_type_hint: "refresh_token",
      },
      { origin },
    );
    expect(revoked.status).toBe(200);
    expect(await revoked.text()).toBe("");
    expect(revoked.headers.get("access-control-allow-origin")).toBe(origin);

    const refused = await whoami(tokens.accessToken);
    expect([refused.status, refused.headers.get("www-authenticate")]).toEqual(
      API_INVALID,
    );
    expect(await json(await refreshOf(app, tokens.refreshToken))).toMatchObject(
      { error: "invalid_grant" },
    );
    expect(await consentsOf(app.client)).toBe(0);
    expect((await whoami(other.accessToken)).status).toBe(200);
    expect((await refreshOf(kept, other.refreshToken)).status).toBe(200);
    expect((await mcp(connector.accessToken)).status).toBe(200);

    const { rows } = await migrator.query<Record<string, string>>(
      `select decision, status, reason, request_id, principal_kind, client_id
       from audit_event
       where action = 'revoke_connection' and principal_id = $1 and client_id = $2
       order by id`,
      [String(tokens.claims.sub), app.client],
    );
    expect(rows.map((row) => [row.decision, row.status, row.reason])).toEqual([
      ["allow", "decided", "app_revocation"],
      ["allow", "ok", `connection consent_${String(consents[0]?.id)}`],
    ]);
    expect(rows[0]?.request_id).toBe(rows[1]?.request_id);
    expect(rows[0]?.principal_kind).toBe("person");
  });

  it("ends the grant from the app's access token too", async () => {
    const app = await declareApp();
    const tokens = await appTokens(app);
    await nextSecond();
    const revoked = await revoke({
      client_id: app.client,
      token: tokens.accessToken,
      token_type_hint: "access_token",
    });
    expect(revoked.status).toBe(200);
    expect((await whoami(tokens.accessToken)).status).toBe(401);
    expect(await json(await refreshOf(app, tokens.refreshToken))).toMatchObject(
      { error: "invalid_grant" },
    );
  });

  it("lets no access token kept from an ended grant end the grant the person makes next", async () => {
    const app = await declareApp();
    const first = await appTokens(app);
    // The first grant's access token, an hour from expiry and issued two
    // minutes ago, before the grant ended.
    const now = Math.floor(Date.now() / 1000);
    const kept = await forge(first, { iat: now - 120, exp: now + 3000 });
    expect(
      (await revoke({ client_id: app.client, token: first.refreshToken }))
        .status,
    ).toBe(200);
    // The first grant ended a minute ago, so the next one is clear of the
    // clock tolerance that refuses tokens issued just after a revocation.
    await migrator.query(
      `update oauth_revocation set revoked_at = revoked_at - interval '1 minute'
       where user_id = $1 and client_id = $2`,
      [String(first.claims.sub), app.client],
    );
    const next = await appTokens(app, SCOPE, first);
    expect((await whoami(next.accessToken)).status).toBe(200);

    const answered = await revoke({ client_id: app.client, token: kept });
    expect([answered.status, await answered.text()]).toEqual([200, ""]);
    expect((await whoami(next.accessToken)).status).toBe(200);
    expect((await refreshOf(app, next.refreshToken)).status).toBe(200);
    expect(await consentsOf(app.client)).toBe(1);
  });

  it("lets a rotated refresh token end nothing", async () => {
    const app = await declareApp();
    const tokens = await appTokens(app);
    const rotated = await refreshOf(app, tokens.refreshToken);
    expect(rotated.status).toBe(200);
    const live = await json(rotated);
    const answered = await revoke({
      client_id: app.client,
      token: tokens.refreshToken,
      token_type_hint: "refresh_token",
    });
    expect([answered.status, await answered.text()]).toEqual([200, ""]);
    expect((await whoami(String(live.access_token))).status).toBe(200);
    expect((await refreshOf(app, String(live.refresh_token))).status).toBe(200);
    expect(await consentsOf(app.client)).toBe(1);
  });

  it("answers another app's token, an expired one and one never issued alike, and ends nothing", async () => {
    const app = await declareApp();
    const other = await declareApp();
    const mine = await appTokens(app);
    const theirs = await appTokens(other);
    const expired = await forge(mine, {
      iat: Math.floor(Date.now() / 1000) - 7200,
      exp: Math.floor(Date.now() / 1000) - 3600,
    });
    const answers: [number, string][] = [];
    for (const token of [
      theirs.accessToken,
      theirs.refreshToken,
      expired,
      randomBytes(32).toString("base64url"),
      "junk",
    ]) {
      const answered = await revoke({ client_id: app.client, token });
      answers.push([answered.status, await answered.text()]);
    }
    expect(new Set(answers.map((each) => JSON.stringify(each)))).toEqual(
      new Set([JSON.stringify([200, ""])]),
    );
    await nextSecond();
    expect((await whoami(theirs.accessToken)).status).toBe(200);
    expect((await refreshOf(other, theirs.refreshToken)).status).toBe(200);
    expect((await whoami(mine.accessToken)).status).toBe(200);
    expect(await consentsOf(other.client)).toBe(1);
  });

  it("refuses every other client before it reads the token, the same way whatever the token, and their grants keep working", async () => {
    const connector = await connect();
    const app = await declareApp();
    const tokens = await appTokens(app);
    for (const client of [
      "mb-cli",
      connector.client,
      "sa:anything",
      "app:never_declared",
    ]) {
      const answers = [];
      for (const token of [
        connector.refreshToken,
        connector.accessToken,
        tokens.refreshToken,
        "junk",
      ]) {
        const answered = await revoke({ client_id: client, token });
        answers.push([answered.status, await json(answered)]);
      }
      expect(answers[0]?.[0], client).toBe(400);
      expect(answers[0]?.[1], client).toMatchObject({
        error: "invalid_client",
      });
      for (const answer of answers) expect(answer, client).toEqual(answers[0]);
    }
    for (const [what, body] of [
      ["no client_id", `token=${encodeURIComponent(tokens.refreshToken)}`],
      [
        "a repeated client_id",
        `client_id=${encodeURIComponent(app.client)}&client_id=mb-cli&token=${encodeURIComponent(tokens.refreshToken)}`,
      ],
    ] as const) {
      const answered = await send("/api/auth/oauth2/revoke", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      });
      expect(answered.status, what).toBe(400);
      expect(await json(answered), what).toMatchObject({
        error: "invalid_request",
      });
    }
    expect((await mcp(connector.accessToken)).status).toBe(200);
    expect((await whoami(tokens.accessToken)).status).toBe(200);
    expect(
      (
        await tokenRequest({
          grant_type: "refresh_token",
          client_id: connector.client,
          refresh_token: connector.refreshToken,
          resource: MCP,
        })
      ).status,
    ).toBe(200);
    expect((await refreshOf(app, tokens.refreshToken)).status).toBe(200);
  });

  it("serves CORS to the app the form names from its own origin alone, and answers a preflight", async () => {
    const app = await declareApp();
    const other = await declareApp();
    const origin = app.origins?.[0] ?? "";
    const preflight = await send("/api/auth/oauth2/revoke", {
      method: "OPTIONS",
      headers: {
        origin,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
    expect(preflight.headers.get("access-control-allow-methods")).toBe("POST");
    const own = await revoke(
      { client_id: app.client, token: "junk" },
      { origin },
    );
    expect(own.headers.get("access-control-allow-origin")).toBe(origin);
    for (const client of [other.client, "mb-cli"]) {
      const answered = await revoke(
        { client_id: client, token: "junk" },
        { origin },
      );
      expect(
        answered.headers.get("access-control-allow-origin"),
        client,
      ).toBeNull();
    }
    const elsewhere = await revoke(
      { client_id: app.client, token: "junk" },
      { origin: "https://undeclared.example.com" },
    );
    expect(elsewhere.status).toBe(403);
    expect(elsewhere.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("a declared app's page in a browser, through the published client", () => {
  // The query and page services stand in for the engine: each records who
  // reached it, so a 403 from a cross-site rule cannot pass for a read.
  const reached: { route: string; principal: Principal }[] = [];
  const queries = {
    queryDataset: (principal: Principal) => {
      reached.push({ route: "query", principal });
      return Promise.reject(notFound("dataset_not_found"));
    },
  } as unknown as QueryService;
  const pageService = {
    getPage: (principal: Principal, path: string) => {
      reached.push({ route: "page", principal });
      return Promise.resolve({ path });
    },
  } as unknown as ReturnType<typeof createPageService>;
  const stack = createApp({
    pool,
    auth,
    gitSha: "declared-apps",
    logger,
    preferences: createPreferences({
      pool,
      authorizer: createAuthorizer(cerbosUrl()),
      audit: signInAudit,
    }),
    queries,
    pageService,
  });

  /** The stack on a real socket, for the length of `use`. */
  async function served<T>(use: (origin: string) => Promise<T>): Promise<T> {
    const server = serve({
      fetch: stack.fetch,
      port: 0,
      hostname: "127.0.0.1",
    });
    try {
      await new Promise((resolve) => server.once("listening", resolve));
      const address = server.address();
      if (address === null || typeof address === "string")
        throw new Error("expected a TCP address");
      return await use(`http://127.0.0.1:${String(address.port)}`);
    } finally {
      server.close();
    }
  }

  it.each(["same-site", "cross-site"])(
    "discovers, signs in with PKCE, reads /me, a query and a page, and revokes, with the headers a %s page sends",
    async (site) => {
      const app = await declareApp();
      const origin = app.origins?.[0] ?? "";
      // What a browser puts on every fetch from the app's page: its origin,
      // where the request comes from, CORS mode and no cookie (credentials
      // are never sent cross-origin to a CORS answer without them). Each
      // request comes through the trusted proxy from an address of its own.
      const browser = () => ({
        origin,
        "sec-fetch-site": site,
        "sec-fetch-mode": "cors",
        "sec-fetch-dest": "empty",
        "x-forwarded-for": freshAddress(),
      });
      await served(async (base) => {
        const at = (url: string) => new URL(new URL(url).pathname, base);
        const discovered = await fetch(
          `${base}/.well-known/oauth-authorization-server/api/auth`,
          { headers: { ...browser(), accept: "application/json" } },
        );
        expect(discovered.status).toBe(200);
        expect(discovered.headers.get("access-control-allow-origin")).toBe(
          origin,
        );
        const metadata = await json(discovered);

        // The sign-in and consent are the stack's own pages, in the person's
        // own session: a navigation, not a fetch from the app's page.
        const person = await signIn();
        const { code, verifier } = await approve(
          app.client,
          person.cookie,
          `profile ${SCOPE}`,
          API,
        );
        const exchanged = await fetch(at(String(metadata.token_endpoint)), {
          method: "POST",
          headers: {
            ...browser(),
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            client_id: app.client,
            redirect_uri: APP_REDIRECT,
            code,
            code_verifier: verifier,
            resource: API,
          }),
        });
        expect(exchanged.status).toBe(200);
        expect(exchanged.headers.get("access-control-allow-origin")).toBe(
          origin,
        );
        const tokens = await json(exchanged);

        const api = createApi({
          baseUrl: base,
          token: () => String(tokens.access_token),
          fetch: (request) => {
            for (const [name, value] of Object.entries(browser()))
              request.headers.set(name, value);
            return fetch(request);
          },
        });
        const me = await api.GET("/api/v1/me");
        expect(me.response.status).toBe(200);
        expect(me.response.headers.get("access-control-allow-origin")).toBe(
          origin,
        );
        expect(me.data).toMatchObject({ kind: "person", email: person.email });
        // The query reached the service as the person, through the app: its
        // refusal is the service's own, not the cross-site rule's.
        const queried = await read(
          api.POST("/api/v1/query", {
            body: {
              dataset: "ecommerce_sales",
              aql: "explore { measures { total_net_sales_excl_vat } }",
            },
          }),
        ).catch((error: unknown) => error);
        expect(queried).toBeInstanceOf(ApiError);
        expect((queried as ApiError).detail?.error).toBe("dataset_not_found");
        expect(
          await read(
            api.GET("/api/v1/pages/{path}", {
              params: { path: { path: "overview" } },
            }),
          ),
        ).toEqual({ path: "overview" });
        const ours = reached.filter(
          ({ principal }) => principal.client_id === app.client,
        );
        expect(ours.map(({ route }) => route)).toEqual(["query", "page"]);
        for (const { principal } of ours)
          expect([principal.kind, principal.via]).toEqual(["person", "api"]);

        // The person's own cookie from the same page is still refused: the
        // cross-site rule guards it.
        const withCookie = (path: string, init: RequestInit = {}) =>
          fetch(`${base}${path}`, {
            ...init,
            headers: {
              ...browser(),
              cookie: person.cookie,
              "content-type": "application/json",
            },
          });
        expect((await withCookie("/api/v1/me")).status).toBe(403);
        expect(
          (
            await withCookie("/api/v1/query", {
              method: "POST",
              body: JSON.stringify({ dataset: "ecommerce_sales", aql: "x" }),
            })
          ).status,
        ).toBe(403);

        // Sign-out: the refresh token ends the grant, and the access token
        // stops at its next request.
        await nextSecond();
        const revoked = await fetch(at(String(metadata.revocation_endpoint)), {
          method: "POST",
          headers: {
            ...browser(),
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            client_id: app.client,
            token: String(tokens.refresh_token),
            token_type_hint: "refresh_token",
          }),
        });
        expect(revoked.status).toBe(200);
        expect(revoked.headers.get("access-control-allow-origin")).toBe(origin);
        expect((await api.GET("/api/v1/me")).response.status).toBe(401);
      });
    },
  );
});
