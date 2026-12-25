import { ANONYMOUS_ANSWER_BYTES } from "./http/anonymous-refusals.js";
import {
  ALERT_PREVIEW_MULTIPLE,
  APP_READ_KEY_LIMIT,
  ASSISTANT_REQUEST_LIMIT,
  ASSISTANT_TOOL_LIMIT,
  APP_SERVER_READ_LIMIT,
  APP_MESSAGE_LIMIT,
  APP_MESSAGE_TOTAL_LIMIT,
  APP_OPEN_WORK_LIMIT,
  APP_READ_LIMIT,
  APP_READ_ROW_LIMIT,
  APP_GUEST_TOKEN_LIMIT,
  APP_TOKEN_LIMIT,
  APP_WORK_LIMIT,
  RECORD_READ_LIMIT,
} from "./services/rate-limit.js";
import { readDatabaseUrl } from "./database-url.js";
import { loadAnonymous, type AnonymousAccess } from "./access/anonymous.js";
import { checkApps } from "./access/declared-apps.js";
import { isIPv4 } from "node:net";
import { isAbsolute } from "node:path";
import { findInvalidTrustedProxies } from "@better-auth/core/utils/ip";
import {
  loadDatabaseProjectAccess,
  type ProjectAccess,
} from "./access/project-access.js";
import type { SignInProviders } from "./auth/providers.js";
import {
  readSignInDeclaration,
  CLIENT_PROVIDERS,
  type SignInDeclaration,
} from "./auth/sign-in-declaration.js";
import {
  readSearchSettings,
  type SearchSettings,
} from "./embedding/settings.js";
import { LOG_LEVELS, type LogLevel } from "./log.js";

export { readDatabaseUrl };

export type Config = {
  /** The api's own role, api_rw. */
  anonymous: AnonymousAccess | null;
  anonymousDiskPath: string;
  anonymousReadBudget: ReturnType<typeof readAnonymousReadBudget>;
  /** MB_ALERT_PREVIEW_QUERY_MULTIPLE: a browser session's preview allowance in query limits. */
  alertPreviewMultiple: number;
  /** MB_APP_TOKENS_PER_MINUTE: the tokens a person's apps may ask for in a minute. */
  appTokensPerMinute: number;
  /** MB_APP_GUEST_TOKENS_PER_MINUTE: the tokens all guests of an open demo may ask for in a minute. */
  appGuestTokensPerMinute: number;
  /** MB_RECORD_READS_PER_MINUTE: the record reads a person's browser may make in a minute. */
  recordReadsPerMinute: number;
  /** MB_APP_READS_PER_MINUTE: the queries one app's reads may run for one person in a minute. */
  appReadsPerMinute: number;
  /** MB_APP_SERVER_READS_PER_MINUTE: the declared reads one app's server may send in a minute. */
  appServerReadsPerMinute: number;
  /** MB_APP_WORK_PER_MINUTE: the pieces of work one app's server may set or end in a minute. */
  appWorkPerMinute: number;
  /** MB_APP_OPEN_WORK: the pieces of work one app may have open. */
  appOpenWork: number;
  /** MB_APP_MESSAGES_PER_DAY: the messages one person may get from one app in a day. */
  appMessagesPerDay: number;
  /** MB_APP_MESSAGES_PER_DAY_TOTAL: the messages everyone together may get from one app in a day. */
  appMessagesPerDayTotal: number;
  /** MB_APP_READ_KEYS: the keys one app read may name. */
  appReadKeys: number;
  /** The most tools of the project one assistant's list holds. */
  assistantTools: number;
  /** MB_ASSISTANT_REQUESTS: what assistants may ask of one person at once. */
  assistantRequests: number;
  /** MB_ASSISTANT_WRITES=run, on a development stack: a change of an assistant's happens at once. */
  assistantsRunAtOnce: boolean;
  /** MB_APP_READ_ROWS: the rows one app read answers. */
  appReadRows: number;
  databaseUrl: string;
  victoriaMetricsUrl: URL | null;
  /** MB_EXTERNAL_CHECK_URL, baked from stack.yml: shown by the doctor, never fetched. */
  externalCheckUrl: string | null;
  publicBaseUrl: URL;
  gitSha: string;
  logLevel: LogLevel;
  port: number;
  docsDir: string | undefined;
  /** Signs Better Auth's cookies and tokens. */
  authSecret: string;
  /** Whether POST /api/auth/dev/sign-in exists (readDevSignIn). */
  devSignIn: boolean;
  /** NODE_ENV is development or test: plain http to a loopback identity provider is allowed. */
  developing: boolean;
  /**
   * The reverse proxy's addresses, whose X-Forwarded-For entries name the
   * client. Empty: no forwarded header is trusted.
   */
  trustedProxies: string[];
  /** PROJECT_ROOT: the project's files in the image, where access/ and catalog/ are. */
  projectRoot: string;
  /** <PROJECT_ROOT>/access/*.yml, read once: a deploy restarts the api. */
  access: ProjectAccess;
  signInProviders: SignInProviders;
  search: SearchSettings | null;
};

