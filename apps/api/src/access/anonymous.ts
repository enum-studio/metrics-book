import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import schema from "./schemas/anonymous.schema.json" with { type: "json" };
import { readAccessFile } from "./project-access.js";
import type { Principal } from "./principal.js";
import { loadDatasetCatalog } from "./catalog.js";
import { isMapTilePath } from "./map-tile-path.js";

export type AnonymousAccess = { version: 1; roles: string[] };
const validate = new Ajv2020().compile<AnonymousAccess>(schema);
export function loadAnonymous(
  root: string,
  flag?: string,
): AnonymousAccess | null {
  if (flag !== undefined && !["", "0", "1"].includes(flag))
    throw new Error("ALLOW_ANONYMOUS_ACCESS must be 1, 0 or unset");
  if (flag !== "1") return null;
  const present = existsSync(join(root, "access/anonymous.yml"));
  if (
    !present ||
    readFileSync(join(root, "access/anonymous.yml"), "utf8").trim() === ""
  )
    throw new Error(
      "ALLOW_ANONYMOUS_ACCESS=1 needs access/anonymous.yml; refusing to start",
    );
  const access = readAccessFile(root, "access/anonymous.yml", validate);
  loadDatasetCatalog(root, true);
  return access;
}

// This list grants a door, never a data permission. Cerbos still decides the latter.
const READ_PATHS = [
  /^\/api\/v1\/catalog\/models\/[a-z][a-z0-9_]{0,127}\/(?:pages|sql|tests)$/u,
  /^\/api\/v1\/catalog\/models\/[a-z_][a-z0-9_]{0,127}\/(?:preview|profile)$/u,
  /^\/api\/v1\/catalog\/raw-tables\/raw_[a-z_][a-z0-9_]{0,123}\.[a-z_][a-z0-9_]{0,127}\/preview$/u,
  /^\/api\/v1\/catalog\/raw-tables\/raw_sample_ecommerce\.[a-z_][a-z0-9_]{0,127}\/profile$/u,
  /^\/api\/v1\/(me|search|catalog\/(?:tree|sources|syncs|policy-tags(?:\/[a-z][a-z0-9_]{0,62})?|models(?:\/folders)?)|metrics\/[^/]+(?:\/values)?|metrics\/[^/]+\/[^/]+\/(?:bridge|drivers)|book(?:\/areas\/[a-z][a-z0-9_]*)?|goals|map-tiles|quality|quality\/(?:metric|model|dataset|source)\/[^/]+|quality\/page\/.+|datasets\/[^/]+|terms\/[^/]+|lineage\/[^/]+|reports(?:\/.+\.html(?:\/definition|\/preview)?)?|shell|pages\/.+|query-results\/[^/]+)$/u,
  // The questions the demo's assistant answers. No other route of Ask AI opens.
  /^\/api\/v1\/ask-in-search\/prepared$/u,
  /^\/$/u,
  /^\/catalog(?:\/.*)?$/u,
  /^\/search$/u,
  // These return only the SPA. The demo renders synthetic settings in the browser.
  /^\/settings(?:\/(?:connections|notifications|following|alerts|quality))?$/u,
  /^\/admin\/(?:access|people|service-accounts|connections|audit|ops|curation|warehouse-resources)$/u,
  /^\/reports(?:\/.*)?$/u,
  /^\/pages(?:\/.*)?$/u,
  /^\/book(?:\/.*)?$/u,
  // The Guides overview alone: a guide itself is a page, under /pages/.
  /^\/guides$/u,
  /^\/goals$/u,
  /^\/assets\/[^/]+$/u,
  /^\/report-frame$/u,
  /^\/nav-frame$/u,
];
export function isPageExportRequest(method: string, path: string): boolean {
  return method === "POST" && /^\/api\/v1\/pages\/.+\/export$/u.test(path);
}

/** A page's data read (POST /api/v1/pages/{path}/read): its queries, decided by Cerbos each. */
export function isPageReadRequest(method: string, path: string): boolean {
  return method === "POST" && /^\/api\/v1\/pages\/.+\/read$/u.test(path);
}

/**
 * The rows behind a number (POST /api/v1/metrics/{name}/rows): queries of the
 * reader's own, each decided by Cerbos as POST /api/v1/query is.
 */
export function isMetricRowsRequest(method: string, path: string): boolean {
  return method === "POST" && /^\/api\/v1\/metrics\/[^/]+\/rows$/u.test(path);
}

/** An app's screens, and the token its page asks for. The gate judges the decoded path. */
const APP_SCREEN = /^\/apps\/([a-z][a-z0-9_]{0,62})(?:\/.*)?$/u;
const APP_TOKEN = /^\/api\/v1\/apps\/([a-z][a-z0-9_]{0,62})\/token$/u;

/** The app whose screen or token this request is for, as a guest may ask for them. */
function guestApp(method: string, path: string): string | undefined {
  if (["GET", "HEAD"].includes(method)) return APP_SCREEN.exec(path)?.[1];
  return method === "POST" ? APP_TOKEN.exec(path)?.[1] : undefined;
}

/** An action by its name: a press of it, and what its dialog asks before one. */
const ACTION = /^\/api\/v1\/actions\/([a-z][a-z0-9_]{0,62})$/u;
/** Where one send stands. */
const ACTION_SEND =
  /^\/api\/v1\/actions\/sends\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

/**
 * `guestApps` are the apps whose file has a permission with `guests: true`, and
 * `guestActions` the actions that take guests. Every other app and action answers a
 * visitor as it did before there were guests, and so does each of these to one without
 * a guest's cookie (rest/actions.ts).
 */
export function anonymousMayReach(
  method: string,
  path: string,
  guestApps?: ReadonlySet<string>,
  guestActions?: ReadonlySet<string>,
): boolean {
  const app = guestApp(method, path);
  if (app !== undefined) return guestApps?.has(app) === true;
  const action = ACTION.exec(path)?.[1];
  if (action !== undefined)
    return (
      ["GET", "POST"].includes(method) && guestActions?.has(action) === true
    );
  if (ACTION_SEND.test(path))
    return method === "GET" && (guestActions?.size ?? 0) > 0;
  if (path === "/api/mcp") return ["GET", "POST", "DELETE"].includes(method);
  if (path === "/api/v1/query") return method === "POST";
  if (isPageExportRequest(method, path)) return true;
  if (isPageReadRequest(method, path)) return true;
  if (isMetricRowsRequest(method, path)) return true;
  return (
    ["GET", "HEAD"].includes(method) &&
    (READ_PATHS.some((pattern) => pattern.test(path)) || isMapTilePath(path))
  );
}
export function anonymousPrincipal(
  access: AnonymousAccess,
  via: Principal["via"],
): Principal {
  return {
    kind: "anonymous",
    id: "anonymous",
    roles: [...access.roles],
    attributes: {},
    via,
    client_id: null,
  };
}
