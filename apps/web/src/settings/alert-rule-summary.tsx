import {
  DEFAULT_NUMBER_BRAND,
  formatValue,
  type NumberBrand,
} from "@metrics-book/charts";
import { useQuery } from "@tanstack/react-query";
import { metricQuery } from "../catalog/values/queries";
import { brandQuery } from "../shell/brand";

/** Writes a threshold the way the metric's own numbers are written. */
export type ThresholdFormat = (value: number | string) => string;
/** The brand's plain number format, with separators, before the metric's own is known. */
export const plainThreshold: ThresholdFormat = (value) =>
  threshold(value, null, DEFAULT_NUMBER_BRAND);
/** A whole threshold shows no cents it does not have; others keep the metric's decimals. */
function threshold(
  value: number | string,
  format: string | null,
  brand: NumberBrand,
) {
  return Number.isInteger(Number(value))
    ? formatValue(value, format, {
        ...brand,
        minimumFractionDigits: 0,
        maximumFractionDigits: 0,
      })
    : formatValue(value, format, brand);
}

/**
 * The formatter the KPI tiles use (`formatValue`) with the metric's own format
 * from its catalog entry and the brand's locale and currency. While either is
 * loading or unavailable it writes the brand's plain format, never the raw number.
 */
export function useThresholdFormat(metric: string | null): ThresholdFormat {
  const entry = useQuery({
    ...metricQuery(metric ?? ""),
    enabled: metric !== null,
  });
  const brand = useQuery(brandQuery);
  const format = entry.data?.format;
  const numbers = brand.data ?? DEFAULT_NUMBER_BRAND;
  if (format === undefined || brand.data === undefined)
    return (value) => threshold(value, null, numbers);
  return (value) => threshold(value, format, numbers);
}
