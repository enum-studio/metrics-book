import { impersonationPlugin } from "./impersonation.js";
import type { Authorizer } from "../access/authorize.js";
import {
  databaseRolesForUser,
  databaseRulesForUser,
} from "../access/database-access.js";
import { ANONYMOUS_LIMITS } from "../config.js";
import { createAnonymousLimits } from "../http/anonymous-limits.js";
import type { AnonymousAccess } from "../access/anonymous.js";
import { randomUUID } from "node:crypto";
import type { AuditLog } from "../audit/audit-log.js";
import type { GenericEndpointContext } from "@better-auth/core";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { getCookies } from "better-auth/cookies";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import {
  accessAdapter,
  afterAccessTransaction,
} from "../access/transaction.js";
import type { Pool } from "pg";
import {
  type ProjectAccess,
  rolesForPerson,
} from "../access/project-access.js";
import { guardedFetch } from "../http/guarded-fetch.js";
import { databaseRateLimitStorage } from "../http/rate-limit-storage.js";
import type { Logger } from "../log.js";
import {
  describeError,
  MAX_GROUPS,
  TOO_MANY_GROUPS,
} from "./database-errors.js";
import { devSignIn } from "./dev-sign-in.js";
import {
  DEVICE_COOKIE,
  PASSWORD_SET_PATH,
  PASSWORD_SIGN_IN_PATH,
  passwordSignIn,
} from "./password.js";
import {
  oidcProviderFor,
  type SignInProviders,
  signInOrderOf,
  socialProvidersFor,
} from "./providers.js";
import {
  clientMetadataFetch,
  DEVICE_CODE_GRANT_TYPE,
  type MetadataFetch,
  oauthPlugins,
  oauthResources,
} from "./oauth.js";
import { appToken } from "./app-token.js";
import { guestAddressKey, guestKey } from "./guest.js";
import { appRevocation } from "./app-revocation.js";
import { approvalAudit } from "./approval-audit.js";
import { afterSessionDelete } from "./session-audit.js";
import { AUTH_BASE_PATH } from "./routes.js";

export type AuthDeps = {
  authorizer: Authorizer;
  adminActions?: () => readonly string[];
  anonymous?: AnonymousAccess | null;
  /** The apps an anonymous visitor may open as a guest (services/apps.ts, guestAppsOf). */
  guestApps?: ReadonlySet<string>;
  /** The actions a guest may send (services/apps.ts, guestActionsOf). */
  guestActions?: ReadonlySet<string>;
  anonymousDiskPath?: string;
  anonymousReadBudget?: Pick<
    typeof ANONYMOUS_LIMITS,
    "requests" | "queries" | "bodiesPerAddress" | "minimumFreeRatio"
  >;
  readAnonymousDisk?: (
    path: string,
  ) => Promise<{ bavail: number; blocks: number }>;
  audit: AuditLog;
  /** Connected as api_rw, which holds the grants on Better Auth's tables. */
  pool: Pool;
  /**
   * Also api_rw, with a deadline on every statement (deadlinedPool): the
   * revocation check every token makes runs on it, and a stalled database
   * answers 503. Required: a pool without a deadline would hold the request.
   */
  deadlinePool: Pool;
  /**
   * Also api_rw with a deadline, for the rate-limit counts alone, in a pool of
   * its own: anonymous traffic is counted on every request and must never
   * queue ahead of the token checks on deadlinePool.
   */
  rateLimitPool: Pool;
  /** PUBLIC_BASE_URL. Its scheme decides whether cookies are Secure. */
  baseUrl: URL;
  /** AUTH_SECRET, which signs cookies and tokens. */
  secret: string;
  /** Registers POST /api/auth/dev/sign-in (dev-sign-in.ts). */
  devSignIn: boolean;
  /** TRUSTED_PROXIES: whose X-Forwarded-For names the client a rate limit counts. */
  trustedProxies: readonly string[];
  logger: Logger;
  /** The project's service-account declarations; people use database grants. */
  access: ProjectAccess;
  providers: SignInProviders;
  /** How a client's metadata document is fetched; tests give one with a local CA. Default: the guarded fetcher. */
  fetchClientMetadataResource?: MetadataFetch;
  /**
   * Time between the CLI's device-grant polls. Only a test stack's own
   * wiring sets it; production keeps RFC 8628's five seconds, and
   * device_security_test fails if any production module names it.
   */
  devicePollInterval?: `${number}s`;
};

