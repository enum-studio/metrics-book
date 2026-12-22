import { runInNewContext } from "node:vm";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { describe, expect, it } from "vitest";
import { acceptedDrawn } from "../../drawn-accept";
import {
  changeOf,
  describeChange,
  figuresOfBlock,
  figuresOfDrawn,
  resolveMetricKey,
  resolveMetricSource,
  rowsScopeOf,
} from "./metric-figures";

const item = (
  label: string | null,
  text: string,
  tags: string[],
  format: string | null,
  short?: string,
) => ({
  label,
  text,
  tags,
  format,
  ...(short === undefined ? {} : { short_name: short }),
});

const items = {
  "sales.net_sales": item(
    "Net sales",
    "Sales after returns.",
    ["unit:money", "rollup:sum", "direction:higher_is_better"],
    "#,##0",
    "Sales",
  ),
  "sales.orders": item("Orders", "Orders placed.", ["unit:count"], "#,##0"),
  "returns.orders": item("Returned orders", "Sent back.", [], null),
  "ops.margin": item(null, "", [], null),
};

describe("figuresOfDrawn", () => {
  it("words a metric as a table column does, under dataset.metric", () => {
    const { metrics, formats, meanings } = figuresOfDrawn(items, [
      { dataset: "sales", metric: "net_sales" },
    ]);
    expect(metrics["sales.net_sales"]).toEqual({
      name: "Net sales",
      short_name: "Sales",
      dataset: "sales",
      text: "Sales after returns.",
      format: "#,##0",
      unit: "money",
      rollup: "sum",
      direction: "higher_is_better",
      adds_up: true,
    });
    // A name only one metric answers to is also under its bare name.
    expect(Object.keys(formats).sort()).toEqual([
      "net_sales",
      "sales.net_sales",
    ]);
    expect(meanings.net_sales).toEqual({
      name: "Net sales",
      text: "Sales after returns.",
    });
  });

  it("takes exactly the metrics it is asked for, and none of the same dataset it is not", () => {
    const { metrics } = figuresOfDrawn(items, [
      { dataset: "sales", metric: "orders" },
      { dataset: "returns", metric: "orders" },
    ]);
    expect(Object.keys(metrics).sort()).toEqual([
      "returns.orders",
      "sales.orders",
    ]);
  });

  it("leaves a bare name two datasets share to its qualified keys", () => {
    const { formats } = figuresOfDrawn(items, [
      { dataset: "sales", metric: "orders" },
      { dataset: "returns", metric: "orders" },
    ]);
    expect(formats).not.toHaveProperty("orders");
    expect(formats).toHaveProperty("sales.orders");
    expect(formats).toHaveProperty("returns.orders");
  });

  it("holds nothing for a metric the page read did not describe, or without a page read", () => {
    expect(
      figuresOfDrawn(items, [{ dataset: "sales", metric: "secret" }]).metrics,
    ).toEqual({});
    expect(
      figuresOfDrawn(undefined, [{ dataset: "sales", metric: "net_sales" }])
        .metrics,
    ).toEqual({});
  });

  it("falls back to a readable name where the metric has no label", () => {
    expect(
      figuresOfDrawn(items, [{ dataset: "ops", metric: "margin" }]).metrics[
        "ops.margin"
      ]?.name,
    ).toBe("Margin");
  });
});

