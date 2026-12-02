import { describe, expect, it } from "vitest";
import { byCategory, haystack, letter, matches } from "./integrations";

describe("the integrations filter", () => {
  const shopify = {
    group: "sources",
    text: haystack(
      "Shopify",
      "Commerce and payments",
      "Orders from Shopify.",
      "via dlt",
      "sources",
    ),
  };

  it("shows every card under All with no query", () => {
    expect(matches(shopify, "all", "")).toBe(true);
    expect(matches(shopify, "all", "   ")).toBe(true);
  });

  it("keeps a card only in its own group", () => {
    expect(matches(shopify, "sources", "")).toBe(true);
    expect(matches(shopify, "warehouses", "")).toBe(false);
  });

  it("needs every word of the query, in any case and with accents folded", () => {
    expect(matches(shopify, "all", "SHOPIFY orders")).toBe(true);
    expect(matches(shopify, "all", "commérce")).toBe(true);
    expect(matches(shopify, "all", "shopify postgres")).toBe(false);
  });

  it("letters a tile by the name's first letter", () => {
    expect(letter("30+ SQL databases")).toBe("S");
    expect(letter("dbt Core")).toBe("D");
  });

  it("groups by category in first-seen order", () => {
    const items = [
      { category: "b", id: 1 },
      { category: "a", id: 2 },
      { category: "b", id: 3 },
    ];
    expect(
      byCategory(items).map(([category, list]) => [
        category,
        list.map((item) => item.id),
      ]),
    ).toEqual([
      ["b", [1, 3]],
      ["a", [2]],
    ]);
  });
});
