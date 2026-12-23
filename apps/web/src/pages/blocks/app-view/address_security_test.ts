/** The address a view opens at: what names the page leaves encoded, and only where the view asks for it (D17). */
import { expect, it } from "vitest";
import { viewAddress } from "./data";

const FILTERS = {
  range: { start: "2026-12-01", end: "2026-12-23" },
  dimensions: { category: ["mugs", "a&b=c d"], country: [] },
};
const PAGE_OF = (value: string, dimension = "products.product_sku") => ({
  name: "product",
  dimension,
  value,
});
const KEYED = {
  path: "/views/timeline?sku={key}",
  entity: "products.product_sku",
};

it("writes the key and the taken filters percent-encoded", () => {
  expect(
    viewAddress(
      { ...KEYED, takes: ["period", "category", "country"] },
      PAGE_OF("A/1 &x='#"),
      FILTERS,
    ),
  ).toBe(
    "/views/timeline?sku=A%2F1%20%26x%3D%27%23&period_from=2026-12-01&period_to=2026-12-23&category=mugs&category=a%26b%3Dc%20d",
  );
});

it("sends nothing it was not asked to take", () => {
  expect(viewAddress({ path: "/views/open" }, PAGE_OF("A-1"), FILTERS)).toBe(
    "/views/open",
  );
  expect(
    viewAddress(
      { path: "/views/open", takes: ["country", "constructor"] },
      null,
      FILTERS,
    ),
  ).toBe("/views/open");
});

it.each([
  ["no page entity", null],
  ["another dimension's page", PAGE_OF("A-1", "partners.partner_name")],
  ["no key", PAGE_OF("")],
  ["half a character", PAGE_OF("\ud800")],
])("puts no key in the address on %s", (_name, parameter) => {
  expect(viewAddress(KEYED, parameter, FILTERS)).toBeNull();
});

it("refuses a key that would leave the app, and an address too long to open", () => {
  const inPath = { path: "/views/{key}/lines", entity: KEYED.entity };
  expect(viewAddress(inPath, PAGE_OF("A-1"), FILTERS)).toBe("/views/A-1/lines");
  for (const key of ["..", ".", "a/../../b", "%2e%2e"])
    expect(viewAddress(inPath, PAGE_OF(key), FILTERS)).not.toBe(
      `/views/${key}/lines`,
    );
  expect(viewAddress(inPath, PAGE_OF(".."), FILTERS)).toBeNull();
  expect(viewAddress(KEYED, PAGE_OF("x".repeat(3000)), FILTERS)).toBeNull();
});
