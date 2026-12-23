import type { Pool } from "pg";
import { z } from "zod";
import {
  doorOf,
  refusalSentence,
  submitQuestion,
  unitsOf,
} from "../access/action-question.js";
import type {
  AccessResource,
  AttributeValue,
  Authorizer,
  Question,
} from "../access/authorize.js";
import {
  actionResource,
  type CatalogAction,
  type CatalogRecordType,
} from "../access/page-catalog.js";
import { DENIED, NO_LIMIT, type PlanReading } from "../access/plan-limits.js";
import { assignedTexts, type Principal } from "../access/principal.js";
import {
  actionKeyDimension,
  actionRowVisible,
  readActionRow,
  readForKey,
} from "./action-row-scope.js";
import {
  type ActionLimits,
  capsOf,
  limitsAnswer,
  limitsOf,
} from "./action-limits-shown.js";
import {
  type DatasetCatalog,
  notFound,
  type QueryService,
  ServiceError,
} from "./query.js";
import { type CountedTotals, leftInTotals } from "./action-totals.js";
import { recordDatasets } from "./records.js";

/** What of a request the decision reads: the row it names, and what was typed. */
export type Asked = {
  record_id?: string;
  hide?: true;
  entity_key?: string;
  attach_metric?: string;
  narrow?: Record<string, string>;
  fields?: Record<string, unknown>;
};

/** What a submit was decided on, for its audit row: names, never a value. */
export type Submitted = {
  policy: string;
  fields: readonly string[];
  row: readonly string[];
  totals?: readonly string[];
};

/** A no, and why. */
type Refused = {
  refused: ServiceError;
  reason: string;
  submitted?: Submitted;
};
/** The row a request is about, as its policy reads it. */
type Found = {
  refused?: undefined;
  keyDimension: string | null;
  row: Record<string, AttributeValue>;
  /** What its numbers count, by field; null where the row does not say. */
  units: Record<string, string> | null;
};

/**
 * Nothing was decided: Cerbos, anfra or Postgres did not answer. It is no
 * refusal, so a send that waits is asked about again.
 */
export class Undecided extends Error {
  constructor(
    readonly stage: "datasets" | "run" | "row" | "submit",
    cause: unknown,
  ) {
    super("the action could not be decided", { cause });
    this.name = "Undecided";
  }
}

/**
 * The refusals that say no to this person or this row. Any other failure says
 * nothing of them: the query service answers 400 also for a mart that is not
 * built, a full disk and an engine that is busy.
 */
const refuses = (error: unknown) =>
  error instanceof ServiceError &&
  (error.status === 404 ||
    error.code.startsWith("masked_field_") ||
    error.code.startsWith("row_scoped_"));

/**
 * What a write to a record does, for its policy. A create is one only where
 * nothing can be there already: a budget's period may hold a record, and the
 * write then replaces its value.
 */
function doesToRecord(
  type: CatalogRecordType | undefined,
  { hide, record_id }: Asked,
): "create" | "update" | "delete" {
  if (hide === true) return "delete";
  return record_id === undefined &&
    type !== undefined &&
    type.attach?.date !== "period"
    ? "create"
    : "update";
}

/**
 * The published row rules and this api's own differ, from a deployment until
 * the next publish. Whether the row is theirs is not known until then.
 */
class RowRulesUnpublished extends Error {
  override readonly name = "RowRulesUnpublished";
}

/** Refuses a value the person was not given, as a row rule does for a read. */
function outsideWithin(
  principal: Principal,
  action: CatalogAction,
  fields: Readonly<Record<string, unknown>>,
): ServiceError | null {
  for (const field of action.fields) {
    if (field.within === undefined) continue;
    const held = assignedTexts(principal.attributes, field.within);
    const value = fields[field.name];
    if (typeof value === "string" && held.includes(value)) continue;
    return new ServiceError(
      403,
      "actions.outside_within",
      `${field.name}: not one of your ${field.within}.`,
      undefined,
      {
        field: field.name,
        rule: `one of your ${field.within}: ${held.join(", ") || "you have none"}`,
        suggestion:
          held.length === 0
            ? `Ask whoever manages access to give you ${field.within}.`
            : "Send one of your own values.",
      },
    );
  }
  return null;
}

/**
 * The reading with what `within` adds. A press is refused to somebody who was
 * given no such value, and to anyone who types another than their own.
 */
