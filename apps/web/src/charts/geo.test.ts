import { describe, expect, it } from "vitest";
import { BASEMAP, echarts } from "./geo";

type Ring = [number, number][];
type Feature = {
  properties: { name: string };
  geometry: { type: string; coordinates: Ring[][] };
};

const countries = (): Feature[] => {
  const map = echarts.getMap(BASEMAP) as unknown as {
    geoJSON: { features: Feature[] };
  };
  return map.geoJSON.features;
};

const rings = (feature: Feature) =>
  feature.geometry.coordinates.flatMap((polygon) => polygon);

const named = (name: string): Feature => {
  const found = countries().find((each) => each.properties.name === name);
  if (found === undefined) throw new Error(`${name} is not in the basemap`);
  return found;
};

describe("the registered basemap", () => {
  it("keeps every hole inside the piece it was cut into", () => {
    const inside = (ring: Ring, [x, y]: [number, number]) => {
      let within = false;
      ring.forEach(([x1, y1], index) => {
        const [x0, y0] = ring[(index + ring.length - 1) % ring.length] ?? [
          x1,
          y1,
        ];
        if (y1 > y !== y0 > y && x < ((x0 - x1) * (y - y1)) / (y0 - y1) + x1)
          within = !within;
      });
      return within;
    };
    for (const feature of countries()) {
      for (const [outer, ...holes] of feature.geometry.coordinates) {
        for (const hole of holes) {
          expect(
            outer !== undefined && hole.some((vertex) => inside(outer, vertex)),
            feature.properties.name,
          ).toBe(true);
        }
      }
    }
  });

  it("has no ring with two neighbouring points more than 180 degrees of longitude apart", () => {
    for (const feature of countries()) {
      for (const ring of rings(feature)) {
        ring.slice(1).forEach(([longitude], index) => {
          const before = ring[index];
          expect(
            Math.abs(longitude - (before?.[0] ?? longitude)),
            feature.properties.name,
          ).toBeLessThanOrEqual(180);
        });
      }
    }
  });

  it("keeps the parts of Russia, Fiji and Antarctica on both sides of the antimeridian", () => {
    for (const name of ["Russia", "Fiji", "Antarctica"]) {
      const longitudes = rings(named(name)).flatMap((ring) =>
        ring.map(([longitude]) => longitude),
      );
      expect(Math.min(...longitudes), name).toBeLessThan(-170);
      expect(Math.max(...longitudes), name).toBeGreaterThan(170);
    }
  });

  it("draws no ring of Russia along the far north wider than the country", () => {
    for (const ring of rings(named("Russia"))) {
      const north = ring.filter(([, latitude]) => latitude > 66);
      if (north.length === 0) continue;
      const longitudes = north.map(([longitude]) => longitude);
      expect(Math.max(...longitudes) - Math.min(...longitudes)).toBeLessThan(
        180,
      );
    }
  });
});
