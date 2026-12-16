import { expect, it } from "vitest";
import { readableValueNames } from "./value-names.js";

const names = { gift_card: "Gifts & Cards" };
const pages = {
  value_names: [
    { field: "products.category", datasets: ["sales", "returns"], names },
    { field: "channels.channel", datasets: ["sales"], key: true as const },
  ],
};
const rules = (...ruled: string[]) => ({
  rowRules: (dataset: string) =>
    ruled.includes(dataset)
      ? [{ field: "countries.country", attribute: "country" }]
      : [],
});

it("sends a field's names to a reader who may query a dataset that holds it", () => {
  expect(readableValueNames(pages, rules(), new Set(["sales"]))).toEqual({
    "products.category": { names },
    "channels.channel": { key: true },
  });
  expect(readableValueNames(pages, rules(), new Set(["stock"]))).toEqual({});
});

it("keeps the names when row rules may hide one of the values", () => {
  expect(readableValueNames(pages, rules("sales"), new Set(["sales"]))).toEqual(
    { "channels.channel": { key: true } },
  );
  // Another dataset shows every value of the field, but only to its readers.
  expect(
    readableValueNames(pages, rules("sales"), new Set(["sales", "returns"])),
  ).toHaveProperty(["products.category", "names"], names);
});
