import {
  formatDifference,
  formatValue,
  type NumberBrand,
} from "@metrics-book/charts";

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
 * A number of a table or pivot at three significant digits, which is what an
 * eye compares down a column: 9.03M, 678K. Null below 10,000, and where the
 * full one is no longer.
 */
export function gridValue(
  value: number,
  format: string | null,
  options: NumberBrand & Pick<Intl.NumberFormatOptions, "signDisplay">,
  write: typeof formatValue | typeof formatDifference = formatValue,
) {
  if (Math.abs(value) < COMPACT_FROM) return null;
  const short = write(value, format, {
    ...options,
    notation: "compact",
    maximumSignificantDigits: 3,
  });
  return short.length < write(value, format, options).length ? short : null;
}