type Environment = Record<string, string | undefined>;

/**
 * Reads the environment once, at start. A missing or malformed variable stops
 * start-up with an error that names it, rather than surfacing later as a
 * failed request.
 */
export function loadConfig(
  environment: Environment,
  readAccess = loadDatabaseProjectAccess,
): Config {
  refuseBetterAuthVariables(environment);
  const publicBaseUrl = readPublicBaseUrl(environment);
  const trustedProxies = readTrustedProxies(environment);
  const access = readAccess(required(environment, "PROJECT_ROOT"));
  refuseSourceRangesWithoutProxy(access, trustedProxies);
  // Only the deployment knows its own origin, which an app may not share,
  // and whether it is served over https, when an app may not use plain http.
  checkApps([...access.apps.values()], publicBaseUrl);
  const anonymous = loadAnonymous(
    required(environment, "PROJECT_ROOT"),
    environment.ALLOW_ANONYMOUS_ACCESS,
  );
  if (anonymous !== null && environment.MB_SEARCH_PROVIDER)
    throw new Error(
      "ALLOW_ANONYMOUS_ACCESS=1 forbids MB_SEARCH_PROVIDER; refusing to start",
    );
  return {
    anonymous,
    anonymousReadBudget: readAnonymousReadBudget(environment),
    alertPreviewMultiple: readAlertPreviewMultiple(environment),
    appTokensPerMinute: readAppTokensPerMinute(environment),
    appGuestTokensPerMinute: readAppGuestTokensPerMinute(environment),
    recordReadsPerMinute: readRecordReadsPerMinute(environment),
    appReadsPerMinute: readAppReadsPerMinute(environment),
    appServerReadsPerMinute: readAppServerReadsPerMinute(environment),
    appWorkPerMinute: readAppWorkPerMinute(environment),
    appOpenWork: readAppOpenWork(environment),
    appMessagesPerDay: readAppMessagesPerDay(environment),
    appMessagesPerDayTotal: readAppMessagesPerDayTotal(environment),
    appReadKeys: readAppReadKeys(environment),
    assistantTools: readAssistantTools(environment),
    assistantRequests: readAssistantRequests(environment),
    assistantsRunAtOnce: readAssistantsRunAtOnce(environment, publicBaseUrl),
    appReadRows: readAppReadRows(environment),
    anonymousDiskPath: readAnonymousDiskPath(environment, publicBaseUrl),
    databaseUrl: readDatabaseUrl(environment, "DATABASE_URL"),
    victoriaMetricsUrl: readVictoriaMetricsUrl(environment),
    externalCheckUrl: readExternalCheckUrl(environment),
    publicBaseUrl,
    gitSha: readGitSha(environment),
    logLevel: readLogLevel(environment),
    port: readPort(environment),
    docsDir: environment.DOCS_DIR || undefined,
    authSecret: readAuthSecret(environment),
    devSignIn: readDevSignIn(environment, publicBaseUrl),
    developing: ["development", "test"].includes(environment.NODE_ENV ?? ""),
    trustedProxies,
    projectRoot: required(environment, "PROJECT_ROOT"),
    access: {
      assignments: [],
      serviceAccounts: access.serviceAccounts,
      apps: access.apps,
    },
    signInProviders: readSignInProviders(
      environment,
      readSignInDeclaration(required(environment, "PROJECT_ROOT")),
    ),
    search: readSearchSettings(environment),
  };
}

