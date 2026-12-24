import type { AssistantRights } from "./assistant-rights.js";
import type { AssistantConnections } from "./assistant-connections.js";
import type { MetricOwners } from "./metric-owners.js";
import { isDeepStrictEqual } from "node:util";
import {
  assignedValues,
  assignmentEvidence,
  grantShape,
} from "../access/database-access.js";
import type { AuditLog } from "../audit/audit-log.js";
import assignmentsSchema from "../access/schemas/assignments.schema.json" with { type: "json" };
import { calculateJwkThumbprint, type JWK } from "jose";
import type { Pool } from "pg";
import { z } from "zod";
import type { Principal } from "../access/principal.js";
import { type ProjectAccess } from "../access/project-access.js";
import { databaseRateLimitStorage } from "../http/rate-limit-storage.js";
import type { Logger } from "../log.js";
import {
  guarded,
  createOwnActions,
  type AdminActions,
} from "./admin-action.js";
import { heldRightsShape, type AccessRolesReader } from "./access-roles.js";
import type { ActionRightsReader } from "./action-rights.js";
import { createConnections } from "./connections.js";
import { notFound, ServiceError } from "./query.js";
import type { Authorizer } from "../access/authorize.js";
import { shapeKey } from "../access/reader-shape.js";
import {
  adminTarget,
  mayImpersonate,
  type ImpersonationRules,
} from "../auth/impersonation-target.js";
import { unmasks, validPolicyTag } from "./policy-tag-catalog.js";

// Old audit rows include plain reasons. Unknown evidence must remain visibly unproven.
function signInEvidence(reason: string | null) {
  if (reason === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(reason);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  const parsed = z
    .object({
      rules: z.array(z.number()),
      verified: z.boolean().optional(),
      rule_definitions: z.array(z.unknown()).optional(),
      assignments: z.array(assignmentEvidence).optional(),
    })
    .safeParse(value);
  return parsed.success ? parsed.data : null;
}

const legacyEvidence = z.object({
  email: z.string().nullable().default(null),
  domain: z.string().nullable().default(null),
  idp_group: z.string().nullable().default(null),
  provider: z.string().optional(),
  roles: z.array(z.string()),
  attributes: assignedValues.default({}),
});

export const accessTestBody = z.strictObject({
  email: z
    .string()
    .regex(new RegExp(assignmentsSchema.items.properties.email.pattern))
    .max(320),
});
export const peopleQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z
    .string()
    .max(2048)
    .regex(/^[A-Za-z0-9_-]+$/)
    .refine(
      (value) =>
        Buffer.from(value, "base64url").toString("base64url") === value &&
        !Buffer.from(value, "base64url").includes(0),
    )
    .optional(),
});
/** Why the reader can or cannot impersonate someone in the people list. */
const IMPERSONATE = [
  "allowed",
  "yourself",
  "admin",
  "suspended",
  "no_account",
  "no_access",
  "undecided",
  "not_permitted",
] as const;
type Impersonate = (typeof IMPERSONATE)[number];
export const peoplePage = z.object({
  people: z.array(
    z.object({
      id: z.string().nullable(),
      email: z.string(),
      title: z.string().nullable(),
      verified: z.boolean().nullable(),
      suspended: z.boolean(),
      impersonate: z
        .enum(IMPERSONATE)
        .describe(
          "Whether the reader can impersonate this person now, or why not: yourself, admin (holds any admin action), suspended, no_account (never let in), no_access (no role now), undecided (the list could not ask, so only the start can tell), not_permitted (the reader may impersonate nobody, or is not signed in through the browser). The start decides again.",
        ),
      access_now: z.enum(["allow", "deny"]).nullable(),
      roles: z.array(z.string()),
      rules: z.array(z.number()),
      rule_matches: z.array(
        z.object({
          rule: z.number(),
          matcher: z
            .union([
              z.object({ email: z.string(), provider: z.string().optional() }),
              z.object({ domain: z.string(), provider: z.string().optional() }),
              z.object({ idp_group: z.string(), provider: z.string() }),
            ])
            .nullable(),
        }),
      ),
      assignments: z.array(assignmentEvidence).optional(),
      last_sign_in: z.iso.datetime().nullable(),
      decision: z.string().nullable(),
    }),
  ),
  next_cursor: z.string().nullable(),
  actions: z
    .number()
    .int()
    .optional()
    .describe(
      "How many actions the project has, as many as who may do what with each lists. Left out for a reader without admin/read_access.",
    ),
  pausable: z
    .number()
    .int()
    .optional()
    .describe(
      "How many apps and connections the project has, as many as what can be paused lists. Left out for a reader without admin/read_access.",
    ),
});
export const personAccess = z.object({
  id: z.string(),
  email: z.string(),
  title: z.string().nullable(),
  suspended: z
    .boolean()
    .describe("True for a suspended person, whose rules give no role now."),
  ...heldRightsShape.shape,
  attributes: grantShape.shape.attributes.describe(
    "The person's attributes, by name. The policies and the row rules may read them; row_limits says where a row rule does. Of several rules the largest number holds. A name that is not here has no value, neither no limit nor 0: a policy that needs it refuses.",
  ),
  assignments: z
    .array(assignmentEvidence)
    .describe("The rules that give the roles, each with its id and revision."),
});
export const accessTestResult = z.object({
  first_sign_in_requires: z.array(z.literal("email_verified")),
  definite: z.boolean(),
  summary: z.string(),
  rules: z.array(
    z.object({
      rule: z.number(),
      assignment_id: z.uuid().optional(),
      revision: z.string().optional(),
      matcher: z.record(z.string(), z.string()),
      roles: z.array(z.string()),
      attributes: assignedValues,
      outcome: z.enum(["matches", "conditional", "no_match"]),
      requires: z.array(z.string()),
    }),
  ),
});
export const serviceAccountsResult = z.object({
  service_accounts: z.array(
    z.object({
      name: z.string(),
      owner: z.string(),
      roles: z.array(z.string()),
      max_key_age_days: z.number(),
      keys: z.array(
        z.object({
          kind: z.string(),
          id: z.string(),
          fingerprint: z.string(),
          age_days: z.number(),
          last_used_at: z.string().nullable(),
          rotation_due_days: z.number(),
        }),
      ),
    }),
  ),
});

