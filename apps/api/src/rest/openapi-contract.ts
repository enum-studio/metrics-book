import type { Resource } from "../auth/authenticate.js";
import { APP_SCOPE_CEILING, SECRETS_READ_SCOPE } from "../auth/client-ids.js";
import {
  ACCESS_WRITE_SCOPE,
  DATA_SCOPE,
  LIMITS_WRITE_SCOPE,
  OPS_WRITE_SCOPE,
} from "../auth/oauth.js";
import { CLI_GRANTS, grantTexts } from "../auth/grants.js";
import { AUTH_BASE_PATH } from "../auth/routes.js";
import { readsOnlyRequest } from "../auth/authenticate.js";
import {
  type Callers,
  derivedErrors,
  operationCallers,
  operationScopes,
} from "./validation.js";

/**
 * How the OpenAPI document reads as a published contract: tags per area,
 * the credentials each operation accepts, and the errors each can return.
 * The routes state what they do (summary, body, parameters, the services
 * they reach); everything else here is derived from that, never typed per
 * route.
 */

type Json = Record<string, unknown>;
const METHODS = ["get", "post", "put", "patch", "delete"] as const;

/** One tag per area of the API. A route belongs to the tag with its longest path prefix. */
export const TAGS: readonly {
  name: string;
  description: string;
  prefixes: readonly string[];
}[] = [
  {
    name: "Profile",
    description:
      "The signed-in person: their profile, theme and the connections they have allowed.",
    prefixes: [
      "/me",
      "/me/preferences",
      "/me/connections",
      "/me/sign-out-everywhere",
    ],
  },
  {
    name: "Home and pins",
    description:
      "A person's home, pins, recent visits and the metrics that matter to them.",
    prefixes: ["/me/home", "/me/pins", "/me/recents", "/me/metrics"],
  },
  {
    name: "Saved items",
    description: "A person's saved folders, saved items and saved views.",
    prefixes: ["/me/saved", "/me/views"],
  },
  {
    name: "Alerts",
    description:
      "Personal alerts, team alerts and the rules they are evaluated by.",
    prefixes: [
      "/alerts",
      "/me/alerts",
      "/me/alert-recipients",
      "/me/team-alerts",
      "/teams",
    ],
  },
  {
    name: "Notifications",
    description:
      "A person's notifications, how they are delivered, what waits for them in the project's apps and what their assistants ask them for.",
    prefixes: [
      "/me/notifications",
      "/me/notification-settings",
      "/me/work",
      "/me/requests",
      "/requests",
    ],
  },
  {
    name: "Metrics",
    description:
      "Governed metrics: definitions, values, what drove a change, owners and follows, goals and datasets.",
    prefixes: ["/metrics", "/me/follows", "/goals", "/datasets"],
  },
  {
    name: "Query",
    description:
      "Ask a dataset a question in AQL and read the result by page or as CSV.",
    prefixes: ["/query", "/query-results", "/downloads"],
  },
  {
    name: "Catalog",
    description:
      "What the project defines and how it is doing: models, sources, labels, terms, lineage, search, the book, data quality, usage and records.",
    prefixes: [
      "/catalog",
      "/labels",
      "/terms",
      "/lineage",
      "/search",
      "/book",
      "/quality",
      "/usage",
      "/records",
    ],
  },
  {
    name: "Pages and reports",
    description:
      "Pages, reports and their exports, the navigation shell, the street map and the cache version.",
    prefixes: [
      "/pages",
      "/apps",
      "/reports",
      "/page-exports",
      "/page-export-render",
      "/shell",
      "/map-tiles",
      "/cache",
    ],
  },
  {
    name: "Questions",
    description:
      "Questions people ask about metrics, datasets, pages and reports, and the answers.",
    prefixes: ["/questions", "/answers"],
  },
  {
    name: "Actions",
    description: "Actions a project declares, and the status of their sends.",
    prefixes: ["/actions", "/action-sends"],
  },
  {
    name: "Sync",
    description: "Syncs of published marts to a destination, and their review.",
    prefixes: ["/sync", "/verify"],
  },
  {
    name: "Ask AI",
    description:
      "What Ask AI in search and search itself may spend on AI, and what has been spent. These answer 404 where a project has not turned Ask AI on.",
    prefixes: ["/ask-in-search"],
  },
  {
    name: "Administration",
    description:
      "People, access, service accounts, team curation and settings. Changes need a person's own sign-in.",
    prefixes: ["/admin", "/curation", "/settings", "/api/auth/impersonation"],
  },
  {
    name: "Operations",
    description:
      "Health, work, budgets and jobs of the running stack, for operators and monitoring.",
    prefixes: ["/ops"],
  },
  {
    name: "Contract",
    description: "This document and the brand document's JSON schema.",
    prefixes: ["/openapi.json", "/brand.schema.json"],
  },
];

const API_PREFIX = "/api/v1";

