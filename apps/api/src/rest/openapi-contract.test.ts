import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { generateOpenApiDocument } from "../../scripts/openapi.js";
import { APP_SCOPE_CEILING } from "../auth/client-ids.js";
import {
  ACCESS_WRITE_SCOPE,
  OPS_WRITE_SCOPE,
  RESTRICTED_SCOPES,
} from "../auth/oauth.js";
import { SERVICE_CODES } from "../services/codes.js";
import {
  SCOPE_DESCRIPTIONS,
  TAGS,
  securityRequirements,
  tagFor,
} from "./openapi-contract.js";
import { REFUSAL_CODES } from "./validation.js";

const METHODS = ["get", "post", "put", "patch", "delete"] as const;

type Operation = {
  operationId: string;
  summary?: string;
  tags?: string[];
  security?: Record<string, string[]>[];
  requestBody?: unknown;
  parameters?: { in: string }[];
  responses: Record<string, unknown>;
};

async function operations() {
  const document = await generateOpenApiDocument();
  const found: { method: string; path: string; operation: Operation }[] = [];
  for (const [path, item] of Object.entries(document.paths))
    for (const method of METHODS) {
      const operation = (item as Record<string, Operation | undefined>)[method];
      if (operation !== undefined) found.push({ method, path, operation });
    }
  return { document, found };
}

