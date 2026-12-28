import { randomUUID } from "node:crypto";
import pg from "pg";
import { describe, expect, it } from "vitest";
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
import {
  approve,
  declareApp,
  json,
  redeem,
  signIn as personSignIn,
} from "../../test/mcp-harness.js";
import { roleUrl } from "../../test/database.js";
import { createAuditLog } from "../audit/audit-log.js";
import { deadlinedPool } from "../services/deadlined-pool.js";
import { createAskLimits } from "../ask/limits.js";
import { createAsk } from "../ask/service.js";
import { createOpsAction } from "../services/ops-action.js";
import { createApps } from "../services/apps.js";
import { createAssistantChoices } from "../services/assistant-choices.js";
import { createAssistantRequests } from "../services/assistant-requests.js";
import { createAppReads } from "../services/app-reads.js";
import { createAppHolders } from "../services/app-holders.js";
import { createAppWork } from "../services/app-work.js";
import { createGoalsService } from "../services/goals.js";
import { createMyMetrics } from "../services/my-metrics.js";
import { createNotifications } from "../services/alert-checks.js";
import { createTeamAlerts } from "../services/team-alerts.js";
import { createPins } from "../services/pins.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { createSyncRequests } from "../services/sync-requests.js";

// Each operation's `security` in the OpenAPI document is a claim about who
// gets through. This test makes the claim true by asking: it calls one route
// of each declared kind with every kind of credential and checks that the
// kinds that got through are exactly the ones the document lists, with the
// scope the document lists for each. A refusal is a 401 or 403; anything else
// (an answer, a 400 for a body, a 404 for a missing name) passed the
// credential check, which every one of these routes makes first.

type Requirement = Record<string, string[]>;
type Scheme = "sessionCookie" | "cliToken" | "oauth2" | "bearerAuth";

const METHODS = ["get", "post", "put", "patch", "delete"] as const;
const OPS_WRITE = "ops:write";
const ACCESS_WRITE = "access:write";
const LIMITS_WRITE = "limits:write";

const account = declaration({
  credential_kinds: ["api_key"],
  roles: ["admin"],
});
const audit = createAuditLog(
  new pg.Pool({ connectionString: roleUrl("audit_writer") }),
  pool,
);
const act = createOpsAction({
  authorizer,
  audit,
  limiter: createRateLimiter(pool, { limit: 10000, windowSeconds: 3600 }),
});
// The services whose own refusal of a caller is what the document claims; the
// check comes before any of their other dependencies, so these stand in for
// the rest.
const extra = {
  // What it is asked of comes after whose browser session it is.
  assistantRequests: createAssistantRequests({
    pool,
    audit,
    authorizer,
    calls: createRateLimiter(pool, { limit: 10000, windowSeconds: 3600 }),
    pages: { actions: [], connections: [], record_types: [] },
  } as unknown as Parameters<typeof createAssistantRequests>[0]),
  assistantChoices: createAssistantChoices({
    pool,
    audit,
    access: {
      tools: [],
      labelOf: (name) => name,
      verdicts: () => Promise.resolve([]),
      switches: () => Promise.resolve([]),
    },
  }),
  apps: createApps({
    apps: [],
    authorizer,
    audit,
    pool,
    sign: () => Promise.reject(new Error("No app is declared here")),
    limiter: createRateLimiter(pool, { limit: 10000, windowSeconds: 3600 }),
  }),
  appReads: createAppReads({
    apps: [],
    authorizer,
    audit,
    limiter: createRateLimiter(pool, { limit: 10000, windowSeconds: 3600 }),
    calls: createRateLimiter(pool, { limit: 10000, windowSeconds: 3600 }),
    server: createRateLimiter(pool, { limit: 10000, windowSeconds: 3600 }),
  } as unknown as Parameters<typeof createAppReads>[0]),
  appWork: createAppWork({
    apps: [],
    authorizer,
    audit,
    pool,
    holders: createAppHolders({ pool, authorizer }),
    limiter: createRateLimiter(pool, { limit: 10000, windowSeconds: 3600 }),
    peopleLimiter: createRateLimiter(pool, {
      limit: 10000,
      windowSeconds: 3600,
    }),
  }),
  askLimits: createAskLimits({
    pool: deadlinedPool(roleUrl("api_rw")),
    authorizer,
    audit,
    baseUrl: new URL(BASE),
    provider: "anthropic",
  }),
  // The claim is which credentials get through, so the policy allows here and
  // no key is held: a question that passes is answered without a call.
  ask: createAsk({
    pool: deadlinedPool(roleUrl("api_rw")),
    authorizer: { ...authorizer, authorize: () => Promise.resolve([true]) },
    audit,
    settings: { provider: "anthropic", model: "claude-sonnet-5-6" },
    provider: null,
  } as unknown as Parameters<typeof createAsk>[0]),
  askPrepared: () => Promise.resolve({ name: "Mira", questions: [] }),
  goals: createGoalsService({
    audit,
    authorizer,
  } as unknown as Parameters<typeof createGoalsService>[0]),
  notifications: createNotifications(pool, {
    audit,
    authorizer,
  } as unknown as Parameters<typeof createNotifications>[1]),
  myMetrics: createMyMetrics({
    pool,
    audit,
    authorizer,
  } as unknown as Parameters<typeof createMyMetrics>[0]),
  teamAlerts: createTeamAlerts({ pool, audit } as unknown as Parameters<
    typeof createTeamAlerts
  >[0]),
  pins: createPins({
    pool,
    audit,
    resolve: () => Promise.resolve(null),
  } as unknown as Parameters<typeof createPins>[0]),
  syncRequests: createSyncRequests({
    pool: deadlinedPool(roleUrl("api_rw")),
    act,
    authorizer,
    audit,
    access: { assignments: [] },
    datasets: { names: () => [], attributes: () => Promise.resolve(null) },
    catalog: { syncs: new Map(), definition_digest: "0".repeat(64) },
  } as unknown as Parameters<typeof createSyncRequests>[0]),
};
const built = build([account], {}, undefined, extra);
const declared = await declareApp({
  scopes: ["profile", "offline_access", "metrics:read"],
});
built.access.apps.set(declared.name, declared);

