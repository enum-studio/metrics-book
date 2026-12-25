import { grantAccess } from "../../test/database-grants.js";
import { randomUUID } from "node:crypto";
import {
  decodeJwt,
  exportJWK,
  generateKeyPair,
  SignJWT,
  UnsecuredJWT,
} from "jose";
import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createAuthenticate } from "./authenticate.js";
import {
  API,
  assignments,
  auth,
  BASE,
  connect,
  forge,
  INVALID,
  MCP,
  mcp,
  METADATA,
  migrator,
  pool,
  refusal,
  resources,
  rest,
  send,
  json,
} from "../../test/mcp-harness.js";
import { cookiePrefixFor } from "./auth.js";

/** The session cookie's name on the http://localhost:3000 base URL these tests run on. */
const SESSION_COOKIE = `${cookiePrefixFor(new URL("http://localhost:3000"))}.session_token`;

/** Whether a pool.query call reads the provider's key table. */
function readsKeys(call: unknown[]): boolean {
  const query = call[0];
  return (
    typeof query === "object" &&
    query !== null &&
    "text" in query &&
    String(query.text).includes('from "jwks"')
  );
}

const API_INVALID = [401, 'Bearer error="invalid_token"'];

/**
 * An authenticator with nothing cached, so the key set it reads is the table
 * as it is now, behind the REST-audience route that stands in for /api/v1.
 */
function freshAuthenticator() {
  const authenticateNow = createAuthenticate(auth, null);
  const route = new Hono();
  route.get("/", async (c) => c.json(await authenticateNow(c, resources.api)));
  return {
    whoami: async (token: string) =>
      await route.request("/", {
        headers: { authorization: `Bearer ${token}` },
      }),
  };
}

/** A key the provider did not make, in the table with this retirement time. */
async function plantKey(retiredAgo: string) {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", {
    crv: "Ed25519",
  });
  const kid = `planted-${randomUUID()}`;
  await migrator.query(
    `insert into jwks (id, public_key, private_key, created_at, expires_at, alg)
     values ($1, $2, 'unused', '2000-01-01', now() - $3::interval, 'EdDSA')`,
    [kid, JSON.stringify(await exportJWK(publicKey)), retiredAgo],
  );
  return { kid, privateKey };
}

