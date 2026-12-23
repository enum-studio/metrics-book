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
  LIMIT_OPS,
  passing,
  type PlainLimit,
  type PlanReading,
  readPlan,
  UNREAD,
  withOwnBounds,
} from "../access/plan-limits.js";

const scalar = z.union([z.string(), z.number(), z.boolean()]);
const shownLimit = z.object({
  /** `fields.<name>`, what is typed, or `row.<column>`, the row it starts from. */
  subject: z.string(),
  op: z.enum(LIMIT_OPS),
  /**
   * Null for a number whose unit is not known: the row says it, and none was
   * named. A number never stands without its unit.
   */
  value: z.union([scalar, z.array(scalar)]).nullable(),
  /** What a number typed in the field counts. Null for anything else. */
  unit: z.string().nullable(),
});

/** What a person may do with an action, before anything is typed. */
export const actionLimits = z.object({
  action: z.string(),
  /** False where no value could pass: this person cannot do it, or not on this row. */
  allowed: z.boolean(),
  /** All of them must hold. */
  limits: z.array(shownLimit),
  /** There are rules that `limits` does not say. */
  more_rules: z.boolean(),
  /** Each number field with a most, for the screen beside it. */
  fields: z.array(
    z.object({
      name: z.string(),
      unit: z.string().nullable(),
      /** The column of the row that says the unit, where the row does. */
      unit_column: z.string().nullable(),
      /** The most one press may take; null where it cannot be said without a row. */
      per_press: z
        .object({ op: z.enum(["<", "<="]), value: z.number() })
        .nullable(),
      /** What a running total leaves. Null: no action has a total yet. */
      left: z
        .object({ total: z.string(), value: z.number(), within: z.string() })
        .nullable(),
      /** Which of the two is the lower. */
      tighter: z.enum(["per_press", "left"]).nullable(),
    }),
  ),
  /** The same in one line, for a screen and the command line. */
  text: z.string(),
});
export type ActionLimits = z.infer<typeof actionLimits>;
type ShownLimit = z.infer<typeof shownLimit>;

const nameOf = (subject: string) => subject.slice(subject.indexOf(".") + 1);

/**
 * What Cerbos leaves open of the question. The plan is read, and then the
 * reading is put to Cerbos as a press: at the limits it must say yes, and one
 * step past each it must say no. A reading that fails either states nothing.
 * Where other rules apply, the no at the limits may be theirs, so there only the
 * no past each is proven.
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
  const reading = readPlan(await plan(openQuestion(question, rowKnown)));
  if (!reading.allowed) return reading;
  if (rowMissing) return UNREAD;

  const kinds = new Map(action.fields.map(({ name, type }) => [name, type]));
  const press = (past?: PlainLimit) => {
    const value = (subject: string): AttributeValue | undefined => {
      if (past?.subject === subject && typeof past.value === "number") {
        const up = past.op.startsWith("<");
        return past.op.endsWith("=")
          ? beside(past.value, up ? 1 : -1)
          : past.value;
      }
      const type = subject.startsWith("fields.")
        ? kinds.get(nameOf(subject))
        : undefined;
      return passing(
        subject,
        type === "number" || type === "bool" ? type : "text",
        reading.limits,
      );
    };
    const given = (kind: "fields" | "row", names: readonly string[]) =>
      Object.fromEntries(
        names.flatMap((name) => {
          const found = value(`${kind}.${name}`);
          return found === undefined ? [] : [[name, found]];
        }),
      );
    // A column no limit names is left out: what it holds is not known.
    const columns = reading.limits.flatMap(({ subject }) =>
      subject.startsWith("row.") ? [nameOf(subject)] : [],
    );
    return ask({
      ...question,
      resource: {
        ...question.resource,
        attr: {
          ...question.resource.attr,
          fields: given("fields", action.decide_on?.fields ?? []),
          row: rowKnown
            ? (question.resource.attr.row ?? {})
            : given("row", columns),
        },
      },
    });
  };
  const bounds = reading.limits.filter(
    ({ subject, op }) => subject.startsWith("fields.") && /[<>]/u.test(op),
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

const number = new Intl.NumberFormat("en", { maximumFractionDigits: 20 });
/** The most values of a list the line of text names. */
const NAMED = 5;
const WORDS = {
  "<": "under",
  "<=": "at most",
  ">": "over",
  ">=": "at least",
  "==": "is",
  "!=": "is not",
  in: "is one of",
} as const;

function sentence(
  { subject, op, value, unit }: ShownLimit,
  column: string | null,
): string {
  const name = nameOf(subject);
  if (value === null)
    return `${name} has a limit${column === null ? "" : ` in the ${column} of the row`}`;
  // A currency stands beside its number, and a word such as count explains it.
  const counted =
    unit === null ? "" : /^[a-z]+$/u.test(unit) ? ` (${unit})` : ` ${unit}`;
  const written = (each: z.infer<typeof scalar>) =>
    typeof each === "number" ? number.format(each) + counted : String(each);
  if (!Array.isArray(value)) return `${name} ${WORDS[op]} ${written(value)}`;
  const rest = value.length - NAMED;
  return (
    `${name} ${WORDS[op]} ${value.slice(0, NAMED).map(written).join(", ")}` +
    (rest > 0 ? ` and ${number.format(rest)} more` : "")
  );
}

/** The one answer every door gives of a reading. */
export function limitsAnswer(
  action: CatalogAction,
  { allowed, limits, more }: PlanReading,
  /** What each number counts on the named row, by field; null without one. */
  units: Readonly<Record<string, string>> | null,
  onRow: boolean,
): ActionLimits {
  const unitOf = (subject: string) => {
    const field = subject.startsWith("fields.")
      ? action.fields.find(({ name }) => name === nameOf(subject))
      : undefined;
    const declared = field?.unit;
    const column = typeof declared === "object" ? declared.column : null;
    const unit =
      typeof declared === "object" ? units?.[nameOf(subject)] : declared;
    return { counts: field?.type === "number", column, unit: unit ?? null };
  };
  const shown = limits.map(({ subject, op, value }): ShownLimit => {
    const { counts, unit } = unitOf(subject);
    return {
      subject,
      op,
      value: counts && unit === null ? null : value,
      unit: counts ? unit : null,
    };
  });
  const said = shown.map((limit) =>
    sentence(limit, unitOf(limit.subject).column),
  );
  if (more) said.push("more rules apply");
  return {
    action: action.name,
    allowed,
    limits: shown,
    more_rules: more,
    fields: shown.flatMap(({ subject, op, value, unit }) =>
      subject.startsWith("fields.") && (op === "<" || op === "<=")
        ? [
            {
              name: nameOf(subject),
              unit,
              unit_column: unitOf(subject).column,
              per_press: typeof value === "number" ? { op, value } : null,
              left: null,
              tighter:
                typeof value === "number" ? ("per_press" as const) : null,
            },
          ]
        : [],
    ),
    text: !allowed
      ? `You cannot run ${action.name}${onRow ? " on this row" : ""}.`
      : said.join("; ") || `You may run ${action.name}.`,
  };
}
