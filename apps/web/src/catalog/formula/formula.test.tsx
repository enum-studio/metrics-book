import { readFileSync, readdirSync } from "node:fs";
import { resolve, join } from "node:path";
import {
  createRootRoute,
  createRouter,
  createMemoryHistory,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { operands } from "../metric/queries";
import type { Tree } from "../../api/catalog";
import { arithmetic, Formula, parse, UnsupportedAql } from "./formula";

const folder = resolve(
  process.cwd(),
  "../../templates/ecommerce/semantic/datasets",
);
// Every metric the template declares, counted apart from the reading below, so
// a metric that reading misses fails the test however many the template holds.
const declared = readdirSync(folder).reduce(
  (count, file) =>
    count +
    [...readFileSync(join(folder, file), "utf8").matchAll(/\bmetric \w+\s*\{/g)]
      .length,
  0,
);
const metrics = readdirSync(folder).flatMap((file) =>
  [
    ...readFileSync(join(folder, file), "utf8").matchAll(
      /\bmetric (\w+)\s*\{([\s\S]*?)definition:\s*@aql\s*([\s\S]*?)\s*;;/g,
    ),
  ].map((match) => ({
    name: match[1] ?? "",
    label: match[2]?.match(/label: '([^']+)'/)?.[1] ?? null,
    dataset: file.replace(".dataset.aml", ""),
    aql: match[3] ?? "",
    tier: null,
  })),
);
const catalog: Tree = {
  domains: [
    {
      name: "sample",
      metrics: [
        ...metrics,
        ...["a", "b", "c"].map((name) => ({
          name,
          label: name.toUpperCase(),
          dataset: "shop",
          tier: null,
        })),
      ],
    },
  ],
  datasets: [],
  terms: [],
  bridge: null,
  truncated: false,
  catalog: { git_sha: "sample", synced_at: "2026-10-30T10:00:00Z" },
};
const chosen = [
  "total_net_sales_excl_vat",
  "average_order_value_excl_vat",
  "expected_contribution_margin_rate",
  "cohort_retention_rate",
  "marketing_efficiency_ratio",
];
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(() => {
  act(() => {
    root?.unmount();
  });
  document.body.replaceChildren();
});
async function show(
  expressions: { name: string; dataset: string; aql: string }[],
) {
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <>
          {expressions.map((metric) => (
            <article key={metric.name} data-metric={metric.name}>
              <Formula
                aql={metric.aql}
                resolve={operands(catalog, metric.dataset)}
              />
            </article>
          ))}
        </>
      ),
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const container = document.body.appendChild(document.createElement("div"));
  await act(async () => {
    root = createRoot(container);
    root.render(<RouterProvider router={router} />);
    await router.load();
  });
  return container;
}
it("typesets every template metric as readable formulas with no self-links and snapshots five", async () => {
  expect(declared).toBeGreaterThan(100);
  expect(metrics).toHaveLength(declared);
  const container = await show(metrics);
  expect(container.querySelectorAll('[data-formula="typeset"]')).toHaveLength(
    declared,
  );
  for (const metric of metrics) {
    const article = container.querySelector(`[data-metric="${metric.name}"]`);
    const text = article?.textContent ?? "";
    expect(text, metric.name).not.toMatch(
      /\w+_\w*\s*\(|\b(?:fct|dim|stg|int)[ _]|:|coalesce\(|\s×\s1(?:\.0)?\b/,
    );
    expect(
      article?.querySelector(
        `a[href="/catalog/metrics/${metric.dataset}/${metric.name}"]`,
      ),
      metric.name,
    ).toBeNull();
    if (chosen.includes(metric.name))
      expect(article?.innerHTML).toMatchSnapshot(metric.name);
  }
});
it("keeps a qualified mart operand in words and links a bare metric key", async () => {
  const container = await show([
    {
      name: "operand",
      dataset: "shop",
      aql: "fct_orders.total_net_sales_excl_vat + a",
    },
  ]);
  expect(container.textContent).toContain("total net sales excl VAT");
  expect(container.querySelectorAll("a")).toHaveLength(1);
  expect(container.querySelector("a")?.textContent).toBe("A");
});
it.each([
  ["a - (b - c)", "A − (B − C)"],
  ["a - b - c", "A − B − C"],
  ["(a + b) * c", "(A + B) × C"],
])("preserves precedence in %s", async (aql, text) => {
  expect(
    (await show([{ name: "precedence", dataset: "shop", aql }])).textContent,
  ).toBe(text);
});
it("keeps a nested division in the denominator", async () => {
  const container = await show([
    { name: "division", dataset: "shop", aql: "a / (b / c)" },
  ]);
  expect(container.querySelectorAll("[data-fraction]")).toHaveLength(2);
  expect(
    container.querySelector(
      "[data-fraction] > [data-denominator] [data-fraction]",
    ),
  ).not.toBeNull();
});
it("applies a grand total to the whole expression", async () => {
  const container = await show([
    {
      name: "total",
      dataset: "shop",
      aql: "percent_of_total(a + b, 'grand_total')",
    },
  ]);
  expect(container.querySelector("[data-denominator]")?.textContent).toBe(
    "(A + B) across all groups",
  );
});
it("refuses unsupported tokens instead of dropping them", () => {
  expect(() => parse("a @ unsupported")).toThrow(UnsupportedAql);
});

it.each([
  ["coalesce(a, 0) * 1.0", "A"],
  ["a | with_relationships(fct_left.id > fct_right.id)", "A"],
  ["fct_cohorts | sum(fct_cohorts.retained)", "Total retained"],
  [
    "a | of_all(fct_returns.reason, keep_filters: true)",
    "A across all values of reason, keeping other filters",
  ],
  [
    "a | where(fct_orders.is_first_order == true)",
    "A where is first order = true",
  ],
])("explains %s in words", async (aql, text) => {
  expect(
    (await show([{ name: "meaning", dataset: "shop", aql }])).textContent,
  ).toBe(text);
});

it.each([
  [
    "fct | where(fct.channel == 'web') | sum(fct.amount)",
    "Total amount where channel = 'web'",
  ],
  ["(a + b) | of_all(fct.reason)", "(A + B) across all values of reason"],
  [
    "a | where(fct.channel == 'paid_social') | where(fct.amount >= 2)",
    "A where channel = 'paid_social' and amount ≥ 2",
  ],
  ["a | where(fct.amount != 2)", "A where amount ≠ 2"],
  [
    "a - case(when: (b | where(fct.is_open == true)) is not null, then: b)",
    "A − (B when (B where is open = true) has a value)",
  ],
  [
    "case(when: a is null, then: b, else: c)",
    "B when A has no value, otherwise C",
  ],
])("preserves the meaning of %s", async (aql, text) => {
  expect(
    (await show([{ name: "meaning", dataset: "shop", aql }])).textContent,
  ).toBe(text);
});

it.each([
  "where(a, fct.channel == 'web')",
  "of_all(a, fct.channel)",
  "a | abs()",
  "a | percent_of_total('grand_total')",
  "percent_of_total(a, 'row_total')",
  "percent_of_total(a, 'column_total')",
  "sum(fct, fct.amount)",
  "coalesce(a, 0, b)",
  "a | of_all(fct.channel, unknown_option: true)",
  "abs()",
  "safe_divide(a)",
  "safe_divide()",
  "case(then: a)",
  "case(when: a is null, then: b, then: c)",
  "case(when: a is null, then: b, unknown: c)",
])("falls back safely for a form it cannot fully explain: %s", async (aql) => {
  const container = await show([{ name: "fallback", dataset: "shop", aql }]);
  expect(container.textContent).toBe(
    "The formula cannot be typeset. Read its AQL below.",
  );
  expect(container.querySelector('[data-formula="typeset"]')).toBeNull();
});

it("reads arithmetic over metric links by the metrics they open, not their words", () => {
  const net = "[sales less returns](/catalog/metrics/shop/net_sales)";
  const orders = "[how many\n  orders](/catalog/metrics/shop/orders)";
  expect(arithmetic(`${net} divided by ${orders}.`)).toBe("net_sales / orders");
  expect(arithmetic(`${net} / [[orders]]`)).toBe("net_sales / orders");
  expect(arithmetic(`${net} by day`)).toBeNull();
  expect(arithmetic(`[x](/catalog/terms/term:x) / ${orders}`)).toBeNull();
});
