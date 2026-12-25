import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";
import { failureBucket } from "./client-address.js";
import {
  APP_SERVER_READ_LIMIT,
  APP_WORK_LIMIT,
  createRateLimiter,
  type RateLimit,
  type RateLimiter,
} from "../services/rate-limit.js";

/** An API key is this, then 32 random bytes in base64url (43 characters). */
export const API_KEY_PREFIX = "mb_sk_";
/** The most days a key may live; the database holds it too (service_account_api_key_expiry_check). */
export const API_KEY_MAX_DAYS = 90;
/** Requests one key may make in a minute, counted in query_rate with the queries'. */
export const API_KEY_RATE_LIMIT: RateLimit = { limit: 120, windowSeconds: 60 };
/**
 * Failed keys from one address in a minute: a bearer that is unknown,
 * malformed, expired, revoked, of an account that no longer allows it, or from
 * outside its source_cidrs. Peeked before a key is looked up and counted after
 * a lookup that fails, so no address can make the database look up more than
 * this many keys that do not work. A valid key is never counted here: it has
 * its own, lower, limit.
 */
export const API_KEY_FAILURE_LIMIT: RateLimit = {
  limit: 600,
  windowSeconds: 60,
};
/** A key's ceiling on app reads, as a multiple of what the app's server may send. */
export const APP_READ_CEILING = 10;
/** A key's ceiling on its app's work, as the same multiple of what its server may send. */
export const APP_WORK_CEILING = 10;
/** A route a key's requests are counted apart for: an app's declared read. */
export const isAppRead = (method: string, path: string) =>
  method === "POST" && /^\/api\/v1\/apps\/[^/]+\/reads\/[^/]+$/.test(path);
/** The principal id a key's app reads are counted under. */
export const appReadKeyId = (id: string) => `api_key_app_read:${id}`;
/**
 * The other routes counted apart, those an app's server calls for its work: a
 * piece set or ended, and the app's people. Each has limits of its own behind
 * this (services/app-work.ts), and none of them raises the reads' ceiling.
 */
export const isAppWork = (method: string, path: string) =>
  ((method === "PUT" || method === "DELETE") &&
    /^\/api\/v1\/apps\/[^/]+\/work\/[^/]+\/[^/]+$/.test(path)) ||
  (method === "GET" && /^\/api\/v1\/apps\/[^/]+\/people$/.test(path));
/** The principal id a key's calls for its app's work are counted under. */
export const appWorkKeyId = (id: string) => `api_key_app_work:${id}`;
/** The principal id a key's requests are counted under: an account name never holds a colon. */
export const apiKeyPrincipalId = (id: string) => `api_key:${id}`;
/** The id an address's failures are counted under (failureBucket: an IPv6 address by its /64). */
export const failurePrincipalId = (address: string | null) =>
  `mb_sk_failures:${failureBucket(address)}`;

/**
 * What API key authentication needs and may not borrow from the api's main
 * pool: the shared runtime's own ten-connection deadlined credential pool,
 * the lookups and the stamp on it, and the counters. Keys
 * come in from the internet before anyone is known, so the lookups must not
 * be able to exhaust the pool the rest of the api works on.
 */
export type ApiKeyRuntime = {
  pool: Pool;
  keyLimiter: RateLimiter;
  failureLimiter: RateLimiter;
  /**
   * Counts a key's app reads instead of keyLimiter, so one person's loop never
   * spends the app's total here. Only a ceiling on a flood: the totals that
   * count are the read's own (services/app-reads.ts).
   */
  appReads: { limiter: RateLimiter; perMinute: number };
  /** The same for a key's calls for its app's work (services/app-work.ts). */
  appWork: { limiter: RateLimiter; perMinute: number };
};

export const apiKeyRuntime = (
  pool: Pool,
  appReadsPerMinute: number = APP_SERVER_READ_LIMIT.default,
  appWorkPerMinute: number = APP_WORK_LIMIT.default,
): ApiKeyRuntime => ({
  pool,
  appReads: {
    limiter: createRateLimiter(pool, {
      limit: appReadsPerMinute * APP_READ_CEILING,
      windowSeconds: 60,
    }),
    perMinute: appReadsPerMinute * APP_READ_CEILING,
  },
  appWork: {
    limiter: createRateLimiter(pool, {
      limit: appWorkPerMinute * APP_WORK_CEILING,
      windowSeconds: 60,
    }),
    perMinute: appWorkPerMinute * APP_WORK_CEILING,
  },
  keyLimiter: createRateLimiter(pool, API_KEY_RATE_LIMIT),
  failureLimiter: createRateLimiter(pool, API_KEY_FAILURE_LIMIT),
});

const SHAPE = /^mb_sk_[A-Za-z0-9_-]{43}$/;

export const isApiKey = (token: string) => token.startsWith(API_KEY_PREFIX);

export const generateApiKey = () =>
  `${API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;

/** What the database keeps of a key: its SHA-256, in hex. */
export const digestOf = (key: string) =>
  createHash("sha256").update(key).digest("hex");

export type LiveApiKey = {
  id: string;
  account: string;
  createdAt: Date;
  /** The database's clock at the read. */
  at: Date;
};

/**
 * The key's row if it is live now: not revoked, not past its expiry, of an
 * account the sync allows API keys, and made since the account last became
 * allowed. Found by the digest of the key, never by the key; the digests are
 * then compared in constant time. null for every other case, and nothing says
 * which: the caller answers all of them alike.
 */
export async function findLiveApiKey(
  pool: Pool,
  key: string,
): Promise<LiveApiKey | null> {
  if (!SHAPE.test(key)) return null;
  const digest = digestOf(key);
  const { rows } = await pool.query<{
    id: string;
    account: string;
    key_digest: string;
    created_at: Date;
    at: Date;
  }>(
    `select k.id, k.account, k.key_digest, k.created_at, now() as at
     from service_account_api_key k
     join service_account a on a.name = k.account
     where k.key_digest = $1 and k.revoked_at is null and k.expires_at > now()
       and a.api_keys_allowed and k.created_at >= a.enabled_at`,
    [digest],
  );
  const [row] = rows;
  if (
    row === undefined ||
    !timingSafeEqual(Buffer.from(row.key_digest), Buffer.from(digest))
  )
    return null;
  return {
    id: row.id,
    account: row.account,
    createdAt: row.created_at,
    at: row.at,
  };
}

/** Stamps last_used_at, at most once a minute per key so a busy script does not write on every request. */
export async function stampUsed(
  pool: Pool,
  id: string,
  clientId?: string,
): Promise<void> {
  if (clientId !== undefined) {
    await pool.query(
      `update service_account_key set last_used_at = now()
      where id in (select id from service_account_key
       where kid = $1 and client_id = $2 and (last_used_at is null or last_used_at < now() - interval '1 minute')
       for update skip locked)`,
      [id, clientId],
    );
    return;
  }
  await pool.query(
    `update service_account_api_key set last_used_at = now()
     where id in (select id from service_account_api_key
       where id = $1 and (last_used_at is null or last_used_at < now() - interval '1 minute')
       for update skip locked)`,
    [id],
  );
}
