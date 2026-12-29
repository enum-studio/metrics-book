import { isRecord } from "../types";
import {
  fitBounds,
  type Bounds,
  type MapPoint,
} from "../../../charts/map-layout";

/** The address key that keeps the place a page's map shows. */
export { MAP_PLACE } from "@metrics-book/charts/block-view";

/** The picker's choice that shows every point, and the only value of `opens`. */
export const EVERYWHERE = "everywhere";

/** A city or region the reader can pick: the map flies there. */
export type Place = { name: string; bounds: Bounds };

const inside = (point: MapPoint, { west, south, east, north }: Bounds) =>
  point.latitude >= south &&
  point.latitude <= north &&
  point.longitude >= west &&
  point.longitude <= east;

/** About 3 km, the least margin where the map has streets to show. */
const STREET_MARGIN = 0.03;

/**
 * The view of every point. Streets are stored for the listed places alone, so
 * points that all lie in them fill the map, and others keep the land around them.
 */
export const everyPoint = (
  places: readonly Place[],
  points: readonly MapPoint[],
): Bounds | null =>
  fitBounds(
    points,
    points.every((point) => places.some(({ bounds }) => inside(point, bounds)))
      ? STREET_MARGIN
      : undefined,
  );

/** The block's `places`, as the page file names them. */
export const mapPlaces = (inputs: Readonly<Record<string, unknown>>): Place[] =>
  (Array.isArray(inputs.places) ? inputs.places : []).filter(
    (place): place is Place =>
      isRecord(place) &&
      typeof place.name === "string" &&
      isRecord(place.bounds) &&
      ["west", "south", "east", "north"].every(
        (edge) =>
          typeof (place.bounds as Record<string, unknown>)[edge] === "number",
      ),
  );

/**
 * A saved place wins over the opening choice. If filters leave it empty,
 * show the busiest place, or the whole map when the points lie elsewhere.
 */
export function shownPlace(
  places: readonly Place[],
  points: readonly MapPoint[],
  asked: string | undefined,
  opensEverywhere: boolean,
): { counts: number[]; place: Place | undefined } {
  const counts = places.map(
    ({ bounds }) => points.filter((point) => inside(point, bounds)).length,
  );
  const index = places.findIndex(({ name }) => name === asked);
  if (asked === EVERYWHERE || (opensEverywhere && index < 0))
    return { counts, place: undefined };
  const wanted = Math.max(0, index);
  if (points.length === 0 || (counts[wanted] ?? 0) > 0)
    return { counts, place: places[wanted] };
  const most = Math.max(0, ...counts);
  return {
    counts,
    place: most === 0 ? undefined : places[counts.indexOf(most)],
  };
}
