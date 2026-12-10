import type { Resource } from "../auth/authenticate.js";
import { APP_SCOPE_CEILING } from "../auth/client-ids.js";
import {
  ACCESS_WRITE_SCOPE,
  DATA_SCOPE,
  OPS_WRITE_SCOPE,
} from "../auth/oauth.js";
import { AUTH_BASE_PATH } from "../auth/routes.js";
import { derivedErrors, operationScopes } from "./validation.js";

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
    description: "A person's notifications and how they are delivered.",
    prefixes: ["/me/notifications", "/me/notification-settings"],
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
      "Pages, reports and their exports, the navigation shell and the cache version.",
    prefixes: [
      "/pages",
      "/reports",
      "/page-exports",
      "/page-export-render",
      "/shell",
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
    prefixes: ["/actions"],
  },
  {
    name: "Sync",
    description: "Syncs of published marts to a destination, and their review.",
    prefixes: ["/sync", "/verify"],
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

/**
 * What each scope lets a client do. A declared app holds only the first
 * three (APP_SCOPE_CEILING); the write scopes come from the device flow for
 * the CLI, at most one hour, never with a refresh token.
 */
export const SCOPE_DESCRIPTIONS: Record<string, string> = {
  profile: "Read the signed-in person's name and profile (GET /api/v1/me).",
  offline_access:
    "Receive a refresh token, so the grant lasts up to 30 days without asking the person again.",
  [DATA_SCOPE]:
    "Read the metrics, dimensions and data the person's roles let them read.",
  [OPS_WRITE_SCOPE]:
    "Queue operational jobs, including rolling back what the stack serves. Never granted to a declared app or a service account.",
  [ACCESS_WRITE_SCOPE]:
    "Invite people, change their roles and change team curation. At most one hour, no refresh token. Never granted to a declared app.",
};

/** The scopes a declared app may hold; the rest are for the CLI. */
export const APP_SCOPES: readonly string[] = APP_SCOPE_CEILING;

export function oauth2Scheme() {
  return {
    type: "oauth2" as const,
    description:
      "OAuth 2.1 authorization code flow with PKCE (S256), for apps a project declares in access/apps.yml and for the CLI. The token names this API as its audience. A declared app holds only profile, offline_access and metrics:read, and reads only.",
    flows: {
      authorizationCode: {
        authorizationUrl: `${AUTH_BASE_PATH}/oauth2/authorize`,
        tokenUrl: `${AUTH_BASE_PATH}/oauth2/token`,
        refreshUrl: `${AUTH_BASE_PATH}/oauth2/token`,
        scopes: SCOPE_DESCRIPTIONS,
      },
    },
  };
}

export const SECURITY_SCHEMES_DESCRIPTIONS = {
  bearerAuth:
    "A bearer token that is not an OAuth access token from the flow above: a service account's API key (mb_ prefix) or an access token made from its signing key. Send it as Authorization: Bearer <token>.",
  sessionCookie:
    "The browser session of a signed-in person. Only the web app calls with it; its writes also pass the same-origin check.",
} as const;

/**
 * The credentials an operation accepts, from the Resource its routes
 * authenticate against: a bearer token always, an OAuth token for the
 * resource's scope (and any write scope the service checks), and the session
 * cookie where the resource reads it (authenticate.ts).
 */
export function securityRequirements(
  resource: Resource,
  extraScopes: readonly string[] = [],
) {
  return [
    { bearerAuth: [] as string[] },
    { oauth2: [resource.scope, ...extraScopes] },
    ...(resource.sessionCookie ? [{ sessionCookie: [] as string[] }] : []),
  ];
}

/**
 * Keeps the errors an operation can return. 400, 401, 403, 429, 500 and 503
 * belong to every route that reads a credential and a database. The rest
 * follow from what the route does: 413 needs a request body; 414 a path or
 * query parameter; 404 a path parameter, a query parameter or a body that
 * names something that can be missing; 409 a method that changes state;
 * 502 a call to the query engine. `also` adds a 409 on a read or a 502 that
 * these rules cannot see.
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
  const keep = new Set<string>();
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
 * resource accepts, whatever the route listed on its own.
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
      if (!keepsOwnSecurity(operation["security"]))
        operation["security"] = securityRequirements(
          resource,
          operationScopes.get(id) ?? [],
        );
      const also = derivedErrors.get(id);
      const responses = operation["responses"] as Json | undefined;
      if (also !== undefined && responses !== undefined) {
        const keep = errorsOf(method, operation, also);
        for (const status of PRUNABLE)
          if (!keep.has(status)) Reflect.deleteProperty(responses, status);
      }
    }
  }
}
