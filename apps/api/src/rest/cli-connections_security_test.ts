import { createHash, randomBytes, randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair } from "jose";
import pg from "pg";
import { roleUrl } from "../../test/database.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import {
  credentialState,
  accessWriteIdentity,
  oauthIdentity,
  startCliStack,
  type CliIdentity,
  type CliRun,
  type CliStack,
} from "../../test/cli/cli-stack.js";
import { connectionList } from "../admin/shapes.js";

let stack: CliStack;
const timestamp: unknown = expect.any(String);
const pool = new pg.Pool({ connectionString: roleUrl("migrator") });
beforeEach(async () => {
  stack = await startCliStack();
});
afterAll(async () => {
  await pool.end();
});
afterEach(async () => {
  await stack.close();
});
function listed(result: CliRun) {
  expect(result.exitCode).toBe(0);
  expect(result.document).toMatchObject({
    command: "connections list",
    ok: true,
  });
  return connectionList.parse(result.document?.data);
}
function refused(result: CliRun, code: string) {
  expect(result.exitCode).toBe(1);
  expect(result.document).toMatchObject({ ok: false, refusals: [{ code }] });
}
async function metric(identity: CliIdentity) {
  return stack.run(["metric", stack.metric, "--json"], identity);
}
async function listing(identity: CliIdentity) {
  return stack.run(["connections", "list", "--json"], identity);
}
async function expireLocal(identity: CliIdentity) {
  const state = await credentialState(identity);
  const logins = z
    .record(z.string(), z.record(z.string(), z.unknown()))
    .parse(state.logins);
  const login = logins[stack.baseUrl];
  if (login === undefined) throw new Error("synthetic login missing");
  login.expires_at = 0;
  await writeFile(
    join(identity.home, ".config/mb/credentials.json"),
    JSON.stringify({ ...state, logins }),
    { mode: 0o600 },
  );
}
it("lists_metadata_and_revokes_a_real_cli_grant", async () => {
  const admin = await accessWriteIdentity(stack);
  const prior = listed(await listing(admin));
  const viewer = await stack.deviceIdentity("viewer");
  expect((await metric(viewer)).exitCode).toBe(0);
  const all = listed(await listing(admin));
  const grant = all.connections.find(
    (item) => !prior.connections.some((old) => old.id === item.id),
  );
  if (grant === undefined) throw new Error("synthetic CLI grant missing");
  expect(grant.kind).toBe("cli");
  expect(grant.id).toMatch(/^cli_[a-f0-9]{32}$/);
  const target = `DELETE /api/v1/admin/connections/${grant.id}`;
  const revoked = await revokeAs(admin, grant.id);
  expect(revoked.exitCode).toBe(0);
  expect(revoked.document).toMatchObject({
    ok: true,
    changed: [],
    data: { id: grant.id, kind: "cli", revoked_at: timestamp },
    changes: [{ target, operation: "delete" }],
  });
  refused(await metric(viewer), "remote.unauthenticated");
  await expireLocal(viewer);
  refused(await metric(viewer), "auth.expired");
  expect((await credentialState(viewer)).logins).toEqual({});
});

