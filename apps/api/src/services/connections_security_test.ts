import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { createHash, randomUUID } from "node:crypto";
import { decodeJwt, decodeProtectedHeader } from "jose";
import pg from "pg";
import { describe, expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import {
  act,
  API,
  approve,
  assignments,
  auth,
  BASE,
  connect,
  forge,
  INVALID,
  json,
  mcp,
  MCP,
  migrator,
  pool,
  redeem,
  register,
  rest,
  SECRET,
  send,
  signIn,
} from "../../test/mcp-harness.js";
import { roleUrl } from "../../test/database.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/auth.js";
import { logger } from "../../test/log-sink.js";
import { CLI_CLIENT_ID } from "../auth/oauth.js";
import { CLOCK_TOLERANCE_SECONDS } from "../auth/revocation.js";
import { createConnections } from "./connections.js";
import { deadlinedPool } from "./deadlined-pool.js";

/** An id of the right shape that names nothing, new on every run. */
const absent = () => `consent_${randomUUID().replaceAll("-", "")}`;
const SCOPE = "metrics:read offline_access";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const digest = (value: string) =>
  createHash("sha256").update(value).digest("base64url");
/** A token's issue time is in whole seconds, so a revocation is only seen by tokens issued a second before it. */
const nextSecond = () => new Promise((done) => setTimeout(done, 1100));

/** Past the clock tolerance a revocation also covers, and the second a token's issue time rounds down by (revocation.ts). */
const pastMargin = () =>
  new Promise((done) =>
    setTimeout(done, (CLOCK_TOLERANCE_SECONDS + 1.5) * 1000),
  );

const whoami = (token: string) =>
  rest.request("/api/v1/whoami", {
    headers: { authorization: `Bearer ${token}` },
  });

const admin = signIn(["admin"]);
const asAdmin = async (path: string, method = "GET", who = admin) =>
  send(`/api/v1/admin${path}`, {
    method,
    headers: { cookie: (await who).cookie, origin: BASE },
  });

type Listed = { id: string; kind: string; client: { id: string } };
async function connectionsOf(client: string): Promise<Listed[]> {
  const answer = await asAdmin("/connections");
  expect(answer.status).toBe(200);
  const listed = await json(answer);
  return (listed.connections as Listed[]).filter(
    (each) => each.client.id === client,
  );
}

const refresh = async (client: string, refreshToken: string, resource = "") =>
  json(
    await send("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: client,
        refresh_token: refreshToken,
        ...(resource !== "" && { resource }),
      }).toString(),
    }),
  );

// Written out, not built from a table name: semgrep refuses SQL text built
// from a variable.
const CONSENTS = "select 1 from oauth_consent where client_id = $1";
const REFRESH_TOKENS = "select 1 from oauth_refresh_token where client_id = $1";
const rowsOf = async (statement: string, client: string) =>
  (await migrator.query(statement, [client])).rowCount;

