import { expect, it } from "vitest";
import type { MapPoint } from "../map-layout";
import { cityColours, readCityRoles } from "./colours";
import {
  heatFeatures,
  heatLayer,
  HEAT_POINTS,
  heatSource,
  heatStrength,
  keepsLand,
  pointSource,
  MOST_PILLS,
  pilledPoints,
  pointFeatures,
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

it("weighs each heat place against the heaviest, and leaves out one without a number", () => {
  const data = heatFeatures([
    point(1, 1, 100),
    { ...point(3, 3, 0), value: null },
    point(2, 2, 25),
    point(4, 4, 0),
  ]);
  expect(data.features.map(({ properties }) => properties.weight)).toEqual([
    1, 0.5,
  ]);
  expect(data.features[1]?.geometry.coordinates).toEqual([2, 5]);
  // Gathered a few px apart as the heatmap view's points are.
  expect(heatSource(data)).toMatchObject({ type: "geojson", cluster: true });
});

it("draws a heat layer from its own source, fainter under the points", () => {
  const colours = cityColours(readCityRoles(false));
  const under = heatLayer("heat-under", HEAT_POINTS, colours, [], 0.72);
  expect(under).toMatchObject({
    id: "heat-under",
    type: "heatmap",
    source: HEAT_POINTS,
    paint: { "heatmap-opacity": 0.72 },
  });
  expect(heatLayer("heat", "points", colours, [])).toMatchObject({
    paint: { "heatmap-opacity": 0.82 },
  });
});

type Place = readonly [longitude: number, latitude: number, weight: number];
const strengthOf = (places: readonly Place[]) =>
  new Map(
    heatStrength({
      type: "FeatureCollection",
      features: places.map(([longitude, latitude, weight], id) => ({
        type: "Feature",
        id,
        properties: { weight },
        geometry: { type: "Point", coordinates: [longitude, latitude] },
      })),
    } satisfies PointData),
  );

/** The most heat MapLibre's shader makes of the points, where 1 is the last colour. */
function hottest(places: readonly Place[], zoom: number, radius: number) {
  const strength = strengthOf(places).get(zoom) ?? Number.NaN;
  const world = 512 * 2 ** zoom;
  const px = places.map(([longitude, latitude, weight]) => ({
    x: (longitude / 360) * world,
    y:
      (-Math.asinh(Math.tan((latitude * Math.PI) / 180)) / (2 * Math.PI)) *
      world,
    weight,
  }));
  return Math.max(
    ...px.map((middle) =>
      px.reduce(
        (sum, { x, y, weight }) =>
          sum +
          weight *
            strength *
            0.3989 *
            Math.exp(
              -4.5 *
                (((x - middle.x) ** 2 + (y - middle.y) ** 2) / radius ** 2),
            ),
        0,
      ),
    ),
  );
}

/** A wide grid of equal places, and after them as many again in one street. */
const CITY: Place[] = Array.from({ length: 225 }, (_, index) => [
  -9.3 + (index % 15) / 50,
  38.6 + Math.floor(index / 15) / 50,
  1,
]);
const STREET: Place[] = CITY.map((_, index) => [
  -9.14 + index / 1_000_000,
  38.71,
  0.2,
]);

// Each zoom with the radius the layer draws a point at there.
it.each([
  [8, 18],
  [11, 36],
  [13, 64],
  [16, 130],
  [18, 130],
])("gives the busiest land the last colour at zoom %i", (zoom, radius) => {
  expect(hottest([[-9.1, 38.7, 1]], zoom, radius)).toBeCloseTo(1, 2);
  for (const places of [CITY, [...CITY, ...STREET]]) {
    const found = hottest(places, zoom, radius);
    expect(found).toBeGreaterThan(0.85);
    expect(found).toBeLessThan(1.2);
  }
});

it("does not call a map without values busy", () => {
  expect(strengthOf([[-9.1, 38.7, 0]]).get(12)).toBe(
    strengthOf([[-9.1, 38.7, 1]]).get(12),
  );
});

it("is not thrown off by a place at a pole", () => {
  expect(strengthOf([...CITY, [0, -90, 0]])).toEqual(strengthOf(CITY));
});

it("draws points beside each other as one at every zoom the map reaches", () => {
  const source = pointSource(
    { type: "FeatureCollection", features: [] },
    "heatmap",
  );
  expect(source.cluster).toBe(true);
  expect(source.clusterMaxZoom).toBeGreaterThanOrEqual(18);
  expect(source.maxzoom).toBeGreaterThan(source.clusterMaxZoom ?? 0);
});

/** The disc in each point's pill: its pictogram and its radius in px. */
const discs = (points: readonly MapPoint[], sized: boolean) => {
  const roles = readCityRoles(false);
  return pointFeatures(points, {
    roles,
    colours: cityColours(roles),
    categories: new Map([["gym", "#336699"]]),
    text: String,
    sized,
    numberFont: "sans-serif",
  }).features.map(({ properties: { pill } }) => {
    const parts = JSON.parse(String(pill)) as string[];
    return [parts[1], Number(parts.at(-1))];
  });
};

it("reads an amount from the size of its disc, and nothing else from it", () => {
  const places = [point(1, 1, 400), point(2, 2, 100), point(3, 3, 1)];
  // A quarter of the amount has a quarter of the area; the least stays in sight.
  expect(discs(places, true)).toEqual([
    ["", 10],
    ["", 5],
    ["", 3],
  ]);
  expect(new Set(discs(places, false).map(([, radius]) => radius)).size).toBe(
    1,
  );
  expect(discs([{ ...point(4, 4, 1), value: null }], true)).toEqual([["", 3]]);
});

it("fills the disc with the pictogram of a point's type", () => {
  const [disc] = discs([{ ...point(1, 1, 5), category: "gym" }], true);
  expect(disc?.[0]).not.toBe("");
  expect(disc?.[1]).toBe(10);
});

it("keeps the land in view under a list that rises, and the streets beside one that folds", () => {
  const room = { top: 60, right: 64, bottom: 110, left: 20 };
  expect(keepsLand(room, { ...room, bottom: 430 })).toBe(true);
  expect(keepsLand({ ...room, bottom: 430 }, room)).toBe(true);
  expect(keepsLand(room, { ...room, left: 424 })).toBe(false);
  expect(keepsLand(room, { ...room, top: 110 })).toBe(false);
});