export function tagFor(path: string): string | undefined {
  const relative = path.startsWith(`${API_PREFIX}/`)
    ? path.slice(API_PREFIX.length)
    : path;
  let best: { name: string; length: number } | undefined;
  for (const tag of TAGS)
    for (const prefix of tag.prefixes)
      if (
        (relative === prefix || relative.startsWith(`${prefix}/`)) &&
        (best === undefined || prefix.length > best.length)
      )
        best = { name: tag.name, length: prefix.length };
  return best?.name;
}

/** What a scope opens for the command line, in the words of its approval page. */
const opened = (scope: string) =>
  `${grantTexts(CLI_GRANTS, [scope]).join(". ")}.`;

/**
 * What each scope lets a client do. A declared app holds only the first
 * three (APP_SCOPE_CEILING), from the authorization code flow; the restricted
 * ones (RESTRICTED_SCOPES) come from the device flow, for the CLI alone, at
 * most one hour, never with a refresh token.
 */
export const SCOPE_DESCRIPTIONS: Record<string, string> = {
  profile: "Read the signed-in person's name and profile (GET /api/v1/me).",
  offline_access:
    "Receive a refresh token, so the grant lasts up to 30 days without asking the person again.",
  [DATA_SCOPE]:
    "Read the metrics, dimensions and data the person's roles let them read.",
  [OPS_WRITE_SCOPE]: `${opened(OPS_WRITE_SCOPE)} At most one hour, no refresh token. Never granted to a declared app or a service account.`,
  [ACCESS_WRITE_SCOPE]: `${opened(ACCESS_WRITE_SCOPE)} At most one hour, no refresh token. Never granted to a declared app.`,
  [LIMITS_WRITE_SCOPE]: `${opened(LIMITS_WRITE_SCOPE)} At most one hour, no refresh token. Never granted to a connector, a declared app or a service account.`,
  [SECRETS_READ_SCOPE]:
    "Read the names and states of the stack's secrets, never a value or its last characters. At most one hour, no refresh token. Never granted to a declared app or a service account.",
};

/** The scopes a declared app may hold; the rest are for the CLI. */
export const APP_SCOPES: readonly string[] = APP_SCOPE_CEILING;

/** The authorization code flow of the apps a project declares: only the scopes an app may hold. */
export function oauth2Scheme() {
  return {
    type: "oauth2" as const,
    description:
      "OAuth 2.1 authorization code flow with PKCE (S256), for the apps a project declares in access/apps.yml. The token names this API as its audience and holds at most profile, offline_access and metrics:read: it reads only, and reads the person's own profile with profile. The CLI's token comes from the device flow instead (cliToken).",
    flows: {
      authorizationCode: {
        authorizationUrl: `${AUTH_BASE_PATH}/oauth2/authorize`,
        tokenUrl: `${AUTH_BASE_PATH}/oauth2/token`,
        refreshUrl: `${AUTH_BASE_PATH}/oauth2/token`,
        scopes: Object.fromEntries(
          APP_SCOPES.map((scope) => [scope, SCOPE_DESCRIPTIONS[scope] ?? ""]),
        ),
      },
    },
  };
}

export const SECURITY_SCHEMES_DESCRIPTIONS = {
  bearerAuth:
    "A service account's credential: its API key (mb_ prefix) or an access token made from its signing key. Send it as Authorization: Bearer <token>. It acts as the account, with the roles its declaration names, never as a person.",
  cliToken: `The Metrics Book CLI's access token for a person, from the device flow (mb login), sent as Authorization: Bearer <token>. It holds ${DATA_SCOPE} (${opened(DATA_SCOPE)}), and for at most one hour ${ACCESS_WRITE_SCOPE} (${SCOPE_DESCRIPTIONS[ACCESS_WRITE_SCOPE] ?? ""}), ${OPS_WRITE_SCOPE} (${SCOPE_DESCRIPTIONS[OPS_WRITE_SCOPE] ?? ""}), ${LIMITS_WRITE_SCOPE} (${SCOPE_DESCRIPTIONS[LIMITS_WRITE_SCOPE] ?? ""}) or ${SECRETS_READ_SCOPE} (${SCOPE_DESCRIPTIONS[SECRETS_READ_SCOPE] ?? ""}), with no refresh token. An operation lists the scope it needs.`,
  sessionCookie:
    "The browser session of a signed-in person. Only the web app calls with it; its writes also pass the same-origin check.",
  renderTicket:
    "A one-time ticket the API gives the page export renderer, sent as Authorization: Bearer <ticket>. No other caller holds one; a frontend never calls the operations that take it.",
} as const;

/**
 * The credentials an operation accepts, from what decides them: the
 * Resource its routes authenticate against (authenticate.ts), whether a
 * declared app's token may make the request at all (readsOnlyRequest, the
 * rule authenticate applies), and the callers the route module declares for
 * the check its service makes (operationCallers). A write scope the service
 * checks (operationScopes) goes on the CLI's requirement, the one credential
 * that holds it.
 */
