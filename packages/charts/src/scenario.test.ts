import { describe, expect, it } from "vitest";
import cases from "./scenario-cases.json" with { type: "json" };
import {
  declaredSteps,
  evaluateOutput,
  evaluateRow,
  evaluateScenario,
  FormulaError,
  formulaProblem,
  MAX_FORMULA_DEPTH,
  numberOf,
  parseFormula,
  scenarioInputs,
  scenarioModel,
  ScenarioError,
  SCENARIO_PAGE_STEPS,
  SCENARIO_ROWS,
  SCENARIO_STEPS,
  stepsPerRow,
  tooManyPageSteps,
  type Value,
} from "./scenario.js";

/** A case's formula: its own text, or a part repeated to reach a limit. */
const formulaOf = (entry: {
  formula: string;
  repeat?: string;
  times?: number;
  suffix?: string;
  close?: string;
}) =>
  entry.repeat === undefined
    ? entry.formula
    : entry.repeat.repeat(entry.times ?? 0) +
      (entry.suffix ?? "") +
      (entry.close ?? "").repeat(entry.times ?? 0);

describe("the shared cases, which the Python twin reads too", () => {
  it.each(cases.parse.map((entry) => [entry.formula, entry] as const))(
    "parses %j",
    (_, entry) => {
      const formula = formulaOf(entry);
      if ("tree" in entry) {
        expect(parseFormula(formula)).toEqual(entry.tree);
        return;
      }
      if (entry.error === null) {
        expect(() => parseFormula(formula)).not.toThrow();
        return;
      }
      expect(() => parseFormula(formula)).toThrow(
        expect.objectContaining({ kind: entry.error }),
      );
    },
  );

  it.each(cases.check.map((entry) => [entry.formula, entry] as const))(
    "checks the names of %j",
    (_, entry) => {
      const scope = {
        series: new Set(entry.scope.series),
        inputs: new Set(entry.scope.inputs),
        rows: new Set(entry.scope.rows),
        outputs: new Set(entry.scope.outputs),
      };
      const problem = formulaProblem(
        parseFormula(entry.formula),
        entry.place === "row" ? "row" : "output",
        scope,
      );
      expect(
        problem === null ? null : { kind: problem.kind, name: problem.subject },
      ).toEqual(entry.problem);
    },
  );

  it("holds the same row and step bounds as the page schema", () => {
    expect(cases.limits).toEqual({
      max_rows: SCENARIO_ROWS,
      max_steps: SCENARIO_STEPS,
      max_scenario_steps: SCENARIO_PAGE_STEPS,
    });
  });

  it.each(
    cases.page_steps.map((entry) => [entry.blocks.length, entry] as const),
  )("holds a page of %d scenario blocks to its ceiling", (_, entry) => {
    const total = entry.blocks.reduce((sum, steps) => sum + steps, 0);
    const refusal = tooManyPageSteps(total, entry.ceiling);
    if (!("suggestion" in entry)) return expect(refusal).toBeNull();
    expect(refusal).toMatchObject({
      field: "max_scenario_steps",
      cause: { kind: "too_many_steps" },
      detail: { value: total, suggestion: entry.suggestion },
    });
  });

  it.each(cases.steps.map((entry) => [entry.per_row, entry] as const))(
    "counts %d steps a row",
    (_, entry) => {
      const parsed = (formula: string) => ({ node: parseFormula(formula) });
      expect(
        stepsPerRow(
          Object.values(entry.rows).map(parsed),
          entry.outputs.map(parsed),
        ),
      ).toBe(entry.per_row);
    },
  );
});

describe("parse errors", () => {
  it("say where the formula went wrong", () => {
    try {
      parseFormula("a + $");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(FormulaError);
      expect(error).toMatchObject({ kind: "syntax", at: 4 });
      expect((error as Error).message).toBe(
        'Unexpected character "$" at position 5.',
      );
    }
  });

  it("names the nesting limit", () => {
    expect(() =>
      parseFormula(
        `${"(".repeat(MAX_FORMULA_DEPTH + 1)}1${")".repeat(MAX_FORMULA_DEPTH + 1)}`,
      ),
    ).toThrow(/at most 32 levels/u);
  });

  it("refuses a long formula before reading it", () => {
    expect(() => parseFormula("a".repeat(501))).toThrow(
      "A formula is at most 500 characters; this one has 501.",
    );
  });
});