function heldWithin(
  principal: Principal,
  action: CatalogAction,
  reading: PlanReading,
): PlanReading {
  if ("records" in action.target || !reading.allowed) return reading;
  const names = action.fields.flatMap(({ within }) => within ?? []);
  if (names.length === 0) return reading;
  return names.every(
    (name) => assignedTexts(principal.attributes, name).length > 0,
  )
    ? { ...reading, more: true }
    : DENIED;
}

/** Whether a press names a row: one on a metric, or about nothing, has none. */
export const startsFromRow = (
  action: CatalogAction,
  type: CatalogRecordType | undefined,
): boolean =>
  type?.attach === undefined &&
  action.starts_from !== "nothing" &&
  action.entity !== undefined;

/** What the action's own policy decides on, by name. */
const submittedOf = (action: CatalogAction, policy: string): Submitted => ({
  policy,
  fields: action.decide_on?.fields ?? [],
  row: action.decide_on?.row ?? [],
  ...(action.totals && { totals: action.decide_on?.totals ?? [] }),
});

/** The no of the action's own policy, in the words of its rule where it has any. */
const policyRefusal = (
  action: CatalogAction,
  policy: string,
  sentence: string | null,
) =>
  new ServiceError(
    403,
    "actions.refused",
    sentence ?? `You may not run ${action.name} with these values.`,
    undefined,
    {
      field: "body",
      rule: `the policy ${policy} of ${action.name}`,
      suggestion: "Send other values, or ask someone who may do it with these.",
    },
  );

/** Whether a send of the action waits until the api asked again and released it. */
export const needsRelease = (
  action: Pick<CatalogAction, "policy" | "fields">,
): boolean =>
  action.policy !== undefined ||
  action.fields.some((field) => field.within !== undefined);

/**
 * May this person do this, with these values, on this row? A press asks it, and
 * the release of a send that waited asks it again, through these functions.
 * They write nothing: the caller records the decision.
 */