/**
 * A service account's source_cidrs are checked against the address
 * TRUSTED_PROXIES lets the api read from X-Forwarded-For. With none named no
 * address can be read, and the account would be refused every request.
 */
function refuseSourceRangesWithoutProxy(
  access: ProjectAccess,
  trustedProxies: readonly string[],
): void {
  if (trustedProxies.length > 0) return;
  for (const [name, { source_cidrs }] of access.serviceAccounts)
    if (source_cidrs !== undefined)
      throw new Error(
        `access/service_accounts.yml: ${name} sets source_cidrs, but TRUSTED_PROXIES is empty, so the api cannot see a client's address: name the reverse proxy in TRUSTED_PROXIES, or remove source_cidrs`,
      );
}

/**
 * Each provider is on when its client id and secret are both set, and off
 * when neither is; one without the other is a mistake, not a choice. When
 * stack.yml declares sign_in, the providers that are on must be exactly the
 * declared ones: a client set for an option the project did not declare, or
 * a declared option without its client, stops start-up. Without the block,
 * every provider whose client is set is on, in Better Auth's order.
 */
function readSignInProviders(
  environment: Environment,
  declaration: SignInDeclaration | null,
): SignInProviders {
  const google = readClient(
    environment.GOOGLE_CLIENT_ID,
    environment.GOOGLE_CLIENT_SECRET,
    "GOOGLE",
  );
  const microsoft = readClient(
    environment.MICROSOFT_CLIENT_ID,
    environment.MICROSOFT_CLIENT_SECRET,
    "MICROSOFT",
  );
  const oidc = readClient(
    environment.OIDC_CLIENT_ID,
    environment.OIDC_CLIENT_SECRET,
    "OIDC",
  );
  if (declaration !== null)
    refuseUndeclaredClients(declaration, { google, microsoft, oidc });
  return {
    ...(google && { google }),
    ...(microsoft && {
      microsoft: { ...microsoft, tenantId: readTenantId(environment) },
    }),
    ...(oidc && {
      oidc: {
        ...oidc,
        id: readOidcProviderId(environment),
        issuer: readOidcIssuer(environment),
        ...(declaration?.oidcLabel !== undefined && {
          label: declaration.oidcLabel,
        }),
      },
    }),
    ...(declaration?.providers.includes("password") === true && {
      password: true as const,
    }),
    ...(declaration !== null && { order: declaration.providers }),
  };
}

function refuseUndeclaredClients(
  declaration: SignInDeclaration,
  clients: Record<(typeof CLIENT_PROVIDERS)[number], unknown>,
): void {
  for (const name of CLIENT_PROVIDERS) {
    const prefix = name.toUpperCase();
    const declared = declaration.providers.includes(name);
    if (declared && clients[name] === undefined)
      throw new Error(
        `stack.yml: sign_in.providers declares ${name}, but ${prefix}_CLIENT_ID and ${prefix}_CLIENT_SECRET are not set: set both, or take ${name} out of sign_in.providers`,
      );
    if (!declared && clients[name] !== undefined)
      throw new Error(
        `${prefix}_CLIENT_ID and ${prefix}_CLIENT_SECRET are set, but stack.yml's sign_in.providers does not declare ${name}: add ${name} to sign_in.providers, or unset both`,
      );
  }
}