describe("a request with no usable token", () => {
  it("is turned away at the gate with the challenge, for a missing credential", async () => {
    const response = await mcp(null);
    expect(await refusal(response)).toEqual([
      401,
      `Bearer resource_metadata="${METADATA}"`,
    ]);
    const stream = await mcp(null, { method: "GET" });
    expect(stream.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${METADATA}"`,
    );
  });

  it("is refused for a session cookie, which is no credential at the connector", async () => {
    const { cookie } = await connect();
    const response = await mcp(null, { headers: { cookie, origin: BASE } });
    expect(await refusal(response)).toEqual([
      401,
      `Bearer resource_metadata="${METADATA}"`,
    ]);
  });

  it.each([
    ["junk", "Bearer junk"],
    ["two tokens", "Bearer a b"],
  ])("is refused for %s as the Authorization header", async (_, value) => {
    const response = await mcp(null, { headers: { authorization: value } });
    expect(await refusal(response)).toEqual(INVALID);
  });

  it.each([
    ["another scheme", "Basic dXNlcjpwYXNz"],
    ["no token", "Bearer "],
  ])(
    "is refused without naming a bad token when %s is sent",
    async (_, value) => {
      // RFC 6750 3.1: no bearer token was sent, so there is no invalid one.
      const response = await mcp(null, { headers: { authorization: value } });
      expect(await refusal(response)).toEqual([
        401,
        `Bearer resource_metadata="${METADATA}"`,
      ]);
    },
  );

  it("is not rescued by a valid session cookie sent beside a bad token", async () => {
    const { cookie } = await connect();
    const response = await mcp("junk", { headers: { cookie, origin: BASE } });
    expect(await refusal(response)).toEqual(INVALID);
  });

  it("is refused for a valid token whose signature was altered", async () => {
    const { accessToken } = await connect();
    const [head = "", body = "", signature = ""] = accessToken.split(".");
    const flipped = `${signature.slice(0, -2)}${signature.endsWith("AA") ? "BB" : "AA"}`;
    expect(await refusal(await mcp(`${head}.${body}.${flipped}`))).toEqual(
      INVALID,
    );
    const other = await connect();
    const swapped = `${head}.${other.accessToken.split(".")[1] ?? ""}.${signature}`;
    expect(await refusal(await mcp(swapped))).toEqual(INVALID);
  });

  it("is refused for a token no key signed, or signed with another algorithm", async () => {
    const from = await connect();
    const claims = Object.fromEntries(Object.entries(from.claims));
    const unsigned = new UnsecuredJWT(claims).encode();
    expect(await refusal(await mcp(unsigned))).toEqual(INVALID);
    const { rows } = await pool.query<{ public_key: string }>(
      "select public_key from jwks where id = $1",
      [from.header.kid],
    );
    const publicKey: unknown = JSON.parse(rows[0]?.public_key ?? "null");
    const secret = new TextEncoder().encode(JSON.stringify(publicKey));
    const hmac = await new SignJWT(claims)
      .setProtectedHeader({
        alg: "HS256",
        typ: "at+jwt",
        kid: String(from.header.kid),
      })
      .sign(secret);
    expect(await refusal(await mcp(hmac))).toEqual(INVALID);
  });

  it("is refused when signed with another algorithm by a key that is in the published set", async () => {
    const from = await connect();
    const { whoami } = freshAuthenticator();
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const kid = `rsa-${randomUUID()}`;
    // Dated long ago, so the provider never signs with it, and given an
    // expiry: it is not the signing key, and the database allows one key with
    // no expiry, which is the provider's.
    await pool.query(
      `insert into jwks (id, public_key, private_key, created_at, expires_at, alg)
       values ($1, $2, 'unused', '2000-01-01', now() + interval '1 day', 'RS256')`,
      [kid, JSON.stringify(await exportJWK(publicKey))],
    );
    try {
      const published = await auth.api.getJwks();
      expect(published.keys.map((key) => key.kid)).toContain(kid);
      const token = await new SignJWT(
        Object.fromEntries(Object.entries({ ...from.claims, aud: API })),
      )
        .setProtectedHeader({ alg: "RS256", kid, typ: "at+jwt" })
        .sign(privateKey);
      expect(await refusal(await whoami(token))).toEqual(API_INVALID);
    } finally {
      await migrator.query("delete from jwks where id = $1", [kid]);
    }
  });

  it("is refused for the wrong issuer, audience, or token type", async () => {
    const from = await connect();
    // Control: the forged token is accepted when nothing is changed.
    expect((await mcp(await forge(from))).status).toBe(200);
    const refused = [
      await forge(from, { iss: "http://localhost:3000" }),
      await forge(from, { iss: undefined }),
      await forge(from, { aud: API }),
      await forge(from, { aud: BASE }),
      await forge(from, { aud: undefined }),
      await forge(from, { aud: [MCP, API] }),
      await forge(from, { aud: [MCP] }),
      await forge(from, {}, { typ: "JWT" }),
      await forge(from, {}, { typ: undefined }),
    ];
    for (const token of refused)
      expect(await refusal(await mcp(token)), token).toEqual(INVALID);
  });

  it("is refused for an expired token, with a leeway of seconds only", async () => {
    const from = await connect();
    const now = Math.floor(Date.now() / 1000);
    expect((await mcp(await forge(from, { exp: now - 2 }))).status).toBe(200);
    expect(
      await refusal(await mcp(await forge(from, { exp: now - 60 }))),
    ).toEqual(INVALID);
    expect(
      await refusal(await mcp(await forge(from, { exp: undefined }))),
    ).toEqual(INVALID);
  });

  it("is refused for a lifetime longer than the provider gives, or an issue time in the future", async () => {
    const from = await connect();
    const now = Math.floor(Date.now() / 1000);
    const iat = Number(from.claims.iat);
    for (const changes of [
      { exp: now + 10 * 365 * 86400 },
      { exp: iat + 3601 },
      { iat: now + 86400, exp: now + 86400 + 3600 },
      { iat: undefined },
    ])
      expect(
        await refusal(await mcp(await forge(from, changes))),
        JSON.stringify(changes),
      ).toEqual(INVALID);
    expect((await mcp(await forge(from, { exp: iat + 3600 }))).status).toBe(
      200,
    );
  });

  it("stops trusting a retired key an access token's life after it retired, not 30 days", async () => {
    const from = await connect();
    const recent = await plantKey("30 minutes");
    const old = await plantKey("2 hours");
    try {
      const { whoami } = freshAuthenticator();
      const claims = Object.fromEntries(
        Object.entries({ ...from.claims, aud: API }),
      );
      const signed = (key: typeof recent) =>
        new SignJWT(claims)
          .setProtectedHeader({ alg: "EdDSA", kid: key.kid, typ: "at+jwt" })
          .sign(key.privateKey);
      expect((await whoami(await signed(recent))).status).toBe(200);
      expect(await refusal(await whoami(await signed(old)))).toEqual(
        API_INVALID,
      );
    } finally {
      await migrator.query("delete from jwks where id = any($1)", [
        [recent.kid, old.kid],
      ]);
    }
  });

  it("does no database work for a token that is not a JWT with a key id, and reads the keys once for a stream of unknown ones", async () => {
    const { whoami } = freshAuthenticator();
    const encode = (header: object) =>
      Buffer.from(JSON.stringify(header)).toString("base64url");
    const queries = vi.spyOn(pool, "query");
    try {
      for (const token of [
        "x.y.z",
        "a",
        "...",
        `${encode({ alg: "EdDSA", typ: "at+jwt" })}.e30.c2ln`,
        `${encode({ alg: "EdDSA", kid: { a: 1 } })}.e30.c2ln`,
      ])
        expect(await refusal(await whoami(token)), token).toEqual(API_INVALID);
      expect(queries).not.toHaveBeenCalled();
      const unknown = `${encode({ alg: "EdDSA", typ: "at+jwt", kid: "nope" })}.e30.c2ln`;
      for (let i = 0; i < 5; i++) await whoami(unknown);
      expect(queries.mock.calls.filter(readsKeys)).toHaveLength(1);
    } finally {
      queries.mockRestore();
    }
  });

  it("shares one key read between concurrent requests with unknown key ids, cold and stale", async () => {
    const { whoami } = freshAuthenticator();
    const unknown = `${Buffer.from(
      JSON.stringify({ alg: "EdDSA", typ: "at+jwt", kid: "nope" }),
    ).toString("base64url")}.e30.c2ln`;
    const burst = () =>
      Promise.all(Array.from({ length: 50 }, () => whoami(unknown)));
    const queries = vi.spyOn(pool, "query");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await burst();
      expect(queries.mock.calls.filter(readsKeys)).toHaveLength(1);
      vi.setSystemTime(Date.now() + 6_000);
      await burst();
      expect(queries.mock.calls.filter(readsKeys)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
      queries.mockRestore();
    }
  });

  it("reads the key set once, not at every request", async () => {
    const { accessToken } = await connect();
    expect((await mcp(accessToken)).status).toBe(200);
    const queries = vi.spyOn(pool, "query");
    try {
      expect((await mcp(accessToken)).status).toBe(200);
      expect(queries.mock.calls.filter(readsKeys)).toEqual([]);
    } finally {
      queries.mockRestore();
    }
  });

  it("is refused for a session JWT: no authorized party, no access token type", async () => {
    const from = await connect();
    // What the jwt plugin's own /token signs: the base URL as audience is
    // refused above; here even the right audience is not enough.
    expect(
      await refusal(await mcp(await forge(from, { azp: undefined }))),
    ).toEqual(INVALID);
    expect(await refusal(await mcp(await forge(from, { azp: "" })))).toEqual(
      INVALID,
    );
    expect(await refusal(await mcp(await forge(from, { azp: 7 })))).toEqual(
      INVALID,
    );
    expect(
      await refusal(await mcp(await forge(from, { sid: undefined }))),
    ).toEqual(INVALID);
    expect(
      await refusal(await mcp(await forge(from, { scope: undefined }))),
    ).toEqual(INVALID);
  });

  it("is refused for a token of the REST audience at the connector, and the connector's at the REST API", async () => {
    const from = await connect();
    const forApi = await forge(from, { aud: API });
    expect(await refusal(await mcp(forApi))).toEqual(INVALID);
    const atApi = (token: string) =>
      rest.request("/api/v1/whoami", {
        headers: { authorization: `Bearer ${token}` },
      });
    const accepted = await atApi(forApi);
    expect(accepted.status).toBe(200);
    expect(await json(accepted)).toMatchObject({
      via: "api",
      client_id: from.client,
    });
    expect(await refusal(await atApi(from.accessToken))).toEqual([
      401,
      'Bearer error="invalid_token"',
    ]);
  });
});

