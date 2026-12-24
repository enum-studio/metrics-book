import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { CountedTotals, Refused } from "../access/action-decide.js";
import { typedValue } from "../access/action-question.js";
import type { CatalogAction } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { sumOf } from "./action-limits.js";
import { pressHeld } from "./action-send.js";
import {
  countsSomethingElse,
  notInTotal,
  uncountable,
} from "./action-words.js";
import { recordRefusal } from "./record-refusal.js";
import { ServiceError, unavailable } from "./service-error.js";

type Refusal = Pick<Refused, "refused" | "reason" | "by">;
/** One request of a press or a batch: what was typed, and what its numbers count. */
export type Counting = {
  typed: Readonly<Record<string, unknown>> | undefined;
  /** By field, as `unitsOf` read it with the row. */
  units: Readonly<Record<string, string>>;
};
type Used = { total: string; unit: string; used: string };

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
function amountOf(
  action: CatalogAction,
  field: string,
  typed: Counting["typed"],
): string {
  if (typed === undefined) return "0";
  const value = Object.hasOwn(typed, field) ? typed[field] : undefined;
  const number = typedValue("number", value);
  if (typeof number !== "number" || number < 0)
    return recordRefusal(
      action.name,
      {
        code: "records.field_out_of_range",
        field,
        value: null,
        rule: "a number of at least 0, which a total counts",
      },
      null,
      uncountable(field),
    );
  return String(value);
}

/**
 * The unit one total counts in for a request: that of the field it sums. A count
 * has none, and neither has a field that says none.
 */
function unitOf(
  action: CatalogAction,
  name: string,
  units: Counting["units"],
): string {
  const total = action.totals?.[name];
  return total !== undefined && "sum" in total ? (units[total.sum] ?? "") : "";
}

/**
 * What the requests of one press, or of one batch, add to each total, for each
 * unit on its own: 1,000 of one is never added to 1,000 of another.
 */
const additions = (action: CatalogAction, requests: readonly Counting[]) =>
  spans(action).flatMap((span) => {
    const total = action.totals?.[span.name];
    const amounts = new Map<string, string[]>();
    for (const { typed, units } of requests) {
      const unit = unitOf(action, span.name, units);
      const adds =
        total !== undefined && "sum" in total
          ? amountOf(action, total.sum, typed)
          : "1";
      amounts.set(unit, [...(amounts.get(unit) ?? []), adds]);
    }
    return [...amounts].map(([unit, each]) => ({
      ...span,
      unit,
      amounts: each,
    }));
  });

/** The same, or the refusal of an amount that no total could count. */
function added(
  action: CatalogAction,
  requests: readonly Counting[],
): Refusal | { refused?: undefined; totals: ReturnType<typeof additions> } {
  try {
    return { totals: additions(action, requests) };
  } catch (error) {
    if (!(error instanceof ServiceError)) throw error;
    return { refused: error, reason: error.code, by: "field" };
  }
}

/** Every declared total as a number, or an error: none is ever taken for 0. */
function totalsIn(
  action: CatalogAction,
  read: (name: string) => { used: string } | undefined,
): Record<string, number> {
  return Object.fromEntries(
    Object.keys(action.totals ?? {}).map((name) => {
      const row = read(name);
      const used = row === undefined ? undefined : Number(row.used);
      if (used === undefined || !Number.isFinite(used))
        throw new Error("a total could not be read");
      return [name, used];
    }),
  );
}

/** The totals of one request, each in the unit of that request. */
const counted = (
  action: CatalogAction,
  rows: readonly Used[],
  units: Counting["units"],
) =>
  totalsIn(action, (name) => {
    const unit = unitOf(action, name, units);
    return rows.find((each) => each.total === name && each.unit === unit);
  });

/**
 * The totals of one press where a test says what counted before it, in the unit of
 * that press. A total it says nothing of held nothing. No database is asked.
 */
