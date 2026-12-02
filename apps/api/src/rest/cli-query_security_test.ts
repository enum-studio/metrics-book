import { channel } from "node:diagnostics_channel";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { decodeJwt } from "jose";
import {
  credentialState,
  revokeIdentityKey,
  type CliIdentity,
  startCliStack,
  withAuditBlocked,
  type CliStack,
} from "../../test/cli/cli-stack.js";

let stack: CliStack;
const AQL = "explore { measures { total_net_sales_excl_vat } }";
beforeAll(async () => {
  stack = await startCliStack({ queries: true });
}, 120_000);
afterAll(async () => {
  await stack.close();
});

const argv = (dataset: string, aql = AQL) => [
  "query",
  "--dataset",
  dataset,
  "--aql",
  aql,
  "--json",
];
async function principalOf(
  identity: CliIdentity,
): Promise<readonly [string, string]> {
  if (identity.account !== null) return ["service_account", identity.account];
  const parsed = z
    .object({
      logins: z.record(z.string(), z.object({ access_token: z.string() })),
    })
    .safeParse(await credentialState(identity));
  const token = parsed.success
    ? parsed.data.logins[stack.baseUrl]?.access_token
    : undefined;
  if (token === undefined) throw new Error("Synthetic device login is missing");
  return ["person", z.string().parse(decodeJwt(token).sub)];
}
async function auditSince(
  before: number,
  dataset: string,
  decision: string,
  statuses: string[],
  principal: readonly [string, string],
) {
  const rows = (await stack.auditRows()).slice(before);
  expect(
    rows.map((row) => [
      row.action,
      row.resource_kind,
      row.resource_id,
      row.decision,
      row.status,
      row.principal_kind,
      row.principal_id,
    ]),
  ).toEqual(
    statuses.map((status) => [
      "query",
      "dataset",
      dataset,
      decision,
      status,
      ...principal,
    ]),
  );
  if (rows.length === 2) expect(rows[0]?.request_id).toBe(rows[1]?.request_id);
}

it("queries with every real role and hides restricted profit like a missing dataset", async () => {
  const profit = "explore { measures { total_gross_profit_excl_vat } }";
  const shown = new Set<string>();
  const operations = (dataset: string, allowed: boolean) => {
    if (!allowed) return [];
    const paths = shown.has(dataset)
      ? ["/api/core.query"]
      : ["/api/core.show", "/api/core.query"];
    shown.add(dataset);
    return paths;
  };
  for (const role of [
    "viewer",
    "sales_viewer",
    "admin",
    "none",
    "service-viewer",
    "service-admin",
  ] as const) {
    const identity =
      role === "service-viewer" || role === "service-admin"
        ? await stack.apiKey(role === "service-viewer" ? "viewer" : "admin")
        : await stack.deviceIdentity(role);
    const principal = await principalOf(identity);
    let before = (await stack.auditRows()).length;
    let anfraBefore = stack.anfraRequestCount();
    const sales = await stack.run(argv(stack.querySales), identity);
    expect(stack.anfraRequestPaths().slice(anfraBefore)).toEqual(
      operations(stack.querySales, role !== "none"),
    );
    expect(sales.exitCode).toBe(role === "none" ? 1 : 0);
    await auditSince(
      before,
      stack.querySales,
      role === "none" ? "deny" : "allow",
      role === "none" ? ["dataset_not_found"] : ["decided", "ok"],
      principal,
    );
    before = (await stack.auditRows()).length;
    anfraBefore = stack.anfraRequestCount();
    const restricted = await stack.run(
      argv(stack.queryFinance, profit),
      identity,
    );
    const allowed = role === "admin" || role === "service-admin";
    expect(stack.anfraRequestPaths().slice(anfraBefore)).toEqual(
      operations(stack.queryFinance, allowed),
    );
    expect(restricted.exitCode).toBe(allowed ? 0 : 1);
    await auditSince(
      before,
      stack.queryFinance,
      allowed ? "allow" : "deny",
      allowed ? ["decided", "ok"] : ["dataset_not_found"],
      principal,
    );
    if (!allowed) {
      before = (await stack.auditRows()).length;
      const missing = await stack.run(
        argv("missing_dataset", profit),
        identity,
      );
      expect(restricted.document).toMatchObject({
        http_status: 404,
        api_error: "dataset_not_found",
      });
      expect(restricted.document?.refusals).toEqual(missing.document?.refusals);
      await auditSince(
        before,
        "missing_dataset",
        "deny",
        ["dataset_not_found"],
        principal,
      );
    }
  }
});

