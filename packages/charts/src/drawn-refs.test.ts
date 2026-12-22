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

  it("takes the metrics a table lists as well, once each and at most 30 of them", () => {
    expect(
      drawnRefsOf("table", {
        columns: [sales("net_sales")],
        metrics: [sales("orders"), sales("net_sales")],
      }),
    ).toEqual([sales("net_sales"), sales("orders")]);
    const many = Array.from({ length: 31 }, (_, index) => sales(`m${index}`));
    expect(drawnRefsOf("table", { columns: [], metrics: many })).toHaveLength(
      30,
    );
    expect(drawnRefsOf("table", { columns: [] })).toEqual([]);
  });

  it("takes the lines of a statement, and nothing for a kind a drawing never reads", () => {
    expect(
      drawnRefsOf("profit_and_loss", {
        lines: [{ metric: sales("net_sales"), label: "Net" }],
      }).map(({ metric }) => metric),
    ).toContain("net_sales");
    // A block that cannot be drawn names nothing a drawing is told of.
    expect(
      drawnRefsOf("waterfall", { count: sales("stock"), steps: [] }),
    ).toEqual([]);
  });

  it("takes a custom block's own metrics key, at most 30, and nothing without it", () => {
    expect(drawnRefsOf("custom", { metrics: [sales("net_sales")] })).toEqual([
      sales("net_sales"),
    ]);
    expect(drawnRefsOf("custom", {})).toEqual([]);
    expect(drawnRefsOf("custom", { metrics: [] })).toEqual([]);
    // The settings and the datasets a block lists name no metric.
    expect(
      drawnRefsOf("custom", {
        datasets: ["sales"],
        settings: [{ name: "metric", value: "net_sales" }],
      }),
    ).toEqual([]);
    const many = Array.from({ length: 31 }, (_, index) => sales(`m${index}`));
    expect(drawnRefsOf("custom", { metrics: many })).toHaveLength(30);
    expect(drawnRefsOf("custom", { metrics: many }).at(-1)).toEqual(
      sales("m29"),
    );
  });

  it("marks a metric the block narrows itself, even when another entry does not", () => {
    const limited = (metric: string) => ({
      ...sales(metric),
      where: { channel: ["web"] },
    });
    expect(
      drawnRefsOf("kpi_tiles", {
        metrics: [
          limited("net_sales"),
          sales("orders"),
          { ...sales("orders"), where: [] },
        ],
      }),
    ).toEqual([{ ...sales("net_sales"), limited: true }, sales("orders")]);
    // Narrowed once is narrowed: the first entry does not stand for the rest.
    expect(
      drawnRefsOf("trend", {
        metrics: [sales("net_sales"), limited("net_sales")],
      }),
    ).toEqual([{ ...sales("net_sales"), limited: true }]);
  });
});
