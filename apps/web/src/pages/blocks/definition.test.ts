import { expect, it } from "vitest";
import { figureAbout, tileDefinition } from "./data";
import { metricRef } from "./types";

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

it("names a figure by the page's own label, and says the governed metric and filter it measures", () => {
  const metric = { label: "Net sales", format: null, tags: [] };
  const limited = metricRef({
    ...ref,
    label: "Web sales",
    where: [
      { field: "orders.channel", label: "Channel", values: ["web", "app"] },
      { field: "orders.is_gift", label: "Gift", values: [false] },
    ],
  });
  if (limited === undefined) throw new Error("Expected a figure");
  expect(tileDefinition(metric, limited)).toMatchObject({
    label: "Web sales",
    governed: "Net sales",
  });
  expect(figureAbout("Net sales", limited)).toBe(
    "Net sales. Only where Channel is web or app and Gift is false.",
  );
  expect(
    tileDefinition(metric, { ...ref, heading: "Sales after returns" }),
  ).toMatchObject({ label: "Sales after returns", governed: "Net sales" });
  // A filter the page cannot read never shows the whole metric.
  expect(metricRef({ ...ref, label: "Web sales", where: [] })).toBeUndefined();
  expect(metricRef({ ...ref, breakdown: { by: "a.b" } })).toEqual(ref);
});
