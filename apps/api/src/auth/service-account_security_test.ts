import { randomBytes } from "node:crypto";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { describe, expect, it } from "vitest";
import {
  API,
  assertion,
  declaration,
  BASE,
  TOKEN_URL,
  withHeader,
  body,
  build,
  enrolled,
  from,
  keys,
  MCP,
  migrator,
  newKey,
  signIn,
  pool,
  tokenRequest,
} from "../../test/service-account.js";
import { CLIENT_REFUSED } from "./service-accounts.js";
import { createAuthenticate, resourcesFor } from "./authenticate.js";
import { authorizer } from "../../test/service-account.js";
import { connect, forge, rest } from "../../test/mcp-harness.js";
import { twoReadings } from "../../test/two-readings.js";

type World = Awaited<ReturnType<typeof enrolled>>;

const REFUSED = CLIENT_REFUSED;

describe("a service token narrowed to one role", () => {
  it("authenticates the assertion before refusing two role scopes", async () => {
    const w = await enrolled({ roles: ["viewer", "admin"] });
    const response = await w.token(
      assertion(w.name, w.pair, { signWith: await newKey() }),
      {
        resource: API,
        scope: "metrics:read session:role:viewer session:role:admin",
      },
    );
    expect(response.status).toBe(400);
    expect(await body(response)).toEqual(REFUSED);
  });
  it.each([
    "session:role:undeclared",
    "session:role:viewer session:role:admin",
    "secrets:read",
    "session:role:admin secrets:read",
  ])("refuses %s without issuing a token", async (scope) => {
    const w = await enrolled({ roles: ["viewer", "admin"] });
    const response = await w.token(undefined, {
      resource: API,
      scope: `metrics:read ${scope}`,
    });
    expect(response.status).toBe(400);
    const refused = await body(response);
    expect(refused.error).toBe("invalid_scope");
    expect(refused.access_token).toBeUndefined();
  });

  it.each([
    ["metrics:read session:role:viewer", "metrics:read session:role:admin"],
    ["metrics:read session:role:viewer", "metrics:read"],
  ])(
    "refuses repeated scope parameters without a token: %s then %s",
    async (first, second) => {
      const w = await enrolled({ roles: ["viewer", "admin"] });
      const form = new URLSearchParams({
        grant_type: "client_credentials",
        client_assertion_type:
          "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: await assertion(w.name, w.pair),
        resource: API,
      });
      form.append("scope", first);
      form.append("scope", second);
      const response = await from(w.built.app, "/api/auth/oauth2/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      });
      expect(response.status).toBe(400);
      const refused = await body(response);
      expect(refused.error).toBe("invalid_request");
      expect(refused.access_token).toBeUndefined();
    },
  );

  it.each([
    "APPLICATION/X-WWW-FORM-URLENCODED",
    "Application/X-Www-Form-Urlencoded",
  ])("checks repeated scope and grant fields with %s", async (type) => {
    const w = await enrolled({ roles: ["viewer", "admin"] });
    for (const field of ["scope", "grant_type"]) {
      const form = new URLSearchParams({
        grant_type: "client_credentials",
        client_assertion_type:
          "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: await assertion(w.name, w.pair),
        resource: API,
        scope: "metrics:read session:role:viewer",
      });
      form.append(
        field,
        field === "scope"
          ? "metrics:read session:role:admin"
          : "client_credentials",
      );
      const response = await from(w.built.app, "/api/auth/oauth2/token", {
        method: "POST",
        headers: { "content-type": type },
        body: form.toString(),
      });
      expect(response.status).toBe(400);
      const refused = await body(response);
      expect(refused.error).toBe("invalid_request");
      expect(refused.access_token).toBeUndefined();
    }
  });

  it.each(["scope[]", "scope[0]", "Scope", "SCOPE"])(
    "refuses noncanonical scope field %s rather than issuing a full token",
    async (name) => {
      const w = await enrolled({ roles: ["viewer", "admin"] });
      const response = await w.token(undefined, {
        resource: API,
        [name]: "session:role:viewer",
      });
      expect(response.status).toBe(400);
      const refused = await body(response);
      expect(refused.error).toBe("invalid_request");
      expect(refused.access_token).toBeUndefined();
    },
  );

  it.each(["scope", "Scope", "scope[]"])(
    "refuses a query %s even beside a valid form narrowing",
    async (name) => {
      const w = await enrolled({ roles: ["viewer", "admin"] });
      for (const scope of [undefined, "metrics:read session:role:viewer"]) {
        for (const queryScope of ["", "session:role:admin"]) {
          const form = new URLSearchParams({
            grant_type: "client_credentials",
            client_assertion_type:
              "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
            client_assertion: await assertion(w.name, w.pair),
            resource: API,
            ...(scope === undefined ? {} : { scope }),
          });
          const response = await from(
            w.built.app,
            `/api/auth/oauth2/token?${new URLSearchParams({ [name]: queryScope }).toString()}`,
            {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: form.toString(),
            },
          );
          expect(response.status).toBe(400);
          const refused = await body(response);
          expect(refused.error).toBe("invalid_request");
          expect(refused.access_token).toBeUndefined();
        }
      }
    },
  );

  it("refuses a forged undeclared or non-string sa_role even with the real provider signature", async () => {
    const w = await enrolled();
    const token = String((await body(await w.token())).access_token);
    const original = {
      claims: decodeJwt(token),
      header: decodeProtectedHeader(token),
    };
    expect((await w.whoami(await forge(original))).status).toBe(200);
    for (const sa_role of ["admin", ["viewer"], null, 1])
      expect((await w.whoami(await forge(original, { sa_role }))).status).toBe(
        401,
      );
  });

  it("carries one declared role to Cerbos and stops working when that role is removed", async () => {
    const w = await enrolled({ roles: ["admin", "viewer"] });
    const issued = await w.token(undefined, {
      resource: API,
      scope: "metrics:read session:role:viewer",
    });
    expect(issued.status).toBe(200);
    const token = String((await body(issued)).access_token);
    expect(decodeJwt(token).sa_role).toBe("viewer");
    const authenticate = createAuthenticate(w.built.auth, null);
    w.built.rest.get("/cerbos", async (c) => {
      const principal = await authenticate(c, resourcesFor(new URL(BASE)).api);
      return c.json({
        roles: principal.roles,
        allowed: await authorizer.authorize(principal, "view", [
          {
            kind: "report",
            id: "report:finance.html",
            attr: { audience: ["finance_viewer"] },
          },
        ]),
      });
    });
    const called = await from(w.built.rest, "/cerbos", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(await body(called)).toEqual({ roles: ["viewer"], allowed: [false] });
    w.built.access.serviceAccounts.set(w.name, {
      ...w.declared,
      roles: ["admin"],
    });
    expect((await w.whoami(token)).status).toBe(401);
  });
});

describe("a service account with a key pair", () => {
  it("gets a 10-minute token with no refresh token and calls /api/v1 as itself", async () => {
    const w = await enrolled();
    const issued = await w.token();
    expect(issued.status).toBe(200);
    const tokens = await body(issued);
    expect(tokens).toMatchObject({
      token_type: "Bearer",
      expires_in: 600,
      scope: "metrics:read",
    });
    expect(tokens.refresh_token).toBeUndefined();
    const access = String(tokens.access_token);
    const claims = decodeJwt(access);
    expect(claims).toMatchObject({
      aud: API,
      sub: `sa:${w.name}`,
      azp: `sa:${w.name}`,
      sa_kid: w.pair.kid,
    });
    expect(claims.sid).toBeUndefined();
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBe(600);

    const called = await w.whoami(access);
    expect(called.status).toBe(200);
    expect(await body(called)).toEqual({
      kind: "service_account",
      id: w.name,
      roles: ["viewer"],
      attributes: { markets: ["DK"] },
      via: "api",
      client_id: `sa:${w.name}`,
      connection: {
        kind: "key_pair",
        id: w.pair.kid,
        expiresAt: Number(claims.exp) * 1000,
      },
    });
  });

  it("gets a token for the MCP connector, which the REST API does not take, and the reverse", async () => {
    const w = await enrolled();
    const forMcp = String(
      (await body(await w.token(undefined, { resource: MCP }))).access_token,
    );
    const forApi = String((await body(await w.token())).access_token);
    expect(decodeJwt(forMcp).aud).toBe(MCP);
    const get = (token: string, path: string) =>
      from(w.built.app, path, {
        headers: { authorization: `Bearer ${token}` },
      });
    // An authenticated MCP route answers 405 to a GET; the REST stand-in answers 200.
    expect((await get(forMcp, "/api/mcp")).status).toBe(405);
    expect((await get(forApi, "/api/mcp")).status).toBe(401);
    expect((await w.whoami(forApi)).status).toBe(200);
    expect((await w.whoami(forMcp)).status).toBe(401);
  });

  it.each([
    ["no resource", {}, "invalid_target"],
    [
      "a resource that is no audience",
      { resource: `${API}/other` },
      "invalid_target",
    ],
    [
      "offline_access, for a refresh token",
      { resource: API, scope: "offline_access" },
      "invalid_scope",
    ],
    [
      "a scope the account lacks",
      { resource: API, scope: "openid" },
      "invalid_scope",
    ],
  ])("refuses a token request with %s", async (_, fields, error) => {
    const w = await enrolled();
    const response = await w.token(undefined, fields);
    expect(response.status).toBe(400);
    expect(await body(response)).toMatchObject({ error });
  });

  it("gives no token when the provider would verify another assertion than the checks read", async () => {
    const w = await enrolled();
    const forged = await assertion(w.name, w.pair, {
      signWith: await newKey(),
    });
    const shown = {
      grant_type: "client_credentials",
      client_assertion_type:
        "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: forged,
      resource: API,
    };
    const ask = async (type: string, sent: string) =>
      body(
        await from(w.built.app, "/api/auth/oauth2/token", {
          method: "POST",
          headers: { "content-type": type },
          body: sent,
        }),
      );
    // A fresh assertion each time: the provider takes each one once.
    for (const at of [0, 1]) {
      const request = twoReadings(
        shown,
        "client_assertion",
        await assertion(w.name, w.pair),
      )[at];
      expect(await ask(request?.type ?? "", request?.body ?? "")).toMatchObject(
        {
          error: "invalid_request",
          error_description:
            "client_assertion must read the same in the body and its content type.",
        },
      );
    }
    // The checks would read the empty value and skip the account altogether.
    const repeated = new URLSearchParams({
      ...shown,
      client_assertion: await assertion(w.name, w.pair),
    });
    repeated.append("client_assertion", "");
    expect(
      await ask("application/x-www-form-urlencoded", repeated.toString()),
    ).toMatchObject({
      error: "invalid_request",
      error_description: "client_assertion must not be repeated.",
    });
  });

  it("refuses an assertion that does not name its type", async () => {
    const w = await enrolled();
    const signed = await assertion(w.name, w.pair);
    const response = await from(w.built.app, "/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_assertion: signed,
        resource: API,
      }).toString(),
    });
    expect(response.status).toBe(400);
    expect(await body(response)).toMatchObject({ error: "invalid_client" });
  });
});

