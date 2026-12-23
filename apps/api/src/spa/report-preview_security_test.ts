import { DEFAULT_UI } from "../services/ui.js";
import { grantAccess } from "../../test/database-grants.js";
import { createAnonymousLimits } from "../http/anonymous-limits.js";
import { join } from "node:path";
import pg from "pg";
import { warmAnfraFixture } from "../../test/anfra-fixture.js";
import { roleUrl } from "../../test/database.js";
import { createAuditLog } from "../audit/audit-log.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import { createQueryService } from "../services/query.js";
import { createQueryResultStore } from "../services/query-results-store.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  API,
  authorizer,
  signIn,
  MCP,
  apiKeys,
  body,
  enrolled,
  from,
  migrator,
  pool,
} from "../../test/service-account.js";
import { connect, forge } from "../../test/mcp-harness.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import { DEFAULT_BRAND } from "../brand/load.js";
import { navFramePolicy } from "./nav-frame.js";
import { SVG_POLICY } from "./spa.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { isPublic } from "../http/public-paths.js";
import { CONTENT_SECURITY_POLICY } from "../http/security-headers.js";
import { ensureSigningKey } from "../http/signing-key.js";
import { writeProjectCatalog } from "../../test/project-catalog.js";
import { addRecordWriter } from "../../test/records.js";
import { createPageExportRender } from "../auth/page-export-render.js";
import { z } from "zod";

let fixture: Awaited<ReturnType<typeof warmAnfraFixture>>;
beforeAll(async () => {
  fixture = await warmAnfraFixture();
}, 300_000);
afterAll(() => {
  fixture.close();
});

const paths = [
  "/page-preview?path=overview&theme=light",
  "/kit-preview?theme=light",
  "/page-preview/assets/page-12345678.js",
  "/app-preview",
  "/app-preview/assets/index-12345678.js",
  "/app-preview/nav-frame",
  "/report-preview",
  "/report-preview-frame",
  "/report-preview/assets/preview-12345678.js",
];
let world: Awaited<ReturnType<typeof enrolled>>;
let app: ReturnType<typeof createApp>;
let openApp: ReturnType<typeof createApp>;
let token: string;
let apiKey: string;
let personToken: string;
const entry = "<!doctype html><title>Preview</title>";

beforeAll(async () => {
  world = await enrolled({
    name: "report_preview",
    roles: ["viewer", "admin"],
    credential_kinds: ["key_pair", "api_key"],
  });
  await ensureSigningKey(world.built.auth);
  const deps = {
    auth: world.built.auth,
    pool,
    logger,
    gitSha: "preview-test",
    apiKeys: apiKeyRuntime(pool),
    spa: {
      index: new TextEncoder().encode(entry),
      assets: new Map([
        [
          "index-12345678.js",
          {
            body: new TextEncoder().encode("export {};"),
            type: "text/javascript",
          },
        ],
        [
          "mark-12345678.svg",
          {
            body: new TextEncoder().encode("<svg/>"),
            type: "image/svg+xml",
          },
        ],
      ]),
    },
    pagePreview: {
      index: new TextEncoder().encode(entry),
      assets: new Map([
        [
          "page-12345678.js",
          {
            body: new TextEncoder().encode("export {};"),
            type: "text/javascript",
          },
        ],
      ]),
    },
    reportPreview: {
      index: new TextEncoder().encode(entry),
      assets: new Map([
        [
          "preview-12345678.js",
          {
            body: new TextEncoder().encode("export {};"),
            type: "text/javascript",
          },
        ],
      ]),
    },
  };
  app = createApp(deps);
  openApp = createApp({
    ...deps,
    auth: {
      ...world.built.auth,
      anonymous: { version: 1, roles: ["viewer"] },
      anonymousLimits: createAnonymousLimits(undefined, () =>
        Promise.resolve({ bavail: 500, blocks: 1000 }),
      ),
    },
  });
  const made = await apiKeys(world.built, world.cookie, world.name, "POST", {});
  expect(made.status).toBe(201);
  apiKey = String((await body(made)).key);
  const person = await connect();
  world.built.access.assignments.push(person.rule);
  await grantAccess(world.built.access.assignments);
  personToken = await forge(person, { aud: API });
  expect(
    (
      await from(world.built.rest, "/api/v1/whoami", {
        headers: { authorization: `Bearer ${personToken}` },
      })
    ).status,
  ).toBe(200);
  token = String(
    (
      await body(
        await world.token(undefined, {
          resource: API,
          scope: "metrics:read session:role:viewer",
        }),
      )
    ).access_token,
  );
});

