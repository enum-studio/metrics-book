import { checkFields, checkLimits } from "../services/action-limits.js";
import { mayNotRun } from "../services/action-words.js";
import { notFound, ServiceError } from "../services/service-error.js";
import { onlyForPeople, runResources, runsOf } from "./action-runs.js";
import {
  doorOf,
  refusalRule,
  refusalSentence,
  submitQuestion,
  unitsOf,
} from "./action-question.js";
import type {
  AccessResource,
  AttributeValue,
  Authorizer,
  Question,
} from "./authorize.js";
import {
  askingOf,
  type CatalogAction,
  type CatalogRecordType,
} from "./page-catalog.js";
import { assignedTexts, type Principal } from "./principal.js";

/**
 * May this person do this, with these values, on this row? The order of the
 * questions is here, and so is which no wins. It opens no database, reaches no
 * warehouse and writes nothing: whoever calls it brings what it reads and records
 * what it says (docs/specs/2026-12-23-proving-what-was-built.md).
 *
 *   admit    who, then what they typed, then the row
 *   submit   the action's own policy, with the totals
 *
 * Between the two nothing has counted, so a batch is admitted whole before any
 * of it is on a total.
 */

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

/** Which question said no. */
export type RefusedBy =
  | "role"
  | "field"
  | "within"
  | "row"
  | "missing_value"
  | "policy"
  | "assistant";

/** A no: what the caller is told, and why. */
export type Refused = {
  refused: ServiceError;
  /** Why, for the audit: it may say more than the caller may know. */
  reason: string;
  /** Null where the same press still holds its part of a total: nobody said no. */
  by: RefusedBy | null;
  /** The rule of the policy, where Cerbos named one. */
  rule?: string;
  /** Only where the policy was asked. */
  submitted?: Submitted;
};

/** Each total of the action with this press in it, or why there is none. */
export type CountedTotals =
  | Pick<Refused, "refused" | "reason" | "by">
  | { refused?: undefined; totals: Record<string, number> };

export type Press = {
  principal: Principal;
  action: CatalogAction;
  /** The record type it writes; undefined for an action on a connection. */
  type: CatalogRecordType | undefined;
  /** The type its fields are written to: an explanation has one of its own. */
  written?: CatalogRecordType;
  /** A send that waits. Its values were held to their limits when it was queued. */
  again?: true;
  /**
   * What this press writes to a record, which only its request says. A look at
   * whether the button is there leaves it out.
   */
  does?: "create" | "update" | "delete";
};

type Row = Readonly<Record<string, AttributeValue>>;
/**
 * What the decision reads, each asked for when its turn comes. So nothing is
 * read of an action before the answers that hide it. One that throws leaves the
 * press undecided, but for `typed` and `ready`: what those throw is the caller's
 * own answer.
 */
export type Sources<Typed extends Asked, Stop = never> = {
  /** The datasets it is about, each with what Cerbos reads of it; null where nothing is known. */
  datasets: () => Promise<
    readonly { name: string; attr: AccessResource["attr"] | null }[]
  >;
  /** Whether they may do what else it rests on: its picked rows and the reads behind a choice. */
  also?: () => Promise<boolean>;
  /** What was typed: asked only once they may run it. */
  typed: (datasets: readonly string[]) => Promise<Typed>;
  /** What else a press needs before its row is looked for. Anything but null ends it. */
  ready?: (typed: Typed) => Promise<Stop | null>;
  /** The refusal of a picked row or choice that is not theirs to pick; null where all are. */
  picked?: (typed: Typed) => Promise<ServiceError | null>;
  /** These columns of the row as this person sees them; null where they see no such row. */
  row: (
    columns: readonly string[],
    typed: Typed,
    datasets: readonly string[],
  ) => Promise<Row | null>;
  /** The address a sign-in verified. */
  email: () => Promise<string | null>;
};

/** A press whose person, values and row passed. Its policy is still to be asked. */
export type Admitted<Typed extends Asked> = {
  refused?: undefined;
  stopped?: undefined;
  datasets: readonly string[];
  typed: Typed;
  /** What its numbers count, by field; null where the row does not say. */
  units: Record<string, string> | null;
  press: Press;
  row: Row;
  email: () => Promise<string | null>;
};
export type Admission<Typed extends Asked, Stop> =
  | Admitted<Typed>
  | (Refused & { stopped?: undefined; datasets: readonly string[] })
  // Left out where nothing can stop it.
  | (Stop extends unknown ? { refused?: undefined; stopped: Stop } : never);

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
async function decided<T>(
  stage: Undecided["stage"],
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (cause) {
    throw cause instanceof Undecided ? cause : new Undecided(stage, cause);
  }
}