it("refuses engine syntax, revoked credentials and unrecordable queries", async () => {
  const identity = await stack.apiKey("viewer");
  const principal = await principalOf(identity);
  let before = (await stack.auditRows()).length;
  const syntax = await stack.run(
    argv(stack.querySales, "this is not valid AQL"),
    identity,
  );
  expect(syntax.exitCode).toBe(1);
  expect(syntax.document).toMatchObject({
    http_status: 400,
    api_error: "invalid_query",
  });
  await auditSince(
    before,
    stack.querySales,
    "allow",
    ["decided", "invalid_query"],
    principal,
  );
  before = (await stack.auditRows()).length;
  const anfraBefore = stack.anfraRequestCount();
  const blocked = await withAuditBlocked(stack, () =>
    stack.run(argv(stack.querySales), identity),
  );
  expect(stack.anfraRequestCount()).toBe(anfraBefore);
  expect(blocked.exitCode).toBe(1);
  expect(blocked.document).toMatchObject({ http_status: 503 });
  await auditSince(before, stack.querySales, "allow", [], principal);
  await revokeIdentityKey(stack, identity);
  const revoked = await stack.run(argv(stack.querySales), identity);
  expect(stack.anfraRequestCount()).toBe(anfraBefore);
  expect(revoked.exitCode).toBe(1);
  expect(revoked.document).toMatchObject({
    http_status: 401,
    refusals: [{ code: "remote.unauthenticated" }],
  });
  await auditSince(before, stack.querySales, "allow", [], principal);
  const absent = await stack.run(argv(stack.querySales));
  expect(stack.anfraRequestCount()).toBe(anfraBefore);
  expect(absent.document).toMatchObject({
    refusals: [{ code: "auth.missing" }],
  });
  const noCredential = await fetch(`${stack.baseUrl}/api/v1/query`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ dataset: stack.querySales, aql: AQL }),
  });
  expect(stack.anfraRequestCount()).toBe(anfraBefore);
  expect(noCredential.status).toBe(401);
  await auditSince(before, stack.querySales, "allow", [], principal);
});

it("keeps explicit file and inline AQL equivalent and applies both row limit boundaries", async () => {
  const identity = await stack.deviceIdentity("viewer");
  const principal = await principalOf(identity);
  const path = join(identity.home, "query.aql");
  await writeFile(path, AQL, "utf8");
  const inline = await stack.run(argv(stack.querySales), identity);
  const hashes = new Set<string>();
  for (const limit of [undefined, 1, 50_000]) {
    const before = (await stack.auditRows()).length;
    const file = await stack.run(
      [
        "query",
        "--dataset",
        stack.querySales,
        "--file",
        path,
        ...(limit === undefined ? [] : ["--limit", String(limit)]),
        "--json",
      ],
      identity,
    );
    expect(
      file.document,
      `limit=${String(limit)} ${JSON.stringify(file.document)}`,
    ).toMatchObject({ ok: true });
    expect(file.exitCode).toBe(0);
    hashes.add(
      z.object({ sql_hash: z.string() }).parse(file.document?.data).sql_hash,
    );
    const answer = z
      .object({
        result: z.object({ records: z.array(z.array(z.string())) }),
        total_rows: z.number(),
        has_more: z.boolean(),
        next_cursor: z.string().nullable(),
        csv_url: z.string().optional(),
      })
      .parse(file.document?.data);
    expect(answer.result.records.length).toBeLessThanOrEqual(limit ?? 100);
    if (limit === 1) expect(answer.result.records).toHaveLength(1);
    // This aggregate reaches the cap only at one row, proving the limit reached the engine.
    expect(answer.has_more).toBe(limit === 1);
    const nextLink = answer.next_cursor ?? answer.csv_url ?? null;
    if (answer.total_rows > answer.result.records.length)
      expect(nextLink).toEqual(expect.any(String));
    else expect(nextLink).toBeNull();
    const fields = z.object({
      result: z.unknown(),
      columns: z.unknown(),
      link: z.string().nullable(),
    });
    expect(fields.parse(file.document?.data)).toEqual(
      fields.parse(inline.document?.data),
    );
    if (limit === undefined)
      expect(
        z.object({ sql_hash: z.string() }).parse(file.document?.data),
      ).toEqual(
        z.object({ sql_hash: z.string() }).parse(inline.document?.data),
      );
    await auditSince(
      before,
      stack.querySales,
      "allow",
      ["decided", "ok"],
      principal,
    );
  }
  // The answer is streamed into the result store and paged from it, so the compiled SQL stays the same.
  expect(hashes.size).toBe(1);
  const dimension = await stack.run(
    argv(
      stack.querySales,
      "explore { dimensions { fct_orders_base__order_lines.order_line_id } }",
    ),
    identity,
  );
  const paged = z
    .object({
      total_rows: z.number(),
      next_cursor: z.string().nullable(),
      result: z.object({ records: z.array(z.unknown()) }),
    })
    .parse(dimension.document?.data);
  expect(paged.total_rows).toBeGreaterThan(paged.result.records.length);
  expect(paged.next_cursor).toEqual(expect.any(String));
  const text = await stack.run(
    ["query", "--dataset", stack.querySales, "--file", path],
    identity,
  );
  expect(text.exitCode).toBe(0);
  expect(text.stdout).toContain("total_net_sales_excl_vat");
  expect(text.stdout).toContain("sql_hash:");
});

