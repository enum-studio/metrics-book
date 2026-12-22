import type { Bounds } from "../map-layout";
import { keepsLand } from "./points";

/** What lies over the map's edges, in px, so a place is shown beside it. */
export type Padding = {
  top: number;
  right: number;
  bottom: number;
  left: number;
};

type Point = { lng: number; lat: number };
type Box = [[number, number], [number, number]];

/** The little of a street map that moving it into new room needs. */
export type RoomMap = {
  getContainer: () => { clientWidth: number; clientHeight: number };
  unproject: (point: [number, number]) => Point;
  jumpTo: (options: { center?: Point; padding: Padding }) => unknown;
  fitBounds: (box: Box, options: { duration: number }) => unknown;
  isMoving: () => boolean;
  once: (type: "moveend", listener: () => void) => unknown;
  off: (type: "moveend", listener: () => void) => unknown;
};

export const boxOf = ({ west, south, east, north }: Bounds): Box => [
  [west, south],
  [east, north],
];

/** The land between the paddings, in degrees. */
export function shownBounds(map: RoomMap, padding: Padding): Bounds {
  const { clientWidth: width, clientHeight: height } = map.getContainer();
  const low = map.unproject([padding.left, height - padding.bottom]);
  const high = map.unproject([width - padding.right, padding.top]);
  return { west: low.lng, south: low.lat, east: high.lng, north: high.lat };
}

/** Where the room stands across a move, which may see it change more than once. */
export type RoomState = {
  now: Padding;
  /** The room the running move was set out in, while one runs. */
  from: Padding | null;
  /** The move under way takes the reader back from a place. */
  leaving: boolean;
};

/**
 * Moves the map into new room. A list that rises or lowers keeps the land the
 * map showed, smaller or larger; other room leaves the streets where they are.
 * The map's own padding counts in a fit, so the fit names none of its own.
 * While the map moves it waits, or it would stop the move half way.
 * Returns what undoes a wait, for the next change of room.
 */
export function followRoom(
  map: RoomMap,
  state: RoomState,
  padding: Padding,
): (() => void) | undefined {
  const was = state.now;
  state.now = padding;
  if (map.isMoving()) {
    state.from ??= was;
    const settle = () => {
      const from = state.from ?? was;
      state.from = null;
      // The way back ends on the view it left, in whatever room it has.
      const land =
        !state.leaving && keepsLand(from, state.now)
          ? boxOf(shownBounds(map, from))
          : null;
      map.jumpTo({ padding: state.now });
      if (land !== null) map.fitBounds(land, { duration: 0 });
    };
    map.once("moveend", settle);
    return () => {
      map.off("moveend", settle);
    };
  }
  state.from = null;
  const land =
    was !== padding && keepsLand(was, padding)
      ? boxOf(shownBounds(map, was))
      : null;
  const { clientWidth: width, clientHeight: height } = map.getContainer();
  const { top, right, bottom, left } = padding;
  map.jumpTo({
    center: map.unproject([
      (left + width - right) / 2,
      (top + height - bottom) / 2,
    ]),
    padding,
  });
  if (land !== null) map.fitBounds(land, { duration: 0 });
  return undefined;
}