export function securityRequirements(
  resource: Resource,
  method: string,
  path: string,
  who: Callers,
  extraScopes: readonly string[] = [],
): Record<string, string[]>[] {
  if (who === "renderer") return [{ renderTicket: [] }];
  if (who === "service_account") return [{ bearerAuth: [] }];
  const appReads = readsOnlyRequest(method, path);
  const requirements: Record<string, string[]>[] = [];
  if (who === "any" || who === "no_app" || who === "session_or_service_account")
    requirements.push({ bearerAuth: [] });
  if (who === "session_or_app_profile")
    // authenticate asks every token for the resource's scope, and the
    // service asks the app's token for profile: it needs both.
    requirements.push({ oauth2: [resource.scope, "profile"] });
  else if (
    (who === "any" || who === "person") &&
    appReads &&
    extraScopes.length === 0
  )
    requirements.push({ oauth2: [resource.scope] });
  if (
    who === "any" ||
    who === "no_app" ||
    who === "person" ||
    who === "own_sign_in"
  )
    requirements.push({ cliToken: [resource.scope, ...extraScopes] });
  if (resource.sessionCookie) requirements.push({ sessionCookie: [] });
  // OpenAPI reads an empty list as "no credential needed".
  if (requirements.length === 0)
    throw new Error(
      `${method.toUpperCase()} ${path} would accept no credential: its callers (${who}) and its resource share none.`,
    );
  return requirements;
}

/**
 * Keeps the errors an operation can return. 400, 401, 403, 429, 500, 502 and
 * 503 belong to every route that reads a credential and a database: 502 too,
 * since a route reaches the query engine through services that do not show
 * it, so it is never pruned (get_goals reads goals through queryDataset).
 * The rest follow from what the route does: 413 needs a request body; 414 a
 * path or query parameter; 404 a path parameter, a query parameter or a
 * body that names something that can be missing; 409 a method that changes
 * state. `also` adds a 409 on a read that these rules cannot see.
 */
export function errorsOf(
  method: string,
  operation: Json,
  also: readonly number[],
): Set<string> {
  const parameters = Array.isArray(operation["parameters"])
    ? (operation["parameters"] as { in?: string }[])
    : [];
  const body = operation["requestBody"] !== undefined;
  const path = parameters.some((parameter) => parameter.in === "path");
  const query = parameters.some((parameter) => parameter.in === "query");
  const keep = new Set<string>(["502"]);
  if (body) keep.add("413");
  if (path || query) keep.add("414");
  if (path || query || body) keep.add("404");
  if (method !== "get") keep.add("409");
  for (const status of also) keep.add(String(status));
  return keep;
}

/**
 * A route that says it is public (`security: []`) or only a browser session
 * may call it keeps that. Every other operation takes the credentials its
 * resource and its declared callers accept, whatever the route listed.
 */
function keepsOwnSecurity(own: unknown): boolean {
  if (!Array.isArray(own)) return false;
  return own.every(
    (requirement: Record<string, unknown>) =>
      Object.keys(requirement).length === 1 && "sessionCookie" in requirement,
  );
}

const PRUNABLE = ["404", "409", "413", "414", "502"];

/** Adds tags, credentials and per-operation errors; every operation must carry a summary and an area. */
export function finishOperations(
  document: { paths: Record<string, unknown> },
  resource: Resource,
  fallbackDocs: Record<string, { summary: string; description?: string }> = {},
): void {
  const unseen = new Set(operationCallers.keys());
  for (const [path, item] of Object.entries(document.paths)) {
    const pathItem = item as Record<string, Json>;
    for (const method of METHODS) {
      const operation = pathItem[method];
      if (operation === undefined) continue;
      const id = String(operation["operationId"]);
      const fallback = fallbackDocs[id];
      if (operation["summary"] === undefined && fallback !== undefined)
        Object.assign(operation, fallback);
      const tag = tagFor(path);
      if (tag === undefined)
        throw new Error(`${method.toUpperCase()} ${path} belongs to no tag.`);
      operation["tags"] = [tag];
      const who = operationCallers.get(id);
      unseen.delete(id);
      if (who !== undefined && keepsOwnSecurity(operation["security"]))
        throw new Error(
          `${id} declares its callers and its own security: keep one.`,
        );
      if (who === undefined && !keepsOwnSecurity(operation["security"]))
        throw new Error(
          `${id} (${method.toUpperCase()} ${path}) declares no callers: add callers(...) beside its route.`,
        );
      if (who !== undefined && !keepsOwnSecurity(operation["security"]))
        operation["security"] = securityRequirements(
          resource,
          method,
          path,
          who,
          operationScopes.get(id) ?? [],
        );
      const also = derivedErrors.get(id);
      const responses = operation["responses"] as Json | undefined;
      if (also !== undefined && responses !== undefined) {
        const keep = errorsOf(method, operation, also);
        operation["responses"] = Object.fromEntries(
          Object.entries(responses).filter(
            ([status]) => !PRUNABLE.includes(status) || keep.has(status),
          ),
        );
      }
    }
  }
  if (unseen.size > 0)
    throw new Error(
      `Callers are declared for operations the document lacks: ${[...unseen].join(", ")}.`,
    );
}
