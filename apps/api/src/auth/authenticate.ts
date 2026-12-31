import type { Pool } from "pg";
import { createPageExportRender } from "./page-export-render.js";
import type { AppEnv } from "../app.js";
import { databaseRolesForUser } from "../access/database-access.js";
import { describeError } from "./database-errors.js";
import { failureBucket } from "./client-address.js";
import { getCookie } from "hono/cookie";
import { anonymousMayReach, anonymousPrincipal } from "../access/anonymous.js";
import type { Context } from "hono";
import type { Taken } from "../services/rate-limit.js";
import { HTTPException } from "hono/http-exception";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { BlockList, isIP } from "node:net";
import {
  createLocalJWKSet,
  decodeProtectedHeader,
  errors,
  type JWTVerifyGetKey,
  jwtVerify,
} from "jose";
import type { Connection, Principal } from "../access/principal.js";
import { WELL_KNOWN_PROTECTED_RESOURCE } from "../http/public-paths.js";
import {
  API_KEY_RATE_LIMIT,
  type ApiKeyRuntime,
  apiKeyPrincipalId,
  appReadKeyId,
  appWorkKeyId,
  isAppRead,
  isAppWork,
  failurePrincipalId,
  findLiveApiKey,
  isApiKey,
  stampUsed,
} from "./api-keys.js";
import { type Auth, sessionCookieName } from "./auth.js";
import {
  ACCESS_TOKEN_SECONDS,
  DATA_SCOPE,
  needsConsent,
  oauthResources,
  RESTRICTED_SCOPES,
} from "./oauth.js";
import { clientAddress } from "./client-address.js";
import { CLOCK_TOLERANCE_SECONDS, connectionEnded } from "./revocation.js";
import { APP_SCOPE_CEILING, appOfClient } from "./client-ids.js";
import { AUTH_BASE_PATH } from "./routes.js";
import { type CredentialHold, credentialKey } from "./credential-hold.js";
import { parseCookies } from "better-auth/cookies";
import {
  accountOfClient,
  clientIdOf,
  KEY_CLAIM,
  ROLE_CLAIM,
  keyExpiry,
  keyIsLive,
  SERVICE_ACCOUNT_TOKEN_SECONDS,
} from "./service-accounts.js";

/** A place a request can be authenticated for: what a token must name, and which credentials count. */
export type Resource = {
  /** The audience a token must name, exactly. */
  url: string;
  via: "mcp" | "api";
  /** Whether the session cookie is a credential here: an ambient one, so only where the SPA calls. */
  sessionCookie: boolean;
  /** The RFC 9728 document a refused client is pointed at, if this resource serves one. */
  metadataUrl: string | null;
  scope: string;
};

/**
 * The two resources tokens are made for (oauth.ts). A project open without
 * sign-in takes no new client, so it `offersSignIn` to none: its connector has
 * no document to point at. A credential is checked the same either way.
 */
export function resourcesFor(
  baseUrl: URL,
  offersSignIn = true,
): { mcp: Resource; api: Resource } {
  const { mcp, api } = oauthResources(baseUrl);
  return {
    mcp: {
      url: mcp,
      via: "mcp",
      sessionCookie: false,
      metadataUrl: offersSignIn
        ? `${baseUrl.origin}${WELL_KNOWN_PROTECTED_RESOURCE}${new URL(mcp).pathname}`
        : null,
      scope: DATA_SCOPE,
    },
    api: {
      url: api,
      via: "api",
      sessionCookie: true,
      metadataUrl: null,
      scope: DATA_SCOPE,
    },
  };
}

/** How long the key set read from Postgres is used, and how soon an unknown `kid` may make it be read again. */
const KEY_CACHE_SECONDS = 60;
const KEY_RELOAD_SECONDS = 5;

type Reason = "invalid_token" | "insufficient_scope";

/**
 * The WWW-Authenticate value that sends a client to the resource's metadata
 * (RFC 9728), naming the reason when a credential was presented (RFC 6750).
 */
export function challenge(resource: Resource, reason?: Reason): string {
  const parts = [
    ...(reason === undefined ? [] : [`error="${reason}"`]),
    ...(reason === "insufficient_scope" ? [`scope="${resource.scope}"`] : []),
    ...(resource.metadataUrl === null
      ? []
      : [`resource_metadata="${resource.metadataUrl}"`]),
  ];
  return parts.length === 0 ? "Bearer" : `Bearer ${parts.join(", ")}`;
}

