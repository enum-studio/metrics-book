import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { exportJWK, generateKeyPair } from "jose";
import { describe, expect, it } from "vitest";
import { AuthorizerUnavailable, type Authorizer } from "../access/authorize.js";
import {
  BASE,
  body,
  build,
  declaration,
  enrolled,
  from,
  keys,
  migrator,
  newKey,
  pool,
  signIn,
} from "../../test/service-account.js";

const rows = async (name: string) =>
  (
    await pool.query<{ kid: string; revoked_at: Date | null }>(
      "select kid, revoked_at from service_account_key where client_id = $1 order by slot",
      [`sa:${name}`],
    )
  ).rows;

const audit = async (name: string) =>
  (
    await pool.query<Record<string, string>>(
      `select action, decision, reason, status, request_id, principal_kind
       from audit_event where resource_kind = 'admin' and resource_id = $1 order by id`,
      [`service_account:${name}`],
    )
  ).rows;

describe("uploading and revoking a key", () => {
  it("is allowed to an admin, answers with the kid and when the key stops signing, and is audited twice", async () => {
    const w = await enrolled({ max_key_age_days: 30 });
    const second = await newKey("ES256");
    const added = await keys(w.built, w.cookie, w.name, "POST", second.jwk);
    expect(added.status).toBe(201);
    const key = await body(added);
    expect(key).toMatchObject({ kid: second.kid, alg: "ES256" });
    const days =
      (Date.parse(String(key.expires_at)) -
        Date.parse(String(key.created_at))) /
      86_400_000;
    expect(days).toBe(30);

    const revoked = await keys(
      w.built,
      w.cookie,
      w.name,
      "DELETE",
      undefined,
      second.kid,
    );
    expect(revoked.status).toBe(200);
    expect(await body(revoked)).toMatchObject({ kid: second.kid });

    // A decision row before the work and a result row after it, under one request id.
    const log = await audit(w.name);
    expect(log.map((row) => [row.action, row.decision, row.status])).toEqual([
      ["add_service_account_key", "allow", "decided"],
      ["add_service_account_key", "allow", "ok"],
      ["add_service_account_key", "allow", "decided"],
      ["add_service_account_key", "allow", "ok"],
      ["revoke_service_account_key", "allow", "decided"],
      ["revoke_service_account_key", "allow", "ok"],
    ]);
    // The decision row names the key, before anything is inserted.
    expect(log.map((row) => row.reason)).toEqual([
      `kid ${w.pair.kid}`,
      `kid ${w.pair.kid}`,
      `kid ${second.kid}`,
      `kid ${second.kid}`,
      `kid ${second.kid}`,
      `kid ${second.kid}`,
    ]);
    expect(log[2]?.request_id).toBe(log[3]?.request_id);
    expect(log[2]?.request_id).not.toBe(log[4]?.request_id);
  });

  it("is refused without manage_credentials, asked of Cerbos, and the refusal is audited", async () => {
    const w = await enrolled();
    const viewer = await signIn(w.built, ["viewer"]);
    const pair = await newKey();
    const refused = await keys(w.built, viewer, w.name, "POST", pair.jwk);
    expect(refused.status).toBe(403);
    expect(await body(refused)).toMatchObject({ error: "forbidden" });
    const revoke = await keys(
      w.built,
      viewer,
      w.name,
      "DELETE",
      undefined,
      w.pair.kid,
    );
    expect(revoke.status).toBe(403);
    expect((await rows(w.name)).map((row) => row.kid)).toEqual([w.pair.kid]);
    expect((await rows(w.name))[0]?.revoked_at).toBeNull();
    const denied = (await audit(w.name)).filter(
      (row) => row.decision === "deny",
    );
    expect(denied.map((row) => [row.action, row.reason, row.status])).toEqual([
      ["add_service_account_key", "policy", "forbidden"],
      ["revoke_service_account_key", "policy", "forbidden"],
    ]);
  });

  it("is refused to a service account, its own keys included, whatever roles it holds", async () => {
    const w = await enrolled({ roles: ["admin"] });
    const access = String((await body(await w.token())).access_token);
    // The account holds the admin role: its token reaches the route and is known.
    expect((await w.whoami(access)).status).toBe(200);
    const path = `/api/v1/admin/service-accounts/${w.name}/keys`;
    const as = (method: string, suffix: string, payload?: unknown) =>
      from(w.built.app, `${path}${suffix}`, {
        method,
        headers: {
          authorization: `Bearer ${access}`,
          "content-type": "application/json",
        },
        ...(payload !== undefined && { body: JSON.stringify(payload) }),
      });
    const added = await as("POST", "", (await newKey()).jwk);
    const revoked = await as("DELETE", `/${w.pair.kid}`);
    // The same 403 a person without the admin role gets.
    const viewer = await signIn(w.built, ["viewer"]);
    const refusedPerson = await keys(
      w.built,
      viewer,
      w.name,
      "POST",
      (await newKey()).jwk,
    );
    for (const response of [added, revoked]) {
      expect(response.status).toBe(403);
      expect(await body(response)).toEqual(await body(refusedPerson.clone()));
    }
    const stored = await rows(w.name);
    expect(stored.map((row) => [row.kid, row.revoked_at])).toEqual([
      [w.pair.kid, null],
    ]);
    expect(
      (await audit(w.name))
        .filter((row) => row.principal_kind === "service_account")
        .map((row) => [row.action, row.decision, row.reason]),
    ).toEqual([
      ["add_service_account_key", "deny", "service_account"],
      ["revoke_service_account_key", "deny", "service_account"],
    ]);
  });

  it("answers 401 with no credential or a bad one, and 403 to a request from another site", async () => {
    const w = await enrolled();
    const keysPath = `/api/v1/admin/service-accounts/${w.name}/keys`;
    for (const method of ["POST", "DELETE"]) {
      const path = `${keysPath}${method === "DELETE" ? "/a-kid" : ""}`;
      const bare = await from(w.built.app, path, { method });
      expect(bare.status, method).toBe(401);
      const junk = await from(w.built.app, path, {
        method,
        headers: { authorization: "Bearer junk" },
      });
      expect(junk.status, method).toBe(401);
      const crossSite = await from(w.built.app, path, {
        method,
        headers: {
          cookie: w.cookie,
          "sec-fetch-site": "cross-site",
          "content-type": "application/json",
        },
        body:
          method === "POST" ? JSON.stringify((await newKey()).jwk) : undefined,
      });
      expect(crossSite.status, method).toBe(403);
    }
    expect(await rows(w.name)).toHaveLength(1);
  });

  it("refuses a third live key, says which two, and takes one again once a key is revoked", async () => {
    const w = await enrolled();
    const second = await newKey("ES256");
    expect(
      (await keys(w.built, w.cookie, w.name, "POST", second.jwk)).status,
    ).toBe(201);
    const third = await newKey();
    const refused = await keys(w.built, w.cookie, w.name, "POST", third.jwk);
    expect(refused.status).toBe(409);
    const answer = await body(refused);
    expect(answer.error).toBe("too_many_live_keys");
    expect(String(answer.message)).toContain(w.pair.kid);
    expect(String(answer.message)).toContain(second.kid);
    expect(await rows(w.name)).toHaveLength(2);

    await keys(w.built, w.cookie, w.name, "DELETE", undefined, w.pair.kid);
    expect(
      (await keys(w.built, w.cookie, w.name, "POST", third.jwk)).status,
    ).toBe(201);
    // A revoked key cannot come back, even with a slot free.
    await keys(w.built, w.cookie, w.name, "DELETE", undefined, second.kid);
    const again = await keys(w.built, w.cookie, w.name, "POST", w.pair.jwk);
    expect(again.status).toBe(409);
    expect((await body(again)).error).toBe("key_exists");
  });

  it("holds two live keys at most when uploads race", async () => {
    const w = await enrolled();
    const pairs = await Promise.all([newKey(), newKey(), newKey(), newKey()]);
    const answers = await Promise.all(
      pairs.map((pair) => keys(w.built, w.cookie, w.name, "POST", pair.jwk)),
    );
    expect(answers.filter((each) => each.status === 201)).toHaveLength(1);
    const live = (await rows(w.name)).filter((row) => row.revoked_at === null);
    expect(live).toHaveLength(2);
  });

  it("revokes at once, and revoking twice or an unknown kid says so", async () => {
    const w = await enrolled();
    const first = await keys(
      w.built,
      w.cookie,
      w.name,
      "DELETE",
      undefined,
      w.pair.kid,
    );
    const twice = await keys(
      w.built,
      w.cookie,
      w.name,
      "DELETE",
      undefined,
      w.pair.kid,
    );
    expect(await body(twice)).toEqual(await body(first));
    const unknown = await keys(
      w.built,
      w.cookie,
      w.name,
      "DELETE",
      undefined,
      "no-such-key",
    );
    expect(unknown.status).toBe(404);
    expect((await body(unknown)).error).toBe("key_not_found");
  });

  it("takes no key for an account a deploy disabled, though this instance still declares it", async () => {
    // A rolling deploy: the new version removed the account and its sync
    // disabled the client and revoked its keys; the old version still serves.
    const w = await enrolled();
    await build([]).sync([`sa:${w.name}`]);
    const pair = await newKey();
    const refused = await keys(w.built, w.cookie, w.name, "POST", pair.jwk);
    expect(refused.status).toBe(409);
    expect((await body(refused)).error).toBe("service_account_disabled");
    const live = (await rows(w.name)).filter((row) => row.revoked_at === null);
    expect(live).toEqual([]);
    // The same for a client disabled by hand: no live key joins a disabled client.
    const other = await enrolled();
    await migrator.query(
      "update oauth_client set disabled = true where client_id = $1",
      [`sa:${other.name}`],
    );
    const again = await keys(
      other.built,
      other.cookie,
      other.name,
      "POST",
      pair.jwk,
    );
    expect(again.status).toBe(409);
    expect(await rows(other.name)).toHaveLength(1);
  });

  it("refuses an account the project does not declare, or that does not allow key pairs", async () => {
    const w = await enrolled();
    const apiKeyOnly = declaration({ credential_kinds: ["api_key"] });
    const other = build([w.declared, apiKeyOnly]);
    const cookie = await signIn(other, ["admin"]);
    const pair = await newKey();
    const missing = await keys(
      other,
      cookie,
      "never_declared",
      "POST",
      pair.jwk,
    );
    expect(missing.status).toBe(404);
    expect((await body(missing)).error).toBe("service_account_not_found");
    const odd = await keys(other, cookie, "Not A Name", "POST", pair.jwk);
    expect((await body(odd)).error).toBe("service_account_not_found");
    const refused = await keys(
      other,
      cookie,
      apiKeyOnly.name,
      "POST",
      pair.jwk,
    );
    expect(refused.status).toBe(400);
    expect((await body(refused)).error).toBe("key_pair_not_allowed");
  });

  it("fails closed when Cerbos cannot decide, and writes nothing", async () => {
    const down: Authorizer = {
      hasAdminPermission: createAuthorizer(cerbosUrl()).hasAdminPermission,
      authorize: () => Promise.reject(new AuthorizerUnavailable()),
    };
    const declared = declaration();
    const built = build([declared], { authorizer: down });
    await built.sync();
    const cookie = await signIn(built, ["admin"]);
    const response = await keys(
      built,
      cookie,
      declared.name,
      "POST",
      (await newKey()).jwk,
    );
    expect(response.status).toBe(503);
    expect((await body(response)).error).toBe("unavailable");
    expect(await rows(declared.name)).toEqual([]);
    expect((await audit(declared.name))[0]).toMatchObject({
      decision: "deny",
      reason: "authorizer_unavailable",
    });
  });
});