/** A user's id as the audit may hold it; any other text finds nobody. */
const USER_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Most people and service accounts one policy tag's answer lists, each. */
export const TAG_READER_LIMIT = 200;
/** Most different grants one answer asks Cerbos about, a few at a time. */
const TAG_GRANT_LIMIT = 400;
const GRANT_BATCH = 4;
/**
 * Most different grants one page of the people list asks about. Each takes a
 * plan per admin action, and the plans share their slots with every data
 * request, so whoever is past it is `undecided`.
 */
const IMPERSONATE_GRANT_LIMIT = 50;
export const policyTagPeople = z.object({
  /** People who can sign in and see the tag's real values. */
  people: z.array(
    z.object({
      id: z.string(),
      email: z.string(),
      title: z.string().nullable(),
      roles: z.array(z.string()),
    }),
  ),
  service_accounts: z.array(
    z.object({
      name: z.string(),
      owner: z.string(),
      roles: z.array(z.string()),
    }),
  ),
  /** True when someone who sees the real values may be missing from the lists. */
  truncated: z.boolean(),
});

/**
 * The roles people and service accounts hold now: every active access
 * assignment's and every declared service account's. Role names alone, with
 * nobody's name beside them. An assignment's expires_at is the invitation's,
 * and access_person ignores it once the assignment is active.
 */
export const heldRoles =
  (pool: Pick<Pool, "query">, access: Pick<ProjectAccess, "serviceAccounts">) =>
  async (): Promise<string[]> => {
    const { rows } = await pool.query<{ role: string }>(
      `select distinct role from access_assignment, unnest(roles) as role
        where state = 'active'
        order by role`,
    );
    return [
      ...new Set([
        ...rows.map(({ role }) => role),
        ...[...access.serviceAccounts.values()].flatMap(({ roles }) => roles),
      ]),
    ];
  };

