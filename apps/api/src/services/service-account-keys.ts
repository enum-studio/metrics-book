import { createHash, randomUUID } from "node:crypto";
import { calculateJwkThumbprint, importJWK } from "jose";
import type { Pool } from "pg";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { ProjectAccess } from "../access/project-access.js";
import type { AuditLog } from "../audit/audit-log.js";
import { createAdminActions, guarded } from "./admin-action.js";
import { ServiceError } from "./query.js";
import {
  API_KEY_MAX_DAYS,
  digestOf,
  generateApiKey,
} from "../auth/api-keys.js";
import {
  clientIdOf,
  keyExpiry,
  keyPairAccount,
} from "../auth/service-accounts.js";

export type AddedKey = {
  kid: string;
  alg: string;
  created_at: string;
  /** When the declaration's max_key_age_days stops the key signing: upload its successor before. */
  expires_at: string;
};

export type RevokedKey = { kid: string; revoked_at: string };

/** The one answer that holds the key itself: shown here and never again. */
export type CreatedApiKey = {
  id: string;
  key: string;
  expires_at: string;
  account: string;
};

export type RevokedApiKey = { id: string; account: string; revoked_at: string };

export interface ServiceAccountKeys {
  add(
    principal: Principal,
    requestId: string,
    name: string,
    body: unknown,
  ): Promise<AddedKey>;
  revoke(
    principal: Principal,
    requestId: string,
    name: string,
    kid: string,
  ): Promise<RevokedKey>;
  createApiKey(
    principal: Principal,
    requestId: string,
    name: string,
    /** The request body as sent: read only once the request is allowed. */
    body: string,
  ): Promise<CreatedApiKey>;
  revokeApiKey(
    principal: Principal,
    requestId: string,
    name: string,
    id: string,
  ): Promise<RevokedApiKey>;
}

export type KeysDeps = {
  /** Connected as api_rw. */
  pool: Pool;
  authorizer: Authorizer;
  audit: AuditLog;
  access: ProjectAccess;
  baseUrl: URL;
};

const ACCOUNT = /^[a-z][a-z0-9_]{0,63}$/;
/** What a private JWK holds that a public one never does (RFC 7517, 7518). */
const PRIVATE_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"];
const ALGORITHMS: Record<string, string> = {
  "EC/P-256": "ES256",
  "OKP/Ed25519": "EdDSA",
};
const KEY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PUBLIC_ONLY =
  "Upload one public JWK: an EC P-256 key (kty EC, crv P-256, x, y) or an Ed25519 key (kty OKP, crv Ed25519, x); RSA is not accepted. Make a key with: openssl genpkey -algorithm ed25519 -out key.pem, and take its public half as a JWK. mb sa keygen <name> makes the pair and uploads only the public JWK.";

/**
 * The one public key a request body holds, cut down to what the database
 * keeps: kty, crv, x, y, the kid (the RFC 7638 thumbprint unless one is
 * given), alg and use. The database refuses the rest again
 * (service_account_key_public_check), so this only says why in words.
 */