/**
 * The prefix of every cookie's name. Over https it is `__Host-`: a browser
 * takes such a cookie only from this very host, Secure, for the path / and
 * with no Domain, so an app on a sibling host cannot plant one. Over plain
 * http, on loopback alone, a browser refuses that prefix, and the port stands
 * in the name instead: a browser scopes cookies by host, not port, so two
 * stacks on `localhost` would overwrite each other's
 * `better-auth.session_token` and sign each other out.
 */
export function cookiePrefixFor(baseUrl: URL): string {
  return baseUrl.protocol === "https:"
    ? "__Host-better-auth"
    : `better-auth-${baseUrl.port || "80"}`;
}

/** What each cookie's name began with over https before `__Host-`; no longer read, and cleared (http/old-cookies.ts). */
export const OLD_COOKIE_PREFIX = "__Secure-better-auth.";

/**
 * Better Auth, mounted by app.ts on /api/auth/*, the prefix public-paths.ts
 * opens; app.ts passes it only the routes routes.ts names. The OAuth provider
 * for MCP clients is oauth.ts's; service accounts plug in here later.
 *
 * A person without a current database grant is refused twice over: by
 * the user hook before their row is written, so no account exists, and by the
 * session hook at every sign-in after, so a removed rule shuts them out. The
 * dev sign-in passes the same two.
 */
