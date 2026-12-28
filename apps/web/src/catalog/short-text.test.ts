import { expect, it } from "vitest";
import type { Tree } from "../api/catalog";
import { shortText, treeLabels } from "./short-text";

const names: Record<string, string> = { orders_sold: "Number of orders sold" };
const named = (key: string) => names[key];

it("reads a metric link as the metric's name, and leaves other text alone", () => {
  expect(shortText("Every sale in [[orders_sold]] except gifts.", named)).toBe(
    "Every sale in Number of orders sold except gifts.",
  );
  expect(shortText("Sum of [[net_sales]] and [1] more.")).toBe(
    "Sum of Net sales and [1] more.",
  );
});

it("reads a link a list's cut left open", () => {
  expect(shortText("Every sale in [[orders_sold", named)).toBe(
    "Every sale in Number of orders sold",
  );
  expect(shortText("Every sale in [[orders_sold]", named)).toBe(
    "Every sale in Number of orders sold",
  );
});

it("names a link by its key or by its dataset and key", () => {
  const tree = {
    domains: [
      {
        name: null,
        metrics: [
          { name: "net_sales", dataset: "sales", label: "Net revenue" },
        ],
      },
    ],
  } as unknown as Tree;
  expect(
    shortText("[[net_sales]] and [[sales.net_sales]].", treeLabels(tree)),
  ).toBe("Net revenue and Net revenue.");
});

it("reads a link to a metric as its words, whole or cut", () => {
  const text = "Less [the net](/catalog/metrics/sales/net_sales) by day.";
  expect(shortText(text, named)).toBe("Less the net by day.");
  expect(shortText(text.slice(0, 40), named)).toBe("Less the net");
  expect(shortText(text.slice(0, 11), named)).toBe("Less the n");
});
