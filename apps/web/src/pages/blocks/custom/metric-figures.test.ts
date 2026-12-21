import { expect, it } from "vitest";
import { ApiError } from "../../../api/client";
import {
  figureOfMetric,
  figuresOfBlock,
  lookupMetric,
  metricRefsOf,
  validMetricName,
  type MetricSource,
} from "./metric-figures";

const SALES: MetricSource = {
  name: "net_sales",
  label: "Net sales",
  summary: "Sales after returns, before VAT.",
  dataset: "sales",
  format: "currency",
  tags: [
    "unit:money",
    "rollup:sum",
    "direction:higher_is_better",
    "domain:sales",
    "owner:finance",
  ],
};

it("gives a metric's name, sentence, format and kind of number, and nothing else", () => {
  expect(figureOfMetric(SALES)).toEqual({
    name: "Net sales",
    dataset: "sales",
    text: "Sales after returns, before VAT.",
    format: "currency",
    unit: "money",
    rollup: "sum",
    direction: "higher_is_better",
    adds_up: true,
  });
});

it("decides whether figures add up in numberKind alone", () => {
  expect(
    figureOfMetric({ ...SALES, tags: ["unit:rate", "rollup:ratio"] }).adds_up,
  ).toBe(false);
});

it("takes only plain names", () => {
  for (const name of ["net_sales", "sales.net_sales", "A1"])
    expect(validMetricName(name)).toBe(true);
  for (const name of [
    "",
    "__proto__",
    "a.b.c",
    "sales/net",
    "net sales",
    "1abc",
    "x".repeat(200),
    42,
    null,
    { toString: () => "net_sales" },
  ])
    expect(validMetricName(name)).toBe(false);
});

it("looks a bare name up in the datasets the block lists, in order", async () => {
  const asked: string[] = [];
  const found = await lookupMetric("net_sales", ["orders", "sales"], (d, m) => {
    asked.push(`${d}.${m}`);
    if (d === "orders") return Promise.reject(new ApiError(404, "x", "No"));
    return Promise.resolve(SALES);
  });
  expect(asked).toEqual(["orders.net_sales", "sales.net_sales"]);
  expect(found?.name).toBe("Net sales");
});

it("answers nothing for a dataset the block does not list, without asking", async () => {
  let asked = 0;
  const found = await lookupMetric("secret.net_sales", ["sales"], () => {
    asked += 1;
    return Promise.resolve(SALES);
  });
  expect(found).toBeUndefined();
  expect(asked).toBe(0);
});

it("answers the same for a refused, a hidden and a missing metric", async () => {
  for (const status of [400, 401, 403, 404, 409])
    expect(
      await lookupMetric("net_sales", ["sales"], () =>
        Promise.reject(new ApiError(status, "refused", "No")),
      ),
    ).toBeUndefined();
});

it("does not hide a failure that is not a refusal", async () => {
  await expect(
    lookupMetric("net_sales", ["sales"], () =>
      Promise.reject(new ApiError(503, "unavailable", "Down")),
    ),
  ).rejects.toThrow();
});

it("refuses an answer that belongs to another dataset than the one asked", async () => {
  expect(
    await lookupMetric("sales.net_sales", ["sales"], () =>
      Promise.resolve({ ...SALES, dataset: "orders" }),
    ),
  ).toBeUndefined();
});

it("reads the metrics a built-in block names", () => {
  expect(
    metricRefsOf({
      metrics: [
        { dataset: "sales", metric: "net_sales" },
        { dataset: "sales", metric: "net_sales" },
        "net_sales",
        { metric: "orders" },
      ],
      columns: [{ dataset: "orders", metric: "number_of_orders" }],
    }),
  ).toEqual([
    { dataset: "sales", metric: "net_sales" },
    { dataset: "orders", metric: "number_of_orders" },
  ]);
});

it("hands a built-in block the descriptors its reader has, and no more", () => {
  const given = figuresOfBlock(
    [
      { dataset: "sales", metric: "net_sales" },
      { dataset: "sales", metric: "margin" },
    ],
    (ref) =>
      ref.metric === "net_sales"
        ? { label: "Net sales", format: "currency", tags: SALES.tags }
        : undefined,
    () => ({ name: "Net sales", text: "Sales after returns." }),
  );
  expect(Object.keys(given.metrics)).toEqual(["net_sales"]);
  expect(Object.keys(given.formats)).toEqual(["net_sales"]);
  expect(given.meanings.net_sales).toEqual({
    name: "Net sales",
    text: "Sales after returns.",
  });
  expect(given.metrics.net_sales?.direction).toBe("higher_is_better");
});
