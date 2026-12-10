import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Ajv2020, type AnySchema } from "ajv/dist/2020.js";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { answer } from "../admin/routes.js";
import {
  createApp,
  MAX_BODY_BYTES,
  MAX_URL_LENGTH,
  type AppEnv,
} from "../app.js";
import { ServiceError } from "../services/service-error.js";
import { createAuthenticate, resourcesFor } from "../auth/authenticate.js";
import { opsReadRoutes } from "../ops/read-routes.js";
import { BASE, build, signIn } from "../../test/service-account.js";
import {
  contractDependencies,
  generateOpenApiDocument,
  openApiApp,
  serializeOpenApiDocument,
} from "../../scripts/openapi.js";

const documentPath = resolve(import.meta.dirname, "../../openapi.json");
const normalizedPath = (path: string) =>
  path
    .replace(/:csv_id\{[^}]+\}/gu, "{id}.csv")
    .replace(/:download_token\{[^}]+\}/gu, "{token}.csv")
    .replace(/:([\w]+)(?:\{[^}]+\})?/gu, "{$1}");

describe("generated OpenAPI document", () => {
  it("describes browser impersonation requests and validates real refusals", async () => {
    const document = await generateOpenApiDocument();
    const session = build([]);
    const cookie = await signIn(session, ["admin"]);
    const app = createApp({
      ...contractDependencies,
      auth: session.auth,
      pool: session.auth.pool,
    });
    const ajv = new Ajv2020({ strict: false });
    ajv.addSchema({
      $id: "https://openapi.invalid/document.json",
      components: document.components,
    });
    for (const [action, method] of [
      ["start", "post"],
      ["stop", "post"],
      ["context", "get"],
    ] as const) {
      const path = `/api/auth/impersonation/${action}`;
      const operation = document.paths[path]?.[method];
      expect(operation?.security).toEqual([{ sessionCookie: [] }]);
      expect(operation?.description).toContain("Authorization");
      expect(operation?.responses).toHaveProperty("503");
      if (action === "start")
        expect(operation?.requestBody).toMatchObject({ required: true });
      if (action === "stop")
        expect(operation?.requestBody).toMatchObject({ required: false });
      for (const [headers, body, status] of [
        [
          { cookie, origin: BASE, authorization: "Bearer refused" },
          action === "start" ? { person_id: "missing" } : {},
          403,
        ],
        [
          { cookie, origin: BASE },
          {},
          action === "start" ? 400 : action === "stop" ? 401 : 200,
        ],
        ...(method === "post"
          ? [[{ cookie, origin: "https://attacker.invalid" }, {}, 403] as const]
          : []),
      ] as const) {
        const response = await app.request(`${BASE}${path}`, {
          method: method.toUpperCase(),
          headers: { ...headers, "content-type": "application/json" },
          ...(method === "post" ? { body: JSON.stringify(body) } : {}),
        });
        expect(response.status).toBe(status);
        const documented = operation?.responses[String(status)];
        if (!documented || "$ref" in documented)
          throw new Error("Missing response contract");
        const text = await response.text();
        if (status === 401 || "authorization" in headers) {
          expect(text).toBe("");
          expect(documented.content).toHaveProperty("application/json");
          continue;
        }
        const schema = documented.content?.["application/json"]?.schema;
        const validate = ajv.compile(
          withAbsoluteReferences(schema) as AnySchema,
        );
        expect(
          validate(JSON.parse(text)),
          ajv.errorsText(validate.errors),
        ).toBe(true);
      }
    }
  });
  it("documents report previews as PNG with a required light or dark theme", async () => {
    const document = await generateOpenApiDocument();
    const preview = document.paths["/api/v1/reports/{path}/preview"]?.get;
    expect(preview?.operationId).toBe("get_report_preview");
    expect(preview?.responses["200"]).toHaveProperty("content.image/png");
    expect(preview?.responses["200"]).not.toHaveProperty(
      "content.application/json",
    );
    const parameters = z
      .array(
        z.object({
          name: z.string(),
          required: z.boolean(),
          schema: z.unknown(),
        }),
      )
      .parse(preview?.parameters);
    expect(
      parameters.find((parameter) => parameter.name === "theme"),
    ).toMatchObject({ required: true, schema: { enum: ["light", "dark"] } });
  });
  it("documents theme's database choices and required input without a second runtime validator", async () => {
    const document = await generateOpenApiDocument();
    const schema = document.paths["/api/v1/me/preferences"]?.put?.requestBody;
    expect(schema).toMatchObject({
      required: true,
      content: {
        "application/json": {
          schema: {
            required: ["theme"],
            properties: { theme: { enum: ["system", "light", "dark"] } },
          },
        },
      },
    });
  });
  it("documents result pages and CSV downloads as separate operations", async () => {
    const document = await generateOpenApiDocument();
    const page = document.paths["/api/v1/query-results/{id}"]?.get;
    const csv = document.paths["/api/v1/query-results/{id}.csv"]?.get;
    expect(page?.operationId).toBe("read_query_result");
    expect(csv?.operationId).toBe("download_query_result");
    expect(page?.responses["200"]).toHaveProperty("content.application/json");
    expect(csv?.responses["200"]).toHaveProperty("content.text/csv");
    expect(csv?.responses["200"]).not.toHaveProperty(
      "content.application/json",
    );
  });
  it("matches the checked-in document", async () => {
    const generated = await serializeOpenApiDocument();
    const checkedIn = await readFile(documentPath, "utf8");
    expect(
      generated,
      "Run pnpm --filter @metrics-book/api openapi to update it.",
    ).toBe(checkedIn);
  });

  it("documents every /api/v1 route registered by createApp", async () => {
    const registered = openApiApp.routes
      .filter((route) => route.path.startsWith("/api/v1/"))
      .map((route) => ({
        method: route.method.toLowerCase(),
        path: normalizedPath(route.path),
      }));
    const document = await generateOpenApiDocument();
    const documented = Object.entries(document.paths).flatMap(
      ([path, rawPath]) =>
        Object.keys(z.record(z.string(), z.unknown()).parse(rawPath))
          .filter(() => path.startsWith("/api/v1/"))
          .filter((method) =>
            ["get", "post", "put", "patch", "delete"].includes(method),
          )
          .map((method) => ({ method, path })),
    );
    const key = ({ method, path }: { method: string; path: string }) =>
      `${method} ${path}`;
    expect([...new Set(registered.map(key))].sort()).toEqual(
      [...new Set(documented.map(key))].sort(),
    );
  });

  it("uses Refusal or a named auth refusal schema for each 4xx and 5xx response", async () => {
    const document = await generateOpenApiDocument();
    const paths = z.record(z.string(), z.unknown()).parse(document.paths);
    for (const rawPath of Object.values(paths)) {
      const path = z.record(z.string(), z.unknown()).parse(rawPath);
      for (const method of ["get", "post", "put", "patch", "delete"]) {
        const rawOperation = path[method];
        if (rawOperation === undefined) continue;
        const operation = z.record(z.string(), z.unknown()).parse(rawOperation);
        const responses = z
          .record(z.string(), z.unknown())
          .parse(operation["responses"]);
        for (const [status, rawResponse] of Object.entries(responses)) {
          if (!/^[45]\d\d$/u.test(status)) continue;
          const response = z.record(z.string(), z.unknown()).parse(rawResponse);
          const content = z
            .record(z.string(), z.unknown())
            .parse(response["content"]);
          const json = z
            .record(z.string(), z.unknown())
            .parse(content["application/json"]);
          const schema = z
            .record(z.string(), z.unknown())
            .parse(json["schema"]);
          const refs = referencedSchemas(schema);
          expect(refs.length).toBeGreaterThan(0);
          expect(
            refs.every(
              (name) => name === "Refusal" || name.endsWith("Refusal"),
            ),
            `${status} should reference Refusal or a named auth refusal schema`,
          ).toBe(true);
        }
      }
    }
  });

  it("documents the query engine's detail on a refusal and validates one", async () => {
    const document = await generateOpenApiDocument();
    const schemas = z
      .record(z.string(), z.record(z.string(), z.unknown()))
      .parse(document.components.schemas);
    expect(schemas.Refusal?.properties).toMatchObject({
      detail: { $ref: "#/components/schemas/EngineDetail" },
    });
    expect(schemas.Refusal?.required).not.toContain("detail");
    expect(schemas.EngineDetail).toMatchObject({
      required: ["code", "message"],
      properties: {
        code: expect.anything() as unknown,
        message: { type: "string" },
        diagnostics: { type: "array" },
        violations: { type: "array" },
      },
    });
    const app = new Hono<AppEnv>().post("/refused", (c) =>
      answer(c, () =>
        Promise.reject(
          new ServiceError(
            400,
            "invalid_query",
            "The query engine refused the query (query_invalid). Its message is in detail.",
            undefined,
            {
              field: "aql",
              detail: {
                code: "query_invalid",
                message:
                  'compile AQL for dataset "ecommerce_sales": Expected `Date`, found `Text`.',
                diagnostics: [
                  {
                    message: "Expected `Date`, found `Text`.",
                    severity: "error",
                    line: 1,
                    column: 97,
                  },
                ],
              },
            },
          ),
        ),
      ),
    );
    const response = await app.request("/refused", { method: "POST" });
    expect(response.status).toBe(400);
    const body: unknown = await response.json();
    expect(body).toMatchObject({
      error: "invalid_query",
      detail: { code: "query_invalid", diagnostics: [{ column: 97 }] },
    });
    const ajv = new Ajv2020({ strict: false });
    ajv.addSchema({
      $id: "https://openapi.invalid/document.json",
      components: document.components,
    });
    const valid = ajv.validate(
      {
        $ref: "https://openapi.invalid/document.json#/components/schemas/Refusal",
      },
      body,
    );
    expect(ajv.errors ?? []).toEqual([]);
    expect(valid).toBe(true);
  });

  it("does not expose a SQL property in any component or inline schema", async () => {
    expect(sqlProperties(await generateOpenApiDocument())).toEqual([]);
  });

  it("finds SQL properties nested in inline path schemas", () => {
    const document = {
      paths: {
        "/query": {
          post: {
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    allOf: [
                      {
                        properties: {
                          payload: {
                            items: {
                              anyOf: [
                                {
                                  oneOf: [
                                    {
                                      properties: {
                                        sql: { type: "string" },
                                      },
                                    },
                                  ],
                                },
                              ],
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      },
    };

    expect(sqlProperties(document)).toContain(
      "$.paths./query.post.requestBody.content.application/json.schema.allOf[0].properties.payload.items.anyOf[0].oneOf[0].properties.sql",
    );
  });

  it("validates every route's no-credential, bad-Origin, and invalid-input bodies against its documented response schema", async () => {
    const session = build([]);
    const cookie = await signIn(session, ["admin"]);
    const contractApp = createApp({
      ...contractDependencies,
      pool: session.auth.pool,
      auth: session.auth,
    });
    const invalidInput = contractDependencies.auditRead.read;
    contractApp.route(
      "/api/v1/ops",
      opsReadRoutes(
        createAuthenticate(session.auth, null),
        resourcesFor(session.auth.baseUrl).api,
        {
          work: { top: invalidInput, run: invalidInput, diff: invalidInput },
          queries: { queries: invalidInput },
          budgets: { check: invalidInput, measure: invalidInput },
          health: {
            doctor: invalidInput,
            whoami: invalidInput,
            disk: invalidInput,
            latestDiskReport: invalidInput,
          },
        },
      ),
    );
    const document = await generateOpenApiDocument();
    const paths = z.record(z.string(), z.unknown()).parse(document.paths);
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    ajv.addSchema({
      $id: "https://openapi.invalid/document.json",
      components: z.record(z.string(), z.unknown()).parse(document.components),
    });

    const registered = openApiApp.routes
      .filter((route) => route.path.startsWith("/api/v1/"))
      .map((route) => ({
        method: route.method.toLowerCase(),
        path: normalizedPath(route.path),
      }));
    const unique = new Map(
      registered.map((route) => [`${route.method} ${route.path}`, route]),
    );
    const samplePath = (path: string) =>
      path.replace(/\{[^}]+\}/gu, "example.html");
    const invalidUrl = (path: string) => {
      if (path === "/api/v1/search") return `${samplePath(path)}?q=`;
      if (path === "/api/v1/query") return samplePath(path);
      if (path.startsWith("/api/v1/admin/")) return samplePath(path);
      return `${samplePath(path)}?unexpected=1`;
    };

    for (const route of unique.values()) {
      const pathItem = z
        .record(z.string(), z.unknown())
        .parse(paths[route.path]);
      const operation = z
        .record(z.string(), z.unknown())
        .parse(pathItem[route.method]);
      const responses = z
        .record(z.string(), z.unknown())
        .parse(operation["responses"]);
      const routePath = samplePath(route.path);
      // The download route checks its path credential and hides unknown links.
      const credentialStatus =
        route.path === "/api/v1/downloads/{token}.csv" ? 404 : 401;
      const scenarios = [
        {
          name: "no credential",
          url: routePath,
          init: { method: route.method.toUpperCase() },
          status: credentialStatus,
        },
        {
          name: "bad Origin",
          url: routePath,
          init: {
            method: route.method.toUpperCase(),
            headers: { origin: "https://attacker.invalid" },
          },
          status: ["get", "head", "options"].includes(route.method)
            ? credentialStatus
            : 403,
        },
        {
          name: "invalid input",
          url: invalidUrl(route.path),
          init: {
            method: route.method.toUpperCase(),
            headers: {
              cookie,
              origin: BASE,
              "content-type": "application/json",
            },
            ...(route.method === "post" ? { body: "{}" } : {}),
          },
          status: 400,
        },
        {
          name: "oversized body",
          url: routePath,
          init: {
            method:
              route.method === "get" ? "POST" : route.method.toUpperCase(),
            headers: { "content-type": "text/plain" },
            body: "x".repeat(MAX_BODY_BYTES + 1),
          },
          status: 413,
        },
        {
          name: "oversized URL",
          url: `${routePath}?padding=${"x".repeat(MAX_URL_LENGTH)}`,
          init: { method: route.method.toUpperCase() },
          status: 414,
        },
      ];

      // A route lists 413 only with a body and 414 only with a parameter
      // (openapi-contract.ts); the others it cannot return are not sent.
      const documented = new Set(Object.keys(responses));
      for (const scenario of scenarios.filter(
        ({ status }) => status < 413 || documented.has(String(status)),
      )) {
        const response = await contractApp.request(scenario.url, scenario.init);
        expect(
          response.headers.get("content-type"),
          `${route.method} ${route.path} ${scenario.name}`,
        ).toContain("application/json");
        const responseBody = await response.json();
        expect(
          response.status,
          `${route.method.toUpperCase()} ${route.path} ${scenario.name} status`,
        ).toBe(scenario.status);
        const documentedResponse = z
          .record(z.string(), z.unknown())
          .parse(responses[String(response.status)]);
        const content = z
          .record(z.string(), z.unknown())
          .parse(documentedResponse["content"]);
        const json = z
          .record(z.string(), z.unknown())
          .parse(content["application/json"]);
        const schema = z.record(z.string(), z.unknown()).parse(json["schema"]);
        const validate = ajv.compile(
          withAbsoluteReferences(schema) as AnySchema,
        );
        expect(
          validate(responseBody),
          `${route.method.toUpperCase()} ${route.path} ${scenario.name} returned ${String(response.status)}: ${JSON.stringify(ajv.errorsText(validate.errors))}`,
        ).toBe(true);
      }
    }
  });
});

function referencedSchemas(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(referencedSchemas);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    key === "$ref" && typeof item === "string"
      ? [item.split("/").at(-1) ?? ""]
      : referencedSchemas(item),
  );
}

function sqlProperties(value: unknown, path = "$"): string[] {
  if (Array.isArray(value))
    return value.flatMap((item, index) =>
      sqlProperties(item, `${path}[${String(index)}]`),
    );
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) => {
    const child = `${path}.${key}`;
    return key === "sql" ? [child] : sqlProperties(item, child);
  });
}

function withAbsoluteReferences(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withAbsoluteReferences);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      key === "$ref" && typeof item === "string"
        ? `https://openapi.invalid/document.json${item}`
        : withAbsoluteReferences(item),
    ]),
  );
}