type Route = {
  id: string;
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  body?: unknown;
  /** The route ends the person's sessions and connections: each credential gets a person of its own. */
  destructive?: boolean;
  /**
   * The code everybody the route lets in gets here, since nobody made the thing asked
   * for. It tells a caller it is not for the same as one with nothing there, so no answer
   * says who may call it: the service's own test does (assistant-requests.test.ts).
   */
  hides?: string;
};
// One route of each declared kind, and the three the document left unchecked.
const ROUTES: Route[] = [
  { id: "list_pins", method: "GET", path: "/me/pins" },
  { id: "get_me", method: "GET", path: "/me" },
  {
    id: "set_preferences",
    method: "PUT",
    path: "/me/preferences",
    body: { theme: "dark" },
  },
  {
    id: "create_app_token",
    method: "POST",
    path: "/apps/purchasing/token",
    body: {
      person: "someone-else",
      origin: "https://purchasing.example.com",
      visit: randomUUID(),
    },
  },
  {
    id: "read_app_data",
    method: "POST",
    path: "/apps/purchasing/reads/stock",
    body: {},
  },
  {
    id: "set_app_work",
    method: "PUT",
    path: "/apps/purchasing/work/order_to_approve/PO-1",
    body: {
      for: { permission: "edit_orders" },
      title: "PO-1",
      open: { name: "order", key: "PO-1" },
    },
  },
  {
    id: "end_app_work",
    method: "DELETE",
    path: "/apps/purchasing/work/order_to_approve/PO-1",
  },
  {
    id: "list_app_people",
    method: "GET",
    path: "/apps/purchasing/people?permission=edit_orders",
  },
  { id: "list_own_work", method: "GET", path: "/me/work" },
  { id: "list_connections", method: "GET", path: "/admin/connections" },
  { id: "read_audit", method: "GET", path: "/admin/audit" },
  { id: "list_own_connections", method: "GET", path: "/me/connections" },
  {
    id: "choose_assistant_app",
    method: "PUT",
    path: "/me/connections/consent_missing/apps/purchasing",
    body: { level: "off" },
  },
  { id: "list_own_requests", method: "GET", path: "/me/requests" },
  { id: "get_request", method: "GET", path: `/requests/${randomUUID()}` },
  {
    id: "approve_request",
    method: "POST",
    path: `/requests/${randomUUID()}/approve`,
    body: { digest: "0".repeat(64) },
    hides: "request_not_found",
  },
  {
    id: "decline_request",
    method: "POST",
    path: `/requests/${randomUUID()}/decline`,
    hides: "request_not_found",
  },
  {
    id: "sign_out_everywhere",
    method: "POST",
    path: "/me/sign-out-everywhere",
    destructive: true,
  },
  { id: "list_syncs", method: "GET", path: "/sync" },
  { id: "sync_status", method: "GET", path: "/sync/orders" },
  {
    id: "sync_run",
    method: "POST",
    path: "/sync/orders/run",
    body: { expect: randomUUID(), dry_run: true, preview_rows: 0 },
  },
  {
    id: "sync_discard",
    method: "POST",
    path: "/sync/orders/discard",
    body: { expect: randomUUID(), dry_run: true },
  },
  {
    id: "set_ask_limits",
    method: "PUT",
    path: "/ask-in-search/limits",
    body: { project_month_micro_usd: 10_000_000 },
  },
  {
    id: "ask",
    method: "POST",
    path: "/ask-in-search/ask",
    body: { question: "How much did we sell?" },
  },
  {
    id: "read_ask_block",
    method: "POST",
    path: "/ask-in-search/ask/read",
    body: {},
  },
  {
    id: "rate_ask",
    method: "POST",
    path: `/ask-in-search/${randomUUID()}/rating`,
    body: { right: true },
  },
];