/** May this person use the action at all, and query what it is about? */
export async function mayRun(
  { principal, action, does }: Pick<Press, "principal" | "action" | "does">,
  { datasets, also }: Pick<Sources<Asked>, "datasets" | "also">,
  authorizer: Authorizer,
) {
  if (onlyForPeople(principal, action))
    return { datasets: [], run: false, all: false };
  // An action about something the warehouse does not hold reads no dataset.
  const aboutNothing =
    !("records" in action.target) && action.entity === undefined;
  const about = aboutNothing ? [] : await decided("datasets", datasets);
  const runs = runResources(action, principal, does);
  const asked: AccessResource[] = [
    ...runs,
    ...about.flatMap(({ name, attr }) =>
      attr === null ? [] : [{ kind: "dataset" as const, id: name, attr }],
    ),
  ];
  const allowed = await decided("run", () =>
    authorizer.authorize(
      principal,
      { ...runsOf(action), dataset: ["query"] },
      asked,
    ),
  );
  const rest = also === undefined || (await decided("run", also));
  return {
    datasets: about.map(({ name }) => name),
    /** The action itself. */
    run: runs.every((_, index) => allowed[index] === true),
    /** The action and every dataset it is about. */
    all:
      allowed.length === asked.length &&
      asked.length === about.length + runs.length &&
      (about.length > 0 || aboutNothing) &&
      allowed.every(Boolean) &&
      rest,
  };
}

