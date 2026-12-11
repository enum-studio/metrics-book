import { ACCESS_WRITE_SCOPE } from "../auth/oauth.js";
import { callers } from "../rest/validation.js";
import { type Context, Hono } from "hono";
import type { AppEnv } from "../app.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import type { AuditRead } from "../services/audit-read.js";
import type { Connections } from "../services/connections.js";
import { answer, credentialRefusal, describeAdmin } from "./routes.js";
import {
  auditPage,
  auditParameters,
  connectionList,
  revokedConnection,
} from "./shapes.js";

// Who may call these (createAdminActions in services/admin-action.ts decides): a person's own browser session or the CLI, never a service account or another client.
callers("own_sign_in", "list_connections", "revoke_connection", "read_audit");

/**
 * /api/v1/admin/connections and /api/v1/admin/audit: thin adapters over the
 * connection and audit services, which ask Cerbos and write the audit rows.
 * Each route checks its own credential first; a route is served only for a
 * service that is given.
 */
export function connectionRoutes(
  authenticate: Authenticate,
  resource: Resource,
  services: { connections?: Connections; audit?: AuditRead },
  /** The answer to a request a browser made from another site, or null (app.ts). */
  crossSite: (c: Context) => Response | null,
): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const { connections, audit } = services;
  const json = (c: Context<AppEnv>, body: object) =>
    c.json(body, 200, { "cache-control": "no-store" });

  if (connections !== undefined) {
    routes.get(
      "/connections",
      describeAdmin(
        "list_connections",
        "List every person's live connections",
        200,
        async (c: Context<AppEnv, "/connections">) => {
          const principal = await authenticate(c, resource);
          return (
            credentialRefusal(c, principal) ??
            crossSite(c) ??
            answer(c, async () =>
              json(c, await connections.list(principal, c.get("requestId"))),
            )
          );
        },
        { response: connectionList, scope: ACCESS_WRITE_SCOPE },
      ),
    );

    routes.delete(
      "/connections/:id",
      describeAdmin(
        "revoke_connection",
        "Revoke a connection",
        200,
        async (c: Context<AppEnv, "/connections/:id">) => {
          const principal = await authenticate(c, resource);
          return (
            credentialRefusal(c, principal) ??
            crossSite(c) ??
            answer(c, async () =>
              json(
                c,
                await connections.revoke(
                  principal,
                  c.get("requestId"),
                  c.req.param("id"),
                ),
              ),
            )
          );
        },
        { response: revokedConnection, scope: ACCESS_WRITE_SCOPE },
      ),
    );
  }

  if (audit !== undefined)
    routes.get(
      "/audit",
      describeAdmin(
        "read_audit",
        "Read the audit log",
        200,
        async (c: Context<AppEnv, "/audit">) => {
          const principal = await authenticate(c, resource);
          return (
            credentialRefusal(c, principal) ??
            crossSite(c) ??
            answer(c, async () =>
              json(
                c,
                await audit.read(
                  principal,
                  c.get("requestId"),
                  new Map(Object.entries(c.req.queries())),
                ),
              ),
            )
          );
        },
        { response: auditPage, parameters: auditParameters },
      ),
    );

  return routes;
}
