import { expect, it } from "vitest";
import { firstSentence } from "./folds";

it("reads a [[key]] as its label, else the key as words", () => {
  const label = (key: string) => (key === "orders" ? "Orders" : undefined);
  expect(firstSentence("See [[orders]] and [[some_key]] today.", label)).toBe(
    "See Orders and Some key today.",
  );
  expect(firstSentence("See [[some_key]].")).toBe("See Some key.");
});

it("strips paired emphasis and backticks, nothing else", () => {
  expect(firstSentence("A **bold**, _soft_ and `code` word.")).toBe(
    "A bold, soft and code word.",
  );
  expect(firstSentence("Keep the snake_case word.")).toBe(
    "Keep the snake_case word.",
  );
  expect(firstSentence("Fires when AOV > 50 and #1 slips.")).toBe(
    "Fires when AOV > 50 and #1 slips.",
  );
});

it("reads a link to a metric as its words", () => {
  expect(
    firstSentence(
      "See [the net](/catalog/metrics/shop/net_sales) today. Then.",
    ),
  ).toBe("See the net today.");
});