function readClient(
  clientId = "",
  clientSecret = "",
  prefix: string,
): { clientId: string; clientSecret: string } | undefined {
  if (clientId === "" && clientSecret === "") return undefined;
  const [set, unset] = clientId === "" ? ["SECRET", "ID"] : ["ID", "SECRET"];
  if (clientId === "" || clientSecret === "")
    throw new Error(
      `${prefix}_CLIENT_${unset} is not set, though ${prefix}_CLIENT_${set} is: the provider needs both`,
    );
  return { clientId, clientSecret };
}

/**
 * One organisation's tenant, as the GUID its tokens carry in tid. Never
 * common or organizations: any tenant's admin can give an account any email.
 */
function readTenantId(environment: Environment): string {
  const value = required(environment, "MICROSOFT_TENANT_ID").toLowerCase();
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value))
    throw new Error(
      "MICROSOFT_TENANT_ID must be the organisation's tenant id, a GUID; common and organizations would let any tenant sign in",
    );
  return value;
}

/** The name rules use in provider:, distinct from the providers the api has itself. */
function readOidcProviderId(environment: Environment): string {
  const value = required(environment, "OIDC_PROVIDER_ID");
  if (
    !/^[a-z][a-z0-9-]{0,31}$/.test(value) ||
    ["google", "microsoft", "dev", "password"].includes(value)
  )
    throw new Error(
      "OIDC_PROVIDER_ID must be a lowercase name like okta, and not google, microsoft, dev or password",
    );
  return value;
}

/** Plain http only for a loopback issuer: its keys and tokens travel this way. */
function readOidcIssuer(environment: Environment): URL {
  const url = readUrl(environment, "OIDC_ISSUER", ["https:", "http:"]);
  if (url.protocol === "http:" && !isLoopback(url))
    throw new Error(
      "OIDC_ISSUER must be https://, unless its host is loopback",
    );
  return url;
}

/**
 * Better Auth reads BETTER_AUTH_SECRET, BETTER_AUTH_URL and others straight
 * from the environment, over or beside what createAuth passes. None may be
 * set, so this file stays the one place the api is configured.
 */
function refuseBetterAuthVariables(environment: Environment): void {
  const set = Object.keys(environment).filter(
    (name) =>
      name.startsWith("BETTER_AUTH_") && environment[name] !== undefined,
  );
  if (set.length > 0)
    throw new Error(
      `${set.join(", ")} must not be set: the api configures Better Auth itself`,
    );
}

/** Plain http only for a loopback address in production: cookies are Secure on https alone. */
function readPublicBaseUrl(environment: Environment): URL {
  const url = readUrl(environment, "PUBLIC_BASE_URL", ["http:", "https:"]);
  // Tokens are issued for <PUBLIC_BASE_URL>/api/mcp, and the MCP plugin
  // accepts that resource only over https or on a loopback host.
  if (url.protocol !== "https:" && !isLoopback(url))
    throw new Error(
      "PUBLIC_BASE_URL must be https://, unless its host is loopback: OAuth tokens are issued for the audience it names",
    );
  return url;
}

export function isLoopback(url: URL): boolean {
  return (
    url.hostname === "localhost" ||
    url.hostname === "[::1]" ||
    (isIPv4(url.hostname) && url.hostname.startsWith("127."))
  );
}

function readAnonymousDiskPath(
  environment: Environment,
  publicBaseUrl: URL,
): string {
  const path = environment.ANONYMOUS_DISK_PATH ?? "/";
  if (
    path !== "/" &&
    (!isAbsolute(path) ||
      !isLoopback(publicBaseUrl) ||
      !["development", "test"].includes(environment.NODE_ENV ?? ""))
  )
    throw new Error(
      "ANONYMOUS_DISK_PATH must be /, or an absolute path in development or test with a loopback PUBLIC_BASE_URL",
    );
  return path;
}