describe("a valid token after the world changed", () => {
  it("is refused once the rule that named the person is gone, and works again when it returns", async () => {
    const from = await connect();
    expect((await mcp(from.accessToken)).status).toBe(200);
    assignments.splice(assignments.indexOf(from.rule), 1);
    await grantAccess(assignments);
    expect(await refusal(await mcp(from.accessToken))).toEqual(INVALID);
    assignments.push(from.rule);
    await grantAccess(assignments);
    expect((await mcp(from.accessToken)).status).toBe(200);
  });

  it("is refused once its OAuth client is disabled or deleted", async () => {
    const disabled = await connect();
    expect((await mcp(disabled.accessToken)).status).toBe(200);
    await migrator.query(
      "update oauth_client set disabled = true where client_id = $1",
      [disabled.client],
    );
    expect(await refusal(await mcp(disabled.accessToken))).toEqual(INVALID);
    const deleted = await connect();
    await migrator.query("delete from oauth_client where client_id = $1", [
      deleted.client,
    ]);
    expect(await refusal(await mcp(deleted.accessToken))).toEqual(INVALID);
  });

  it("is refused once the person's row is gone, the same as for a rule", async () => {
    const from = await connect();
    await migrator.query(
      "delete from access_assignment where accepted_user_id=$1",
      [from.claims.sub],
    );
    await migrator.query(`delete from "user" where id = $1`, [from.claims.sub]);
    expect(await refusal(await mcp(from.accessToken))).toEqual(INVALID);
  });

  it("is refused once the session it came from has ended", async () => {
    const signedOut = await connect();
    expect((await mcp(signedOut.accessToken)).status).toBe(200);
    const out = await send("/api/auth/sign-out", {
      method: "POST",
      headers: {
        cookie: signedOut.cookie,
        origin: BASE,
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(out.status).toBe(200);
    expect(await refusal(await mcp(signedOut.accessToken))).toEqual(INVALID);

    // The CLI's sign-in lasts only as long as the session that approved it.
    const lapsed = await connect();
    const cli = await forge(lapsed, { azp: "mb-cli" });
    expect((await mcp(cli)).status).toBe(200);
    await migrator.query(
      `update session set expires_at = now() - interval '1 minute' where id = $1`,
      [lapsed.claims.sid],
    );
    expect(await refusal(await mcp(cli))).toEqual(INVALID);
  });

  it("outlives the session's day for a connector the person allowed, and ends at a revoke", async () => {
    const kept = await connect();
    await migrator.query(
      `update session set expires_at = now() - interval '1 minute' where id = $1`,
      [kept.claims.sid],
    );
    expect((await mcp(kept.accessToken)).status).toBe(200);
    // Signed out in that browser: the session row is gone, so the token that
    // named it ends, and the next refresh is signed with sid null and works.
    await migrator.query("delete from session where id = $1", [
      kept.claims.sid,
    ]);
    expect(await refusal(await mcp(kept.accessToken))).toEqual(INVALID);
    const refreshed = await send("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: kept.client,
        refresh_token: kept.refreshToken,
        resource: MCP,
      }).toString(),
    });
    expect(refreshed.status).toBe(200);
    const unbound = String((await json(refreshed)).access_token);
    expect(decodeJwt(unbound).sid).toBeNull();
    expect((await mcp(unbound)).status).toBe(200);
    await migrator.query(
      `insert into oauth_revocation (user_id, client_id, session_id, revoked_at)
       values ($1, $2, null, now())`,
      [kept.claims.sub, kept.client],
    );
    expect(await refusal(await mcp(unbound))).toEqual(INVALID);
  });

  it("needs a session for the CLI: a token with sid null is refused", async () => {
    const from = await connect();
    expect(
      await refusal(await mcp(await forge(from, { azp: "mb-cli", sid: null }))),
    ).toEqual(INVALID);
  });

  it("is refused when the session belongs to someone else, or to nothing", async () => {
    const mine = await connect();
    const theirs = await connect();
    expect(
      await refusal(await mcp(await forge(mine, { sid: theirs.claims.sid }))),
    ).toEqual(INVALID);
    expect(
      await refusal(await mcp(await forge(mine, { sid: randomUUID() }))),
    ).toEqual(INVALID);
  });

  it("takes the roles from the rules now, not from when the token was issued", async () => {
    const from = await connect();
    const asked = () =>
      rest.request("/api/v1/whoami", {
        headers: { authorization: `Bearer ${forgedForApi}` },
      });
    const forgedForApi = await forge(from, { aud: API });
    expect(await json(await asked())).toMatchObject({ roles: ["viewer"] });
    from.rule.roles = ["analyst"];
    await grantAccess(assignments);
    expect(await json(await asked())).toMatchObject({
      kind: "person",
      id: from.claims.sub,
      roles: ["analyst"],
    });
  });
});