function refuse(
  status: 401 | 403,
  resource: Resource,
  reason?: Reason,
): HTTPException {
  return new HTTPException(status, {
    res: Response.json(
      { error: status === 401 ? "unauthorized" : "forbidden" },
      {
        status,
        headers: {
          "www-authenticate": challenge(resource, reason),
          "cache-control": "no-store",
        },
      },
    ),
  });
}

/**
 * The database a credential is checked against did not answer in time: 503,
 * as the services answer, and the request is refused all the same.
 */
function unreachable(cause: unknown): HTTPException {
  return new HTTPException(503, {
    cause,
    res: Response.json(
      {
        error: "unavailable",
        message:
          "The api cannot check this credential right now. Retry in a few seconds.",
      },
      {
        status: 503,
        headers: { "cache-control": "no-store", "retry-after": "5" },
      },
    ),
  });
}

export type Authenticate = (
  c: Context,
  resource: Resource,
  mode?: "revalidate",
) => Promise<Principal>;

/**
 * Whether `value` carries a valid signature under `secret`, as Better Auth
 * signs a cookie: `<value>.<base64 HMAC-SHA256 of value>` (better-call's
 * getSignedCookie, which getSession runs). Computed here, with no statement.
 */
export function signedCookie(value: string, secret: string): boolean {
  const at = value.lastIndexOf(".");
  if (at < 1) return false;
  const signature = Buffer.from(value.slice(at + 1));
  if (signature.length !== 44 || !value.endsWith("=")) return false;
  const expected = Buffer.from(
    createHmac("sha256", secret).update(value.slice(0, at)).digest("base64"),
  );
  return timingSafeEqual(signature, expected);
}

/**
 * The one definition of signed in through a browser, for /api/v1 and the SPA
 * alike: the session's person with today's roles, null without a session, or
 * "removed" once database access no longer admits them. A session
 * outlives the rule that admitted it by up to a day.
 */
export async function sessionPerson(auth: Auth, headers: Headers) {
  const session = await auth.api.getSession({ headers });
  if (session === null) return null;
  const person = await databaseRolesForUser(auth.deadlinePool, session.user);
  return person === null
    ? "removed"
    : {
        id: session.user.id,
        name: session.user.name,
        email: session.user.email,
        ...person,
      };
}

/** What today's access rules read of a person, by their id. */
const STATED_USER =
  'select email, email_verified_at_sign_in as "emailVerifiedAtSignIn", domain_verified as "domainVerified", groups, provider, banned from "user" where id=$1';

/**
 * The person an app's token names, with today's roles and attributes, or null
 * once database access no longer admits them. No credential of theirs is
 * checked here: the caller has verified the statement that names them. Only the
 * person's own browser session is given such a statement (services/apps.ts), for a
 * page they have open, so they are the person alone and not an assistant of theirs.
 */
export async function statedPerson(
  pool: Pool,
  id: string,
): Promise<Principal | null> {
  const user = await pool.query<Record<string, unknown>>(STATED_USER, [id]);
  const person = await databaseRolesForUser(pool, user.rows[0]);
  return person === null
    ? null
    : {
        kind: "person",
        id,
        via: "api",
        client_id: null,
        nobody_calls: true,
        ...person,
      };
}

/**
 * Resolves a request to the person it acts for, or throws the refusal to
 * send. A Bearer access token is verified here, in process, against the
 * provider's own key set; the session cookie counts only where the resource
 * says. If an Authorization header is present it alone is looked at, so a bad
 * token is never rescued by a cookie. Roles come from today's rules; sa_role
 * can narrow them to one role the declaration still holds.
 *
 * Every way a token can be bad answers the same 401, including a person who
 * is gone or no longer named by a rule, so a refusal does not say whether
 * the person exists. At /api/v1 a bearer that starts with mb_sk_ is a service
 * account's API key (viaApiKey), and every way it can fail answers that same
 * 401. At the connector it is only a bad token.
 */
