import { useMemo } from "react";
import type { MapPoint } from "../../../charts/map-layout";
import { usePageNameOf } from "../../value-names";

/**
 * The points with their label and category as a person reads them. The key and
 * the stored category stay: they colour, filter, link and find a point.
 */
export function useNamedPoints(
  points: readonly MapPoint[] | undefined,
  inputs: Readonly<Record<string, unknown>>,
): readonly MapPoint[] {
  const nameOf = usePageNameOf();
  const label = String(inputs.label ?? inputs.points);
  const category = String(inputs.category);
  return useMemo(
    () =>
      (points ?? []).map((point) => ({
        ...point,
        label: nameOf(point.label, label),
        ...(point.category !== null && {
          categoryName: nameOf(point.category, category),
        }),
      })),
    [points, nameOf, label, category],
  );
}
