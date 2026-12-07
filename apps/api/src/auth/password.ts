import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { BetterAuthPlugin } from "better-auth";
import {
  APIError,
  createAuthEndpoint,
  formCsrfMiddleware,
} from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { asciiLowercase } from "../access/project-access.js";
import type { AuditLog } from "../audit/audit-log.js";
import { endEverything } from "../services/connections.js";
import { failureBucket, requestClientAddress } from "./client-address.js";
import { COMMON_PASSWORDS } from "./common-passwords.js";

/**
 * Password sign-in, on only when stack.yml's sign_in.providers declares
 * `password` (docs/decisions/password_sign_in.md). Nobody signs up: an admin
 * issues a one-time link (services/password-links.ts) and the person sets
 * their password with it. The hash is kept in password_credential, never in
 * Better Auth's account.password, and Better Auth's own email and password
 * routes stay off.
 */
export const PASSWORD_SIGN_IN_ID = "password-sign-in";

/** The provider a password person's user row and assignments name. */
export const PASSWORD_PROVIDER = "password";

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 128;

/** Bytes of randomness in a set-password link's token. */
export const LINK_TOKEN_BYTES = 32;
/** How long a link lives; the database refuses a longer one. */
export const LINK_LIFETIME_HOURS = 24;

/** The two in-process routes app.ts's forms post to; neither is served directly. */
export const PASSWORD_SIGN_IN_PATH = "/sign-in/password";
export const PASSWORD_SET_PATH = "/password/set";

/** The one sentence for an unknown address and a wrong password alike. */
export const WRONG_PASSWORD = "Email or password is wrong.";
export const LINK_UNUSABLE =
  "This link has expired, was already used, or was replaced by a newer one. Ask your administrator for a new link.";

/**
 * Consecutive attempts at one address from one client network (an IPv4
 * address, an IPv6 /64) before that network is slowed: five go through, then
 * each waits a minute, doubling up to fifteen. A success from the network
 * clears its count, a new link clears every count of the address, and a day
 * without an attempt forgets it. A guesser elsewhere never slows the person's
 * own network.
 */
export const EMAIL_FREE_ATTEMPTS = 5;
export const EMAIL_BACKOFF_MS = 60_000;
export const EMAIL_BACKOFF_CAP_MS = 15 * 60_000;

/**
 * The ceiling on one address from every network together: thirty attempts in
 * an hour's fixed window. One network's backoff allows at most twelve in an
 * hour, so only guessing from several networks reaches it.
 */
export const EMAIL_CEILING_ATTEMPTS = 30;
export const EMAIL_CEILING_WINDOW_MS = 60 * 60_000;

/**
 * A new link's token, and the only thing the database keeps of it: the
 * SHA-256 digest of 32 random bytes needs no slow hash to resist guessing.
 */
export function newLinkToken(): { token: string; digest: Buffer } {
  const token = randomBytes(LINK_TOKEN_BYTES).toString("base64url");
  return { token, digest: tokenDigest(token) };
}

export function tokenDigest(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

/** A token as newLinkToken writes it, or null; anything else names no link. */
export function readLinkToken(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value)
    ? value
    : null;
}

/**
 * Why a new password is refused, in the page's words, or null. The length
 * counts characters as a person types them; the hash reads NFKC, so the
 * common list and the address are compared in that form too.
 */
export function passwordProblem(
  password: string,
  confirm: string,
  email: string,
): string | null {
  if (password !== confirm)
    return "The two passwords differ. Type the same password twice.";
  const length = characters(password);
  if (length < MIN_PASSWORD_LENGTH)
    return `Use at least ${String(MIN_PASSWORD_LENGTH)} characters.`;
  if (length > MAX_PASSWORD_LENGTH)
    return `Use at most ${String(MAX_PASSWORD_LENGTH)} characters.`;
  const folded = password.normalize("NFKC").toLowerCase();
  if (folded.trim() === email.normalize("NFKC").toLowerCase())
    return "Do not use your email address as your password.";
  if (COMMON_PASSWORDS.has(folded) || new Set(folded).size === 1)
    return "This password is too common. Choose another.";
  return null;
}

/** Characters as a person types them: a surrogate pair is one. */
function characters(text: string): number {
  return text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "_").length;
}

/** An address's digest, so the rate-limit table holds no address. */
function emailDigest(email: string): string {
  return createHash("sha256")
    .update(asciiLowercase(email.trim()), "utf8")
    .digest("hex");
}

