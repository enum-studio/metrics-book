import { z } from "zod";
import { openQuestion } from "../access/action-question.js";
import type {
  AttributeValue,
  Authorizer,
  Question,
} from "../access/authorize.js";
import type { CatalogAction } from "../access/page-catalog.js";
import {
  beside,
  leaveSomething,
  LIMIT_OPS,
  passing,
  type PlainLimit,
  type PlanReading,
  readPlan,
  tighter,
  UNREAD,
  withOwnBounds,
} from "../access/plan-limits.js";
import { shownRow } from "./action-row-shown.js";
import type { Cap } from "./action-totals.js";
import {
  cannotRun,
  eachWords,
  leftWords,
  limitWords,
  MORE_RULES,
  passingText,
  presses,
  totalWords,
} from "./action-words.js";

const scalar = z.union([z.string(), z.number(), z.boolean()]);
const shownLimit = z.object({
  /**
   * `fields.<name>`, what is typed, `row.<column>`, the row it starts from, or
   * `totals.<name>`, a running total with this press in it.
   */
  subject: z.string(),
  op: z.enum(LIMIT_OPS),
  /**
   * Null for a number whose unit is not known: the row says it, and none was
   * named. A number never stands without its unit.
   */
  value: z.union([scalar, z.array(scalar)]).nullable(),
  /** What a number typed in the field, or its total, counts. Null for anything else. */
  unit: z.string().nullable(),
});

const most = z.object({ op: z.enum(["<", "<="]), value: z.number() });
/** Whose running total it is: the caller's own, or one that all share. */
const per = z.enum(["person", "everyone"]);

/** What a person may do with an action, before anything is typed. */
export const actionLimits = z.object({
  action: z.string(),
  /** The action's own `summary`, fixed words from its file. */
  summary: z.string().optional(),
  /** The action's own `done`, the heading where all of a press was done. */
  done: z.string().optional(),
  /** False where no value could pass: this person cannot do it, or not on this row. */
  allowed: z.boolean(),
  /**
   * It deletes, so a press is refused without `confirm`, which a dry run gives for the
   * very values. Absent where it does not.
   */
  deletes: z.literal(true).optional(),
  /** All of them must hold. */
  limits: z.array(shownLimit),
  /** There are rules that `limits` does not say. */
  more_rules: z.boolean(),
  /** Each number field with a most, of its own or in a total, for the screen beside it. */
  fields: z.array(
    z.object({
      name: z.string(),
      unit: z.string().nullable(),
      /** The column of the row that says the unit, where the row does. */
      unit_column: z.string().nullable(),
      /**
       * The most one press may take, of a list the largest in it that what is left
       * still takes. Null where nothing but a total limits it, or where it cannot be
       * said without a row.
       */
      per_press: most.nullable(),
      /**
       * What the running total that leaves the least still takes, in the same
       * unit. Null where no total sums the field, or it cannot be said, as of
       * everyone's total before a row is named.
       */
      left: most
        .extend({ total: z.string(), within: z.string(), per })
        .nullable(),
      /** Which of the two is the lower. */
      tighter: z.enum(["per_press", "left"]).nullable(),
    }),
  ),
  /**
   * How many more times it may be run: 0 where `allowed` is false. Null where no
   * total counts how many, or one that does cannot be said.
   */
  presses_left: z.number().int().nullable(),
  /** Whose total leaves that few. Absent where `presses_left` is not from one. */
  presses_per: per.optional(),
  /** The same in one line, for a screen and the command line. */
  text: z.string(),
  /**
   * Beside a named row alone: its `name`, where something names these rows, and what a
   * press sends of the row itself (the action's `from_row`). Show the name and every
   * value before the press, and send `digest` with it.
   */
  row: shownRow.optional(),
});
export type ActionLimits = z.infer<typeof actionLimits>;
type ShownLimit = z.infer<typeof shownLimit>;

const nameOf = (subject: string) => subject.slice(subject.indexOf(".") + 1);

/** The field each total sums, by the total's name. */
export const summedFields = (action: CatalogAction): Map<string, string> =>
  new Map(
    Object.entries(action.totals ?? {}).flatMap(([name, total]) =>
      "sum" in total ? [[name, total.sum] as const] : [],
    ),
  );

/**
 * The question as a press that passes the limits, or goes one step past one of
 * them. A column that no limit names is left out: what it holds is not known.
 */
