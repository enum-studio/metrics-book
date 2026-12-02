import { describe, expect, it } from "vitest";
import {
  apiKeys,
  BASE,
  body,
  build,
  declaration,
  enrolled,
  from,
  keys,
  newKey,
  pool,
  signIn,
} from "../../test/service-account.js";

type Credential = {
  kind: string;
  account: string;
  id: string;
  expires_at: string | null;
  revoke: string;
};

const listed = async (
  built: Parameters<typeof signIn>[0],
  cookie: string,
): Promise<Credential[]> => {
  const answer = await from(built.app, "/api/v1/admin/connections", {
    headers: { cookie },
  });
  expect(answer.status).toBe(200);
  return (await body(answer)).service_account_credentials as Credential[];
};

describe("service account credentials among the connections", () => {
  it("lists live key pairs and API keys with the route that revokes each, and revokes none itself", async () => {
    const declared = declaration({ credential_kinds: ["key_pair", "api_key"] });
    const built = build([declared]);
    await built.sync();
    const cookie = await signIn(built, ["admin"]);
    const pair = await newKey();
    expect(
      (await keys(built, cookie, declared.name, "POST", pair.jwk)).status,
    ).toBe(201);
    const made = await apiKeys(built, cookie, declared.name, "POST");
    const apiKey = String((await body(made)).id);

    const own = (await listed(built, cookie)).filter(
      (each) => each.account === declared.name,
    );
    expect(own.map((each) => [each.kind, each.id])).toEqual([
      ["api_key", apiKey],
      ["key_pair", pair.kid],
    ]);
    expect(own.map((each) => each.revoke)).toEqual([
      `DELETE /api/v1/admin/service-accounts/${declared.name}/api-keys/${apiKey}`,
      `DELETE /api/v1/admin/service-accounts/${declared.name}/keys/${pair.kid}`,
    ]);
    expect(own.every((each) => typeof each.expires_at === "string")).toBe(true);

    // This route does not revoke them: its answer is the same as for any id
    // that names no connection, and the credentials stay live.
    for (const id of [apiKey, pair.kid]) {
      const refused = await from(built.app, `/api/v1/admin/connections/${id}`, {
        method: "DELETE",
        headers: { cookie, origin: BASE },
      });
      expect(refused.status).toBe(404);
      expect(await body(refused)).toMatchObject({
        error: "connection_not_found",
      });
    }
    expect(
      (await listed(built, cookie)).filter(
        (each) => each.account === declared.name,
      ),
    ).toHaveLength(2);

    // Revoked on their own routes, they leave the list.
    await apiKeys(built, cookie, declared.name, "DELETE", undefined, apiKey);
    await keys(built, cookie, declared.name, "DELETE", undefined, pair.kid);
    expect(
      (await listed(built, cookie)).filter(
        (each) => each.account === declared.name,
      ),
    ).toEqual([]);
  });
});

describe("a service account holding admin", () => {
  it("is refused the connections and the audit log with the answer a viewer gets, and each refusal is audited", async () => {
    const w = await enrolled({ roles: ["admin"] });
    const access = String((await body(await w.token())).access_token);
    expect((await w.whoami(access)).status).toBe(200);
    const asAccount = (path: string, method = "GET") =>
      from(w.built.app, `/api/v1/admin${path}`, {
        method,
        headers: { authorization: `Bearer ${access}` },
      });
    const viewer = await signIn(w.built, ["viewer"]);
    const asViewer = (path: string, method = "GET") =>
      from(w.built.app, `/api/v1/admin${path}`, {
        method,
        headers: { cookie: viewer, origin: BASE },
      });

    for (const [path, method] of [
      ["/connections", "GET"],
      ["/connections/consent_abc", "DELETE"],
      ["/audit", "GET"],
    ] as const) {
      const account = await asAccount(path, method);
      const person = await asViewer(path, method);
      expect([account.status, person.status]).toEqual([403, 403]);
      expect(await body(account)).toEqual(await body(person));
    }
    const { rows } = await pool.query<Record<string, string>>(
      `select action, decision, status, reason from audit_event
       where principal_kind = 'service_account' and principal_id = $1 order by id`,
      [w.name],
    );
    expect(
      rows.filter((row) => row.status === "forbidden").map((row) => row.action),
    ).toEqual(["list_connections", "revoke_connection", "read_audit"]);
    expect(rows.every((row) => row.decision === "deny")).toBe(true);
    expect(rows.every((row) => row.reason === "service_account")).toBe(true);
  });
});