it("query_uses_cerbos_and_audits_the_real_anfra_answer", async () => {
  const identity = await stack.apiKey("viewer");
  const principal = await principalOf(identity);
  const before = (await stack.auditRows()).length;
  const result = await stack.run(
    [...argv(stack.querySales), "--limit", "2"],
    identity,
  );
  expect(result.exitCode).toBe(0);
  expect(result.document).toMatchObject({ command: "query", ok: true });
  const answer = z
    .object({
      sql_hash: z.string().regex(/^[a-f0-9]{64}$/),
      columns: z.array(
        z.object({ fieldName: z.string(), isMeasure: z.boolean() }),
      ),
      result: z.object({
        fields: z.array(z.string()),
        records: z.array(z.array(z.string())),
      }),
    })
    .parse(result.document?.data);
  expect(answer.result.records).toHaveLength(1);
  expect(answer.result.records[0]?.[0]).toMatch(/^\d+\.\d+$/);
  // anfra 0.24.0 describes a bare dataset metric as a measure.
  expect(answer.columns[0]).toMatchObject({
    fieldName: "total_net_sales_excl_vat",
    isMeasure: true,
  });
  expect(answer.result.fields).toHaveLength(1);
  expect(result.document?.data).not.toHaveProperty("sql");
  const rows = (await stack.auditRows()).slice(before);
  await auditSince(
    before,
    stack.querySales,
    "allow",
    ["decided", "ok"],
    principal,
  );
  expect(rows[1]).toMatchObject({ sql_hash: answer.sql_hash, rows: 1 });
});

it("rejects audit tuples with either the wrong principal kind or id", async () => {
  const identity = await stack.deviceIdentity("viewer");
  const principal = await principalOf(identity);
  const before = (await stack.auditRows()).length;
  expect((await stack.run(argv(stack.querySales), identity)).exitCode).toBe(0);
  for (const wrong of [
    ["service_account", principal[1]],
    [principal[0], "wrong_principal"],
  ] as const)
    await expect(
      auditSince(before, stack.querySales, "allow", ["decided", "ok"], wrong),
    ).rejects.toThrow();
  await auditSince(
    before,
    stack.querySales,
    "allow",
    ["decided", "ok"],
    principal,
  );
});

it("counts every anfra request attempt including aborted non-query operations", async () => {
  const origin = stack.anfraOrigin;
  const before = stack.anfraRequestCount();
  const version = await fetch(`${origin}/api/core.version`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  expect(version.status).toBe(200);
  await version.arrayBuffer();
  expect(stack.anfraRequestCount() - before).toBe(1);
  const controller = new AbortController();
  const attempted = Promise.withResolvers<undefined>();
  const created = channel("undici:request:create");
  const observeAttempt = (message: unknown) => {
    const request = z
      .object({ request: z.object({ origin: z.string(), path: z.string() }) })
      .parse(message).request;
    if (request.origin === origin && request.path === "/api/core.status")
      attempted.resolve(undefined);
  };
  created.subscribe(observeAttempt);
  try {
    const pending = fetch(`${origin}/api/core.status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: controller.signal,
    });
    await attempted.promise;
    controller.abort();
    await expect(pending).rejects.toThrow();
  } finally {
    created.unsubscribe(observeAttempt);
  }
  expect(stack.anfraRequestCount() - before).toBe(2);
  await (await fetch(`${stack.baseUrl}/health`)).arrayBuffer();
  expect(stack.anfraRequestCount() - before).toBe(2);
});

it("delivers an unapplied filter warning through the real CLI", async () => {
  const identity = await stack.apiKey("admin");
  const field = "fct_orders_base__returns.return_reason";
  const metric = "total_gross_profit_excl_vat";
  for (let attempt = 0; attempt < 8; attempt++) {
    const reply = await stack.run(
      argv(
        stack.queryFinance,
        `explore { measures { ${metric} } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-08-01, ${field} == 'size_too_small' } }`,
      ),
      identity,
    );
    expect(reply.exitCode).toBe(0);
    const answer = z
      .object({
        warnings: z.array(
          z.object({
            code: z.string(),
            field: z.string().optional(),
            metric: z.string().optional(),
          }),
        ),
        result: z.object({ records: z.array(z.array(z.unknown())) }),
      })
      .parse(reply.document?.data);
    if (answer.warnings.some((w) => w.code === "warnings_incomplete")) continue;
    expect(Number(answer.result.records[0]?.[0])).toBeCloseTo(21320.8563, 5);
    expect(answer.warnings).toContainEqual({
      code: "filter_not_applied",
      field,
      metric,
    });
    return;
  }
  throw new Error("CLI warning decisions did not settle within eight calls");
}, 240_000);