// Every way an assertion can fail answers the same, so a refusal does not tell
// a stranger which check failed, whether the account exists or its key lived.
const CASES: [string, (w: World) => Promise<Response>][] = [
  [
    "a replayed assertion (jti)",
    async (w) => {
      const signed = await assertion(w.name, w.pair);
      expect((await w.token(signed)).status).toBe(200);
      return w.token(signed);
    },
  ],
  [
    "an assertion for the wrong aud",
    (w) => w.token(assertion(w.name, w.pair, { aud: API })),
  ],
  [
    "an assertion for the issuer, which Better Auth would also take",
    (w) => w.token(assertion(w.name, w.pair, { aud: `${BASE}/api/auth` })),
  ],
  [
    "an assertion whose aud is a list of one, the endpoint",
    (w) => w.token(assertion(w.name, w.pair, { aud: [TOKEN_URL] })),
  ],
  [
    "an assertion whose aud is a list that holds the endpoint",
    (w) => w.token(assertion(w.name, w.pair, { aud: [TOKEN_URL, API] })),
  ],
  [
    "an assertion with the algorithm none",
    async (w) => {
      const [header = "", payload = ""] = withHeader(
        await assertion(w.name, w.pair),
        {
          alg: "none",
        },
      ).split(".");
      return w.token(`${header}.${payload}.`);
    },
  ],
  [
    "an assertion signed with HS256",
    (w) =>
      w.token(
        assertion(w.name, w.pair, {
          signWith: { alg: "HS256", privateKey: randomBytes(32) },
        }),
      ),
  ],
  [
    "an assertion whose alg is not the key's",
    async (w) =>
      w.token(withHeader(await assertion(w.name, w.pair), { alg: "ES256" })),
  ],
  [
    "an assertion that lives more than 300 seconds",
    (w) =>
      w.token(
        assertion(w.name, w.pair, { exp: Math.floor(Date.now() / 1000) + 600 }),
      ),
  ],
  [
    "an assertion with no jti",
    (w) => w.token(assertion(w.name, w.pair, { jti: null })),
  ],
  [
    "an assertion that has expired",
    (w) =>
      w.token(
        assertion(w.name, w.pair, { exp: Math.floor(Date.now() / 1000) - 30 }),
      ),
  ],
  [
    "an assertion signed by a key that is not the account's",
    async (w) =>
      w.token(assertion(w.name, w.pair, { signWith: await newKey() })),
  ],
  [
    "a kid the account does not have",
    (w) => w.token(assertion(w.name, w.pair, { kid: "no-such-key" })),
  ],
  [
    "an assertion with no kid",
    (w) => w.token(assertion(w.name, w.pair, { kid: null })),
  ],
  [
    "a revoked key's next token",
    async (w) => {
      const revoked = await keys(
        w.built,
        w.cookie,
        w.name,
        "DELETE",
        undefined,
        w.pair.kid,
      );
      expect(revoked.status).toBe(200);
      return w.token();
    },
  ],
  [
    "a key past its maximum age",
    async (w) => {
      await migrator.query(
        "update service_account_key set created_at = now() - interval '91 days' where client_id = $1",
        [`sa:${w.name}`],
      );
      return w.token();
    },
  ],
  [
    "a removed declaration",
    (w) => {
      // The next deploy: the same database, a project that no longer declares it.
      const later = build([]);
      return assertion(w.name, w.pair).then((signed) =>
        tokenRequest(later, signed),
      );
    },
  ],
  [
    "an account that was never declared",
    (w) => w.token(assertion(w.name, w.pair, { sub: "sa:never_declared" })),
  ],
  [
    "a client that is not a service account",
    (w) => w.token(assertion(w.name, w.pair, { sub: "mb-cli" })),
  ],
  [
    "an account that no longer allows key pairs",
    async (w) => {
      const later = build([{ ...w.declared, credential_kinds: ["api_key"] }]);
      return tokenRequest(later, await assertion(w.name, w.pair));
    },
  ],
];