const form = (values: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(values).toString(),
});

/** The CLI's token for a person, from the device flow, holding these scopes. */
async function cliToken(cookie: string, scope: string): Promise<string> {
  const device = await body(
    await from(
      built.app,
      "/api/auth/device/code",
      form({ client_id: "mb-cli", resource: API, scope }),
    ),
  );
  const userCode = z.string().parse(device.user_code);
  const steps: Record<string, string>[] = [
    { user_code: userCode },
    { user_code: userCode, decision: "approve" },
  ];
  for (const fields of steps) {
    const posted = form(fields);
    const approved = await from(built.app, "/device", {
      ...posted,
      headers: { ...posted.headers, cookie, origin: BASE },
    });
    expect(approved.status).toBe(200);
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
  return z.string().parse(token.access_token);
}

/** A declared app's token for a person, holding these scopes. */
async function appToken(cookie: string, scope: string): Promise<string> {
  const { code, verifier } = await approve(declared.client, cookie, scope, API);
  const exchanged = await redeem(declared.client, code, verifier, API);
  expect(exchanged.status === 200 ? 200 : await exchanged.clone().text()).toBe(
    200,
  );
  return String((await json(exchanged)).access_token);
}

type Kind = {
  name: string;
  scheme: Scheme;
  /** What the credential holds, for the schemes that name scopes. */
  scopes: string[];
  headers: (cookie: string, apiKey: string) => Promise<Record<string, string>>;
};
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const KINDS: Kind[] = [
  {
    name: "session cookie",
    scheme: "sessionCookie",
    scopes: [],
    headers: (cookie) => Promise.resolve({ cookie, origin: BASE }),
  },
  {
    name: "CLI token",
    scheme: "cliToken",
    scopes: ["metrics:read"],
    headers: async (cookie) =>
      bearer(await cliToken(cookie, "metrics:read offline_access")),
  },
  {
    name: "CLI token with ops:write",
    scheme: "cliToken",
    scopes: ["metrics:read", OPS_WRITE],
    headers: async (cookie) =>
      bearer(await cliToken(cookie, `metrics:read ${OPS_WRITE}`)),
  },
  {
    name: "CLI token with access:write",
    scheme: "cliToken",
    scopes: ["metrics:read", ACCESS_WRITE],
    headers: async (cookie) =>
      bearer(await cliToken(cookie, `metrics:read ${ACCESS_WRITE}`)),
  },
  {
    name: "CLI token with limits:write",
    scheme: "cliToken",
    scopes: ["metrics:read", LIMITS_WRITE],
    headers: async (cookie) =>
      bearer(await cliToken(cookie, `metrics:read ${LIMITS_WRITE}`)),
  },
  {
    name: "declared app holding metrics:read",
    scheme: "oauth2",
    scopes: ["metrics:read"],
    headers: async (cookie) =>
      bearer(await appToken(cookie, "metrics:read offline_access")),
  },
  {
    name: "declared app holding profile only",
    scheme: "oauth2",
    scopes: ["profile"],
    headers: async (cookie) =>
      bearer(await appToken(cookie, "profile offline_access")),
  },
  {
    name: "declared app holding metrics:read and profile",
    scheme: "oauth2",
    scopes: ["metrics:read", "profile"],
    headers: async (cookie) =>
      bearer(await appToken(cookie, "metrics:read profile offline_access")),
  },
  {
    name: "service account API key",
    scheme: "bearerAuth",
    scopes: [],
    headers: (_cookie, apiKey) => Promise.resolve(bearer(apiKey)),
  },
];

/** Whether the document lists this credential, with what it holds, for an operation. */
function lists(security: Requirement[], kind: Kind): boolean {
  const requirement = security.find((each) => kind.scheme in each);
  if (requirement === undefined) return false;
  const needed = requirement[kind.scheme] ?? [];
  return needed.every((scope) => kind.scopes.includes(scope));
}

async function securityOf() {
  const found = new Map<string, Requirement[]>();
  const { paths } = await generateOpenApiDocument();
  for (const item of Object.values(paths))
    for (const method of METHODS) {
      const operation = (
        item as Record<
          string,
          { operationId?: string; security?: Requirement[] } | undefined
        >
      )[method];
      if (operation?.operationId !== undefined)
        found.set(operation.operationId, operation.security ?? []);
    }
  return found;
}

type Parameter = {
  name: string;
  in: string;
  required?: boolean;
  schema?: { enum?: unknown[]; type?: string; minimum?: number };
};
type Operation = {
  operationId?: string;
  security?: Requirement[];
  parameters?: Parameter[];
};

/** A value that passes a parameter's own validation, so the credential check is what answers. */
function sample(parameter: Parameter): string {
  const schema = parameter.schema ?? {};
  const first = schema.enum?.[0];
  if (typeof first === "string" || typeof first === "number")
    return String(first);
  if (schema.type === "integer" || schema.type === "number")
    return String(schema.minimum ?? 1);
  return parameter.name === "id" ? randomUUID() : "x";
}

/**
 * GET operations whose route this test's app does not mount, because the
 * service behind each needs a fixture (the query engine, the catalog, the
 * ops jobs) that service-account.ts does not build. The sweep says so rather
 * than skipping them: it fails when this list and the unmounted routes differ.
 */
const UNMOUNTED: string[] = [
  "download_query_link",
  "download_query_result",
  "evaluate_alerts",
  "find_records",
  "get_action_limits",
  "get_action_send",
  "get_book",
  "get_book_area",
  "get_cache",
  "get_curated_team",
  "get_dataset",
  "get_label",
  "get_map_tile",
  "get_map_tiles",
  "get_metric",
  "get_metric_bridge",
  "get_metric_drivers",
  "get_metric_owners",
  "get_metric_values",
  "get_model_preview",
  "get_model_profile",
  "get_model_sql",
  "get_model_tests",
  "get_notification_settings",
  "get_own_home",
  "get_page",
  "get_page_export",
  "get_page_preview",
  "get_policy_tag",
  "get_quality",
  "get_question",
  "get_raw_table_preview",
  "get_raw_table_profile",
  "get_record_history",
  "get_report",
  "get_report_definition",
  "get_report_preview",
  "get_resource_quality",
  "get_saved_state",
  "get_shell",
  "get_term",
  "get_usage",
  "get_usage_report",
  "get_warehouse_resources",
  "list_access_assignments",
  "list_access_invitations",
  "list_access_pauses",
  "list_action_sends",
  "list_alert_editors",
  "list_alert_recipients",
  "list_catalog_sources",
  "list_catalog_syncs",
  "list_catalog_tree",
  "list_curated_teams",
  "list_labels",
  "list_metric_follows",
  "list_metric_owners",
  "list_model_folder",
  "list_model_pages",
  "list_models",
  "list_personal_alerts",
  "list_policy_tags",
  "list_question_docs_gaps",
  "list_questions",
  "list_records",
  "list_reports",
  "list_resource_answers",
  "list_saved",
  "list_saved_views",
  "list_secrets",
  "list_usage",
  "ops_chain",
  "ops_check",
  "ops_diff",
  "ops_disk_report",
  "ops_doctor",
  "ops_metrics",
  "ops_queries",
  "ops_request",
  "ops_rollback_current",
  "ops_run",
  "ops_top",
  "ops_usage",
  "ops_whoami",
  "question_summary",
  "read_query_result",
  "read_secret_hints",
  "read_sync_review",
  "search",
  "trace_lineage",
];

describe("the credentials an operation lists are the credentials that get through", () => {
  it("lists exactly the kinds that pass, for one route of each declared kind", async () => {
    const security = await securityOf();
    await built.sync();
    const admin = await signIn(built, ["admin"]);
    const made = await from(
      built.app,
      `/api/v1/admin/service-accounts/${account.name}/api-keys`,
      {
        method: "POST",
        headers: {
          cookie: admin,
          origin: BASE,
          "content-type": "application/json",
        },
        body: "{}",
      },
    );
    expect(made.status).toBe(201);
    const apiKey = z.string().parse((await body(made)).key);
    const person = (await personSignIn(["admin"])).cookie;
    // One after another: a person's consents and device grants are written
    // to the same rows.
    const shared: Record<string, string>[] = [];
    for (const kind of KINDS) shared.push(await kind.headers(person, apiKey));
    const mismatches: string[] = [];
    for (const route of ROUTES) {
      const requirements = security.get(route.id);
      expect(requirements, `${route.id} is in the document`).toBeDefined();
      for (const [index, kind] of KINDS.entries()) {
        const credential = route.destructive
          ? await kind.headers((await personSignIn(["admin"])).cookie, apiKey)
          : shared[index];
        const response = await from(built.app, `${API}${route.path}`, {
          method: route.method,
          headers: {
            ...credential,
            ...(route.body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
          ...(route.body === undefined
            ? {}
            : { body: JSON.stringify(route.body) }),
        });
        const passed = response.status !== 401 && response.status !== 403;
        const claimed = lists(requirements ?? [], kind);
        if (route.hides !== undefined) {
          // A declared app's token changes nothing, so it is turned away before.
          if (passed)
            expect(await body(response), kind.name).toMatchObject({
              error: route.hides,
            });
          expect(claimed, `${route.id} lists ${kind.name}`).toBe(
            kind.scheme === "sessionCookie",
          );
          continue;
        }
        if (passed !== claimed)
          mismatches.push(
            `${route.id} with ${kind.name}: answered ${String(response.status)} ${passed ? "" : await response.clone().text()}, the document ${claimed ? "lists" : "does not list"} it`,
          );
      }
    }
    expect(mismatches).toEqual([]);
  }, 900_000);
  it("lists a service account and a declared app exactly when each gets through, on every GET it mounts, and names the rest", async () => {
    const { paths } = await generateOpenApiDocument();
    const gets: { id: string; url: string; security: Requirement[] }[] = [];
    for (const [path, item] of Object.entries(paths)) {
      const operation = (item as Record<string, Operation | undefined>)["get"];
      if (operation?.operationId === undefined) continue;
      const parameters = operation.parameters ?? [];
      let url = path;
      for (const parameter of parameters)
        if (parameter.in === "path")
          url = url.replace(`{${parameter.name}}`, sample(parameter));
      const query = new URLSearchParams();
      for (const parameter of parameters)
        if (parameter.in === "query" && parameter.required === true)
          query.set(parameter.name, sample(parameter));
      gets.push({
        id: operation.operationId,
        url: `${url}${query.size > 0 ? `?${query.toString()}` : ""}`,
        security: operation.security ?? [],
      });
    }
    expect(gets.length).toBeGreaterThan(40);
    await built.sync();
    const admin = await signIn(built, ["admin"]);
    const made = await from(
      built.app,
      `/api/v1/admin/service-accounts/${account.name}/api-keys`,
      {
        method: "POST",
        headers: {
          cookie: admin,
          origin: BASE,
          "content-type": "application/json",
        },
        body: "{}",
      },
    );
    expect(made.status).toBe(201);
    const apiKey = z.string().parse((await body(made)).key);
    const person = (await personSignIn(["admin"])).cookie;
    const swept = KINDS.filter(
      (kind) =>
        kind.name === "service account API key" ||
        kind.name === "declared app holding metrics:read and profile",
    );
    const credentials = new Map<Kind, Record<string, string>>();
    for (const kind of swept)
      credentials.set(kind, await kind.headers(person, apiKey));
    const mismatches: string[] = [];
    const unmounted = new Set<string>();
    for (const operation of gets)
      for (const kind of swept) {
        const response = await from(built.app, `${BASE}${operation.url}`, {
          method: "GET",
          headers: credentials.get(kind) ?? {},
        });
        const passed = response.status !== 401 && response.status !== 403;
        const claimed = lists(operation.security, kind);
        // Hono's own text answer: no route is mounted here, so nothing was asked.
        if (
          response.status === 404 &&
          (await response.clone().text()) === "404 Not Found"
        ) {
          unmounted.add(operation.id);
          continue;
        }
        if (passed !== claimed)
          mismatches.push(
            `${operation.id} (${operation.url}) with ${kind.name}: answered ${String(response.status)}, the document ${claimed ? "lists" : "does not list"} it`,
          );
      }
    expect(mismatches).toEqual([]);
    expect([...unmounted].sort()).toEqual(UNMOUNTED);
  }, 900_000);
});
