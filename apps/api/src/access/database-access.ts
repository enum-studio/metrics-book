import type { ProjectAccess } from "./project-access.js";
import type { Pool } from "pg";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { accessDatabase, currentAccessTransaction } from "./transaction.js";

/** Assigned values by name; the database holds a number to its bounds. */
export const assignedValues = z.record(
  z.string(),
  z
    .union([z.array(z.string()), z.number()])
    .describe(
      "A list of text, or one number, always a ceiling: the most this person or account may. At most 9007199254740991 either way.",
    ),
);
export const grantShape = z.object({
  roles: z.array(z.string()),
  attributes: assignedValues,
});

// Missing migration state fails closed; initialization never selects file authority.
export function databaseAccessEnabled(
  pool: Pool,
  access?: ProjectAccess,
): Promise<boolean>;
export async function databaseAccessEnabled(pool: Pool): Promise<boolean> {
  const database = currentAccessTransaction() ?? accessDatabase(pool);
  const result = await database.execute(
    sql`select id as enabled from public.access_state where id`,
  );
  return z.object({ enabled: z.boolean() }).parse(result.rows[0]).enabled;
}

export const assignmentEvidence = grantShape.extend({
  id: z.uuid(),
  revision: z.string(),
  email: z.string().nullable(),
  domain: z.string().nullable(),
  idp_group: z.string().nullable(),
  provider: z.string(),
});

const resolvedShape = grantShape.extend({
  assignments: z.array(assignmentEvidence),
});

async function resolveUser(
  pool: Pool,
  user: Record<string, unknown> | null | undefined,
  pending: boolean,
) {
  const facts = z
    .object({
      email: z.string(),
      provider: z.string(),
      emailVerifiedAtSignIn: z.boolean(),
      domainVerified: z.boolean(),
      groups: z.array(z.string()),
      banned: z.boolean(),
    })
    .safeParse(user);
  if (!facts.success) return null;
  const person = facts.data;
  const database = currentAccessTransaction() ?? accessDatabase(pool);
  const result = await database.execute(
    sql`select public.access_person(${person.email},${person.provider},${person.emailVerifiedAtSignIn},${person.domainVerified},array(select jsonb_array_elements_text(${JSON.stringify(person.groups)}::jsonb)),${person.banned},${pending}) as resolved`,
  );
  return resolvedShape.parse(
    z.object({ resolved: z.unknown() }).parse(result.rows[0]).resolved,
  );
}

export async function databaseRulesForUser(
  pool: Pool,
  user: Record<string, unknown> | null | undefined,
  pending = false,
) {
  const resolved = await resolveUser(pool, user, pending);
  return resolved === null ? [] : resolved.assignments;
}

export async function databaseRolesForUser(
  pool: Pool,
  user: Record<string, unknown> | string | null | undefined,
  pending = false,
) {
  if (typeof user === "string") {
    const { rows } = await pool.query<{ grant: unknown }>(
      "select public.access_person($1) as grant",
      [user],
    );
    const grant = rows[0]?.grant;
    return grant === null || grant === undefined
      ? null
      : grantShape.parse(grant);
  }
  const resolved = await resolveUser(pool, user, pending);
  return resolved === null || resolved.roles.length === 0
    ? null
    : grantShape.parse(resolved);
}
