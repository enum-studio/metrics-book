import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  startCliStack,
  opsTestQuery,
  keyPair,
  oauthIdentity,
  type CliStack,
  type CliIdentity,
} from "../../test/cli/cli-stack.js";

let stack: CliStack;
let identity: CliIdentity;
beforeAll(async () => {
  stack = await startCliStack({ ops: true, queries: true });
  identity = await stack.opsIdentity(
    ["ops_reader", "viewer"],
    "service_account",
  );
}, 120_000);
afterAll(async () => {
  await stack.close();
});

it("reads ops and open data, hides restricted data, and refuses every write", async () => {
  const headers = {
    authorization: `Bearer ${String(identity.environment.MB_API_KEY)}`,
    "content-type": "application/json",
  };
  for (const path of ["/ops/doctor", "/ops/check"]) {
    expect(
      (await fetch(stack.baseUrl + "/api/v1" + path, { headers })).status,
    ).toBe(200);
  }
  for (const [dataset, status] of [
    [stack.querySales, 200],
    [stack.queryFinance, 404],
  ] as const) {
    expect(
      (
        await fetch(stack.baseUrl + "/api/v1/query", {
          method: "POST",
          headers,
          body: JSON.stringify({
            dataset,
            aql: "explore { measures { total_net_sales_excl_vat } }",
          }),
        })
      ).status,
    ).toBe(status);
  }
  const signing = await keyPair(stack);
  const { connectionId } = await oauthIdentity(stack, "viewer");
  const keys = await opsTestQuery(
    stack,
    "select id::text from service_account_api_key where account=$1 and revoked_at is null",
    [identity.account],
  );
  const key = z.object({ id: z.string() }).parse(keys.rows[0]);
  const signingKeys = await opsTestQuery(
    stack,
    "select kid from service_account_key where client_id=$1 and revoked_at is null",
    [`sa:${String(signing.account)}`],
  );
  const signingKey = z.object({ kid: z.string() }).parse(signingKeys.rows[0]);
  const realTargets: Record<string, string> = {
    "/api/v1/admin/connections/{id}": `/api/v1/admin/connections/${connectionId}`,
    "/api/v1/admin/service-accounts/{name}/api-keys": `/api/v1/admin/service-accounts/${String(identity.account)}/api-keys`,
    "/api/v1/admin/service-accounts/{name}/api-keys/{id}": `/api/v1/admin/service-accounts/${String(identity.account)}/api-keys/${key.id}`,
    "/api/v1/admin/service-accounts/{name}/keys": `/api/v1/admin/service-accounts/${String(signing.account)}/keys`,
    "/api/v1/admin/service-accounts/{name}/keys/{kid}": `/api/v1/admin/service-accounts/${String(signing.account)}/keys/${signingKey.kid}`,
  };
  const spec = z
    .object({ paths: z.record(z.string(), z.record(z.string(), z.unknown())) })
    .parse(
      JSON.parse(
        await readFile(new URL("../../openapi.json", import.meta.url), "utf8"),
      ),
    );
  for (const [path, methods] of Object.entries(spec.paths)) {
    for (const method of Object.keys(methods)) {
      if (
        !["get", "post", "put", "patch", "delete"].includes(method) ||
        (method === "get" &&
          !path.includes("/admin/") &&
          !path.includes("/jobs/")) ||
        path === "/api/v1/query"
      )
        continue;
      const target =
        realTargets[path] ??
        path
          .replace("{job}", "bench")
          .replace(/\{[^}]+\}/g, "12345678-1234-1234-1234-123456789abc");
      const response = await fetch(stack.baseUrl + target, {
        method: method.toUpperCase(),
        headers,
        ...(method === "get" ? {} : { body: "{}" }),
      });
      if (method === "post" && path === "/api/v1/page-export-render/exchange") {
        expect(response.status).toBe(401);
        expect(response.headers.get("www-authenticate")).toBe("Bearer");
        expect(await response.json()).toEqual({ error: "unauthorized" });
      } else if (
        realTargets[path] !== undefined ||
        ["/api/v1/admin/audit", "/api/v1/admin/connections"].includes(path) ||
        path.includes("/jobs/") ||
        (method === "post" && path.startsWith("/api/auth/impersonation/"))
      ) {
        expect(response.status, `${method} ${path}`).toBe(403);
      } else {
        expect([403, 404], `${method} ${path}`).toContain(response.status);
      }
    }
  }
  for (const [path, body] of [
    ["start", { person_id: "12345678-1234-1234-1234-123456789abc" }],
    ["stop", { sign_out: true }],
  ] as const) {
    expect(
      (
        await fetch(stack.baseUrl + `/api/auth/impersonation/${path}`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        })
      ).status,
      path,
    ).toBe(403);
  }
  for (const job of [
    "ops_explain",
    "ops_disk",
    "bench",
    "rollback",
    "restore_test",
  ]) {
    expect(
      (
        await fetch(stack.baseUrl + `/api/v1/ops/jobs/${job}`, {
          method: "POST",
          headers,
          body: "{}",
        })
      ).status,
    ).toBe(403);
  }
  expect(await stack.opsQueueCount()).toBe(0);
});
