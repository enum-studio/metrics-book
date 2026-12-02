import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { importJWK, SignJWT } from "jose";
import pg from "pg";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import {
  accessWriteIdentity,
  startCliStack,
  type CliIdentity,
  type CliStack,
} from "../../test/cli/cli-stack.js";
import { roleUrl } from "../../test/database.js";

let stack: CliStack;
const pool = new pg.Pool({ connectionString: roleUrl("migrator") });
beforeEach(async () => {
  stack = await startCliStack({ queries: true });
}, 180_000);
afterEach(async () => {
  await stack.close();
});
afterAll(() => pool.end());
const metadata = z.object({
  account: z.string(),
  client_id: z.string(),
  kid: z.string(),
  algorithm: z.literal("EdDSA"),
  private_key_file: z.string(),
  created_at: z.string(),
  expires_at: z.string(),
});
async function auditSince(
  before: number,
  action: string,
  name: string,
  statuses: string[],
  decision = "allow",
) {
  const rows = (await stack.auditRows()).slice(before);
  const kind =
    action === "query"
      ? "dataset"
      : action === "describe"
        ? "catalog"
        : "admin";
  const resource = kind === "admin" ? `service_account:${name}` : name;
  expect(
    rows.map((row) => [
      row.action,
      row.resource_kind,
      row.resource_id,
      row.decision,
      row.status,
    ]),
  ).toEqual(
    statuses.map((status) => [action, kind, resource, decision, status]),
  );
}

async function keyFiles(identity?: CliIdentity): Promise<string[]> {
  if (identity === undefined) return [];
  try {
    const entries = await readdir(join(identity.home, ".config/mb/keys"), {
      recursive: true,
      withFileTypes: true,
    });
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return [];
    throw error;
  }
}

it("refuses a read login and leaves no local key files", async () => {
  const admin = await stack.deviceIdentity("admin");
  const name = z.string().parse((await stack.apiKey("viewer")).account);
  const before = await keyFiles(admin);
  await stack.pinClientAddress(admin, "10.254.0.47");
  const result = await stack.run(["sa", "keygen", name, "--json"], admin);
  expect(result.document).toMatchObject({
    refusals: [
      {
        code: "access.scope_required",
        suggestion: `mb login --scopes access:write --url ${stack.baseUrl}`,
      },
    ],
  });
  expect(stack.pinnedRequestCounts(admin)).toEqual({
    tokenEndpoint: 0,
    resource: 0,
  });
  expect(await keyFiles(admin)).toEqual(before);
});