describe("evaluation", () => {
  const values: Record<string, Value> = { a: 6, b: 3, zero: 0, none: null };
  const row = (formula: string) =>
    evaluateRow(parseFormula(formula), (name) =>
      Object.hasOwn(values, name) ? (values[name] ?? null) : null,
    );

  it.each([
    ["1 + 2 * 3", 7],
    ["(1 + 2) * 3", 9],
    ["8 - 4 - 2", 2],
    ["8 / 4 / 2", 1],
    ["-a * b", -18],
    ["--a", 6],
    ["a - -1", 7],
    ["a / b", 2],
    ["a > b", 1],
    ["a < b", 0],
    ["a >= 6", 1],
    ["a <= 5", 0],
    ["a == 6", 1],
    ["a != 6", 0],
    ["min(a, b, 4)", 3],
    ["max(a, b, 4)", 6],
    ["abs(b - a)", 3],
    ["round(2 / 3, 2)", 0.67],
    ["round(-2.5, 0)", -3],
    ["round(1250, -2)", 1300],
    ["if(a > b, a, b)", 6],
    ["if(zero, a, b)", 3],
    ["if(a > b, a, none)", 6],
  ])("works %s out as %d", (formula, expected) => {
    expect(row(formula)).toBe(expected);
  });

  it.each([
    "a / zero",
    "a / (b - 3)",
    "none + 1",
    "-none",
    "none > 1",
    "min(a, none)",
    "abs(none)",
    "round(a, none)",
    "if(none, a, b)",
    "if(a < b, a, none)",
    "unknown_name",
    "constructor",
    "__proto__",
    "toString",
  ])("gives no value, never a thrown error or Infinity, for %s", (formula) => {
    expect(row(formula)).toBeNull();
  });

  it("gives no value where a number overflows", () => {
    expect(row(`${"9".repeat(400)} * 2`)).toBeNull();
  });

  it("aggregates a column, leaving out rows with no value", () => {
    const column = (name: string): Value[] =>
      name === "cost" ? [1, null, 4, 7] : name === "empty" ? [null] : [];
    const output = (formula: string) =>
      evaluateOutput(parseFormula(formula), () => 10, column, 4);
    expect(output("sum(cost)")).toBe(12);
    expect(output("avg(cost)")).toBe(4);
    expect(output("min(cost)")).toBe(1);
    expect(output("max(cost)")).toBe(7);
    expect(output("count()")).toBe(4);
    expect(output("sum(cost) / count() * price")).toBe(30);
    expect(output("sum(empty)")).toBeNull();
    expect(output("avg(empty)")).toBeNull();
  });
});

const block = {
  series: {
    by: "dim_ecommerce_high_level__dates.calendar_date",
    dataset: "ecommerce_sales",
    metrics: [
      { metric: "total_net_sales_excl_vat", dataset: "ecommerce_sales" },
      { metric: "number_of_orders", dataset: "ecommerce_sales" },
    ],
  },
  inputs: [
    {
      name: "price_change",
      label: "Price change",
      format: "0%",
      default: 0,
      min: -0.5,
      max: 0.5,
    },
    { name: "elasticity", label: "Orders lost per point", default: 2 },
    {
      name: "order_value",
      label: "Average order value",
      format: "currency",
      default: {
        metric: {
          metric: "average_order_value_excl_vat",
          dataset: "ecommerce_sales",
        },
      },
    },
  ],
  scenarios: [
    { name: "cut", label: "Price cut", inputs: { price_change: -0.1 } },
    { name: "base", label: "Base" },
  ],
  rows: {
    orders_modelled: "number_of_orders * max(0, 1 - price_change * elasticity)",
    net_sales_modelled: "orders_modelled * order_value * (1 + price_change)",
    net_sales_change: "net_sales_modelled - total_net_sales_excl_vat",
  },
  outputs: [
    {
      name: "modelled_net_sales",
      label: "Modelled net sales",
      format: "currency",
      formula: "sum(net_sales_modelled)",
    },
    {
      name: "best_day",
      label: "Best day",
      formula: "max(net_sales_modelled)",
    },
    {
      name: "change_per_day",
      label: "Change per day",
      formula: "sum(net_sales_change) / count()",
    },
    {
      name: "net_sales_per_order",
      label: "Net sales per order",
      formula: "modelled_net_sales / sum(orders_modelled)",
    },
  ],
  chart: {
    lines: ["total_net_sales_excl_vat"],
    scenario_line: "net_sales_modelled",
  },
};