export function pressAt(
  action: CatalogAction,
  question: Question,
  limits: readonly PlainLimit[],
  /** The row in hand; without one, its columns pass the limits too. */
  row?: AttributeValue,
  past?: PlainLimit,
): Question {
  const kinds = new Map(action.fields.map(({ name, type }) => [name, type]));
  const value = (subject: string): AttributeValue | undefined => {
    if (past?.subject === subject && typeof past.value === "number") {
      const up = past.op.startsWith("<");
      return past.op.endsWith("=")
        ? beside(past.value, up ? 1 : -1)
        : past.value;
    }
    const type = subject.startsWith("fields.")
      ? kinds.get(nameOf(subject))
      : subject.startsWith("totals.")
        ? "number"
        : undefined;
    return passing(
      subject,
      type === "number" || type === "bool" ? type : "text",
      limits,
    );
  };
  const given = (kind: "fields" | "row" | "totals", names: readonly string[]) =>
    Object.fromEntries(
      names.flatMap((name) => {
        const found = value(`${kind}.${name}`);
        return found === undefined ? [] : [[name, found]];
      }),
    );
  const columns = limits.flatMap(({ subject }) =>
    subject.startsWith("row.") ? [nameOf(subject)] : [],
  );
  return {
    ...question,
    resource: {
      ...question.resource,
      attr: {
        ...question.resource.attr,
        fields: given("fields", action.decide_on?.fields ?? []),
        row: row ?? given("row", columns),
        ...(action.totals !== undefined && {
          totals: given("totals", Object.keys(action.totals)),
        }),
      },
    },
  };
}

/**
 * What Cerbos leaves open of the question. The plan is read, and then the
 * reading is put to Cerbos as a press: at the limits it must say yes, and one
 * step past each it must say no. A reading that fails either states nothing.
 * Where other rules apply, the no at the limits may be theirs, so there only the
 * no past each is proven. A total is put at its cap, whatever counts in it now.
 */
export async function limitsOf(
  authorizer: Authorizer,
  action: CatalogAction,
  question: Question,
  {
    rowKnown,
    rowMissing,
  }: {
    /** A row is in hand, with every column the policy reads. */
    rowKnown: boolean;
    /** A row is in hand, and a column is empty or masked. */
    rowMissing: boolean;
  },
): Promise<PlanReading> {
  // An authorizer that cannot be asked gives no basis to say anything.
  const { ask, plan } = authorizer;
  if (ask === undefined || plan === undefined)
    throw new Error("the authorizer takes no open question");
  const reading = readPlan(
    await plan(openQuestion(question, rowKnown)),
    summedFields(action),
  );
  if (!reading.allowed) return reading;
  if (rowMissing) return UNREAD;

  const press = (past?: PlainLimit) =>
    ask(
      pressAt(
        action,
        question,
        reading.limits,
        rowKnown ? (question.resource.attr.row ?? {}) : undefined,
        past,
      ),
    );
  const bounds = reading.limits.filter(
    ({ subject, op }) => !subject.startsWith("row.") && /[<>]/u.test(op),
  );
  const [at, ...past] = await Promise.all([press(), ...bounds.map(press)]);
  if ((!at.allowed && !reading.more) || past.some(({ allowed }) => allowed))
    return UNREAD;

  return withOwnBounds(
    reading,
    new Map(
      action.fields.flatMap(({ name, type, min, max }) =>
        type === "number"
          ? [
              [
                `fields.${name}`,
                {
                  ...(min !== undefined && { min }),
                  ...(max !== undefined && { max }),
                },
              ] as const,
            ]
          : [],
      ),
    ),
  );
}

const isTotal = ({ subject }: { subject: string }) =>
  subject.startsWith("totals.");

/** A total whose cap is stated, and what it still takes. */
type Remaining = {
  total: string;
  /** The field it sums; null for how many. */
  field: string | null;
  within: string;
  per: z.infer<typeof per>;
  op: "<" | "<=";
  /** Below 0 where the limit was lowered since. */
  value: number;
  /** The most the total may reach. */
  cap: number;
};

/**
 * The caps of the reading that `leftInTotals` is asked about: those of a count,
 * and of a sum whose unit is known. Any other has no number to state. Everyone's
 * totals are left out unless `everyones`: what all did together is no business of
 * somebody who may have no row to press on.
 */
export function capsOf(
  action: CatalogAction,
  { limits }: PlanReading,
  units: Readonly<Record<string, string>> | null,
  everyones: boolean,
): Map<string, Cap> {
  const sums = summedFields(action);
  return new Map(
    limits.flatMap(({ subject, value }) => {
      if (!isTotal({ subject }) || typeof value !== "number") return [];
      const total = nameOf(subject);
      if (!everyones && action.totals?.[total]?.per !== "person") return [];
      const field = sums.get(total);
      const unit = field === undefined ? "" : unitIn(action, field, units).unit;
      return unit === null ? [] : [[total, { most: value, unit }] as const];
    }),
  );
}

/** What a number typed in the field counts, and the column that says it. */
export function unitIn(
  action: CatalogAction,
  field: string,
  units: Readonly<Record<string, string>> | null,
) {
  const declared = action.fields.find(({ name }) => name === field)?.unit;
  const byRow = typeof declared === "object";
  return {
    column: byRow ? declared.column : null,
    unit: (byRow ? units?.[field] : declared) ?? null,
  };
}

