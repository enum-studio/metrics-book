import { expect, it } from "vitest";
import { pointId, type MapPoint } from "../../../charts/map-layout";
import { countsOf, trustedPoints } from "./count";
import { amountOf } from "./data";

const city = (key: string, value: MapPoint["value"]): MapPoint => ({
  key,
  label: key,
  latitude: 55,
  longitude: 12,
  category: "shoes",
  value,
});

it("holds back an average that rests on too little, and never an amount", () => {
  const points = [city("big", 180), city("small", 900)];
  const counts = countsOf({ points: [city("big", 30), city("small", 29)] }, 30);
  const [big, small] = trustedPoints({ points, amount: false }, counts) ?? [];
  expect(big).toBe(points[0]);
  expect(small).toMatchObject({ value: null, category: null });
  // It is still the same point on the map, so an open one stays open.
  expect(small === undefined ? "" : pointId(small)).toBe(
    pointId(city("small", 900)),
  );
  expect(trustedPoints({ points, amount: true }, counts)).toBe(points);
});

it("holds nothing back when the reader sees no counts", () => {
  const points = [city("small", 900)];
  expect(countsOf(undefined, 30)).toBeNull();
  const masked = countsOf({ points: [city("small", "h_0123")] }, 30);
  expect(masked).toBeNull();
  expect(trustedPoints({ points, amount: false }, masked)).toBe(points);
});

it("takes a sum, a count and a balance for amounts, and no rate, average or median", () => {
  const is = (tag: string, format = "#,##0") =>
    amountOf({ format, tags: ["unit:count", `rollup:${tag}`] });
  expect(["sum", "distinct", "first", "last"].map((tag) => is(tag))).toEqual([
    true,
    true,
    true,
    true,
  ]);
  expect(["ratio", "average", "median"].map((tag) => is(tag))).toEqual([
    false,
    false,
    false,
  ]);
  expect(is("last", "0.0%")).toBe(false);
});