export function createAuth(deps: AuthDeps) {
  const anonymousLimits = deps.anonymous
    ? createAnonymousLimits(
        { ...ANONYMOUS_LIMITS, ...deps.anonymousReadBudget },
        deps.readAnonymousDisk,
        deps.anonymousDiskPath,
      )
    : null;
  const secure = deps.baseUrl.protocol === "https:";
  const instance = betterAuth({
    baseURL: deps.baseUrl.origin,
    basePath: AUTH_BASE_PATH,
    secret: deps.secret,
    // Transactions on: Better Auth writes a user and its account, or a token
    // and its rotation, together or not at all.
    database: accessAdapter(
      anonymousLimits === null ? deps.pool : deps.deadlinePool,
    ),
    socialProviders: socialProvidersFor(deps.providers),
    // Better Auth's own email and password stays off even when a project
    // declares password: it keeps the hash in account.password, which
    // account_no_provider_tokens_check keeps empty and backups copy, and it
    // would bring sign-up and reset routes. password.ts signs in from
    // password_credential instead, and only an admin's link sets a password.
    emailAndPassword: { enabled: false },
    // The jwt plugin's session-to-JWT endpoint: only the OAuth provider signs
    // tokens, and routes.ts does not serve this either.
    disabledPaths: ["/token"],
    account: {
      ...(anonymousLimits === null ? {} : { storeStateStrategy: "cookie" }),
      accountLinking: { enabled: false },
      encryptOAuthTokens: true,
    },
    // Provider tokens have no reader here. Keep only the provider subject so
    // returning sign-ins still find their user after recovery.
    // A session lasts one day from sign-in and is never extended: the facts
    // below are written at sign-in, so a session that slid for a week would
    // outlive a removed rule or a group the provider dropped. The person signs
    // in again each day, which reads the provider's word afresh.
    session: {
      expiresIn: 24 * 60 * 60,
      disableSessionRefresh: true,
      additionalFields: {
        impersonatedBy: { type: "string", required: false, input: false },
      },
    },
    // What the last sign-in proved, written by each provider's
    // mapProfileToUser (providers.ts). The routes that would let a person set
    // them, sign-up and update-user, are not served (routes.ts).
    user: {
      // Runs before a returning person's row is written, with their id and the
      // address the provider now gives. An address another row holds would end
      // in the unique constraint's 500, so it is refused in a sentence first.
      validateUserInfo: async ({ user, source }, context) => {
        if (
          source.action !== "sign-in" ||
          typeof user.email !== "string" ||
          typeof user.id !== "string"
        )
          return;
        const held = await context.context.internalAdapter.findUserByEmail(
          user.email,
        );
        if (
          held?.user.id === user.id ||
          (held === null && user.emailVerifiedAtSignIn === true)
        )
          return;
        const own = await context.context.internalAdapter.findUserById(user.id);
        // An unverified address is refused the same whether or not a row
        // holds it, so the refusal does not say which. A verified one that
        // is held can only be this person's rename onto another's address,
        // and email_taken tells that to someone a rule already admits (this
        // runs only for a row that exists). Better Auth's own
        // account_not_linked, for a first sign-in with a held address, is
        // not ours to change and tells anyone a provider lets present it.
        if (user.emailVerifiedAtSignIn !== true) {
          await recordSignIn(deps, own, false, false);
          return {
            error: EMAIL_NOT_VERIFIED.code,
            errorDescription: EMAIL_NOT_VERIFIED.message,
          };
        }
        await recordSignIn(deps, own, false, true);
        return {
          error: "email_taken",
          errorDescription:
            "This email address cannot replace the one on file.",
        };
      },
      additionalFields: {
        // Never Better Auth's emailVerified: it ORs in the old value for the
        // same address, so it stays true after a provider stops saying so.
        emailVerifiedAtSignIn: {
          type: "boolean",
          required: true,
          defaultValue: false,
        },
        domainVerified: {
          type: "boolean",
          required: true,
          defaultValue: false,
        },
        groups: { type: "string[]", required: true, defaultValue: [] },
        provider: { type: "string", required: true },
        banned: { type: "boolean", required: false, input: false },
        banReason: { type: "string", required: false, input: false },
      },
    },
    databaseHooks: {
      user: {
        create: {
          // A row holds an address only if its provider verified it at that
          // sign-in: the email column is unique, so an unverified one would
          // lock the address's owner out for good (account_not_linked). A
          // person no rule names is turned away first, as before.
          before: async (user) => {
            await refuseTooManyGroups(deps, user);
            await admit(deps, { ...user, banned: false }, true);
            if (user.emailVerifiedAtSignIn !== true) {
              await recordSignIn(deps, user, false);
              throw new APIError("FORBIDDEN", EMAIL_NOT_VERIFIED);
            }
          },
        },
        update: {
          before: async (user, context) => {
            await refuseTooManyGroups(deps, user, context);
            await refuseUnverifiedNewEmail(user, context);
          },
        },
      },
      session: {
        create: {
          before: async (session, context) =>
            admit(
              deps,
              await context?.context.internalAdapter.findUserById(
                session.userId,
              ),
              true,
            ),
          after: async (session, context) =>
            context?.path === "/impersonation/start"
              ? undefined
              : recordSignIn(
                  deps,
                  await context?.context.internalAdapter.findUserById(
                    session.userId,
                  ),
                  true,
                ),
        },
        delete: {
          after: (session, context) =>
            afterSessionDelete(
              {
                pool: deps.deadlinePool,
                audit: deps.audit,
                logger: deps.logger,
              },
              session,
              context,
            ),
        },
      },
      account: {
        create: { before: (account) => withoutIdToken(account) },
        update: { before: (account) => withoutIdToken(account) },
      },
    },
    // Session tokens stay as Better Auth stores them, raw; every way in takes
    // the cookie signed with AUTH_SECRET (docs/decisions/auth.md).
    verification: { storeIdentifier: "hashed" },
    advanced: {
      // The library reads at most this many rows where it names no limit, and
      // 100 on its own. Sessions past their end stay in the table, so a person
      // of long standing has more: ending all sessions would then delete live
      // ones without telling the hook, and ending the others would miss some.
      // Ten thousand is years of sign-ins, and bounds what one request can cause.
      database: { defaultFindManyLimit: 10_000 },
      // Stated rather than left to Better Auth's defaults, which follow
      // NODE_ENV: under test it skips the origin check unless told otherwise.
      // Better Auth writes one prefix alone, `__Secure-`, so it is told to
      // write none: cookiePrefixFor's holds __Host-, and Secure is set below.
      useSecureCookies: false,
      cookiePrefix: cookiePrefixFor(deps.baseUrl),
      // The known device's cookie is for /sign-in alone, which `__Host-`
      // cannot be; password.ts reads every value a sibling host could plant.
      ...(secure && {
        cookies: {
          [DEVICE_COOKIE]: { name: `${OLD_COOKIE_PREFIX}${DEVICE_COOKIE}` },
        },
      }),
      defaultCookieAttributes: { secure, httpOnly: true, sameSite: "lax" },
      disableOriginCheck: false,
      // With no proxy named, no forwarded header is believed, so a client
      // cannot pick the rate-limit bucket it is counted in.
      ipAddress:
        deps.trustedProxies.length === 0
          ? { ipAddressHeaders: [] }
          : {
              ipAddressHeaders: ["x-forwarded-for"],
              trustedProxies: [...deps.trustedProxies],
            },
    },
    // In Postgres, so a restart or a second api keeps the counts, through
    // a pool of their own with a deadline: a count that stalls is refused
    // with 503, and a flood of counts leaves the token checks alone.
    // Better Auth turns rate limiting on only in production unless told.
    rateLimit: {
      enabled: true,
      customStorage:
        anonymousLimits?.storage ??
        databaseRateLimitStorage(deps.rateLimitPool, deps.logger),
      customRules: {
        // Public documents, cheap to serve and fetched by every client: a
        // count on each would only turn anonymous reads into writes.
        "/.well-known/**": false,
        "/jwks": false,
        // Each request writes a row, so an address makes few.
        "/device/code": { window: 60, max: 5 },
        // Each attempt costs a scrypt hash. Per client address (IP) here; password.ts
        // also slows each email address after five attempts.
        [PASSWORD_SIGN_IN_PATH]: { window: 60, max: 5 },
        [PASSWORD_SET_PATH]: { window: 60, max: 5 },
        // A CLI polls every 5 s and slow_down paces each code, so the device
        // grant gets room for a few CLIs behind one address. The bucket is the
        // address's for the whole token endpoint: its polls count against the
        // other grants' 20 too.
        "/oauth2/token": async (request, current) =>
          (await grantTypeOf(request)) === DEVICE_CODE_GRANT_TYPE
            ? { window: 60, max: 60 }
            : current,
      },
    },
    telemetry: { enabled: false },
    // An error that is not a refusal is thrown on to app.onError, which logs
    // it through describeError. Left to Better Auth, it reaches stderr whole,
    // a failed query's parameters with it. A refusal still answers itself.
    onAPIError: { throw: true },
    logger: {
      level: "debug",
      // The message and describeError's account of an error: Better Auth's
      // other arguments can carry a request's details, which no log holds.
      log: (level, message, ...details: unknown[]) => {
        const error = details.find((detail) => detail instanceof Error);
        deps.logger[level](
          message,
          error === undefined ? {} : describeError(error),
        );
      },
    },
    plugins: [
      impersonationPlugin(deps),
      ...(deps.providers.oidc === undefined
        ? []
        : [genericOAuth({ config: [oidcProviderFor(deps.providers.oidc)] })]),
      ...(deps.devSignIn ? [devSignIn()] : []),
      ...(deps.providers.password === true
        ? [
            passwordSignIn({
              pool: deps.pool,
              rateLimitPool: deps.rateLimitPool,
              audit: deps.audit,
            }),
          ]
        : []),
      ...oauthPlugins({
        anonymous: deps.anonymous !== undefined && deps.anonymous !== null,
        baseUrl: deps.baseUrl,
        fetchClientMetadataResource:
          deps.fetchClientMetadataResource ?? clientMetadataFetch(guardedFetch),
        admit: (user) => admit(deps, user),
        pool: deps.pool,
        deadlinePool: deps.deadlinePool,
        access: deps.access,
        devicePollInterval: deps.devicePollInterval,
        approvalAudit: approvalAudit({
          pool: deps.deadlinePool,
          audit: deps.audit,
        }),
      }),
      // Signs what an app with its own backend is told of a person.
      appToken(deps.baseUrl),
      // A declared app ends its own grant (RFC 7009); no other client does here.
      appRevocation({
        pool: deps.deadlinePool,
        access: deps.access,
        audit: deps.audit,
        issuer: `${deps.baseUrl.origin}${AUTH_BASE_PATH}`,
        apiResource: oauthResources(deps.baseUrl).api,
      }),
    ],
  });
  // What authenticate.ts needs at each request beside Better Auth itself: the
  // rules, to resolve roles again, the address tokens name, and the pool that
  // holds a service account's keys.
  return Object.assign(instance, {
    // The order the sign-in page shows the providers in (stack.yml sign_in).
    signInOrder: signInOrderOf(deps.providers),
    // Whether stack.yml declares password: the page's form and /set-password.
    password: deps.providers.password === true,
    anonymous: deps.anonymous ?? null,
    anonymousLimits,
    // None where anonymous access is off, whatever the apps' files say.
    guestApps: (deps.anonymous && deps.guestApps) || new Set<string>(),
    guestActions: (deps.anonymous && deps.guestActions) || new Set<string>(),
    guestKey: guestKey(deps.secret),
    guestAddressKey: guestAddressKey(deps.secret),
    logger: deps.logger,
    access: deps.access,
    baseUrl: deps.baseUrl,
    pool: deps.pool,
    deadlinePool: deps.deadlinePool,
    rateLimitPool: deps.rateLimitPool,
  });
}