/**
 * Whether what is left of a total takes no press: a count not one more, and a sum
 * not the least its field takes. Hiding a record types nothing, so it passes a sum
 * that is full, but not a policy that reads the field.
 */
function usedUp(
  action: CatalogAction,
  limits: readonly PlainLimit[],
  each: Remaining,
): boolean {
  if (each.field === null) return presses(each) === 0;
  const subject = `fields.${each.field}`;
  const own = limits.filter((limit) => limit.subject === subject);
  const field = action.fields.find(({ name }) => name === each.field);
  const hides = "records" in action.target && own.length === 0;
  return !leaveSomething([
    ...own,
    { subject, op: ">=", value: hides ? 0 : (field?.min ?? 0) },
    { subject, op: each.op, value: each.value },
  ]);
}

/**
 * The most the policy lets one press take of a field: of a list, the largest in it
 * that fits what is left, since nothing between two listed values passes. Where
 * none fits there is no press, and it is the largest of all.
 */
function mostOf(
  limits: readonly PlainLimit[],
  subject: string,
  left: Pick<Remaining, "op" | "value"> | null,
) {
  for (const { subject: of, op, value } of limits) {
    if (of !== subject) continue;
    const values = [value].flat().filter((each) => typeof each === "number");
    if (values.length === 0) continue;
    if (op === "<" || op === "<=") return { op, value: Math.max(...values) };
    if (op === "==" || op === "in") {
      const fit = values.filter(
        (each) =>
          left === null ||
          (left.op === "<" ? each < left.value : each <= left.value),
      );
      return {
        op: "<=" as const,
        value: Math.max(...(fit.length > 0 ? fit : values)),
      };
    }
  }
  return undefined;
}

/**
 * Sorts everyone's total first. Of two that leave the same, it is the one to
 * name: others may take from it before the caller does.
 */
const sharedFirst = (a: Pick<Remaining, "per">, b: Pick<Remaining, "per">) =>
  Number(a.per === "person") - Number(b.per === "person");

/** A reading in words, by what each part limits, for a sentence about another person. */
export type SaidLimits = {
  /** Which rows. */
  on: string[];
  /** How much one press takes. */
  each: string[];
  /** Each running total: what is left of their own, and the cap of everyone's. */
  total: string[];
  /** The totals that leave no press. Of everyone's it says no more than that. */
  full: string[];
};

/** The one answer every door gives of a reading. */
export const limitsAnswer = (
  ...reading: Parameters<typeof limitsReading>
): ActionLimits => limitsReading(...reading).answer;

