import { expect, it } from "vitest";
import { modelDocumentation } from "./model-documentation";

it("splits a description into the parts of the template", () => {
  expect(
    modelDocumentation(
      [
        "One row per invoice. Credit notes are rows of their own.",
        "",
        "**Purpose:** Says what each customer owes.",
        "**How it is worked out:**",
        "1. Take every invoice.",
        "2. Subtract what was paid.",
        "",
        "**Leaves out:** Drafts.",
        "",
        "**Known limits:** No invoice before 2021.",
      ].join("\n"),
    ),
  ).toEqual({
    grain: "One row per invoice. Credit notes are rows of their own.",
    purpose: "Says what each customer owes.",
    how: "1. Take every invoice.\n2. Subtract what was paid.",
    leavesOut: "Drafts.",
    limits: "No invoice before 2021.",
    more: null,
  });
});

it("reads the older template, without what the page shows already", () => {
  const parts = modelDocumentation(
    [
      "### Description",
      "One row per order.",
      "",
      "### Business purpose and context",
      "- **Primary domain**: Sales",
      "- **Business need addressed**: How many orders",
      "",
      "### Data overview",
      "- **Data grain**: One order",
      "",
      "### Key business rules",
      "- **Rules and calculations**: The first order counts as new",
      "- **Edge cases**: Cancelled orders stay in",
      "",
      "### Usage",
      "- **Caveats**: Amounts are in EUR",
    ].join("\n"),
  );
  expect(parts.grain).toBe("One row per order.");
  expect(parts.purpose).toBe("How many orders");
  expect(parts.how).toBe("The first order counts as new");
  expect(parts.limits).toBe("Cancelled orders stay in\n\nAmounts are in EUR");
  expect(parts.more).toContain("**Primary domain**: Sales");
  // The grain is said once, and a heading left with nothing under it goes.
  expect(JSON.stringify(parts)).not.toContain("One order");
  expect(parts.more).not.toContain("Usage");
});

it("keeps text under a name it does not know", () => {
  const parts = modelDocumentation(
    "One row per day.\n\n**Join to:** the orders mart on order_id.",
  );
  expect(parts.grain).toBe("One row per day.");
  expect(parts.more).toBe("**Join to:** the orders mart on order_id.");
});

it("has no parts without a description", () => {
  expect(Object.values(modelDocumentation(null))).toEqual(Array(6).fill(null));
});
