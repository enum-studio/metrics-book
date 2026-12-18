import { expect, it } from "vitest";
import { placedPoints } from "./data";

const fields = {
  key: "store",
  latitude: "latitude",
  longitude: "longitude",
  value: "visits",
};
const result = {
  fields: ["store", "latitude", "longitude", "visits"],
  records: [
    ["S-1", "38.7", "-9.1", "120"],
    ["S-2", "38.8", "-9.2", "40"],
  ],
};

it("draws a map's points from a masked answer as before, and says it was masked", () => {
  const plain = placedPoints(fields, { result }, result.records);
  expect(plain.masked).toBe(false);
  expect(plain.points.map(({ key, value }) => [key, value])).toEqual([
    ["S-1", 120],
    ["S-2", 40],
  ]);
  // A value under a mask that keeps aggregates still sizes the points: only a
  // heat layer, which weighs places by it, leaves masked places out.
  const rounded = placedPoints(
    fields,
    {
      result,
      masked_fields: [{ field: "visits", mask: "round", tag: "restricted" }],
    },
    result.records,
  );
  expect(rounded.masked).toBe(true);
  expect(rounded.points).toEqual(plain.points);
  expect(rounded.missing).toBe(0);
  // A field the map does not place or weigh is no concern of it.
  expect(
    placedPoints(
      fields,
      {
        result,
        masked_fields: [{ field: "store", mask: "sha256", tag: "pii" }],
      },
      result.records,
    ).masked,
  ).toBe(false);
});