describe("resolveMetricKey", () => {
  const keys = ["sales.net_sales", "sales.orders", "returns.orders"];
  it("answers a qualified name, and a bare one only when it is unique", () => {
    expect(resolveMetricKey(keys, "sales.net_sales")).toBe("sales.net_sales");
    expect(resolveMetricKey(keys, "net_sales")).toBe("sales.net_sales");
    expect(resolveMetricKey(keys, "returns.orders")).toBe("returns.orders");
  });
  it("refuses a shared bare name and asks for dataset.metric", () => {
    expect(() => resolveMetricKey(keys, "orders")).toThrow(
      "sales.orders or returns.orders",
    );
  });
  it("answers undefined, never an error, for what is not a plain name", () => {
    for (const name of [
      "__proto__",
      "../secrets",
      "net_sales | where(x)",
      "",
      42,
      null,
      "x".repeat(500),
      "a.b.c",
      "ops.net_sales",
      "missing",
    ])
      expect(resolveMetricKey(keys, name), String(name)).toBeUndefined();
  });
  it("is the same rule in the frame: its source runs alone", () => {
    const run = runInNewContext(
      `(${resolveMetricSource()})`,
    ) as typeof resolveMetricKey;
    expect(run(keys, "net_sales")).toBe("sales.net_sales");
    expect(run(keys, "nope")).toBeUndefined();
    expect(() => run(keys, "orders")).toThrow("sales.orders");
  });
});

describe("changeOf", () => {
  const up = { format: "#,##0", direction: "higher_is_better" };
  const brand = DEFAULT_NUMBER_BRAND;
  it("writes a share of the comparison, better by the metric's direction", () => {
    expect(changeOf(up, 120, 100, "percent", brand)).toMatchObject({
      text: "+20.0%",
      arrow: "↑",
      tone: "better",
      flat: false,
    });
    expect(
      changeOf(
        { ...up, direction: "lower_is_better" },
        120,
        100,
        "percent",
        brand,
      ),
    ).toMatchObject({ tone: "worse" });
    expect(
      changeOf({ ...up, direction: null }, 120, 100, "percent", brand),
    ).toMatchObject({ tone: "neither" });
  });
  it("says a change that rounds to zero is flat, as the table does", () => {
    expect(changeOf(up, 100.01, 100, "percent", brand)).toMatchObject({
      tone: "neither",
      flat: true,
      arrow: "",
    });
  });
  it("writes a rate in points, and a difference when asked", () => {
    expect(
      changeOf(
        { format: "0.0%", direction: "higher_is_better" },
        0.25,
        0.2,
        "percent",
        brand,
      ),
    ).toMatchObject({ text: "+5.0 pp", tone: "better" });
    expect(changeOf(up, 120, 100, "number", brand)).toMatchObject({
      text: "+20",
      tone: "better",
    });
  });
  it("reads decimal text, as a query answers it, like a number", () => {
    const text = changeOf(up, "120.50", "100.00", "percent", brand);
    expect(text).toEqual(changeOf(up, 120.5, 100, "percent", brand));
    expect(text?.change).toBeCloseTo(0.205);
  });
  it("reads decimal text with an exponent, as the query service sends a tiny value", () => {
    expect(changeOf(up, "1.2e-04", "1.0e-04", "number", brand)).toEqual(
      changeOf(up, 0.00012, 0.0001, "number", brand),
    );
    expect(
      changeOf(up, "8.5e-05", "1e-4", "percent", brand)?.change,
    ).toBeCloseTo(-0.15);
    expect(changeOf(up, "1e", "1", "percent", brand)).toBeUndefined();
  });
  it("is undefined where there is nothing to compare", () => {
    expect(changeOf(up, 5, 0, "percent", brand)).toBeUndefined();
    expect(changeOf(up, "x", 1, "percent", brand)).toBeUndefined();
    expect(changeOf(up, 5, null, "percent", brand)).toBeUndefined();
  });
});

