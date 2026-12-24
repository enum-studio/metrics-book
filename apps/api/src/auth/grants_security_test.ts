import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { generateOpenApiDocument } from "../../scripts/openapi.js";
import { logger } from "../../test/log-sink.js";
import type { Principal } from "../access/principal.js";
import { TOOL_REGISTRARS } from "../mcp/endpoint.js";
import type { ToolContext, ToolServices } from "../mcp/result.js";
import { APP_GRANTS, CLI_GRANTS, type GrantLine } from "./grants.js";
import { DATA_SCOPE } from "./scopes.js";

// The approval pages say what a sign-in or an app may do (grants.ts). These
// tests hold the words to what the api and its tools really take, so an
// operation nobody put into words fails here before a person approves it.
// That each operation needs the scope the contract names is asked of the api
// itself, in openapi-callers_security_test.ts and grant-scopes_security_test.ts.

const named = (grants: Readonly<Record<string, readonly GrantLine[]>>) =>
  Object.entries(grants)
    .flatMap(([scope, lines]) =>
      lines.flatMap(({ opens }) => opens.map((name) => `${scope} ${name}`)),
    )
    .sort();

/**
 * Reads outside /admin/ and /ops/ that only an admin or an operator may make.
 * Kept by hand: the contract does not say which role an operation needs.
 */
const ROLE_READS = [
  // What AI spend there is and what each person used.
  "get_ask_limits",
  // With manage=true an admin reads what every team's home shows.
  "get_curated_team",
  "get_warehouse_resources",
  "list_alert_editors",
  "list_curated_teams",
  "list_syncs",
  "read_sync_review",
  "sync_status",
];

describe("what an approval page says a grant opens", () => {
  it("names every operation a command line token may call that changes something, reads for an admin or an operator, or needs more than reading", async () => {
    const { paths } = await generateOpenApiDocument();
    const opened: string[] = [];
    for (const [path, item] of Object.entries(paths))
      for (const [method, value] of Object.entries(
        item as Record<string, unknown>,
      )) {
        const operation = value as {
          operationId?: string;
          security?: Record<string, string[]>[];
        };
        const needs = operation.security?.find(
          (each) => "cliToken" in each,
        )?.cliToken;
        if (operation.operationId === undefined || needs === undefined)
          continue;
        const extra = needs.filter((scope) => scope !== DATA_SCOPE);
        // Reads that a role opens, beyond what everyone's data roles do.
        const byRole =
          /^\/api\/v1\/(?:admin|ops)\//.test(path) ||
          ROLE_READS.includes(operation.operationId);
        if (method === "get" && extra.length === 0 && !byRole) continue;
        expect(extra.length, operation.operationId).toBeLessThan(2);
        opened.push(`${extra[0] ?? DATA_SCOPE} ${operation.operationId}`);
      }
    expect(opened.length).toBeGreaterThan(90);
    expect(named(CLI_GRANTS)).toEqual(opened.sort());
  });

  it("names every tool that changes something, under a scope a person grants for it", () => {
    const changes: string[] = [];
    const server = new McpServer({ name: "grants", version: "1" });
    // Each registrar asks only whether its service is there.
    const services = new Proxy({}, { get: () => ({}) }) as ToolServices;
    const context: ToolContext = {
      services,
      tools: new Map(),
      principal: {} as Principal,
      logger,
      requestId: "grants",
    };
    const register = server.registerTool.bind(server);
    server.registerTool = ((name, config, work) => {
      if (config.annotations?.readOnlyHint !== true) changes.push(name);
      return register(name, config, work);
    }) as typeof server.registerTool;
    for (const each of TOOL_REGISTRARS) each(server, context);
    expect(context.tools.size).toBeGreaterThan(20);
    const lines = named(APP_GRANTS).map((entry) => entry.split(" "));
    expect(lines.map(([, name]) => name).sort()).toEqual(changes.sort());
    // Reading alone never changes anything.
    expect(lines.map(([scope]) => scope)).not.toContain(DATA_SCOPE);
  });
});