describe("what a key may be", async () => {
  const rsa = await generateKeyPair("RS256", {
    modulusLength: 2048,
    extractable: true,
  });
  const p384 = await generateKeyPair("ES384", { extractable: true });
  const ed = await newKey();
  const withPrivate = await exportJWK(
    (await generateKeyPair("EdDSA", { extractable: true })).privateKey,
  );

  const REFUSALS: [string, unknown, string][] = [
    ["a private key", withPrivate, "private_key_refused"],
    [
      "a private EC key's d added to a public one",
      { ...ed.jwk, d: "AAAA" },
      "private_key_refused",
    ],
    ["a symmetric key", { kty: "oct", k: "AAAA" }, "private_key_refused"],
    ["a key set", { keys: [ed.jwk] }, "key_set_refused"],
    ["an RSA key", await exportJWK(rsa.publicKey), "unsupported_key"],
    ["a P-384 key", await exportJWK(p384.publicKey), "unsupported_key"],
    [
      "an X25519 key",
      { kty: "OKP", crv: "X25519", x: ed.jwk.x },
      "unsupported_key",
    ],
    [
      "a point that is not on the curve",
      { kty: "EC", crv: "P-256", x: "AAAA", y: "AAAA" },
      "invalid_key",
    ],
    [
      "an EC key without y",
      { kty: "EC", crv: "P-256", x: "AAAA" },
      "invalid_key",
    ],
    ["a key claiming another alg", { ...ed.jwk, alg: "RS256" }, "invalid_key"],
    ["a key for encryption", { ...ed.jwk, use: "enc" }, "invalid_key"],
    ["a kid with a slash", { ...ed.jwk, kid: "a/b" }, "invalid_key"],
    ["an array", [ed.jwk], "invalid_key"],
    ["a string", "nope", "invalid_key"],
    ["nothing", null, "invalid_key"],
  ];

  it.each(REFUSALS)("refuses %s", async (_, jwk, code) => {
    const w = await enrolled();
    const response = await keys(w.built, w.cookie, w.name, "POST", jwk);
    expect(response.status).toBe(400);
    const answer = await body(response);
    expect(answer.error).toBe(code);
    // The refusal says what to do, and never repeats what was sent.
    expect(String(answer.message)).toContain(
      "openssl genpkey -algorithm ed25519",
    );
    expect(String(answer.message)).not.toContain("AAAA");
    expect(await rows(w.name)).toHaveLength(1);
  });

  it("refuses a body that is not JSON", async () => {
    const w = await enrolled();
    const response = await from(
      w.built.app,
      `/api/v1/admin/service-accounts/${w.name}/keys`,
      {
        method: "POST",
        headers: {
          cookie: w.cookie,
          origin: BASE,
          "content-type": "application/json",
        },
        body: "{",
      },
    );
    expect(response.status).toBe(400);
    expect((await body(response)).error).toBe("invalid_key");
  });

  it("keeps only the public members of a key, with its thumbprint as kid", async () => {
    const w = await enrolled();
    const pair = await newKey("ES256");
    const response = await keys(w.built, w.cookie, w.name, "POST", {
      ...pair.jwk,
      x5c: ["junk"],
      note: "ignored",
    });
    expect(response.status).toBe(201);
    const { rows: stored } = await pool.query<{ public_jwk: unknown }>(
      "select public_jwk from service_account_key where kid = $1",
      [pair.kid],
    );
    expect(stored[0]?.public_jwk).toEqual({
      ...pair.jwk,
      kid: pair.kid,
      alg: "ES256",
      use: "sig",
    });
  });
});