describe("what a block's drawing is handed", () => {
  const ref = (metric: string) => ({ dataset: "sales", metric });
  it("gives a drawn tile the metrics it names and no others", () => {
    const figures = figuresOfBlock(
      "kpi_tiles",
      { metrics: [ref("net_sales")], draw: "big" },
      items,
    );
    expect(Object.keys(figures.metrics)).toEqual(["sales.net_sales"]);
    expect(figures.meanings.net_sales?.text).toBe("Sales after returns.");
  });
  it("gives a custom block the metrics its page file names and no other, and an equation or metric card its own", () => {
    const figures = figuresOfBlock(
      "custom",
      { script: "s", metrics: [{ dataset: "returns", metric: "orders" }] },
      items,
    );
    expect(Object.keys(figures.metrics)).toEqual(["returns.orders"]);
    // A block that names none is told of none, however many its datasets hold.
    expect(
      figuresOfBlock("custom", { script: "s", datasets: ["sales"] }, items)
        .metrics,
    ).toEqual({});
    for (const kind of ["equation", "metric_card"])
      expect(
        Object.keys(
          figuresOfBlock(kind, { metric: ref("orders") }, items).metrics,
        ),
      ).toEqual(["sales.orders"]);
  });
  it("describes nothing the page did not send", () => {
    const figures = figuresOfBlock(
      "kpi_tiles",
      { metrics: [ref("net_sales")] },
      {},
    );
    expect(figures.metrics).toEqual({});
  });
});

describe("whose answer a drawing may read", () => {
  const drawn = { viewer: "ana", items };
  it("takes the signed-in reader's answer, and no other reader's", () => {
    expect(acceptedDrawn(drawn, false, "ana")).toBe(drawn);
    expect(acceptedDrawn(drawn, false, "bo")).toBeUndefined();
    expect(acceptedDrawn(undefined, false, "ana")).toBeUndefined();
  });
  it("takes an export's or preview's answer, made for the identity it renders as", () => {
    expect(acceptedDrawn(drawn, true, "someone else")).toBe(drawn);
  });
});

describe("rowsScopeOf", () => {
  const ref = (where?: unknown) => ({
    dataset: "sales",
    metric: "net_sales",
    ...(where !== undefined && { where }),
  });
  it("names the number only where the block shows the metric's own", () => {
    expect(
      rowsScopeOf("kpi_tiles", { metrics: [ref()] }, "sales.net_sales"),
    ).toEqual({
      period: true,
    });
    expect(
      rowsScopeOf(
        "kpi_tiles",
        { metrics: [ref({ channel: ["web"] })] },
        "sales.net_sales",
      ),
    ).toBeUndefined();
    expect(
      rowsScopeOf(
        "table",
        { columns: [ref({ channel: "web" })] },
        "sales.net_sales",
      ),
    ).toBeUndefined();
    expect(
      rowsScopeOf(
        "notice",
        { metric: ref([{ channel: "web" }]) },
        "sales.net_sales",
      ),
    ).toBeUndefined();
  });
  it("says a block that sets its own days is named only by the days a script gives", () => {
    expect(
      rowsScopeOf(
        "custom",
        { metrics: [ref()], period: false },
        "sales.net_sales",
      ),
    ).toEqual({ period: false });
  });
});

describe("describeChange", () => {
  const brand = DEFAULT_NUMBER_BRAND;
  it("writes a change already worked out as changeOf writes the same one", () => {
    const figure = { format: "#,##0", direction: "higher_is_better" };
    expect(
      describeChange(
        { format: figure.format, direction: "higher" },
        0.2,
        "percent",
        brand,
      ),
    ).toEqual(changeOf(figure, 120, 100, "percent", brand));
    expect(
      describeChange(
        { format: figure.format, direction: "lower" },
        20,
        "number",
        brand,
      ),
    ).toEqual(
      changeOf(
        { ...figure, direction: "lower_is_better" },
        120,
        100,
        "number",
        brand,
      ),
    );
  });
  it("takes a rate in points, and a metric with no direction as neither", () => {
    expect(
      describeChange(
        { format: "0.0%", direction: "lower" },
        0.05,
        "percent",
        brand,
      ),
    ).toMatchObject({ text: "+5.0 pp", tone: "worse" });
    expect(
      describeChange(
        { format: "0.0%", direction: null },
        0.05,
        "percent",
        brand,
      ),
    ).toMatchObject({ tone: "neither" });
  });
});
