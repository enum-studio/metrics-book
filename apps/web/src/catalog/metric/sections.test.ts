import { expect, it } from "vitest";
import {
  checkFirst,
  completeness,
  pointsOf,
  type SectionMetric,
} from "./sections";

const metric: SectionMetric = {
  definition: "A sale.",
  question: "How much did we sell?",
  formula: "Sales less refunds.",
  documentation: {},
};
const moving = (text: string): SectionMetric => ({
  ...metric,
  documentation: { "When it moves": text },
});

it("reads what to check first without the lines about one metric", () => {
  expect(
    checkFirst(
      moving(
        "Check [[orders]] first: then the price.\n- [[orders]]: same way, more of them\n* [[price]]: same way, dearer\n[[refunds]]: opposite way, taken off",
      ),
    ),
  ).toBe("Check [[orders]] first: then the price.");
  expect(
    checkFirst(moving("- [[orders]]: same way, more of them")),
  ).toBeUndefined();
  expect(checkFirst(metric)).toBeUndefined();
});

it("reads a list as points, each with its first sentence marked", () => {
  expect(
    pointsOf("- Refunds land late. They follow.\n- Gift cards count"),
  ).toEqual(["**Refunds land late.** They follow.", "Gift cards count"]);
});

it("reads plain text as one point", () => {
  expect(pointsOf("Refunds are not taken off.")).toEqual([
    "**Refunds are not taken off.**",
  ]);
});

it("keeps a continued line with its point", () => {
  expect(pointsOf("- Refunds land late\n  by weeks\n- Gift cards")).toEqual([
    "Refunds land late\nby weeks",
    "Gift cards",
  ]);
});

it("marks no sentence where the writer marked one or it is long", () => {
  const long = `${"word ".repeat(20)}end.`;
  expect(pointsOf(`- **Late** refunds.\n- ${long}`)).toEqual([
    "**Late** refunds.",
    long,
  ]);
});

it("counts nine sections and never asks for Left out or Short name", () => {
  const empty = completeness({
    definition: null,
    question: null,
    formula: null,
    documentation: {},
  });
  expect(empty.sections.map((section) => section.name)).toEqual([
    "Definition",
    "Question",
    "Formula",
    "Decision",
    "Watch out",
    "Use instead",
    "When it moves",
    "Also called",
    "Read it by",
  ]);
  expect(empty.written).toBe(0);
  const written = completeness({
    ...metric,
    documentation: {
      Decision: "What to stock.",
      "Watch out": "Refunds land late.",
      "Use instead": "- [[orders]]: how many",
      "When it moves": "- [[orders]]: same way, more of them",
      "Also called": "Revenue",
      "Read it by": "country",
    },
  });
  // Lines about one metric alone are read as data: none here, so not written.
  expect(written.missing.map((section) => section.name)).toEqual([
    "When it moves",
  ]);
  expect(
    completeness({
      ...metric,
      moves_with: [
        {
          metric: "orders",
          dataset: "shop",
          label: "Orders",
          importance: "high",
          direction: "same way",
          reason: "more of them",
        },
      ],
    }).sections.find((section) => section.name === "When it moves")?.written,
  ).toBe(true);
});

it("leaves out the lines about one metric in either form of link", () => {
  const link = (words: string) => `[${words}](/catalog/metrics/shop/orders)`;
  expect(
    checkFirst(
      moving(
        `Check ${link("how many")} first: then the price.\n- ${link("orders")}: same way, more of them\n${link("orders")}: same way\n- [[price]]: same way, dearer`,
      ),
    ),
  ).toBe(`Check ${link("how many")} first: then the price.`);
  // A term's link starts a line of its own words.
  const term = "- [churn](/catalog/terms/term:churn): read it first";
  expect(checkFirst(moving(term))).toBe(term);
});

it("marks no sentence that would end inside a link's words", () => {
  const link = "[sales excl. VAT](/catalog/metrics/shop/orders)";
  expect(
    pointsOf(`- Compare ${link} by day.\n- Read ${link}. Then stop.`),
  ).toEqual([`Compare ${link} by day.`, `Read ${link}. Then stop.`]);
});