export async function parsePublicJwk(
  body: unknown,
): Promise<{ kid: string; alg: string; jwk: Record<string, string> }> {
  const invalid = (message: string) =>
    new ServiceError(
      400,
      "invalid_key",
      message.includes(PUBLIC_ONLY) ? message : `${message} ${PUBLIC_ONLY}`,
    );
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw invalid(`The body must be one JWK as a JSON object. ${PUBLIC_ONLY}`);
  const given: Record<string, unknown> = Object.fromEntries(
    Object.entries(body),
  );
  if ("keys" in given)
    throw new ServiceError(
      400,
      "key_set_refused",
      `Send one key, not a key set: put the key's own members at the top level. ${PUBLIC_ONLY}`,
    );
  const privateMember = PRIVATE_MEMBERS.find((member) => member in given);
  if (privateMember !== undefined)
    throw new ServiceError(
      400,
      "private_key_refused",
      `That JWK holds private key material (member ${privateMember}). Keep the private key on your machine and upload only the public half. If this key was ever sent anywhere, make a new pair. ${PUBLIC_ONLY}`,
    );
  const alg = ALGORITHMS[`${String(given.kty)}/${String(given.crv)}`];
  if (alg === undefined)
    throw new ServiceError(
      400,
      "unsupported_key",
      `This key type is not accepted. ${PUBLIC_ONLY}`,
    );
  const { x, y, kid, use } = given;
  if (typeof x !== "string" || (alg === "ES256" && typeof y !== "string"))
    throw invalid(`The key lacks its coordinates. ${PUBLIC_ONLY}`);
  if (given.alg !== undefined && given.alg !== alg)
    throw invalid(`alg must be ${alg} for this key, or left out.`);
  if (use !== undefined && use !== "sig")
    throw invalid('use must be "sig", or left out: the key only signs.');
  const jwk: Record<string, string> = {
    kty: String(given.kty),
    crv: String(given.crv),
    x,
    ...(typeof y === "string" && { y }),
  };
  try {
    await importJWK(jwk, alg);
  } catch (cause) {
    throw new ServiceError(
      400,
      "invalid_key",
      `These coordinates are not a point on the curve. ${PUBLIC_ONLY}`,
      undefined,
      { cause },
    );
  }
  const id =
    kid === undefined ? await calculateJwkThumbprint(jwk, "sha256") : kid;
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id))
    throw invalid(
      "kid is 1 to 128 characters of letters, digits, - and _, or left out for the key's thumbprint.",
    );
  return { kid: id, alg, jwk: { ...jwk, kid: id, alg, use: "sig" } };
}

const FORBIDDEN =
  "Managing service account keys needs a person with the admin role (manage_credentials). Ask an admin to change your roles through People or mb access.";

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

/** The constraint a Postgres error names, if it is one. */
function constraintOf(error: unknown): string | undefined {
  const named: unknown =
    typeof error === "object" && error !== null && "constraint" in error
      ? error.constraint
      : undefined;
  return typeof named === "string" ? named : undefined;
}

/**
 * Adds and revokes the public keys of service accounts. Only a person does:
 * a service account never manages keys, its own included, whatever roles it
 * holds (rule 14: no agent credential can write). Both ask Cerbos for
 * `admin` `manage_credentials` first and write the decision before they act,
 * then the result, as the query service does; a request the audit log cannot
 * record is not served. The database holds what is valid: two live slots per
 * account, a public key only, a kid used once.
 */
