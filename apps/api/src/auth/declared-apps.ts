import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type {
  AppDeclaration,
  ProjectAccess,
} from "../access/project-access.js";
import { APP_SCOPE_CEILING, appClientIdOf, appOfClient } from "./client-ids.js";

export { appClientIdOf, appOfClient } from "./client-ids.js";

/** The declaration of the app a client id names, or undefined: not an app, or no longer declared. */
export function declaredApp(
  access: ProjectAccess,
  clientId: string,
): AppDeclaration | undefined {
  const name = appOfClient(clientId);
  return name === null ? undefined : access.apps?.get(name);
}

/** Every origin a declared app's browser code calls from, for CORS and the origin check. */
export function appOrigins(access: ProjectAccess): ReadonlySet<string> {
  return new Set(
    [...(access.apps?.values() ?? [])].flatMap((app) => app.origins ?? []),
  );
}

/** Why an app's request breaks the declaration, as an OAuth error, or null when it keeps to it. */
export type AppRefusal = { error: string; description: string } | null;

/**
 * What an app may ask the authorization endpoint for, beyond what the
 * provider checks itself: declared now, the /api/v1 resource alone, PKCE with
 * S256 named, one of its declared redirect URIs exactly, and scopes among its
 * declared ones, which mb check and the api hold to APP_SCOPE_CEILING.
 */
export function appAuthorizeRefusal(
  access: ProjectAccess,
  query: Record<string, unknown>,
  apiResource: string,
): AppRefusal {
  const clientId = query.client_id;
  if (typeof clientId !== "string" || appOfClient(clientId) === null)
    return null;
  const app = declaredApp(access, clientId);
  if (app === undefined)
    return {
      error: "invalid_client",
      description: "This app is not declared in the project.",
    };
  if (query.resource !== apiResource)
    return {
      error: "invalid_target",
      description: `resource must be ${apiResource}.`,
    };
  if (query.code_challenge_method !== "S256")
    return {
      error: "invalid_request",
      description: "code_challenge_method must be S256.",
    };
  if (
    typeof query.redirect_uri !== "string" ||
    !app.redirect_uris.includes(query.redirect_uri)
  )
    return {
      error: "invalid_request",
      description: "redirect_uri must be one the project declares, exactly.",
    };
  return scopeRefusal(app, query.scope);
}

/**
 * What an app may ask the token endpoint for: declared now, the code or the
 * refresh grant, the /api/v1 resource alone, and no scope beyond its own.
 */
export function appTokenRefusal(
  access: ProjectAccess,
  body: Record<string, unknown>,
  resources: readonly unknown[],
  apiResource: string,
): AppRefusal {
  const clientId = body.client_id;
  if (typeof clientId !== "string" || appOfClient(clientId) === null)
    return null;
  const app = declaredApp(access, clientId);
  if (app === undefined)
    return {
      error: "invalid_client",
      description: "This app is not declared in the project.",
    };
  if (
    body.grant_type !== "authorization_code" &&
    body.grant_type !== "refresh_token"
  )
    return {
      error: "unauthorized_client",
      description: "An app uses the authorization code and refresh grants.",
    };
  if (!resources.every((resource) => resource === apiResource))
    return {
      error: "invalid_target",
      description: `resource must be ${apiResource}.`,
    };
  return scopeRefusal(app, body.scope);
}

function scopeRefusal(app: AppDeclaration, scope: unknown): AppRefusal {
  if (scope === undefined) return null;
  const asked = typeof scope === "string" ? scope.split(" ") : [];
  const beyond = asked.find(
    (each) =>
      each !== "" &&
      (!APP_SCOPE_CEILING.includes(each) || !app.scopes.includes(each)),
  );
  return typeof scope !== "string" || beyond !== undefined
    ? {
        error: "invalid_scope",
        description: `An app asks only for its declared read scopes: ${app.scopes.join(" ")}.`,
      }
    : null;
}

/**
 * What the api does at start (main.ts), and the only place an app's client is
 * made, changed or removed: each declared app becomes the public client
 * app:<name> with its redirect URIs and scopes, linked to the /api/v1 resource
 * and to nothing else. An app no longer declared is disabled, and its
 * consents, refresh and access tokens and pending codes are deleted in the same
 * transaction, so none of its tokens works again (a token rests on a consent
 * made before it, revocation.ts) even if the name is declared again later.
 * `scope` limits which clients it may remove, by client id: all of them (null)
 * in the api, a few in a test that shares its database.
 */
export async function syncDeclaredApps(
  pool: Pool,
  access: ProjectAccess,
  apiResource: string,
  scope: readonly string[] | null = null,
): Promise<void> {
  const apps = [...(access.apps?.values() ?? [])];
  const kept = apps.map((app) => appClientIdOf(app.name));
  const client = await pool.connect();
  try {
    await client.query("begin");
    const { rows } = await client.query<{ client_id: string }>(
      `update oauth_client set disabled = true, updated_at = now()
       where client_id like 'app:%' and ($1::text[] is null or client_id = any($1))
         and not (client_id = any($2))
       returning client_id`,
      [scope, kept],
    );
    const removed = rows.map((row) => row.client_id);
    if (removed.length > 0) {
      for (const table of [
        "oauth_consent",
        "oauth_refresh_token",
        "oauth_access_token",
      ])
        await client.query(
          `delete from ${table} where client_id = any($1)`,
          [removed],
        );
      // A code is a verification row whose JSON names the client
      // (src/services/connections.ts reads it the same way).
      await client.query(
        `delete from verification
         where value like '{"type":"authorization_code",%'
           and (case when value like '{"type":"authorization_code",%' then value::jsonb end)#>>'{query,client_id}' = any($1)`,
        [removed],
      );
      await client.query(
        "delete from oauth_client_resource where client_id = any($1)",
        [removed],
      );
    }
    for (const app of apps) {
      const clientId = appClientIdOf(app.name);
      await client.query(
        `insert into oauth_client (id, client_id, name, redirect_uris,
           token_endpoint_auth_method, application_type, grant_types,
           response_types, scopes, client_credentials_scopes, require_pkce,
           disabled, skip_consent, created_at, updated_at)
         values ($1, $2, $3, $4, 'none', 'web',
           '{authorization_code,refresh_token}', '{code}', $5, '{}', true,
           false, false, now(), now())
         on conflict (client_id) do update set name = excluded.name,
           redirect_uris = excluded.redirect_uris, scopes = excluded.scopes,
           disabled = false, updated_at = now()`,
        [randomUUID(), clientId, app.name, app.redirect_uris, app.scopes],
      );
      await client.query(
        `delete from oauth_client_resource
         where client_id = $1 and resource_id <> $2`,
        [clientId, apiResource],
      );
      await client.query(
        `insert into oauth_client_resource (id, client_id, resource_id, created_at)
         values ($1, $2, $3, now()) on conflict do nothing`,
        [randomUUID(), clientId, apiResource],
      );
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
}
