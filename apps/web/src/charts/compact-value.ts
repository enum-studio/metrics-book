import {
  formatDifference,
  formatValue,
  numberFormat,
  type NumberBrand,
} from "@metrics-book/charts";
import { countsUp } from "@metrics-book/charts/page-queries";

/**
 * The significant digits a tick has, so its compact label keeps them all: an
 * axis's ticks are distinct round numbers, and labels rounded to the format's
 * whole units read "4K, 4K, 3K" where the ticks are 4,000, 3,500 and 3,000.
 */
export function significantDigits(value: number): number {
  const mantissa = Math.abs(value).toExponential(14).split("e")[0] ?? "0";
  const digits = mantissa.replace(".", "").replace(/0+$/, "");
  return Math.min(21, Math.max(1, digits.length));
}

/** Below this a value fits a narrow tile in full. */
const COMPACT_FROM = 10_000;

/**
 * A value short enough for a narrow tile, or null when the full one already
 * fits: the form a KPI tile shows, and a line's end label. `digits` are the
 * most fraction digits it keeps, one unless a caller needs two values apart.
 */
export function compactValue(
  value: number,
  format: string | null,
  brand: NumberBrand,
  digits = 1,
) {
  if (Math.abs(value) < COMPACT_FROM) return null;
  const full = formatValue(value, format, brand);
  const compact = formatValue(value, format, {
    ...brand,
    notation: "compact",
    minimumFractionDigits: 0,
    maximumFractionDigits: digits,
  });
  return compact.length < full.length ? compact : null;
}

/**
 * Whether a column of a table, or a pivot's cells, stands short: 9.03M, 678K.
 * Its largest number decides for all of them, so one column has one way of
 * writing. Only an amount or a count does (`countsUp`): a rate, a duration, an
 * average and a price per visit are read for their own digits.
 */
export const shortColumn = (
  tags: readonly string[],
  values: readonly unknown[],
) =>
  countsUp(tags) &&
  values.some((value) => Math.abs(Number(value)) >= COMPACT_FROM);

const GRID_FORM = {
  notation: "compact",
  maximumSignificantDigits: 3,
} as const;

/** Whether the language has a word or letter for a number of this size. */
const hasShortForm = (value: number, locale: string) =>
  numberFormat(locale, GRID_FORM)
    .formatToParts(value)
    .some(({ type }) => type === "compact");

/**
 * A number of a short column at three significant digits, which is what an eye
 * compares down it. Null below 1,000, which is no longer in full, and where
 * the language has no word for the size: German writes 678.190 as 678.000,
 * which is only rounded and reads as exact.
 */
export function gridValue(
  value: number,
  format: string | null,
  options: NumberBrand & Pick<Intl.NumberFormatOptions, "signDisplay">,
  write: typeof formatValue | typeof formatDifference = formatValue,
) {
  return Math.abs(value) < 1000 || !hasShortForm(value, options.locale)
    ? null
    : write(value, format, {
        ...options,
        ...GRID_FORM,
      });
}