export function createAuthenticate(
  auth: Auth,
  /** Where API keys are looked up and counted (main.ts gives it the pool with a deadline); null takes no API key. */
  apiKeys: ApiKeyRuntime | null,
  /** Where a person's verified credential is held between requests (credential-hold.ts); without it, none is. */
  hold?: CredentialHold,
  /** The provider's public keys, when another check reads them too. */
  keysFor = publishedKeys(auth),
) {
  const exportRender = createPageExportRender(auth);
  const issuer = `${auth.baseUrl.origin}${AUTH_BASE_PATH}`;
  const ready =
    auth.anonymous === null
      ? Promise.resolve()
      : keysFor.refresh().then(() => {});
  const failedRead = (cause: unknown): never => {
    if (auth.anonymous === null) throw cause;
    throw unreachable(cause);
  };
  const refreshTimer =
    auth.anonymous === null
      ? undefined
      : setInterval(() => {
          void keysFor.refresh().catch((error: unknown) => {
            auth.logger.error(
              "Demo signing keys could not be refreshed",
              describeError(error),
            );
          });
        }, KEY_RELOAD_SECONDS * 1000);
  refreshTimer?.unref();

  // Last-use metadata must not prevent an otherwise valid credential from working.
  const stamp = async (...args: Parameters<typeof stampUsed>) => {
    try {
      await stampUsed(...args);
    } catch (error) {
      auth.logger.warn("Credential last-use stamp failed", {
        sqlstate:
          error instanceof Error &&
          "code" in error &&
          typeof error.code === "string"
            ? error.code
            : undefined,
      });
    }
  };

  const limited = (message: string, retryAfter: number) =>
    new HTTPException(429, {
      res: Response.json(
        { error: "rate_limited", message },
        {
          status: 429,
          headers: {
            "retry-after": String(retryAfter),
            "cache-control": "no-store",
          },
        },
      ),
    });

  /**
   * The live key and the service account it acts as, with the roles and
   * attributes the declaration gives it now, or null. The key must be live in
   * the database (api-keys.ts), its account must still declare `api_key`, it
   * must be younger than the declaration's max_key_age_days, and the client's
   * address must be in source_cidrs, exactly as for a key pair's token.
   */
  async function liveKey(
    c: Context,
    runtime: ApiKeyRuntime,
    key: string,
    resource: Resource,
  ): Promise<{ id: string; principal: Principal } | null> {
    const live = await findLiveApiKey(runtime.pool, key).catch(failedRead);
    if (live === null) return null;
    const principal = await credentialPrincipal(
      auth,
      { kind: "service_account", id: live.account, via: resource.via },
      { kind: "api_key", id: live.id },
      clientAddress(c, (await auth.$context).options),
      live.at,
    );
    return principal === null ? null : { id: live.id, principal };
  }

  /**
   * Authenticates a request that carries an API key (see liveKey).
   *
   * Every way that fails answers the same 401 and counts one failure against
   * the address. An address over its failure limit is stopped before the key
   * is looked up, with a 429 that names the address and says nothing of the
   * key: a valid key from it is refused the same, so an operator sees the
   * limit and not a "bad key". A valid key is never counted against the
   * address; it is counted against its own limit.
   */
  const admittedKeys = new WeakMap<Context, string>();
  async function viaApiKey(
    c: Context,
    runtime: ApiKeyRuntime,
    key: string,
    resource: Resource,
    mode?: "revalidate",
  ): Promise<Principal> {
    if (mode === "revalidate") {
      const live = await liveKey(c, runtime, key, resource);
      if (!live || admittedKeys.get(c) !== live.id)
        throw refuse(401, resource, "invalid_token");
      return live.principal;
    }
    const address = clientAddress(c, (await auth.$context).options);
    const failures = principalOf(failurePrincipalId(address), resource);
    const open: Taken =
      auth.anonymous === null
        ? await runtime.failureLimiter.peek(failures)
        : { allowed: true };
    if (!open.allowed)
      throw limited(
        `Too many API keys failed from this address in a minute. Retry in ${String(open.retryAfter)} seconds, and check the key the script sends.`,
        open.retryAfter,
      );
    const live = await liveKey(c, runtime, key, resource);
    if (live === null) {
      if (auth.anonymous === null) await runtime.failureLimiter.take(failures);
      throw refuse(401, resource, "invalid_token");
    }
    const { id, principal } = live;
    c.set("auditPrincipal", principal);
    // An app's server sends all its people's reads and work with one key, so
    // each is counted apart, and again in services/app-reads.ts and app-work.ts.
    const read = isAppRead(c.req.method, c.req.path);
    const work = isAppWork(c.req.method, c.req.path);
    const apart = read ? runtime.appReads : work ? runtime.appWork : undefined;
    const taken = await (apart?.limiter ?? runtime.keyLimiter)
      .take({
        ...principal,
        id: read
          ? appReadKeyId(id)
          : work
            ? appWorkKeyId(id)
            : apiKeyPrincipalId(id),
      })
      .catch(failedRead);
    if (!taken.allowed)
      throw limited(
        apart === undefined
          ? `This API key made more than ${String(API_KEY_RATE_LIMIT.limit)} requests in a minute. Retry in ${String(taken.retryAfter)} seconds.`
          : `This API key sent more than ${String(apart.perMinute)} calls of an app's ${read ? "reads" : "work and people"} in a minute. Retry in ${String(taken.retryAfter)} seconds, and stop the loop that sends them.`,
        taken.retryAfter,
      );
    await stamp(runtime.pool, id);
    admittedKeys.set(c, id);
    return principal;
  }

  async function viaToken(
    c: Context,
    token: string,
    resource: Resource,
  ): Promise<Principal> {
    const invalid = () => refuse(401, resource, "invalid_token");
    // A token that is not a JWT with a key id costs no database work.
    const kid = headerKid(token);
    if (kid === null) throw invalid();
    // The keys are read from the provider's table in process, never fetched
    // over HTTP from this api. A failure here is ours, not the caller's.
    const { payload } = await jwtVerify(token, await keysFor(kid), {
      // The signature, with the algorithm pinned: "none" and HS256 are refused.
      algorithms: ["EdDSA"],
      issuer,
      // aud holds the resource's URL: a token for the other resource, or for
      // the base URL, is refused. The string check below keeps an array
      // naming both from passing at either.
      audience: resource.url,
      // The header type of an RFC 9068 access token, which a session JWT lacks.
      typ: "at+jwt",
      // exp and iat, with a small leeway: no older than the provider makes
      // a token, and not issued in the future.
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      maxTokenAge: ACCESS_TOKEN_SECONDS,
      requiredClaims: ["exp", "iat"],
    }).catch((error: unknown) => {
      if (error instanceof errors.JOSEError) throw invalid();
      throw error;
    });
    const { sub, aud, azp, sid, scope, exp, iat } = payload;
    if (
      typeof exp !== "number" ||
      typeof iat !== "number" ||
      exp - iat > ACCESS_TOKEN_SECONDS ||
      typeof aud !== "string" ||
      typeof sub !== "string" ||
      typeof azp !== "string" ||
      azp === "" ||
      typeof scope !== "string"
    )
      throw invalid();
    if (
      scope.split(" ").some((value) => RESTRICTED_SCOPES.includes(value)) &&
      azp !== "mb-cli"
    )
      throw invalid();
    // A declared app's token is for /api/v1 alone, while the project still
    // declares the app, and holds no scope beyond its declaration. (A
    // connector's token never reaches /api/v1: its audience is /api/mcp, and
    // no connector is linked to the /api/v1 resource.)
    const app = appOfClient(azp);
    if (app !== null) {
      const declared = auth.access.apps.get(app);
      if (
        declared === undefined ||
        resource.via !== "api" ||
        scope
          .split(" ")
          .some(
            (value) =>
              !APP_SCOPE_CEILING.includes(value) ||
              !declared.scopes.includes(value),
          )
      )
        throw invalid();
    }
    // A service account's token is its own client's: no person, so no session,
    // and 10 minutes at most. Any other token is a person's: the CLI's with
    // the session that approved it, a connector's with that session until it
    // ends and without one after (credentialPrincipal).
    const account = accountOfClient(azp);
    if (
      account !== null &&
      (sid !== undefined ||
        sub !== azp ||
        exp - iat > SERVICE_ACCOUNT_TOKEN_SECONDS)
    )
      throw invalid();
    if (
      account === null &&
      typeof sid !== "string" &&
      // Better Auth signs sid null once the session behind the refresh
      // token is gone; a token with no sid claim at all is still refused.
      !(sid === null && needsConsent(azp))
    )
      throw invalid();

    // A person's token is held under its own digest, checked before it is
    // resolved (credential-hold.ts); a service account's never is.
    const key =
      hold !== undefined && account === null
        ? credentialKey("token", resource.url, token)
        : undefined;
    const checked =
      key === undefined
        ? undefined
        : await hold?.check(key).catch((cause: unknown) => {
            throw unreachable(cause);
          });
    const connection: Connection =
      account === null
        ? {
            kind: "oauth",
            id: azp,
            sessionId: typeof sid === "string" ? sid : null,
            issuedAt: iat * 1000,
            expiresAt: exp * 1000,
          }
        : {
            kind: "key_pair",
            id:
              typeof payload[KEY_CLAIM] === "string" ? payload[KEY_CLAIM] : "",
            expiresAt: exp * 1000,
          };
    // A token that lasts only as long as its session is held no longer than
    // that session: its natural end writes nothing the change record sees.
    const ends: { sessionAt?: number } = {};
    const principal =
      checked?.principal ??
      (await credentialPrincipal(
        auth,
        {
          kind: account === null ? "person" : "service_account",
          id: account ?? sub,
          via: resource.via,
        },
        connection,
        clientAddress(c, (await auth.$context).options),
        new Date(),
        CLOCK_TOLERANCE_SECONDS * 1000,
        ends,
      ));
    if (principal === null) throw invalid();
    if (key !== undefined && checked !== undefined && !checked.principal)
      hold?.keep(
        key,
        checked.mark,
        checked.at,
        principal,
        Math.min(
          (exp + CLOCK_TOLERANCE_SECONDS) * 1000,
          ends.sessionAt ?? Number.POSITIVE_INFINITY,
        ),
      );
    const role = payload[ROLE_CLAIM];
    if (account !== null && role !== undefined) {
      if (typeof role !== "string" || !principal.roles.includes(role))
        throw invalid();
      principal.roles = [role];
      if (account === "report_preview" && resource.via === "api") {
        const digest = createHash("sha256").update(token).digest();
        principal.observePreviewCatalog = async (datasets) => {
          await auth.deadlinePool.query(
            "select public.page_preview_observe_catalog($1,$2,$3)",
            [digest, datasets, new Date(exp * 1000)],
          );
        };
      }
    }
    if (!scope.split(" ").includes(resource.scope))
      throw refuse(403, resource, "insufficient_scope");
    if (app !== null && !readsOnly(c)) throw refuse(403, resource);
    if (connection.kind === "key_pair")
      await stamp(auth.deadlinePool, connection.id, clientIdOf(principal.id));
    return principal.kind === "person"
      ? { ...principal, scopes: scope.split(" ") }
      : principal;
  }

  async function viaSession(
    c: Context,
    resource: Resource,
  ): Promise<Principal> {
    const variables: Partial<AppEnv["Variables"]> = c.var;
    const effective = variables.impersonationPrincipal;
    if (effective) return effective;
    // A session is held under the digest of the exact cookie that names it,
    // checked before it is resolved (credential-hold.ts).
    // Only when the header names that cookie once and both parsers read the
    // same value from it: the key must name the cookie Better Auth resolves.
    const name = sessionCookieName(auth);
    const header = c.req.header("cookie") ?? "";
    const cookie = getCookie(c, name);
    const named = header
      .split(";")
      .filter((part) => part.split("=")[0]?.trim() === name).length;
    // And only when Better Auth would accept its signature: a forged or
    // garbage cookie is refused before any database statement, as it was
    // before the hold.
    const key =
      hold === undefined ||
      cookie === undefined ||
      named !== 1 ||
      parseCookies(header).get(name) !== cookie ||
      !signedCookie(cookie, (await auth.$context).secret)
        ? undefined
        : credentialKey("session", cookie);
    const checked =
      key === undefined
        ? undefined
        : await hold?.check(key).catch((cause: unknown) => {
            throw unreachable(cause);
          });
    if (checked?.principal) return checked.principal;
    const session = await auth.api
      .getSession({ headers: c.req.raw.headers })
      .catch(failedRead);
    if (session === null) throw refuse(401, resource);
    const principal = await credentialPrincipal(
      auth,
      { kind: "person", id: session.user.id, via: "browser" },
      { kind: "session", id: session.session.id },
      null,
    );
    // A session can outlive the project rule that admitted this person.
    if (principal === null) {
      // Identity survives removal for the refusal audit, without granting access.
      c.set("auditPrincipal", {
        kind: "person",
        id: session.user.id,
        roles: [],
        attributes: {},
        via: "browser",
        client_id: null,
      });
      throw refuse(403, resource);
    }
    if (key !== undefined && checked !== undefined)
      hold?.keep(
        key,
        checked.mark,
        checked.at,
        principal,
        new Date(session.session.expiresAt).getTime(),
      );
    return principal;
  }

  const authenticate: Authenticate = async (c, resource, mode) => {
    const authorization = c.req.header("authorization");
    // A closed instance keeps its existing empty-header session behavior.
    if (
      authorization !== undefined &&
      (authorization !== "" || auth.anonymous !== null)
    ) {
      const [scheme, token, ...rest] = authorization.split(" ");
      // No bearer token sent at all is not an invalid one (RFC 6750 3.1).
      if (
        scheme?.toLowerCase() !== "bearer" ||
        token === undefined ||
        token === ""
      )
        throw refuse(401, resource);
      if (rest.length > 0) throw refuse(401, resource, "invalid_token");
      if (token.startsWith("mb_pr_")) {
        if (resource.via !== "api") throw refuse(401, resource);
        return exportRender.authenticate(c, token);
      }
      // An API key is for /api/v1 alone. Anywhere else it is read as a token
      // and fails like every bad token.
      return apiKeys !== null && isApiKey(token) && resource.via === "api"
        ? viaApiKey(c, apiKeys, token, resource, mode).catch(
            (cause: unknown) => {
              if (cause instanceof HTTPException) throw cause;
              throw unreachable(cause);
            },
          )
        : viaToken(c, token, resource);
    }
    if (
      resource.sessionCookie &&
      getCookie(c, sessionCookieName(auth)) !== undefined
    )
      return viaSession(c, resource);
    if (
      auth.anonymous !== null &&
      anonymousMayReach(
        c.req.method,
        c.req.path,
        auth.guestApps,
        auth.guestActions,
      )
    )
      return anonymousPrincipal(auth.anonymous, resource.via);
    if (resource.sessionCookie) return viaSession(c, resource);
    throw refuse(401, resource);
  };
  const checked = new WeakMap<Context, Map<string, Promise<Principal>>>();
  const prepared: Authenticate = (c, resource, mode) => {
    if (mode === "revalidate") return authenticate(c, resource, mode);
    if (auth.anonymous === null) return authenticate(c, resource);
    let resources = checked.get(c);
    if (resources === undefined) {
      resources = new Map();
      checked.set(c, resources);
    }
    const cached = resources.get(resource.url);
    if (cached !== undefined) return cached;
    const result = (async () => {
      const address = failureBucket(
        clientAddress(c, (await auth.$context).options),
      );
      auth.anonymousLimits?.checkFailures(address);
      try {
        return await authenticate(c, resource);
      } catch (error) {
        if (
          error instanceof HTTPException &&
          [401, 403, 503].includes(error.status)
        )
          auth.anonymousLimits?.failed(address);
        throw error;
      }
    })();
    resources.set(resource.url, result);
    return result;
  };
  return Object.assign(prepared, {
    ready,
    close: () => {
      clearInterval(refreshTimer);
    },
  });
}

