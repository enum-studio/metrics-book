import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { blockOf, type Selection } from "./build.js";
import { type ListMetric, metricKey } from "./list.js";
import { pageBlock } from "./page-block.js";

const country = {
  field: "orders.country",
  label: "Country",
  breakdown: "country",
  type: "text",
};
const metric = (name: string, label: string): ListMetric => ({
  dataset: "sales",
  name,
  label,
  shortName: null,
  alsoCalled: [],
  definition: "",
  splits: [
    country,
    { field: "orders.new", label: "New", breakdown: "new", type: "truefalse" },
    { field: "orders.channel", label: "Channel" },
  ],
});
const metrics = new Map(
  [
    metric("net", "Net sales"),
    metric("margin", "Gross margin rate after returns"),
  ].map((each) => [metricKey(each), each]),
);
const written = (selection: Partial<Selection>) => {
  const whole: Selection = {
    kind: "table",
    metrics: ["sales.net"],
    rows: null,
    columns: null,
    values: [],
    ...selection,
  };
  const built = blockOf(whole, metrics, {
    values: () => undefined,
    filterable: new Set(["orders.country"]),
  });
  if (built === null) throw new Error("no block holds it");
  const yaml = pageBlock(built.block, built.selection, metrics);
  return yaml === null ? null : (parse(yaml) as unknown);
};

describe("a new block as a page file writes it", () => {
  it("names each metric with its dataset, and leaves out a title too long for one", () => {
    expect(written({ rows: "orders.channel" })).toEqual([
      {
        table: {
          title: "Net sales by Channel",
          rows: "orders.channel",
          columns: [{ metric: "sales.net" }],
        },
      },
    ]);
    expect(
      written({ metrics: ["sales.net", "sales.margin"], rows: "orders.new" }),
    ).toEqual([
      {
        table: {
          rows: "orders.new",
          columns: [{ metric: "sales.net" }, { metric: "sales.margin" }],
        },
      },
    ]);
  });

  it("limits a figure by the breakdown's name, with a value of the field's type", () => {
    const values = [
      { field: "orders.country", label: "Country", values: ["NO", "DK"] },
      { field: "orders.new", label: "New", values: ["true"] },
    ];
    expect(written({ kind: "kpi_tiles", values })).toEqual([
      {
        kpi_tiles: {
          title: "Net sales",
          metrics: [
            {
              metric: "sales.net",
              where: { country: ["NO", "DK"], new: true },
              label: "Net sales, NO, DK, true",
            },
          ],
        },
      },
    ]);
  });

  it("is not offered where a page file cannot say the limit", () => {
    const by = (field: string) => [{ field, label: "", values: ["web"] }];
    expect(
      written({ kind: "kpi_tiles", values: by("orders.channel") }),
    ).toBeNull();
    expect(
      written({
        kind: "pivot",
        rows: "orders.channel",
        columns: "orders.new",
        values: by("orders.country"),
      }),
    ).toBeNull();
  });
});
