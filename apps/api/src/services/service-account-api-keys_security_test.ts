import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  apiKeys,
  BASE,
  body,
  build,
  declaration,
  from,
  migrator,
  newKey,
  pool,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import type { PoolClient } from "pg";
import { digestOf, generateApiKey } from "../auth/api-keys.js";

const audit = async (name: string) =>
  (
    await pool.query<Record<string, string>>(
      `select action, decision, reason, status, request_id
       from audit_event where resource_kind = 'admin' and resource_id = $1 order by id`,
      [`service_account:${name}`],
    )
  ).rows;

const keyRows = async (name: string) =>
  (
    await migrator.query<Record<string, unknown>>(
      "select * from service_account_api_key where account = $1 order by created_at",
      [name],
    )
  ).rows;

describe("making an API key", () => {
  it("answers once with id, key, expires_at and account, and the database holds the digest alone", async () => {
    const w = await withApiKeys();
    const { id, key, answer } = await w.make({ expires_in_days: 30 });
    expect(Object.keys(answer).sort()).toEqual([
      "account",
      "expires_at",
      "id",
      "key",
    ]);
    expect(key).toMatch(/^mb_sk_[A-Za-z0-9_-]{43}$/);
    expect(answer.account).toBe(w.name);
    const days = (Date.parse(String(answer.expires_at)) - Date.now()) / 864e5;
    expect(days).toBeGreaterThan(29.99);
    expect(days).toBeLessThan(30.01);

    // Select the row: no column holds the key, and the digest is its SHA-256.
    const [row] = await keyRows(w.name);
    expect(row).toMatchObject({
      id,
      account: w.name,
      key_digest: createHash("sha256").update(key).digest("hex"),
      last_used_at: null,
      revoked_at: null,
    });
    expect(JSON.stringify(row)).not.toContain(key.slice("mb_sk_".length));

    // It is the only answer with the key: using it, and revoking it, do not repeat it.
    const used = await w.whoami(key);
    expect(used.status).toBe(200);
    expect(await used.clone().text()).not.toContain(key);
    const revoked = await apiKeys(
      w.built,
      w.cookie,
      w.name,
      "DELETE",
      undefined,
      id,
    );
    expect(revoked.status).toBe(200);
    expect(await revoked.text()).not.toContain(key);
  });

  it("with no body lives the longest allowed: 90 days, or the declaration's max_key_age_days if lower", async () => {
    const longest = await withApiKeys();
    const shorter = await withApiKeys({ max_key_age_days: 30 });
    for (const [w, expected] of [
      [longest, 90],
      [shorter, 30],
    ] as const) {
      const { answer } = await w.make();
      const days = (Date.parse(String(answer.expires_at)) - Date.now()) / 864e5;
      expect(Math.round(days)).toBe(expected);
    }
  });

  it.each([
    [120, "expiry_too_long", "expires_in_days 120 is over 90; use 90 or less"],
    [
      0,
      "invalid_expiry",
      "expires_in_days 0 is under 1; use 1 or more, up to 90",
    ],
    [1.5, "invalid_expiry", "must be a whole number of days from 1 to 90"],
    ["30", "invalid_expiry", "it was a string"],
  ])(
    "refuses expires_in_days %j with a code and what to do",
    async (days, error, message) => {
      const w = await withApiKeys();
      const refused = await apiKeys(w.built, w.cookie, w.name, "POST", {
        expires_in_days: days,
      });
      expect(refused.status).toBe(400);
      const answer = await body(refused);
      expect(answer.error).toBe(error);
      expect(answer.message).toContain(message);
      expect(await keyRows(w.name)).toEqual([]);
    },
  );

  it("names the declaration when it is what limits the days, and refuses a field it does not know", async () => {
    const w = await withApiKeys({ max_key_age_days: 30 });
    const long = await body(
      await apiKeys(w.built, w.cookie, w.name, "POST", { expires_in_days: 60 }),
    );
    expect(long).toMatchObject({ error: "expiry_too_long" });
    expect(long.message).toContain(
      "expires_in_days 60 is over 30; use 30 or less",
    );
    expect(long.message).toContain("max_key_age_days");
    const typo = await body(
      await apiKeys(w.built, w.cookie, w.name, "POST", { expires_in_day: 5 }),
    );
    expect(typo).toMatchObject({ error: "unknown_field" });
    expect(await keyRows(w.name)).toEqual([]);
  });

  it("is refused for an account that is undeclared or does not list api_key", async () => {
    const w = await withApiKeys();
    const pairOnly = declaration({ credential_kinds: ["key_pair"] });
    const other = build([pairOnly]);
    await other.sync();
    const cookie = await signIn(other, ["admin"]);
    const refused = await apiKeys(other, cookie, pairOnly.name, "POST");
    expect(refused.status).toBe(400);
    expect(await body(refused)).toMatchObject({ error: "api_key_not_allowed" });
    const unknown = await apiKeys(w.built, w.cookie, "nobody_declared", "POST");
    expect(unknown.status).toBe(404);
    expect(await body(unknown)).toMatchObject({
      error: "service_account_not_found",
    });
    expect(await keyRows(pairOnly.name)).toEqual([]);
  });

  it("is refused to a person without manage_credentials and to a service account holding admin, alike and audited", async () => {
    const w = await withApiKeys({ roles: ["admin"] });
    const { key } = await w.make();
    const viewer = await signIn(w.built, ["viewer"]);
    const path = `/api/v1/admin/service-accounts/${w.name}/api-keys`;
    const asViewer = await from(w.built.app, path, {
      method: "POST",
      headers: { cookie: viewer, origin: BASE },
    });
    // The account's own key reaches the route as a known caller holding admin, and is refused.
    const asAccount = await from(w.built.app, path, {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
    });
    const revokeOwn = await from(
      w.built.app,
      `${path}/${String((await keyRows(w.name))[0]?.id)}`,
      { method: "DELETE", headers: { authorization: `Bearer ${key}` } },
    );
    expect([asViewer.status, asAccount.status, revokeOwn.status]).toEqual([
      403, 403, 403,
    ]);
    expect(await asAccount.json()).toEqual(await asViewer.json());
    expect((await keyRows(w.name)).map((row) => row.revoked_at)).toEqual([
      null,
    ]);
    expect(
      (await audit(w.name))
        .filter((row) => row.decision === "deny")
        .map((row) => [row.action, row.reason, row.status]),
    ).toEqual([
      ["create_service_account_api_key", "policy", "forbidden"],
      ["create_service_account_api_key", "service_account", "forbidden"],
      ["revoke_service_account_api_key", "service_account", "forbidden"],
    ]);
  });

  it("writes the decision row with the key's id before the key exists, then the result, and never the key", async () => {
    const w = await withApiKeys();
    const { id, key } = await w.make();
    await apiKeys(w.built, w.cookie, w.name, "DELETE", undefined, id);
    const log = await audit(w.name);
    expect(
      log.map((row) => [row.action, row.decision, row.status, row.reason]),
    ).toEqual([
      ["create_service_account_api_key", "allow", "decided", `api key ${id}`],
      ["create_service_account_api_key", "allow", "ok", `api key ${id}`],
      ["revoke_service_account_api_key", "allow", "decided", `api key ${id}`],
      ["revoke_service_account_api_key", "allow", "ok", `api key ${id}`],
    ]);
    expect(log[0]?.request_id).toBe(log[1]?.request_id);
    expect(JSON.stringify(log)).not.toContain(key);
  });

  it("is refused by the insert when the sync has removed the account, though this instance still declares it", async () => {
    const w = await withApiKeys();
    // A deploy removed the declaration; this instance has not restarted yet.
    await migrator.query(
      "update service_account set api_keys_allowed = false where name = $1",
      [w.name],
    );
    const refused = await apiKeys(w.built, w.cookie, w.name, "POST");
    expect(refused.status).toBe(409);
    expect(await body(refused)).toMatchObject({
      error: "service_account_disabled",
    });
    expect(await keyRows(w.name)).toEqual([]);
    // The same insert from any caller is refused by the database itself.
    await expect(
      pool.query(
        `insert into service_account_api_key (account, slot, key_digest, created_by, expires_at)
         values ($1, 1, repeat('a', 64), 'test', now() + interval '1 day')`,
        [w.name],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "service_account_api_key_account_allowed",
    });
    await expect(
      pool.query(
        `insert into service_account_api_key (account, slot, key_digest, created_by, expires_at)
         values ('never_declared', 1, repeat('b', 64), 'test', now() + interval '1 day')`,
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });
});

describe("what a browser or a proxy may keep", () => {
  it("is nothing: the answer that holds the key, the revoke and the refusals say no-store", async () => {
    const w = await withApiKeys();
    const made = await apiKeys(w.built, w.cookie, w.name, "POST");
    expect(made.status).toBe(201);
    expect(made.headers.get("cache-control")).toBe("no-store");
    const { id } = await body(made);
    const revoked = await apiKeys(
      w.built,
      w.cookie,
      w.name,
      "DELETE",
      undefined,
      String(id),
    );
    expect(revoked.headers.get("cache-control")).toBe("no-store");
    const refused = await apiKeys(w.built, w.cookie, w.name, "POST", {
      expires_in_days: 500,
    });
    expect(refused.status).toBe(400);
    expect(refused.headers.get("cache-control")).toBe("no-store");
  });
});

describe("the live keys of an account", () => {
  it("are two at most: a third is refused with the way out, and revoking one makes room", async () => {
    const w = await withApiKeys();
    const first = await w.make();
    const second = await w.make();
    const refused = await apiKeys(w.built, w.cookie, w.name, "POST");
    expect(refused.status).toBe(409);
    const answer = await body(refused);
    expect(answer.error).toBe("too_many_live_keys");
    expect(answer.message).toContain("two live keys");
    expect(answer.message).toContain("Revoke one first");
    expect(answer.message).toContain(first.id);
    expect(answer.message).toContain(second.id);
    expect(await keyRows(w.name)).toHaveLength(2);

    await apiKeys(w.built, w.cookie, w.name, "DELETE", undefined, first.id);
    const third = await w.make();
    expect((await w.whoami(third.key)).status).toBe(200);
    expect((await w.whoami(second.key)).status).toBe(200);
    expect((await w.whoami(first.key)).status).toBe(401);
    // The refusal is audited as a result, after the decision row.
    expect((await audit(w.name)).map((row) => row.status)).toContain(
      "too_many_live_keys",
    );
  });

  it("are counted per account", async () => {
    const [a, b] = [await withApiKeys(), await withApiKeys()];
    await a.make();
    await a.make();
    await b.make();
    expect((await keyRows(b.name)).length).toBe(1);
  });
});

describe("revoking an API key", () => {
  it("stops it at the next request, and answers the same again", async () => {
    const w = await withApiKeys();
    const { id, key } = await w.make();
    expect((await w.whoami(key)).status).toBe(200);
    const revoked = await apiKeys(
      w.built,
      w.cookie,
      w.name,
      "DELETE",
      undefined,
      id,
    );
    expect(revoked.status).toBe(200);
    expect(await body(revoked)).toMatchObject({ id, account: w.name });
    expect((await w.whoami(key)).status).toBe(401);
    const again = await body(
      await apiKeys(w.built, w.cookie, w.name, "DELETE", undefined, id),
    );
    expect(again.revoked_at).toBeDefined();
  });

  it("answers 404 for an id the account does not have, and never copies what was typed into the audit", async () => {
    const w = await withApiKeys();
    const other = await withApiKeys();
    const theirs = (await other.make()).id;
    const notMine = await apiKeys(
      w.built,
      w.cookie,
      w.name,
      "DELETE",
      undefined,
      theirs,
    );
    expect(notMine.status).toBe(404);
    expect(await body(notMine)).toMatchObject({ error: "api_key_not_found" });
    const typed = "mb_sk_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const junk = await apiKeys(
      w.built,
      w.cookie,
      w.name,
      "DELETE",
      undefined,
      typed,
    );
    expect(junk.status).toBe(404);
    expect(JSON.stringify(await audit(w.name))).not.toContain(typed);
    expect((await keyRows(other.name))[0]?.revoked_at).toBeNull();
  });
});

/** Runs work while another session holds an open transaction, and says whether the sync waited for it. */
async function syncWaitsFor(
  insideTransaction: (session: PoolClient) => Promise<void>,
  removal: () => Promise<void>,
) {
  const maker = await pool.connect();
  try {
    await maker.query("begin");
    await insideTransaction(maker);
    let finished = false;
    const syncing = removal().then(() => {
      finished = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const waited = !finished;
    await maker.query("commit");
    await syncing;
    return waited;
  } catch (error) {
    await maker.query("rollback");
    throw error;
  } finally {
    maker.release();
  }
}

describe("the sync racing a key being made", () => {
  it("waits for an API key in flight and then revokes it", async () => {
    const w = await withApiKeys();
    const inFlight = generateApiKey();
    const removed = build([]);
    const waited = await syncWaitsFor(
      async (session) => {
        await session.query(
          `insert into service_account_api_key (account, slot, key_digest, created_by, expires_at)
           values ($1, 1, $2, 'test', now() + interval '1 day')`,
          [w.name, digestOf(inFlight)],
        );
      },
      () => removed.sync([`sa:${w.name}`]),
    );
    expect(waited).toBe(true);
    // The key committed while the sync waited, and the sync's revoke saw it.
    expect(
      (await keyRows(w.name)).map((row) => row.revoked_at !== null),
    ).toEqual([true]);
    expect((await w.whoami(inFlight)).status).toBe(401);
  });

  it("waits for a key pair's key in flight and then revokes it", async () => {
    const declared = declaration({ credential_kinds: ["key_pair"] });
    const built = build([declared]);
    await built.sync();
    const pair = await newKey();
    const removed = build([]);
    const waited = await syncWaitsFor(
      async (session) => {
        await session.query(
          `insert into service_account_key (client_id, kid, slot, public_jwk, created_by)
           values ($1, $2, 1, $3, 'test')`,
          [`sa:${declared.name}`, pair.kid, { ...pair.jwk, kid: pair.kid }],
        );
      },
      () => removed.sync([`sa:${declared.name}`]),
    );
    expect(waited).toBe(true);
    const { rows } = await migrator.query<{ revoked_at: Date | null }>(
      "select revoked_at from service_account_key where client_id = $1",
      [`sa:${declared.name}`],
    );
    expect(rows.map((row) => row.revoked_at !== null)).toEqual([true]);
  });
});

describe("the sync", () => {
  it("revokes the keys of a declaration removed from git, and declaring the name again brings none back", async () => {
    const w = await withApiKeys();
    const { key } = await w.make();
    const second = await w.make();
    expect((await w.whoami(key)).status).toBe(200);

    // The next deploy has no declaration of the name.
    const removed = build([]);
    await removed.sync([`sa:${w.name}`]);
    expect(
      (await keyRows(w.name)).map((row) => row.revoked_at !== null),
    ).toEqual([true, true]);
    expect((await w.whoami(key)).status).toBe(401);

    // And the one after declares it again: the old keys stay dead, a new one works.
    const back = build([w.declared]);
    await back.sync();
    expect((await w.whoami(key, undefined, back.rest)).status).toBe(401);
    expect((await w.whoami(second.key, undefined, back.rest)).status).toBe(401);
    const cookie = await signIn(back, ["admin"]);
    const fresh = await body(await apiKeys(back, cookie, w.name, "POST"));
    expect(
      (await w.whoami(String(fresh.key), undefined, back.rest)).status,
    ).toBe(200);
    expect((await w.whoami(key, undefined, back.rest)).status).toBe(401);
  });

  it("drops an account that stops listing api_key, and counts no key made while it was off", async () => {
    const w = await withApiKeys();
    const { key } = await w.make();
    const pairOnly = build([{ ...w.declared, credential_kinds: ["key_pair"] }]);
    await pairOnly.sync();
    expect((await keyRows(w.name))[0]?.revoked_at).not.toBeNull();
    expect((await w.whoami(key, undefined, pairOnly.rest)).status).toBe(401);

    // A key an old instance managed to add while the account was off. The trigger
    // refuses it, so it is written with the trigger off inside one transaction, which
    // makes everyone else wait: the lock is taken, the row written, the trigger back on.
    const stray = generateApiKey();
    const client = await migrator.connect();
    try {
      await client.query("begin");
      await client.query(
        "alter table service_account_api_key disable trigger service_account_api_key_account_allowed",
      );
      await client.query(
        `insert into service_account_api_key (account, slot, key_digest, created_by, expires_at)
         values ($1, 1, $2, 'test', now() + interval '1 day')`,
        [w.name, digestOf(stray)],
      );
      await client.query(
        "alter table service_account_api_key enable trigger service_account_api_key_account_allowed",
      );
      await client.query("commit");
    } finally {
      client.release();
    }
    const back = build([w.declared]);
    await back.sync();
    // Still not revoked, yet it does not count: the account was enabled again after it.
    const row = (await keyRows(w.name)).find(
      (each) => each.key_digest === digestOf(stray),
    );
    expect(row?.revoked_at).toBeNull();
    expect((await w.whoami(stray, undefined, back.rest)).status).toBe(401);
  });
});
