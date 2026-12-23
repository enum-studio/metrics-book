import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { typedValue } from "../access/action-question.js";
import type { CatalogAction } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { pressReused } from "./action-send.js";
import { recordRefusal } from "./record-store.js";
import { ServiceError, unavailable } from "./service-error.js";

/** Each total of the action with this press in it, or why there is none. */
export type CountedTotals =
  | { refused: ServiceError; reason: string }
  | { refused?: undefined; totals: Record<string, number> };
type Typed = Readonly<Record<string, unknown>> | undefined;
type Used = { total: string; used: string };

const HOUR = 3600;
/** `within: 24h` or `1d`, as the catalog takes it, in seconds. */
const seconds = (within: string) =>
  Number(within.slice(0, -1)) * (within.endsWith("d") ? 24 * HOUR : HOUR);

/** What Postgres is asked of each total, without what a press adds. */
const spans = (action: CatalogAction) =>
  Object.entries(action.totals ?? {}).map(([name, total]) => ({
    name,
    only_person: total.per === "person",
    seconds: seconds(total.within),
  }));

/**
 * What one request adds to a sum, as exact decimal text. Hiding a record types
 * nothing and moves nothing, so it adds 0; anything else without a number of at
 * least 0 is refused, since it would count as nothing or take from the total.
 */
function amountOf(action: CatalogAction, field: string, typed: Typed): string {
  if (typed === undefined) return "0";
  const value = Object.hasOwn(typed, field) ? typed[field] : undefined;
  const number = typedValue("number", value);
  if (typeof number !== "number" || number < 0)
    return recordRefusal(action.name, {
      code: "records.field_out_of_range",
      field,
      value: null,
      rule: "a number of at least 0, which a total counts",
    });
  return String(value);
}

/** What the requests of one press, or of one batch, add to each total. */
const additions = (action: CatalogAction, requests: readonly Typed[]) =>
  spans(action).map((span) => {
    const total = action.totals?.[span.name];
    return {
      ...span,
      amounts: requests.map((typed) =>
        total !== undefined && "sum" in total
          ? amountOf(action, total.sum, typed)
          : "1",
      ),
    };
  });

/** Every declared total as a number, or an error: none is ever taken for 0. */
function counted(
  action: CatalogAction,
  rows: readonly Used[],
): Record<string, number> {
  const found = new Map(rows.map(({ total, used }) => [total, Number(used)]));
  return Object.fromEntries(
    Object.keys(action.totals ?? {}).map((name) => {
      const used = found.get(name);
      if (used === undefined || !Number.isFinite(used))
        throw new Error("a total could not be read");
      return [name, used];
    }),
  );
}

/**
 * What one press holds of its action's totals. It is reserved before the policy
 * is asked, so another press at the same moment already counts it. The caller
 * settles it in the transaction that acts, and drops it at the end whatever
 * happened: one that was settled stays. A dry run only reads.
 */
export function holdTotals(
  pool: Pick<Pool, "query">,
  principal: Principal,
  action: CatalogAction,
  dryRun: boolean,
) {
  let reserved: string[] = [];
  let answer: Promise<CountedTotals> | undefined;

  async function read(
    press: string,
    requests: readonly Typed[],
  ): Promise<CountedTotals> {
    let asked: string;
    try {
      asked = JSON.stringify(additions(action, requests));
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error;
      return { refused: error, reason: error.code };
    }
    const who = [action.name, principal.kind, principal.id];
    if (dryRun) {
      const { rows } = await pool.query<Used>(
        `select a.name as total,(public.action_total_used($1,a.name,$2,$3,a.only_person,a.seconds)
            +(select sum(v::numeric) from jsonb_array_elements_text(a.amounts) v))::text as used
          from jsonb_to_recordset($4::jsonb) as a(name text,only_person boolean,seconds integer,amounts jsonb)`,
        [...who, asked],
      );
      return { totals: counted(action, rows) };
    }
    try {
      const { rows } = await pool.query<Used & { id: string }>(
        "select id,total,used::text as used from public.action_total_reserve($1,$2,$3,$4,$5)",
        [...who, press, asked],
      );
      reserved = rows.map(({ id }) => id);
      return { totals: counted(action, rows) };
    } catch (cause) {
      const used = z
        .object({ constraint: z.literal("action_total_press_used") })
        .safeParse(cause).success;
      if (!used) throw cause;
      const refused = pressReused();
      return { refused, reason: refused.code };
    }
  }

  return {
    /** Once for the press or the batch: every item is asked with the whole of it. */
    count: (press: string, requests: readonly Typed[]) =>
      (answer ??= read(press, requests)),
    /** In the caller's transaction, last: a reservation that ran out fails it. */
    async settle(client: PoolClient, send: string | null = null) {
      await client
        .query("select public.action_total_settle($1::uuid[],$2)", [
          reserved,
          send,
        ])
        .catch((cause: unknown) => {
          throw unavailable(cause);
        });
    },
    async drop() {
      if (reserved.length > 0)
        await pool.query("select public.action_total_drop($1::uuid[])", [
          reserved,
        ]);
    },
  };
}
export type TotalHold = ReturnType<typeof holdTotals>;

/**
 * The totals of a send that waits, as it stands in them now. One it has no
 * reservation for, such as a total added since it was pressed, refuses it.
 */
export async function totalsOfSend(
  pool: Pick<Pool, "query">,
  action: CatalogAction,
  send: string,
): Promise<CountedTotals> {
  const { rows } = await pool.query<Used>(
    "select total,used::text as used from public.action_total_of_send($1,$2)",
    [send, JSON.stringify(spans(action))],
  );
  const held = new Set(rows.map(({ total }) => total));
  if (Object.keys(action.totals ?? {}).some((name) => !held.has(name)))
    return {
      refused: new ServiceError(
        403,
        "actions.refused",
        `${action.name} counts in a total that this send has no part in.`,
      ),
      reason: "total_not_reserved",
    };
  return { totals: counted(action, rows) };
}
