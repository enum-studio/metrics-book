import type { BudgetItem } from "./record-store.js";
import { ServiceError } from "./service-error.js";

// Transport bound for the records' decimal(38, scale). PostgreSQL still decides
// the record's declared scale and range.
export const MAX_BUDGET_DIGITS = 38;

export function checkBudgetValue(value: unknown, field = "value"): void {
  if (typeof value !== "string")
    throw new ServiceError(
      400,
      "records.field_type",
      "Send the budget as exact decimal text.",
      undefined,
      {
        field,
        value: typeof value,
        rule: "an exact decimal string, never a JSON number",
        suggestion: 'Send fields.value as a string, such as "120000.25".',
      },
    );
  const digits = value.replace(/[^0-9]/gu, "").length;
  if (digits > MAX_BUDGET_DIGITS)
    throw new ServiceError(
      400,
      "records.field_out_of_range",
      "The budget exceeds the decimal digit limit.",
      undefined,
      {
        field,
        value: digits,
        rule: `at most ${String(MAX_BUDGET_DIGITS)} digits across the integer and fraction`,
        suggestion:
          "Use at most 38 digits; remove unnecessary leading or trailing zeros.",
      },
    );
}

/** Request-local checks happen before any catalog read, transaction or lock. */
export function checkBudgetItems(items: readonly BudgetItem[]): void {
  const targets = new Map<string, number>();
  for (const [index, item] of items.entries()) {
    checkBudgetValue(item.fields.value, `items[${String(index)}].value`);
    const key = JSON.stringify([
      item.attach_metric,
      item.attach_grain,
      item.attach_from,
      Object.entries(item.narrow ?? {}).sort(([left], [right]) =>
        left.localeCompare(right),
      ),
    ]);
    const previous = targets.get(key);
    if (previous !== undefined)
      throw new ServiceError(
        400,
        "actions.batch_duplicate",
        "Two items identify the same budget target.",
        undefined,
        {
          field: `items[${String(index)}]`,
          value: index,
          rule: `items[${String(previous)}] and items[${String(index)}] must identify different metric periods or split values`,
          suggestion: `Remove either items[${String(previous)}] or items[${String(index)}], or choose a different period or split value.`,
        },
      );
    targets.set(key, index);
  }
}
