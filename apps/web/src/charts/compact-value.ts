import { formatValue, type NumberBrand } from "@metrics-book/charts";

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