describe("revoking a connector's grant", () => {
  it("ends its access token at the next request, its refresh token and its pending code, and leaves the person's other grants alone", async () => {
    const first = await connect();
    const other = await connect(SCOPE, {
      signedIn: first,
      client: await register(),
    });
    // A second code, issued and not redeemed: the person presses Allow again.
    // This is also the guard on Better Auth's JSON key order. A pending code is
    // a verification row whose value starts {"type":"authorization_code", and
    // the revoke finds it by that prefix (connections.ts): if a Better Auth
    // upgrade reorders the keys, this redeem succeeds and the test fails.
    const pending = await approve(first.client, first.cookie, SCOPE);
    expect((await mcp(first.accessToken)).status).toBe(200);
    expect((await mcp(other.accessToken)).status).toBe(200);
    await nextSecond();

    const [grant] = await connectionsOf(first.client);
    expect(grant?.kind).toBe("oauth_client");
    const revoked = await asAdmin(
      `/connections/${String(grant?.id)}`,
      "DELETE",
    );
    expect(revoked.status).toBe(200);
    expect(await json(revoked)).toMatchObject({
      id: grant?.id,
      kind: "oauth_client",
    });

    // The access token issued a second earlier, with an hour of life left.
    const refused = await mcp(first.accessToken);
    expect([refused.status, refused.headers.get("www-authenticate")]).toEqual(
      INVALID,
    );
    expect(await refresh(first.client, first.refreshToken, MCP)).toMatchObject({
      error: "invalid_grant",
    });
    expect(
      await json(await redeem(first.client, pending.code, pending.verifier)),
    ).toMatchObject({ error: "invalid_grant" });
    // The person's other client is untouched.
    expect((await mcp(other.accessToken)).status).toBe(200);
    expect(await rowsOf(CONSENTS, first.client)).toBe(0);
    expect(await rowsOf(REFRESH_TOKENS, first.client)).toBe(0);
    expect(await connectionsOf(first.client)).toEqual([]);
    expect(await connectionsOf(other.client)).toHaveLength(1);

    // Allowing the client again asks the person again, and gives tokens that
    // work once the revocation margin has passed; the old one stays dead.
    await pastMargin();
    const again = await connect(SCOPE, {
      signedIn: first,
      client: first.client,
    });
    expect(again.askedForConsent).toBe(true);
    expect((await mcp(again.accessToken)).status).toBe(200);
    expect((await mcp(first.accessToken)).status).toBe(401);
  });

  it("refuses a refresh token issued before a revocation, even if its row survived a racing exchange", async () => {
    const grant = await connect();
    await nextSecond();
    await migrator.query(
      "insert into oauth_revocation (user_id, client_id) values ($1, $2)",
      [grant.claims.sub, grant.client],
    );
    expect(await refresh(grant.client, grant.refreshToken, MCP)).toMatchObject({
      error: "invalid_grant",
      error_description: "This connection has ended.",
    });
    expect((await mcp(grant.accessToken)).status).toBe(401);
  });

  /** A pending code as the database holds it, to put back as an exchange that had read it before the revoke would have. */
  const codeOf = async (client: string) =>
    (
      await migrator.query<{ row: object }>(
        `select to_jsonb(v) as row from verification v
         where (case when value like '{"type":"authorization_code",%' then value::jsonb end)
           #>> '{query,client_id}' = $1`,
        [client],
      )
    ).rows[0]?.row;
  const putBack = (row: object | undefined) =>
    migrator.query(
      "insert into verification select * from jsonb_populate_record(null::verification, $1::jsonb)",
      [JSON.stringify(row)],
    );

  it("gives no working token to a code redeemed just after the revoke commits: not the access token, not the refresh token", async () => {
    const grant = await connect();
    const pending = await approve(grant.client, grant.cookie, SCOPE);
    const code = await codeOf(grant.client);
    expect(code).toBeDefined();
    const [listed] = await connectionsOf(grant.client);
    await asAdmin(`/connections/${String(listed?.id)}`, "DELETE");
    expect(await codeOf(grant.client)).toBeUndefined();

    // The exchange had consumed the code before the revoke looked for it, and
    // issues its tokens after the revoke committed: in a later second, so the
    // tokens' issue time is after it.
    await nextSecond();
    await putBack(code);
    const redeemed = await redeem(grant.client, pending.code, pending.verifier);
    expect(redeemed.status).toBe(200);
    const tokens = await json(redeemed);
    expect((await mcp(String(tokens.access_token))).status).toBe(401);
    expect(
      await refresh(grant.client, String(tokens.refresh_token), MCP),
    ).toMatchObject({ error: "invalid_grant" });
  });

  it("gives a code redeemed after the margin no working token either: an access token works only while its consent exists", async () => {
    const grant = await connect();
    // The control: the same client's token for the REST API, signed with the
    // real key, is good while the consent stands.
    expect((await whoami(await forge(grant, { aud: API }))).status).toBe(200);
    const pending = await approve(grant.client, grant.cookie, SCOPE);
    const code = await codeOf(grant.client);
    const [listed] = await connectionsOf(grant.client);
    await asAdmin(`/connections/${String(listed?.id)}`, "DELETE");
    await pastMargin();
    await putBack(code);
    const redeemed = await redeem(grant.client, pending.code, pending.verifier);
    expect(redeemed.status).toBe(200);
    const tokens = await json(redeemed);
    const accessToken = String(tokens.access_token);
    // Issued well after the revocation margin, and still refused.
    expect((await mcp(accessToken)).status).toBe(401);
    const issued = {
      ...grant,
      claims: decodeJwt(accessToken),
      header: decodeProtectedHeader(accessToken),
    };
    expect((await whoami(await forge(issued, { aud: API }))).status).toBe(401);
    expect(
      await refresh(grant.client, String(tokens.refresh_token), MCP),
    ).toMatchObject({
      error: "invalid_grant",
      error_description: "This connection has ended.",
    });
  });

  it("does not bring a raced token back when the person approves again, and a fresh token works", async () => {
    const grant = await connect();
    const pending = await approve(grant.client, grant.cookie, SCOPE);
    const code = await codeOf(grant.client);
    const [listed] = await connectionsOf(grant.client);
    await asAdmin(`/connections/${String(listed?.id)}`, "DELETE");
    await pastMargin();
    await putBack(code);
    const raced = await json(
      await redeem(grant.client, pending.code, pending.verifier),
    );
    const racedToken = String(raced.access_token);
    expect((await mcp(racedToken)).status).toBe(401);

    // The person is asked again and allows; a token from before that consent
    // is not covered by it.
    await pastMargin();
    const again = await connect(SCOPE, {
      signedIn: grant,
      client: grant.client,
    });
    expect(again.askedForConsent).toBe(true);
    expect((await mcp(again.accessToken)).status).toBe(200);
    expect((await mcp(racedToken)).status).toBe(401);
    expect(
      await refresh(grant.client, String(raced.refresh_token), MCP),
    ).toMatchObject({ error: "invalid_grant" });
  });

  it("is audited before and after, under one request id, with the connection id", async () => {
    const grant = await connect();
    const [listed] = await connectionsOf(grant.client);
    const id = String(listed?.id);
    await asAdmin(`/connections/${id}`, "DELETE");
    const { rows } = await pool.query<Record<string, string>>(
      `select decision, status, reason, request_id, principal_kind from audit_event
       where action = 'revoke_connection' and resource_id = $1 order by id`,
      [`connection:${id}`],
    );
    expect(rows.map((row) => [row.decision, row.status, row.reason])).toEqual([
      ["allow", "decided", `connection ${id}`],
      ["allow", "ok", `connection ${id}`],
    ]);
    expect(rows[0]?.request_id).toBe(rows[1]?.request_id);
  });

  it("answers a connection that is not there as a 404 that never echoes the id, and writes the result row", async () => {
    const gone = absent();
    const missing = await asAdmin(`/connections/${gone}`, "DELETE");
    const malformed = await asAdmin("/connections/not%20an%20id", "DELETE");
    expect(missing.status).toBe(404);
    expect(malformed.status).toBe(404);
    const body = await json(missing);
    expect(body).toMatchObject({ error: "connection_not_found" });
    expect(await json(malformed)).toEqual(body);
    const { rows } = await pool.query<Record<string, string>>(
      `select status from audit_event where action = 'revoke_connection'
       and resource_id = $1 order by id`,
      [`connection:${gone}`],
    );
    expect(rows.map((row) => row.status)).toEqual([
      "decided",
      "connection_not_found",
    ]);
  });

  it("is refused to a person without revoke_connection, and to a service account holding admin, with one answer whatever the id", async () => {
    const grant = await connect();
    const [listed] = await connectionsOf(grant.client);
    const viewer = signIn();
    const answers = await Promise.all(
      [`/connections/${String(listed?.id)}`, `/connections/${absent()}`].map(
        async (path) => asAdmin(path, "DELETE", viewer),
      ),
    );
    expect(answers.map((each) => each.status)).toEqual([403, 403]);
    const bodies = await Promise.all(answers.map((each) => json(each)));
    expect(bodies[0]).toMatchObject({ error: "forbidden" });
    expect(bodies[0]).toEqual(bodies[1]);
    expect((await asAdmin("/connections", "GET", viewer)).status).toBe(403);
    const session = await auth.api.getSession({
      headers: new Headers({ cookie: (await viewer).cookie }),
    });
    const viewerId = session?.user.id;
    // The grant stands.
    expect((await mcp(grant.accessToken)).status).toBe(200);
    expect(await connectionsOf(grant.client)).toHaveLength(1);
    const { rows } = await pool.query<Record<string, string>>(
      `select decision, status, reason from audit_event
       where action = 'revoke_connection' and decision = 'deny'
         and principal_id = $1 and action = 'revoke_connection' order by id`,
      [viewerId],
    );
    expect(rows.map((row) => [row.status, row.reason])).toEqual([
      ["forbidden", "policy"],
      ["forbidden", "policy"],
    ]);
  });

  it("is one transaction: a failure at the last step leaves the consent, tokens and codes in place", async () => {
    const grant = await connect();
    const pending = await approve(grant.client, grant.cookie, SCOPE);
    const [listed] = await connectionsOf(grant.client);
    // A pool whose connections fail on the revocation insert, the last statement.
    const own = new pg.Pool({ connectionString: roleUrl("api_rw"), max: 1 });
    const failing = {
      connect: async () => {
        const db = await own.connect();
        const query = db.query.bind(db) as (
          ...parameters: unknown[]
        ) => unknown;
        Object.assign(db, {
          query: (...parameters: unknown[]) =>
            String(parameters[0]).includes("insert into oauth_revocation")
              ? Promise.reject(new Error("the database went away"))
              : query(...parameters),
        });
        return db;
      },
    } as unknown as pg.Pool;
    const person: Principal = {
      kind: "person",
      id: "an-admin",
      roles: ["admin"],
      attributes: {},
      via: "api",
      client_id: null,
    };
    await expect(
      createConnections({ pool: failing, access: auth.access, act }).revoke(
        person,
        randomUUID(),
        String(listed?.id),
      ),
    ).rejects.toMatchObject({ status: 503 });
    await own.end();
    expect(await rowsOf(CONSENTS, grant.client)).toBe(1);
    expect(await rowsOf(REFRESH_TOKENS, grant.client)).toBe(1);
    expect((await mcp(grant.accessToken)).status).toBe(200);
    expect(
      (await redeem(grant.client, pending.code, pending.verifier)).status,
    ).toBe(200);
  });
});

