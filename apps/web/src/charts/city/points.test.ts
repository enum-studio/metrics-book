import { expect, it } from "vitest";
import type { MapPoint } from "../map-layout";
import { MOST_PILLS, pilledPoints } from "./points";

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
