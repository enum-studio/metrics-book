import {
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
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
  "This link has expired, was already used, was replaced by a newer one, or was withdrawn. Ask your administrator for a new link.";

/**
 * Consecutive attempts before a count slows: five go through, then each waits
 * a minute, doubling up to fifteen, and a day without an attempt forgets it.
 * Three counts use it (docs/decisions/password_sign_in.md):
 *
 * - an address, from every client without a known device for it: the bound
 *   on guessing from any number of networks, and one that refuses the right
 *   password too;
 * - an address from one client network (an IPv4 address, an IPv6 /64),
 *   counted first, so a guesser's network stays slowed when the person's own
 *   success clears the address's count;
 * - a known device of the address, from any network, in place of both: a
 *   guesser cannot hold the person's own device, and a stolen device cookie
 *   guesses no faster than an address.
 *
 * A success clears the counts it was checked against.
 */
export const EMAIL_FREE_ATTEMPTS = 5;
export const EMAIL_BACKOFF_MS = 60_000;
export const EMAIL_BACKOFF_CAP_MS = 15 * 60_000;

/**
 * A known device: a cookie the api sets on a password sign-in or a password
 * set, holding for each address an entry of its issue time, a random nonce
 * and an HMAC of both and the address's digest under a key derived from
 * AUTH_SECRET. It holds no address. Thirty days, renewed by each sign-in: a
 * person who signs in monthly keeps it, and a stolen or forgotten cookie ends
 * within the month. Five addresses at most, the newest kept, on the sign-in
 * path alone.
 */
export const DEVICE_COOKIE = "password_device";
export const DEVICE_COOKIE_PATH = "/sign-in";
export const DEVICE_LIFETIME_MS = 30 * 86_400_000;
export const DEVICE_ADDRESSES = 5;
/** Five entries and their separators fit; a longer value is no device's. */
const DEVICE_COOKIE_MAX = 512;
/** How far ahead of this clock an entry's issue time may be: another api's clock. */
const DEVICE_CLOCK_SKEW_MS = 5 * 60_000;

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

/** An address as the counts and the device cookie name it. */
function foldAddress(email: string): string {
  return asciiLowercase(email.trim());
}

/**
 * A key for one use, HKDF-SHA256 over AUTH_SECRET as the api's other keys are
 * (masking.ts, model-tests.ts), which signs Better Auth's cookies and tokens:
 * the device cookie's MAC and the rate-limit keys each have their own label.
 */
export function passwordKey(
  secret: string,
  use: "rate limit" | "device cookie",
): Buffer {
  return Buffer.from(
    hkdfSync("sha256", secret, "", `metrics-book password ${use}`, 32),
  );
}

/**
 * A rate-limit key: an HMAC under the api's secret, so `rate_limit`, which
 * backups copy, holds no address, no digest anyone can compute from one, and
 * no client network.
 */
function rateKey(
  secret: string,
  kind: "address" | "network" | "device",
  ...parts: string[]
): string {
  return `password-${kind}|${createHmac(
    "sha256",
    passwordKey(secret, "rate limit"),
  )
    .update(JSON.stringify([kind, ...parts]))
    .digest("hex")}`;
}

/**
 * What a request checks its device entries against: the device cookie's key,
 * derived once a request, and the address's digest.
 */
type DeviceCheck = { key: Buffer; digest: string };

function deviceCheck(secret: string, address: string): DeviceCheck {
  return {
    key: passwordKey(secret, "device cookie"),
    digest: createHash("sha256").update(address, "utf8").digest("hex"),
  };
}

/** A device entry's MAC over the address's digest, its issue time and its nonce. */
function deviceMac(
  { key, digest }: DeviceCheck,
  issued: string,
  nonce: string,
): string {
  return createHmac("sha256", key)
    .update(JSON.stringify([digest, issued, nonce]))
    .digest("base64url");
}

const DEVICE_ENTRY = /^(\d{13})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;

/**
 * Every value of the cookie in a Cookie header, each of at most
 * DEVICE_COOKIE_MAX characters; a longer one is skipped unread. Better Call's
 * getCookie keeps only the first value of a name. A sibling site can set the
 * name for a parent domain, a host below the api or a Partitioned copy, and
 * the browser may send any number of those before the api's own
 * (docs/decisions/password_sign_in.md), so no count of values is a bound:
 * every value is read. Node's limit on a request's headers, 16 KiB by
 * default and not raised by the api's server (main.ts), bounds the work: a
 * few hundred entries, each one MAC.
 */
function deviceCookieValues(header: string | null, name: string): string[] {
  const values: string[] = [];
  if (header === null) return values;
  for (const pair of header.split(";")) {
    const equals = pair.indexOf("=");
    if (equals === -1 || pair.slice(0, equals).trim() !== name) continue;
    const value = pair.slice(equals + 1).trim();
    if (value.length <= DEVICE_COOKIE_MAX) values.push(value);
  }
  return values;
}

/**
 * The cookie values' well-formed, unexpired entries, in the order sent, each
 * once and at most DEVICE_ADDRESSES of each value, with the index of the
 * value it came from.
 */
function deviceEntries(cookies: readonly string[], now: number) {
  const seen = new Set<string>();
  return cookies.flatMap((cookie, value) =>
    cookie
      .split("~")
      .slice(0, DEVICE_ADDRESSES)
      .flatMap((entry) => {
        if (seen.has(entry)) return [];
        seen.add(entry);
        const [, issued = "", nonce = "", mac = ""] =
          DEVICE_ENTRY.exec(entry) ?? [];
        const at = Number(issued);
        return issued !== "" &&
          at > now - DEVICE_LIFETIME_MS &&
          at <= now + DEVICE_CLOCK_SKEW_MS
          ? [{ entry, issued, nonce, mac, value }]
          : [];
      }),
  );
}

/** Whether an entry is this address's, signed under the api's device key. */
function isAddressEntry(
  check: DeviceCheck,
  { issued, nonce, mac }: { issued: string; nonce: string; mac: string },
): boolean {
  const expected = Buffer.from(deviceMac(check, issued, nonce));
  const given = Buffer.from(mac);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** The MAC of the first entry for this address in any value, which names the device, or null. */
function knownDevice(
  check: DeviceCheck,
  cookies: readonly string[],
  now: number,
): string | null {
  return (
    deviceEntries(cookies, now).find((each) => isAddressEntry(check, each))
      ?.mac ?? null
  );
}

/**
 * One cookie value from every value sent: a new entry for this address first,
 * in place of its old ones; well-formed, unexpired entries for other
 * addresses are kept, the last dropped past the bound. The value that holds
 * this address's valid entry is the api's own, as no other site can sign
 * one, so its other entries come next and the rest after them: a sibling's
 * entries sent first cannot push them out. A malformed, expired or over-long
 * value is carried nowhere and never signed again. On /set-password the
 * browser sends no value, as the cookie's path is /sign-in, so the cookie
 * written there holds this address alone.
 */
function withDevice(
  check: DeviceCheck,
  cookies: readonly string[],
  now: number,
): string {
  const issued = String(now);
  const nonce = randomBytes(16).toString("base64url");
  const entries = deviceEntries(cookies, now);
  const own = entries.filter((each) => isAddressEntry(check, each));
  const home = own[0]?.value;
  const others = entries.filter((each) => !own.includes(each));
  return [
    `${issued}.${nonce}.${deviceMac(check, issued, nonce)}`,
    ...others.filter(({ value }) => value === home),
    ...others.filter(({ value }) => value !== home),
  ]
    .map((each) => (typeof each === "string" ? each : each.entry))
    .slice(0, DEVICE_ADDRESSES)
    .join("~");
}

/** Sets the known-device cookie for this address on the answer. */
function setDeviceCookie(
  context: {
    context: {
      secret: string;
      createAuthCookie: (
        name: string,
        attributes?: Record<string, unknown>,
      ) => { name: string; attributes: Record<string, unknown> };
    };
    getHeader: (name: string) => string | null;
    setCookie: (name: string, value: string, options?: object) => string;
  },
  check: DeviceCheck,
): void {
  const { name, attributes } = context.context.createAuthCookie(DEVICE_COOKIE, {
    path: DEVICE_COOKIE_PATH,
    maxAge: DEVICE_LIFETIME_MS / 1000,
  });
  context.setCookie(
    name,
    withDevice(
      check,
      deviceCookieValues(context.getHeader("cookie"), name),
      Date.now(),
    ),
    attributes,
  );
}

// One statement, as rate-limit-storage.ts counts: an attempt is counted when
// fewer than EMAIL_FREE_ATTEMPTS came before it, or when the backoff since
// the last counted one has passed; a refused attempt changes nothing, so
// polling never lengthens a backoff. The row as it was (seen) comes back too,
// so a later count's refusal can put this one back.
const BACKOFF_ATTEMPT = `with now_ms as (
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
    returning count, last_request
  )
  select counted.count, counted.last_request::text,
    seen.count as seen_count, seen.last_request::text as seen_last,
    greatest(1, ceil((seen.last_request
      + least($3::bigint * power(2, least(greatest(seen.count - $2::int, 0), 10))::bigint, $4::bigint)
      - now_ms.ms) / 1000.0))::int as retry_after
  from now_ms
    left join rate_limit seen on seen.key = $1
    left join counted on true`;

// Puts back what a count wrote, unless another attempt has changed it since.
const UNCOUNT_NEW =
  "delete from rate_limit where key = $1 and count = $2 and last_request = $3::bigint";
const UNCOUNT =
  "update rate_limit set count = $4, last_request = $5::bigint where key = $1 and count = $2 and last_request = $3::bigint";

type Counted = {
  count: number | null;
  last_request: string | null;
  seen_count: number | null;
  seen_last: string | null;
  retry_after: number | null;
};

/**
 * Counts one attempt against each key in turn, or refuses it with how long to
 * wait. A refusal spends nothing: the key that refuses is unchanged, the keys
 * after it are not counted, and the ones before it are put back. So a network
 * that is already slowed spends none of its address's count, and an address
 * that is held spends none of a network's.
 */
async function countAttempt(pool: Pool, keys: readonly string[]) {
  const spent: { key: string; row: Counted }[] = [];
  for (const key of keys) {
    const row = await countOne(pool, key);
    if (row.count !== null) {
      spent.push({ key, row });
      continue;
    }
    for (const { key: earlier, row: was } of spent.reverse())
      await uncount(pool, earlier, was);
    throw new APIError(
      "TOO_MANY_REQUESTS",
      {
        code: "too_many_attempts",
        message: "Too many attempts. Wait a while and try again.",
      },
      { "retry-after": String(row.retry_after ?? 60) },
    );
  }
}

async function countOne(pool: Pool, key: string): Promise<Counted> {
  try {
    const {
      rows: [row],
    } = await pool.query<Counted>(BACKOFF_ATTEMPT, [
      key,
      EMAIL_FREE_ATTEMPTS,
      EMAIL_BACKOFF_MS,
      EMAIL_BACKOFF_CAP_MS,
    ]);
    if (row === undefined) throw new Error("the count returned no row");
    return row;
  } catch {
    // Uncounted is refused, as every other limit here (rate-limit-storage.ts).
    throw APIError.fromStatus("SERVICE_UNAVAILABLE", {
      code: "unavailable",
      message: "Sign-in cannot be checked right now. Try again in a minute.",
    });
  }
}

/** Puts one count back; one that cannot be put back stays spent, the stricter way. */
async function uncount(pool: Pool, key: string, was: Counted): Promise<void> {
  await pool
    .query(
      was.seen_count === null ? UNCOUNT_NEW : UNCOUNT,
      was.seen_count === null
        ? [key, was.count, was.last_request]
        : [key, was.count, was.last_request, was.seen_count, was.seen_last],
    )
    .catch(() => undefined);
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
          const address = foldAddress(email);
          const { secret } = context.context;
          // The client's network, as Better Auth's limiter resolves the
          // client from TRUSTED_PROXIES, never a header the client wrote.
          const network = failureBucket(
            context.request === undefined
              ? null
              : requestClientAddress(
                  context.request.headers,
                  context.context.options.advanced?.ipAddress,
                ),
          );
          // A device this address signed in from, or set its password on,
          // is counted alone: guessers who hold the address do not hold it.
          // Every value of its name is read: a sibling site's cookies of the
          // same name, however many are sent first, cannot hide it.
          const check = deviceCheck(secret, address);
          const device = knownDevice(
            check,
            deviceCookieValues(
              context.getHeader("cookie"),
              context.context.createAuthCookie(DEVICE_COOKIE).name,
            ),
            Date.now(),
          );
          const keys =
            device === null
              ? [
                  rateKey(secret, "network", address, network),
                  rateKey(secret, "address", address),
                ]
              : [rateKey(secret, "device", device)];
          try {
            await countAttempt(deps.rateLimitPool, keys);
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
            "delete from rate_limit where key = any($1)",
            [keys],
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
          setDeviceCookie(context, check);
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
          // The device that set the password is known: a person whose
          // address guessers hold gets back in with a new link.
          setDeviceCookie(
            context,
            deviceCheck(context.context.secret, foldAddress(email)),
          );
          return context.json({ email, password_set: true });
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}

/** The address a live link names, or null for a used, expired, replaced, withdrawn or unknown one. */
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
