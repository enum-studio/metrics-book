import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { cimd, isCimdClientIdUrlCandidate } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { GenericEndpointContext } from "@better-auth/core";
import {
  type OAuthExtensionGrantHandler,
  type OAuthProviderExtension,
  oauthDeviceAuthorization,
} from "@better-auth/oauth-provider";
import type { Pool } from "pg";
import type { BetterAuthPlugin } from "better-auth";
import {
  defineRequestState,
  runWithTransaction,
} from "@better-auth/core/context";
import { sql } from "drizzle-orm";
import { currentAccessTransaction } from "../access/transaction.js";
import {
  APIError,
  createAuthMiddleware,
  getIP,
  getSessionFromCtx,
} from "better-auth/api";
import { jwt } from "better-auth/plugins/jwt";
import type { ProjectAccess } from "../access/project-access.js";
import {
  KEY_CLAIM,
  ROLE_CLAIM,
  SERVICE_ACCOUNT_TOKEN_SECONDS,
  serviceAccountGuards,
  signingKeyOfRequest,
  signingRoleOfRequest,
} from "./service-accounts.js";
import {
  CLI_CLIENT_ID,
  needsConsent,
  SECRETS_READ_SCOPE,
} from "./client-ids.js";
import {
  type AppRefusal,
  appAuthorizeRefusal,
  appTokenRefusal,
} from "./declared-apps.js";
import { connectionEnded } from "./revocation.js";
import { AUTHORIZE_RETURN } from "./sign-in-page.js";
import type { guardedFetch } from "../http/guarded-fetch.js";
import {
  CONNECTOR_SCOPES,
  MCP_WRITE_SCOPES,
  requestedScope,
} from "./requested-scope.js";
import {
  ACCESS_WRITE_SCOPE,
  DATA_SCOPE,
  LIMITS_WRITE_SCOPE,
  OPS_WRITE_SCOPE,
} from "./scopes.js";

// RFC 8628's device grant, written out: outbound-calls_security_test.ts lets a
// package value appear only where it is called or compared, not as a key.
export const DEVICE_CODE_GRANT_TYPE =
  "urn:ietf:params:oauth:grant-type:device_code";

export { ACCESS_WRITE_SCOPE, DATA_SCOPE, LIMITS_WRITE_SCOPE, OPS_WRITE_SCOPE };

/** What a client may ask for. */
// No openid: MCP needs no ID token, and with it Better Auth would add the
// userinfo audience and advertise OIDC features this server does not run.
/**
 * The scopes a person grants the CLI alone, through the device flow, for an
 * hour and with no refresh: never a connector, a declared app or a service
 * account. They are in neither OAUTH_SCOPES nor APP_SCOPE_CEILING.
 */
export const RESTRICTED_SCOPES: readonly string[] = [
  OPS_WRITE_SCOPE,
  ACCESS_WRITE_SCOPE,
  SECRETS_READ_SCOPE,
  LIMITS_WRITE_SCOPE,
];
/** Those whose device grant gets DATA_SCOPE added, since the api refuses a token without it. */
const GRANTED_WITH_DATA: readonly string[] = [
  ACCESS_WRITE_SCOPE,
  SECRETS_READ_SCOPE,
  LIMITS_WRITE_SCOPE,
];
const OAUTH_SCOPES = ["profile", "offline_access", DATA_SCOPE];

/**
 * What the authorization server's metadata may say: the endpoints, flows and
 * features this server runs, and nothing Better Auth's provider can do but
 * routes.ts does not serve (introspection, userinfo, end-session, back-channel
 * logout, client secrets, claims). Revocation is served to declared apps
 * alone (app-revocation.ts), which are public clients: its one
 * authentication method is none.
 */
const SERVED_METADATA = [
  "issuer",
  "authorization_endpoint",
  "token_endpoint",
  "revocation_endpoint",
  "registration_endpoint",
  "jwks_uri",
  "scopes_supported",
  "response_types_supported",
  "response_modes_supported",
  "grant_types_supported",
  "code_challenge_methods_supported",
  "authorization_response_iss_parameter_supported",
  "client_id_metadata_document_supported",
  "device_authorization_endpoint",
];

/** Where the consent and login pages are: app.ts serves both. */
const CONSENT_PATH = "/consent";
const LOGIN_PATH = "/sign-in";

export const ACCESS_TOKEN_SECONDS = 60 * 60;
/**
 * Also how long a login or consent page's signed query lives (Better Auth signs
 * it for this long), so a person has this long from the client's redirect to
 * press Allow. Short while better-auth#11317 and #11318 stand: a code that
 * leaks is worth little.
 */
const CODE_SECONDS = 60;
/**
 * A refresh token lasts 30 days from the last refresh, and a connector at
 * most CONNECTOR_SECONDS from the sign-in that connected it (requireLiveGrant),
 * while a rule still admits the person (admit, at every issue), the client is
 * enabled and nobody revoked it. The CLI's refresh tokens end with the live
 * session that approved them, so a day at most.
 */
const REFRESH_TOKEN_SECONDS = 30 * 24 * 60 * 60;
/**
 * The database bounds a connector's writes by the same 30 days, in
 * connector_grant_live (drizzle/0118): change both together, the database in
 * a new migration. src/db/connector-grant_security_test.ts fails while they
 * differ.
 */
