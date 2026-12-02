import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { afterAll, expect, it } from "vitest";
import {
  build,
  newKey,
  signIn,
  from,
  pool,
  migrator,
} from "../../test/service-account.js";
import { deriveLocalDatabase, roleUrl } from "../../test/database.js";
import type { Principal, Connection } from "../access/principal.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createQueryResultLinks } from "./query-result-links.js";

const built = build([]);
const ids: string[] = [];
afterAll(async () => {
  await migrator.query("delete from query_result where id = any($1::uuid[])", [
    ids,
  ]);
});
async function fixture() {
  const cookie = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing test session");
  const principal: Principal = {
    kind: "person",
    id: session.user.id,
    roles: ["viewer"],
    attributes: {},
    via: "browser",
    client_id: null,
  };
  const writer = await createQueryResultStore(pool).create(principal, {
    dataset: "link_test",
    aqlHash: "a",
    columns: [],
  });
  const { id } = await writer.finish("s");
  ids.push(id);
  const connection: Connection = { kind: "session", id: session.session.id };
  return { id, principal, connection, cookie };
}

it("stores only a digest and binding, exposes the authenticated session, and expires at exactly 15 minutes", async () => {
  const { id, principal, connection, cookie } = await fixture();
  const initial = (
    await pool.query<{ now: Date }>("select now()")
  ).rows[0]?.now.getTime();
  if (initial === undefined) throw new Error("Missing database clock");
  let now = initial;
  const links = createQueryResultLinks({
    pool,
    auth: built.auth,
    clock: () => new Date(now),
  });
  const minted = await links.mint(id, principal, connection);
  const token = minted.url.split("/").at(-1)?.slice(0, -4);
  if (!token) throw new Error("Missing link token");
  expect(/^mb_dl_[A-Za-z0-9_-]{43}$/.test(token)).toBe(true);
  expect(Date.parse(minted.expiresAt) - initial).toBe(15 * 60 * 1000);
  const stored = await pool.query(
    "select digest, connection from query_result_link where result_id = $1",
    [id],
  );
  expect(stored.rows).toEqual([
    { digest: createHash("sha256").update(token).digest(), connection },
  ]);
  const dump = spawn(
    "docker",
    [
      "exec",
      `${deriveLocalDatabase(process.cwd().replace(/\/apps\/api$/, "")).project}-postgres-1`,
      "pg_dump",
      "-U",
      "postgres",
      "--data-only",
      // The worker's own database, where this file's pools write.
      new URL(roleUrl("api_rw")).pathname.slice(1),
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  let found = false,
    sawLink = false,
    tail = "";
  // The complete database can contain wide fixtures; retain only a boundary overlap.
  const code = await new Promise<number | null>((resolve, reject) => {
    dump.once("error", reject);
    dump.once("close", resolve);
    dump.stdout.once("error", reject);
    dump.stdout.on("data", (chunk: Buffer) => {
      const text = tail + chunk.toString("utf8");
      found ||= text.includes(token);
      sawLink ||= text.includes(id);
      tail = text.slice(-Math.max(token.length, id.length));
    });
  });
  expect(code).toBe(0);
  // Positive control: the dump is of the database that holds this link.
  expect(sawLink).toBe(true);
  expect(found).toBe(false);
  const response = await from(built.rest, "/api/v1/whoami", {
    headers: { cookie },
  });
  expect(await response.json()).toMatchObject({ connection });
  now = initial + 15 * 60 * 1000 - 1;
  expect((await links.resolve(token))?.resultId).toBe(id);
  expect((await links.resolve(token))?.resultId).toBe(id);
  now++;
  expect(await links.resolve(token)).toBeUndefined();
});

it.each([
  ["session", "revoked"],
  ["session", "expired"],
  ["oauth", "revoked"],
  ["oauth", "expired"],
  ["api_key", "revoked"],
  ["api_key", "expired"],
  ["key_pair", "revoked"],
  ["key_pair", "expired"],
  ["key_pair", "disabled"],
] as const)(
  "ends links with a %s credential that is %s",
  async (kind, state) => {
    const { id, principal, connection } = await fixture();
    const now = (
      await pool.query<{ now: Date }>("select now()")
    ).rows[0]?.now.getTime();
    if (now === undefined) throw new Error("Missing database clock");
    let at = now;
    const links = createQueryResultLinks({
      pool,
      auth: built.auth,
      clock: () => new Date(at),
    });
    const account = `link_${randomUUID().replaceAll("-", "")}`;
    const clientId =
      kind === "key_pair" ? `sa:${account}` : `link_${randomUUID()}`;
    let binding: Connection = connection;
    if (kind === "oauth") {
      await migrator.query(
        "insert into oauth_client (id, client_id, redirect_uris) values ($1, $1, '{}')",
        [clientId],
      );
      await migrator.query(
        "insert into oauth_consent (id, client_id, user_id, scopes, created_at, updated_at) values ($1,$1,$2,'{metrics:read}',now(),now())",
        [clientId, principal.id],
      );
      binding = {
        kind,
        id: clientId,
        sessionId: connection.id,
        issuedAt: now + 1000,
        expiresAt: now + 60000,
      };
    } else if (kind === "api_key") {
      built.access.serviceAccounts.set(account, {
        name: account,
        owner: "test@example.com",
        roles: ["viewer"],
        attributes: {},
        credential_kinds: ["api_key"],
        max_key_age_days: 90,
      });
      await migrator.query(
        "insert into service_account (name, api_keys_allowed) values ($1,true)",
        [account],
      );
      const inserted = await migrator.query<{ id: string }>(
        "insert into service_account_api_key (account,slot,key_digest,created_by,expires_at) values ($1,1,$2,'test',now()+interval '1 day') returning id",
        [account, "a".repeat(64)],
      );
      const keyId = inserted.rows[0]?.id;
      if (!keyId) throw new Error("Missing test key");
      binding = { kind, id: keyId };
      await migrator.query(
        "update query_result set principal_kind='service_account', principal_id=$2 where id=$1",
        [id, account],
      );
      principal.kind = "service_account";
      principal.id = account;
    }
    if (kind === "key_pair") {
      const pair = await newKey();
      built.access.serviceAccounts.set(account, {
        name: account,
        owner: "test@example.com",
        roles: ["viewer"],
        attributes: {},
        credential_kinds: ["key_pair"],
        max_key_age_days: 90,
      });
      await migrator.query(
        "insert into oauth_client (id,client_id,redirect_uris,grant_types,token_endpoint_auth_method,client_discovery_id) values ($1,$1,'{}','{client_credentials}','private_key_jwt','service_account')",
        [clientId],
      );
      await migrator.query(
        "insert into service_account_key (client_id,kid,slot,public_jwk,created_by) values ($1,$2,1,$3,'test')",
        [clientId, pair.kid, { ...pair.jwk, kid: pair.kid }],
      );
      binding = { kind, id: pair.kid, expiresAt: now + 60000 };
      await migrator.query(
        "update query_result set principal_kind='service_account',principal_id=$2 where id=$1",
        [id, account],
      );
      principal.kind = "service_account";
      principal.id = account;
    }
    try {
      const minted = await links.mint(id, principal, binding);
      const token = minted.url.split("/").at(-1)?.slice(0, -4);
      if (!token) throw new Error("Missing link token");
      expect((await links.resolve(token))?.resultId).toBe(id);
      if (state === "expired") {
        if (kind === "session")
          await migrator.query(
            "update session set expires_at=now()-interval '1 second' where id=$1",
            [binding.id],
          );
        else if (binding.kind === "oauth" || binding.kind === "key_pair")
          at = binding.expiresAt;
        else {
          await migrator.query(
            "update service_account_api_key set expires_at=created_at+interval '30 seconds' where id=$1",
            [binding.id],
          );
          at = now + 60000;
        }
      } else if (kind === "key_pair") {
        if (state === "disabled")
          await migrator.query(
            "update oauth_client set disabled=true where client_id=$1",
            [clientId],
          );
        else
          await migrator.query(
            "update service_account_key set revoked_at=now() where client_id=$1",
            [clientId],
          );
      } else if (kind === "session")
        await migrator.query("delete from session where id=$1", [binding.id]);
      else if (kind === "oauth")
        await migrator.query("delete from oauth_consent where client_id=$1", [
          clientId,
        ]);
      else
        await migrator.query(
          "update service_account_api_key set revoked_at=now() where id=$1",
          [binding.id],
        );
      expect(await links.resolve(token)).toBeUndefined();
    } finally {
      await migrator.query("delete from query_result where id=$1", [id]);
      await migrator.query("delete from oauth_client where client_id=$1", [
        clientId,
      ]);
      await migrator.query(
        "delete from service_account_api_key where account=$1",
        [account],
      );
      await migrator.query("delete from service_account where name=$1", [
        account,
      ]);
    }
  },
);