describe("the block's model", () => {
  const model = scenarioModel(block);
  const series = [
    [1000, 10],
    [500, 5],
    [800, null],
  ].map(([sales, orders], index) => ({
    by: `2026-11-0${String(index + 1)}`,
    values: new Map<string, Value>([
      ["total_net_sales_excl_vat", sales ?? null],
      ["number_of_orders", orders ?? null],
    ]),
  }));

  it("reads the declarations in order", () => {
    expect(model.series).toEqual({
      by: "dim_ecommerce_high_level__dates.calendar_date",
      dataset: "ecommerce_sales",
      metrics: block.series.metrics,
      maxRows: 5000,
    });
    expect(model.rows.map((each) => each.name)).toEqual([
      "orders_modelled",
      "net_sales_modelled",
      "net_sales_change",
    ]);
    expect(model.outputs.map((each) => [each.name, each.format])).toEqual([
      ["modelled_net_sales", "currency"],
      ["best_day", null],
      ["change_per_day", null],
      ["net_sales_per_order", null],
    ]);
    expect(model.chart).toEqual({
      lines: ["total_net_sales_excl_vat"],
      scenarioLine: "net_sales_modelled",
    });
    expect(model.inputs[2]?.default).toEqual({
      metric: {
        metric: "average_order_value_excl_vat",
        dataset: "ecommerce_sales",
      },
    });
  });

  it("starts each scenario from the defaults, then its own values, then the reader's", () => {
    const defaults = new Map<string, Value>([["order_value", 100]]);
    const [cut, base] = model.scenarios;
    if (cut === undefined || base === undefined) throw new Error("scenarios");
    expect([...scenarioInputs(model, cut, defaults)]).toEqual([
      ["price_change", -0.1],
      ["elasticity", 2],
      ["order_value", 100],
    ]);
    expect([
      ...scenarioInputs(model, base, defaults, { price_change: 0.05 }),
    ]).toEqual([
      ["price_change", 0.05],
      ["elasticity", 2],
      ["order_value", 100],
    ]);
    expect(scenarioInputs(model, base, new Map()).get("order_value")).toBe(
      null,
    );
  });

  it("works each row and output out", () => {
    const inputs = new Map<string, Value>([
      ["price_change", 0],
      ["elasticity", 2],
      ["order_value", 100],
    ]);
    const result = evaluateScenario(model, series, inputs);
    expect(result.columns.get("orders_modelled")).toEqual([10, 5, null]);
    expect(result.columns.get("net_sales_modelled")).toEqual([1000, 500, null]);
    expect(result.columns.get("net_sales_change")).toEqual([0, 0, null]);
    expect([...result.outputs]).toEqual([
      ["modelled_net_sales", 1500],
      ["best_day", 1000],
      ["change_per_day", 0],
      ["net_sales_per_order", 100],
    ]);
    const cut = evaluateScenario(
      model,
      series,
      new Map([...inputs, ["price_change", -0.1]]),
    );
    expect(cut.outputs.get("modelled_net_sales")).toBeCloseTo(1620);
    expect(cut.outputs.get("net_sales_per_order")).toBeCloseTo(90);
    const missing = evaluateScenario(
      model,
      series,
      new Map([...inputs, ["order_value", null]]),
    );
    expect(missing.outputs.get("modelled_net_sales")).toBeNull();
    expect(missing.outputs.get("net_sales_per_order")).toBeNull();
  });

  it("gives one Base scenario when it declares none, and caps the rows it reads", () => {
    const plain = scenarioModel({
      ...block,
      scenarios: undefined,
      series: { ...block.series, max_rows: 90_000 },
    });
    expect(plain.scenarios).toEqual([
      { name: "base", label: "Base", inputs: {} },
    ]);
    expect(plain.series.maxRows).toBe(20_000);
  });

  it("names the field of a formula that cannot work", () => {
    expect(() =>
      scenarioModel({
        ...block,
        rows: { ...block.rows, total: "sum(orders_modelled)" },
      }),
    ).toThrow(
      expect.objectContaining({
        field: "rows.total",
        cause: expect.objectContaining({ kind: "aggregate_in_row" }),
      }),
    );
    expect(() =>
      scenarioModel({
        ...block,
        outputs: [{ name: "x", formula: "total +" }],
      }),
    ).toThrow(ScenarioError);
  });

  it("counts the steps one scenario takes on one row", () => {
    // Row nodes 9 + 7 + 3, and one per aggregate an output works over the rows.
    expect(model.steps).toEqual({ perRow: 23, max: SCENARIO_STEPS.default });
    expect(declaredSteps(model)).toBe(5000 * 2 * 23);
    expect(scenarioModel({ ...block, max_steps: 10 ** 12 }).steps.max).toBe(
      SCENARIO_STEPS.max,
    );
  });

  it("refuses a block that may take more steps than max_steps, with a fix", () => {
    const heavy = {
      ...block,
      series: { ...block.series, max_rows: 20_000 },
      max_steps: 100_000,
    };
    expect(() => scenarioModel(heavy)).toThrow(
      expect.objectContaining({
        field: "max_steps",
        cause: expect.objectContaining({ kind: "too_many_steps" }),
        detail: expect.objectContaining({
          value: 20_000 * 2 * 23,
          suggestion: expect.stringContaining("series.max_rows to 2173"),
        }),
      }),
    );
    expect(() =>
      scenarioModel({
        ...heavy,
        series: { ...heavy.series, max_rows: 2173 },
      }),
    ).not.toThrow();
  });

  it("refuses a series too long for max_steps before working any row out", () => {
    const tight = scenarioModel({
      ...block,
      series: { ...block.series, max_rows: 3 },
      max_steps: 3 * 2 * 23,
    });
    const inputs = new Map<string, Value>([["order_value", 100]]);
    expect(() => evaluateScenario(tight, series, inputs)).not.toThrow();
    expect(() =>
      evaluateScenario(tight, [...series, ...series], inputs),
    ).toThrow(
      expect.objectContaining({
        field: "max_steps",
        cause: expect.objectContaining({ kind: "too_many_steps" }),
      }),
    );
  });

  it("keeps the schema maxima within the ceiling unless the block sets fewer rows", () => {
    // Six scenarios over 20,000 rows of 24 long row formulas was about 41
    // seconds of one core; the default allows a few hundred milliseconds.
    const long = Array.from({ length: 60 }, () => "a * b").join(" + ");
    const formulas = Object.fromEntries(
      Array.from({ length: 24 }, (_, index) => [`r${String(index)}`, long]),
    );
    expect(() =>
      scenarioModel({
        series: { by: "a.b", metrics: ["a", "b"], max_rows: 20_000 },
        rows: formulas,
        outputs: [{ name: "total", formula: "sum(r0)" }],
        scenarios: Array.from({ length: 6 }, (_, index) => ({
          name: `s${String(index)}`,
          label: "S",
        })),
        max_steps: SCENARIO_STEPS.max,
      }),
    ).toThrow(expect.objectContaining({ field: "max_steps" }));
  });

  it("resolves names only through the block, never an object's prototype", () => {
    const model = scenarioModel({
      series: { by: "a.b", metrics: ["value"] },
      inputs: [],
      rows: {},
      outputs: [{ name: "total", formula: "sum(value)" }],
    });
    const result = evaluateScenario(
      model,
      [{ by: "x", values: new Map([["value", 2]]) }],
      new Map(),
    );
    expect(result.outputs.get("total")).toBe(2);
    expect(() =>
      scenarioModel({
        series: { by: "a.b", metrics: ["value"] },
        rows: { twice: "constructor * 2" },
      }),
    ).toThrow(/constructor is not declared/u);
  });
});

it("reads number cells as the query service sends them", () => {
  expect(numberOf("123.4500")).toBe(123.45);
  expect(numberOf(-2)).toBe(-2);
  expect(numberOf("1e3")).toBe(1000);
  expect(numberOf("")).toBeNull();
  expect(numberOf("12abc")).toBeNull();
  expect(numberOf(null)).toBeNull();
  expect(numberOf(Number.NaN)).toBeNull();
});
