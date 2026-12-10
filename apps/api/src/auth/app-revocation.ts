import { createHash, randomUUID } from "node:crypto";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { createLocalJWKSet, jwtVerify } from "jose";
import type { Pool, PoolClient } from "pg";
import type { Principal } from "../access/principal.js";
import type { ProjectAccess } from "../access/project-access.js";
import type { AuditLog } from "../audit/audit-log.js";
import { endGrant } from "../services/connections.js";
import { appOfClient } from "./client-ids.js";
import { ACCESS_TOKEN_SECONDS } from "./oauth.js";
import { CLOCK_TOLERANCE_SECONDS } from "./revocation.js";

/** Where the provider serves revocation, under AUTH_BASE_PATH (routes.ts). */
export const REVOKE_PATH = "/oauth2/revoke";

export type AppRevocationDeps = {
  /** The pool with a deadline on every statement, as the connections service uses. */
  pool: Pool;
  access: ProjectAccess;
  audit: AuditLog;
  /** The issuer (`<origin>/api/auth`) and the /api/v1 audience an app's access token names. */
  issuer: string;
  apiResource: string;
};

/** A grant an app's token belongs to: the person and the app's client. */
type Grant = { userId: string; clientId: string };

const refusal = (error: string, description: string) =>
  new APIError("BAD_REQUEST", { error, error_description: description });

/**
 * RFC 7009 token revocation, for declared apps only (docs/decisions/auth.md,
 * declared apps). A declared app is a public client: it sends its client_id
 * and the token in a form, with no secret, and the token is what proves the
 * grant is the app's to end. Either of its tokens ends the whole grant, as a
 * person ending the connection under Settings does (endGrant, in one
 * transaction behind the person's issuance barrier, audited as
 * revoke_connection before and after): the consent, every access and refresh
 * token, the pending codes, and a revocation row that refuses every access
 * token already issued at its next request.
 *
 * This hook answers every request to the path, so the provider's own
 * revocation, which keeps the consent and cannot end a JWT, never runs. A
 * client that is not a declared app (a connector, the CLI, a service account,
 * an app the project no longer declares) is refused with unauthorized_client
 * before the token is read, and nothing changes. For a declared app the answer
 * is 200 with no body whether the token was its own live token, another
 * client's, expired or never issued, so the answer never says whether a token
 * exists; only the app's own token has an effect.
 */
export function appRevocation(deps: AppRevocationDeps): BetterAuthPlugin {
  return {
    id: "app-revocation",
    hooks: {
      before: [
        {
          matcher: (context) => context.path === REVOKE_PATH,
          handler: createAuthMiddleware(async (context) => {
            const request = context.request;
            const type = request?.headers.get("content-type") ?? "";
            if (
              request === undefined ||
              !type.toLowerCase().includes("application/x-www-form-urlencoded")
            )
              throw refusal(
                "invalid_request",
                "Send the revocation as application/x-www-form-urlencoded.",
              );
            const form = new URLSearchParams(await request.clone().text());
            const clientIds = form.getAll("client_id");
            const clientId = clientIds[0] ?? "";
            if (clientIds.length !== 1 || clientId === "")
              throw refusal("invalid_request", "client_id is required, once.");
            const app = appOfClient(clientId);
            if (app === null || !deps.access.apps.has(app))
              throw refusal(
                "unauthorized_client",
                "Token revocation is served to the apps the project declares in access/apps.yml. Any other connection is ended under Settings.",
              );
            const tokens = form.getAll("token");
            const token = tokens[0] ?? "";
            if (tokens.length !== 1 || token === "")
              throw refusal("invalid_request", "token is required, once.");
            const adapter = context.context.adapter;
            const grant =
              (await ofRefreshToken(deps.pool, token)) ??
              (await ofAccessToken(
                () =>
                  adapter.findMany<{
                    id: string;
                    publicKey: string;
                    alg: string | null;
                    expiresAt: Date | null;
                  }>({
                    model: "jwks",
                    select: ["id", "publicKey", "alg", "expiresAt"],
                  }),
                token,
                deps,
              ));
            if (grant?.clientId === clientId) await end(deps, grant);
            return new Response(null, {
              status: 200,
              headers: { "cache-control": "no-store" },
            });
          }),
        },
      ],
    },
  };
}