describe("revoking a CLI sign-in", () => {
  const form = (fields: Record<string, string>, cookie = "") =>
    send(fields.path ?? "/api/auth/oauth2/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(cookie !== "" && { cookie, origin: "http://localhost:3000" }),
      },
      body: new URLSearchParams(
        Object.entries(fields).filter(([name]) => name !== "path"),
      ).toString(),
    });

  /** What `mb login` does before the poll: a code, and a person approving it in a browser. */
  async function approveCli(
    person: Awaited<ReturnType<typeof signIn>>,
    scope = SCOPE,
  ) {
    const started = await json(
      await form({
        path: "/api/auth/device/code",
        client_id: CLI_CLIENT_ID,
        scope,
        resource: API,
      }),
    );
    const userCode = String(started.user_code);
    await form({ path: "/device", user_code: userCode }, person.cookie);
    await form(
      { path: "/device", user_code: userCode, decision: "approve" },
      person.cookie,
    );
    return { userCode, deviceCode: String(started.device_code) };
  }

  /** The CLI's poll, made as if the interval had passed. */
  async function pollCli(deviceCode: string) {
    await migrator.query(
      "update device_code set last_polled_at = null where device_code = $1",
      [digest(deviceCode)],
    );
    return form({
      client_id: CLI_CLIENT_ID,
      resource: API,
      grant_type: DEVICE_GRANT,
      device_code: deviceCode,
    });
  }

  async function signInCli(person: Awaited<ReturnType<typeof signIn>>) {
    const tokens = await json(
      await pollCli((await approveCli(person)).deviceCode),
    );
    return {
      access: String(tokens.access_token),
      refresh: String(tokens.refresh_token),
    };
  }
  it("is listed, and revoking one ends its tokens and no other person's CLI or the same person's connector", async () => {
    const connector = await connect();
    const mine = await signInCli(connector);
    const theirs = await signInCli(await signIn());
    const all = (await json(await asAdmin("/connections"))).connections as {
      id: string;
      kind: string;
      person: { email: string };
    }[];
    const own = all.find(
      (each) => each.kind === "cli" && each.person.email === connector.email,
    );
    expect(own).toBeDefined();
    expect(
      all.filter((each) => each.kind === "cli").length,
    ).toBeGreaterThanOrEqual(2);

    const revoked = await asAdmin(`/connections/${String(own?.id)}`, "DELETE");
    expect(revoked.status).toBe(200);
    expect(await json(revoked)).toMatchObject({ id: own?.id, kind: "cli" });
    // Tokens of the CLI sign-in are refused at the next request, and refresh.
    expect((await whoami(mine.access)).status).toBe(401);
    expect(await refresh(CLI_CLIENT_ID, mine.refresh, API)).toMatchObject({
      error: "invalid_grant",
    });
    // Another person's CLI, and this person's connector, still work.
    expect((await whoami(theirs.access)).status).toBe(200);
    expect((await mcp(connector.accessToken)).status).toBe(200);
  });

  type Grant = {
    id: string;
    scopes: string[];
    created_at: string;
    expires_at: string;
    person: { email: string };
  };
  const cliGrants = async (answer: Response, email: string) => {
    expect(answer.status).toBe(200);
    return ((await json(answer)).connections as (Grant & { kind: string })[])
      .filter((each) => each.kind === "cli" && each.person.email === email)
      .sort((a, b) => a.scopes.length - b.scopes.length);
  };
  const ownGrants = async (person: Awaited<ReturnType<typeof signIn>>) =>
    cliGrants(
      await send("/api/v1/me/connections", {
        headers: { cookie: person.cookie, origin: BASE },
      }),
      person.email,
    );

  it.each(["access:write", "ops:write", "secrets:read", "limits:write"])(
    "lists a grant of %s until it ends, to an admin and to its person, and without its token",
    async (scope) => {
      const person = await signIn(["admin"]);
      const issued = await json(
        await pollCli(
          (await approveCli(person, `metrics:read ${scope}`)).deviceCode,
        ),
      );
      const access = String(issued.access_token);
      const other = await signIn(["admin"]);
      const [listed, ...more] = await cliGrants(
        await asAdmin("/connections"),
        person.email,
      );
      if (listed === undefined) throw new Error("the grant is not listed");
      expect(more).toEqual([]);
      expect(await ownGrants(person)).toMatchObject([{ id: listed.id }]);
      expect(await ownGrants(other)).toEqual([]);
      expect([...listed.scopes].sort()).toEqual(["metrics:read", scope].sort());
      const claims = decodeJwt(access);
      expect(typeof claims.sid).toBe("string");
      expect(
        Math.abs(Date.parse(listed.expires_at) / 1000 - Number(claims.exp)),
      ).toBeLessThan(5);
      const { rows } = await migrator.query<Record<string, unknown>>(
        "select t.* from oauth_access_token t where 'cli_' || t.id = $1",
        [listed.id],
      );
      expect(rows).toHaveLength(1);
      const text = JSON.stringify([rows, listed]);
      expect(text).not.toContain(access);
      for (const encoding of ["hex", "base64", "base64url"] as const)
        expect(text).not.toContain(
          createHash("sha256").update(access).digest(encoding),
        );
      expect(JSON.stringify(listed)).not.toContain(String(claims.sid));

      // Past its hour it is off the list, and the next grant takes its row away.
      await migrator.query(
        `update oauth_access_token set expires_at = now() at time zone 'utc' - interval '1 second'
         where 'cli_' || id = $1`,
        [listed.id],
      );
      expect(await ownGrants(person)).toEqual([]);
      const again = await pollCli(
        (await approveCli(person, `metrics:read ${scope}`)).deviceCode,
      );
      expect(again.status).toBe(200);
      const left = await migrator.query<{ id: string }>(
        'select t.id from oauth_access_token t join "user" u on u.id = t.user_id where lower(u.email) = lower($1)',
        [person.email],
      );
      expect(left.rowCount).toBe(1);
      expect(`cli_${String(left.rows[0]?.id)}`).not.toBe(listed.id);
    },
  );

  it.each(["an admin", "its own person"])(
    "ends a grant for an hour when %s revokes it, and every CLI sign-in its session approved",
    async (by) => {
      const person = await signIn(["admin"]);
      const lasting = await signInCli(person);
      const issued = await json(
        await pollCli(
          (await approveCli(person, "metrics:read access:write")).deviceCode,
        ),
      );
      const access = String(issued.access_token);
      const theirs = await signInCli(await signIn());
      expect((await whoami(access)).status).toBe(200);
      const listed = (await ownGrants(person)).find(({ scopes }) =>
        scopes.includes("access:write"),
      );
      const id = String(listed?.id);
      const path = `/api/v1/me/connections/${id}`;
      // Nobody else's own list ends it.
      const stranger = await signIn();
      expect(
        (
          await send(path, {
            method: "DELETE",
            headers: { cookie: stranger.cookie, origin: BASE },
          })
        ).status,
      ).toBe(404);
      expect((await whoami(access)).status).toBe(200);
      const revoked =
        by === "an admin"
          ? await asAdmin(`/connections/${id}`, "DELETE")
          : await send(path, {
              method: "DELETE",
              headers: { cookie: person.cookie, origin: BASE },
            });
      expect(revoked.status).toBe(200);
      expect((await whoami(access)).status).toBe(401);
      expect((await whoami(lasting.access)).status).toBe(401);
      expect((await whoami(theirs.access)).status).toBe(200);
      expect(await ownGrants(person)).toEqual([]);
    },
  );

  it("takes a grant for an hour off the list with the browser session that approved it", async () => {
    const person = await signIn(["admin"]);
    const issued = await json(
      await pollCli(
        (await approveCli(person, "metrics:read access:write")).deviceCode,
      ),
    );
    expect(await ownGrants(person)).toHaveLength(1);
    const out = await send("/api/auth/sign-out", {
      method: "POST",
      headers: {
        cookie: person.cookie,
        origin: BASE,
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(out.status).toBe(200);
    expect((await whoami(String(issued.access_token))).status).toBe(401);
    expect(
      await cliGrants(await asAdmin("/connections"), person.email),
    ).toEqual([]);
  });

  it("lists a grant for an hour no longer than the session it hangs on", async () => {
    const person = await signIn(["admin"]);
    const issued = await json(
      await pollCli(
        (await approveCli(person, "metrics:read access:write")).deviceCode,
      ),
    );
    const { sid } = decodeJwt(String(issued.access_token));
    const ends = (interval: string) =>
      migrator.query(
        "update session set expires_at = now() at time zone 'utc' + $2::interval where id = $1",
        [sid, interval],
      );
    await ends("10 minutes");
    const [listed] = await cliGrants(
      await asAdmin("/connections"),
      person.email,
    );
    const left = Date.parse(String(listed?.expires_at)) - Date.now();
    expect(left).toBeGreaterThan(9 * 60_000);
    expect(left).toBeLessThanOrEqual(10 * 60_000 + 5_000);
    await ends("-1 second");
    expect(
      await cliGrants(await asAdmin("/connections"), person.email),
    ).toEqual([]);
  });

  it.each(["metrics:read access:write", "metrics:read limits:write", SCOPE])(
    "ends the session when its person signs out while a grant of %s is being issued",
    async (scope) => {
      const person = await signIn(["admin"]);
      const { deviceCode, userCode } = await approveCli(person, scope);
      await migrator.query(
        "update device_code set last_polled_at = null where user_code = $1",
        [userCode],
      );
      const holder = await migrator.connect();
      /** Waits until a connection waits for one of these, and gives its pid. */
      const behind = async (pids: number[]) => {
        const waiting = async () =>
          (
            await migrator.query<{ pid: number }>(
              "select pid from pg_stat_activity where pg_blocking_pids(pid) && $1::int[] and pid <> all($1::int[])",
              [pids],
            )
          ).rows[0]?.pid;
        let pid: number | undefined;
        await expect
          .poll(
            async () => {
              pid = await waiting();
              return pid;
            },
            { timeout: 10_000, interval: 25 },
          )
          .toBeDefined();
        return pid ?? 0;
      };
      let polled: Promise<Response> | undefined;
      let out: Promise<Response> | undefined;
      try {
        const { rows } = await holder.query<{ pid: number }>(
          "select pg_backend_pid() as pid",
        );
        const first = rows[0]?.pid ?? 0;
        await holder.query("begin");
        // The issuance stops at the code, between the session and the tokens.
        await holder.query(
          "select id from device_code where user_code = $1 for update",
          [userCode],
        );
        polled = Promise.resolve(
          form({
            client_id: CLI_CLIENT_ID,
            resource: API,
            grant_type: DEVICE_GRANT,
            device_code: deviceCode,
          }),
        );
        const issuing = await behind([first]);
        out = Promise.resolve(
          send("/api/auth/sign-out", {
            method: "POST",
            headers: {
              cookie: person.cookie,
              origin: BASE,
              "content-type": "application/json",
            },
            body: "{}",
          }),
        );
        await behind([first, issuing]);
      } finally {
        await holder.query("rollback");
        holder.release();
      }
      const [issued, signedOut] = await Promise.all([polled, out]);
      expect(signedOut.status).toBe(200);
      expect(issued.status).toBe(200);
      const token = String((await json(issued)).access_token);
      const left = await migrator.query("select 1 from session where id = $1", [
        decodeJwt(token).sid,
      ]);
      expect(left.rowCount).toBe(0);
      expect((await whoami(token)).status).toBe(401);
    },
  );

  it("waits for the person's barrier before consuming an approved device code", async () => {
    const person = await signIn();
    const second = await approveCli(person);
    const holder = await migrator.connect();
    let polled: Promise<Response> | undefined;
    try {
      await holder.query("begin");
      await holder.query('select id from "user" where email=$1 for update', [
        person.email,
      ]);
      polled = pollCli(second.deviceCode);
      expect(
        await Promise.race([
          polled.then(() => "answered"),
          new Promise((done) => {
            setTimeout(() => {
              done("held");
            }, 1500);
          }),
        ]),
      ).toBe("held");
      expect(
        (
          await migrator.query(
            "select status from device_code where user_code=$1",
            [second.userCode],
          )
        ).rows,
      ).toEqual([{ status: "approved" }]);
    } finally {
      await holder.query("rollback");
      holder.release();
      if (polled) expect((await polled).status).toBe(200);
    }
  });

  it("commits code expiry cleanup after waiting for the person's issuance barrier", async () => {
    const person = await signIn();
    const second = await approveCli(person);
    const holder = await migrator.connect();
    let polled: Promise<Response> | undefined;
    try {
      await holder.query("begin");
      await holder.query('select id from "user" where email=$1 for update', [
        person.email,
      ]);
      polled = pollCli(second.deviceCode);
      expect(
        await Promise.race([
          polled.then(() => "answered"),
          new Promise((done) => {
            setTimeout(() => {
              done("held");
            }, 1500);
          }),
        ]),
      ).toBe("held");
      await migrator.query(
        "update device_code set expires_at=now()-interval '1 second' where user_code=$1",
        [second.userCode],
      );
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    const answer = await polled;
    expect(answer.status).toBe(400);
    expect(await json(answer)).toMatchObject({ error: "expired_token" });
    expect(
      (
        await migrator.query("select id from device_code where user_code=$1", [
          second.userCode,
        ])
      ).rows,
    ).toEqual([]);
    expect(
      (
        await migrator.query(
          'select id from oauth_refresh_token where user_id=(select id from "user" where email=$1)',
          [person.email],
        )
      ).rows,
    ).toEqual([]);
  });

  it("issues nothing when the browser session ends while the exchange waits for the person", async () => {
    const person = await signIn();
    const { deviceCode, userCode } = await approveCli(person);
    const { rows } = await migrator.query<{ id: string; user_id: string }>(
      "select session_id as id,user_id from device_code where user_code = $1",
      [userCode],
    );
    const [session] = rows;
    const holder = await migrator.connect();
    let polled: Promise<Response> | undefined;
    try {
      const { rows: pids } = await holder.query<{ pid: number }>(
        "select pg_backend_pid() as pid",
      );
      await holder.query("begin");
      await holder.query('select id from "user" where id=$1 for update', [
        session?.user_id,
      ]);
      polled = Promise.resolve(pollCli(deviceCode));
      await expect
        .poll(
          async () =>
            (
              await migrator.query(
                "select 1 from pg_stat_activity where $1::int = any(pg_blocking_pids(pid))",
                [pids[0]?.pid],
              )
            ).rowCount,
          { timeout: 10_000, interval: 25 },
        )
        .toBeGreaterThan(0);
      await migrator.query("delete from session where id=$1", [session?.id]);
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    const answer = await polled;
    expect(answer.status).toBe(400);
    expect(await json(answer)).toMatchObject({
      error: "invalid_grant",
      error_description:
        "Sign in again: the browser session that approved this has ended.",
    });
    for (const table of ["oauth_access_token", "oauth_refresh_token"])
      expect(
        (
          await migrator.query(`select 1 from ${table} where user_id=$1`, [
            session?.user_id,
          ])
        ).rowCount,
        table,
      ).toBe(0);
  });

  it("waits for held issuance to commit before revoking every issued token", async () => {
    const person = await signIn();
    await signInCli(person);
    const second = await approveCli(person);
    const all = (await json(await asAdmin("/connections"))).connections as {
      id: string;
      kind: string;
      person: { email: string };
    }[];
    const own = all.find(
      (each) => each.kind === "cli" && each.person.email === person.email,
    );
    const { rows } = await migrator.query<{ session_id: string }>(
      "select session_id from device_code where user_code = $1",
      [second.userCode],
    );

    // The exchange holds the person row while it waits for the session row, before
    // it claims the code. Revocation must wait for that transaction to commit.
    const holder = await migrator.connect();
    await holder.query("begin");
    await holder.query("select 1 from session where id = $1 for update", [
      rows[0]?.session_id,
    ]);
    let polled: Promise<Response> | undefined;
    let revoking: Promise<Response> | undefined;
    try {
      polled = pollCli(second.deviceCode);
      const held = await Promise.race([
        polled.then(() => "answered"),
        new Promise((done) => {
          setTimeout(() => {
            done("held");
          }, 1500);
        }),
      ]);
      expect(held).toBe("held");
      revoking = asAdmin(`/connections/${String(own?.id)}`, "DELETE");
      expect(
        await Promise.race([
          revoking.then(() => "answered"),
          new Promise((done) => {
            setTimeout(() => {
              done("held");
            }, 1500);
          }),
        ]),
      ).toBe("held");
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    // Revocation follows issuance commit and kills both tokens from the held
    // exchange, including the refresh token issued before revocation resumed.
    const answer = await polled;
    expect(answer.status).toBe(200);
    const revoked = await revoking;
    expect(revoked.status).toBe(200);
    await pastMargin();
    const tokens = await json(answer);
    expect((await whoami(String(tokens.access_token))).status).toBe(401);
    expect(
      await refresh(CLI_CLIENT_ID, String(tokens.refresh_token), API),
    ).toMatchObject({ error: "invalid_grant" });
  });

  it("gives no working token to a device code polled just after the revoke commits", async () => {
    const person = await signIn();
    const mine = await signInCli(person);
    // A second code, approved from the same session and not yet polled.
    const second = await approveCli(person);
    const row = (
      await migrator.query<{ row: object }>(
        "select to_jsonb(d) as row from device_code d where user_code = $1",
        [second.userCode],
      )
    ).rows[0]?.row;
    expect(row).toBeDefined();
    const all = (await json(await asAdmin("/connections"))).connections as {
      id: string;
      kind: string;
      person: { email: string };
    }[];
    const own = all.find(
      (each) => each.kind === "cli" && each.person.email === person.email,
    );
    const revoked = await asAdmin(`/connections/${String(own?.id)}`, "DELETE");
    expect(revoked.status).toBe(200);
    // The revoke deleted the pending code with the rest.
    expect(
      (
        await migrator.query("select 1 from device_code where user_code = $1", [
          second.userCode,
        ])
      ).rowCount,
    ).toBe(0);
    expect((await whoami(mine.access)).status).toBe(401);

    // A poll that had read the code before the revoke finishes after it, in a
    // later second.
    await nextSecond();
    await migrator.query(
      "insert into device_code select * from jsonb_populate_record(null::device_code, $1::jsonb)",
      [JSON.stringify(row)],
    );
    const polled = await pollCli(second.deviceCode);
    expect(polled.status).toBe(200);
    const tokens = await json(polled);
    expect((await whoami(String(tokens.access_token))).status).toBe(401);
    expect(
      await refresh(CLI_CLIENT_ID, String(tokens.refresh_token), API),
    ).toMatchObject({ error: "invalid_grant" });
  });
});

describe("when the database stalls", () => {
  /** Holds an exclusive lock on the table until released, as a stuck migration would. */
  async function lock(statement: string) {
    const holder = await migrator.connect();
    await holder.query("begin");
    await holder.query(statement);
    return async () => {
      await holder.query("rollback");
      holder.release();
    };
  }
  const quickly = () => deadlinedPool(roleUrl("api_rw"), 300, 600);

  it("answers 503 to a token whose revocation check cannot be read, and serves it when it can", async () => {
    const grant = await connect();
    const deadlined = quickly();
    const stalled = createApp({
      pool,
      gitSha: "3b5aa24",
      logger,
      auth: createAuth({
        authorizer: createAuthorizer(cerbosUrl()),
        audit: signInAudit,
        pool,
        deadlinePool: deadlined,
        rateLimitPool: deadlined,
        baseUrl: new URL(BASE),
        secret: SECRET,
        devSignIn: false,
        trustedProxies: ["127.0.0.1"],
        logger,
        access: { assignments, serviceAccounts: new Map(), apps: new Map() },
        providers: {},
      }),
    });
    const ask = () =>
      stalled.request(
        "/api/mcp",
        {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            host: "localhost:3000",
            authorization: `Bearer ${grant.accessToken}`,
            "x-forwarded-for": "10.9.9.9",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              clientInfo: { name: "test", version: "1" },
            },
          }),
        },
        { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
      );
    const release = await lock(
      "lock table oauth_revocation in access exclusive mode",
    );
    try {
      const refused = await ask();
      expect(refused.status).toBe(503);
      expect(await json(refused)).toMatchObject({ error: "unavailable" });
    } finally {
      await release();
    }
    expect((await ask()).status).toBe(200);
    await deadlined.end();
  });

  it("gives up a revoke that cannot finish, and leaves the grant whole", async () => {
    const grant = await connect();
    const [listed] = await connectionsOf(grant.client);
    const deadlined = quickly();
    const person: Principal = {
      kind: "person",
      id: "an-admin",
      roles: ["admin"],
      attributes: {},
      via: "api",
      client_id: null,
    };
    const release = await lock(
      "lock table oauth_consent in access exclusive mode",
    );
    try {
      await expect(
        createConnections({ pool: deadlined, access: auth.access, act }).revoke(
          person,
          randomUUID(),
          String(listed?.id),
        ),
      ).rejects.toMatchObject({ status: 503 });
    } finally {
      await release();
    }
    await deadlined.end();
    expect(await rowsOf(CONSENTS, grant.client)).toBe(1);
    expect(await rowsOf(REFRESH_TOKENS, grant.client)).toBe(1);
    expect((await mcp(grant.accessToken)).status).toBe(200);
  });
});