it("allows_only_admin_people_and_records_exact_decisions", async () => {
  const admin = await accessWriteIdentity(stack);
  const key = await stack.apiKey("viewer");
  const adminKey = await stack.apiKey("admin");
  if (key.account === null) throw new Error("synthetic account missing");
  const pair = await generateKeyPair("EdDSA", { extractable: true });
  const kid = randomUUID();
  await pool.query(
    "insert into service_account_key (client_id, kid, slot, public_jwk, created_by) values ($1, $2, 1, $3, 'synthetic')",
    [
      `sa:${key.account}`,
      kid,
      { ...(await exportJWK(pair.publicKey)), kid, alg: "EdDSA", use: "sig" },
    ],
  );
  const args = ["connections", "list", "--json"];
  const allowed = listed(
    await audited(args, admin, "list_connections", "connections"),
  );
  for (const kind of ["key_pair", "api_key"]) {
    const row = allowed.service_account_credentials.find(
      (item) => item.account === key.account && item.kind === kind,
    );
    expect(row).toMatchObject({
      expires_at: timestamp,
      ...(kind === "key_pair" ? { id: kid, last_used_at: null } : {}),
    });
  }
  const serialized = JSON.stringify(allowed);
  const values = [key, adminKey].flatMap((identity) =>
    Object.values(identity.environment),
  );
  if (values.some((value) => serialized.includes(value)))
    throw new Error("listing leaked synthetic credential");
  expect(serialized).not.toMatch(
    /access_token|refresh_token|session_id|public_jwk/,
  );
  const invalid = await stack.apiKey("viewer");
  invalid.environment["MB_API_KEY"] =
    "mb_sk_" + randomBytes(32).toString("base64url");
  const cases = [
    await accessWriteIdentity(stack, "viewer"),
    await accessWriteIdentity(stack, "none"),
    key,
    adminKey,
    invalid,
    undefined,
  ];
  for (const identity of cases) {
    for (const [argv, action, resource] of [
      [["connections", "list", "--json"], "list_connections", "connections"],
      [
        ["connections", "revoke", "cli_missing", "--json"],
        "revoke_connection",
        "connection:cli_missing",
      ],
    ] as const) {
      const authenticated = identity !== invalid && identity !== undefined;
      const result = await audited(
        argv,
        identity,
        action,
        resource,
        authenticated ? ["forbidden"] : [],
      );
      const code = authenticated
        ? "remote.forbidden"
        : identity === undefined
          ? "auth.missing"
          : "remote.unauthenticated";
      refused(result, code);
    }
  }
});
async function audited(
  argv: readonly string[],
  identity: CliIdentity | undefined,
  action: string,
  resource: string,
  statuses: readonly string[] = ["decided", "ok"],
) {
  const before = (await stack.auditRows()).length;
  const result = await stack.run(argv, identity);
  const keys = ["action", "resource_kind", "resource_id", "decision", "status"];
  const rows = (await stack.auditRows())
    .slice(before)
    .map((row) => keys.map((key) => row[key]));
  const decision = statuses[0] === "forbidden" ? "deny" : "allow";
  expect(rows).toEqual(
    statuses.map((status) => [action, "admin", resource, decision, status]),
  );
  return result;
}
async function revokeAs(admin: CliIdentity, id: string, status = "ok") {
  const resource = /^(cli|consent)_/.test(id)
    ? `connection:${id}`
    : `(invalid id) ${createHash("sha256").update(id).digest("hex")}`;
  return audited(
    ["connections", "revoke", id, "--json"],
    admin,
    "revoke_connection",
    resource,
    ["decided", status],
  );
}
it("revokes_real_oauth_consent_and_keeps_missing_ids_indistinguishable", async () => {
  const { identity, connectionId } = await oauthIdentity(
    stack,
    "viewer",
    `${stack.baseUrl}/api/v1`,
  );
  expect((await metric(identity)).exitCode).toBe(0);
  const admin = await accessWriteIdentity(stack);
  expect(listed(await listing(admin)).connections).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: connectionId, kind: "oauth_client" }),
    ]),
  );
  const result = await revokeAs(admin, connectionId);
  refused(await metric(identity), "remote.unauthenticated");
  expect(result.document).toMatchObject({
    ok: true,
    data: { id: connectionId, kind: "oauth_client" },
  });
  expect(
    listed(await listing(admin)).connections.some(
      (item) => item.id === connectionId,
    ),
  ).toBe(false);
  const malformed = "not-a-connection";
  const answers = [];
  for (const id of [malformed, connectionId]) {
    const missing = await revokeAs(admin, id, "connection_not_found");
    expect(missing.exitCode).toBe(1);
    expect(missing.document).toMatchObject({
      http_status: 404,
      api_error: "connection_not_found",
    });
    answers.push(missing.document?.refusals);
  }
  expect(answers[0]).toEqual(answers[1]);
  const key = await stack.apiKey("viewer");
  const credential = listed(
    await listing(admin),
  ).service_account_credentials.find((item) => item.account === key.account);
  if (credential === undefined) throw new Error("synthetic credential missing");
  expect(
    (await stack.run(["connections", "revoke", credential.id, "--json"], admin))
      .document,
  ).toMatchObject({ http_status: 404 });
  expect((await metric(key)).exitCode).toBe(0);
});
it("dry_run_preserves_files_and_grants_without_any_request_or_refresh", async () => {
  const admin = await accessWriteIdentity(stack);
  const grant = listed(await listing(admin)).connections[0];
  if (grant === undefined) throw new Error("synthetic grant missing");
  await stack.pinClientAddress(admin, "10.254.0.46");
  await expireLocal(admin);
  const path = join(admin.home, ".config/mb/credentials.json");
  const before = await readFile(path);
  const auditBefore = await stack.auditRows();
  const preview = await stack.run(
    ["connections", "revoke", grant.id, "--dry-run", "--json"],
    admin,
  );
  expect(preview.exitCode).toBe(0);
  expect(preview.document).toMatchObject({
    dry_run: true,
    authorization_checked: false,
    changed: [],
  });
  if (!(await readFile(path)).equals(before))
    throw new Error("dry-run changed synthetic credentials");
  expect(stack.pinnedRequestCounts(admin)).toEqual({
    tokenEndpoint: 0,
    resource: 0,
  });
  expect(await stack.auditRows()).toEqual(auditBefore);
  expect(
    listed(await listing(admin)).connections.some(
      (item) => item.id === grant.id,
    ),
  ).toBe(true);
});
