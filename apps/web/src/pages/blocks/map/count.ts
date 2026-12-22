import { numeric, pointId, type MapPoint } from "../../../charts/map-layout";
import type { MapAnswer } from "./data";

/** What each point rests on by its id, and whether that is too little to read a rate from. */
export type Counts = ReadonlyMap<
  string,
  { value: number | null; few: boolean }
>;

/**
 * The counts of a map's points. Null when the reader sees none, masked or not
 * read, so nothing is held back for a reason nobody can see.
 */
export function countsOf(
  answer: Pick<MapAnswer, "points"> | undefined,
  atLeast: number,
): Counts | null {
  if (answer === undefined) return null;
  const counts = answer.points.map((point) => {
    const value = numeric(point.value) ? point.value : null;
    return [pointId(point), { value, few: (value ?? 0) < atLeast }] as const;
  });
  return counts.every(([, { value }]) => value === null)
    ? null
    : new Map(counts);
}

/**
 * The points as the map may show them. An amount is as small as it looks, but
 * the average or the mix of a handful of orders looks like a finding, so a
 * point that rests on too little keeps its place and loses its value.
 */
export function trustedPoints(
  answer: Pick<MapAnswer, "points" | "amount"> | undefined,
  counts: Counts | null,
): MapPoint[] | undefined {
  if (answer === undefined || answer.amount || counts === null)
    return answer?.points;
  return answer.points.map((point) =>
    counts.get(pointId(point))?.few === true
      ? {
          ...point,
          // The point stays the same one when its category goes.
          id: pointId(point),
          category: null,
          value: null,
        }
      : point,
  );
}