/** Rechecks a verified credential's binding and current project rules on the bounded auth pool. */
export async function credentialPrincipal(
  auth: Auth,
  owner: Pick<Principal, "kind" | "id" | "via">,
  connection: Connection,
  address: string | null,
  at = new Date(),
  // Verified JWTs retain their clock leeway; links expire at the recorded instant.
  tokenToleranceMs = 0,
  /** Set to the end of the live session the principal lasts only as long as, when there is one. */
  ends?: { sessionAt?: number },
): Promise<Principal | null> {
  const pool = auth.deadlinePool;
  const principal: Principal = {
    ...owner,
    roles: [],
    attributes: {},
    client_id: null,
    connection,
  };
  const { id } = connection;
  try {
    if (connection.kind === "session" || connection.kind === "oauth") {
      const sessionId =
        connection.kind === "session" ? id : connection.sessionId;
      // A browser session and the CLI's sign-in last only as long as the live
      // session behind them. A connector a person allowed outlives it: its
      // grant lasts 30 days from its last refresh (oauth.ts), and a revoke,
      // Sign out everywhere, a disabled client or a removed rule ends it at
      // the next request. A session it still names must be this person's
      // own, never an impersonation (which cannot reach authorize anyway).
      const connector =
        connection.kind === "oauth" && needsConsent(connection.id);
      if (connector) {
        if (sessionId !== null) {
          const named = await pool.query(
            "select 1 from session where id=$1 and user_id=$2 and impersonated_by is null",
            [sessionId, owner.id],
          );
          if (named.rowCount !== 1) return null;
        }
      } else {
        const session = await pool.query<{ expires_at: Date }>(
          "select expires_at from session where id=$1 and user_id=$2 and expires_at > $3 and impersonated_by is null",
          [sessionId, owner.id, at],
        );
        const sessionEnd = session.rows[0]?.expires_at;
        if (session.rowCount !== 1 || sessionEnd === undefined) return null;
        if (ends !== undefined) ends.sessionAt = new Date(sessionEnd).getTime();
      }
      if (connection.kind === "oauth") {
        const client = await pool.query(
          "select 1 from oauth_client where client_id=$1 and disabled is not true",
          [id],
        );
        if (
          client.rowCount !== 1 ||
          connection.expiresAt + tokenToleranceMs <= at.getTime() ||
          (await connectionEnded(
            pool,
            {
              userId: owner.id,
              clientId: id,
              sessionId,
              consentRequired: needsConsent(id),
            },
            new Date(connection.issuedAt),
          ))
        )
          return null;
        principal.client_id = id;
        if (sessionId !== null) principal.sid = sessionId;
      }
      const user = await pool.query<Record<string, unknown>>(STATED_USER, [
        owner.id,
      ]);
      const person = await databaseRolesForUser(pool, user.rows[0]);
      if (person === null) return null;
      Object.assign(principal, person);
    } else {
      const declared = auth.access.serviceAccounts.get(owner.id);
      if (!declared || !declared.credential_kinds.includes(connection.kind))
        return null;
      if (
        declared.source_cidrs !== undefined &&
        (address === null || !withinRanges(address, declared.source_cidrs))
      )
        return null;
      if (connection.kind === "api_key") {
        const key = await pool.query<{ created_at: Date }>(
          "select k.created_at from service_account_api_key k join service_account a on a.name=k.account where k.id::text=$1 and k.account=$2 and k.revoked_at is null and k.expires_at > $3 and a.api_keys_allowed and k.created_at >= a.enabled_at",
          [id, owner.id, at],
        );
        const created = key.rows[0]?.created_at;
        if (!created || keyExpiry(created, declared.max_key_age_days) <= at)
          return null;
        principal.client_id = apiKeyPrincipalId(id);
      } else {
        const clientId = clientIdOf(owner.id);
        const client = await pool.query(
          "select 1 from oauth_client where client_id=$1 and disabled is not true",
          [clientId],
        );
        if (
          client.rowCount !== 1 ||
          connection.expiresAt + tokenToleranceMs <= at.getTime() ||
          !(await keyIsLive(pool, owner.id, id, declared.max_key_age_days))
        )
          return null;
        principal.client_id = clientId;
      }
      principal.roles = [...declared.roles];
      principal.attributes = Object.fromEntries(
        Object.entries(declared.attributes).map(([name, value]) => [
          name,
          Array.isArray(value) ? [...value] : value,
        ]),
      );
    }
    return principal;
  } catch (cause) {
    throw unreachable(cause);
  }
}