/**
 * The rate-limit key of an address from one client network. Migration 0113's
 * password_link_issue functions clear every key of an address by this form.
 */
function emailKey(email: string, network: string): string {
  return `password-email|${emailDigest(email)}|${network}`;
}

/** The rate-limit key of an address's ceiling across every network. */
function ceilingKey(email: string): string {
  return `password-address|${emailDigest(email)}`;
}

// One statement, as rate-limit-storage.ts counts: an attempt is counted when
// fewer than EMAIL_FREE_ATTEMPTS came before it, or when the backoff since
// the last counted one has passed; a refused attempt changes nothing.
const EMAIL_ATTEMPT = `with now_ms as (
    select (extract(epoch from now()) * 1000)::bigint as ms
  ),
  counted as (
    insert into rate_limit as r (id, key, count, last_request)
    select gen_random_uuid()::text, $1, 1, ms from now_ms
    on conflict (key) do update set
      count = case
        when r.last_request <= (select ms from now_ms) - 86400000 then 1
        else r.count + 1 end,
      last_request = (select ms from now_ms)
    where r.last_request <= (select ms from now_ms) - 86400000
      or r.count < $2::int
      or r.last_request <= (select ms from now_ms)
        - least($3::bigint * power(2, least(r.count - $2::int, 10))::bigint, $4::bigint)
    returning count
  )
  select (select count from counted) as count,
    greatest(1, ceil((seen.last_request
      + least($3::bigint * power(2, least(greatest(seen.count - $2::int, 0), 10))::bigint, $4::bigint)
      - now_ms.ms) / 1000.0))::int as retry_after
  from now_ms left join rate_limit seen on seen.key = $1`;

// A fixed window: last_request holds the window's start, so steady attempts
// cannot keep the window open; a refused attempt changes nothing.
const CEILING_ATTEMPT = `with now_ms as (
    select (extract(epoch from now()) * 1000)::bigint as ms
  ),
  counted as (
    insert into rate_limit as r (id, key, count, last_request)
    select gen_random_uuid()::text, $1, 1, ms from now_ms
    on conflict (key) do update set
      count = case
        when r.last_request <= (select ms from now_ms) - $3::bigint then 1
        else r.count + 1 end,
      last_request = case
        when r.last_request <= (select ms from now_ms) - $3::bigint
          then (select ms from now_ms)
        else r.last_request end
    where r.last_request <= (select ms from now_ms) - $3::bigint
      or r.count < $2::int
    returning count
  )
  select (select count from counted) as count,
    greatest(1, ceil((seen.last_request + $3::bigint - now_ms.ms) / 1000.0))::int
      as retry_after
  from now_ms left join rate_limit seen on seen.key = $1`;

/**
 * Counts one attempt at an address, or refuses it with how long to wait:
 * first against the client network's backoff, then against the address's
 * ceiling, so a network that is already slowed spends none of the ceiling.
 */
async function countAttempt(
  pool: Pool,
  email: string,
  network: string,
): Promise<void> {
  await countOne(pool, EMAIL_ATTEMPT, [
    emailKey(email, network),
    EMAIL_FREE_ATTEMPTS,
    EMAIL_BACKOFF_MS,
    EMAIL_BACKOFF_CAP_MS,
  ]);
  await countOne(pool, CEILING_ATTEMPT, [
    ceilingKey(email),
    EMAIL_CEILING_ATTEMPTS,
    EMAIL_CEILING_WINDOW_MS,
  ]);
}

async function countOne(
  pool: Pool,
  statement: string,
  parameters: (string | number)[],
): Promise<void> {
  let row: { count: number | null; retry_after: number } | undefined;
  try {
    ({
      rows: [row],
    } = await pool.query<{
      count: number | null;
      retry_after: number;
    }>(statement, parameters));
  } catch {
    // Uncounted is refused, as every other limit here (rate-limit-storage.ts).
    throw APIError.fromStatus("SERVICE_UNAVAILABLE", {
      code: "unavailable",
      message: "Sign-in cannot be checked right now. Try again in a minute.",
    });
  }
  if (row?.count === null || row === undefined) {
    const retryAfter = String(row?.retry_after ?? 60);
    throw new APIError(
      "TOO_MANY_REQUESTS",
      {
        code: "too_many_attempts",
        message: "Too many attempts. Wait a while and try again.",
      },
      { "retry-after": retryAfter },
    );
  }
}