export function totalsAfter(
  action: CatalogAction,
  before: Readonly<Record<string, number>>,
  press: Counting,
): CountedTotals {
  const adds = added(action, [press]);
  if (adds.refused !== undefined) return adds;
  return {
    totals: Object.fromEntries(
      adds.totals.map(({ name, amounts }) => [
        name,
        sumOf([String(before[name] ?? 0), ...amounts]),
      ]),
    ),
  };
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
  /** The send this press goes on from, whose place in each total it takes. */
  earlier?: string,
) {
  let reserved: string[] = [];
  let answer:
    Promise<Refusal | { refused?: undefined; rows: Used[] }> | undefined;

  /**
   * Without what the send before counts for: the new one holds the same amount in its
   * place, and is not counted beside it. Read after the reservation, so an amount that
   * leaves the window in between is never taken off without having been counted.
   */
  async function inPlace(rows: Used[], asked: string): Promise<Used[]> {
    if (earlier === undefined) return rows;
    const { rows: less } = await pool.query<Used>(
      `select u.total,u.unit,(u.used::numeric-coalesce(c.amount,0))::text as used
        from jsonb_to_recordset($2::jsonb) as u(total text,unit text,used text)
          left join public.action_total_carried($1,$3::jsonb) c on c.total=u.total and c.unit=u.unit`,
      [
        earlier,
        JSON.stringify(
          rows.map(({ total, unit, used }) => ({ total, unit, used })),
        ),
        asked,
      ],
    );
    return less;
  }

  async function reserve(
    press: string,
    requests: readonly Counting[],
  ): Promise<Refusal | { refused?: undefined; rows: Used[] }> {
    const adds = added(action, requests);
    if (adds.refused !== undefined) return adds;
    const asked = JSON.stringify(adds.totals);
    const who = [action.name, principal.kind, principal.id];
    if (dryRun) {
      const { rows } = await pool.query<Used>(
        `select a.name as total,a.unit,(public.action_total_used($1,a.name,a.unit,$2,$3,a.only_person,a.seconds)
            +(select sum(v::numeric) from jsonb_array_elements_text(a.amounts) v))::text as used
          from jsonb_to_recordset($4::jsonb) as a(name text,unit text,only_person boolean,seconds integer,amounts jsonb)`,
        [...who, asked],
      );
      return { rows: await inPlace(rows, asked) };
    }
    try {
      const { rows } = await pool.query<Used & { id: string }>(
        "select id,total,unit,used::text as used from public.action_total_reserve($1,$2,$3,$4,$5)",
        [...who, press, asked],
      );
      reserved = rows.map(({ id }) => id);
      return { rows: await inPlace(rows, asked) };
    } catch (cause) {
      const used = z
        .object({ constraint: z.literal("action_total_press_used") })
        .safeParse(cause).success;
      if (!used) throw cause;
      const refused = pressHeld();
      return { refused, reason: refused.code, by: null };
    }
  }

  return {
    /**
     * Once for the press or the batch: every item is asked with the whole of it,
     * in the units of that item.
     */
    async count(
      press: string,
      requests: readonly Counting[],
      units: Counting["units"],
    ): Promise<CountedTotals> {
      const read = await (answer ??= reserve(press, requests));
      return read.refused === undefined
        ? { totals: counted(action, read.rows, units) }
        : read;
    },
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

/** The most a total may reach, and the unit it is asked in: empty for a count. */
export type Cap = { most: number; unit: string };

/**
 * What each capped total leaves this caller now, by its name: the cap less what
 * counts in its unit, as exact decimals. It may be below 0 where a limit was
 * lowered. It reserves nothing and holds nothing for the press that follows.
 */
export async function leftInTotals(
  pool: Pick<Pool, "query">,
  principal: Principal,
  action: CatalogAction,
  caps: ReadonlyMap<string, Cap>,
): Promise<Map<string, number>> {
  const asked = spans(action).flatMap((span) => {
    const cap = caps.get(span.name);
    return cap === undefined
      ? []
      : [{ ...span, unit: cap.unit, cap: String(cap.most) }];
  });
  if (asked.length === 0) return new Map();
  const { rows } = await pool.query<{ total: string; remains: string }>(
    `select a.name as total,
        (a.cap::numeric-public.action_total_used($1,a.name,a.unit,$2,$3,a.only_person,a.seconds))::text as remains
      from jsonb_to_recordset($4::jsonb) as a(name text,unit text,only_person boolean,seconds integer,cap text)`,
    [action.name, principal.kind, principal.id, JSON.stringify(asked)],
  );
  const left = new Map(
    rows.map(({ total, remains }) => [total, Number(remains)]),
  );
  if (asked.some(({ name }) => !Number.isFinite(left.get(name))))
    throw new Error("a total could not be read");
  return left;
}

/**
 * The totals of a send that waits, as it stands in them now. One it has no
 * reservation for, such as a total added since it was pressed, refuses it. Each is
 * read in the unit the send was pressed in, whatever its row says now. Where the
 * action has come to count something else in a total, such as a sum in place of how
 * many, what the send holds there is no part of it, and that refuses it too.
 */
export async function totalsOfSend(
  pool: Pick<Pool, "query">,
  action: CatalogAction,
  send: {
    id: string;
    fields: Readonly<Record<string, unknown>>;
    /** As they were at the press. */
    units: Counting["units"] | null;
  },
): Promise<CountedTotals> {
  const now = added(action, [{ typed: send.fields, units: send.units ?? {} }]);
  if (now.refused !== undefined) return now;
  const { rows } = await pool.query<Used & { amount: string }>(
    "select total,unit,used::text as used,amount::text as amount from public.action_total_of_send($1,$2)",
    [send.id, JSON.stringify(now.totals)],
  );
  const held = new Set(rows.map(({ total }) => total));
  if (Object.keys(action.totals ?? {}).some((name) => !held.has(name)))
    return {
      refused: new ServiceError(
        403,
        "actions.refused",
        notInTotal(action.label),
      ),
      reason: "total_not_reserved",
      by: "missing_value",
    };
  const same = now.totals.every(({ name, unit, amounts }) => {
    const row = rows.find(({ total }) => total === name);
    return row?.unit === unit && Number(row.amount) === Number(amounts[0]);
  });
  if (!same)
    return {
      refused: new ServiceError(
        403,
        "actions.refused",
        countsSomethingElse(action.label),
      ),
      reason: "unit_changed",
      // What it holds is no part of what the policy reads now.
      by: "missing_value",
    };
  return {
    totals: totalsIn(action, (name) =>
      rows.find(({ total }) => total === name),
    ),
  };
}