/** Cerbos's address on the internal app network. */
export function readCerbosUrl(environment: Environment): URL {
  return readUrl(environment, "CERBOS_URL", ["http:", "https:"]);
}

/**
 * APP_ORIGINS: this deployment's origin for an app of apps/, as
 * name=https://host, comma separated. access/app-origins.ts checks it against
 * the apps the catalog holds, and refuses the start on a bad one.
 */
export function readAppOrigins(environment: Environment): string {
  return environment.APP_ORIGINS ?? "";
}

/**
 * CONNECTION_ORIGINS: this deployment's origin for a connection of connections/,
 * as name=https://host, comma separated. access/connection-origins.ts checks it,
 * and refuses the start on a bad one.
 */
export function readConnectionOrigins(environment: Environment): string {
  return environment.CONNECTION_ORIGINS ?? "";
}

/** anfra's address on the internal query network. */
export function readAnfraUrl(environment: Environment): URL {
  return readUrl(environment, "ANFRA_URL", ["http:", "https:"]);
}

/**
 * SPA_DIR: the folder apps/web built, which the api serves. Set by the image
 * to its root-owned copy, and by whoever starts the api from source.
 */
export function readSpaDir(environment: Environment): string {
  return required(environment, "SPA_DIR");
}

/** PROJECT_ROOT: the project's files in the image, where access/ and catalog/ are. */
export function readProjectRoot(environment: Environment): string {
  return required(environment, "PROJECT_ROOT");
}

function required(environment: Environment, name: string): string {
  const value = environment[name];
  if (value === undefined || value === "")
    throw new Error(`${name} is not set`);
  return value;
}

function readUrl(
  environment: Environment,
  name: string,
  protocols: readonly string[],
): URL {
  const value = required(environment, name);
  if (!URL.canParse(value)) throw new Error(`${name} is not a URL`);
  const url = new URL(value);
  if (!protocols.includes(url.protocol)) {
    throw new Error(
      `${name} must be a ${protocols.map((protocol) => `${protocol}//`).join(" or ")} URL`,
    );
  }
  return url;
}

function readGitSha(environment: Environment): string {
  const value = required(environment, "GIT_SHA");
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value))
    throw new Error(
      "GIT_SHA must be a commit sha, 40 or 64 lowercase hex digits",
    );
  return value;
}

function readLogLevel(environment: Environment): LogLevel {
  const value = required(environment, "LOG_LEVEL");
  const level = LOG_LEVELS.find((candidate) => candidate === value);
  if (level === undefined)
    throw new Error(`LOG_LEVEL must be one of ${LOG_LEVELS.join(", ")}`);
  return level;
}

function readPort(environment: Environment): number {
  const value = environment.PORT;
  if (value === undefined || value === "") return 3000;
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65535)
    throw new Error("PORT must be a whole number from 1 to 65535");
  return port;
}

function readAuthSecret(environment: Environment): string {
  const value = required(environment, "AUTH_SECRET");
  if (decodedBytes(value) < 32)
    throw new Error(
      "AUTH_SECRET must be at least 32 random bytes, as hex or base64url (openssl rand -hex 32)",
    );
  return value;
}

/** How many bytes a hex or base64url string holds; 0 for anything else. */
function decodedBytes(value: string): number {
  if (/^(?:[0-9a-f]{2})+$/i.test(value)) return value.length / 2;
  if (/^[A-Za-z0-9_-]+$/.test(value))
    return Buffer.from(value, "base64url").length;
  return 0;
}

/**
 * The dev sign-in has three locks, and any one shuts it: NODE_ENV must be
 * development or test, ALLOW_DEV_SIGN_IN must be 1, and PUBLIC_BASE_URL must
 * be a loopback address. The api image sets NODE_ENV=production, so the flag
 * copied into production opens nothing, and neither does a public host.
 */