/** A refused sign-in, on record like every other: never the password. */
async function recordRefusal(
  audit: AuditLog,
  email: string,
  error: "invalid_email_or_password" | "too_many_attempts",
): Promise<void> {
  const folded = asciiLowercase(email.trim());
  await audit.record({
    principal: {
      kind: "person",
      // What was typed names the attempt; a value that is no address is not kept.
      id:
        folded.length <= 254 && /^[^@\s]+@[^@\s]+$/.test(folded)
          ? folded
          : "invalid_address",
      roles: [],
      attributes: {},
      via: "browser",
      client_id: null,
    },
    requestId: randomUUID(),
    action: "sign_in",
    resource: { kind: "person", id: "sign_in" },
    decision: "deny",
    status: "refused",
    reason: JSON.stringify({ method: PASSWORD_PROVIDER, error }),
  });
}

export type PasswordDeps = {
  /** api_rw: the user rows, the links and hashes through their functions. */
  pool: Pool;
  /** api_rw with a deadline: the per-address counts. */
  rateLimitPool: Pool;
  audit: AuditLog;
};

const signInBody = z.object({
  email: z.string().max(1024),
  password: z.string().max(4096),
  // The provider's signed query, which its own before hook reads.
  oauth_query: z.string().optional(),
});

const setBody = z.object({
  token: z.string().max(256),
  password: z.string().max(4096),
  confirm: z.string().max(4096),
});