/** Whether a value is one the person was given; of a list, each of one or more. */
export function givenEach(held: readonly string[], value: unknown): boolean {
  const values: unknown[] = Array.isArray(value) ? value : [value];
  return (
    values.length > 0 &&
    values.every((each) => typeof each === "string" && held.includes(each))
  );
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
    if (givenEach(held, value)) continue;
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

/** The first field that is not the action's, is missing or is outside its limits. */
function fieldRefusal(
  { action, written, again }: Press,
  fields: Record<string, unknown>,
): ServiceError | null {
  try {
    checkFields(action, fields);
    if (again !== true)
      checkLimits(action, written, fields, written?.name === "budget");
    return null;
  } catch (error) {
    if (error instanceof ServiceError) return error;
    throw error;
  }
}

/** What the action's own policy decides on, by name. */
export const submittedOf = (
  action: CatalogAction,
  policy: string,
): Submitted => ({
  policy,
  fields: action.decide_on?.fields ?? [],
  row: action.decide_on?.row ?? [],
  ...(action.totals && { totals: action.decide_on?.totals ?? [] }),
});

/** The columns of the row the action's policy reads. Without a policy nothing does. */
export const columnsRead = (action: CatalogAction): readonly string[] =>
  action.policy === undefined ? [] : (action.decide_on?.row ?? []);

/** The no of the action's own policy, in the words of its rule where it has any. */
const policyRefusal = (
  action: CatalogAction,
  policy: string,
  sentence: string | null,
) =>
  new ServiceError(
    403,
    "actions.refused",
    sentence ?? mayNotRun(action.label),
    undefined,
    {
      field: "body",
      rule: `the policy ${policy} of ${action.name}`,
      suggestion: "Send other values, or ask someone who may do it with these.",
    },
  );

/** The action's own policy said yes: what refuses is the ceiling on assistants. */
const ceilingRefusal = () =>
  new ServiceError(
    403,
    "actions.refused",
    "Assistants may not do this here.",
    undefined,
    {
      field: "body",
      rule: "access/policies/assistant.yaml, the ceiling on what an assistant may do",
      suggestion: "Do it yourself in the web app.",
    },
  );

/** Is it theirs to run, what they typed theirs to type, and the row theirs to see? */
export async function admit<Typed extends Asked, Stop = never>(
  press: Press,
  sources: Sources<Typed, Stop>,
  authorizer: Authorizer,
): Promise<Admission<Typed, Stop>> {
  const { principal, action } = press;
  const { datasets, run, all } = await mayRun(press, sources, authorizer);
  if (!all)
    return {
      refused: notFound("action_not_found"),
      reason: run ? "dataset_not_queryable" : "run_not_allowed",
      by: "role",
      datasets,
    };

  const typed = await sources.typed(datasets);
  const fault =
    typed.fields === undefined ? null : fieldRefusal(press, typed.fields);
  if (fault !== null)
    return { refused: fault, reason: fault.code, by: "field", datasets };
  const stopped = (await sources.ready?.(typed)) ?? null;
  if (stopped !== null) return { stopped } as Admission<Typed, Stop>;

  const outside =
    "records" in action.target
      ? null
      : outsideWithin(principal, action, typed.fields ?? {});
  if (outside !== null)
    return { refused: outside, reason: outside.code, by: "within", datasets };

  // After `within`, and before the row and the action's own policy.
  const unpicked = (await sources.picked?.(typed)) ?? null;
  if (unpicked !== null)
    return {
      refused: unpicked,
      reason: unpicked.code,
      by: "within",
      datasets,
    };

  const row = await decided("row", () =>
    sources.row(columnsRead(action), typed, datasets),
  );
  if (row === null)
    return {
      refused: notFound("action_not_found"),
      reason: "row_not_queryable",
      by: "row",
      datasets,
    };
  const { policy } = action;
  const units = policy === undefined ? {} : unitsOf(action, row);
  // Before anything counts: an amount of nothing could go on no total.
  if (policy !== undefined && units === null && action.totals !== undefined)
    return {
      refused: policyRefusal(action, policy, null),
      reason: "unit_missing",
      by: "missing_value",
      datasets,
    };
  return { datasets, typed, units, press, row, email: sources.email };
}

/**
 * What a write to a record does, for its policy. A create is one only where
 * nothing can be there already: a budget's period may hold a record, and the
 * write then replaces its value.
 */
export function doesToRecord(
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

/** What the action's own policy is asked of this press. */
export async function questionOf(
  { principal, action, type }: Press,
  policy: string,
  typed: Asked,
  row: Row,
  email: () => Promise<string | null>,
  totals: Readonly<Record<string, number>> = {},
): Promise<Question> {
  const via = doorOf(principal);
  const question = submitQuestion(
    action,
    policy,
    // An action without a kind updates the row it starts from.
    "records" in action.target
      ? doesToRecord(type, typed)
      : (action.does ?? "update"),
    principal,
    { email: await email(), via, asked_via: principal.asked_via ?? via },
    typed.fields ?? {},
    row,
    totals,
  );
  return {
    ...question,
    resource: {
      ...question.resource,
      asking: askingOf(
        action,
        "records" in action.target ? doesToRecord(type, typed) : undefined,
      ),
    },
    asked_by: principal,
  };
}

/**
 * Whether a column the policy decides on was empty or hidden: a value this person
 * cannot give. A field they left out is not one, since they can type it, and the
 * policy may have said no for another reason.
 */
function rowLacks({ decide_on }: CatalogAction, { resource }: Question) {
  const { row } = resource.attr;
  const held = typeof row === "object" && row !== null ? row : {};
  return (decide_on?.row ?? []).some(
    (column) => !Object.hasOwn(held, column.slice(column.indexOf(".") + 1)),
  );
}

/** May they do it with these values on this row? */
export async function submit(
  { press, typed, row, units, email }: Admitted<Asked>,
  /** Reads the action's totals with this press in them. */
  countTotals: (() => Promise<CountedTotals>) | undefined,
  authorizer: Authorizer,
): Promise<
  | Refused
  | {
      refused?: undefined;
      submitted?: Submitted;
      /** What each number the policy decided on counts, by field. */
      units?: Record<string, string>;
    }
> {
  const { action } = press;
  const { policy } = action;
  if (policy === undefined) return {};
  return decided("submit", async () => {
    let totals: Record<string, number> = {};
    if (action.totals !== undefined) {
      // Never asked as if it were 0: a caller that reads none decides nothing.
      if (countTotals === undefined) throw new Error("no totals were read");
      const counted = await countTotals();
      if (counted.refused !== undefined) return counted;
      ({ totals } = counted);
    }
    // An authorizer that cannot be asked gives no basis to go on.
    if (authorizer.ask === undefined)
      throw new Error("the authorizer takes no whole question");
    const question = await questionOf(press, policy, typed, row, email, totals);
    const decision = await authorizer.ask(question);
    const submitted = submittedOf(action, policy);
    if (decision.allowed && units !== null) return { submitted, units };
    // A yes has no sentence for a row that says no unit.
    if (decision.allowed)
      return {
        refused: policyRefusal(action, policy, null),
        reason: "unit_missing",
        by: "missing_value",
        submitted,
      };
    if (decision.byAssistantCeiling)
      return {
        refused: ceilingRefusal(),
        reason: "assistant_not_allowed",
        by: "assistant",
        submitted,
      };
    const rule = refusalRule(decision);
    return {
      refused: policyRefusal(action, policy, refusalSentence(decision)),
      reason: "submit_not_allowed",
      // Cerbos evaluates strictly, so a rule about a value that is not there refuses.
      by: rowLacks(action, question) ? "missing_value" : "policy",
      ...(rule !== undefined && { rule }),
      submitted,
    };
  });
}