afterAll(async () => {
  await migrator.query(
    "delete from service_account_api_key where account='report_preview'",
  );
  await migrator.query(
    "delete from service_account where name='report_preview'",
  );
  await migrator.query(
    "delete from oauth_client where client_id='sa:report_preview'",
  );
});

it("keeps all preview routes private and outside people's screens", () => {
  for (const path of paths) expect(isPublic(path), path).toBe(false);
});

it.each(paths)("keeps %s private on an open instance", async (path) => {
  expect((await from(openApp, path)).status).toBe(401);
  expect(
    (
      await from(openApp, path, {
        headers: { authorization: "Bearer junk" },
      })
    ).status,
  ).toBe(401);
  expect(
    (
      await from(openApp, path, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).status,
  ).toBe(200);
});

it("never opens a person's screens, assets or frame with the preview token", async () => {
  // mb shell preview reads the same static files at /app-preview instead.
  for (const path of ["/", "/assets/index-12345678.js", "/nav-frame"])
    expect(
      (await from(app, path, { headers: { authorization: `Bearer ${token}` } }))
        .status,
      path,
    ).toBe(401);
});

it("sends an SVG of the app's build sandboxed, as the app's own route does", async () => {
  const response = await from(app, "/app-preview/assets/mark-12345678.svg", {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("image/svg+xml");
  expect(response.headers.get("content-security-policy")).toContain(SVG_POLICY);
  const script = await from(app, "/app-preview/assets/index-12345678.js", {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(script.headers.get("content-security-policy")).not.toContain(
    SVG_POLICY,
  );
});

it("never uses the preview token as an anonymous screen credential", async () => {
  expect(
    (
      await from(openApp, "/report-frame", {
        headers: { authorization: `Bearer ${token}` },
      })
    ).status,
  ).toBe(401);
});

it.each(paths)(
  "opens %s only with the live narrowed preview token",
  async (path) => {
    const response = await from(app, path, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    if (path === "/report-preview-frame") {
      expect(response.headers.get("content-security-policy")).toBe(
        "default-src 'none'; script-src https://cdnjs.cloudflare.com https://cdn.jsdelivr.net 'unsafe-inline' 'unsafe-eval'; style-src https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://fonts.googleapis.com 'unsafe-inline'; font-src http://localhost:3000/brand/fonts/ https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://fonts.gstatic.com data:; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; img-src data: blob:; connect-src data: blob:; frame-src 'none'",
      );
      expect(response.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      expect(await response.text()).toBe(
        "<!doctype html><title>Report</title>",
      );
    } else if (path === "/app-preview/nav-frame") {
      // The document and policy a person's own navigation frame gets.
      expect(response.headers.get("content-security-policy")).toBe(
        navFramePolicy(new URL("http://localhost:3000"), DEFAULT_BRAND),
      );
      expect(response.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      expect(await response.text()).toBe(
        "<!doctype html><title>Navigation</title>",
      );
    } else {
      expect(response.headers.get("content-security-policy")).toBe(
        CONTENT_SECURITY_POLICY,
      );
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(await response.text()).toBe(
        path.startsWith("/page-preview?") ||
          path.startsWith("/kit-preview?") ||
          path === "/app-preview" ||
          path === "/report-preview"
          ? entry
          : "export {};",
      );
    }
  },
);

it.each(paths)(
  "refuses every other credential on %s without a session fallback",
  async (path) => {
    const other = await enrolled();
    world.built.access.serviceAccounts.set(other.name, other.declared);
    const otherToken = String((await body(await other.token())).access_token);
    const unnarrowed = String((await body(await world.token())).access_token);
    const mcp = String(
      (
        await body(
          await world.token(undefined, {
            resource: MCP,
            scope: "metrics:read session:role:viewer",
          }),
        )
      ).access_token,
    );

    const signed = {
      header: decodeProtectedHeader(token),
      claims: decodeJwt(token),
    };
    const expired = await forge(signed, {
      exp: Math.floor(Date.now() / 1000) - 60,
    });
    const twoRoles = await forge(signed, { sa_role: ["viewer", "admin"] });
    for (const [label, headers, status] of [
      ["none", {}, 401],
      ["cookie", { cookie: world.cookie }, 401],
      ["api key", { authorization: `Bearer ${apiKey}` }, 403],
      ["person bearer", { authorization: `Bearer ${personToken}` }, 403],
      ["mcp", { authorization: `Bearer ${mcp}` }, 401],
      ["otherToken", { authorization: `Bearer ${otherToken}` }, 403],
      ["unnarrowed", { authorization: `Bearer ${unnarrowed}` }, 403],
      ["expired", { authorization: `Bearer ${expired}` }, 401],
      ["twoRoles", { authorization: `Bearer ${twoRoles}` }, 401],
      [
        "junk beside cookie",
        { cookie: world.cookie, authorization: "Bearer junk" },
        401,
      ],
    ] as const) {
      const response = await from(app, path, { headers });
      expect(response.status, label).toBe(status);
      expect(response.headers.get("cache-control"), label).toBe("no-store");
      expect(response.headers.get("location")).toBeNull();
      expect(await response.text()).not.toContain("<!doctype");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
    }
  },
);

it("refuses a live page export token on /kit-preview and /app-preview", async () => {
  // The kit sheet is the preview account's alone: an export's bearer reaches
  // only its page preview and the report frame (threat model, design kit).
  const writer = await addRecordWriter(migrator);
  const id = (
    await migrator.query<{ id: string }>(
      `insert into page_export(page,format,filters,theme,requested_by,connection,datasets,required_filters)
       values ('overview','pdf','{}'::jsonb,'light',$1,$2::jsonb,array[]::text[],$3::jsonb) returning id`,
      [
        writer.id,
        JSON.stringify({ kind: "session", id: writer.session }),
        JSON.stringify([
          {
            catalog_datasets: [],
            query_datasets: [],
            alert_sources: {},
            record_sources: {},
            reference_date: "2026-12-01",
          },
        ]),
      ],
    )
  ).rows[0]?.id;
  try {
    const grant = z
      .object({ grant: z.string() })
      .parse(
        (
          await migrator.query<{ grant: unknown }>(
            "select public.page_export_claim($1) as grant",
            [id],
          )
        ).rows[0]?.grant,
      ).grant;
    const { access_token } = await createPageExportRender(
      world.built.auth,
    ).exchange(grant);
    expect(access_token).toMatch(/^mb_pr_[a-f0-9]{64}$/u);
    for (const target of [app, openApp])
      for (const path of [
        "/kit-preview?theme=light",
        "/app-preview",
        "/app-preview/assets/index-12345678.js",
        "/app-preview/nav-frame",
      ]) {
        const response = await from(target, path, {
          headers: { authorization: `Bearer ${access_token}` },
        });
        expect(response.status, path).toBe(401);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get("location")).toBeNull();
        const text = await response.text();
        expect(text).not.toContain("<!doctype");
        expect(text).not.toContain("export {};");
      }
  } finally {
    await migrator.query("delete from page_export where id=$1", [id]);
  }
});

it("queries as the preview account and one role in audit_event and refuses the same dataset as a person", async () => {
  const directory = join(
    process.cwd(),
    "../../.metrics_book/state/i-6diz/audit-catalog",
  );
  writeProjectCatalog(
    directory,
    {
      datasets: [
        {
          name: "ecommerce_sales",
          tags: ["domain:sales"],
          template: "ecommerce@1",
        },
        {
          name: "restricted_finance",
          tags: ["domain:finance"],
          template: null,
        },
      ],
    },
    ["finance"],
  );
  const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
  try {
    const target = createApp({
      auth: world.built.auth,
      pool,
      logger,
      gitSha: "preview-test",
      reportPreview: {
        index: new TextEncoder().encode(entry),
        assets: new Map(),
      },
      queries: createQueryService({
        ui: DEFAULT_UI,
        pool,
        logger,
        catalog: loadDatasetCatalog(directory),
        authorizer,
        audit: createAuditLog(auditPool, pool),
        engine: fixture.engine,
        limiter: createRateLimiter(pool),
        results: createQueryResultStore(pool),
        publicBaseUrl: world.built.auth.baseUrl,
      }),
    });
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };
    expect((await from(target, "/report-preview", { headers })).status).toBe(
      200,
    );
    const before = await migrator.query<{ id: string }>(
      "select coalesce(max(id),0)::text as id from audit_event",
    );
    const response = await from(target, "/api/v1/query", {
      method: "POST",
      headers,
      body: JSON.stringify({
        dataset: "ecommerce_sales",
        aql: "explore { measures { total_net_sales_excl_vat } }",
      }),
    });
    expect(response.status).toBe(200);
    const audit = await migrator.query(
      "select principal_kind, principal_id, roles from audit_event where id > $1 and principal_id='report_preview' and action='query' order by id",
      [before.rows[0]?.id],
    );
    expect(audit.rows).toEqual([
      {
        principal_kind: "service_account",
        principal_id: "report_preview",
        roles: ["viewer"],
      },
      {
        principal_kind: "service_account",
        principal_id: "report_preview",
        roles: ["viewer"],
      },
    ]);
    const cookie = await signIn(world.built, ["viewer"]);
    const payload = JSON.stringify({
      dataset: "restricted_finance",
      aql: "explore {}",
    });
    const denied = await from(target, "/api/v1/query", {
      method: "POST",
      headers,
      body: payload,
    });
    const person = await from(target, "/api/v1/query", {
      method: "POST",
      headers: {
        cookie,
        origin: "http://localhost:3000",
        "content-type": "application/json",
      },
      body: payload,
    });
    expect(denied.status).toBe(404);
    expect(person.status).toBe(404);
    expect(await denied.json()).toEqual(await person.json());
  } finally {
    await auditPool.end();
  }
}, 120_000);

it("refuses an unnarrowed singleton role, removed declaration, revoked key and expired key on every route", async () => {
  const declared = world.declared;
  world.built.access.serviceAccounts.set(world.name, {
    ...declared,
    roles: ["viewer"],
  });
  const singleton = String((await body(await world.token())).access_token);
  for (const path of paths)
    expect(
      (
        await from(app, path, {
          headers: { authorization: `Bearer ${singleton}` },
        })
      ).status,
    ).toBe(403);
  world.built.access.serviceAccounts.delete(world.name);
  for (const path of paths)
    expect(
      (await from(app, path, { headers: { authorization: `Bearer ${token}` } }))
        .status,
    ).toBe(401);
  world.built.access.serviceAccounts.set(world.name, declared);
  await migrator.query(
    "update service_account_key set created_at=now()-interval '91 days' where client_id='sa:report_preview'",
  );
  for (const path of paths)
    expect(
      (await from(app, path, { headers: { authorization: `Bearer ${token}` } }))
        .status,
    ).toBe(401);
  await migrator.query(
    "update service_account_key set revoked_at=now() where client_id='sa:report_preview'",
  );
  for (const path of paths)
    expect(
      (await from(app, path, { headers: { authorization: `Bearer ${token}` } }))
        .status,
    ).toBe(401);
});

it.each(paths)(
  "refuses an equally narrowed other account on %s",
  async (path) => {
    const other = await enrolled();
    world.built.access.serviceAccounts.set(other.name, other.declared);
    const narrowed = String(
      (
        await body(
          await other.token(undefined, {
            resource: API,
            scope: "metrics:read session:role:viewer",
          }),
        )
      ).access_token,
    );
    expect(
      (
        await from(app, path, {
          headers: { authorization: `Bearer ${narrowed}` },
        })
      ).status,
    ).toBe(403);
  },
);
it.each(paths)("refuses a one-role preview API key on %s", async (path) => {
  const roles = world.declared.roles;
  world.declared.roles = ["viewer"];
  try {
    expect(
      (
        await from(app, path, {
          headers: { authorization: `Bearer ${apiKey}` },
        })
      ).status,
    ).toBe(403);
  } finally {
    world.declared.roles = roles;
  }
});