it("keygen_uploads_only_the_public_half", async () => {
  const account = await stack.apiKey("viewer");
  const name = z.string().parse(account.account);
  const admin = await accessWriteIdentity(stack);
  const before = (await stack.auditRows()).length;
  const added = await stack.run(["sa", "keygen", name, "--json"], admin);
  expect(added.exitCode).toBe(0);
  const parsed = metadata.safeParse(added.document?.data);
  if (!parsed.success) throw new Error("keygen did not return safe metadata");
  const data = parsed.data;
  expect(data.client_id).toBe(`sa:${name}`);
  expect(
    data.private_key_file.startsWith(join(admin.home, ".config/mb/keys/")),
  ).toBe(true);
  expect((await stat(data.private_key_file)).mode & 0o777).toBe(0o600);
  await auditSince(before, "add_service_account_key", name, ["decided", "ok"]);
  const privateText = await readFile(data.private_key_file, "utf8");
  const privateResult = z
    .record(z.string(), z.string())
    .safeParse(JSON.parse(privateText));
  if (!privateResult.success) throw new Error("generated JWK is invalid");
  const privateJwk = privateResult.data;
  const { rows } = await pool.query<{ public_jwk: Record<string, string> }>(
    "select public_jwk from service_account_key where client_id = $1 and kid = $2",
    [data.client_id, data.kid],
  );
  const members = Object.keys(rows[0]?.public_jwk ?? {}).sort();
  expect(members).toEqual(["alg", "crv", "kid", "kty", "use", "x"]);
  for (const secret of [privateText, privateJwk.d]) {
    if (secret === undefined) throw new Error("private scalar missing");
    expect((added.stdout + added.stderr).includes(secret)).toBe(false);
  }
  const identity: CliIdentity = {
    ...account,
    environment: {
      MB_CLIENT_ID: data.client_id,
      MB_PRIVATE_KEY_FILE: data.private_key_file,
    },
  };
  const readBefore = (await stack.auditRows()).length;
  expect(
    (await stack.run(["dataset", stack.sales, "--json"], identity)).exitCode,
  ).toBe(0);
  await auditSince(readBefore, "describe", `dataset:${stack.sales}`, ["ok"]);
  const assertion = await new SignJWT({})
    .setProtectedHeader({ alg: "EdDSA", kid: data.kid })
    .setIssuer(data.client_id)
    .setSubject(data.client_id)
    .setAudience(`${stack.baseUrl}/api/auth/oauth2/token`)
    .setIssuedAt()
    .setExpirationTime("60s")
    .setJti(randomUUID())
    .sign(await importJWK(privateJwk, "EdDSA"));
  const tokenReply = await fetch(`${stack.baseUrl}/api/auth/oauth2/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: data.client_id,
      client_assertion_type:
        "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: assertion,
      scope: "metrics:read",
      resource: `${stack.baseUrl}/api/v1`,
    }),
  });
  expect(tokenReply.status).toBe(200);
  const token = z
    .object({ access_token: z.string() })
    .safeParse(await tokenReply.json());
  if (!token.success) throw new Error("service token missing");
  const query = () =>
    fetch(`${stack.baseUrl}/api/v1/query`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token.data.access_token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        dataset: stack.querySales,
        aql: "explore { measures { total_net_sales_excl_vat } }",
        limit: 1,
      }),
    });
  const queryBefore = (await stack.auditRows()).length;
  expect((await query()).status).toBe(200);
  await auditSince(queryBefore, "query", stack.querySales, ["decided", "ok"]);
  const logins: unknown = JSON.parse(
    await readFile(join(admin.home, ".config/mb/access-write.json"), "utf8"),
  );
  const stored = z
    .record(z.string(), z.object({ access_token: z.string() }))
    .safeParse(logins);
  if (!stored.success) throw new Error("fixture login missing");
  const adminToken = stored.data[stack.baseUrl]?.access_token;
  if (adminToken === undefined) throw new Error("fixture token missing");
  const duplicateBefore = (await stack.auditRows()).length;
  const duplicate = await fetch(
    `${stack.baseUrl}/api/v1/admin/service-accounts/${name}/keys`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(rows[0]?.public_jwk),
    },
  );
  expect(duplicate.status).toBe(409);
  await auditSince(duplicateBefore, "add_service_account_key", name, [
    "decided",
    "key_exists",
  ]);
  const revokeBefore = (await stack.auditRows()).length;
  const revoked = await stack.run(
    ["sa", "revoke", name, "--kid", data.kid, "--json"],
    admin,
  );
  expect(revoked.exitCode).toBe(0);
  await auditSince(revokeBefore, "revoke_service_account_key", name, [
    "decided",
    "ok",
  ]);
  const deniedBefore = (await stack.auditRows()).length;
  expect((await query()).status).toBe(401);
  expect((await stack.auditRows()).slice(deniedBefore)).toEqual([]);
  expect((await stat(data.private_key_file)).mode & 0o777).toBe(0o600);
});

it("refuses non-admin people, service accounts, invalid and absent credentials", async () => {
  const viewerKey = await stack.apiKey("viewer");
  const adminKey = await stack.apiKey("admin");
  const name = z.string().parse(viewerKey.account);
  const identities = [
    await accessWriteIdentity(stack, "viewer"),
    await accessWriteIdentity(stack, "none"),
    viewerKey,
    adminKey,
    {
      ...adminKey,
      environment: {
        MB_API_KEY: `mb_sk_${randomBytes(32).toString("base64url")}`,
      },
    },
    undefined,
  ];
  for (const identity of identities) {
    for (const command of ["keygen", "revoke"]) {
      const before = (await stack.auditRows()).length;
      const argv = ["sa", command, name, "--json"];
      if (command === "revoke") argv.push("--kid", "unknown_kid");
      const filesBefore = await keyFiles(identity);
      const result = await stack.run(argv, identity);
      expect(await keyFiles(identity)).toEqual(filesBefore);
      expect(result.exitCode).toBe(1);
      const authenticated = identities.indexOf(identity) < 4;
      if (authenticated) {
        expect(result.document?.http_status).toBe(403);
        await auditSince(
          before,
          command === "keygen"
            ? "add_service_account_key"
            : "revoke_service_account_key",
          name,
          ["forbidden"],
          "deny",
        );
      } else expect((await stack.auditRows()).slice(before)).toEqual([]);
    }
  }
});

it("leaves account existence and capacity to the server", async () => {
  const account = await stack.apiKey("viewer");
  const name = z.string().parse(account.account);
  const admin = await accessWriteIdentity(stack);
  for (const command of ["keygen", "revoke"]) {
    const before = (await stack.auditRows()).length;
    const argv = ["sa", command, "missing_account", "--json"];
    if (command === "revoke") argv.push("--kid", "unknown_kid");
    const filesBefore = await keyFiles(admin);
    const result = await stack.run(argv, admin);
    expect(await keyFiles(admin)).toEqual(filesBefore);
    expect(result.document?.api_error).toBe("service_account_not_found");
    await auditSince(
      before,
      command === "keygen"
        ? "add_service_account_key"
        : "revoke_service_account_key",
      "missing_account",
      ["decided", "service_account_not_found"],
    );
  }
  const missingBefore = (await stack.auditRows()).length;
  const missingFiles = await keyFiles(admin);
  const missing = await stack.run(
    ["sa", "revoke", name, "--kid", "unknown_kid", "--json"],
    admin,
  );
  expect(await keyFiles(admin)).toEqual(missingFiles);
  expect(missing.document?.api_error).toBe("key_not_found");
  await auditSince(missingBefore, "revoke_service_account_key", name, [
    "decided",
    "key_not_found",
  ]);
  for (let index = 0; index < 3; index++) {
    const before = (await stack.auditRows()).length;
    const filesBefore = await keyFiles(admin);
    const result = await stack.run(["sa", "keygen", name, "--json"], admin);
    if (index === 2) expect(await keyFiles(admin)).toEqual(filesBefore);
    expect(result.exitCode).toBe(index < 2 ? 0 : 1);
    if (index === 2)
      expect(result.document?.api_error).toBe("too_many_live_keys");
    await auditSince(before, "add_service_account_key", name, [
      "decided",
      index < 2 ? "ok" : "too_many_live_keys",
    ]);
  }
});

it("refuses key pairs when the declaration allows only API keys", async () => {
  await stack.close();
  stack = await startCliStack({ keyPairs: false });
  const name = z.string().parse((await stack.apiKey("viewer")).account);
  const admin = await accessWriteIdentity(stack);
  const before = (await stack.auditRows()).length;
  const filesBefore = await keyFiles(admin);
  const result = await stack.run(["sa", "keygen", name, "--json"], admin);
  expect(await keyFiles(admin)).toEqual(filesBefore);
  expect(result.exitCode).toBe(1);
  expect(result.document?.http_status).toBe(400);
  expect(result.document?.api_error).toBe("key_pair_not_allowed");
  await auditSince(before, "add_service_account_key", name, [
    "decided",
    "key_pair_not_allowed",
  ]);
});