export const CONNECTOR_SECONDS = 30 * 24 * 60 * 60;

export { CLI_CLIENT_ID, needsConsent };
/**
 * RFC 8628 6.1: eight letters of its base-20 alphabet (no vowels, so no
 * words), case and dashes ignored on entry: 20^8, about 2.6e10 codes. A guess
 * needs a signed-in person a rule names, and Better Auth lets an address make
 * 5 lookups a code's life (/device), so finding one of a handful of live codes
 * takes millions of addresses. The database holds the format
 * (device_code_user_code_check).
 */
const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
/** A code's life, as the device plugin's expiresIn below says it ("10m"). */
export const DEVICE_CODE_SECONDS = 10 * 60;

/** The two audiences a token may name; every other resource is refused. */
export function oauthResources(baseUrl: URL) {
  return {
    mcp: `${baseUrl.origin}/api/mcp`,
    api: `${baseUrl.origin}/api/v1`,
  };
}

/** What CIMD calls to read a client's metadata: its ClientMetadataResourceFetch, spelled out. */
export type MetadataFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/**
 * CIMD's transport, on the guarded fetcher: https on 443, a public address
 * after DNS, 5 s, 64 KiB, and a redirect is an error. A metadata document or a
 * jwks_uri a client names cannot reach a private address.
 */
export function clientMetadataFetch(
  fetcher: typeof guardedFetch,
): MetadataFetch {
  return (input, init) => {
    const request = new Request(input, init);
    if (request.method !== "GET")
      throw new TypeError("a client's metadata is fetched with GET only");
    return fetcher(request.url, {
      headers: Object.fromEntries(request.headers),
      signal: request.signal,
    });
  };
}

export type OAuthDeps = {
  anonymous?: boolean;
  baseUrl: URL;
  fetchClientMetadataResource: MetadataFetch;
  /** Throws unless a current database grant still admits this person (auth.ts). */
  admit: (user: Record<string, unknown> | null | undefined) => Promise<void>;
  /** Connected as api_rw: makes the CLI's client at start. */
  pool: Pool;
  /** The same role with a deadline on every statement: the refresh grant's revocation check runs on it. */
  deadlinePool: Pool;
  /** Each key-pair service account is a client_credentials client (service-accounts.ts). */
  access: ProjectAccess;
  /** Time between device-grant polls; set only by test stacks (auth.ts). */
  devicePollInterval?: `${number}s`;
  /** Records each answer to a client that asks to connect (approval-audit.ts). */
  approvalAudit: BetterAuthPlugin;
};

/**
 * The authorization server for MCP clients: Better Auth's OAuth provider as
 * its MCP plugin configures it, Client ID Metadata Documents, and the JWT
 * plugin that signs the access tokens. The jwt plugin's session-to-JWT /token
 * is disabled twice over: auth.ts lists it in disabledPaths and routes.ts does
 * not serve it. Consent is never skipped: no client is trusted
 * (cachedTrustedClients) and registration does not take skip_consent
 * (oauth_security_test.ts).
 */
