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
  const key = String(inputs.points);
  const label = String(inputs.label ?? inputs.points);
  const category = String(inputs.category);
  return useMemo(
    () =>
      (points ?? []).map((point) => ({
        ...point,
        // A point without a name shows its key, which is named as a key.
        label: nameOf(point.label, point.label === point.key ? key : label),
        ...(point.category !== null && {
          categoryName: nameOf(point.category, category),
        }),
      })),
    [points, nameOf, key, label, category],
  );
}
