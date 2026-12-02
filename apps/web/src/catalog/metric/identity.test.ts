import { expect, it } from "vitest";
import {
  isMetricId,
  metricId,
  metricParams,
  splitMetricName,
} from "./identity";

it.each([
  ["shop", "metric:shop.orders"],
  ["template:shop@1/dataset:shop", "template:shop@1/metric:shop.orders"],
  ["template:shop@1.0/dataset:shop", "template:shop@1.0/metric:shop.orders"],
])(
  "preserves the namespace of %s in metric ids and route params",
  (dataset, id) => {
    expect(metricId(dataset, "orders")).toBe(id);
    expect(isMetricId(id)).toBe(true);
    expect(metricParams(id)).toEqual({ dataset, metric: "orders" });
  },
);

it("keeps the first-dot split for dataset.metric names", () => {
  expect(splitMetricName("shop.orders.net")).toEqual({
    dataset: "shop",
    metric: "orders.net",
  });
});

it.each(["shop.orders", "dataset:shop", "template:shop@1.2/dataset:shop"])(
  "does not classify %s as a metric id",
  (id) => {
    expect(isMetricId(id)).toBe(false);
  },
);