export function oauthPlugins(deps: OAuthDeps) {
  const resources = oauthResources(deps.baseUrl);
  return [
    // No session JWT in a response header: only the OAuth provider signs.
    jwt({ disableSettingJwtHeader: true }),
    onlyServedMetadata(
      mcp({
        resource: resources.mcp,
        // Declared, not linked to any client: oauthClientResource links the mcp
        // resource to every registered client and this one to none, so a
        // connector cannot get a token for the REST API.
        resources: [resources.api],
        // Said, not left to the default: a client gets a token only for a
        // resource it is linked to (oauth_client_resource). That link is what
        // keeps a connector off /api/v1 and a declared app off /api/mcp at
        // the token endpoint, beside the audience check in authenticate.ts,
        // so a change of Better Auth's default must not undo it.
        enforcePerClientResources: true,
        loginPage: LOGIN_PATH,
        // A person's Allow is remembered per client. Until better-auth#11317 and
        // #11318 are fixed upstream, deleting a consent leaves its tokens and
        // pending codes alive, so any code that deletes one must revoke them as
        // well. Only src/services/connections.ts does, in one transaction; the
        // provider's own consent routes are not served (routes.ts).
        consentPage: CONSENT_PATH,
        scopes: [...OAUTH_SCOPES, ...CONNECTOR_SCOPES],
        clientRegistrationDefaultScopes: OAUTH_SCOPES,
        clientRegistrationAllowedScopes: [...CONNECTOR_SCOPES],
        grantTypes: [
          "authorization_code",
          "refresh_token",
          "client_credentials",
        ],
        accessTokenExpiresIn: ACCESS_TOKEN_SECONDS,
        // A service account's token, which has no refresh token to go with it.
        m2mAccessTokenExpiresIn: SERVICE_ACCOUNT_TOKEN_SECONDS,
        codeExpiresIn: CODE_SECONDS,
        refreshTokenExpiresIn: REFRESH_TOKEN_SECONDS,
        // A replayed refresh token revokes the grant, retries included.
        refreshTokenReuseInterval: 0,
        allowDynamicClientRegistration: !deps.anonymous,
        allowUnauthenticatedClientRegistration: !deps.anonymous,
        // The consent page reads the client through the provider's own check of
        // the signed query (consent-page.ts).
        allowPublicClientPrelogin: true,
        // Runs for the code exchange and for every refresh, so a person no rule
        // names any more gets no token. The facts it reads are those of the last
        // sign-in, as for a session. A service account's token has no person:
        // it names the key that signed for it, and its declaration and that
        // key are checked again at every request (authenticate.ts).
        customAccessTokenClaims: async ({ user }) => {
          if (user === undefined || user === null) {
            const kid = await signingKeyOfRequest();
            const role = await signingRoleOfRequest();
            return kid === null
              ? {}
              : {
                  [KEY_CLAIM]: kid,
                  ...(role === null ? {} : { [ROLE_CLAIM]: role }),
                };
          }
          try {
            await deps.admit(user);
          } catch {
            throw new APIError("BAD_REQUEST", {
              error: "invalid_grant",
              error_description: "No current access grant lets this person in.",
            });
          }
          return {};
        },
      }),
    ),
    // After the provider, whose hook refuses a query it did not sign, and
    // before deviceGuards, which writes the approving session on the code.
    deps.approvalAudit,
    ...(deps.anonymous
      ? []
      : [
          cimd({
            fetchClientMetadataResource: deps.fetchClientMetadataResource,
            metadataProfile: "mcp-2026-07-28",
            // One real client needs a fetch or two now and then.
            metadataFetchPolicy: {
              maximumConcurrentFetches: 4,
              maximumConcurrentFetchesPerOrigin: 2,
              maximumFetchesPerMinute: 30,
              maximumFetchesPerOriginPerMinute: 6,
            },
          }),
        ]),
    oauthGuards(resources, deps.deadlinePool, deps.access),
    serviceAccountGuards(deps.pool, deps.access),
    oauthDeviceAuthorization({
      expiresIn: "10m",
      // RFC 8628 3.2's default; a faster poll is answered slow_down.
      interval: deps.devicePollInterval ?? "5s",
      generateUserCode: () =>
        Array.from({ length: 8 }, () =>
          USER_CODE_ALPHABET.charAt(randomInt(USER_CODE_ALPHABET.length)),
        ).join(""),
      generateDeviceCode: async () => {
        const raw = randomBytes(32).toString("base64url");
        await rawDeviceCode.set(raw);
        return digest(raw);
      },
    }),
    deviceGuards(deps.pool, resources.api),
  ];
}

/**
 * Better Auth stores what generateDeviceCode returns: the digest. The raw
 * code lives only in the request's own state until the response swaps it in,
 * so a request that fails leaves nothing behind.
 */
const rawDeviceCode = defineRequestState<string | null>(() => null);

/** How many expired codes one new code clears, so no request does unbounded work. */
const EXPIRED_BATCH = 100;