function readDevSignIn(environment: Environment, publicBaseUrl: URL): boolean {
  const flag = environment.ALLOW_DEV_SIGN_IN;
  if (flag !== undefined && !["", "0", "1"].includes(flag))
    throw new Error("ALLOW_DEV_SIGN_IN must be 1, 0 or unset");
  const mode = environment.NODE_ENV;
  return (
    flag === "1" &&
    (mode === "development" || mode === "test") &&
    isLoopback(publicBaseUrl)
  );
}

/**
 * Whether what somebody's assistant sends happens at once, with nobody asked. Two locks
 * hold it to a development stack: NODE_ENV and a loopback PUBLIC_BASE_URL. Anywhere else
 * the setting stops the start, so nobody believes it is on or off by mistake.
 */
export function readAssistantsRunAtOnce(
  environment: Environment,
  publicBaseUrl: URL,
): boolean {
  const said = environment.MB_ASSISTANT_WRITES;
  if (said === undefined || said === "" || said === "ask") return false;
  if (said !== "run")
    throw new Error("MB_ASSISTANT_WRITES must be ask, run or unset");
  if (
    !["development", "test"].includes(environment.NODE_ENV ?? "") ||
    !isLoopback(publicBaseUrl)
  )
    throw new Error(
      "MB_ASSISTANT_WRITES=run is for a development stack: NODE_ENV development or test and a loopback PUBLIC_BASE_URL",
    );
  return true;
}

/**
 * Required in production: with no proxy named, no client has an address of
 * its own, so every one shares a rate-limit bucket, and one can lock out all.
 */
function readTrustedProxies(environment: Environment): string[] {
  const value = environment.TRUSTED_PROXIES;
  if (value === undefined || value.trim() === "") {
    if (environment.NODE_ENV === "production")
      throw new Error(
        "TRUSTED_PROXIES is not set: in production it must name the reverse proxy's address",
      );
    return [];
  }
  const entries = value.split(",").map((entry) => entry.trim());
  for (const entry of entries) {
    // Better Auth's own parser, so no entry passes here that it then drops.
    if (findInvalidTrustedProxies([entry]).length > 0)
      throw new Error(
        `TRUSTED_PROXIES must be IP addresses or CIDR ranges, separated by commas: ${entry} is neither`,
      );
    if (
      entry.includes("/") &&
      Number(entry.slice(entry.lastIndexOf("/") + 1)) === 0
    )
      throw new Error(
        `TRUSTED_PROXIES must not trust every address: ${entry} would believe any client's X-Forwarded-For`,
      );
  }
  return entries;
}

