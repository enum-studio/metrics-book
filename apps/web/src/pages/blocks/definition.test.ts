import { expect, it } from "vitest";
import { tileDefinition } from "./data";

const ref = { dataset: "shop", metric: "net_sales" };

it("draws a tile from a page descriptor's tags: its direction and a north-star hero", () => {
  expect(
    tileDefinition(
      {
        label: "Net sales",
        format: "#,##0",
        tags: ["direction:higher_is_better", "tier:north_star"],
      },
      ref,
    ),
  ).toEqual({
    label: "Net sales",
    format: "#,##0",
    direction: "higher",
    hero: true,
    tags: ["direction:higher_is_better", "tier:north_star"],
  });
  expect(
    tileDefinition(
      { label: null, format: null, tags: ["direction:lower_is_better"] },
      ref,
    ),
  ).toMatchObject({ label: "net_sales", direction: "lower", hero: false });
});
