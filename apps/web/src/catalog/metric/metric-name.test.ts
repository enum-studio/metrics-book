import { expect, it } from "vitest";
import { firstSentence } from "./metric-name";

it("says one whole sentence, and stops a cut one at a word", () => {
  expect(firstSentence(" Sales after returns. Excludes tax. ")).toBe(
    "Sales after returns.",
  );
  expect(firstSentence("Sales at 2.5 times cost")).toBe(
    "Sales at 2.5 times cost",
  );
  // The list cuts at 240 characters, here inside a word.
  const cut = "sales and returns ".repeat(20).slice(0, 240);
  expect(firstSentence(cut)).toMatch(/ (?:sales|and|returns)…$/u);
  expect(firstSentence("")).toBe("");
});
