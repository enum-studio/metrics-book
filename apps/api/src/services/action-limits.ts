import type {
  CatalogAction,
  CatalogRecordType,
} from "../access/page-catalog.js";
import { fieldRequired, notAField, outOfBounds } from "./action-words.js";
import { MAX_BUDGET_DIGITS } from "./budget-input.js";
import { editDistance, recordRefusal } from "./record-refusal.js";
import { ServiceError } from "./service-error.js";

type Field = CatalogAction["fields"][number];

/**
 * The declared fields the input breaks: an unknown name, or a required one missing.
 * One with `within` is required whatever the file says, as `mb check` asks of it:
 * leaving out a market must not get past the limit on markets.
 */
export function checkFields(
  action: CatalogAction,
  given: Record<string, unknown>,
) {
  const known = action.fields.map((field) => field.name);
  for (const name of Object.keys(given).sort()) {
    if (known.includes(name)) continue;
    const nearest = known
      .map((option) => ({ option, distance: editDistance(name, option) }))
      .sort((a, b) => a.distance - b.distance)[0]?.option;
    throw new ServiceError(
      400,
      "actions.field_unknown",
      notAField(name, action.label),
      undefined,
      {
        field: name,
        value: name,
        rule: `a field of ${action.name}: ${known.join(", ") || "none"}`,
        suggestion:
          nearest === undefined
            ? "Send only the fields the action declares."
            : `Send "${nearest}", the nearest field.`,
      },
    );
  }
  for (const field of action.fields)
    if (
      (field.required === true || field.within !== undefined) &&
      (!Object.hasOwn(given, field.name) || given[field.name] === null)
    )
      throw new ServiceError(
        400,
        "actions.field_required",
        fieldRequired(field.name, action.label),
        undefined,
        {
          field: field.name,
          rule: "required",
          suggestion: "Send a value for every field the action requires.",
        },
      );
}

/** The most choices of one list, however many its options. */
const MOST_CHOICES = 50;

/** How few and how many choices a list takes, as declared_fields_problem counts. */
export const listBounds = (field: Field) => ({
  min: field.min ?? (field.required === true ? 1 : 0),
  max:
    field.max ?? Math.min(field.options?.length ?? MOST_CHOICES, MOST_CHOICES),
});

/** The texts of a list's value; null for anything that is not a list of texts. */
export const choicesOf = (value: unknown): string[] | null =>
  Array.isArray(value) && value.every((each) => typeof each === "string")
    ? value
    : null;

/**
 * The values with each list in the order of its options, so one set of choices is
 * one value: to Postgres, to a repeat of a press and to a confirmation. Nothing
 * is dropped, so a double and an unknown choice are still refused. A list whose
 * choices are read keeps the order it was sent in.
 */
export function inOptionOrder<Fields extends Record<string, unknown>>(
  action: Pick<CatalogAction, "fields">,
  given: Fields,
): Fields {
  const ordered: Record<string, unknown> = { ...given };
  for (const { name, type, options } of action.fields) {
    if (type !== "list" || options === undefined) continue;
    const value = Object.hasOwn(given, name) ? choicesOf(given[name]) : null;
    if (value !== null)
      ordered[name] = [...value].sort(
        (a, b) => options.indexOf(a) - options.indexOf(b),
      );
  }
  return ordered as Fields;
}

/** The first way a list's value breaks the field, as Postgres would say it. */
function listProblem(field: Field, value: unknown) {
  const at = { field: field.name };
  if (value === undefined || value === null) return null;
  const chosen = choicesOf(value);
  if (chosen === null)
    return {
      ...at,
      code: "records.field_type" as const,
      value: JSON.stringify(value),
      rule: "a list of choices",
    };
  const { min, max } = listBounds(field);
  if (chosen.length < min || chosen.length > max)
    return {
      ...at,
      code: "records.choice_count" as const,
      value: chosen.length,
      rule: `at least ${String(min)} and at most ${String(max)} choices`,
    };
  const twice = chosen.find((each, index) => chosen.indexOf(each) !== index);
  if (twice !== undefined)
    return {
      ...at,
      code: "records.choice_repeated" as const,
      value: twice,
      rule: "each choice once",
    };
  const unknown = chosen.find(
    (each) => field.options?.includes(each) === false,
  );
  if (unknown !== undefined)
    return {
      ...at,
      code: "records.choice_unknown" as const,
      value: unknown,
      rule: `one of ${field.options?.join(", ") ?? ""}`,
    };
  return null;
}

/**
 * The declaration Postgres holds a send's values to (declared_fields_problem). It
 * knows the shape of a value: a picked row is its key, and a choice from a read is
 * the text. Which key or text may be sent is the api's check at the press.
 */
export const declaredForDatabase = (fields: CatalogAction["fields"]) =>
  fields.map((field) =>
    field.type === "row"
      ? { ...field, type: "text" as const, max: 1024 }
      : // A list stays one: without options, Postgres holds each text's length.
        field.type === "list" || field.options_from === undefined
        ? field
        : { ...field, type: "text" as const, max: 200 },
  );

