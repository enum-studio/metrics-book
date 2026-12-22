import { expect, it } from "vitest";
import { pointId, type MapPoint } from "../../../charts/map-layout";
import { lift, mixedPoints, mixesOf, placeOf } from "./mix";

const city = (key: string, category: string | null = null): MapPoint => ({
  key,
  label: key,
  latitude: 55,
  longitude: 12,
  category,
  value: 100,
});
const rows = (key: string, parts: Record<string, number | null>) =>
  Object.entries(parts).map(([part, value]) => ({
    place: placeOf(city(key)),
    part,
    value,
  }));

it("says what each place has more of than all places together, whatever its size", () => {
  const mixes = mixesOf([
    ...rows("big", { shoes: 600, shirts: 300 }),
    ...rows("small", { shoes: 10, shirts: 90 }),
  ]);
  const [first, second] = mixes.get(placeOf(city("small"))) ?? [];
  expect(first).toEqual({ name: "shirts", share: 0.9, average: 0.39 });
  expect(second?.name).toBe("shoes");
  expect(lift(first ?? { name: "", share: 0, average: 0 })).toBeCloseTo(0.51);
  expect(mixes.get(placeOf(city("big")))?.[0]?.name).toBe("shoes");
});

it("counts a part below zero as none, and names no part the rows leave empty", () => {
  const mixes = mixesOf([
    ...rows("a", { shoes: 50, shirts: -20, "": 50 }),
    ...rows("b", { shoes: null, shirts: 0 }),
  ]);
  expect(mixes.get(placeOf(city("a")))).toEqual([
    { name: "shirts", share: 0, average: 0 },
    { name: "shoes", share: 0.5, average: 0.5 },
  ]);
  expect(mixes.has(placeOf(city("b")))).toBe(false);
});

it("keeps a point the same point when what stands out colours it", () => {
  const point = city("small", "town");
  const mixes = mixesOf([
    ...rows("small", { shirts: 90, shoes: 10 }),
    ...rows("big", { shirts: 100, shoes: 400 }),
  ]);
  const [mixed] = mixedPoints([point], mixes, pointId);
  expect(mixed?.category).toBe("shirts");
  expect(mixed === undefined ? "" : pointId(mixed)).toBe(pointId(point));
  // Under the least difference it is close to the average, not a finding.
  expect(mixedPoints([point], mixes, pointId, 0.99)[0]).toMatchObject({
    category: null,
    value: null,
  });
  expect(mixedPoints([city("empty")], mixes, pointId)[0]).toMatchObject({
    category: null,
    value: null,
  });
});