function digest(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

/** How the page and Better Auth read a typed code: capitals, letters only. */
export function normalizeUserCode(typed: string): string {
  return typed.toUpperCase().replaceAll(/[^A-Z]/g, "");
}

/**
 * The CLI's sign-in (RFC 8628), and what Better Auth's device plugin leaves
 * open. Its tokens are bound to the session of the person who approved, so
 * sign-out and the day's end stop them (authenticate.ts, requireLiveGrant); a
 * connector a person allowed is not bound that way. The device code is
 * stored as a digest, and the response names no verification_uri_complete: a
 * link must never carry a code to a person who did not type it.
 */
function deviceGuards(pool: Pool, apiResource: string): BetterAuthPlugin {
  // Made at start; a start without the database logs it, and the next
  // /device/code tries again, as the provider does with its resources.
  let made: Promise<void> | null = null;
  const makeCliClient = (): Promise<void> => {
    const making =
      made ??
      insertCliClient(pool, apiResource).catch((error: unknown) => {
        made = null;
        throw error;
      });
    made = making;
    return making;
  };
  return {
    id: "device-guards",
    schema: {
      deviceCode: {
        fields: {
          sessionId: { type: "string", required: false },
          requestedFrom: { type: "string", required: false },
          // The database's default, now(): never written here.
          createdAt: { type: "date", required: false, input: false },
        },
      },
    },
    init: (context) => {
      makeCliClient().catch((error: unknown) => {
        context.logger.error("the CLI's client was not made", error);
      });
      const provider = context.getPlugin("oauth-provider");
      if (provider === null) throw new Error("the OAuth provider is missing");
      const extensions: OAuthProviderExtension[] =
        provider.options.extensions ?? [];
      provider.options.extensions = extensions.map((extension) => {
        const exchange = extension.grants?.[DEVICE_CODE_GRANT_TYPE];
        return exchange === undefined
          ? extension
          : {
              ...extension,
              grants: {
                ...extension.grants,
                [DEVICE_CODE_GRANT_TYPE]: withApprovingSession(exchange),
              },
            };
      });
    },
    hooks: {
      before: [
        {
          matcher: (context) => context.path === "/device/code",
          handler: createAuthMiddleware(async (context) => {
            await makeCliClient();
            await requireOneReading(context, ["scope", "client_id", "user_id"]);
            const scopes = requestedScope(context.body).split(" ");
            const connectorOnly = CONNECTOR_SCOPES.find((scope) =>
              scopes.includes(scope),
            );
            if (connectorOnly !== undefined)
              throw refusal(
                "invalid_scope",
                `${connectorOnly} is available only through the MCP OAuth consent flow.`,
              );
            const restricted = RESTRICTED_SCOPES.find((scope) =>
              scopes.includes(scope),
            );
            // One approval gives one of them: the person decides each by itself.
            const others = RESTRICTED_SCOPES.filter(
              (scope) => scope !== restricted && scopes.includes(scope),
            );
            if (restricted !== undefined && others.length > 0)
              throw refusal(
                "invalid_scope",
                `${restricted} cannot be combined with ${others.join(" or ")}. Ask for one at a time.`,
              );
            if (restricted !== undefined && scopes.includes("offline_access"))
              throw refusal(
                "invalid_scope",
                `${restricted} cannot be combined with offline_access.`,
              );
            if (
              restricted !== undefined &&
              field(context.body, "client_id") !== CLI_CLIENT_ID
            )
              throw refusal(
                "invalid_scope",
                `${restricted} is available only through the CLI device flow.`,
              );
            if (field(context.body, "user_id") !== undefined)
              throw refusal(
                "invalid_request",
                "user_id: a code belongs to whoever types it.",
              );
            if (!resourcesAllowed(await resourcesNamed(context), [apiResource]))
              throw refusal(
                "invalid_target",
                `resource must be ${apiResource}.`,
              );
            await pool.query(
              `delete from device_code where id in (select id from device_code
                 where expires_at < now() limit $1)`,
              [EXPIRED_BATCH],
            );
          }),
        },
        {
          matcher: (context) =>
            context.path === "/oauth2/token" &&
            field(context.body, "grant_type") === DEVICE_CODE_GRANT_TYPE,
          handler: createAuthMiddleware((context) => {
            const body: unknown = context.body;
            const code = field(body, "device_code");
            return Promise.resolve(
              typeof code === "string" && typeof body === "object"
                ? { context: { body: { ...body, device_code: digest(code) } } }
                : undefined,
            );
          }),
        },
        {
          // The approving session goes on the row first; the database
          // refuses an approval without one (device_code_approved_check).
          matcher: (context) => context.path === "/device/approve",
          handler: createAuthMiddleware(async (context) => {
            const session = await getSessionFromCtx(context);
            const userCode = field(context.body, "userCode");
            if (session === null || typeof userCode !== "string") return;
            await context.context.adapter.update({
              model: "deviceCode",
              where: [
                { field: "userCode", value: userCode },
                { field: "userId", value: session.user.id },
                { field: "status", value: "pending" },
              ],
              update: { sessionId: session.session.id },
            });
          }),
        },
      ],
      after: [
        {
          matcher: (context) => context.path === "/device/code",
          // The CLI gets the raw code and never verification_uri_complete. The
          // address it asked from is kept, for the page to show (RFC 8628 5.4).
          handler: createAuthMiddleware(async (context) => {
            const issued: unknown = context.context.returned;
            const stored = field(issued, "device_code");
            if (typeof stored !== "string") return undefined;
            const raw = await rawDeviceCode.get();
            if (raw === null || digest(raw) !== stored)
              throw new APIError("INTERNAL_SERVER_ERROR", {
                error: "server_error",
                error_description: "The device code was not issued.",
              });
            await context.context.adapter.update({
              model: "deviceCode",
              where: [{ field: "deviceCode", value: stored }],
              update: {
                ...(requestedScope(context.body)
                  .split(" ")
                  .some((scope) => GRANTED_WITH_DATA.includes(scope)) && {
                  scope: [
                    ...new Set([
                      DATA_SCOPE,
                      ...requestedScope(context.body).split(" "),
                    ]),
                  ].join(" "),
                }),
                requestedFrom: getIP(
                  context.request ?? context.headers ?? new Headers(),
                  context.context.options,
                ),
              },
            });
            const answer = Object.fromEntries(
              Object.entries(issued ?? {}).filter(
                ([name]) => name !== "verification_uri_complete",
              ),
            );
            return { ...answer, device_code: raw };
          }),
        },
      ],
    },
  };
}

/** The CLI's client, public and native, linked to the REST API only, unless it exists. */
async function insertCliClient(pool: Pool, apiResource: string) {
  await pool.query(
    `insert into oauth_client (id, client_id, name, redirect_uris,
       token_endpoint_auth_method, application_type, grant_types, scopes,
       disabled, skip_consent, created_at, updated_at)
     values ($1, $2, 'Metrics Book CLI', '{}', 'none', 'native', $3, $4,
       false, false, now(), now())
     on conflict (client_id) do update set scopes = excluded.scopes`,
    [
      randomUUID(),
      CLI_CLIENT_ID,
      [DEVICE_CODE_GRANT_TYPE, "refresh_token"],
      [DATA_SCOPE, "offline_access", ...RESTRICTED_SCOPES],
    ],
  );
  await pool.query(
    `insert into oauth_client_resource (id, client_id, resource_id, created_at)
     values ($1, $2, $3, now()) on conflict do nothing`,
    [randomUUID(), CLI_CLIENT_ID, apiResource],
  );
}

/**
 * Writes down a grant of a restricted scope, in the transaction that issues it:
 * its token is signed and has no refresh token, so without this row nothing
 * could list it. The row stands in the provider's own table of access tokens,
 * which a revoke, a suspension, a backup and a restore already clear. It only
 * lists the grant: what holds a request back is the session and the revocation
 * (authenticate.ts). Its `token` is no digest of the real one and matches
 * nothing. The person's rows that are past their end go with it.
 */
async function listHourGrant(grant: {
  userId: string;
  sessionId: string;
  scopes: readonly string[];
}): Promise<void> {
  const transaction = currentAccessTransaction();
  if (!transaction) throw new Error("Missing device issuance transaction");
  await transaction.execute(
    sql`delete from public.oauth_access_token
        where user_id = ${grant.userId} and client_id = ${CLI_CLIENT_ID}
          and expires_at <= now() at time zone 'utc'`,
  );
  await transaction.execute(
    sql`insert into public.oauth_access_token
          (id, token, client_id, session_id, user_id, scopes, created_at, expires_at)
        values (${randomUUID()}, ${`listed:${randomUUID()}`}, ${CLI_CLIENT_ID},
          ${grant.sessionId}, ${grant.userId},
          string_to_array(${grant.scopes.join(" ")}, ' '),
          clock_timestamp() at time zone 'utc',
          clock_timestamp() at time zone 'utc' + make_interval(secs => ${ACCESS_TOKEN_SECONDS}))`,
  );
}

/**
 * Better Auth's device exchange issues tokens with no session. This one reads
 * the approved row first and issues them for its approving session. A code
 * approved between that read and the exchange's own is refused, never issued
 * without one.
 */
function withApprovingSession(
  exchange: OAuthExtensionGrantHandler,
): OAuthExtensionGrantHandler {
  return async (input) => {
    const code = field(input.ctx.body, "device_code");
    const row =
      typeof code === "string"
        ? await input.ctx.context.adapter.findOne<{
            status: string;
            sessionId: string | null;
            userId: string | null;
          }>({
            model: "deviceCode",
            where: [{ field: "deviceCode", value: code }],
          })
        : null;
    const sessionId = row?.status === "approved" ? row.sessionId : null;
    let issuing = false;
    const redeem = () =>
      exchange({
        ...input,
        provider: {
          ...input.provider,
          issueTokens: async (issue) => {
            issuing = true;
            if (sessionId === null)
              throw refusal(
                "invalid_grant",
                "Sign in again: the approval raced this poll.",
              );
            const issued = await input.provider.issueTokens({
              ...issue,
              sessionId,
            });
            if (issue.scopes.some((scope) => RESTRICTED_SCOPES.includes(scope)))
              await listHourGrant({
                userId: row?.userId ?? "",
                sessionId,
                scopes: issue.scopes,
              });
            return issued;
          },
        },
      });
    // Pending responses throw after recording polling backoff. That bookkeeping
    // must survive the protocol refusal, without opening an issuance transaction.
    if (sessionId === null || !row?.userId) return redeem();
    const outcome = await runWithTransaction(
      input.ctx.context.adapter,
      async () => {
        const transaction = currentAccessTransaction();
        if (!transaction)
          throw new Error("Missing device issuance transaction");
        // The SDK rereads and claims the code only after this person's barrier.
        await transaction.execute(
          sql`select id from public."user" where id=${row.userId} for update`,
        );
        // Then the session, before the code and the tokens that hang on it. A
        // sign-out locks in that order too: the other way round each would wait
        // for the other, and Postgres would give up the sign-out.
        const session = await transaction.execute(
          sql`select id from public.session where id=${sessionId} for key share`,
        );
        if (session.rows.length === 0)
          throw refusal(
            "invalid_grant",
            "Sign in again: the browser session that approved this has ended.",
          );
        try {
          return { kind: "issued" as const, response: await redeem() };
        } catch (error) {
          // Expiry can occur while the barrier waits. The pinned SDK deletes that
          // code before claiming it, so commit only this terminal pre-issue cleanup.
          if (
            !issuing &&
            error instanceof APIError &&
            error.body?.error === "expired_token"
          )
            return { kind: "expired" as const, error };
          throw error;
        }
      },
    );
    if (outcome.kind === "expired") throw outcome.error;
    return outcome.response;
  };
}

type Provider = ReturnType<typeof mcp>;

/**
 * The provider answers the two well-known documents from onRequest, which no
 * after-hook sees, so this wraps it: whatever it says is cut down to
 * SERVED_METADATA, and the authentication methods are none, for every client
 * that registers, and private_key_jwt, for the service accounts the project
 * declares.
 */
function onlyServedMetadata(provider: Provider): Provider {
  return {
    ...provider,
    onRequest: async (request, context) => {
      const handled = await provider.onRequest(request, context);
      const path = new URL(request.url).pathname;
      if (
        handled === undefined ||
        !("response" in handled) ||
        !path.includes("/.well-known/oauth-authorization-server") ||
        request.method !== "GET"
      )
        return handled;
      const document: unknown = await handled.response.json();
      const served = Object.fromEntries(
        SERVED_METADATA.flatMap((name) => {
          const value: unknown = field(document, name);
          return value === undefined ? [] : [[name, value]];
        }),
      );
      return {
        response: Response.json(
          {
            ...served,
            token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
            revocation_endpoint_auth_methods_supported: ["none"],
          },
          { headers: handled.response.headers },
        ),
      };
    },
  };
}

export function field(source: unknown, name: string): unknown {
  if (typeof source !== "object" || source === null) return undefined;
  const value: unknown = Reflect.get(source, name);
  return value;
}

/**
 * Every `resource` a request names: the parsed body's, and each one a form
 * repeats, which Better Auth reads again from the raw form.
 */
async function resourcesNamed(context: {
  body?: unknown;
  request?: Request | undefined;
}): Promise<unknown[]> {
  const parsed = field(context.body, "resource");
  const named: unknown[] = Array.isArray(parsed)
    ? Array.from<unknown>(parsed)
    : [parsed];
  return [...named, ...(await formValues(context, "resource"))];
}

/** Whether the provider reads this request's raw text as a form: its own test. */
function isForm(request: Request | undefined): boolean {
  const type = request?.headers.get("content-type") ?? "";
  return type.toLowerCase().includes("x-www-form-urlencoded");
}

/** Each value a form request gives a field, read from a copy of the raw form; none for any other body. */
async function formValues(
  context: { request?: Request | undefined },
  name: string,
): Promise<string[]> {
  if (context.request === undefined || !isForm(context.request)) return [];
  return new URLSearchParams(await context.request.clone().text()).getAll(name);
}

/**
 * Refuses a request whose fields our checks and the provider would read
 * differently. Our checks read the parsed body. The provider reads the raw text
 * again as a form whenever the content type names one, skipping empty values. So
 * the two differ on a repeated field, on JSON sent under a content type that also
 * names a form, and on a byte order mark before the first field.
 */
async function requireOneReading(
  context: { body?: unknown; request?: Request | undefined },
  names: readonly string[],
): Promise<void> {
  if (!isForm(context.request)) return;
  for (const name of names) {
    const raw = await formValues(context, name);
    if (raw.length > 1)
      throw refusal("invalid_request", `${name} must not be repeated.`);
    if (raw[0] !== field(context.body, name))
      throw refusal(
        "invalid_request",
        `${name} must read the same in the body and its content type.`,
      );
  }
}

/** Every `resource` must be one of the allowed audiences: no other URL is a token's audience. */
function resourcesAllowed(resource: unknown, allowed: readonly string[]) {
  const values: unknown[] = Array.isArray(resource) ? resource : [resource];
  // One audience: a token's aud is one string (authenticate.ts).
  return (
    new Set(values).size === 1 &&
    values.every(
      (value) => typeof value === "string" && allowed.includes(value),
    )
  );
}

function refuseApp(refused: AppRefusal): void {
  if (refused !== null) throw refusal(refused.error, refused.description);
}

function refusal(error: string, description: string): APIError {
  return new APIError("BAD_REQUEST", {
    error,
    error_description: description,
  });
}

/**
 * Only public clients register: a confidential one brings a jwks_uri and a
 * backchannel_logout_uri, which Better Auth fetches and posts to with the
 * global fetch, past the guarded fetcher.
 */
const REGISTRATION_REFUSED: [field: string, sentence: string][] = [
  ["backchannel_logout_uri", "Back-channel logout is not supported."],
  [
    "backchannel_logout_session_required",
    "Back-channel logout is not supported.",
  ],
  ["jwks", "Clients are public: register without keys."],
  ["jwks_uri", "Clients are public: register without keys."],
  ["post_logout_redirect_uris", "Logout redirects are not supported."],
];

function checkRegistration(body: unknown): void {
  for (const [name, sentence] of REGISTRATION_REFUSED)
    if (field(body, name) !== undefined)
      throw refusal("invalid_client_metadata", `${name}: ${sentence}`);
  if (field(body, "token_endpoint_auth_method") !== "none")
    throw refusal(
      "invalid_client_metadata",
      'token_endpoint_auth_method must be "none": only public clients register.',
    );
  if (field(body, "require_pkce") === false)
    throw refusal("invalid_client_metadata", "PKCE is required.");
}

/**
 * Whether a refresh may go on. A connector a person allowed outlives the
 * browser session it came from: it ends when its 30 days pass unused, an admin
 * or the person revokes it, Sign out everywhere ends every grant, the client
 * is disabled or no rule names the person (admit). The CLI's sign-in is only
 * as good as the session that approved it: with that session gone (signed
 * out, deleted) or past its day, the grant ends. A token with no row is
 * refused the same way: nothing here fails open.
 */
async function requireLiveGrant(context: GenericEndpointContext, pool: Pool) {
  const token = field(context.body, "refresh_token");
  if (field(context.body, "grant_type") !== "refresh_token") return;
  if (typeof token !== "string") return;
  const adapter = context.context.adapter;
  const grant = await adapter.findOne<{
    sessionId: string | null;
    userId: string;
    clientId: string;
    createdAt: Date;
    authTime?: Date | null;
    scopes: string[];
  }>({
    model: "oauthRefreshToken",
    where: [
      {
        field: "token",
        value: createHash("sha256").update(token).digest("base64url"),
      },
    ],
  });
  if (grant?.scopes.some((scope) => RESTRICTED_SCOPES.includes(scope)))
    throw refusal("invalid_grant", "This grant cannot be refreshed.");
  if (grant === null)
    throw refusal("invalid_grant", "This grant has no live session.");
  if (needsConsent(grant.clientId)) {
    // A connector lasts at most CONNECTOR_SECONDS from the sign-in that
    // connected it (auth_time, which Better Auth carries across rotations),
    // however often it refreshes. That bounds how old the facts a sign-in
    // proved (IdP groups, domain) can be when the person was offboarded at
    // the IdP and can no longer sign in. No auth_time is refused.
    const signedInAt =
      grant.authTime == null ? Number.NaN : new Date(grant.authTime).getTime();
    if (!(Date.now() - signedInAt < CONNECTOR_SECONDS * 1000))
      throw refusal(
        "invalid_grant",
        "This connection is 30 days old. Reconnect and sign in again.",
      );
  } else {
    const session =
      grant.sessionId === null
        ? null
        : await adapter.findOne<{ expiresAt: Date }>({
            model: "session",
            where: [{ field: "id", value: grant.sessionId }],
          });
    if (session === null || new Date(session.expiresAt) <= new Date())
      throw refusal("invalid_grant", "This grant has no live session.");
  }
  // Revoking a connection deletes its refresh tokens. One can still exist
  // after it only when an exchange of a code the revoke had not yet deleted
  // issued it just afterwards; connectionEnded refuses it, by the clock
  // tolerance or because its consent is gone.
  if (
    await connectionEnded(
      pool,
      { ...grant, consentRequired: needsConsent(grant.clientId) },
      new Date(grant.createdAt),
    )
  )
    throw refusal("invalid_grant", "This connection has ended.");
}

/**
 * A connector stays connected: every grant a person gives an MCP client
 * carries offline_access, so the client gets a refresh token whatever scope it
 * asked for. MCP clients ask for the resource's scopes_supported (SEP-835),
 * and Better Auth issues a refresh token only with offline_access, so without
 * this a client that asked for exactly what it was offered lost its
 * connection with its first access token, after an hour. Better Auth stores
 * every dynamic and metadata-document client with offline_access allowed, and
 * migration 0117 widened the clients stored before it, so the provider's own
 * check of the requested scope passes. The person still sees it on the
 * consent page, and a remembered consent without it asks again. Only the MCP
 * resource and only a client a person consents to: the CLI and service
 * accounts keep their own rules. Nothing is read or written here.
 */
function keepConnectorConnected(
  context: GenericEndpointContext,
  mcpResource: string,
): void {
  const clientId = field(context.query, "client_id");
  if (typeof clientId !== "string" || !needsConsent(clientId)) return;
  if (!resourcesAllowed(field(context.query, "resource"), [mcpResource]))
    return;
  const scopes = requestedScope(context.query).split(" ").filter(Boolean);
  if (!scopes.includes("offline_access"))
    Object.assign(context.query, {
      scope: [...scopes, "offline_access"].join(" "),
    });
}

/**
 * What Better Auth leaves optional or open and the spec does not. Without
 * `resource` it issues a token with no audience; without a challenge a
 * confidential client's code needs no verifier; it accepts its own userinfo
 * URL as a resource. The provider still checks the rest: that the resource is
 * linked to the client and that the method is S256.
 */
function oauthGuards(
  resources: ReturnType<typeof oauthResources>,
  pool: Pool,
  access: ProjectAccess,
): BetterAuthPlugin {
  const audiences = Object.values(resources);
  const wrongResource = refusal(
    "invalid_target",
    "resource is required, and is the MCP server this token is for.",
  );
  return {
    id: "oauth-guards",
    hooks: {
      before: [
        {
          matcher: (context) => context.path === "/oauth2/authorize",
          handler: createAuthMiddleware(async (context) => {
            // These guards and the provider must read the same client.
            if (
              Array.isArray(field(context.query, "client_id")) ||
              (context.request !== undefined &&
                new URL(context.request.url).searchParams.getAll("client_id")
                  .length > 1)
            )
              throw refusal(
                "invalid_request",
                "client_id must not be repeated.",
              );
            // The provider's registration scopes describe what a client can
            // ask for. With no scope parameter, its default would request
            // every one of those, including optional personal-alert writes. Only
            // apps:use stays, for the connector: it opens nothing until the
            // person switches an app on.
            if (field(context.query, "scope") === undefined && context.query) {
              const clientId = field(context.query, "client_id");
              const { rows } = await pool.query<{ scopes: string[] | null }>(
                "select scopes from oauth_client where client_id=$1",
                [typeof clientId === "string" ? clientId : ""],
              );
              const withheld = resourcesAllowed(
                field(context.query, "resource"),
                [resources.mcp],
              )
                ? MCP_WRITE_SCOPES
                : CONNECTOR_SCOPES;
              const defaults = (rows[0]?.scopes ?? OAUTH_SCOPES).filter(
                (scope) => !withheld.includes(scope),
              );
              Object.assign(context.query, { scope: defaults.join(" ") });
            }
            keepConnectorConnected(context, resources.mcp);
            const scopes = requestedScope(context.query).split(" ");
            const restricted = RESTRICTED_SCOPES.find((scope) =>
              scopes.includes(scope),
            );
            if (restricted !== undefined)
              throw refusal(
                "invalid_scope",
                `${restricted} is available only through the CLI device flow.`,
              );
            if (!resourcesAllowed(field(context.query, "resource"), audiences))
              throw wrongResource;
            if (
              CONNECTOR_SCOPES.some((scope) => scopes.includes(scope)) &&
              !resourcesAllowed(field(context.query, "resource"), [
                resources.mcp,
              ])
            )
              throw wrongResource;
            const challenge = field(context.query, "code_challenge");
            if (typeof challenge !== "string" || challenge === "")
              throw refusal(
                "invalid_request",
                "code_challenge is required (S256).",
              );
            // A declared app (access/apps.yml) keeps to its declaration.
            refuseApp(
              appAuthorizeRefusal(access, { ...context.query }, resources.api),
            );
            // A URL client_id is resolved by fetching what it points at, and
            // the client is stored. Before anyone is signed in that is a fetch
            // and a row for whoever asks, so the person signs in first (they
            // are who a rule names). The sign-in page gets the request's own
            // address back, unsigned and trusted with nothing: after sign-in
            // the browser asks again with a session, and the provider then
            // resolves the client, checks the redirect and signs the consent
            // query itself.
            const clientId = field(context.query, "client_id");
            if (
              typeof clientId === "string" &&
              isCimdClientIdUrlCandidate(clientId) &&
              (await getSessionFromCtx(context)) === null
            ) {
              const again = new URLSearchParams();
              for (const [name, value] of Object.entries(context.query ?? {}))
                for (const each of Array.isArray(value) ? value : [value])
                  if (typeof each === "string") again.append(name, each);
              const back = `${AUTHORIZE_RETURN}${again.toString()}`;
              throw context.redirect(
                `${LOGIN_PATH}?${new URLSearchParams({ return: back }).toString()}`,
              );
            }
          }),
        },
        {
          matcher: (context) => context.path === "/oauth2/token",
          handler: createAuthMiddleware(async (context) => {
            // Aliases and query fields would otherwise silently drop narrowing.
            const request = context.request;
            if (request !== undefined) {
              const scopeName = (name: string) => /^scope(?:$|\[)/iu.test(name);
              if ([...new URL(request.url).searchParams.keys()].some(scopeName))
                throw refusal(
                  "invalid_request",
                  "scope belongs in the form body.",
                );
              if (
                request.headers
                  .get("content-type")
                  ?.toLowerCase()
                  .includes("x-www-form-urlencoded")
              ) {
                const form = new URLSearchParams(await request.clone().text());
                if (
                  [...form.keys()].some(
                    (name) => scopeName(name) && name !== "scope",
                  )
                )
                  throw refusal(
                    "invalid_request",
                    "Use the exact scope field name.",
                  );
              }
            }
            const scopes = requestedScope(context.body).split(" ");
            const restricted = RESTRICTED_SCOPES.find((scope) =>
              scopes.includes(scope),
            );
            const withData = GRANTED_WITH_DATA.find((scope) =>
              scopes.includes(scope),
            );
            if (
              withData !== undefined &&
              (field(context.body, "client_id") !== CLI_CLIENT_ID ||
                field(context.body, "grant_type") !== DEVICE_CODE_GRANT_TYPE)
            )
              throw refusal(
                "invalid_scope",
                `${withData} requires the CLI device flow.`,
              );
            if (restricted !== undefined && scopes.includes("offline_access"))
              throw refusal(
                "invalid_scope",
                `${restricted} cannot be combined with offline_access.`,
              );
            if (
              restricted !== undefined &&
              field(context.body, "grant_type") !== "client_credentials" &&
              (field(context.body, "client_id") !== CLI_CLIENT_ID ||
                ![DEVICE_CODE_GRANT_TYPE].includes(
                  String(field(context.body, "grant_type")),
                ))
            )
              throw refusal(
                "invalid_scope",
                `${restricted} is available only through the CLI device flow.`,
              );
            // The rate limit and the endpoint must read the same grant.
            // The app guard below, the service account guard and the provider
            // must read the same client and the same signed assertion.
            await requireOneReading(context, [
              "grant_type",
              "scope",
              "client_id",
              "client_secret",
              "client_assertion",
              "client_assertion_type",
            ]);
            // The provider trims the grant type after these checks, the only
            // field it changes: a padded one would pass them as no known grant.
            const grant = field(context.body, "grant_type");
            if (typeof grant === "string" && grant !== grant.trim())
              throw refusal(
                "invalid_request",
                "grant_type must have no space around it.",
              );
            if (Array.isArray(field(context.body, "client_id")))
              throw refusal(
                "invalid_request",
                "client_id must not be repeated.",
              );
            if (!resourcesAllowed(await resourcesNamed(context), audiences))
              throw wrongResource;
            refuseApp(
              appTokenRefusal(
                access,
                { ...(context.body as Record<string, unknown> | undefined) },
                await resourcesNamed(context),
                resources.api,
              ),
            );
            await requireLiveGrant(context, pool);
          }),
        },
        {
          matcher: (context) => context.path === "/oauth2/register",
          handler: createAuthMiddleware((context) => {
            checkRegistration(context.body);
            return Promise.resolve();
          }),
        },
      ],
    },
  };
}