// One process serves the demo. These limits are admission controls, before any data work.
export const ANONYMOUS_LIMITS = {
  requests: 120,
  // The SPA's hashed build files (`/assets/:name`), counted apart from
  // `requests`: a cold anonymous visit to a rich page loads 108 of them, so
  // 1,200 is ten cold visits per address per minute.
  assets: 1_200,
  // One goals read of the sample plan takes 7 (one per dataset); 180 leaves
  // room for a full browse per address per minute.
  queries: 180,
  csv: 5,
  failures: 600,
  credentialWaiting: 20,
  windowMs: 60_000,
  entries: 10_000,
  concurrent: 4,
  // Guards against one address holding every slot, not ordinary browsing: a
  // page's two page reads and one quick catalog read fit, and one slot is
  // always left for another address. Requests beyond it wait like any other.
  slotsPerAddress: 3,
  // Map tile answers not yet sent. One map view asks for up to 40 over one
  // HTTP/2 connection; the rest of it waits. See http/anonymous-tiles.ts.
  tileAnswers: 128,
  tileAnswersPerAddress: 32,
  // An answer still unsent after this long is cut below this speed.
  tileSendMs: 30_000,
  tileSendBytesPerSecond: 16 * 1024,
  bodies: 16,
  bodiesPerAddress: 2,
  mcpBatch: 4,
  waiting: 20,
  reservedWaiting: 4,
  quietRequests: 20,
  waitMs: 2_000,
  deadlineMs: 5_000,
  answerBytes: ANONYMOUS_ANSWER_BYTES,
  csvBytes: 1024 * 1024,
  csvStreams: 4,
  csvMs: 30_000,
  resultBytes: 64 * 1024 * 1024,
  resultSeconds: 3_600,
  minimumFreeRatio: 0.15,
  diskIntervalMs: 30_000,
};
export function readAnonymousReadBudget(environment: Environment) {
  function limit(name: string, fallback: number, maximum: number, minimum = 1) {
    const value = environment[name];
    if (value === undefined) return fallback;
    if (
      !/^[1-9][0-9]*$/u.test(value) ||
      Number(value) < minimum ||
      Number(value) > maximum
    )
      throw new Error(
        `${name} must be an integer from ${String(minimum)} to ${String(maximum)}`,
      );
    return Number(value);
  }
  return {
    bodiesPerAddress: limit(
      "MB_DEMO_PAGE_READS",
      ANONYMOUS_LIMITS.bodiesPerAddress,
      // A tab never sends more page reads than its address may run at once.
      ANONYMOUS_LIMITS.slotsPerAddress,
    ),
    requests: limit(
      "MB_DEMO_REQUESTS_PER_MINUTE",
      ANONYMOUS_LIMITS.requests,
      600,
    ),
    queries: limit("MB_DEMO_QUERIES_PER_MINUTE", ANONYMOUS_LIMITS.queries, 300),
    // The disk the api's root sits on. A demo on a large disk shared with
    // other work may admit visitors down to a smaller share; 5% is the floor.
    minimumFreeRatio:
      limit(
        "MB_DEMO_MIN_FREE_DISK_PERCENT",
        Math.round(ANONYMOUS_LIMITS.minimumFreeRatio * 100),
        50,
        5,
      ) / 100,
  };
}
/**
 * How many query limits a browser session's alert previews may read in the
 * same window (services/rate-limit.ts, ALERT_PREVIEW_MULTIPLE). The operator
 * owns it; the default suits the Alert rules screen.
 */
export function readAlertPreviewMultiple(environment: Environment): number {
  const value = environment.MB_ALERT_PREVIEW_QUERY_MULTIPLE;
  if (value === undefined) return ALERT_PREVIEW_MULTIPLE.default;
  const { min, max } = ALERT_PREVIEW_MULTIPLE;
  if (!/^[1-9][0-9]*$/u.test(value) || Number(value) > max)
    throw new Error(
      `MB_ALERT_PREVIEW_QUERY_MULTIPLE must be an integer from ${String(min)} to ${String(max)}`,
    );
  return Number(value);
}
/** A count, within the bounds services/rate-limit.ts gives it. */
function readPerMinute(
  environment: Environment,
  name: string,
  limit: { default: number; min: number; max: number },
): number {
  const value = environment[name];
  if (value === undefined) return limit.default;
  const { min, max } = limit;
  if (
    !/^[1-9][0-9]*$/u.test(value) ||
    Number(value) < min ||
    Number(value) > max
  )
    throw new Error(
      `${name} must be an integer from ${String(min)} to ${String(max)}`,
    );
  return Number(value);
}
/** How many tokens a person's apps may ask for in a minute. */
export const readAppTokensPerMinute = (environment: Environment) =>
  readPerMinute(environment, "MB_APP_TOKENS_PER_MINUTE", APP_TOKEN_LIMIT);
/** How many tokens all guests of an open demo may ask for in a minute. */
export const readAppGuestTokensPerMinute = (environment: Environment) =>
  readPerMinute(
    environment,
    "MB_APP_GUEST_TOKENS_PER_MINUTE",
    APP_GUEST_TOKEN_LIMIT,
  );
