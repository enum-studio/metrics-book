import { isRecord } from "../types";
import type { Bounds, MapPoint } from "../../../charts/map-layout";

/** The address key that keeps the place a page's map shows. */
export const MAP_PLACE = "map_place";

/** A city or region the reader can pick: the map flies there. */
export type Place = { name: string; bounds: Bounds };

const inside = (point: MapPoint, { west, south, east, north }: Bounds) =>
  point.latitude >= south &&
  point.latitude <= north &&
  point.longitude >= west &&
  point.longitude <= east;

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

/** How many of the points lie in each place. */
export const placeCounts = (
  places: readonly Place[],
  points: readonly MapPoint[],
): number[] =>
  places.map(
    ({ bounds }) => points.filter((point) => inside(point, bounds)).length,
  );

/**
 * Where the map stands: the place asked for, else the first. When the filters
 * leave that one empty, it is the place that holds the most points.
 */
export function shownPlace(
  places: readonly Place[],
  counts: readonly number[],
  asked: string | undefined,
): Place | undefined {
  const wanted = Math.max(
    0,
    places.findIndex(({ name }) => name === asked),
  );
  if ((counts[wanted] ?? 0) > 0) return places[wanted];
  const most = Math.max(0, ...counts);
  return places[most === 0 ? wanted : counts.indexOf(most)];
}

/** A point's id: two points can share a key where a row splits by place or category. */
export const pointId = ({ key, latitude, longitude, category }: MapPoint) =>
  JSON.stringify([key, latitude, longitude, category]);
