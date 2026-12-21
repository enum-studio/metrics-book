import { describe, expect, it } from "vitest";
import { drawnRefsOf } from "./drawn-refs.js";

const sales = (metric: string) => ({ dataset: "sales", metric });

describe("drawnRefsOf", () => {
  it("reads the metrics of each built-in kind, once, in reading order", () => {
    expect(
      drawnRefsOf("kpi_tiles", {
        metrics: [sales("net_sales"), sales("orders"), sales("net_sales")],
      }),
    ).toEqual([sales("net_sales"), sales("orders")]);
    expect(drawnRefsOf("notice", { metric: sales("orders") })).toEqual([
      sales("orders"),
    ]);
    expect(drawnRefsOf("equation", { metric: sales("orders") })).toEqual([
      sales("orders"),
    ]);
  });

  it("takes a table's metric columns and leaves its dimension columns", () => {
    expect(
      drawnRefsOf("table", {
        columns: ["sales.market", sales("net_sales"), { dataset: "ops" }],
      }),
    ).toEqual([sales("net_sales")]);
  });

  it("takes the lines of a statement, the terms of a waterfall, and nothing for an unknown kind", () => {
    expect(
      drawnRefsOf("profit_and_loss", {
        lines: [{ metric: sales("net_sales"), label: "Net" }],
      }).map(({ metric }) => metric),
    ).toContain("net_sales");
    expect(
      drawnRefsOf("waterfall", {
        count: sales("stock"),
        steps: [{ terms: [{ dataset: "sales", metric: "received" }] }],
      }).map(({ metric }) => metric),
    ).toEqual(["stock", "received"]);
    expect(drawnRefsOf("custom", { metrics: [sales("net_sales")] })).toEqual(
      [],
    );
  });
});