/**
 * Whether a request only reads: GET and HEAD, and the two reads /api/v1 takes
 * as a POST, a query and a page read. A declared app's token is refused
 * anything else, so whatever a write route allows a person's token, an app
 * holds read scopes only and writes nothing.
 */
function readsOnly(c: Context): boolean {
  return readsOnlyRequest(c.req.method, new URL(c.req.url).pathname);
}

/**
 * readsOnly by method and path, which the OpenAPI document uses too, so it
 * lists a declared app's token on exactly the operations this lets through
 * (an OpenAPI path such as /api/v1/pages/{path}/read matches as sent).
 */
export function readsOnlyRequest(method: string, path: string): boolean {
  const upper = method.toUpperCase();
  if (upper === "GET" || upper === "HEAD") return true;
  return (
    upper === "POST" &&
    (path === "/api/v1/query" || /^\/api\/v1\/pages\/.+\/read$/u.test(path))
  );
}

/** Whether the address is inside one of the ranges, each written like 10.0.0.0/8 (the file format checks them). */
function withinRanges(address: string, ranges: readonly string[]): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  const list = new BlockList();
  for (const range of ranges) {
    const [base = "", prefix = ""] = range.split("/");
    list.addSubnet(base, Number(prefix), isIP(base) === 6 ? "ipv6" : "ipv4");
  }
  return list.check(address, family === 6 ? "ipv6" : "ipv4");
}