export function createActionDecision({
  pool,
  authorizer,
  catalog,
  queries,
}: {
  pool: Pick<Pool, "query">;
  authorizer: Authorizer;
  catalog: DatasetCatalog;
  queries: Pick<QueryService, "queryDataset"> | undefined;
}) {
  /** The address a sign-in verified. Another could be anyone's. */
  async function emailOf(principal: Principal): Promise<string | null> {
    if (principal.kind !== "person") return null;
    const { rows } = await pool.query<{ email: string }>(
      'select email from "user" where id=$1 and email_verified_at_sign_in',
      [principal.id],
    );
    return rows[0]?.email ?? null;
  }

  /** The columns of the row the action's policy reads; null where no one row is there. */
  async function columnsOf(
    principal: Principal,
    requestId: string,
    action: CatalogAction,
    type: CatalogRecordType | undefined,
    dataset: string | undefined,
    keyDimension: string | null,
    body: Asked,
  ): Promise<Record<string, AttributeValue> | null> {
    const columns = action.decide_on?.row ?? [];
    if (columns.length === 0) return {};
    let key = body.entity_key;
    if (key === undefined && body.record_id !== undefined) {
      const { rows } = await pool.query<{ entity_key: string | null }>(
        "select entity_key from record where type=$1 and id=$2",
        [type?.name, body.record_id],
      );
      key = rows[0]?.entity_key ?? undefined;
    }
    if (
      queries === undefined ||
      dataset === undefined ||
      keyDimension === null ||
      key === undefined
    )
      return null;
    const named = key;
    return readForKey(pool, keyDimension, named, () =>
      readActionRow(
        queries,
        principal,
        requestId,
        dataset,
        keyDimension,
        named,
        columns,
      ),
    );
  }

  /**
   * The key's dimension, where this person may start the action from this row;
   * `false` where the row is not theirs to see, or is not there.
   */
  async function rowSeen(
    principal: Principal,
    action: CatalogAction,
    type: CatalogRecordType | undefined,
    datasets: readonly string[],
    body: Asked,
  ): Promise<{ keyDimension: string | null } | false> {
    const { target } = action;
    const sends = !("records" in target);
    // A create has no row to check, and an action about nothing has no dataset.
    if (
      sends &&
      (action.starts_from === "nothing" || action.entity === undefined)
    )
      return { keyDimension: null };
    try {
      const keyDimension = sends
        ? await actionKeyDimension(pool, action.entity ?? "")
        : (type?.key ?? null);
      const visible = await actionRowVisible(
        pool,
        catalog,
        queries,
        principal,
        datasets,
        keyDimension,
        type,
        body,
        !sends && target.explanation !== undefined,
      );
      if (visible === null) throw new RowRulesUnpublished();
      return visible && { keyDimension };
    } catch (cause) {
      if (!refuses(cause)) throw new Undecided("row", cause);
      return false;
    }
  }

  /** What the action's own policy is asked of this press. */
  async function asks(
    principal: Principal,
    action: CatalogAction,
    policy: string,
    type: CatalogRecordType | undefined,
    body: Asked,
    row: Readonly<Record<string, AttributeValue>>,
    totals: Readonly<Record<string, number>> = {},
  ): Promise<Question> {
    const via = doorOf(principal);
    return submitQuestion(
      action,
      policy,
      // An action without a kind updates the row it starts from.
      "records" in action.target
        ? doesToRecord(type, body)
        : (action.does ?? "update"),
      principal,
      { email: await emailOf(principal), via, asked_via: via },
      body.fields ?? {},
      row,
      totals,
    );
  }

  /** Is what they typed theirs to type, and the row theirs to see? It counts nothing. */
  async function findRow(
    principal: Principal,
    requestId: string,
    action: CatalogAction,
    type: CatalogRecordType | undefined,
    datasets: readonly string[],
    body: Asked,
  ): Promise<Refused | Found> {
    const outside = !("records" in action.target)
      ? outsideWithin(principal, action, body.fields ?? {})
      : null;
    if (outside !== null) return { refused: outside, reason: outside.code };
    const hidden = {
      refused: notFound("action_not_found"),
      reason: "row_not_queryable",
    };
    const seen = await rowSeen(principal, action, type, datasets, body);
    if (seen === false) return hidden;
    const { keyDimension } = seen;
    if (action.policy === undefined)
      return { keyDimension, row: {}, units: {} };
    try {
      const row = await columnsOf(
        principal,
        requestId,
        action,
        type,
        datasets[0],
        keyDimension,
        body,
      );
      if (row === null) return hidden;
      const units = unitsOf(action, row);
      // Before anything counts: an amount of nothing could go on no total.
      return units === null && action.totals !== undefined
        ? {
            refused: policyRefusal(action, action.policy, null),
            reason: "unit_missing",
            submitted: submittedOf(action, action.policy),
          }
        : { keyDimension, row, units };
    } catch (cause) {
      if (!refuses(cause)) throw new Undecided("submit", cause);
      return hidden;
    }
  }

  return {
    findRow,

    /** May this person use the action at all, and query what it is about? */
    async mayRun(
      principal: Principal,
      action: CatalogAction,
      type: CatalogRecordType | undefined,
      target: { record_id?: string; metric?: string },
    ) {
      // An action about something the warehouse does not hold reads no dataset.
      const aboutNothing =
        !("records" in action.target) && action.entity === undefined;
      const asked: AccessResource[] = [actionResource(action)];
      let datasets: string[] = [];
      try {
        if (!aboutNothing)
          datasets = await recordDatasets(
            pool,
            type ?? { name: action.name, entity: action.entity },
            target,
          );
        for (const dataset of datasets) {
          const attr = await catalog.attributes(dataset);
          if (attr !== null) asked.push({ kind: "dataset", id: dataset, attr });
        }
      } catch (cause) {
        throw new Undecided("datasets", cause);
      }
      const allowed = await authorizer
        .authorize(principal, { action: ["run"], dataset: ["query"] }, asked)
        .catch((cause: unknown) => {
          throw new Undecided("run", cause);
        });
      return {
        datasets,
        /** The action itself. */
        run: allowed[0] === true,
        /** The action and every dataset it is about. */
        all:
          allowed.length === asked.length &&
          asked.length === datasets.length + 1 &&
          (datasets.length > 0 || aboutNothing) &&
          allowed.every(Boolean),
      };
    },

    /** May they do it with these values on this row? In this order. */
    async maySubmit(
      principal: Principal,
      requestId: string,
      action: CatalogAction,
      type: CatalogRecordType | undefined,
      datasets: readonly string[],
      body: Asked,
      /** Reads the action's totals with this press in them, once its row is found. */
      countTotals?: () => Promise<CountedTotals>,
      /** What findRow gave for this very request, where it was asked before. */
      before?: Found,
    ): Promise<
      | Refused
      | {
          refused?: undefined;
          keyDimension: string | null;
          submitted?: Submitted;
          /** What each number the policy decided on counts, by field. */
          units?: Record<string, string>;
        }
    > {
      const found =
        before ??
        (await findRow(principal, requestId, action, type, datasets, body));
      if (found.refused !== undefined) return found;
      const { keyDimension, row, units } = found;
      const { policy } = action;
      if (policy === undefined) return { keyDimension };
      try {
        const submitted = submittedOf(action, policy);
        let totals: Record<string, number> = {};
        if (action.totals !== undefined) {
          // Never asked as if it were 0: a caller that reads none decides nothing.
          if (countTotals === undefined) throw new Error("no totals were read");
          const counted = await countTotals();
          if (counted.refused !== undefined) return { ...counted, submitted };
          ({ totals } = counted);
        }
        // An authorizer that cannot be asked gives no basis to go on.
        if (authorizer.ask === undefined)
          throw new Error("the authorizer takes no whole question");
        const decision = await authorizer.ask(
          await asks(principal, action, policy, type, body, row, totals),
        );
        if (decision.allowed && units !== null)
          return { keyDimension, submitted, units };
        // A yes has no sentence for a row that says no unit.
        const sentence = decision.allowed ? null : refusalSentence(decision);
        return {
          refused: policyRefusal(action, policy, sentence),
          reason: decision.allowed ? "unit_missing" : "submit_not_allowed",
          submitted,
        };
      } catch (cause) {
        if (!refuses(cause)) throw new Undecided("submit", cause);
        return {
          refused: notFound("action_not_found"),
          reason: "row_not_queryable",
        };
      }
    },

    /**
     * What they may do with it, before anything is typed: `submit` with the
     * fields left open, and the row too until one is named. A help and never the
     * decision. Null where the row answers as one that is not there.
     */
    async mayAtMost(
      principal: Principal,
      requestId: string,
      action: CatalogAction,
      type: CatalogRecordType | undefined,
      datasets: readonly string[],
      target: Pick<Asked, "entity_key">,
    ): Promise<{ answer: ActionLimits; submitted?: Submitted } | null> {
      const named = target.entity_key !== undefined;
      const seen = named
        ? await rowSeen(principal, action, type, datasets, target)
        : { keyDimension: null };
      if (seen === false) return null;
      const { policy } = action;
      if (policy === undefined)
        return {
          answer: limitsAnswer(
            action,
            heldWithin(principal, action, NO_LIMIT),
            null,
            named,
          ),
        };
      try {
        const columns = action.decide_on?.row ?? [];
        const row = named
          ? await columnsOf(
              principal,
              requestId,
              action,
              type,
              datasets[0],
              seen.keyDimension,
              target,
            )
          : {};
        if (row === null) return null;
        const question = await asks(
          principal,
          action,
          policy,
          type,
          target,
          row,
        );
        // An empty column and a masked one look the same, and a rule about
        // either says no. So nothing is said of a row that misses one, nor of
        // one whose unit is no text: a press on it is refused.
        const units = unitsOf(action, row);
        const known = new Set(Object.keys(question.resource.attr.row ?? {}));
        const whole =
          named &&
          units !== null &&
          columns.every((each) => known.has(each.split(".")[1] ?? ""));
        const reading = heldWithin(
          principal,
          action,
          await limitsOf(authorizer, action, question, {
            rowKnown: whole,
            rowMissing: named && !whole,
          }),
        );
        // Last, so nobody learns of a sum who may not learn of the action. Where
        // no row is named, a fixed unit is known and one from the row is not.
        const counted = whole ? units : null;
        const left = await leftInTotals(
          pool,
          principal,
          action,
          // Without its row nobody knows yet whether they could press at all.
          capsOf(
            action,
            reading,
            counted,
            named || !startsFromRow(action, type),
          ),
        );
        return {
          answer: limitsAnswer(action, reading, counted, named, left),
          submitted: submittedOf(action, policy),
        };
      } catch (cause) {
        if (!refuses(cause)) throw new Undecided("submit", cause);
        return null;
      }
    },
  };
}
export type ActionDecision = ReturnType<typeof createActionDecision>;

/** The name of an error, for a log line: its text could hold a value. */
export const errorName = (error: unknown): string => {
  const cause = error instanceof Undecided ? error.cause : error;
  const code = z.object({ code: z.string() }).safeParse(cause).data?.code;
  return (
    (cause instanceof Error ? cause.name : typeof cause) +
    (code === undefined ? "" : ` ${code}`)
  );
};