/**
 * Whether the reader can impersonate each person, by the rules the start
 * itself asks (auth/impersonation-target.ts). People who hold the same roles
 * and attributes are asked about once, a few grants at a time, so a policy
 * that names one person by id shows only at the start, which asks about that
 * person alone. A plan Cerbos cannot give, or a policy file nobody can read,
 * leaves the rest undecided: an admin still needs the list, to suspend someone.
 */
async function impersonateAnswers(
  rules: ImpersonationRules,
  reader: Principal,
  people: readonly {
    id: string | null;
    suspended: boolean;
    grant: z.infer<typeof grantShape>;
  }[],
  undecided: (cause: unknown) => void,
): Promise<Impersonate[]> {
  if (
    reader.kind !== "person" ||
    reader.via !== "browser" ||
    !(await mayImpersonate(rules, reader))
  )
    return people.map(() => "not_permitted");
  const known = people.map(({ id, suspended, grant }): Impersonate | null =>
    id === null
      ? "no_account"
      : id === reader.id
        ? "yourself"
        : suspended
          ? "suspended"
          : grant.roles.length === 0
            ? "no_access"
            : null,
  );
  const asked = new Map<string, Principal>();
  people.forEach(({ id, grant }, position) => {
    if (id !== null && known[position] === null)
      asked.set(shapeKey(grant), {
        kind: "person",
        id,
        ...grant,
        via: "browser",
        client_id: null,
        nobody_calls: true,
      });
  });
  const answers = new Map<string, Impersonate>();
  const grants = [...asked].slice(0, IMPERSONATE_GRANT_LIMIT);
  try {
    const isAdmin = adminTarget(rules);
    for (let start = 0; start < grants.length; start += GRANT_BATCH)
      await Promise.all(
        grants.slice(start, start + GRANT_BATCH).map(async ([key, target]) => {
          answers.set(key, (await isAdmin(target)) ? "admin" : "allowed");
        }),
      );
  } catch (cause) {
    // Whoever has no answer yet is undecided, and the start decides.
    undecided(cause);
  }
  return people.map(
    ({ grant }, position) =>
      known[position] ?? answers.get(shapeKey(grant)) ?? "undecided",
  );
}