describe("the OpenAPI document as a published contract", () => {
  it("gives every operation a summary that starts with a verb and a tag", async () => {
    const { found } = await operations();
    expect(found.length).toBeGreaterThan(100);
    const names = new Set(TAGS.map((tag) => tag.name));
    for (const { method, path, operation } of found) {
      const where = `${method.toUpperCase()} ${path}`;
      expect(operation.summary, `${where} has no summary`).toBeTruthy();
      expect(operation.summary, `${where} summary`).toMatch(/^[A-Z][a-z]+ /u);
      expect(operation.summary, `${where} summary`).not.toMatch(/[.:]$/u);
      expect(operation.tags?.length, `${where} has no tag`).toBe(1);
      expect(names.has(operation.tags?.[0] ?? ""), `${where} tag`).toBe(true);
      expect(tagFor(path)).toBe(operation.tags?.[0]);
    }
  });

  it("describes every tag, and every tag is used", async () => {
    const { document, found } = await operations();
    const tags = (
      document as { tags?: { name: string; description: string }[] }
    ).tags;
    expect(tags?.map((tag) => tag.name)).toEqual(TAGS.map((tag) => tag.name));
    for (const tag of tags ?? []) {
      expect(tag.description.length, tag.name).toBeGreaterThan(20);
      expect(
        found.some(({ operation }) => operation.tags?.[0] === tag.name),
        `${tag.name} is used`,
      ).toBe(true);
    }
  });

  it("describes every security scheme and lists the OAuth scopes", async () => {
    const { document, found } = await operations();
    const schemes = (
      document.components as unknown as {
        securitySchemes: Record<
          string,
          {
            description?: string;
            flows?: {
              authorizationCode: {
                authorizationUrl: string;
                tokenUrl: string;
                scopes: Record<string, string>;
              };
            };
          }
        >;
      }
    ).securitySchemes;
    expect(Object.keys(schemes).sort()).toEqual([
      "bearerAuth",
      "cliToken",
      "oauth2",
      "renderTicket",
      "sessionCookie",
    ]);
    for (const scheme of Object.values(schemes))
      expect(scheme.description?.length).toBeGreaterThan(20);
    const flow = schemes["oauth2"]?.flows?.authorizationCode;
    expect(flow?.authorizationUrl).toBe("/api/auth/oauth2/authorize");
    expect(flow?.tokenUrl).toBe("/api/auth/oauth2/token");
    // The authorization code flow is a declared app's: the ceiling's scopes
    // alone. The restricted scopes come from the device flow, for the CLI, and
    // its scheme's description names them.
    expect(Object.keys(flow?.scopes ?? {}).sort()).toEqual(
      [...APP_SCOPE_CEILING].sort(),
    );
    expect(Object.keys(SCOPE_DESCRIPTIONS).sort()).toEqual(
      [...APP_SCOPE_CEILING, ...RESTRICTED_SCOPES].sort(),
    );
    for (const scope of RESTRICTED_SCOPES)
      expect(schemes["cliToken"]?.description).toContain(scope);
    for (const { operation } of found) {
      expect(operation.security?.length).toBeGreaterThanOrEqual(0);
      for (const requirement of operation.security ?? [])
        for (const [name, scopes] of Object.entries(requirement)) {
          expect(Object.keys(schemes)).toContain(name);
          for (const scope of scopes)
            expect(
              Object.keys(
                name === "oauth2" ? (flow?.scopes ?? {}) : SCOPE_DESCRIPTIONS,
              ),
            ).toContain(scope);
        }
    }
  });

  it("lists the credentials of each operation from the code that checks them", async () => {
    const { found } = await operations();
    const by = (id: string) =>
      found.find(({ operation }) => operation.operationId === id)?.operation;
    // A shared read accepts every credential: a service account's, a
    // declared app's token for metrics:read, the CLI's and the session.
    expect(by("get_metric")?.security).toEqual([
      { bearerAuth: [] },
      { oauth2: ["metrics:read"] },
      { cliToken: ["metrics:read"] },
      { sessionCookie: [] },
    ]);
    // A write a service account may make, but never a declared app.
    expect(by("create_saved_view")?.security).not.toContainEqual({
      oauth2: ["metrics:read"],
    });
    // Queuing a job and changing access are a person's, through the CLI's
    // token with the write scope their service checks, or the session.
    expect(by("ops_enqueue_job")?.security).toEqual([
      { cliToken: ["metrics:read", OPS_WRITE_SCOPE] },
      { sessionCookie: [] },
    ]);
    for (const id of [
      "change_access",
      "issue_password_link",
      "pause_access",
      "resume_access",
      "change_team_curation",
      "list_connections",
      "revoke_connection",
      "add_service_account_key",
      "create_service_account_api_key",
    ])
      expect(by(id)?.security, id).toEqual([
        { cliToken: ["metrics:read", ACCESS_WRITE_SCOPE] },
        { sessionCookie: [] },
      ]);
    // What a change would open changes nothing, so a read login may ask.
    expect(by("preview_access_change")?.security).toEqual([
      { cliToken: ["metrics:read"] },
      { sessionCookie: [] },
    ]);
    // The names of secrets take the CLI's secrets:read; their hints no token.
    expect(by("list_secrets")?.security).toEqual([
      { cliToken: ["metrics:read", "secrets:read"] },
      { sessionCookie: [] },
    ]);
    expect(by("read_secret_hints")?.security).toEqual([{ sessionCookie: [] }]);
    // The stack's reads take no declared app; a sync request is a person's,
    // with ops:write through the CLI.
    for (const id of ["list_syncs", "sync_status"])
      expect(by(id)?.security, id).toEqual([
        { bearerAuth: [] },
        { cliToken: ["metrics:read"] },
        { sessionCookie: [] },
      ]);
    for (const id of ["sync_run", "sync_discard"])
      expect(by(id)?.security, id).toEqual([
        { cliToken: ["metrics:read", OPS_WRITE_SCOPE] },
        { sessionCookie: [] },
      ]);
    // The person's own lists take their own sign-in, read or written.
    for (const id of ["list_pins", "add_pin", "list_saved"])
      expect(by(id)?.security, id).toEqual([
        { cliToken: ["metrics:read"] },
        { sessionCookie: [] },
      ]);
    // The admin routes are a person's, through their session or the CLI, and
    // the stack's operations refuse a declared app (and a connector).
    for (const id of ["read_audit", "list_people"])
      expect(by(id)?.security, id).toEqual([
        { cliToken: ["metrics:read"] },
        { sessionCookie: [] },
      ]);
    expect(by("ops_whoami")?.security).toEqual([
      { bearerAuth: [] },
      { cliToken: ["metrics:read"] },
      { sessionCookie: [] },
    ]);
    // The profile: the session, or a declared app's token holding profile
    // and the read scope every token on the resource holds.
    expect(by("get_me")?.security).toEqual([
      { oauth2: ["metrics:read", "profile"] },
      { sessionCookie: [] },
    ]);
    expect(by("set_preferences")?.security).toEqual([{ sessionCookie: [] }]);
    // A download link is its own credential.
    expect(by("download_query_link")?.security).toEqual([]);
    // The renderer's exchange takes its one-time ticket and nothing else.
    expect(by("exchange_page_export_render")?.security).toEqual([
      { renderTicket: [] },
    ]);
    // A list with no credential would read as public: generating refuses it.
    expect(() =>
      securityRequirements(
        { scope: "metrics:read", sessionCookie: false } as never,
        "post",
        "/api/v1/me/pins",
        "session",
      ),
    ).toThrow(/would accept no credential/);
  });

  it("lists only the errors an operation can return", async () => {
    const { found } = await operations();
    for (const { method, path, operation } of found) {
      const where = `${method.toUpperCase()} ${path}`;
      const statuses = Object.keys(operation.responses);
      if (operation.requestBody === undefined)
        expect(statuses, `${where} has no body`).not.toContain("413");
      if (!(operation.parameters ?? []).some((p) => p.in !== "header"))
        expect(statuses, `${where} has no parameter`).not.toContain("414");
      // 404 and 409 are not listed on a GET that names nothing and changes nothing.
      const named =
        operation.requestBody !== undefined ||
        (operation.parameters ?? []).length > 0;
      if (method === "get" && !named && operation.operationId !== "ops_metrics")
        expect(statuses, `${where} names nothing`).not.toContain("404");
    }
    const plain = found.find(({ path }) => path === "/api/v1/shell");
    expect(Object.keys(plain?.operation.responses ?? {})).toEqual(
      ["200", "400", "401", "403", "429", "500", "502", "503"].sort(),
    );
    // A route reaches the query engine through services that do not show
    // it, so every operation that reads a credential keeps 502: these reach
    // it, get_goals through queryDataset in services/goals.ts.
    const bad = found
      .filter(({ operation }) => "502" in operation.responses)
      .map(({ operation }) => operation.operationId);
    expect(bad).toEqual(
      expect.arrayContaining([
        "query",
        "get_metric_values",
        "read_page",
        "get_goals",
      ]),
    );
    // The rest list their own answers and reach no engine: the impersonation
    // routes of the sign-in, and the Prometheus scrape.
    expect(
      found
        .filter(
          ({ operation }) =>
            (operation.security ?? []).length > 0 &&
            !("502" in operation.responses),
        )
        .map(({ operation }) => operation.operationId)
        .sort(),
    ).toEqual([
      "context_impersonation",
      "ops_metrics",
      "start_impersonation",
      "stop_impersonation",
    ]);
  });

  it("types a refusal's error as the union of the refusal codes, pinned to the sources", async () => {
    const { document } = await operations();
    const schemas = (
      document.components as unknown as {
        schemas: Record<string, { properties: { error: { enum: string[] } } }>;
      }
    ).schemas;
    expect(schemas["Refusal"]?.properties.error.enum).toEqual([
      ...REFUSAL_CODES,
    ]);
    // The docs table is a copy: it names every code the API can answer, once,
    // and no other.
    const table = await readFile(
      resolve(
        import.meta.dirname,
        "../../../docs/src/content/docs/reference/api/refusal-codes.md",
      ),
      "utf8",
    );
    const documented = [...table.matchAll(/^\| `([^`]+)` \|/gmu)].map(
      (match) => match[1] ?? "",
    );
    expect(new Set(documented).size).toBe(documented.length);
    expect([...documented].sort()).toEqual([...SERVICE_CODES].sort());
  });
});