export function passwordSignIn(deps: PasswordDeps) {
  return {
    id: PASSWORD_SIGN_IN_ID,
    endpoints: {
      passwordSignIn: createAuthEndpoint(
        PASSWORD_SIGN_IN_PATH,
        // The same cross-site login check as Better Auth's own sign-in routes.
        { method: "POST", use: [formCsrfMiddleware], body: signInBody },
        async (context) => {
          const { email, password } = context.body;
          // The client's network, as Better Auth's limiter resolves the
          // client: a guesser's network is slowed, never the person's own.
          const network = failureBucket(
            context.request === undefined
              ? null
              : requestClientAddress(
                  context.request.headers,
                  context.context.options.advanced?.ipAddress,
                ),
          );
          try {
            await countAttempt(deps.rateLimitPool, email, network);
          } catch (error) {
            if (error instanceof APIError && error.statusCode === 429)
              await recordRefusal(deps.audit, email, "too_many_attempts");
            throw error;
          }
          const { rows } = await deps.pool.query<{
            id: string;
            hash: string | null;
          }>(
            `select u.id, public.password_hash_of(u.id) as hash from "user" u
             where u.provider = $2 and public.access_fold(u.email) = public.access_fold($1)`,
            [email.trim(), PASSWORD_PROVIDER],
          );
          const found = rows[0];
          // An unknown address costs one hash too, so the answer takes as long
          // and says the same as a wrong password (Better Auth's sign-in does
          // likewise).
          const right =
            typeof found?.hash === "string" &&
            characters(password) <= MAX_PASSWORD_LENGTH
              ? await context.context.password.verify({
                  hash: found.hash,
                  password,
                })
              : (await context.context.password.hash(password), false);
          if (!right || found === undefined) {
            await recordRefusal(deps.audit, email, "invalid_email_or_password");
            throw APIError.fromStatus("UNAUTHORIZED", {
              code: "invalid_email_or_password",
              message: WRONG_PASSWORD,
            });
          }
          await deps.rateLimitPool.query(
            "delete from rate_limit where key = $1",
            [emailKey(email, network)],
          );
          const adapter = context.context.internalAdapter;
          const user = await adapter.findUserById(found.id);
          if (user === null)
            throw APIError.fromStatus("UNAUTHORIZED", {
              code: "invalid_email_or_password",
              message: WRONG_PASSWORD,
            });
          // Admission runs here, in the session hooks every sign-in passes
          // (auth.ts), and records the sign-in.
          const session = await adapter.createSession(user.id);
          await setSessionCookie(context, { session, user });
          return context.json({ signed_in: true });
        },
      ),
      passwordSet: createAuthEndpoint(
        PASSWORD_SET_PATH,
        { method: "POST", use: [formCsrfMiddleware], body: setBody },
        async (context) => {
          const token = readLinkToken(context.body.token);
          const email = token === null ? null : await linkEmail(deps, token);
          if (token === null || email === null)
            throw APIError.fromStatus("BAD_REQUEST", {
              code: "password_link_unusable",
              message: LINK_UNUSABLE,
            });
          const problem = passwordProblem(
            context.body.password,
            context.body.confirm,
            email,
          );
          if (problem !== null)
            throw APIError.fromStatus("BAD_REQUEST", {
              code: "password_refused",
              message: problem,
            });
          // Hashed before the transaction, so the access lock is not held
          // through scrypt's work.
          const hash = await context.context.password.hash(
            context.body.password,
          );
          await setPassword(deps, {
            digest: tokenDigest(token),
            email,
            hash,
            newId: () => context.context.generateId({ model: "user" }),
          });
          return context.json({ email, password_set: true });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}

/** The address a live link names, or null for a used, expired, replaced or unknown one. */
export async function linkEmail(
  deps: Pick<PasswordDeps, "pool">,
  token: string,
): Promise<string | null> {
  const { rows } = await deps.pool.query<{ email: string | null }>(
    "select public.password_link_email($1) as email",
    [tokenDigest(token)],
  );
  return rows[0]?.email ?? null;
}

/**
 * Spends the link, in one transaction under the access lock: the person's
 * user row is made on first use, admitted like any first sign-in (a pending
 * invitation is accepted here), the hash replaces any earlier one, and every
 * session and connection the person held ends, so a reset shuts out whoever
 * knew the old password.
 */
async function setPassword(
  deps: PasswordDeps,
  input: {
    digest: Buffer;
    email: string;
    hash: string;
    newId: () => string | false;
  },
): Promise<void> {
  const client = await deps.pool.connect();
  try {
    await client.query("begin");
    try {
      await client.query("select lock_access_state()");
      const personId = await passwordPerson(client, input);
      await client.query("select public.password_link_redeem($1, $2, $3, $4)", [
        input.digest,
        personId,
        input.hash,
        randomUUID(),
      ]);
      await endEverything(client, personId);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw refusalOf(error);
    }
  } finally {
    client.release();
  }
}

/** The password person the link's address names, made and admitted on first use. */
async function passwordPerson(
  client: PoolClient,
  input: { email: string; newId: () => string | false },
): Promise<string> {
  const { rows } = await client.query<{ id: string; provider: string }>(
    `select id, provider from "user" where public.access_fold(email) = public.access_fold($1) for update`,
    [input.email],
  );
  const held = rows[0];
  if (held !== undefined) {
    if (held.provider !== PASSWORD_PROVIDER)
      throw APIError.fromStatus("FORBIDDEN", {
        code: "password_link_other_provider",
        message:
          "This address signs in another way. Ask your administrator for help.",
      });
    return held.id;
  }
  const id = input.newId();
  if (id === false) throw new Error("Better Auth gave no user id");
  // What the admin's link proves: this address, and no domain or group
  // (providers.ts SignInFacts), so only an email assignment admits it.
  await client.query(
    `insert into "user"(id, name, email, email_verified, email_verified_at_sign_in,
       domain_verified, groups, provider, created_at, updated_at)
     values ($1, $2, $2, true, true, false, '{}', $3, now(), now())`,
    [id, input.email, PASSWORD_PROVIDER],
  );
  const admitted = await client.query<{ admitted: boolean }>(
    "select public.access_admit_person($1) as admitted",
    [id],
  );
  if (admitted.rows[0]?.admitted !== true)
    throw APIError.fromStatus("FORBIDDEN", {
      code: "access_denied",
      message:
        "No current access lets this address sign in. Ask your administrator.",
    });
  return id;
}

/** A database refusal of the link as the page's sentence; anything else is thrown on. */
function refusalOf(error: unknown): unknown {
  if (error instanceof APIError) return error;
  const constraint = z.object({ constraint: z.string() }).safeParse(error)
    .data?.constraint;
  if (constraint === "password_link_unusable")
    return APIError.fromStatus("BAD_REQUEST", {
      code: "password_link_unusable",
      message: LINK_UNUSABLE,
    });
  if (constraint === "password_link_no_assignment")
    return APIError.fromStatus("FORBIDDEN", {
      code: "access_denied",
      message:
        "No current access lets this address sign in. Ask your administrator.",
    });
  if (constraint === "password_link_person_check")
    return APIError.fromStatus("FORBIDDEN", {
      code: "password_link_other_provider",
      message:
        "This address signs in another way. Ask your administrator for help.",
    });
  return error;
}