/** The grant a refresh token belongs to, rotated ones included, or null. */
async function ofRefreshToken(
  pool: Pool,
  token: string,
): Promise<Grant | null> {
  const { rows } = await pool.query<{ user_id: string; client_id: string }>(
    "select user_id, client_id from oauth_refresh_token where token = $1",
    [createHash("sha256").update(token).digest("base64url")],
  );
  const row = rows[0];
  return row === undefined
    ? null
    : { userId: row.user_id, clientId: row.client_id };
}

/**
 * The grant an access token belongs to, or null: a token this issuer signed
 * for /api/v1, with a key it still publishes, that has not expired. Its
 * signature is checked, so a forged token can name no one's grant.
 */
async function ofAccessToken(
  keys: () => Promise<
    {
      id: string;
      publicKey: string;
      alg: string | null;
      expiresAt: Date | null;
    }[]
  >,
  token: string,
  deps: Pick<AppRevocationDeps, "issuer" | "apiResource">,
): Promise<Grant | null> {
  if (token.split(".").length !== 3) return null;
  const cutoff = Date.now() - ACCESS_TOKEN_SECONDS * 1000;
  const published = createLocalJWKSet({
    keys: (await keys())
      .filter(
        (row) =>
          row.expiresAt === null || new Date(row.expiresAt).getTime() > cutoff,
      )
      .map((row) => {
        const jwk: unknown = JSON.parse(row.publicKey);
        return {
          ...(typeof jwk === "object" ? jwk : {}),
          alg: row.alg ?? undefined,
          kid: row.id,
        };
      }),
  });
  try {
    const { payload } = await jwtVerify(token, published, {
      algorithms: ["EdDSA"],
      issuer: deps.issuer,
      audience: deps.apiResource,
      typ: "at+jwt",
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      maxTokenAge: ACCESS_TOKEN_SECONDS,
      requiredClaims: ["exp", "iat", "sub", "azp"],
    });
    const { sub, azp } = payload;
    return typeof sub === "string" && typeof azp === "string"
      ? { userId: sub, clientId: azp }
      : null;
  } catch {
    return null;
  }
}

/** Ends the grant and records it, as a person's revoke under Settings is recorded. */
async function end(deps: AppRevocationDeps, grant: Grant): Promise<void> {
  const principal: Principal = {
    kind: "person",
    id: grant.userId,
    roles: [],
    attributes: {},
    via: "api",
    client_id: grant.clientId,
  };
  const requestId = randomUUID();
  const record = (status: string, reason?: string) =>
    deps.audit.record({
      principal,
      requestId,
      action: "revoke_connection",
      resource: { kind: "person", id: grant.userId },
      decision: "allow",
      status,
      ...(reason === undefined ? {} : { reason }),
    });
  const unavailable = () =>
    new APIError("SERVICE_UNAVAILABLE", {
      error: "temporarily_unavailable",
      error_description: "The grant could not be ended. Retry in a minute.",
    });
  try {
    await record("decided", "app_revocation");
  } catch {
    throw unavailable();
  }
  let consent: string | null;
  try {
    consent = await transaction(deps.pool, async (db) => {
      // Issuance takes this same barrier before it claims a code.
      await db.query('select id from "user" where id = $1 for update', [
        grant.userId,
      ]);
      const { rows } = await db.query<{ id: string }>(
        "select id from oauth_consent where user_id = $1 and client_id = $2",
        [grant.userId, grant.clientId],
      );
      await endGrant(db, { ...grant, sessionId: null });
      return rows[0]?.id ?? null;
    });
  } catch {
    await record("error").catch(() => undefined);
    throw unavailable();
  }
  try {
    await record(
      "ok",
      consent === null
        ? "connection already ended"
        : `connection consent_${consent}`,
    );
  } catch {
    throw unavailable();
  }
}

/** The work in one transaction on its own connection, retried once on a deadlock. */
async function transaction<T>(
  pool: Pool,
  work: (db: PoolClient) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    const db = await pool.connect();
    try {
      await db.query("begin");
      const done = await work(db);
      await db.query("commit");
      return done;
    } catch (error) {
      await db.query("rollback");
      if (
        attempt === 0 &&
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "40P01"
      )
        continue;
      throw error;
    } finally {
      db.release();
    }
  }
}
