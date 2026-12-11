import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { grantAccess } from "../../test/database-grants.js";
import {
  assignments,
  auth,
  BASE,
  connect,
  forge,
  migrator,
  resources,
  send,
} from "../../test/mcp-harness.js";
import { checkChanges } from "../services/change-marks.js";
import { createAuthenticate, signedCookie } from "./authenticate.js";
import { createCredentialHold } from "./credential-hold.js";
import { sessionCookieName } from "./auth.js";
import { parseCookies } from "better-auth/cookies";

/**
 * An authenticator that holds credentials, behind a session route at the REST
 * audience and a token route at the connector's, counting the requests the
 * hold answered without resolving.
 */
function heldAuthenticator() {
  let hits = 0;
  let reads = 0;
  const hold = createCredentialHold(async (earlier) => {
    reads++;
    const checked = await checkChanges(auth.deadlinePool, "auth", earlier);
    if (checked.unchanged) hits++;
    return checked;
  });
  const authenticate = createAuthenticate(auth, null, hold);
  const route = new Hono();
  route.get("/session", async (c) =>
    c.json(await authenticate(c, resources.api)),
  );
  route.get("/token", async (c) =>
    c.json(await authenticate(c, resources.mcp)),
  );
  return {
    hold,
    hits: () => hits,
    reads: () => reads,
    session: (cookie: string) =>
      route.request("/session", { headers: { cookie } }),
    token: (token: string) =>
      route.request("/token", {
        headers: { authorization: `Bearer ${token}` },
      }),
  };
}

/** A held session, proved held: its second request resolved nothing. */
async function heldSession() {
  const held = heldAuthenticator();
  const connection = await connect();
  expect((await held.session(connection.cookie)).status).toBe(200);
  expect((await held.session(connection.cookie)).status).toBe(200);
  expect(held.hits()).toBe(1);
  return { ...held, connection };
}

/** A held connector token, proved held the same way. */
async function heldToken() {
  const held = heldAuthenticator();
  const connection = await connect();
  expect((await held.token(connection.accessToken)).status).toBe(200);
  expect((await held.token(connection.accessToken)).status).toBe(200);
  expect(held.hits()).toBe(1);
  return { ...held, connection };
}