/**
 * The roles and attributes the rules give the person their user row
 * describes, or null: a row missing a fact, or no row, names nobody. The one
 * legacy evaluator used by retained matcher assertions. Admission and request
 * authentication resolve these facts through Postgres.
 */
function personOfUser(
  user: Record<string, unknown> | null | undefined,
): Parameters<typeof rolesForPerson>[1] | null {
  const { email, emailVerifiedAtSignIn, domainVerified, groups, provider } =
    user ?? {};
  if (
    typeof email !== "string" ||
    typeof emailVerifiedAtSignIn !== "boolean" ||
    typeof domainVerified !== "boolean" ||
    !Array.isArray(groups) ||
    !groups.every((group) => typeof group === "string") ||
    typeof provider !== "string"
  )
    return null;
  return {
    email,
    emailVerified: emailVerifiedAtSignIn,
    domainVerified,
    groups,
    provider,
  };
}

export function rolesOfUser(
  access: ProjectAccess,
  user: Record<string, unknown> | null | undefined,
): ReturnType<typeof rolesForPerson> {
  if (user?.banned === true) return null;
  const person = personOfUser(user);
  return person === null ? null : rolesForPerson(access, person);
}

async function admit(
  deps: AuthDeps,
  user: Record<string, unknown> | null | undefined,
  pending = false,
): Promise<void> {
  const grant = await databaseRolesForUser(deps.deadlinePool, user, pending);
  if (grant === null) await recordSignIn(deps, user, false);
  if (grant === null)
    throw new APIError("FORBIDDEN", {
      code: "access_denied",
      message: "No current access grant lets this person sign in.",
    });
}