describe("the scope", () => {
  it("answers 403 insufficient_scope for a token without metrics:read", async () => {
    const { accessToken, claims } = await connect("profile offline_access");
    expect(claims.scope).toBe("profile offline_access");
    const response = await mcp(accessToken);
    expect(await refusal(response)).toEqual([
      403,
      `Bearer error="insufficient_scope", scope="metrics:read", resource_metadata="${METADATA}"`,
    ]);
  });

  it("is checked after the person, so a stranger's token is a plain 401", async () => {
    const from = await connect("profile");
    assignments.splice(assignments.indexOf(from.rule), 1);
    await grantAccess(assignments);
    expect(await refusal(await mcp(from.accessToken))).toEqual(INVALID);
  });
});

describe("the session cookie at the REST audience", () => {
  const whoami = (headers: Record<string, string>) =>
    rest.request("/api/v1/whoami", { headers });

  it("resolves to the person, via the browser, with roles from the rules", async () => {
    const { cookie, claims } = await connect();
    const response = await whoami({ cookie });
    expect(response.status).toBe(200);
    expect(await json(response)).toEqual({
      kind: "person",
      id: claims.sub,
      roles: ["viewer"],
      attributes: {},
      via: "browser",
      client_id: null,
      connection: { kind: "session", id: claims.sid },
    });
  });

  it("is refused with 401 for no session, and 403 once the person's rule is gone", async () => {
    expect(
      await refusal(await whoami({ cookie: `${SESSION_COOKIE}=x` })),
    ).toEqual([401, "Bearer"]);
    const from = await connect();
    assignments.splice(assignments.indexOf(from.rule), 1);
    await grantAccess(assignments);
    expect(await refusal(await whoami({ cookie: from.cookie }))).toEqual([
      403,
      "Bearer",
    ]);
  });
});

describe("a bad token beside a valid cookie at the REST audience", () => {
  it("is refused, not rescued by the cookie", async () => {
    const { cookie } = await connect();
    const response = await rest.request("/api/v1/whoami", {
      headers: { cookie, authorization: "Bearer junk" },
    });
    expect(await refusal(response)).toEqual([
      401,
      'Bearer error="invalid_token"',
    ]);
  });
});

it.each(["ops:write", "access:write", "secrets:read", "limits:write"])(
  "refuses a real-key-signed %s token on an MCP client or without azp",
  async (restricted) => {
    const connection = await connect();
    expect((await mcp(connection.accessToken)).status).toBe(200);
    const scope = `metrics:read ${restricted}`;
    for (const changes of [
      { scope },
      { scope, azp: undefined },
      { scope, azp: "" },
    ]) {
      const response = await mcp(await forge(connection, changes));
      expect(await refusal(response)).toEqual(INVALID);
    }
  },
);
