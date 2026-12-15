import { expect, it } from "vitest";
import { refuseOpenFilters } from "./needed-filters.js";
import type { PageFilterDefinition } from "./pages.js";

const customer: PageFilterDefinition = {
  name: "customer",
  kind: "dimension",
  dimension: "orders.customer_name",
  needed: "one",
  choices: { dataset: "sales" },
};
const refusal = (
  filter: PageFilterDefinition,
  search: Record<string, string | string[]>,
): unknown => {
  try {
    refuseOpenFilters([filter], search);
    return null;
  } catch (error) {
    return error;
  }
};

it("says which value a page needs and where to find it", () => {
  expect(refusal(customer, {})).toMatchObject({
    status: 400,
    code: "pages.filter_needed",
    message:
      "This page needs one value of the filter customer before it reads anything.",
    field: "filters.customer",
    value: 0,
    rule: "The page takes one value of customer (orders.customer_name).",
    suggestion:
      'Pass filters: {"customer": ["<value>"]}. For the values, query explore { dimensions { orders.customer_name } } on sales.',
  });
  // Nothing names a dataset the reader may not query.
  expect(refusal({ ...customer, choices: undefined }, {})).toMatchObject({
    suggestion: 'Pass filters: {"customer": ["<value>"]}.',
  });
});

it("refuses several values where the page takes one, and lets a chosen one through", () => {
  expect(refusal(customer, { customer: ["a", "b"] })).toMatchObject({
    value: 2,
  });
  expect(refusal(customer, { customer: ["a"] })).toBeNull();
  expect(refusal(customer, { customer: "a" })).toBeNull();
  expect(
    refusal({ ...customer, needed: "several" }, { customer: ["a", "b"] }),
  ).toBeNull();
});
