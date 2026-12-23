import {
  formatDifference,
  formatValue,
  numberFormat,
  type NumberBrand,
} from "@metrics-book/charts";
import { countsUp } from "@metrics-book/charts/page-queries";

/** From this a column of amounts or counts stands short. */
const SHORT_FROM = 10_000;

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
  values.some((value) => Math.abs(Number(value)) >= SHORT_FROM);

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