async function recordSignIn(
  deps: AuthDeps,
  user: Record<string, unknown> | null | undefined,
  allowed: boolean,
  verified = user?.emailVerifiedAtSignIn === true,
): Promise<void> {
  if (typeof user?.email !== "string") return;
  const email = user.email;
  const grant = await databaseRolesForUser(deps.deadlinePool, user, true);
  const assignments = await databaseRulesForUser(deps.deadlinePool, user, true);
  // Numeric positions refer only to the immutable database snapshot in this event.
  const rules = assignments.map((_, index) => index);
  await afterAccessTransaction(
    () =>
      deps.audit.record({
        principal: {
          kind: "person",
          id: email,
          roles: grant?.roles ?? [],
          attributes: {},
          via: "browser",
          client_id: null,
        },
        requestId: randomUUID(),
        action: "sign_in",
        resource: { kind: "person", id: "sign_in" },
        decision: allowed ? "allow" : "deny",
        status: allowed ? "ok" : "refused",
        reason: JSON.stringify({
          verified,
          assignments,
          rules,
          rule_definitions: assignments.map((assignment) => ({
            ...(assignment.email === null ? {} : { email: assignment.email }),
            ...(assignment.domain === null
              ? {}
              : { domain: assignment.domain }),
            ...(assignment.idp_group === null
              ? {}
              : { idp_group: assignment.idp_group }),
            provider: assignment.provider,
            roles: assignment.roles,
            ...(Object.keys(assignment.attributes).length === 0
              ? {}
              : { attributes: assignment.attributes }),
          })),
          roles: grant?.roles ?? [],
        }),
      }),
    { onRollback: !allowed },
  );
}

