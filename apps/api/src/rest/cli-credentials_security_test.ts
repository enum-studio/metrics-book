import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { exportJWK, generateKeyPair } from "jose";
import pg from "pg";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import {
  accessWriteIdentity,
  credentialState,
  expireApprovingSession,
  oauthIdentity,
  revokeIdentityKey,
  startCliStack,
  type CliIdentity,
  type CliStack,
} from "../../test/cli/cli-stack.js";
import { roleUrl } from "../../test/database.js";
import { syncServiceAccounts } from "../auth/service-accounts.js";

let stack: CliStack;
const pool = new pg.Pool({ connectionString: roleUrl("migrator") });
const priorCredentials = new WeakMap<CliIdentity, Set<string>>();
beforeEach(async () => {
  stack = await startCliStack();
});
afterEach(async () => {
  await stack.close();
});
afterAll(() => pool.end());
const loginShape = z.object({
  access_token: z.string(),
  refresh_token: z.string(),
  expires_at: z.number(),
  scope: z.string(),
});
async function login(identity: CliIdentity) {
  const document = await credentialState(identity);
  const parsed = z.record(z.string(), loginShape).safeParse(document.logins);
  if (!parsed.success) throw new Error("synthetic login missing");
  const tokens = parsed.data[stack.baseUrl];
  if (tokens === undefined) throw new Error("synthetic login missing");
  return tokens;
}
async function expireLocal(identity: CliIdentity) {
  const document = await credentialState(identity);
  const tokens = await login(identity);
  await writeFile(
    join(identity.home, ".config/mb/credentials.json"),
    JSON.stringify({
      ...document,
      logins: { [stack.baseUrl]: { ...tokens, expires_at: 0 } },
    }),
  );
}
async function probe(
  identity: CliIdentity,
  extra: Record<string, string> = {},
  timeoutMs = 20_000,
) {
  const inventory = priorCredentials.get(identity) ?? new Set<string>();
  const apiKey = identity["environment"]["MB_API_KEY"];
  if (apiKey !== undefined) inventory.add(apiKey);
  const keyPath = identity["environment"]["MB_PRIVATE_KEY_FILE"];
  if (keyPath !== undefined) {
    const privateJwk: unknown = JSON.parse(await readFile(keyPath, "utf8"));
    const privateScalar = z.object({ d: z.string() }).parse(privateJwk).d;
    inventory.add(privateScalar);
  }
  if (identity.account === null) {
    try {
      const stored = await credentialState(identity);
      const storedLogins = z
        .record(z.string(), loginShape)
        .safeParse(stored.logins);
      if (storedLogins.success) {
        const tokens = storedLogins.data[stack.baseUrl];
        if (tokens !== undefined) {
          inventory.add(tokens.access_token);
          inventory.add(tokens.refresh_token);
        }
      }
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        error.code !== "ENOENT"
      )
        throw error;
    }
  }
  priorCredentials.set(identity, inventory);
  const assertionDigestPath = join(identity.home, "assertion.digest");
  const child = spawn(
    "uv",
    [
      "run",
      "--no-sync",
      "python",
      "apps/cli/tests/remote/authentication_probe.py",
    ],
    {
      cwd: fileURLToPath(new URL("../../../../", import.meta.url)),
      env: {
        PATH: process["env"]["PATH"],
        HOME: await realpath(identity.home),
        MB_URL: stack.baseUrl,
        PROBE_NAME: stack.sales,
        ...identity.environment,
        ...extra,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "",
    stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const timer = setTimeout(() => child.kill(), timeoutMs);
  const exitCode = await new Promise<number>((resolve, reject) => {
    child.once("error", () => {
      reject(new Error("could not launch authentication probe"));
    });
    child.once("close", (code) => {
      resolve(code ?? 1);
    });
  }).finally(() => {
    clearTimeout(timer);
  });
  if (identity.account === null) {
    try {
      const stored = await credentialState(identity);
      const storedLogins = z
        .record(z.string(), loginShape)
        .safeParse(stored.logins);
      if (storedLogins.success) {
        const tokens = storedLogins.data[stack.baseUrl];
        if (tokens !== undefined) {
          inventory.add(tokens.access_token);
          inventory.add(tokens.refresh_token);
        }
      }
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        error.code !== "ENOENT"
      )
        throw error;
    }
  }
  priorCredentials.set(identity, inventory);
  let assertionDigest: string | undefined;
  try {
    assertionDigest = (await readFile(assertionDigestPath, "utf8")).trim();
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "ENOENT"
    )
      throw error;
  }
  if (
    ["wrong_audience", "wrong_resource", "expired_assertion"].includes(
      extra["PROBE_MODE"] ?? "",
    )
  )
    expect(assertionDigest).toMatch(/^[0-9a-f]{64}$/);
  let credentialDigests: string[] = [];
  try {
    credentialDigests = z
      .array(z.string().regex(/^[0-9a-f]{64}$/))
      .parse(
        JSON.parse(
          await readFile(
            join(identity.home, "credential-digests.json"),
            "utf8",
          ),
        ),
      );
  } catch (error) {
    // Every key-pair run records its digests, refused runs included.
    if (
      !(error instanceof Error) ||
      !("code" in error) ||
      error.code !== "ENOENT" ||
      identity["environment"]["MB_CLIENT_ID"] !== undefined
    )
      throw error;
  }
  if (assertionDigest !== undefined)
    credentialDigests = [...new Set([...credentialDigests, assertionDigest])];
  assertNoCredentialOutput(stdout + stderr, inventory, credentialDigests);
  let document: unknown;
  try {
    document = JSON.parse(stdout);
  } catch {
    throw new Error("probe did not return one result document");
  }
  return { exitCode, document, credentialDigests };
}
function clientId(identity: CliIdentity): string {
  if (identity.account === null) throw new Error("synthetic account missing");
  return `sa:${identity.account}`;
}
function refused(result: Awaited<ReturnType<typeof probe>>, code: string) {
  expect(result.exitCode).toBe(1);
  expect(
    z
      .object({
        http_status: z.number(),
        api_error: z.string().optional(),
        request_id: z.string().optional(),
      })
      .safeParse(result.document).success,
  ).toBe(true);
  expect(
    z
      .object({
        refusals: z.array(z.object({ suggestion: z.string().min(1) })),
      })
      .safeParse(result.document).success,
  ).toBe(true);
  expect(result.document).toMatchObject({
    ok: false,
    refusals: [{ code }],
  });
}
function assertNoCredentialOutput(
  output: string,
  values: ReadonlySet<string>,
  digests: readonly string[],
) {
  if (values.size === 0)
    throw new Error("synthetic credential inventory is empty");
  if ([...values].some((value) => output.includes(value)))
    throw new Error("probe output contained a synthetic credential");
  const knownDigests = new Set(digests);
  const candidates =
    output.match(/[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]{20,}){0,2}/g) ?? [];
  if (
    candidates.some((candidate) =>
      knownDigests.has(createHash("sha256").update(candidate).digest("hex")),
    )
  )
    throw new Error("probe output contained a hashed synthetic credential");
}
function assertSameTokens(
  actual: { access_token: string; refresh_token: string },
  expected: { access_token: string; refresh_token: string },
) {
  if (
    actual.access_token !== expected.access_token ||
    actual.refresh_token !== expected.refresh_token
  )
    throw new Error("stored synthetic device tokens changed unexpectedly");
}
it("selects API keys before a valid device login and preserves server authorization and audits", async () => {
  const identity = await stack.apiKey("viewer");
  expect((await probe(identity)).document).toMatchObject({ ok: true });
  expect(await stack.auditRows()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        principal_id: identity.account,
        action: "describe",
        decision: "allow",
        resource_id: `dataset:${stack.sales}`,
      }),
    ]),
  );
  const device = await stack.deviceIdentity("viewer");
  device["environment"]["MB_API_KEY"] =
    "mb_sk_" + randomBytes(32).toString("base64url");
  refused(await probe(device), "remote.unauthenticated");
  await revokeIdentityKey(stack, identity);
  refused(await probe(identity), "remote.unauthenticated");
  const expired = await stack.apiKey("viewer");
  await pool.query(
    "update service_account_api_key set created_at = now() - interval '2 days', expires_at = now() - interval '1 day' where account = $1 and revoked_at is null",
    [expired.account],
  );
  refused(await probe(expired), "remote.unauthenticated");
});
it.each(["EdDSA", "ES256"])(
  "signs %s assertions for the token endpoint and refuses revoked keys",
  async (algorithm) => {
    const identity = await stack.apiKey("viewer");
    const pair = await generateKeyPair(algorithm, { extractable: true });
    const kid = randomBytes(12).toString("hex");
    const publicJwk = {
      ...(await exportJWK(pair.publicKey)),
      kid,
      alg: algorithm,
      use: "sig",
    };
    const privateJwk = {
      ...(await exportJWK(pair.privateKey)),
      kid,
      alg: algorithm,
      use: "sig",
    };
    const path = join(await realpath(identity.home), `${kid}.json`);
    await writeFile(path, JSON.stringify(privateJwk), { mode: 0o600 });
    await pool.query(
      "insert into service_account_key (client_id, kid, slot, public_jwk, created_by) values ($1, $2, 1, $3, 'synthetic')",
      [clientId(identity), kid, publicJwk],
    );
    identity.environment = {
      MB_CLIENT_ID: clientId(identity),
      MB_PRIVATE_KEY_FILE: path,
    };
    const allowed = await probe(identity);
    expect(allowed.document).toMatchObject({ ok: true });
    expect(allowed.credentialDigests.length).toBeGreaterThanOrEqual(3);
    expect(await stack.auditRows()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          principal_id: identity.account,
          action: "describe",
          decision: "allow",
          resource_id: `dataset:${stack.sales}`,
        }),
      ]),
    );
    refused(
      await probe(identity, { PROBE_MODE: "wrong_audience" }),
      "remote.refused",
    );
    refused(
      await probe(identity, { PROBE_MODE: "wrong_resource" }),
      "remote.refused",
    );
    refused(
      await probe(identity, { PROBE_MODE: "assertion_bearer" }),
      "remote.unauthenticated",
    );
    const grantCount = await pool.query<{ count: string }>(
      "select coalesce(sum(count), 0)::text as count from rate_limit",
    );
    const auditCount = (await stack.auditRows()).length;
    refused(
      await probe(identity, { PROBE_MODE: "expired_assertion" }),
      "remote.refused",
    );
    const grantAfter = await pool.query<{ count: string }>(
      "select coalesce(sum(count), 0)::text as count from rate_limit",
    );
    expect(
      Number(grantAfter.rows[0]?.count) - Number(grantCount.rows[0]?.count),
    ).toBe(1);
    expect((await stack.auditRows()).length).toBe(auditCount);
    await pool.query(
      "update service_account_key set revoked_at = now() where client_id = $1 and kid = $2",
      [clientId(identity), kid],
    );
    refused(await probe(identity), "remote.refused");
  },
);
it("refuses a removed declaration and tokens for the MCP resource", async () => {
  const identity = await stack.apiKey("admin");
  await syncServiceAccounts(
    pool,
    { assignments: [], serviceAccounts: new Map(), apps: new Map() },
    [`${stack.baseUrl}/api/v1`],
    [clientId(identity)],
  );
  refused(await probe(identity), "remote.unauthenticated");
  const { identity: mcp } = await oauthIdentity(stack, "viewer");
  refused(await probe(mcp), "remote.unauthenticated");
});
it("rotates once under the shared lock for concurrent Python processes and never extends the approving session", async () => {
  const identity = await stack.deviceIdentity("viewer");
  const before = await login(identity);
  await expireLocal(identity);
  expect(
    (await Promise.all([probe(identity), probe(identity)])).map(
      (result) => result.document,
    ),
  ).toEqual([
    expect.objectContaining({ ok: true }),
    expect.objectContaining({ ok: true }),
  ]);
  const after = await login(identity);
  if (after.refresh_token === before.refresh_token)
    throw new Error("device refresh did not rotate its token");
  const rows = await pool.query<{ count: string }>(
    "select count(*) from oauth_refresh_token where token = $1 and revoked is not null and rotated_at is not null",
    [createHash("sha256").update(before.refresh_token).digest("base64url")],
  );
  expect(rows.rows[0]?.count).toBe("1");
  await expireApprovingSession(stack, identity);
  refused(await probe(identity), "remote.unauthenticated");
  await expireLocal(identity);
  refused(await probe(identity), "auth.expired");
  expect((await credentialState(identity)).logins).toEqual({});
});
it("deletes a device login after the real API rejects its revoked refresh grant", async () => {
  const identity = await stack.deviceIdentity("viewer");
  const tokens = await login(identity);
  await expireLocal(identity);
  await pool.query(
    "update oauth_refresh_token set revoked = now() where token = $1",
    [createHash("sha256").update(tokens.refresh_token).digest("base64url")],
  );
  refused(await probe(identity), "auth.expired");
  expect((await credentialState(identity)).logins).toEqual({});
});
it("invalidates a device login when the real API cannot finish refreshing", async () => {
  const identity = await stack.deviceIdentity("viewer");
  const tokens = await login(identity);
  await expireLocal(identity);
  const lock = await pool.connect();
  try {
    await lock.query("begin");
    const row = await lock.query(
      "select token from oauth_refresh_token where token = $1 for update",
      [createHash("sha256").update(tokens.refresh_token).digest("base64url")],
    );
    if (row.rowCount !== 1) throw new Error("refresh grant missing");
    refused(await probe(identity, {}, 10_000), "auth.expired");
  } finally {
    await lock.query("rollback");
    lock.release();
  }
  expect((await credentialState(identity)).logins).toEqual({});
});
it("keeps the device login when the real API returns a definite 503 refresh failure", async () => {
  const identity = await stack.deviceIdentity("viewer");
  const before = await login(identity);
  await expireLocal(identity);
  const lock = await pool.connect();
  try {
    await lock.query("begin");
    await lock.query("lock table rate_limit in access exclusive mode");
    refused(await probe(identity), "remote.unavailable");
  } finally {
    await lock.query("rollback");
    lock.release();
  }
  assertSameTokens(await login(identity), before);
});
it("keeps both stored tokens when the real token endpoint returns 429", async () => {
  const identity = await stack.deviceIdentity("viewer");
  const before = await login(identity);
  const address = "10.254.0.37";
  await stack.pinClientAddress(identity, address);
  await expireLocal(identity);
  const rateKey = `${address}|/oauth2/token`;
  await pool.query(
    `insert into rate_limit (id, key, count, last_request)
     values ($1, $2, $3, (extract(epoch from now()) * 1000)::bigint)
     on conflict (key) do update
       set count = excluded.count, last_request = excluded.last_request`,
    [randomUUID(), rateKey, 10_000],
  );
  const rateBefore = await pool.query<{ count: number }>(
    "select count from rate_limit where key = $1",
    [rateKey],
  );
  const auditsBefore = (await stack.auditRows()).length;
  const grantsBefore = await pool.query<{ count: string }>(
    "select count(*)::text as count from oauth_refresh_token",
  );
  const result = await probe(identity);
  refused(result, "remote.rate_limited");
  expect(result.document).toMatchObject({ http_status: 429 });
  expect(stack.pinnedRequestCounts(identity)).toEqual({
    tokenEndpoint: 1,
    resource: 0,
  });
  const after = await login(identity);
  assertSameTokens(after, before);
  const rateAfter = await pool.query<{ count: number }>(
    "select count from rate_limit where key = $1",
    [rateKey],
  );
  expect(rateAfter.rows).toEqual(rateBefore.rows);
  const grantsAfter = await pool.query<{ count: string }>(
    "select count(*)::text as count from oauth_refresh_token",
  );
  expect(grantsAfter.rows[0]?.count).toBe(grantsBefore.rows[0]?.count);
  expect((await stack.auditRows()).length).toBe(auditsBefore);
});
it("keeps the rotated device login after a real API 429 resource refusal", async () => {
  const identity = await stack.deviceIdentity("viewer");
  const before = await login(identity);
  await stack.pinClientAddress(identity, "10.254.0.39");
  const grant = await pool.query<{ user_id: string }>(
    "select user_id from oauth_refresh_token where token = $1",
    [createHash("sha256").update(before.refresh_token).digest("base64url")],
  );
  const userId = grant.rows[0]?.user_id;
  if (userId === undefined) throw new Error("device user missing");
  await pool.query(
    `insert into query_rate (principal_kind, principal_id, window_start, count)
     values ('person', $1, to_timestamp(floor(extract(epoch from now()) / 86400) * 86400), 1000)
     on conflict (bucket, principal_kind, principal_id, window_start) do update set count = 1000`,
    [userId],
  );
  const countsBefore = await pool.query<{ count: number }>(
    "select coalesce(sum(count), 0)::int as count from query_rate where principal_kind = 'person' and principal_id = $1",
    [userId],
  );
  await expireLocal(identity);
  refused(
    await probe(identity, { PROBE_OPERATION: "search" }),
    "remote.rate_limited",
  );
  const after = await login(identity);
  expect(after.refresh_token).not.toBe(before.refresh_token);
  expect(stack.pinnedRequestCounts(identity)).toEqual({
    tokenEndpoint: 1,
    resource: 1,
  });
  const countsAfter = await pool.query<{ count: number }>(
    "select coalesce(sum(count), 0)::int as count from query_rate where principal_kind = 'person' and principal_id = $1",
    [userId],
  );
  expect(countsAfter.rows[0]?.count).toBe(
    (countsBefore.rows[0]?.count ?? 0) + 1,
  );
});
it("keeps the selected device credential after one real API 403 without refreshing", async () => {
  const identity = await stack.deviceIdentity("viewer");
  const before = await login(identity);
  await stack.pinClientAddress(identity, "10.254.0.38");
  const auditBefore = (await stack.auditRows()).length;
  const grantsBefore = await pool.query<{ count: string }>(
    "select count(*)::text as count from oauth_refresh_token",
  );
  const result = await probe(identity, { PROBE_OPERATION: "read_audit" });
  refused(result, "remote.forbidden");
  expect(stack.pinnedRequestCounts(identity)).toEqual({
    tokenEndpoint: 0,
    resource: 1,
  });
  const after = await login(identity);
  assertSameTokens(after, before);
  const grantsAfter = await pool.query<{ count: string }>(
    "select count(*)::text as count from oauth_refresh_token",
  );
  expect(grantsAfter.rows[0]?.count).toBe(grantsBefore.rows[0]?.count);
  expect((await stack.auditRows()).length - auditBefore).toBe(1);
  const audit = (await stack.auditRows()).at(-1);
  expect(audit).toMatchObject({
    action: "read_audit",
    decision: "deny",
    status: "forbidden",
  });
});
it("ends the next request and refresh when an admin revokes a device connection", async () => {
  const identity = await stack.deviceIdentity("viewer");
  const tokens = await login(identity);
  const grant = await pool.query<{ id: string }>(
    "select 'cli_' || left(encode(sha256(convert_to(user_id || ':' || session_id, 'UTF8')), 'hex'), 32) as id from oauth_refresh_token where token = $1",
    [createHash("sha256").update(tokens.refresh_token).digest("base64url")],
  );
  const id = grant.rows[0]?.id;
  if (id === undefined) throw new Error("synthetic connection missing");
  const admin = await accessWriteIdentity(stack);
  expect(
    (
      await probe(admin, {
        PROBE_OPERATION: "revoke_connection",
        PROBE_PARAMETER: "id",
        PROBE_NAME: id,
      })
    ).document,
  ).toMatchObject({ ok: true });
  refused(await probe(identity), "remote.unauthenticated");
  await expireLocal(identity);
  refused(await probe(identity), "auth.expired");
});
