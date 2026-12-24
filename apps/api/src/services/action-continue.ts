import type { Pool } from "pg";
import { z } from "zod";
import type { CatalogAction } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { SendScope } from "./action-send-access.js";
import { type KeptSteps, toldSteps } from "./action-steps.js";
import { ServiceError } from "./service-error.js";

/** The most often one chain is continued, as the database holds it. */
const MOST = 5;

/**
 * Why a send cannot be continued: the words of `action_send_continue_problem`, and
 * `changed`, which the api says where the action is another one now.
 */
const problems = z.enum([
  "missing",
  "again",
  "nothing",
  "untold",
  "often",
  "late",
  "access",
  "changed",
]);
export type ContinueProblem = z.infer<typeof problems>;

const WORDS: Record<
  Exclude<ContinueProblem, "missing">,
  readonly [message: string, suggestion: string]
> = {
  again: [
    "This was continued already.",
    "Look at the send that goes on from it, under Sent.",
  ],
  nothing: [
    "There is nothing here to continue. It did not stop where it can go on, or what it kept for that is gone, as after a change of the action.",
    "Look at what it did, then start again with what is missing.",
  ],
  untold: [
    "Nobody can tell how far this came, so it cannot be continued.",
    "Look at the service first, then do what is missing.",
  ],
  often: [
    `This was continued ${String(MOST)} times, and more is not possible.`,
    "Ask whoever looks after this action why it keeps stopping.",
  ],
  late: [
    "This stopped more than 24 hours ago, so it can no longer be continued.",
    "Look at what it did, then start again with what is missing.",
  ],
  access: [
    "You no longer have all the access you had when you first sent this, so you cannot continue it.",
    "Ask for the access back, or ask someone who has it to do what is missing.",
  ],
  changed: [
    "The action has changed since this stopped, so it cannot go on from there.",
    "Look at what it did, then start again with what is missing.",
  ],
};

export function continueRefused(
  problem: Exclude<ContinueProblem, "missing">,
): ServiceError {
  const [message, suggestion] = WORDS[problem];
  return new ServiceError(409, "actions.not_continued", message, undefined, {
    field: "send_id",
    value: problem,
    rule: "a send that stopped where its handler can go on, by the person who sent it, once, within 24 hours and while the action is the same",
    suggestion,
  });
}

/** What the check in the transaction refused, read from its constraint's name. */
export const problemOf = (constraint: string | undefined) =>
  constraint?.startsWith("action_send_continue_") === true
    ? problems.safeParse(constraint.slice("action_send_continue_".length)).data
    : undefined;

/** The send a press goes on from, and the first of that chain. */
export type Continuing = {
  send: string;
  first: string;
  /** The steps that finished, in the words of the action's file. */
  finished: string[];
};

type Stopped = SendScope &
  KeptSteps & { first: string; fields: Record<string, unknown> };

/** A send of the caller's own, as it was pressed; undefined for any other. */
export async function stoppedSend(
  pool: Pick<Pool, "query">,
  principal: Principal,
  id: string,
): Promise<Stopped | undefined> {
  if (!z.uuid().safeParse(id).success) return undefined;
  const { rows } = await pool.query<Stopped>(
    `select c.*,coalesce(s.chain_id,s.id) as first,s.step_names,s.step_counts,s.step_now,s.step_before
       from public.action_send_scope($1,$2,$3,false) c join public.action_send s on s.id=$1`,
    [id, principal.id, principal.kind],
  );
  return rows[0];
}

export const finishedSteps = (steps: KeptSteps): string[] =>
  (toldSteps(steps, { status: "failed", effect: null }).steps ?? [])
    .filter(({ state }) => state === "finished")
    .map(({ name }) => name);

/** Why this person may not continue the send now, or null where they may. */
export async function continueProblem(
  pool: Pick<Pool, "query">,
  principal: Principal,
  id: string,
): Promise<ContinueProblem | null> {
  const { rows } = await pool.query<{ problem: string | null }>(
    "select public.action_send_continue_problem($1,$2,$3) as problem",
    [id, principal.id, principal.kind],
  );
  return problems.nullable().parse(rows[0]?.problem);
}

const value = z.union([z.string(), z.boolean()]).nullable();
export type RowValue = z.infer<typeof value>;

/**
 * The columns of the row whose value is another one than the first send gave, with that
 * value. Asked only once the person was shown the row as it is now, in the clear.
 */
export async function changedColumns(
  pool: Pick<Pool, "query">,
  principal: Principal,
  id: string,
  now: readonly { name: string; value: RowValue }[],
): Promise<{ name: string; was: RowValue }[]> {
  const { rows } = await pool.query<{ columns: unknown }>(
    "select public.action_send_continue_row($1,$2,$3) as columns",
    [id, principal.id, principal.kind],
  );
  const before = z.record(z.string(), value).safeParse(rows[0]?.columns);
  if (!before.success) return [];
  return now.flatMap(({ name, value: is }) => {
    const was = before.data[name];
    return was === undefined || was === is ? [] : [{ name, was }];
  });
}

/**
 * The columns of `action_send`, as `s`, that say how a send stands in its chain. The
 * database judges once whether it can be continued, for the offer as for the press: by
 * its calls, its time, what was kept and what the person still holds.
 */
export const CHAIN_COLUMNS = `s.continues,s.continue_until,(select c.id from public.action_send c where c.continues=s.id) as continued_by,
  s.continue_until is not null and public.action_send_continue_problem(s.id,s.requested_by,s.requested_by_kind) is null as goes_on`;
export type InChain = {
  continues: string | null;
  continue_until: Date | null;
  continued_by: string | null;
  goes_on: boolean;
};

export const sendChain = {
  /**
   * It stopped where its handler can go on, and until then whoever sent it may continue
   * it. Absent once it was, once the action is another one, and while they lack what they
   * had when they sent it. It stays while a connection is paused, which a press then says,
   * and the press asks anew what depends on the row, the policy and the totals.
   */
  continue_until: z.string().optional(),
  /** The send it goes on from. */
  continues: z.string().optional(),
  /** The send that goes on from it. */
  continued_by: z.string().optional(),
};

/** The steps are kept by their place in the file, so a run goes on only in the same ones. */
export const sameSteps = (action: CatalogAction, kept: KeptSteps) =>
  JSON.stringify(action.steps ?? null) === JSON.stringify(kept.step_names);

/**
 * How a send stands in its chain, for whoever sent it. `action` is there only where the
 * send's action is still the same one and they may run it on its row.
 */
export function toldChain(
  principal: Principal,
  {
    continues,
    continue_until,
    continued_by,
    goes_on,
    ...kept
  }: InChain & KeptSteps,
  effect: string | null,
  action: CatalogAction | undefined,
): z.infer<z.ZodObject<typeof sendChain>> {
  const may =
    action !== undefined &&
    principal.kind === "person" &&
    principal.impersonation === undefined &&
    continue_until !== null &&
    goes_on &&
    // Never beside "Nothing was done": starting again is the same, and simpler.
    effect === "part" &&
    sameSteps(action, kept);
  return {
    ...(may && { continue_until: continue_until.toISOString() }),
    ...(continues !== null && { continues }),
    ...(continued_by !== null && { continued_by }),
  };
}