/** A decimal as whole digits and the number of them after the point. */
function scaled(text: string) {
  const [mantissa = "", exponent = "0"] = text.split("e");
  const [whole = "", part = ""] = mantissa.split(".");
  return {
    digits: BigInt(whole + part),
    scale: part.length - Number(exponent),
  };
}

/** The sum of decimals written as text, rounded once at the end, as Postgres's is. */
export function sumOf(texts: readonly string[]): number {
  const all = texts.map(scaled);
  const scale = Math.max(0, ...all.map((each) => each.scale));
  const digits = all.reduce(
    (sum, each) => sum + each.digits * 10n ** BigInt(scale - each.scale),
    0n,
  );
  return Number(`${String(digits)}e-${String(scale)}`);
}

/** Whether decimal text is below the limit, with no float in between. */
function below(left: string, right: string): boolean {
  const a = scaled(left);
  const b = scaled(right);
  const scale = Math.max(a.scale, b.scale);
  return (
    a.digits * 10n ** BigInt(scale - a.scale) <
    b.digits * 10n ** BigInt(scale - b.scale)
  );
}

/**
 * The value as a number to compare: a JSON number, or a budget's exact decimal
 * text. Text too long for a budget is left to the refusal of its digits.
 */
function decimalOf(value: unknown, exactText: boolean): string | null {
  if (typeof value === "number") return String(value);
  return exactText &&
    typeof value === "string" &&
    value.length <= MAX_BUDGET_DIGITS + 2 &&
    /^-?[0-9]+(\.[0-9]+)?$/u.test(value)
    ? value
    : null;
}

/** A value of another type than the field's is left to Postgres to refuse. */
function limitProblem(field: Field, value: unknown, exactText: boolean) {
  const at = { field: field.name };
  if (field.type === "list") return listProblem(field, value);
  if (field.type === "text" && typeof value === "string") {
    // Code points, as Postgres counts characters.
    const length = Array.from(value).length;
    if (field.max !== undefined && length > field.max)
      return {
        ...at,
        code: "records.field_too_long" as const,
        value: length,
        rule: `at most ${String(field.max)} characters`,
      };
    if (field.min !== undefined && length < field.min)
      return {
        ...at,
        code: "records.field_out_of_range" as const,
        value: length,
        rule: `at least ${String(field.min)} characters`,
        suggestion: "Send a longer text.",
      };
  }
  if (field.type === "number") {
    const given = decimalOf(value, exactText);
    if (
      given !== null &&
      ((field.min !== undefined && below(given, String(field.min))) ||
        (field.max !== undefined && below(String(field.max), given)))
    )
      return {
        ...at,
        code: "records.field_out_of_range" as const,
        value: typeof value === "number" ? value : given,
        rule: [
          field.min === undefined ? null : `at least ${String(field.min)}`,
          field.max === undefined ? null : `at most ${String(field.max)}`,
        ]
          .filter((part) => part !== null)
          .join(" and "),
      };
  }
  if (
    field.type === "choice" &&
    typeof value === "string" &&
    field.options !== undefined &&
    !field.options.includes(value)
  )
    return {
      ...at,
      code: "records.choice_unknown" as const,
      value,
      rule: `one of ${field.options.join(", ")}`,
    };
  return null;
}

/** Whether the action holds a value to less than its record type's field does. */
function narrows(field: Field, type: Field): boolean {
  return (
    (field.max !== undefined &&
      (type.max === undefined || field.max < type.max)) ||
    (field.min !== undefined &&
      (type.min === undefined || field.min > type.min)) ||
    (field.options !== undefined &&
      (type.options?.some((option) => !field.options?.includes(option)) ??
        false))
  );
}

/**
 * Refuses a value outside a limit of the action that Postgres does not check, and
 * a list's value whatever Postgres checks: `within`, a policy and a kept answer
 * read it before Postgres sees it. Else:
 * a max, min or options narrower than the record type's, which `mb check`
 * allows, and a minimum length of text, which Postgres never checks. Every
 * other field stays with Postgres, a connection action's included
 * (action_send_enqueue checks them).
 */
export function checkLimits(
  action: CatalogAction,
  declared: CatalogRecordType | undefined,
  given: Record<string, unknown>,
  exactText: boolean,
): void {
  const types = new Map(declared?.fields.map((field) => [field.name, field]));
  for (const field of action.fields) {
    const type = types.get(field.name);
    const textMinimum = field.type === "text" && field.min !== undefined;
    if (
      field.type !== "list" &&
      !textMinimum &&
      (type === undefined || !narrows(field, type))
    )
      continue;
    const value = given[field.name];
    const problem = limitProblem(field, value, exactText);
    if (problem === null) continue;
    const nearest =
      problem.code === "records.choice_unknown" &&
      typeof problem.value === "string"
        ? (field.options
            ?.map((option) => ({
              option,
              distance: editDistance(problem.value, option),
            }))
            .sort((a, b) => a.distance - b.distance)[0]?.option ?? null)
        : null;
    recordRefusal(action.name, problem, nearest, outOfBounds(action, problem));
  }
}
