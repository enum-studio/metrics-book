import { readFile } from "node:fs/promises";
import { cookiePrefixFor } from "../auth/auth.js";
import { decodeJwt, importJWK, SignJWT } from "jose";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  credentialState,
  opsWriteHeaders,
  opsWriteState,
  approveLogin,
  deviceReview,
  requestDeviceScope,
  refreshIdentity,
  exhaustOpsAllowance,
  markLegacyWriteGrant,
  expireApprovingSession,
  keyPair,
  withOpsPoolHeld,
  withOpsJobReadsHeld,
  withOpsPoolsHeld,
  withApiKeyPoolHeld,
  apiKeyPool,
  opsBrowserSession,
  withOpsTableLocked,
  opsTableLocks,
  oauthIdentity,
  revokeIdentityKey,
  startCliStack,
  type CliIdentity,
  type CliStack,
} from "../../test/cli/cli-stack.js";
import {
  opsWhoami,
  opsReport,
  opsQueriesReport,
  opsRunReport,
  opsRequest,
} from "./components.js";

let stack: CliStack;
const anyString: unknown = expect.any(String);
const loginCommand: unknown = expect.stringContaining("mb login");
const sha: unknown = expect.stringMatching(/^[0-9a-f]{40}$/);
const sqlValues: unknown = expect.objectContaining({
  compiled_sql: anyString,
  git_sha: sha,
  sql_redacted: false,
});
const sqlItem: unknown = expect.objectContaining({
  kind: "sql",
  values: sqlValues,
});
beforeAll(async () => {
  stack = await startCliStack({ ops: true, queries: true });
}, 120_000);
afterAll(async () => {
  await stack.close();
});
async function headers(identity: CliIdentity, owner = stack, write = false) {
  if (write && (await opsWriteState(identity)) !== null)
    return opsWriteHeaders(owner, identity);
  if (identity.environment.MB_API_KEY)
    return { authorization: `Bearer ${identity.environment.MB_API_KEY}` };
  const stored = await credentialState(identity);
  const parsed = z
    .object({
      logins: z.record(z.string(), z.object({ access_token: z.string() })),
    })
    .parse(stored);
  const token = parsed.logins[owner.baseUrl]?.access_token;
  if (!token) throw new Error("Fixture login is missing");
  return { authorization: `Bearer ${token}` };
}
async function queue(
  owner: CliStack,
  identity: CliIdentity,
  job = "ops_disk",
  body: unknown = job === "rollback"
    ? { expected_run_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" }
    : {},
) {
  return fetch(`${owner.baseUrl}/api/v1/ops/jobs/${job}`, {
    method: "POST",
    headers: {
      ...(await headers(identity, owner, true)),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}
it("queued disk becomes a measured result from the real Python worker", async () => {
  const identity = await stack.opsIdentity(["ops_reader"], "person");
  const queued = await queue(stack, identity);
  expect(queued.status).toBe(202);
  const request = opsRequest.parse(await queued.json());
  expect(request.status).toBe("queued");
  await stack.runOpsWorkerOnce();
  const response = await fetch(
    `${stack.baseUrl}/api/v1/ops/requests/${request.request_id}`,
    { headers: await headers(identity) },
  );
  expect(response.status).toBe(200);
  const done = opsRequest.parse(await response.json());
  expect(done.status).toBe("passed");
  expect(done.result?.items.some((item) => Number(item.values.bytes) > 0)).toBe(
    true,
  );
  const disk = await fetch(
    `${stack.baseUrl}/api/v1/ops/disk/${request.request_id}`,
    { headers: await headers(identity) },
  );
  expect(disk.status).toBe(200);
  expect(
    opsReport
      .parse(await disk.json())
      .items.some((item) => Number(item.values.bytes) > 0),
  ).toBe(true);
});
it("two ops stacks never take each others requests", async () => {
  const other = await startCliStack({ ops: true });
  try {
    const first = await stack.opsIdentity(["ops_reader"], "person");
    const second = await other.opsIdentity(["ops_reader"], "service_account");
    const queued = opsRequest.parse(await (await queue(stack, first)).json());
    await other.runOpsWorkerOnce();
    const own = await fetch(
      `${stack.baseUrl}/api/v1/ops/requests/${queued.request_id}`,
      { headers: await headers(first) },
    );
    expect(opsRequest.parse(await own.json()).status).toBe("queued");
    const foreign = await fetch(
      `${other.baseUrl}/api/v1/ops/requests/${queued.request_id}`,
      { headers: await headers(second) },
    );
    expect(foreign.status).toBe(404);
    await stack.runOpsWorkerOnce();
  } finally {
    await other.close();
  }
});
it("mounted reads enforce roles, revocation and the API audience", async () => {
  const evidence = await stack.seedOpsEvidence();
  const reader = await stack.opsIdentity(["ops_reader"], "service_account");
  const viewer = await stack.opsIdentity(["viewer"], "person");
  const wrong = await oauthIdentity(stack, "admin");
  for (const path of [
    "top",
    `runs/${evidence.run_id}`,
    `diff/${evidence.git_sha}`,
    "queries",
    "doctor",
    "whoami",
    "check",
  ]) {
    const response = await fetch(`${stack.baseUrl}/api/v1/ops/${path}`, {
      headers: await headers(reader),
    });
    expect(response.status, path).toBe(200);
    if (path === "whoami") {
      opsWhoami.parse(await response.json());
    } else {
      (path === "queries"
        ? opsQueriesReport
        : path.startsWith("runs/")
          ? opsRunReport
          : opsReport
      ).parse(await response.json());
    }
    for (const [identity, status] of [
      [viewer, 403],
      [wrong.identity, 401],
    ] as const)
      expect(
        (
          await fetch(`${stack.baseUrl}/api/v1/ops/${path}`, {
            headers: await headers(identity),
          })
        ).status,
        path,
      ).toBe(status);
  }
  await revokeIdentityKey(stack, reader);
  expect(
    (
      await fetch(`${stack.baseUrl}/api/v1/ops/top`, {
        headers: await headers(reader),
      })
    ).status,
  ).toBe(401);
});
it("every queue route requires ops:write on an admin bearer and refuses admin service accounts", async () => {
  await stack.seedOpsEvidence();
  const read = await stack.deviceIdentity("admin");
  const viewer = await stack.opsIdentity(["viewer"], "person");
  expect(
    (
      await fetch(`${stack.baseUrl}/api/v1/ops/top`, {
        headers: await headers(read),
      })
    ).status,
  ).toBe(200);
  const write = await stack.opsIdentity(["admin"], "person");
  expect(deviceReview(stack)).toContain(
    "going back to an earlier version of the published data",
  );
  const account = await stack.opsIdentity(["admin"], "service_account");
  for (const [job, body] of [
    ["ops_disk", {}],
    ["ops_explain", { target: "model:model.fixture.orders" }],
    ["bench", { scale: 1 }],
    ["rollback", { expected_run_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" }],
    ["restore_test", { backup_id: "latest" }],
  ] as const) {
    const refusal = await queue(stack, read, job, body);
    expect(refusal.status, job).toBe(403);
    expect(await refusal.json()).toMatchObject({
      error: "ops_scope_required",
      field: "scope",
      value: "metrics:read offline_access",
      suggestion: loginCommand,
    });
    expect((await queue(stack, account, job, body)).status, job).toBe(403);
    expect((await queue(stack, viewer, job, body)).status, job).toBe(403);
    const allowed = await queue(stack, write, job, body);
    expect(allowed.status, job).toBe(202);
  }
  await expireApprovingSession(stack, write);
  expect((await queue(stack, write)).status).toBe(401);
});

it("ops pool exhaustion leaves API key checks available", async () => {
  const identity = await stack.apiKey("viewer");
  await withOpsPoolHeld(stack, async () => {
    const response = await fetch(
      `${stack.baseUrl}/api/v1/datasets/${stack.sales}`,
      { headers: await headers(identity), signal: AbortSignal.timeout(1_500) },
    );
    expect(response.status).toBe(200);
  });
});
it("mounted job guards preserve documented refusals and request ids", async () => {
  const identity = await stack.opsIdentity(["admin"], "person");
  const good = {
    ...(await headers(identity, stack, true)),
    "content-type": "application/json",
  };
  for (const [extra, body, status] of [
    [{ origin: "https://foreign.invalid" }, "{}", 403],
    [
      {
        cookie: `${cookiePrefixFor(new URL(stack.baseUrl))}.session_token=synthetic`,
      },
      "{}",
      403,
    ],
    [{}, "x".repeat(1024 * 1024 + 1), 413],
    [{ authorization: "Bearer invalid" }, "{}", 401],
  ] as const) {
    const response = await fetch(`${stack.baseUrl}/api/v1/ops/jobs/ops_disk`, {
      method: "POST",
      headers: { ...good, ...extra },
      body,
    });
    expect(response.status).toBe(status);
    expect(response.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(await response.json()).toMatchObject({ error: anyString });
  }
  const long = await fetch(
    `${stack.baseUrl}/api/v1/ops/jobs/ops_disk?${"x".repeat(2049)}`,
    { method: "POST", headers: good, body: "{}" },
  );
  expect(long.status).toBe(414);
  expect(await long.json()).toEqual({ error: "uri_too_long" });
});
it("service accounts and MCP clients cannot be issued ops:write", async () => {
  const identity = await keyPair(stack);
  const jwk = z
    .looseObject({ kid: z.string() })
    .parse(
      JSON.parse(
        await readFile(identity.environment.MB_PRIVATE_KEY_FILE ?? "", "utf8"),
      ),
    );
  const client = identity.environment.MB_CLIENT_ID ?? "";
  const endpoint = `${stack.baseUrl}/api/auth/oauth2/token`;
  for (const separator of [" ", "\t"]) {
    const assertion = await new SignJWT({})
      .setProtectedHeader({ alg: "EdDSA", kid: jwk.kid })
      .setIssuer(client)
      .setSubject(client)
      .setAudience(endpoint)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime("60s")
      .sign(await importJWK(jwk, "EdDSA"));
    const response = await fetch(endpoint, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: client,
        client_assertion_type:
          "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: assertion,
        scope: ["metrics:read", "ops:write"].join(separator),
        resource: `${stack.baseUrl}/api/v1`,
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: "invalid_scope",
      error_description: "Service accounts cannot hold ops:write.",
    });
  }
  await expect(
    oauthIdentity(
      stack,
      "admin",
      `${stack.baseUrl}/api/mcp`,
      "metrics:read ops:write",
    ),
  ).rejects.toThrow("fixture HTTP status 400");
});
it("executed queries persist evidence through the assembled app", async () => {
  const identity = await stack.opsIdentity(["admin"], "person");
  const response = await fetch(`${stack.baseUrl}/api/v1/query`, {
    method: "POST",
    headers: {
      ...(await headers(identity)),
      "content-type": "application/json",
    },
    body: JSON.stringify({
      dataset: stack.querySales,
      aql: "explore { measures { total_net_sales_excl_vat } }",
      limit: 1,
    }),
  });
  expect(response.status).toBe(200);
  await response.arrayBuffer();
  const result = await fetch(`${stack.baseUrl}/api/v1/ops/queries`, {
    headers: await headers(identity),
  });
  expect(result.status).toBe(200);
  const evidence = opsQueriesReport.parse(await result.json());
  expect(evidence.items).toContainEqual(sqlItem);
});

it("write grants cannot be combined with offline access or refreshed", async () => {
  const refused = await requestDeviceScope(
    stack,
    "metrics:read offline_access ops:write",
  );
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({
    error: "invalid_scope",
    error_description: "ops:write cannot be combined with offline_access.",
  });
  const identity = await stack.opsIdentity(["admin"], "person");
  const write = await opsWriteState(identity);
  const login = z
    .object({ access_token: z.string(), refresh_token: z.never().optional() })
    .parse(write?.[stack.baseUrl]);
  expect(login.refresh_token).toBeUndefined();
  const readLogin = z
    .object({
      logins: z.record(z.string(), z.object({ refresh_token: z.string() })),
    })
    .parse(await credentialState(identity));
  expect(Boolean(readLogin.logins[stack.baseUrl]?.refresh_token)).toBe(true);
  const claims = z
    .object({ iat: z.number(), exp: z.number() })
    .parse(decodeJwt(login.access_token));
  expect(claims.exp - claims.iat).toBe(3600);
  const read = await stack.deviceIdentity("admin");
  const widened = await refreshIdentity(stack, read, "metrics:read ops:write");
  expect(widened.status).toBe(400);
  expect(await widened.json()).toMatchObject({
    error: "invalid_scope",
    error_description:
      "ops:write is available only through the CLI device flow.",
  });
  await markLegacyWriteGrant(stack, read);
  const legacy = await refreshIdentity(stack, read, "metrics:read");
  expect(legacy.status).toBe(400);
  expect(await legacy.json()).toMatchObject({
    error: "invalid_grant",
    error_description: "This grant cannot be refreshed.",
  });
});
it("the actual CLI default never asks for a write scope", async () => {
  const result = await approveLogin(stack, "admin", [
    "login",
    "--url",
    stack.baseUrl,
    "--json",
  ]);
  expect(result.exitCode).toBe(0);
  expect(deviceReview(stack)).not.toContain("going back to an earlier version");
});
it("scope-refused rollback is charged and recorded as deny", async () => {
  const read = await stack.deviceIdentity("admin");
  const response = await queue(stack, read, "rollback");
  expect(response.status).toBe(403);
  const requestId = response.headers.get("x-request-id");
  const rows = (await stack.auditRows()).filter(
    (row) =>
      row.request_id === requestId && row.status === "ops_scope_required",
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]?.decision).toBe("deny");
  expect(
    (await stack.auditRows()).filter(
      (row) => row.request_id === requestId && row.decision === "allow",
    ),
  ).toEqual([]);
  await exhaustOpsAllowance(stack, read);
  expect((await queue(stack, read, "rollback")).status).toBe(429);
});

it.each(["\t", "\n", "\v", "\f", "\u00a0", "\u3000"])(
  "device scope whitespace %j cannot combine write and offline access",
  async (separator) => {
    const response = await requestDeviceScope(
      stack,
      ["metrics:read", "ops:write", "offline_access"].join(separator),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: "invalid_scope",
      error_description: "ops:write cannot be combined with offline_access.",
    });
  },
);

it("the token hook refuses an explicit write and offline scope combination", async () => {
  const read = await stack.deviceIdentity("admin");
  const response = await refreshIdentity(
    stack,
    read,
    "metrics:read ops:write offline_access",
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: "invalid_scope",
    error_description: "ops:write cannot be combined with offline_access.",
  });
});
it("job writes and inspection remain available while every read connection is held", async () => {
  const identity = await stack.opsIdentity(["admin"], "person");
  await withOpsPoolHeld(stack, async () => {
    const response = await fetch(`${stack.baseUrl}/api/v1/ops/jobs/ops_disk`, {
      method: "POST",
      headers: {
        ...(await headers(identity, stack, true)),
        "content-type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(1500),
    });
    expect(response.status).toBe(202);
    const request = opsRequest.parse(await response.json());
    const read = await fetch(
      `${stack.baseUrl}/api/v1/ops/requests/${request.request_id}`,
      { headers: await headers(identity), signal: AbortSignal.timeout(1500) },
    );
    expect(read.status).toBe(200);
  });
});

it("request inspection cannot occupy the rollback write pool", async () => {
  const owner = await startCliStack({ ops: true });
  try {
    const identity = await owner.opsIdentity(["admin"], "person");
    const queued = await queue(owner, identity);
    expect(queued.status).toBe(202);
    const request = opsRequest.parse(await queued.json());
    await withOpsJobReadsHeld(owner, async () => {
      await expect(
        fetch(`${owner.baseUrl}/api/v1/ops/requests/${request.request_id}`, {
          headers: await headers(identity, owner),
          signal: AbortSignal.timeout(1500),
        }),
      ).rejects.toMatchObject({ name: "TimeoutError" });
      const response = await fetch(
        `${owner.baseUrl}/api/v1/ops/jobs/rollback`,
        {
          method: "POST",
          headers: {
            ...(await headers(identity, owner, true)),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            expected_run_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
          }),
          signal: AbortSignal.timeout(1500),
        },
      );
      expect(response.status).toBe(202);
      expect(opsRequest.parse(await response.json()).status).toBe("queued");
    });
  } finally {
    await owner.close();
  }
});

it("two occupied credential connections and held ops pools leave room for junk keys and valid probes", async () =>
  isolatedOps(async (stack) => {
    const identity = await stack.apiKey("viewer");
    const validHeaders = await headers(identity);
    const pool = apiKeyPool(stack);
    // The configuration docs/decisions/postgres_connections.md records.
    expect(pool.options.max).toBe(10);
    expect(pool.options.connectionTimeoutMillis).toBe(2_000);
    // Every checkout is also counted below: one statement each.
    await withOpsPoolsHeld(stack, () =>
      withApiKeyPoolHeld(
        stack,
        async () => {
          // Every checkout the race makes is one pool.query: one statement,
          // then the connection returns. A checkout held across statements or
          // awaits would make an acquire that no pool.query call accounts for.
          let checkouts = 0;
          pool.on("acquire", () => {
            checkouts += 1;
          });
          const statements = vi.spyOn(pool, "query");
          const junk = Array.from({ length: 64 }, (_, index) =>
            fetch(`${stack.baseUrl}/api/v1/datasets/${stack.sales}`, {
              headers: {
                authorization: `Bearer mb_sk_${"x".repeat(43)}`,
                "x-forwarded-for": `192.0.2.${String(index + 1)}`,
              },
            }),
          );
          const probes = await Promise.all(
            Array.from({ length: 12 }, () =>
              fetch(`${stack.baseUrl}/api/v1/datasets/${stack.sales}`, {
                headers: validHeaders,
              }),
            ),
          );
          const refused = await Promise.all(junk);
          expect(probes.map((response) => response.status)).toEqual(
            Array<number>(12).fill(200),
          );
          expect(refused.map((response) => response.status)).toEqual(
            Array<number>(64).fill(401),
          );
          await Promise.all(
            [...probes, ...refused].map((response) => response.arrayBuffer()),
          );
          // Each request makes at least three: two limiter counts and a lookup.
          expect(checkouts).toBeGreaterThanOrEqual(228);
          expect(statements.mock.calls).toHaveLength(checkouts);
        },
        2,
      ),
    );
  }));
it("an exhausted API-key pool answers unavailable without upstream details", async () =>
  isolatedOps(async (stack) => {
    const identity = await stack.apiKey("viewer");
    await withApiKeyPoolHeld(stack, async () => {
      const response = await fetch(
        `${stack.baseUrl}/api/v1/datasets/${stack.sales}`,
        { headers: await headers(identity) },
      );
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("5");
      expect(await response.json()).toEqual({
        error: "unavailable",
        message:
          "The api cannot check this credential right now. Retry in a few seconds.",
      });
    });
  }));
it("busy rollback attempts spend quota while a real rollback survives exhaustion", async () => {
  const owner = await startCliStack({ ops: true });
  try {
    const session = await opsBrowserSession(owner);
    const rollback = () =>
      fetch(`${owner.baseUrl}/api/v1/ops/jobs/rollback`, {
        method: "POST",
        headers: session.headers,
        body: JSON.stringify({
          expected_run_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        }),
      });
    await exhaustOpsAllowance(owner, session.userId);
    expect((await rollback()).status).toBe(202);
    expect((await rollback()).status).toBe(429);
    await exhaustOpsAllowance(owner, session.userId, 119);
    expect((await rollback()).status).toBe(409);
    expect((await rollback()).status).toBe(429);
    const limited = await rollback();
    expect(limited.status).toBe(429);
    expect(await opsAudit(owner, limited)).toEqual([
      { decision: "allow", status: "decided" },
      { decision: "allow", status: "rate_limited" },
    ]);
  } finally {
    await owner.close();
  }
});
async function opsAudit(owner: CliStack, response: Response) {
  return (await owner.auditRows())
    .filter((row) => row.request_id === response.headers.get("x-request-id"))
    .map(({ decision, status }) => ({ decision, status }));
}
it.each(["body", "query"])(
  "invalid rollback %s spends quota without leaving an unfinished decision",
  async (field) => {
    const owner = await startCliStack({ ops: true });
    try {
      const session = await opsBrowserSession(owner);
      const invalidRollback = () =>
        fetch(
          `${owner.baseUrl}/api/v1/ops/jobs/rollback${field === "query" ? "?unexpected=true" : ""}`,
          {
            method: "POST",
            headers: session.headers,
            body: JSON.stringify({
              expected_run_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
              ...(field === "body" ? { unexpected: true } : {}),
            }),
          },
        );
      await exhaustOpsAllowance(owner, session.userId, 119);
      const invalid = await invalidRollback();
      expect(invalid.status).toBe(400);
      expect(await opsAudit(owner, invalid)).toEqual([
        { decision: "allow", status: "decided" },
        { decision: "allow", status: "ops_invalid_input" },
      ]);
      const limited = await invalidRollback();
      expect(limited.status).toBe(429);
      expect(await opsAudit(owner, limited)).toEqual(
        field === "body"
          ? [
              { decision: "allow", status: "decided" },
              { decision: "allow", status: "rate_limited" },
            ]
          : [],
      );
    } finally {
      await owner.close();
    }
  },
);
it("a run foreign-key lock honestly refuses rollback until the lock ends", async () => {
  const owner = await startCliStack({ ops: true });
  try {
    const identity = await owner.opsIdentity(["admin"], "person");
    await withOpsTableLocked(owner, "run", async () => {
      const pending = queue(owner, identity, "rollback");
      try {
        await expect
          .poll(() => opsTableLocks(owner, "run"))
          .toContainEqual({ mode: "RowShareLock", insert: true });
      } finally {
        await pending;
      }
      const response = await pending;
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: "unavailable" });
    });
    expect((await queue(owner, identity, "rollback")).status).toBe(202);
  } finally {
    await owner.close();
  }
});
it("a run_step lock with stuck reports leaves rollback available", async () => {
  const owner = await startCliStack({ ops: true });
  try {
    const identity = await owner.opsIdentity(["admin"], "person");
    const auth = await headers(identity, owner);
    await withOpsTableLocked(owner, "run_step", async () => {
      const reads = Array.from({ length: 2 }, () =>
        fetch(`${owner.baseUrl}/api/v1/ops/top`, { headers: auth }),
      );
      await expect
        .poll(() => opsTableLocks(owner, "run_step"))
        .toContainEqual({ mode: "AccessShareLock", insert: false });
      expect((await queue(owner, identity, "rollback")).status).toBe(202);
      const responses = await Promise.all(reads);
      expect(responses.map((response) => response.status)).toEqual([503, 503]);
    });
  } finally {
    await owner.close();
  }
});

async function isolatedOps(work: (owner: CliStack) => Promise<void>) {
  const owner = await startCliStack({ ops: true });
  try {
    await work(owner);
  } finally {
    await owner.close();
  }
}