/** A stand-in principal for the rate limiter, which counts by kind and id alone. */
function principalOf(id: string, resource: Resource): Principal {
  return {
    kind: "service_account",
    id,
    roles: [],
    attributes: {},
    via: resource.via,
    client_id: null,
  };
}

/** The `kid` of a JWT's header, or null when the token has no readable header or key id. */
function headerKid(token: string): string | null {
  try {
    const { kid } = decodeProtectedHeader(token);
    return typeof kid === "string" ? kid : null;
  } catch {
    return null;
  }
}

/**
 * The provider's public keys, read from its table and kept in process. A key
 * whose retirement is more than an access token's life ago is left out, so
 * the 30 days Better Auth keeps a retired key published do not extend a
 * token's life. The cache stays right across a rotation by two rules: a `kid`
 * it has not seen reloads the set (at most every KEY_RELOAD_SECONDS, so junk
 * kids cannot make a query per request), and nothing is trusted for longer
 * than KEY_CACHE_SECONDS, so a key removed from the table stops verifying
 * within that. One read at a time: requests that need a newer set while a
 * read is under way wait for it, so a burst of unknown kids is one query, and
 * an older read can never overwrite a newer one.
 *
 * Each call makes a set of its own. A runtime that checks tokens in two places
 * makes one and gives it to both (main.ts), so that the authenticator keeps it
 * fresh for an open demo and the check of an app's token reads the same one.
 * The two then share the pause too: unknown kids at one door delay a new key
 * at the other by KEY_RELOAD_SECONDS at most.
 */
