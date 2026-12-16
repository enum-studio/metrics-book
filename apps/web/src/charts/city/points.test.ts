import { expect, it } from "vitest";
import type { MapPoint } from "../map-layout";
import {
  heatStrength,
  MOST_PILLS,
  pilledPoints,
  type PointData,
} from "./points";

const VIEW = { west: 0, south: 0, east: 10, north: 10 };
const SIZE = { width: 1000, height: 1000 };
const point = (key: number, longitude: number, value: number): MapPoint => ({
  key: String(key),
  label: `Store ${String(key)}`,
  latitude: 5,
  longitude,
  category: null,
  value,
});
/** Enough points outside the view that not every one may carry its number. */
const AWAY = Array.from({ length: MOST_PILLS }, (_, index) =>
  point(1000 + index, 50 + index / 100, 1),
);

it("gives every point its number while there are few", () => {
  expect(pilledPoints([point(1, 5, 1)], false, VIEW, SIZE)).toBeNull();
});

it("gives one number to each patch of the view, the first in the list's order", () => {
  const points = [
    ...AWAY,
    point(1, 5, 10),
    point(2, 5.0001, 90),
    point(3, 9, 5),
  ];
  const keys = (lowest: boolean) =>
    [...(pilledPoints(points, lowest, VIEW, SIZE) ?? [])].map(
      (id) => (JSON.parse(id) as string[])[0],
    );
  expect(keys(false)).toEqual(["2", "3"]);
  expect(keys(true)).toEqual(["3", "1"]);
});

it("never gives more numbers than the map can hold", () => {
  const wide = { width: 200_000, height: 1000 };
  const points = Array.from({ length: 5000 }, (_, index) =>
    point(index, index / 500, index),
  );
  expect(pilledPoints(points, false, VIEW, wide)?.size).toBe(MOST_PILLS);
});

const heat = (...places: [longitude: number, weight: number][]) =>
  new Map(
    heatStrength({
      type: "FeatureCollection",
      features: places.map(([longitude, weight], id) => ({
        type: "Feature",
        id,
        properties: { weight },
        geometry: { type: "Point", coordinates: [longitude, 38.7] },
      })),
    } satisfies PointData),
  );

it("gives the busiest land the last colour at every zoom", () => {
  const alone = heat([-9.1, 1]);
  // Two places 0.1 degrees apart: one warm spot from afar, two from near.
  const apart = heat([-9.1, 1], [-9, 1]);
  expect(new Set([...alone.values()].map((one) => one.toFixed(4))).size).toBe(
    1,
  );
  expect(apart.get(4)).toBeCloseTo((alone.get(4) ?? 0) / 2, 1);
  expect(apart.get(14)).toBeCloseTo(alone.get(14) ?? 0, 5);
});

it("does not call a map without values busy", () => {
  expect(heat([-9.1, 0]).get(12)).toBe(heat([-9.1, 1]).get(12));
});