export function createAdminPeople(deps: {
  authorizer: Authorizer;
  /** Admin actions the project's policies add; the start reads them too. */
  adminActions?: () => readonly string[];
  pool: Pool;
  access: ProjectAccess;
  act: AdminActions;
  logger: Logger;
  audit: AuditLog;
  metricOwners: MetricOwners;
  /** What the assistants of a role or a person get, for whoever manages access. */
  assistantRights: AssistantRights;
  /** What a person's assistants may do and did, beside their own connections. */
  assistants?: Pick<AssistantConnections, "own">;
  accessRoles: AccessRolesReader;
  actionRights: ActionRightsReader;
  /** How many apps and connections the project declares. */
  pausable?: number;
}) {
  const { pool, access, act } = deps;
  const rate = databaseRateLimitStorage(pool, deps.logger);
  const run = <T>(
    principal: Principal,
    requestId: string,
    action: string,
    work: () => Promise<T>,
    {
      permission = "read_audit",
      detail,
    }: { permission?: "read_audit" | "read_access"; detail?: string } = {},
  ) =>
    guarded(() =>
      act({
        principal,
        requestId,
        action,
        permission,
        resourceId: action,
        forbidden:
          "This operation needs a person with the admin role. Ask an admin.",
        detail: () => Promise.resolve(detail),
        work,
        reasonOf: () => "completed",
      }),
    );
  /** Whoever has this id, and what access_person gives their next request. */
  async function personNow(id: string) {
    if (!USER_ID.test(id)) throw notFound("access.target_unavailable");
    const { rows } = await pool.query<{
      email: string;
      title: string | null;
      banned: boolean | null;
      access: unknown;
    }>(
      `select u.email, t.title, u.banned, access_person(u.id) as access
        from "user" u left join person_title t on t.email = access_fold(u.email)
       where u.id = $1`,
      [id],
    );
    const person = rows[0];
    if (person === undefined) throw notFound("access.target_unavailable");
    const { assignments, ...grant } = grantShape
      .extend({ assignments: z.array(assignmentEvidence) })
      .parse(person.access);
    return {
      id,
      email: person.email,
      title: person.title,
      suspended: person.banned === true,
      grant,
      assignments,
    };
  }
  const wait = (message: string, after: number) =>
    new ServiceError(429, "rate_limited", message, after);
  /** One read of who may do what, of at most `max` a minute. */
  async function countedRead(key: string, max: number) {
    const counted = await rate.consume(key, { window: 60, max });
    if (!counted.allowed)
      throw wait(
        "Wait before reading what people may do again.",
        counted.retryAfter ?? 1,
      );
  }
  async function inLine<T>(read: Promise<T> | null): Promise<T> {
    if (read === null)
      throw wait("Ask again when the other reads are done.", 2);
    return await read;
  }
  return {
    title: (
      principal: Principal,
      requestId: string,
      email: string,
      body: unknown,
    ) => {
      return deps.metricOwners.title(principal, requestId, email, body);
    },
    people: (principal: Principal, requestId: string, query: unknown) =>
      run(principal, requestId, "list_people", async () => {
        const parsed = peopleQuery.safeParse(query);
        if (!parsed.success)
          throw new ServiceError(
            400,
            "invalid_body",
            "Use limit from 1 to 200 and the previous next_cursor.",
            undefined,
            {
              field: "query",
              rule: "limit is an integer from 1 to 200; cursor is a previous next_cursor",
              suggestion: "Omit limit and cursor for the first page.",
            },
          );
        const { limit, cursor } = parsed.data;
        const { rows } = await pool.query<{
          id: string | null;
          email: string;
          title: string | null;
          facts: Record<string, unknown> | null;
          last_sign_in: Date | null;
          reason: string | null;
          decision: string | null;
          current_access: unknown;
        }>(
          `with latest as (select distinct on (principal_id) principal_id, at, reason, decision
         from audit_event where action = 'sign_in' and principal_id !~ '^sha256:[0-9a-f]{64}$' order by principal_id, at desc, id desc)
         select u.id, access_person(u.id) as current_access, coalesce(u.email, a.principal_id) as email, case when u.id is not null then jsonb_build_object('email', u.email, 'emailVerifiedAtSignIn', u.email_verified_at_sign_in, 'domainVerified', u.domain_verified, 'groups', u.groups, 'provider', u.provider, 'banned', u.banned) end as facts,
           t.title, a.at as last_sign_in, a.reason, a.decision from "user" u
         full join latest a on a.principal_id = u.email
         left join person_title t on t.email=access_fold(coalesce(u.email,a.principal_id))
         where ($2::text is null or coalesce(u.email, a.principal_id) > $2)
         order by coalesce(u.email, a.principal_id) limit $1`,
          [
            limit + 1,
            cursor === undefined
              ? null
              : Buffer.from(cursor, "base64url").toString(),
          ],
        );
        // Historical file-era snapshots remain displayable only while an identical
        // database grant exists. They never confer admission or current roles.
        const declarations = z.array(assignmentEvidence).parse(
          (
            await pool.query(
              `select id::text,revision::text,email,domain,idp_group,provider,roles,attributes
          from access_assignment where state='active' and (expires_at is null or expires_at>now())`,
            )
          ).rows,
        );
        const listed = rows.slice(0, limit);
        const impersonate = await impersonateAnswers(
          deps,
          principal,
          listed.map((row) => ({
            id: row.id,
            suspended: row.facts?.banned === true,
            grant: grantShape.parse(row.current_access),
          })),
          (cause) => {
            deps.logger.error("Impersonation answers failed", {
              request_id: requestId,
              error: cause instanceof Error ? cause.name : typeof cause,
            });
          },
        );
        // The list needs read_audit alone, what these two count read_access.
        const [readsAccess] = await deps.authorizer.authorize(
          principal,
          "read_access",
          [{ kind: "admin", id: "access", attr: {} }],
        );
        return {
          people: listed.map((row, position) => {
            const evidence = signInEvidence(row.reason);
            const current = z
              .object({ assignments: z.array(assignmentEvidence) })
              .parse(row.current_access);
            const roles = grantShape.parse(row.current_access).roles;
            return {
              id: row.id,
              email: row.email,
              title: row.title,
              suspended: row.facts?.banned === true,
              impersonate: impersonate[position] ?? "not_permitted",
              access_now:
                row.id === null ? null : roles.length > 0 ? "allow" : "deny",
              assignments: evidence?.assignments ?? [],
              roles,
              rules: evidence?.rules ?? [],
              rule_matches: (evidence?.rules ?? []).map((rule, position) => {
                const previous = evidence?.assignments?.[position];
                const historical = legacyEvidence.safeParse(
                  evidence?.rule_definitions?.[position],
                );
                const live =
                  previous === undefined
                    ? historical.success
                      ? declarations.find((assignment) =>
                          isDeepStrictEqual(
                            legacyEvidence.parse(assignment),
                            historical.data,
                          ),
                        )
                      : undefined
                    : current.assignments.find(
                        (assignment) =>
                          assignment.id === previous.id &&
                          assignment.revision === previous.revision,
                      );
                return {
                  rule,
                  matcher:
                    live === undefined
                      ? null
                      : {
                          ...(live.email === null ? {} : { email: live.email }),
                          ...(live.domain === null
                            ? {}
                            : { domain: live.domain }),
                          ...(live.idp_group === null
                            ? {}
                            : { idp_group: live.idp_group }),
                          ...(live.provider === "dev"
                            ? {}
                            : { provider: live.provider }),
                        },
                };
              }),
              verified: evidence?.verified ?? null,
              last_sign_in: row.last_sign_in?.toISOString() ?? null,
              decision: row.decision,
            };
          }),
          ...(readsAccess === true && {
            actions: deps.actionRights.count(),
            pausable: deps.pausable ?? 0,
          }),
          next_cursor:
            rows.length > limit
              ? Buffer.from(rows[limit - 1]?.email ?? "").toString("base64url")
              : null,
        };
      }),
    accessRoles: (principal: Principal, requestId: string) =>
      run(
        principal,
        requestId,
        "list_access_roles",
        async () => {
          const counted = await rate.consume(`access_roles:${principal.id}`, {
            window: 60,
            max: 20,
          });
          if (!counted.allowed)
            throw new ServiceError(
              429,
              "rate_limited",
              "Wait before reading the roles again.",
              counted.retryAfter ?? 1,
            );
          return await deps.accessRoles.list();
        },
        // Like every other read of who has what, not the audit log's.
        { permission: "read_access" },
      ),
    /**
     * What one person can do now and which of their roles gives it. The roles
     * and attributes are what access_person gives their next request, and
     * Cerbos decides the rest.
     */
    personAccess: (principal: Principal, requestId: string, id: string) =>
      run(
        principal,
        requestId,
        "get_person_access",
        async () => {
          const counted = await rate.consume(`person_access:${principal.id}`, {
            window: 60,
            max: 60,
          });
          if (!counted.allowed)
            throw new ServiceError(
              429,
              "rate_limited",
              "Wait before reading another person's access.",
              counted.retryAfter ?? 1,
            );
          const { assignments, grant, ...person } = await personNow(id);
          const held = deps.accessRoles.held({ id, ...grant });
          if (held === null)
            throw new ServiceError(
              429,
              "rate_limited",
              "Ask about one person at a time.",
              2,
            );
          return {
            ...person,
            ...(await held),
            attributes: grant.attributes,
            assignments,
          };
        },
        {
          permission: "read_access",
          ...(USER_ID.test(id) && { detail: `person:${id}` }),
        },
      ),
    /** Every action of the project, and what each role may do with it. */
    actionRights: (principal: Principal, requestId: string) =>
      run(
        principal,
        requestId,
        "list_action_rights",
        async () => {
          await countedRead(`action_rights:${principal.id}`, 10);
          return await inLine(deps.actionRights.table());
        },
        { permission: "read_access" },
      ),
    /**
     * What one person may do with each action now, with their own values and
     * what is left of their totals: what their own limits answer tells them.
     */
    personActions: (principal: Principal, requestId: string, id: string) =>
      run(
        principal,
        requestId,
        "get_person_actions",
        async () => {
          await countedRead(`person_actions:${principal.id}`, 60);
          const { grant, email, title, suspended } = await personNow(id);
          return {
            id,
            email,
            title,
            suspended,
            ...grant,
            ...(await inLine(
              deps.actionRights.held({ id, ...grant }, requestId),
            )),
          };
        },
        {
          permission: "read_access",
          ...(USER_ID.test(id) && { detail: `person:${id}` }),
        },
      ),
    /** What the assistants of each role get, or of one role. */
    roleAssistants: (
      principal: Principal,
      requestId: string,
      role: string | undefined,
    ) =>
      run(
        principal,
        requestId,
        "list_role_assistants",
        async () => {
          await countedRead(`role_assistants:${principal.id}`, 10);
          return await deps.assistantRights.ofRoles(role);
        },
        { permission: "read_access" },
      ),
    personAssistants: (principal: Principal, requestId: string, id: string) =>
      run(
        principal,
        requestId,
        "get_person_assistants",
        async () => {
          await countedRead(`person_assistants:${principal.id}`, 60);
          const { grant, email, suspended } = await personNow(id);
          return {
            id,
            email,
            suspended,
            roles: grant.roles,
            ...(await deps.assistantRights.ofPerson({ id, ...grant })),
          };
        },
        {
          permission: "read_access",
          ...(USER_ID.test(id) && { detail: `person:${id}` }),
        },
      ),
    accessTest: (principal: Principal, requestId: string, body: unknown) =>
      run(principal, requestId, "test_access", async () => {
        const counted = await rate.consume(`access_test:${principal.id}`, {
          window: 60,
          max: 20,
        });
        if (!counted.allowed)
          throw new ServiceError(
            429,
            "rate_limited",
            "Wait before testing another address.",
            counted.retryAfter ?? 1,
          );
        const parsed = accessTestBody.safeParse(body);
        if (!parsed.success)
          throw new ServiceError(
            400,
            "invalid_body",
            "Send a JSON object with a valid email address.",
            undefined,
            {
              field: "email",
              rule: "email must be a valid address of at most 320 characters",
              suggestion: 'Send {"email":"person@example.com"}.',
            },
          );
        const { rows } = await pool.query<{ preview: unknown }>(
          "select access_preview($1) as preview",
          [parsed.data.email],
        );
        return accessTestResult.parse(rows[0]?.preview);
      }),
    serviceAccounts: (principal: Principal, requestId: string) =>
      run(principal, requestId, "list_service_accounts", async () => {
        const { rows } = await pool.query<{
          account: string;
          kind: string;
          fingerprint: string;
          public_jwk: JWK | null;
          created_at: Date;
          last_used_at: Date | null;
          expires_at: Date | null;
        }>(
          `select substr(client_id, 4) as account, 'key_pair' as kind, kid as fingerprint, public_jwk, created_at, last_used_at, null::timestamptz as expires_at from service_account_key where revoked_at is null
         union all select account, 'api_key', id::text, null::jsonb, created_at, last_used_at, expires_at from service_account_api_key where revoked_at is null`,
        );
        const keys = await Promise.all(
          rows.map(async (row) => ({
            ...row,
            id: row.fingerprint,
            fingerprint:
              row.public_jwk === null
                ? row.fingerprint
                : await calculateJwkThumbprint(row.public_jwk),
          })),
        );
        return {
          service_accounts: [...access.serviceAccounts.values()].map(
            (account) => ({
              name: account.name,
              owner: account.owner,
              roles: account.roles,
              max_key_age_days: account.max_key_age_days,
              keys: keys
                .filter((row) => row.account === account.name)
                .map((row) => ({
                  kind: row.kind,
                  id: row.id,
                  fingerprint: row.fingerprint,
                  age_days: Math.floor(
                    (Date.now() - row.created_at.getTime()) / 86400000,
                  ),
                  last_used_at: row.last_used_at?.toISOString() ?? null,
                  rotation_due_days: Math.floor(
                    (Math.min(
                      row.created_at.getTime() +
                        account.max_key_age_days * 86400000,
                      row.expires_at?.getTime() ?? Infinity,
                    ) -
                      Date.now()) /
                      86400000,
                  ),
                })),
            }),
          ),
        };
      }),
    /**
     * The people and service accounts who see a policy tag's real values now.
     * Each person's roles and attributes are what access_person gives their
     * next request, and Cerbos decides every different grant once, so an
     * attribute rule counts here as it does when they read data.
     */
    policyTagPeople: (principal: Principal, requestId: string, tag: string) =>
      run(
        principal,
        requestId,
        "list_policy_tag_people",
        async () => {
          if (!validPolicyTag(tag)) throw notFound("policy_tag_not_found");
          const declared = await pool.query(
            "select 1 from catalog_node where kind = 'policy_tag' and name = $1",
            [tag],
          );
          if (declared.rowCount === 0) throw notFound("policy_tag_not_found");
          const { rows } = await pool.query<{
            id: string;
            email: string;
            title: string | null;
            grant: unknown;
          }>(
            `select u.id, u.email, t.title, access_person(u.id) - 'assignments' as grant
             from "user" u left join person_title t on t.email = access_fold(u.email)
            where u.banned is distinct from true
            order by u.email`,
          );
          const holders = [
            ...rows.map((row) => ({
              kind: "person" as const,
              row,
              grant: grantShape.parse(row.grant),
            })),
            ...[...access.serviceAccounts.values()].map((row) => ({
              kind: "service_account" as const,
              row,
              grant: { roles: [...row.roles], attributes: row.attributes },
            })),
          ].filter(({ grant }) => grant.roles.length > 0);
          const keyOf = ({ kind, grant }: (typeof holders)[number]) =>
            `${kind}:${shapeKey(grant)}`;
          const grants = new Map(holders.map((each) => [keyOf(each), each]));
          const asked = [...grants].slice(0, TAG_GRANT_LIMIT);
          const unmasked = new Set<string>();
          for (let start = 0; start < asked.length; start += GRANT_BATCH)
            await Promise.all(
              asked
                .slice(start, start + GRANT_BATCH)
                .map(async ([key, { kind, grant }]) => {
                  if (await unmasks(deps.authorizer, tag, { kind, ...grant }))
                    unmasked.add(key);
                }),
            );
          const seeing = holders.filter((each) => unmasked.has(keyOf(each)));
          const people = seeing.flatMap((each) =>
            each.kind === "person"
              ? [
                  {
                    id: each.row.id,
                    email: each.row.email,
                    title: each.row.title,
                    roles: each.grant.roles,
                  },
                ]
              : [],
          );
          const accounts = seeing.flatMap((each) =>
            each.kind === "service_account"
              ? [
                  {
                    name: each.row.name,
                    owner: each.row.owner,
                    roles: each.grant.roles,
                  },
                ]
              : [],
          );
          return {
            people: people.slice(0, TAG_READER_LIMIT),
            service_accounts: accounts.slice(0, TAG_READER_LIMIT),
            truncated:
              grants.size > TAG_GRANT_LIMIT ||
              people.length > TAG_READER_LIMIT ||
              accounts.length > TAG_READER_LIMIT,
          };
        },
        { ...(validPolicyTag(tag) && { detail: `policy_tag:${tag}` }) },
      ),
    own: (principal: Principal) =>
      createConnections({
        pool,
        access,
        ownerId: principal.id,
        act: createOwnActions(deps.audit),
        details: (connections) =>
          deps.assistants?.own(principal, connections) ??
          Promise.resolve([...connections]),
      }),
  };
}
export type AdminPeople = ReturnType<typeof createAdminPeople>;