describe("the token endpoint's refusals", () => {
  it.each(CASES)("refuses %s", async (name, attempt) => {
    const response = await attempt(await enrolled());
    expect(response.status, name).toBe(400);
    expect(await body(response), name).toEqual(REFUSED);
  });

  it("answers every one of them with the same bytes", async () => {
    const answers = new Set<string>();
    for (const [, attempt] of CASES) {
      const response = await attempt(await enrolled());
      answers.add(`${String(response.status)} ${await response.text()}`);
    }
    expect([...answers]).toHaveLength(1);
  });
});

describe("what a token in hand is worth", () => {
  it("is refused on its next request once its key is revoked", async () => {
    const w = await enrolled();
    const access = String((await body(await w.token())).access_token);
    expect((await w.whoami(access)).status).toBe(200);
    const revoked = await keys(
      w.built,
      w.cookie,
      w.name,
      "DELETE",
      undefined,
      w.pair.kid,
    );
    expect(revoked.status).toBe(200);
    expect((await w.whoami(access)).status).toBe(401);
  });

  it("is refused once its key passes its maximum age", async () => {
    const w = await enrolled({ max_key_age_days: 1 });
    const access = String((await body(await w.token())).access_token);
    expect((await w.whoami(access)).status).toBe(200);
    await migrator.query(
      "update service_account_key set created_at = now() - interval '2 days' where client_id = $1",
      [`sa:${w.name}`],
    );
    expect((await w.whoami(access)).status).toBe(401);
  });

  it("keeps working on the other live key when one is revoked", async () => {
    const w = await enrolled();
    const second = await newKey("ES256");
    expect(
      (await keys(w.built, w.cookie, w.name, "POST", second.jwk)).status,
    ).toBe(201);
    const viaSecond = String(
      (await body(await w.token(assertion(w.name, second)))).access_token,
    );
    await keys(w.built, w.cookie, w.name, "DELETE", undefined, w.pair.kid);
    expect((await w.whoami(viaSecond)).status).toBe(200);
  });

  it("is refused on the next request after the declaration is removed, and stays dead when it is declared again", async () => {
    const w = await enrolled();
    const access = String((await body(await w.token())).access_token);
    const removed = build([]);
    const refused = await from(removed.rest, "/api/v1/whoami", {
      headers: { authorization: `Bearer ${access}` },
    });
    expect(refused.status).toBe(401);
    // The deploy disables the client and revokes its keys in one transaction.
    await removed.sync([`sa:${w.name}`]);
    const client = `sa:${w.name}`;
    expect(
      (
        await pool.query(
          "select disabled from oauth_client where client_id = $1",
          [client],
        )
      ).rows,
    ).toEqual([{ disabled: true }]);
    const live = () =>
      pool.query(
        "select 1 from service_account_key where client_id = $1 and revoked_at is null",
        [client],
      );
    expect((await live()).rowCount).toBe(0);
    // Declared again, with other roles: the account starts with no keys, the
    // token and the key from before stay dead, and a new key works.
    const changed = build([{ ...w.declared, roles: ["finance_viewer"] }]);
    await changed.sync();
    expect((await live()).rowCount).toBe(0);
    const back = await from(changed.rest, "/api/v1/whoami", {
      headers: { authorization: `Bearer ${access}` },
    });
    expect(back.status).toBe(401);
    expect(
      (await tokenRequest(changed, await assertion(w.name, w.pair))).status,
    ).toBe(400);
    const cookie = await signIn(changed, ["admin"]);
    const fresh = await newKey();
    expect(
      (await keys(changed, cookie, w.name, "POST", fresh.jwk)).status,
    ).toBe(201);
    const issued = await tokenRequest(changed, await assertion(w.name, fresh));
    const viaFresh = String((await body(issued)).access_token);
    expect(
      await body(
        await from(changed.rest, "/api/v1/whoami", {
          headers: { authorization: `Bearer ${viaFresh}` },
        }),
      ),
    ).toMatchObject({ roles: ["finance_viewer"] });
  });

  it("revokes the keys of an account that stops allowing key pairs, and creates no client by itself", async () => {
    const w = await enrolled();
    const later = build([{ ...w.declared, credential_kinds: ["api_key"] }]);
    await later.sync([`sa:${w.name}`]);
    const { rows } = await pool.query<{ revoked_at: Date | null }>(
      "select revoked_at from service_account_key where client_id = $1",
      [`sa:${w.name}`],
    );
    expect(rows.map((row) => row.revoked_at !== null)).toEqual([true]);
    // A declared account has no client until the start-up sync makes one: an
    // assertion does not, and is refused.
    const declared = declaration();
    const unsynced = build([declared]);
    const pair = await newKey();
    const response = await tokenRequest(
      unsynced,
      await assertion(declared.name, pair),
    );
    expect(await body(response)).toEqual(REFUSED);
    expect(
      (
        await pool.query("select 1 from oauth_client where client_id = $1", [
          `sa:${declared.name}`,
        ])
      ).rowCount,
    ).toBe(0);
  });

  it("clears a used assertion only ten minutes after it expired", async () => {
    const w = await enrolled();
    const row = (age: string, id: string) =>
      migrator.query(
        `insert into oauth_client_assertion (id, expires_at)
         values ($1, now() - $2::interval) on conflict do nothing`,
        [`${w.name}-${id}`, age],
      );
    await row("1 minute", "recent");
    await row("11 minutes", "old");
    expect((await w.token()).status).toBe(200);
    const { rows } = await migrator.query<{ id: string }>(
      "select id from oauth_client_assertion where id like $1",
      [`${w.name}-%`],
    );
    expect(rows.map((each) => each.id)).toEqual([`${w.name}-recent`]);
    await migrator.query(
      "delete from oauth_client_assertion where id like $1",
      [`${w.name}-%`],
    );
  });

  it("is refused from outside source_cidrs, and from inside the same IPv6 /64 when the range is one address", async () => {
    const w = await enrolled({
      source_cidrs: ["10.1.0.0/16", "2001:db8::1/128"],
    });
    const access = String((await body(await w.token())).access_token);
    const status = async (address?: string) =>
      (await w.whoami(access, address)).status;
    expect(await status("10.1.2.3")).toBe(200);
    expect(await status("2001:db8::1")).toBe(200);
    expect(await status("10.2.0.1")).toBe(401);
    expect(await status("2001:db8::2")).toBe(401);
    expect(await status("2001:db8:0:1::1")).toBe(401);
    // No forwarded address: the proxy itself, which no range names.
    const bare = await w.built.rest.request("/api/v1/whoami", {
      headers: { authorization: `Bearer ${access}` },
    });
    expect(bare.status).toBe(401);
  });

  it("is checked against the address the proxy saw, and no hop a client added", async () => {
    const w = await enrolled({ source_cidrs: ["10.1.0.0/16"] });
    const access = String((await body(await w.token())).access_token);
    const asked = (forwarded: string) =>
      w.built.rest.request(
        "/api/v1/whoami",
        {
          headers: {
            authorization: `Bearer ${access}`,
            "x-forwarded-for": forwarded,
          },
        },
        { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
      );
    // The proxy (127.0.0.1) saw 10.1.2.3 itself.
    expect((await asked("10.1.2.3")).status).toBe(200);
    // The proxy saw 10.9.9.9, which sent a header claiming to be 10.1.2.3.
    expect((await asked("10.1.2.3, 10.9.9.9")).status).toBe(401);
  });

  it("never takes loopback for a client when no address can be read", async () => {
    // Better Auth answers 127.0.0.1 in development and test when it finds
    // nothing; a range for loopback must not let that in.
    const w = await enrolled({ source_cidrs: ["127.0.0.0/8"] });
    const access = String((await body(await w.token())).access_token);
    const bare = await w.built.rest.request("/api/v1/whoami", {
      headers: { authorization: `Bearer ${access}` },
    });
    expect(bare.status).toBe(401);
    const forwarded = await w.whoami(access, "127.0.0.9");
    expect(forwarded.status).toBe(200);
  });
});

describe("a token with no session", () => {
  async function accountToken() {
    const w = await enrolled();
    const access = String((await body(await w.token())).access_token);
    const as = (claims: Record<string, unknown>) =>
      forge(
        {
          claims: decodeJwt(access),
          header: decodeProtectedHeader(access),
        },
        claims,
      );
    return { w, as, access };
  }

  it("is accepted for a service account's client, and only without a sid", async () => {
    const { w, as, access } = await accountToken();
    expect((await w.whoami(await as({}))).status).toBe(200);
    expect((await w.whoami(await as({ sid: "a-session" }))).status).toBe(401);
    // Not its own client's token: a subject that is another client, or a person.
    expect((await w.whoami(await as({ sub: "sa:other" }))).status).toBe(401);
    expect((await w.whoami(await as({ sa_kid: undefined }))).status).toBe(401);
    const { iat = 0 } = decodeJwt(access);
    expect((await w.whoami(await as({ exp: iat + 3600 }))).status).toBe(401);
  });

  it("is refused for a person's, MCP's or the CLI's client", async () => {
    const person = await connect();
    // The harness's api holds the rules that name this person.
    const asked = async (claims: Record<string, unknown>) =>
      (
        await rest.request("/api/v1/whoami", {
          headers: {
            authorization: `Bearer ${await forge(person, { aud: API, ...claims })}`,
          },
        })
      ).status;
    // The same token with the session it had is a person's, and is accepted.
    expect(await asked({})).toBe(200);
    expect(await asked({ sid: undefined })).toBe(401);
    // Naming a client of the CLI or MCP kind does not make a sessionless token welcome.
    for (const azp of ["mb-cli", "an-mcp-client"])
      expect(await asked({ azp, sid: undefined })).toBe(401);
  });
});

describe("clients other than service accounts", () => {
  it("cannot register for client_credentials or a key", async () => {
    const w = await enrolled();
    for (const registration of [
      {
        token_endpoint_auth_method: "none",
        grant_types: ["client_credentials"],
      },
      {
        token_endpoint_auth_method: "private_key_jwt",
        grant_types: ["client_credentials"],
        jwks: { keys: [w.pair.jwk] },
      },
    ]) {
      const response = await from(w.built.app, "/api/auth/oauth2/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "x",
          redirect_uris: ["https://x.example/cb"],
          ...registration,
        }),
      });
      expect(response.status).toBe(400);
    }
  });
});
