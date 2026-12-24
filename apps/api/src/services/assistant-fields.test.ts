import { expect, it } from "vitest";
import { fieldSchema } from "./assistant-fields.js";

type Field = Parameters<typeof fieldSchema>[0];
const field = (given: Partial<Field>) =>
  fieldSchema({ name: "it", required: true, ...given } as Field);

it("takes a choice from the declared ones alone", () => {
  const choice = field({ type: "choice", options: ["DK", "SE"] });
  expect(choice.safeParse("DK").success).toBe(true);
  expect(choice.safeParse("NO").success).toBe(false);
});

it("takes any text for a choice of a read, which the press holds to its answer", () => {
  const choice = field({
    type: "choice",
    options_from: {
      action: "list_lists",
      table: "lists",
      value: "id",
      label: "title",
      row: false,
    },
  });
  expect(choice.safeParse("c1").success).toBe(true);
  expect(choice.safeParse("").success).toBe(false);
  expect(choice.description).toBe("One of the values list_lists gives back.");
});

it("takes several choices as a list, as many as the file says", () => {
  const days = field({
    type: "list",
    options: ["mon", "tue", "wed"],
    max: 2,
  });
  expect(days.safeParse(["mon", "tue"]).success).toBe(true);
  for (const wrong of [[], ["mon", "tue", "wed"], ["sun"], "mon"])
    expect(days.safeParse(wrong).success, String(wrong)).toBe(false);
});

it("says which rows a picked one is from", () => {
  const row = field({ type: "row", of: "customers.customer_id" });
  expect(row.safeParse("c-1").success).toBe(true);
  expect(row.description).toBe("The key of a row, in customers.customer_id.");
});