/** How many record reads a person's own browser may make in a minute. */
export const readRecordReadsPerMinute = (environment: Environment) =>
  readPerMinute(environment, "MB_RECORD_READS_PER_MINUTE", RECORD_READ_LIMIT);
/** What an app's declared reads may take: a person's calls, the keys and the rows. */
export const readAppReadsPerMinute = (environment: Environment) =>
  readPerMinute(environment, "MB_APP_READS_PER_MINUTE", APP_READ_LIMIT);
export function readAppServerReadsPerMinute(environment: Environment) {
  const total = readPerMinute(
    environment,
    "MB_APP_SERVER_READS_PER_MINUTE",
    APP_SERVER_READ_LIMIT,
  );
  // A person may make ten times their reads in calls. A total under two of
  // those lets one person's loop stop the app for everyone else.
  const least = readAppReadsPerMinute(environment) * 20;
  if (total < least)
    throw new Error(
      `MB_APP_SERVER_READS_PER_MINUTE must be at least ${String(least)}, twenty times MB_APP_READS_PER_MINUTE`,
    );
  return total;
}
/** What an app's work may take: the sets and ends in a minute, the pieces open at once, and the messages in a day to a person and to everyone. */
export const readAppWorkPerMinute = (environment: Environment) =>
  readPerMinute(environment, "MB_APP_WORK_PER_MINUTE", APP_WORK_LIMIT);
export const readAppOpenWork = (environment: Environment) =>
  readPerMinute(environment, "MB_APP_OPEN_WORK", APP_OPEN_WORK_LIMIT);
export const readAppMessagesPerDay = (environment: Environment) =>
  readPerMinute(environment, "MB_APP_MESSAGES_PER_DAY", APP_MESSAGE_LIMIT);
export const readAppMessagesPerDayTotal = (environment: Environment) =>
  readPerMinute(
    environment,
    "MB_APP_MESSAGES_PER_DAY_TOTAL",
    APP_MESSAGE_TOTAL_LIMIT,
  );
export const readAppReadKeys = (environment: Environment) =>
  readPerMinute(environment, "MB_APP_READ_KEYS", APP_READ_KEY_LIMIT);
export const readAssistantTools = (environment: Environment) =>
  readPerMinute(environment, "MB_ASSISTANT_TOOLS", ASSISTANT_TOOL_LIMIT);
export const readAssistantRequests = (environment: Environment) =>
  readPerMinute(environment, "MB_ASSISTANT_REQUESTS", ASSISTANT_REQUEST_LIMIT);
export const readAppReadRows = (environment: Environment) =>
  readPerMinute(environment, "MB_APP_READ_ROWS", APP_READ_ROW_LIMIT);
export const HTTP_TIMEOUTS = {
  headersTimeout: 5_000,
  requestTimeout: 10_000,
  keepAliveTimeout: 1_000,
  connectionsCheckingInterval: 1_000,
};
/** Same ASCII URL rule as stack.schema.json; never parse or fetch this public value. */
export function readExternalCheckUrl(environment: Environment): string | null {
  const raw = environment.MB_EXTERNAL_CHECK_URL;
  if (!raw) return null;
  const literal =
    /^https:\/\/[A-Za-z0-9.-]+(?::0*(?:[1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5]))?(?:\/(?:[A-Za-z0-9._~!$&'()*+,;=:@\/-]|%[A-Fa-f0-9]{2})*)?(?![\s\S])/;
  if (raw.length > 2048 || !literal.test(raw))
    throw new Error(
      "MB_EXTERNAL_CHECK_URL must be an https status-page URL without credentials, query or fragment",
    );
  return raw;
}

export function readVictoriaMetricsUrl(environment: Environment): URL | null {
  const raw = environment.VICTORIAMETRICS_URL;
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("VICTORIAMETRICS_URL must be an HTTP(S) origin");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("VICTORIAMETRICS_URL must be an HTTP(S) origin");
  return url;
}