/**
 * Before the write, for a new person and an existing one alike: the database
 * would refuse it too (user_groups_count_check), but as a 500 on an update.
 */
async function refuseTooManyGroups(
  deps: AuthDeps,
  user: Record<string, unknown>,
  context?: GenericEndpointContext | null,
): Promise<void> {
  if (Array.isArray(user.groups) && user.groups.length > MAX_GROUPS) {
    const own =
      typeof user.id === "string"
        ? await context?.context.internalAdapter.findUserById(user.id)
        : undefined;
    await recordSignIn(
      deps,
      own ?? user,
      false,
      user.emailVerifiedAtSignIn === true,
    );
    throw new APIError("FORBIDDEN", {
      code: "too_many_groups",
      message: TOO_MANY_GROUPS,
    });
  }
}

/**
 * Better Auth rewrites the email at every sign-in, verified or not. A new
 * address that the provider did not verify now is refused, so a person cannot
 * take the address of someone who has not signed in yet, and the row keeps
 * the old one. An address already on a row is no change here (validateUserInfo
 * refuses another person's); whether it still names the person is the session
 * hook's to say.
 */
async function refuseUnverifiedNewEmail(
  user: Record<string, unknown>,
  context: GenericEndpointContext | null,
): Promise<void> {
  const { email, emailVerifiedAtSignIn } = user;
  if (typeof email !== "string" || emailVerifiedAtSignIn === true) return;
  const held = await context?.context.internalAdapter.findUserByEmail(email);
  if (held !== null && held !== undefined) return;
  throw new APIError("FORBIDDEN", EMAIL_NOT_VERIFIED);
}

/** The one refusal for an email the provider did not verify, wherever it is met. */
const EMAIL_NOT_VERIFIED = {
  code: "email_not_verified",
  message:
    "The provider has not verified this email address, so it cannot be used to sign in.",
};

function withoutIdToken<T extends object>(account: T) {
  return Promise.resolve({
    data: { ...account, accessToken: null, refreshToken: null, idToken: null },
  });
}

/** The grant_type a token request names, from a copy of its form or JSON body. */
async function grantTypeOf(request: Request): Promise<unknown> {
  const text = await request.clone().text();
  // A repeated grant_type gets the other grants' limit, and the endpoint
  // refuses it (oauth.ts), so no form can name one grant here and another there.
  if (request.headers.get("content-type")?.includes("json") !== true) {
    const named = new URLSearchParams(text).getAll("grant_type");
    return named.length === 1 ? named[0] : undefined;
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (error) {
    // Not JSON: the other grants' limit, and the endpoint refuses the body.
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  return typeof body === "object" && body !== null
    ? Reflect.get(body, "grant_type")
    : undefined;
}

export type Auth = ReturnType<typeof createAuth>;

/** The session cookie's name exactly as Better Auth sets it, `__Host-` included on https. */
export function sessionCookieName(auth: Auth): string {
  return getCookies(auth.options).sessionToken.name;
}
