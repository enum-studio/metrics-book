import { expect, it } from "vitest";
import { compared } from "./metric-values-data.js";

it.each([
  ["higher_is_better", "120", "better"],
  ["higher_is_better", "80", "worse"],
  ["lower_is_better", "120", "worse"],
  ["lower_is_better", "80", "better"],
  ["higher_is_better", "100", "flat"],
  ["neutral", "120", null],
  ["in_band", "80", null],
])("reads %s direction when the value is %s", (direction, value, verdict) => {
  expect(compared({ value, comparison: "100" }, direction)).toEqual({
    change: (Number(value) - 100) / 100,
    verdict,
  });
});

import {
  myMetricsInput,
  myMetricsBytes,
  MY_METRICS_MAX_BYTES,
} from "./my-metrics-input.js";

it("leaves room for investigation within the 60-query allowance", () => {
  expect(myMetricsInput.parse({}).limit).toBe(25);
  expect(myMetricsInput.safeParse({ limit: 26 }).success).toBe(false);
  expect(myMetricsInput.safeParse({ limit: 1, cursor: "25" }).success).toBe(
    true,
  );
  expect(myMetricsInput.safeParse({ cursor: "-1" }).success).toBe(false);
  expect(myMetricsInput.safeParse({ cursor: "other.person" }).success).toBe(
    false,
  );
});

it("counts both MCP copies and escaped note text in the answer bound", () => {
  const answer = {
    metrics: [
      {
        annotations: [
          {
            fields: {
              text: '\\"'.repeat(Math.floor(MY_METRICS_MAX_BYTES / 6)),
            },
          },
        ],
      },
    ],
  };
  expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThan(
    MY_METRICS_MAX_BYTES,
  );
  expect(myMetricsBytes(answer)).toBeGreaterThan(MY_METRICS_MAX_BYTES);
  expect(myMetricsBytes({ metrics: [], next_cursor: null })).toBeLessThan(
    MY_METRICS_MAX_BYTES,
  );
});

import { metricComparison, pageMentionsMetric } from "./my-metrics-data.js";
import type { CatalogAlertRule } from "../access/page-catalog.js";

it.each([
  ["prior_period", "previous_period"],
  ["prior_year", "last_year"],
  ["none", "none"],
  [undefined, undefined],
])(
  "uses the shell comparison %s in the metric-values vocabulary",
  (shell, expected) => {
    expect(metricComparison(undefined, shell)).toBe(expected);
    expect(metricComparison("none", shell)).toBe("none");
  },
);

it("links an alerts-only page through the rule's declared metric", () => {
  const rule: CatalogAlertRule = {
    name: "sales_down",
    metric: { dataset: "shop", metric: "sales" },
    when: { below: 100 },
    grain: "day",
    severity: "warning",
    notify: ["owner"],
  };
  const sections = [{ blocks: [{ alerts: { rules: [rule.name] } }] }];
  const metric = { dataset: "shop", name: "sales", tags: [] };
  expect(pageMentionsMetric(sections, metric, [rule])).toBe(true);
  expect(
    pageMentionsMetric(sections, { ...metric, name: "costs" }, [rule]),
  ).toBe(false);
  expect(
    pageMentionsMetric(sections, { ...metric, dataset: "private" }, [rule]),
  ).toBe(false);
  expect(pageMentionsMetric([], metric, [rule])).toBe(false);
});