export function createServiceAccountKeys(deps: KeysDeps): ServiceAccountKeys {
  const { pool, access } = deps;
  const act = createAdminActions(deps);

  /** `detail` names the key for the decision row, so the trail says which key before anything is inserted. */
  const acting = <T>(
    principal: Principal,
    requestId: string,
    action: string,
    name: string,
    detail: () => Promise<string | undefined>,
    work: () => Promise<T>,
    reasonOf: (done: T) => string,
  ) =>
    act({
      principal,
      requestId,
      action,
      permission: "manage_credentials",
      resourceId: ACCOUNT.test(name)
        ? `service_account:${name}`
        : `(invalid name) ${sha256(name)}`,
      forbidden: FORBIDDEN,
      detail,
      work,
      reasonOf,
    });

  function declared(name: string) {
    const declaration = ACCOUNT.test(name)
      ? access.serviceAccounts.get(name)
      : undefined;
    if (declaration === undefined)
      throw new ServiceError(
        404,
        "service_account_not_found",
        "No service account by that name is declared in access/service_accounts.yml. Declare it there, deploy, then upload the key.",
      );
    if (keyPairAccount(access, name) === undefined)
      throw new ServiceError(
        400,
        "key_pair_not_allowed",
        "This account does not allow key pairs. Add key_pair to its credential_kinds in access/service_accounts.yml and deploy.",
      );
    return declaration;
  }

  async function insert(
    name: string,
    principal: Principal,
    key: Awaited<ReturnType<typeof parsePublicJwk>>,
  ): Promise<Date> {
    // The first free slot of the two. Two uploads racing for one slot: the
    // unique index refuses the second, which then takes the other.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const { rows } = await pool.query<{ created_at: Date }>(
          `insert into service_account_key (client_id, kid, slot, public_jwk, created_by)
           select $1::text, $2::text, candidate, $3::jsonb, $4::text
           from unnest(array[1, 2]) as candidate
           where exists (select 1 from oauth_client
               where client_id = $1 and disabled is not true)
             and not exists (select 1 from service_account_key
               where client_id = $1 and slot = candidate and revoked_at is null)
           order by candidate limit 1 returning created_at`,
          [clientIdOf(name), key.kid, key.jwk, principal.id],
        );
        if (rows[0] !== undefined) return rows[0].created_at;
        // No slot taken: the account is gone, or full. A deploy may have
        // disabled it while this instance still declared it.
        const { rows: client } = await pool.query<{ disabled: boolean | null }>(
          "select disabled from oauth_client where client_id = $1",
          [clientIdOf(name)],
        );
        if (client[0] === undefined)
          throw new ServiceError(
            503,
            "not_ready",
            "The api is still setting up this account's client. Retry in a few seconds.",
          );
        if (client[0].disabled === true)
          throw new ServiceError(
            409,
            "service_account_disabled",
            "This account was removed from access/service_accounts.yml by a deploy, so it takes no key. Declare it again, deploy, then upload the key.",
          );
        const { rows: live } = await pool.query<{ kid: string }>(
          `select kid from service_account_key
           where client_id = $1 and revoked_at is null order by slot`,
          [clientIdOf(name)],
        );
        throw new ServiceError(
          409,
          "too_many_live_keys",
          `This account already has two live keys (${live.map((each) => each.kid).join(", ")}). Revoke one with DELETE /api/v1/admin/service-accounts/${name}/keys/<kid>, then upload again.`,
        );
      } catch (error) {
        const constraint = constraintOf(error);
        if (constraint === "service_account_key_live_slot_uidx") continue;
        // The client was disabled between the check above and the insert.
        if (constraint === "service_account_key_client_enabled")
          throw new ServiceError(
            409,
            "service_account_disabled",
            "This account was removed from access/service_accounts.yml by a deploy, so it takes no key. Declare it again, deploy, then upload the key.",
            undefined,
            { cause: error },
          );
        if (constraint === "service_account_key_kid_uidx")
          throw new ServiceError(
            409,
            "key_exists",
            `A key with kid ${key.kid} was uploaded before, and a kid is never reused. Make a new key pair.`,
          );
        if (
          constraint ===
          "service_account_key_client_id_oauth_client_client_id_fk"
        )
          throw new ServiceError(
            503,
            "not_ready",
            "The api is still setting up this account's client. Retry in a few seconds.",
          );
        if (constraint?.startsWith("service_account_key_") === true)
          throw new ServiceError(
            400,
            "invalid_key",
            `The database refused this key. ${PUBLIC_ONLY}`,
            undefined,
            { cause: error },
          );
        throw error;
      }
    }
    throw new ServiceError(
      409,
      "busy",
      "Another upload for this account was in progress. Retry.",
    );
  }

  /** The declaration of an account that may hold API keys, or the refusal that says what to change. */
  function declaredForApiKeys(name: string) {
    const declaration = ACCOUNT.test(name)
      ? access.serviceAccounts.get(name)
      : undefined;
    if (declaration === undefined)
      throw new ServiceError(
        404,
        "service_account_not_found",
        "No service account by that name is declared in access/service_accounts.yml. Declare it there, with api_key in credential_kinds, deploy, then make the key.",
      );
    if (!declaration.credential_kinds.includes("api_key"))
      throw new ServiceError(
        400,
        "api_key_not_allowed",
        "This account does not allow API keys. Add api_key to its credential_kinds in access/service_accounts.yml and deploy.",
      );
    return declaration;
  }

  /** The days a new key may live, at most: 90, and the declaration's max_key_age_days if lower. */
  const apiKeyDays = ({ max_key_age_days }: { max_key_age_days: number }) =>
    Math.min(API_KEY_MAX_DAYS, max_key_age_days);

  /** expires_in_days from the body, or the most allowed when the body leaves it out. */
  function expiryDays(text: string, most: number): number {
    if (text === "") return most;
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new ServiceError(
        400,
        "invalid_body",
        `The body is not JSON. Send {"expires_in_days": ${String(most)}}, or no body for ${String(most)} days.`,
      );
    }
    if (typeof body !== "object" || body === null || Array.isArray(body))
      throw new ServiceError(
        400,
        "invalid_body",
        `Send a JSON object like {"expires_in_days": ${String(most)}}, or no body for ${String(most)} days.`,
      );
    const given: Record<string, unknown> = Object.fromEntries(
      Object.entries(body),
    );
    const unknown = Object.keys(given).find(
      (each) => each !== "expires_in_days",
    );
    if (unknown !== undefined)
      throw new ServiceError(
        400,
        "unknown_field",
        `The body has no field ${unknown.slice(0, 40)}. The only field is expires_in_days, a whole number of days from 1 to ${String(most)}.`,
      );
    const days = given.expires_in_days;
    if (days === undefined) return most;
    if (typeof days !== "number" || !Number.isInteger(days))
      throw new ServiceError(
        400,
        "invalid_expiry",
        `expires_in_days must be a whole number of days from 1 to ${String(most)}; it was ${typeof days === "number" ? "not a whole number" : `a ${typeof days}`}.`,
      );
    if (days < 1)
      throw new ServiceError(
        400,
        "invalid_expiry",
        `expires_in_days ${String(days)} is under 1; use 1 or more, up to ${String(most)}.`,
      );
    if (days > most)
      throw new ServiceError(
        400,
        "expiry_too_long",
        `expires_in_days ${String(days)} is over ${String(most)}; use ${String(most)} or less.${most < API_KEY_MAX_DAYS ? " This account's max_key_age_days in access/service_accounts.yml sets the limit." : ""}`,
      );
    return days;
  }

  /**
   * One insert: the database refuses an account not allowed API keys
   * (trigger), a key over 90 days (check) and a bad digest (check), whatever
   * was checked before it.
   */
  async function insertApiKey(
    id: string,
    name: string,
    digest: string,
    principal: Principal,
    days: number,
  ): Promise<Date> {
    // The first free slot of the two, as for key pairs. Two makers racing for
    // one slot: the unique index refuses the second, which then takes the other.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const { rows } = await pool.query<{ expires_at: Date }>(
          `insert into service_account_api_key (id, account, slot, key_digest, created_by, expires_at)
           select $1::uuid, $2::text, candidate, $3::text, $4::text,
             now() + make_interval(days => $5::int)
           from unnest(array[1, 2]) as candidate
           where not exists (select 1 from service_account_api_key
             where account = $2 and slot = candidate and revoked_at is null)
           order by candidate limit 1 returning expires_at`,
          [id, name, digest, principal.id, days],
        );
        if (rows[0] !== undefined) return rows[0].expires_at;
        const { rows: live } = await pool.query<{
          id: string;
          expires_at: Date;
        }>(
          `select id, expires_at from service_account_api_key
           where account = $1 and revoked_at is null order by slot`,
          [name],
        );
        const held = live
          .map((each) => `${each.id}, expires ${each.expires_at.toISOString()}`)
          .join("; ");
        throw new ServiceError(
          409,
          "too_many_live_keys",
          `This account already has two live keys (${held}). Revoke one first with DELETE /api/v1/admin/service-accounts/${name}/api-keys/<id>, then make the key. A key past its expiry still counts until it is revoked.`,
        );
      } catch (error) {
        const constraint = constraintOf(error);
        if (constraint === "service_account_api_key_live_slot_uidx") continue;
        if (constraint === "service_account_api_key_account_allowed")
          throw new ServiceError(
            409,
            "service_account_disabled",
            "This account was removed from access/service_accounts.yml, or no longer lists api_key, by a deploy, so it takes no key. Declare it again, deploy, then make the key.",
            undefined,
            { cause: error },
          );
        if (
          constraint ===
          "service_account_api_key_account_service_account_name_fk"
        )
          throw new ServiceError(
            503,
            "not_ready",
            "The api is still setting up this account. Retry in a few seconds.",
            undefined,
            { cause: error },
          );
        throw error;
      }
    }
    throw new ServiceError(
      409,
      "busy",
      "Another key for this account was being made. Retry.",
    );
  }

  return {
    add: (principal, requestId, name, body) => {
      // Read once, and only for a request that is allowed.
      let parsing: ReturnType<typeof parsePublicJwk> | undefined;
      const parsed = () => (parsing ??= parsePublicJwk(body));
      return guarded(() =>
        acting(
          principal,
          requestId,
          "add_service_account_key",
          name,
          () =>
            parsed().then(
              (key) => `kid ${key.kid}`,
              () => undefined,
            ),
          async () => {
            const { max_key_age_days } = declared(name);
            const key = await parsed();
            const createdAt = await insert(name, principal, key);
            return {
              kid: key.kid,
              alg: key.alg,
              created_at: createdAt.toISOString(),
              expires_at: keyExpiry(createdAt, max_key_age_days).toISOString(),
            };
          },
          (done) => `kid ${done.kid}`,
        ),
      );
    },

    revoke: (principal, requestId, name, kid) =>
      guarded(() =>
        acting(
          principal,
          requestId,
          "revoke_service_account_key",
          name,
          () => Promise.resolve(`kid ${kid.slice(0, 200)}`),
          async () => {
            declared(name);
            const { rows } = await pool.query<{ revoked_at: Date }>(
              `update service_account_key set revoked_at = coalesce(revoked_at, now())
               where client_id = $1 and kid = $2 returning revoked_at`,
              [clientIdOf(name), kid],
            );
            if (rows[0] === undefined)
              throw new ServiceError(
                404,
                "key_not_found",
                "This account has no key with that kid. Use the kid returned when the key was uploaded, or the thumbprint of its public key.",
              );
            return { kid, revoked_at: rows[0].revoked_at.toISOString() };
          },
          (done) => `kid ${done.kid}`,
        ),
      ),

    createApiKey: (principal, requestId, name, body) => {
      // Made before the decision row, so the row names the key it is about.
      const id = randomUUID();
      return guarded(() =>
        acting(
          principal,
          requestId,
          "create_service_account_api_key",
          name,
          () => Promise.resolve(`api key ${id}`),
          async () => {
            const declaration = declaredForApiKeys(name);
            const days = expiryDays(body, apiKeyDays(declaration));
            const key = generateApiKey();
            const expiresAt = await insertApiKey(
              id,
              name,
              digestOf(key),
              principal,
              days,
            );
            return {
              id,
              key,
              expires_at: expiresAt.toISOString(),
              account: name,
            };
          },
          (done) => `api key ${done.id}`,
        ),
      );
    },

    revokeApiKey: (principal, requestId, name, id) =>
      guarded(() =>
        acting(
          principal,
          requestId,
          "revoke_service_account_api_key",
          name,
          // What was typed in the path is never copied: it may be a key.
          () =>
            Promise.resolve(
              KEY_ID.test(id) ? `api key ${id}` : "api key (not an id)",
            ),
          async () => {
            const { rows } = await pool.query<{ revoked_at: Date }>(
              `update service_account_api_key
               set revoked_at = coalesce(revoked_at, now())
               where account = $1 and id::text = $2 returning revoked_at`,
              [name, id],
            );
            if (rows[0] === undefined)
              throw new ServiceError(
                404,
                "api_key_not_found",
                "This account has no API key with that id. Use the id returned when the key was made.",
              );
            return {
              id,
              account: name,
              revoked_at: rows[0].revoked_at.toISOString(),
            };
          },
          (done) => `api key ${done.id}`,
        ),
      ),
  };
}
