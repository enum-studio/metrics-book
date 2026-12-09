import { describe, expect, it } from "vitest";
import cases from "./scenario-cases.json" with { type: "json" };
import {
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
    by: "visits.visit_date",
    dataset: "venue_days",
    metrics: [
      { metric: "peak_visitors", dataset: "venue_days" },
      { metric: "contracted_capacity", dataset: "venue_days" },
      { metric: "excess_rate", dataset: "venue_days" },
    ],
  },
  inputs: [
    { name: "capacity", label: "Capacity", format: "0%", default: 1, min: 0 },
    {
      name: "price_per_place",
      label: "Price per place per year",
      format: "currency",
      default: { metric: { metric: "price_per_place_year", dataset: "plans" } },
    },
  ],
  scenarios: [
    { name: "low", label: "Low", inputs: { capacity: 0.5 } },
    { name: "base", label: "Base" },
  ],
  rows: {
    capacity_in_force: "contracted_capacity * capacity",
    excess: "max(0, peak_visitors - capacity_in_force)",
    excess_cost: "excess * excess_rate",
  },
  outputs: [
    {
      name: "capacity_cost",
      label: "Capacity cost",
      format: "currency",
      formula: "max(capacity_in_force) * price_per_place * count() / 365",
    },
    { name: "excess_cost", label: "Excess cost", formula: "sum(excess_cost)" },
    { name: "total", label: "Total", formula: "capacity_cost + excess_cost" },
  ],
  chart: { lines: ["peak_visitors"], scenario_line: "capacity_in_force" },
};

describe("the block's model", () => {
  const model = scenarioModel(block);
  const series = [
    [120, 100, 2],
    [80, 100, 2],
    [150, 100, null],
  ].map(([peak, contracted, rate], index) => ({
    by: `2026-11-0${String(index + 1)}`,
    values: new Map<string, Value>([
      ["peak_visitors", peak ?? null],
      ["contracted_capacity", contracted ?? null],
      ["excess_rate", rate ?? null],
    ]),
  }));

  it("reads the declarations in order", () => {
    expect(model.series).toEqual({
      by: "visits.visit_date",
      dataset: "venue_days",
      metrics: block.series.metrics,
      maxRows: 5000,
    });
    expect(model.rows.map((each) => each.name)).toEqual([
      "capacity_in_force",
      "excess",
      "excess_cost",
    ]);
    expect(model.outputs.map((each) => [each.name, each.format])).toEqual([
      ["capacity_cost", "currency"],
      ["excess_cost", null],
      ["total", null],
    ]);
    expect(model.chart).toEqual({
      lines: ["peak_visitors"],
      scenarioLine: "capacity_in_force",
    });
    expect(model.inputs[1]?.default).toEqual({
      metric: { metric: "price_per_place_year", dataset: "plans" },
    });
  });

  it("starts each scenario from the defaults, then its own values, then the reader's", () => {
    const defaults = new Map<string, Value>([["price_per_place", 365]]);
    const [low, base] = model.scenarios;
    if (low === undefined || base === undefined) throw new Error("scenarios");
    expect([...scenarioInputs(model, low, defaults)]).toEqual([
      ["capacity", 0.5],
      ["price_per_place", 365],
    ]);
    expect([...scenarioInputs(model, base, defaults, { capacity: 2 })]).toEqual(
      [
        ["capacity", 2],
        ["price_per_place", 365],
      ],
    );
    expect(scenarioInputs(model, base, new Map()).get("price_per_place")).toBe(
      null,
    );
  });

  it("works each row and output out", () => {
    const inputs = new Map<string, Value>([
      ["capacity", 1],
      ["price_per_place", 365],
    ]);
    const result = evaluateScenario(model, series, inputs);
    expect(result.columns.get("capacity_in_force")).toEqual([100, 100, 100]);
    expect(result.columns.get("excess")).toEqual([20, 0, 50]);
    expect(result.columns.get("excess_cost")).toEqual([40, 0, null]);
    expect([...result.outputs]).toEqual([
      ["capacity_cost", 300],
      ["excess_cost", 40],
      ["total", 340],
    ]);
    const low = evaluateScenario(
      model,
      series,
      new Map([...inputs, ["capacity", 0.5]]),
    );
    expect(low.outputs.get("excess_cost")).toBe(200);
    const missing = evaluateScenario(
      model,
      series,
      new Map([...inputs, ["price_per_place", null]]),
    );
    expect(missing.outputs.get("capacity_cost")).toBeNull();
    expect(missing.outputs.get("total")).toBeNull();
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
        rows: { ...block.rows, total: "sum(excess)" },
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