describe("a held session ends on the very next request", () => {
  it("at sign-out", async () => {
    const { session, connection } = await heldSession();
    const out = await send("/api/auth/sign-out", {
      method: "POST",
      headers: {
        cookie: connection.cookie,
        origin: BASE,
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(out.status).toBe(200);
    expect((await session(connection.cookie)).status).toBe(401);
  });

  it("when an admin ends the session", async () => {
    const { session, connection } = await heldSession();
    await migrator.query("delete from session where id = $1", [
      connection.claims.sid,
    ]);
    expect((await session(connection.cookie)).status).toBe(401);
  });

  it("when the session's end moves before now", async () => {
    const { session, connection } = await heldSession();
    await migrator.query(
      `update session set expires_at = now() - interval '1 minute' where id = $1`,
      [connection.claims.sid],
    );
    expect((await session(connection.cookie)).status).toBe(401);
  });

  it("when the rule that admitted the person goes, and takes the new roles when it returns", async () => {
    const { session, connection } = await heldSession();
    assignments.splice(assignments.indexOf(connection.rule), 1);
    await grantAccess(assignments);
    expect((await session(connection.cookie)).status).toBe(403);
    assignments.push({ ...connection.rule, roles: ["admin"] });
    await grantAccess(assignments);
    const back = await session(connection.cookie);
    expect(back.status).toBe(200);
    expect(((await back.json()) as { roles: string[] }).roles).toEqual([
      "admin",
    ]);
  });

  it("when the person is banned", async () => {
    const { session, connection } = await heldSession();
    await migrator.query(
      `update "user" set banned = true, ban_reason = 'held credential test' where id = $1`,
      [connection.claims.sub],
    );
    expect((await session(connection.cookie)).status).toBe(403);
  });

  it("when the person's row goes, through the cascade to the session", async () => {
    const { session, connection } = await heldSession();
    await migrator.query(
      "delete from access_assignment where accepted_user_id = $1",
      [connection.claims.sub],
    );
    await migrator.query(`delete from "user" where id = $1`, [
      connection.claims.sub,
    ]);
    expect((await session(connection.cookie)).status).toBe(401);
  });

  it("but not when the person changes a column no credential reads", async () => {
    const { session, connection, hits } = await heldSession();
    await migrator.query(`update "user" set name = 'Renamed' where id = $1`, [
      connection.claims.sub,
    ]);
    expect((await session(connection.cookie)).status).toBe(200);
    expect(hits()).toBe(2);
  });
});

describe("a held connector token ends on the very next request", () => {
  it("when its client is disabled", async () => {
    const { token, connection } = await heldToken();
    await migrator.query(
      "update oauth_client set disabled = true where client_id = $1",
      [connection.client],
    );
    expect((await token(connection.accessToken)).status).toBe(401);
  });

  it("when its consent is removed", async () => {
    const { token, connection } = await heldToken();
    await migrator.query(
      "delete from oauth_consent where user_id = $1 and client_id = $2",
      [connection.claims.sub, connection.client],
    );
    expect((await token(connection.accessToken)).status).toBe(401);
  });

  it("when the connection is revoked", async () => {
    const { token, connection } = await heldToken();
    await migrator.query(
      `insert into oauth_revocation (user_id, client_id, session_id, revoked_at)
       values ($1, $2, null, now())`,
      [connection.claims.sub, connection.client],
    );
    expect((await token(connection.accessToken)).status).toBe(401);
  });

  it("when the session it came from ends", async () => {
    const { token, connection } = await heldToken();
    await migrator.query("delete from session where id = $1", [
      connection.claims.sid,
    ]);
    expect((await token(connection.accessToken)).status).toBe(401);
  });
});

describe("a held CLI token", () => {
  it("ends with its session's natural end, which writes nothing", async () => {
    const held = heldAuthenticator();
    const connection = await connect();
    await migrator.query(
      `update session set expires_at = clock_timestamp() + interval '2 seconds' where id = $1`,
      [connection.claims.sid],
    );
    const cli = await forge(connection, { azp: "mb-cli" });
    expect((await held.token(cli)).status).toBe(200);
    expect((await held.token(cli)).status).toBe(200);
    expect(held.hits()).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect((await held.token(cli)).status).toBe(401);
  });
});

describe("the session cookie named twice", () => {
  it("is resolved every time and never held", async () => {
    const held = heldAuthenticator();
    const connection = await connect();
    const name = sessionCookieName(auth);
    const value = parseCookies(connection.cookie).get(name) ?? "";
    expect(value).not.toBe("");
    for (const header of [
      `${connection.cookie}; ${connection.cookie}`,
      // Spaced and quoted so one parser skips it and the other does not.
      `${name} ="${value}\\; ${name}=other`,
    ]) {
      await held.session(header);
      await held.session(header);
    }
    expect(held.hits()).toBe(0);
    expect(held.hold.size).toBe(0);
  });
});

describe("a session cookie Better Auth would not accept", () => {
  it("costs no change read, and a signed one is held", async () => {
    const held = heldAuthenticator();
    const connection = await connect();
    const name = sessionCookieName(auth);
    const value = parseCookies(connection.cookie).get(name) ?? "";
    const at = value.lastIndexOf(".");
    expect(at).toBeGreaterThan(0);
    expect(signedCookie(value, (await auth.$context).secret)).toBe(true);
    const forged = `${value.slice(0, at)}.${Buffer.alloc(32).toString("base64")}`;
    for (const cookie of [forged, "bad.signature", "junk"]) {
      expect(signedCookie(cookie, (await auth.$context).secret)).toBe(false);
      expect((await held.session(`${name}=${cookie}`)).status).toBe(401);
    }
    expect(held.reads()).toBe(0);
    expect((await held.session(connection.cookie)).status).toBe(200);
    expect((await held.session(connection.cookie)).status).toBe(200);
    expect(held.reads()).toBe(2);
    expect(held.hits()).toBe(1);
  });
});

describe("the auth change record", () => {
  it("is written by a cascade alone, in the writer's transaction", async () => {
    const connection = await connect();
    const client = await migrator.connect();
    try {
      await client.query("begin");
      // Only the cascade from the person's row can record this transaction:
      // the person's own trigger and their assignments' are off for it.
      await client.query(
        `alter table "user" disable trigger change_record_write`,
      );
      await client.query(
        `alter table access_assignment disable trigger change_record_write`,
      );
      await client.query(
        "delete from access_assignment where accepted_user_id = $1",
        [connection.claims.sub],
      );
      await client.query(`delete from "user" where id = $1`, [
        connection.claims.sub,
      ]);
      const { rows } = await client.query<{ recorded: boolean }>(
        `select exists (select from change_record
          where domain = 'auth' and xid = pg_current_xact_id()) as recorded`,
      );
      expect(rows[0]?.recorded).toBe(true);
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("covers every table a person's credential is checked against, for every write", async () => {
    const { rows } = await migrator.query<{ table: string; events: string[] }>(
      `select c.relname as table,
              array_agg(distinct e order by e) as events
         from pg_trigger t
         join pg_class c on c.oid = t.tgrelid
         join pg_proc p on p.oid = t.tgfoid
         cross join lateral unnest(array[
           case when t.tgtype & 4 > 0 then 'insert' end,
           case when t.tgtype & 8 > 0 then 'delete' end,
           case when t.tgtype & 16 > 0 then 'update' end,
           case when t.tgtype & 32 > 0 then 'truncate' end]) e
        where p.proname = 'change_record_write'
          and encode(t.tgargs, 'escape') = 'auth' || chr(92) || '000'
          and e is not null
        group by c.relname
        order by c.relname`,
    );
    // The columns of "user" whose update is recorded are exactly the ones a
    // person's credential is resolved from (credentialPrincipal).
    const facts = await migrator.query<{ columns: string[] }>(
      `select array_agg(a.attname::text order by a.attname) as columns
         from pg_trigger t
         join pg_attribute a on a.attrelid = t.tgrelid
          and a.attnum = any(t.tgattr::int2[])
        where t.tgname = 'change_record_write_facts'
          and t.tgrelid = 'public."user"'::regclass`,
    );
    expect(facts.rows[0]?.columns).toEqual(
      [
        "banned",
        "domain_verified",
        "email",
        "email_verified_at_sign_in",
        "groups",
        "id",
        "provider",
      ].sort(),
    );
    const every = ["delete", "insert", "truncate", "update"];
    expect(rows).toEqual(
      [
        "access_assignment",
        "oauth_client",
        "oauth_consent",
        "oauth_revocation",
        "session",
        "user",
      ].map((table) => ({ table, events: every })),
    );
  });
});