/** The answer, and the parts its line of text is made of. */
export function limitsReading(
  action: CatalogAction,
  { allowed, limits, more }: PlanReading,
  /** What each number counts on the named row, by field; null without one. */
  units: Readonly<Record<string, string>> | null,
  onRow: boolean,
  /** What each total of `capsOf` leaves now, by its name. */
  left: ReadonlyMap<string, number> = new Map(),
): { answer: ActionLimits; said: SaidLimits } {
  const sums = summedFields(action);
  /** Of a field or a sum. A column of the row and a count have no unit. */
  const unitOf = (subject: string) => {
    const name = nameOf(subject);
    const field = subject.startsWith("fields.")
      ? name
      : subject.startsWith("totals.")
        ? sums.get(name)
        : undefined;
    const counts =
      field !== undefined &&
      action.fields.find((each) => each.name === field)?.type === "number";
    return counts
      ? { counts, ...unitIn(action, field, units) }
      : { counts, column: null, unit: null };
  };
  const shown = limits.map(({ subject, op, value }): ShownLimit => {
    const { counts, unit } = unitOf(subject);
    return {
      subject,
      op,
      value: counts && unit === null ? null : value,
      unit,
    };
  });
  const remaining = limits.flatMap(
    ({ subject, op, value: cap }): Remaining[] => {
      const total = nameOf(subject);
      const value = subject.startsWith("totals.") ? left.get(total) : undefined;
      const declared = action.totals?.[total];
      if (value === undefined || declared === undefined) return [];
      // Only a number is asked what is left of it (`capsOf`).
      if (typeof cap !== "number") return [];
      return [
        {
          total,
          field: sums.get(total) ?? null,
          within: declared.within,
          per: declared.per,
          op: op === "<" ? "<" : "<=",
          value,
          cap,
        },
      ];
    },
  );
  const full = remaining.filter((each) => usedUp(action, limits, each));
  const passes = allowed && full.length === 0;

  const fields = action.fields.flatMap(({ name, type, max }) => {
    const subject = `fields.${name}`;
    const [least = null] = remaining
      .filter((each) => each.field === name)
      .map((each) => ({ ...each, subject }))
      .sort((a, b) =>
        tighter(a, b) ? -1 : tighter(b, a) ? 1 : sharedFirst(a, b),
      );
    const bound = mostOf(limits, subject, least);
    const summed = limits.some(
      (each) => sums.get(nameOf(each.subject)) === name && isTotal(each),
    );
    if (type !== "number" || (bound === undefined && !summed)) return [];
    const { unit, column } = unitOf(subject);
    // Beside what is left, the field's own most is what one press may take.
    const own =
      bound ??
      (max === undefined ? undefined : ({ op: "<=", value: max } as const));
    const perPress = unit === null ? null : (own ?? null);
    return [
      {
        name,
        unit,
        unit_column: column,
        per_press: perPress,
        left: least && {
          total: least.total,
          op: least.op,
          value: Math.max(0, least.value),
          within: least.within,
          per: least.per,
        },
        tighter:
          least !== null &&
          (perPress === null || tighter(least, { subject, ...perPress }))
            ? ("left" as const)
            : perPress && ("per_press" as const),
      },
    ];
  });
  const [fewest] = remaining
    .filter(({ field }) => field === null)
    .sort((a, b) => presses(a) - presses(b) || sharedFirst(a, b));
  // One that limits and has no number here may leave fewer than the others do.
  const uncounted = Object.entries(action.totals ?? {}).some(
    ([name, total]) =>
      !("sum" in total) &&
      !remaining.some((each) => each.total === name) &&
      (more || limits.some(({ subject }) => subject === `totals.${name}`)),
  );

  const sayLeft = (each: Remaining) =>
    leftWords({
      ...each,
      counts: each.field === null,
      unit: unitOf(`totals.${each.total}`).unit,
    });
  const sayCap = (limit: ShownLimit) =>
    totalWords(action.totals?.[nameOf(limit.subject)], {
      ...limit,
      column: unitOf(limit.subject).column,
    });
  const shared = ({ subject }: ShownLimit) =>
    action.totals?.[nameOf(subject)]?.per === "everyone";
  const sayLimit = (limit: ShownLimit) => {
    const name = nameOf(limit.subject);
    const asked = { ...limit, column: unitOf(limit.subject).column };
    if (!isTotal(limit)) return [limitWords(name, asked)];
    return left.has(name) ? [] : [sayCap(limit)];
  };
  const said = [
    ...shown.flatMap(sayLimit),
    ...remaining.map(sayLeft),
    ...(more ? [MORE_RULES] : []),
  ];
  const several =
    action.fields.filter(({ type }) => type === "number").length > 1;
  const typed = shown.filter(({ subject }) => subject.startsWith("fields."));
  /** A field's own most, where the policy says none: a press is held to it too. */
  const ownMost = action.fields.flatMap(({ name, type, max }) => {
    const subject = `fields.${name}`;
    return type !== "number" ||
      max === undefined ||
      typed.some((each) => each.subject === subject && !/>|!=/u.test(each.op))
      ? []
      : [
          {
            subject,
            op: "<=" as const,
            value: max,
            unit: unitOf(subject).unit,
          },
        ];
  });
  const parts: SaidLimits = {
    on: shown
      .filter(({ subject }) => subject.startsWith("row."))
      // A list of one value reads as that value, however Cerbos writes it.
      .flatMap((limit) =>
        sayLimit(
          limit.op === "in" && [limit.value].flat().length === 1
            ? { ...limit, op: "==" }
            : limit,
        ),
      ),
    each: [...typed, ...ownMost].map((limit) =>
      eachWords(nameOf(limit.subject), several, {
        ...limit,
        column: unitOf(limit.subject).column,
      }),
    ),
    total: [
      ...shown
        .filter(isTotal)
        .flatMap((limit) =>
          shared(limit) ? [sayCap(limit)] : sayLimit(limit),
        ),
      ...remaining.filter((each) => each.per === "person").map(sayLeft),
    ],
    // What is left of everyone's may be too little for a press and not nothing.
    full: full.map((each) =>
      sayLeft(each.per === "everyone" ? { ...each, value: 0 } : each),
    ),
  };
  const answer: ActionLimits = {
    action: action.name,
    ...(action.summary !== undefined && { summary: action.summary }),
    ...(action.done !== undefined && { done: action.done }),
    allowed: passes,
    limits: shown,
    more_rules: more,
    fields,
    presses_left: !passes
      ? 0
      : uncounted || fewest === undefined
        ? null
        : presses(fewest),
    ...(passes && !uncounted && fewest && { presses_per: fewest.per }),
    text: passes
      ? passingText(action.label, said)
      : cannotRun(action.label, full.map(sayLeft), onRow),
  };
  return { answer, said: parts };
}
