import {
  formatValue,
  sentence,
  spelled,
  type NumberBrand,
} from "@metrics-book/charts";

export { sentence, spelled };

/**
 * A table, a field or table.field in words. The layer prefix goes because the
 * screen says the layer: fct_orders_base__order_lines is "Orders base: order lines".
 */
export const readable = (name: string): string => {
  const dot = name.lastIndexOf(".");
  if (dot >= 0)
    return `${readable(name.slice(0, dot))} · ${sentence(name.slice(dot + 1))}`;
  const [first = "", ...rest] = name
    .replace(/^(?:stg|int|fct|dim)_/u, "")
    .split("__");
  return [sentence(first), ...rest.map(spelled)].join(": ");
};

/** The first letters of a name's first two words: "Polo & Riding Club" is "PR". */
export const initials = (name: string): string =>
  name
    .split(/\s+/u)
    .flatMap((word) => /[\p{L}\p{N}]/u.exec(word)?.[0] ?? [])
    .slice(0, 2)
    .join("")
    .toUpperCase();

/** What a reader chose on a block, as its name follows "by": a step (week), or a split's field (orders.sales_channel is "sales channel"). */
export const choiceWords = (choice: string): string =>
  spelled(choice.split(".").at(-1) ?? choice);

type NamedMetric = { label: string | null; short_name?: string };

/** A metric on a tile, a chart or a heading: its short name, else its full one. */
export const shownName = (metric: NamedMetric, key: string) =>
  metric.short_name ?? metric.label ?? sentence(key);

const FIELD_TYPES: Readonly<Record<string, string>> = {
  truefalse: "Yes/no",
  boolean: "Yes/no",
  string: "Text",
  datetime: "Date and time",
};

/** A field's type as the warehouse and AML spell it, in everyday words. */
export const fieldType = (type: string) => FIELD_TYPES[type] ?? sentence(type);

/** A cell or field value as text: a plain value as String() writes it, an object as JSON. */
export const valueText = (value: unknown): string =>
  value !== null && typeof value === "object"
    ? JSON.stringify(value)
    : String(value);

/** A difference between two shares, in points: 0.032 reads "+3.2 points". */
export const pointsText = (points: number, brand: NumberBrand, decimals = 1) =>
  `${points > 0 ? "+" : points < 0 ? "−" : ""}${formatValue(Math.abs(points) * 100, decimals === 0 ? "0" : `0.${"0".repeat(decimals)}`, brand)} points`;
