/**
 * `options_from`: the choices of a field are what the person's own last answer of a
 * read action held. A choice a browser sends is held to that kept answer, never to
 * a list the browser says it was given.
 */
import type { Pool } from "pg";
import type { CatalogAction } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";

/** The most choices of one answer, and the most characters of one. */
const MOST = 1000;
const LONGEST = 200;

type From = NonNullable<CatalogAction["fields"][number]["options_from"]>;

/** What a read gave back, as the person may see it: its tables and masked columns. */
export type ReadAnswer = {
  result?: unknown;
  masked?: readonly { result: string; column: string }[];
};

const textOf = (cell: unknown) =>
  typeof cell === "string"
    ? cell
    : typeof cell === "number" || typeof cell === "boolean"
      ? String(cell)
      : null;

/**
 * The values of the value column, in the answer's order and each once. A masked
 * column gives none: a hash is nothing to send. A value past the limits is left out.
 */
export function choicesIn(
  from: From,
  read: CatalogAction,
  { result, masked = [] }: ReadAnswer,
): string[] {
  const table = read.result?.find((each) => each.type === "table")?.name;
  if (
    table === undefined ||
    typeof result !== "object" ||
    result === null ||
    masked.some((each) => each.result === table && each.column === from.value)
  )
    return [];
  const rows = (result as Record<string, unknown>)[table];
  if (!Array.isArray(rows)) return [];
  const found = new Set<string>();
  for (const row of rows as Record<string, unknown>[]) {
    const value = textOf(row[from.value]);
    if (value === null || value === "" || Array.from(value).length > LONGEST)
      continue;
    found.add(value);
    if (found.size === MOST) break;
  }
  return [...found];
}

/**
 * Whether a run of the read is one a form makes: with nothing typed. What a read was
 * asked with may be in its answer, so an answer to anything else holds whatever the
 * person chose to type, and no choice is taken from it.
 */
const askedPlain = (fields: Record<string, unknown> | null) =>
  fields !== null && Object.keys(fields).length === 0;

/** Sends of one person and action that are looked through for the row's answer. */
const LOOKED = 50;

/**
 * The person's newest finished send of the read for this row with nothing typed, at most
 * 24 hours old, told through `status`, which holds it to what they may still run and see.
 * It throws where the answer could not be read or checked. Null where there is none. An older answer is never fallen back to.
 */
export function newestAnswer(
  pool: Pick<Pool, "query">,
  status: (
    principal: Principal,
    requestId: string,
    id: string,
    app: undefined,
    whole: true,
  ) => Promise<ReadAnswer>,
) {
  return async (
    principal: Principal,
    requestId: string,
    read: CatalogAction,
    entityKey: string | null,
  ): Promise<ReadAnswer | null> => {
    const { rows } = await pool.query<{ id: string }>(
      `select id from public.action_send where action=$1 and requested_by=$2 and requested_by_kind=$3
         and status='done' and finished_at>clock_timestamp()-interval '24 hours'
         order by finished_at desc,id limit ${String(LOOKED)}`,
      [read.name, principal.id, principal.kind],
    );
    for (const { id } of rows) {
      const {
        rows: [scope],
      } = await pool.query<{
        entity_key: string | null;
        fields: Record<string, unknown> | null;
      }>(
        "select entity_key,fields from public.action_send_scope($1,$2,$3,$4)",
        [id, principal.id, principal.kind, false],
      );
      if (
        scope === undefined ||
        (scope.entity_key ?? null) !== entityKey ||
        !askedPlain(scope.fields)
      )
        continue;
      return status(principal, requestId, id, undefined, true);
    }
    return null;
  };
}
