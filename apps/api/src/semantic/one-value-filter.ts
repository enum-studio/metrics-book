import { literalOf } from "../services/filter-literal.js";
import { AQL_LITERAL_MAX_BYTES, wideAqlTexts } from "./aql-literals.js";
import type { QueryTransforms } from "./query-input.js";

const FIELD = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u;
const CONDITION =
  /^([a-z][a-z0-9_]*\.[a-z][a-z0-9_]*) == '((?:[^'\\]|\\.)*)'$/u;
const UNESCAPED: Record<string, string> = { t: "\t" };
// anfra's input takes as many conditions as query-input.ts lets through.
const MAX_CONDITIONS = 100;

/** `field == 'value'`, or null for a value no literal can hold. */
function written(field: string, value: string): string | null {
  // A stored name with a line end in it is not found by a condition: anfra 0.28
  // reads another text there (one-value-filter-names_security_test.ts). Half of
  // a pair is text in a filter's values, and refused in a condition.
  if (/[\n\r]/u.test(value) || !value.isWellFormed()) return null;
  const literal = literalOf(value, "text");
  return literal === null ? null : `${field} == ${literal}`;
}

/**
 * The field and value of a condition `withOneValueConditions` wrote, or
 * undefined. Read back only when writing them again gives exactly its text.
 */
export function oneValueCondition(
  expr: string,
): { field: string; value: string } | undefined {
  const [, field, text] = CONDITION.exec(expr) ?? [];
  if (field === undefined || text === undefined) return undefined;
  const value = text.replace(
    /\\(.)/gu,
    (_, each: string) => UNESCAPED[each] ?? each,
  );
  return written(field, value) === expr ? { field, value } : undefined;
}

/**
 * Whether the gate before anfra (engine.ts admit) refuses the condition. It
 * reads one as AQL: longer than one constant may be, or a name such as "Open
 * space (large)", which holds what looks like a call of `space`. The same
 * value in a filter is data, so it stays there.
 */
const refusedAsAql = (expr: string) =>
  Buffer.byteLength(expr, "utf8") > AQL_LITERAL_MAX_BYTES ||
  wideAqlTexts([{ field: "expr", text: expr }]) !== undefined;

/**
 * The input as anfra is sent it: an `is` filter with one value on a text field
 * becomes the condition `field == 'value'`.
 *
 * Both keep the same rows. For a filter anfra 0.28 and 0.29 write LEFT JOIN all
 * the way to the field, for the condition INNER JOIN, so the warehouse drops
 * the other rows before it joins and adds up instead of after. The first needs
 * about twice the memory (docs/decisions/anfra.md). Several values and every
 * other operator compile to the same joins either way, or are not proved to
 * answer the same, and stay filters.
 *
 * Only for a query no row rule applies to: a rule is a filter too, and its
 * proof reads the joins. Every check, warning and mask reads the caller's own
 * filters, before this.
 */
export function withOneValueConditions(
  input: QueryTransforms | undefined,
  /** Whether a field is declared as text, so its value is only text. */
  textField: (field: string) => boolean,
): QueryTransforms | undefined {
  if (input === undefined) return undefined;
  const filters: QueryTransforms["filters"] = [];
  const conditions = [...input.conditions];
  for (const filter of input.filters) {
    const value =
      "or" in filter ||
      filter.operator !== "is" ||
      filter.modifier !== undefined ||
      filter.aggregation !== undefined ||
      filter.values.length !== 1 ||
      !FIELD.test(filter.field) ||
      !textField(filter.field)
        ? undefined
        : filter.values[0];
    const expr =
      typeof value === "string" && !("or" in filter)
        ? written(filter.field, value)
        : null;
    if (
      expr === null ||
      conditions.length >= MAX_CONDITIONS ||
      refusedAsAql(expr)
    )
      filters.push(filter);
    else conditions.push({ expr });
  }
  return filters.length === input.filters.length
    ? input
    : { ...input, filters, conditions };
}