export function publishedKeys(auth: Auth) {
  type Loaded = { at: number; kids: Set<string>; keys: JWTVerifyGetKey };
  let loaded: Loaded | null = null;

  let loading: Promise<Loaded> | null = null;

  async function load() {
    const { adapter } = await auth.$context;
    const rows = await adapter.findMany<{
      id: string;
      publicKey: string;
      alg: string | null;
      expiresAt: Date | null;
    }>({
      model: "jwks",
      select: ["id", "publicKey", "alg", "expiresAt"],
    });
    const cutoff = Date.now() - ACCESS_TOKEN_SECONDS * 1000;
    const live = rows.filter(
      (row) =>
        row.expiresAt === null || new Date(row.expiresAt).getTime() > cutoff,
    );
    const fresh = {
      at: Date.now(),
      kids: new Set(live.map((row) => row.id)),
      keys: createLocalJWKSet({
        keys: live.map((row) => {
          const jwk: unknown = JSON.parse(row.publicKey);
          return {
            ...(typeof jwk === "object" ? jwk : {}),
            alg: row.alg ?? undefined,
            kid: row.id,
          };
        }),
      }),
    };
    loaded = fresh;
    return fresh;
  }

  const key = async (kid: string) => {
    if (auth.anonymous !== null) {
      if (loaded === null || Date.now() - loaded.at > KEY_CACHE_SECONDS * 1000)
        throw unreachable(new Error("Signing keys are stale"));
      return loaded.keys;
    }
    const age = loaded === null ? Infinity : (Date.now() - loaded.at) / 1000;
    const stale =
      age > KEY_CACHE_SECONDS ||
      (age > KEY_RELOAD_SECONDS && loaded?.kids.has(kid) === false);
    const current = loaded;
    if (current !== null && !stale) return current.keys;
    loading ??= load().finally(() => {
      loading = null;
    });
    return (await loading).keys;
  };
  return Object.assign(key, { refresh: load });
}
