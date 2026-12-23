import { expect, it } from "vitest";
import { z } from "zod";
import { generateOpenApiDocument } from "../../scripts/openapi.js";
import {
  API,
  authorizer,
  BASE,
  body,
  build,
  declaration,
  from,
  pool,
  signIn,
} from "../../test/service-account.js";
import { logger } from "../../test/log-sink.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { createAccessManagement } from "../services/access-management.js";
import { createAlertEditors } from "../services/alert-editors.js";
import { createMetricOwners } from "../services/metric-owners.js";
import { createTeamCuration } from "../services/team-curation.js";
import { createWarehouseResources } from "../services/warehouse-resources.js";
import { ACCESS_WRITE_SCOPE, DATA_SCOPE } from "./scopes.js";

// The approval page tells an ordinary sign-in from one that may change access
// by what the contract lists (grants_security_test.ts). So the contract has to
// be right: an admin's ordinary sign-in is refused, for the scope it lacks, on
// every operation the contract keeps for access:write. An operation the api
// opens to reading alone would stand under the wrong heading, and fails here.
it("refuses an admin's ordinary sign-in on every operation kept for access:write, for that scope", async () => {
  const account = declaration({ credential_kinds: ["key_pair", "api_key"] });
  const deps = { pool, authorizer, baseUrl: new URL(BASE), logger };
  const catalog = { names: () => [], attributes: () => Promise.resolve(null) };
  const built = build([account], {}, undefined, {
    accessManagement: createAccessManagement(deps),
    alertEditors: createAlertEditors({ ...deps, teams: [] }),
    metricOwners: createMetricOwners({ ...deps, catalog }),
    // The refusal comes before any of its other dependencies.
    teamCuration: createTeamCuration({
      ...deps,
      catalog,
      teams: [],
    } as unknown as Parameters<typeof createTeamCuration>[0]),
    warehouseResources: createWarehouseResources({
      ...deps,
      warehouse: "duckdb",
      audit: signInAudit,
    }),
  });
  await built.sync();
  const cookie = await signIn(built, ["admin"]);
  const form = (values: Record<string, string>) => ({
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(values).toString(),
  });
  const device = await body(
    await from(
      built.app,
      "/api/auth/device/code",
      form({ client_id: "mb-cli", resource: API, scope: DATA_SCOPE }),
    ),
  );
  const user_code = z.string().parse(device.user_code);
  const steps: Record<string, string>[] = [
    { user_code },
    { user_code, decision: "approve" },
  ];
  for (const fields of steps) {
    const posted = form(fields);
    const answered = await from(built.app, "/device", {
      ...posted,
      headers: { ...posted.headers, cookie, origin: BASE },
    });
    expect(answered.status).toBe(200);
  }
  const token = await body(
    await from(
      built.app,
      "/api/auth/oauth2/token",
      form({
        client_id: "mb-cli",
        resource: API,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: z.string().parse(device.device_code),
      }),
    ),
  );
  const authorization = `Bearer ${z.string().parse(token.access_token)}`;

  const { paths } = await generateOpenApiDocument();
  const answers: Record<string, unknown> = {};
  for (const [path, item] of Object.entries(paths))
    for (const [method, value] of Object.entries(
      item as Record<string, unknown>,
    )) {
      const operation = value as {
        operationId?: string;
        security?: Record<string, string[]>[];
      };
      const kept = operation.security?.some((each) =>
        each.cliToken?.includes(ACCESS_WRITE_SCOPE),
      );
      if (operation.operationId === undefined || kept !== true) continue;
      const response = await from(
        built.app,
        `${BASE}${path.replaceAll(/\{\w+\}/g, account.name)}`,
        {
          method: method.toUpperCase(),
          headers: {
            authorization,
            origin: BASE,
            "content-type": "application/json",
          },
          ...(method === "get" || method === "delete" ? {} : { body: "{}" }),
        },
      );
      const text = await response.text();
      answers[operation.operationId] =
        `${String(response.status)} ${/"error":"([^"]+)"/.exec(text)?.[1] ?? text}`;
    }
  expect(Object.keys(answers).length).toBeGreaterThan(14);
  expect(answers).toEqual(
    Object.fromEntries(
      Object.keys(answers).map((id) => [id, "403 access.scope_required"]),
    ),
  );
});
