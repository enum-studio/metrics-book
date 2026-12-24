import { z } from "zod";
import {
  admit,
  type Asked,
  type RefusedBy,
  submit,
  Undecided,
} from "../access/action-decide.js";
import type { Authorizer } from "../access/authorize.js";
import { declaredAction, recordType } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { totalsAfter } from "./action-totals.js";

/**
 * A press as a project's test writes it, answered by the api's own decision
 * (access/action-decide.ts). Every value the api would read from Postgres or the
 * warehouse is the test's own, so nothing here opens either. The question for
 * Cerbos is the one a press asks: none is built here.
 */

const value = z.union([z.string(), z.number(), z.boolean()]);
export const actionCase = z.strictObject({
  id: z.string(),
  /** As `mb build` writes them into the catalog. */
  action: declaredAction,
  /** The record type it writes, and the one its fields are written to. */
  type: recordType.optional(),
  written: recordType.optional(),
  person: z.strictObject({
    id: z.string().min(1),
    kind: z.enum(["person", "service_account"]),
    roles: z.array(z.string()),
    assigned: z.record(z.string(), z.union([z.array(z.string()), z.number()])),
    email: z.string().nullable(),
  }),
  via: z.enum(["browser", "mb", "app"]),
  /** What it is about, with what Cerbos reads of each. */
  datasets: z.array(
    z.strictObject({
      name: z.string(),
      attr: z.record(z.string(), z.json()),
    }),
  ),
  entity_key: z.string().optional(),
  attach_metric: z.string().optional(),
  fields: z.record(z.string(), z.union([value, z.array(z.string())])),
  /** The columns this person sees, by name. One that is hidden is left out. */
  row: z.record(z.string(), value),
  /** What each total held before this press. */
  so_far: z.record(z.string(), z.number()),
});
export type ActionCase = z.infer<typeof actionCase>;

export type CaseAnswer = { id: string } & (
  | { allowed: true }
  | {
      allowed: false;
      by: RefusedBy | null;
      rule?: string;
      reason: string;
      /** What the caller is told. */
      code: string;
      message: string;
    }
  /** Nothing was decided, so it is neither a yes nor a no. */
  | { undecided: string }
);

/** The credential each door leaves on a request (`doorOf` reads it back). */
const DOORS = {
  browser: { via: "browser", client_id: null, nobody_calls: true },
  mb: { via: "api", client_id: "mb-cli" },
  app: { via: "api", client_id: "app" },
} as const;

export async function decideCase(
  asked: ActionCase,
  authorizer: Authorizer,
): Promise<CaseAnswer> {
  const { id, action, type, written, person, row, so_far, fields } = asked;
  const principal: Principal = {
    kind: person.kind,
    id: person.id,
    roles: person.roles,
    attributes: person.assigned,
    // A service account holds a key, and no browser.
    ...(person.kind === "person"
      ? DOORS[asked.via]
      : { via: "api", client_id: null }),
  };
  const typed: Asked & { fields: ActionCase["fields"] } = {
    fields,
    ...(asked.entity_key !== undefined && { entity_key: asked.entity_key }),
    ...(asked.attach_metric !== undefined && {
      attach_metric: asked.attach_metric,
    }),
  };
  try {
    const made = await admit(
      { principal, action, type, ...(written && { written }) },
      {
        datasets: () => Promise.resolve(asked.datasets),
        typed: () => Promise.resolve(typed),
        row: (columns) =>
          Promise.resolve(
            Object.fromEntries(
              columns.flatMap((column) => {
                const name = column.slice(column.indexOf(".") + 1);
                const seen = Object.hasOwn(row, name) ? row[name] : undefined;
                return seen === undefined ? [] : [[name, seen]];
              }),
            ),
          ),
        email: () => Promise.resolve(person.email),
      },
      authorizer,
    );
    const end =
      made.refused === undefined
        ? await submit(
            made,
            () =>
              Promise.resolve(
                totalsAfter(action, so_far, {
                  typed: fields,
                  units: made.units ?? {},
                }),
              ),
            authorizer,
          )
        : made;
    if (end.refused === undefined) return { id, allowed: true };
    const { refused, reason, by, rule } = end;
    return {
      id,
      allowed: false,
      by,
      ...(rule !== undefined && { rule }),
      reason,
      code: refused.code,
      message: refused.message,
    };
  } catch (error) {
    if (error instanceof Undecided) return { id, undecided: error.stage };
    throw error;
  }
}
