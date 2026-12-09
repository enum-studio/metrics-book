// A scenario block's formulas (docs/specs/2026-12-09-scenario-block.md, D2).
// One hand-written parser, shared by the browser and the api, turns a formula
// into a tree, and one evaluator works the tree out over a series' rows. No
// formula is ever run as code: a name resolves only through the block's own
// maps, so `constructor` or `__proto__` is just a name the block did not
// declare. `apps/cli/src/metrics_book/scenario_formula.py` is the twin
// `mb check` runs; `scenario-cases.json` holds the cases both must agree on.

/** The longest formula a block may declare, in characters. */
export const MAX_FORMULA_LENGTH = 500;
/** The deepest a formula may nest parentheses, calls and unary minus. */
export const MAX_FORMULA_DEPTH = 32;

export type Comparison = "<" | "<=" | ">" | ">=" | "==" | "!=";
export type Operator = "+" | "-" | "*" | "/" | Comparison;

/** A parsed formula. */
export type Node =
  | { number: number }
  | { name: string }
  | { neg: Node }
  | { op: Operator; left: Node; right: Node }
  | { call: string; arguments: Node[] };

export type FormulaErrorKind =
  | "too_long"
  | "too_deep"
  | "syntax"
  | "unknown_function"
  | "arity"
  | "unknown_name"
  | "aggregate_in_row"
  | "row_in_output"
  | "aggregate_argument"
  | "too_many_steps";

/** Why a formula cannot work, with where in its text it went wrong. */
export class FormulaError extends Error {
  constructor(
    readonly kind: FormulaErrorKind,
    message: string,
    /** The character the problem starts at, 0 based. */
    readonly at: number,
    /** The name the problem is about, for an unknown or misplaced name. */
    readonly subject?: string,
  ) {
    super(message);
    this.name = "FormulaError";
  }
}

/** The functions a formula may call, with how many arguments each takes. */
const FUNCTIONS = new Map<string, { min: number; max: number }>([
  ["min", { min: 1, max: Number.POSITIVE_INFINITY }],
  ["max", { min: 1, max: Number.POSITIVE_INFINITY }],
  ["abs", { min: 1, max: 1 }],
  ["round", { min: 2, max: 2 }],
  ["if", { min: 3, max: 3 }],
  ["sum", { min: 1, max: 1 }],
  ["avg", { min: 1, max: 1 }],
  ["count", { min: 0, max: 0 }],
]);

/** The names a block cannot declare, since a formula reads them as functions. */
export const FUNCTION_NAMES: readonly string[] = [...FUNCTIONS.keys()];

/**
 * Whether a call works over a whole column: `sum`, `avg` and `count`, and
 * `min` or `max` with one argument.
 */
export const isAggregate = (node: {
  call: string;
  arguments: readonly Node[];
}) =>
  node.call === "sum" ||
  node.call === "avg" ||
  node.call === "count" ||
  ((node.call === "min" || node.call === "max") && node.arguments.length === 1);

type Token = {
  kind: "number" | "name" | "op" | "(" | ")" | "," | "end";
  text: string;
  at: number;
};

const NUMBER = /^[0-9]+(?:\.[0-9]+)?/u;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*/u;
const OPERATORS = ["<=", ">=", "==", "!=", "<", ">", "+", "-", "*", "/"];
const COMPARISONS = new Set<string>(["<", "<=", ">", ">=", "==", "!="]);

function tokens(text: string): Token[] {
  const found: Token[] = [];
  let at = 0;
  while (at < text.length) {
    const rest = text.slice(at);
    const space = /^[ \t\r\n]+/u.exec(rest);
    if (space !== null) {
      at += space[0].length;
      continue;
    }
    const number = NUMBER.exec(rest);
    const name = number === null ? NAME.exec(rest) : null;
    const op = OPERATORS.find((each) => rest.startsWith(each));
    const char = rest[0] ?? "";
    const token: Token | undefined =
      number !== null
        ? { kind: "number", text: number[0], at }
        : name !== null
          ? { kind: "name", text: name[0], at }
          : op !== undefined
            ? { kind: "op", text: op, at }
            : char === "(" || char === ")" || char === ","
              ? { kind: char, text: char, at }
              : undefined;
    if (token === undefined)
      throw new FormulaError(
        "syntax",
        `Unexpected character ${JSON.stringify(char)} at position ${String(at + 1)}.`,
        at,
      );
    found.push(token);
    at += token.text.length;
  }
  found.push({ kind: "end", text: "", at });
  return found;
}

/** A formula's tree, or a FormulaError saying where and why it does not parse. */
export function parseFormula(text: string): Node {
  if (text.length > MAX_FORMULA_LENGTH)
    throw new FormulaError(
      "too_long",
      `A formula is at most ${String(MAX_FORMULA_LENGTH)} characters; this one has ${String(text.length)}.`,
      MAX_FORMULA_LENGTH,
    );
  const list = tokens(text);
  let index = 0;
  const peek = (): Token => list[index] ?? { kind: "end", text: "", at: 0 };
  const next = (): Token => {
    const token = peek();
    index += 1;
    return token;
  };
  const describe = (token: Token) =>
    token.kind === "end" ? "the end" : JSON.stringify(token.text);
  const unexpected = (token: Token, wanted: string) =>
    new FormulaError(
      "syntax",
      `Expected ${wanted} at position ${String(token.at + 1)}, found ${describe(token)}.`,
      token.at,
    );
  const deeper = (depth: number, at: number) => {
    if (depth > MAX_FORMULA_DEPTH)
      throw new FormulaError(
        "too_deep",
        `A formula nests at most ${String(MAX_FORMULA_DEPTH)} levels of parentheses, calls and minus signs.`,
        at,
      );
    return depth;
  };

  function comparison(depth: number): Node {
    const left = additive(depth);
    const token = peek();
    if (token.kind !== "op" || !COMPARISONS.has(token.text)) return left;
    next();
    const right = additive(depth);
    const after = peek();
    if (after.kind === "op" && COMPARISONS.has(after.text))
      throw new FormulaError(
        "syntax",
        `Comparisons do not chain, at position ${String(after.at + 1)}: compare two values, or combine with if().`,
        after.at,
      );
    return { op: token.text as Comparison, left, right };
  }
  function additive(depth: number): Node {
    let left = term(depth);
    for (;;) {
      const token = peek();
      if (token.kind !== "op" || (token.text !== "+" && token.text !== "-"))
        return left;
      next();
      left = { op: token.text, left, right: term(depth) };
    }
  }
  function term(depth: number): Node {
    let left = unary(depth);
    for (;;) {
      const token = peek();
      if (token.kind !== "op" || (token.text !== "*" && token.text !== "/"))
        return left;
      next();
      left = { op: token.text, left, right: unary(depth) };
    }
  }
  function unary(depth: number): Node {
    const token = peek();
    if (token.kind === "op" && token.text === "-") {
      next();
      return { neg: unary(deeper(depth + 1, token.at)) };
    }
    return primary(depth);
  }
  function primary(depth: number): Node {
    const token = next();
    if (token.kind === "number") return { number: Number(token.text) };
    if (token.kind === "(") {
      const inner = comparison(deeper(depth + 1, token.at));
      const close = next();
      if (close.kind !== ")") throw unexpected(close, '")"');
      return inner;
    }
    if (token.kind !== "name") throw unexpected(token, "a number, name or (");
    if (peek().kind !== "(") return { name: token.text };
    next();
    const arity = FUNCTIONS.get(token.text);
    if (arity === undefined)
      throw new FormulaError(
        "unknown_function",
        `${token.text}() is not a formula function; use one of ${FUNCTION_NAMES.join(", ")}.`,
        token.at,
        token.text,
      );
    const inside = deeper(depth + 1, token.at);
    const passed: Node[] = [];
    if (peek().kind !== ")")
      for (;;) {
        passed.push(comparison(inside));
        const separator = next();
        if (separator.kind === ")") break;
        if (separator.kind !== ",") throw unexpected(separator, '"," or ")"');
      }
    else next();
    if (passed.length < arity.min || passed.length > arity.max)
      throw new FormulaError(
        "arity",
        `${token.text}() takes ${
          arity.min === arity.max
            ? String(arity.min)
            : `${String(arity.min)} or more`
        } argument${arity.max === 1 ? "" : "s"}; this call has ${String(passed.length)}.`,
        token.at,
        token.text,
      );
    return { call: token.text, arguments: passed };
  }

  const tree = comparison(0);
  const end = peek();
  if (end.kind !== "end") throw unexpected(end, "an operator or the end");
  return tree;
}

/** The names a formula may read, as the block declares them above it. */
export type FormulaScope = {
  series: ReadonlySet<string>;
  inputs: ReadonlySet<string>;
  rows: ReadonlySet<string>;
  outputs: ReadonlySet<string>;
};

/**
 * The first name problem of a formula in a row (`row`) or an output
 * (`output`), walking the tree left to right; null when every name resolves.
 * A row reads series metrics, inputs and the rows above it, and calls no
 * aggregate. An output reads inputs and the outputs above it, and reaches a
 * series metric or a row only through one aggregate of that name.
 */
export function formulaProblem(
  node: Node,
  place: "row" | "output",
  scope: FormulaScope,
): FormulaError | null {
  const declared = (name: string) =>
    scope.series.has(name) ||
    scope.inputs.has(name) ||
    scope.rows.has(name) ||
    scope.outputs.has(name);
  const walk = (each: Node): FormulaError | null => {
    if ("number" in each) return null;
    if ("neg" in each) return walk(each.neg);
    if ("op" in each) return walk(each.left) ?? walk(each.right);
    if ("name" in each) {
      const { name } = each;
      if (place === "row") {
        if (scope.series.has(name) || scope.inputs.has(name)) return null;
        if (scope.rows.has(name)) return null;
      } else {
        if (scope.inputs.has(name) || scope.outputs.has(name)) return null;
        if (scope.series.has(name) || scope.rows.has(name))
          return new FormulaError(
            "row_in_output",
            `${name} has one value per row; an output reads it through sum(${name}), avg(${name}), min(${name}) or max(${name}).`,
            0,
            name,
          );
      }
      return new FormulaError(
        "unknown_name",
        `${name} is not declared above this formula.`,
        0,
        name,
      );
    }
    if (isAggregate(each)) {
      if (place === "row")
        return new FormulaError(
          "aggregate_in_row",
          `${each.call}(${each.arguments.length === 1 ? "x" : ""}) works over every row, so it belongs in an output, not a row.`,
          0,
          each.call,
        );
      const [argument] = each.arguments;
      if (argument === undefined) return null;
      if (
        "name" in argument &&
        (scope.series.has(argument.name) || scope.rows.has(argument.name))
      )
        return null;
      if ("name" in argument && !declared(argument.name))
        return new FormulaError(
          "unknown_name",
          `${argument.name} is not declared above this formula.`,
          0,
          argument.name,
        );
      return new FormulaError(
        "aggregate_argument",
        `${each.call}() takes the name of one series metric or row; declare a row for an expression and aggregate its name.`,
        0,
        "name" in argument ? argument.name : each.call,
      );
    }
    for (const argument of each.arguments) {
      const found = walk(argument);
      if (found !== null) return found;
    }
    return null;
  };
  return walk(node);
}

/** A worked-out value: null where a value is missing or a division has no answer. */
export type Value = number | null;

const finite = (value: number): Value =>
  Number.isFinite(value) ? value : null;

/** What a formula reads while it is worked out. */
type Reader = {
  value(name: string): Value;
  /** A series metric's or row's value on every row, for an output's aggregates. */
  column?(name: string): readonly Value[];
  rowCount?: number;
};

function evaluate(node: Node, reader: Reader): Value {
  if ("number" in node) return finite(node.number);
  if ("name" in node) return reader.value(node.name);
  if ("neg" in node) {
    const value = evaluate(node.neg, reader);
    return value === null ? null : finite(-value);
  }
  if ("op" in node) {
    const left = evaluate(node.left, reader);
    const right = evaluate(node.right, reader);
    if (left === null || right === null) return null;
    switch (node.op) {
      case "+":
        return finite(left + right);
      case "-":
        return finite(left - right);
      case "*":
        return finite(left * right);
      case "/":
        return right === 0 ? null : finite(left / right);
      case "<":
        return left < right ? 1 : 0;
      case "<=":
        return left <= right ? 1 : 0;
      case ">":
        return left > right ? 1 : 0;
      case ">=":
        return left >= right ? 1 : 0;
      case "==":
        return left === right ? 1 : 0;
      case "!=":
        return left !== right ? 1 : 0;
    }
  }
  const { call } = node;
  const passed = node.arguments;
  if (isAggregate(node)) {
    if (call === "count") return reader.rowCount ?? null;
    const [argument] = passed;
    if (argument === undefined || !("name" in argument) || !reader.column)
      return null;
    // A row with no value is left out, as SQL's aggregates leave out null.
    const values = reader
      .column(argument.name)
      .filter((value): value is number => value !== null);
    if (values.length === 0) return null;
    if (call === "min") return Math.min(...values);
    if (call === "max") return Math.max(...values);
    const total = values.reduce((sum, value) => sum + value, 0);
    return finite(call === "sum" ? total : total / values.length);
  }
  if (call === "if") {
    const [condition, then, otherwise] = passed;
    if (
      condition === undefined ||
      then === undefined ||
      otherwise === undefined
    )
      return null;
    const test = evaluate(condition, reader);
    if (test === null) return null;
    return evaluate(test !== 0 ? then : otherwise, reader);
  }
  const values = passed.map((argument) => evaluate(argument, reader));
  if (values.some((value) => value === null)) return null;
  const numbers = values as number[];
  const [first = 0, second = 0] = numbers;
  switch (call) {
    case "min":
      return Math.min(...numbers);
    case "max":
      return Math.max(...numbers);
    case "abs":
      return Math.abs(first);
    case "round": {
      const digits = Math.max(-15, Math.min(15, Math.trunc(second)));
      const scale = 10 ** digits;
      return finite(
        (Math.sign(first) * Math.round(Math.abs(first) * scale)) / scale,
      );
    }
  }
  return null;
}

/** A formula's value on one row: `value` reads a series metric, an input or a row above. */
export const evaluateRow = (node: Node, value: (name: string) => Value) =>
  evaluate(node, { value });

/** An output's value: `value` reads an input or an output above, `column` a whole series metric or row. */
export const evaluateOutput = (
  node: Node,
  value: (name: string) => Value,
  column: (name: string) => readonly Value[],
  rowCount: number,
) => evaluate(node, { value, column, rowCount });

/** A number cell of an answer as the evaluator reads it: null when it is not a finite number. */
export function numberOf(value: unknown): Value {
  if (typeof value === "number") return finite(value);
  if (
    typeof value === "string" &&
    /^-?[0-9]+(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?$/u.test(value.trim())
  )
    return finite(Number(value));
  return null;
}

// The block's model: its inputs from the page file, checked and parsed once.

export type MetricName = { metric: string; dataset?: string };

export type ScenarioInput = {
  name: string;
  label: string;
  format: string | null;
  /** A number, or the governed metric whose value over the page range is the default. */
  default: number | { metric: MetricName };
  min?: number;
  max?: number;
  step?: number;
};

export type Scenario = {
  name: string;
  label: string;
  inputs: Readonly<Record<string, number>>;
};

export type ScenarioFormula = {
  name: string;
  formula: string;
  node: Node;
};

export type ScenarioOutput = ScenarioFormula & {
  label: string;
  format: string | null;
};

/** The series' row cap when the block sets none, and the most it may set (D5). */
export const SCENARIO_ROWS = { default: 5_000, min: 1, max: 20_000 } as const;

/**
 * The formula steps a block may take when it sets no `max_steps`, and the
 * bounds it may set (D8). A step is about 20 ns of one core, so the ceiling
 * keeps one block's export or reading under half a second of CPU.
 */
export const SCENARIO_STEPS = {
  default: 5_000_000,
  min: 1,
  max: 20_000_000,
} as const;

/**
 * The formula steps all of a page's scenario blocks may take together, set
 * by `max_scenario_steps` in the page file (D8). Each block's own `max_steps`
 * keeps one block short; this keeps twenty of them from blocking the one
 * thread that exports the page. The default is three blocks at the block
 * default, about 0.3 s of one core; the most is one block at its most.
 */
export const SCENARIO_PAGE_STEPS = {
  default: 15_000_000,
  min: 1,
  max: 20_000_000,
} as const;

/** A formula's nodes: the steps a row formula takes on each series row. */
export const formulaNodes = (node: Node): number => {
  if ("neg" in node) return 1 + formulaNodes(node.neg);
  if ("op" in node)
    return 1 + formulaNodes(node.left) + formulaNodes(node.right);
  if ("call" in node)
    return node.arguments.reduce((sum, each) => sum + formulaNodes(each), 1);
  return 1;
};

/** The aggregates of an output that read every row: each takes a step per row. `count()` reads none. */
export const columnReads = (node: Node): number => {
  if ("neg" in node) return columnReads(node.neg);
  if ("op" in node) return columnReads(node.left) + columnReads(node.right);
  if ("call" in node)
    return node.arguments.reduce(
      (sum, each) => sum + columnReads(each),
      isAggregate(node) && node.call !== "count" ? 1 : 0,
    );
  return 0;
};

/**
 * The steps one scenario takes on one series row (D8): every row formula's
 * nodes, and one for each aggregate an output works over the rows.
 */
export const stepsPerRow = (
  rows: readonly Pick<ScenarioFormula, "node">[],
  outputs: readonly Pick<ScenarioFormula, "node">[],
) =>
  rows.reduce((sum, row) => sum + formulaNodes(row.node), 0) +
  outputs.reduce((sum, output) => sum + columnReads(output.node), 0);

export type ScenarioModel = {
  series: {
    by: string;
    dataset: string | null;
    metrics: MetricName[];
    maxRows: number;
  };
  inputs: ScenarioInput[];
  scenarios: Scenario[];
  rows: ScenarioFormula[];
  outputs: ScenarioOutput[];
  chart: { lines: string[]; scenarioLine: string } | null;
  /** The steps one scenario takes on one row, and the most the block may take (D8). */
  steps: { perRow: number; max: number };
};

/** The most steps a block can take: every scenario over `max_rows` rows (D8). */
export const declaredSteps = (
  model: Pick<ScenarioModel, "series" | "scenarios" | "steps">,
) => model.series.maxRows * model.scenarios.length * model.steps.perRow;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const recordOf = (value: unknown): Record<string, unknown> =>
  isRecord(value) ? value : {};
const listOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];
const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null;
const numeric = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const metricName = (value: unknown): MetricName | null => {
  if (typeof value === "string") return { metric: value };
  const entry = recordOf(value);
  const metric = text(entry.metric);
  if (metric === null) return null;
  const dataset = text(entry.dataset);
  return dataset === null ? { metric } : { metric, dataset };
};

/** A model problem: the formula error with the block field it belongs to. */
export class ScenarioError extends Error {
  constructor(
    readonly field: string,
    override readonly cause: FormulaError,
    /** The measured value, the rule and a fix, for a limit the block passes. */
    readonly detail?: { value: number; rule: string; suggestion: string },
  ) {
    super(`${field}: ${cause.message}`);
    this.name = "ScenarioError";
  }
}

const count = (value: number) => value.toLocaleString("en-GB");

/** The refusal of a block that may take more steps than it allows (D8). */
function tooManySteps(
  model: Pick<ScenarioModel, "series" | "scenarios" | "steps">,
  rowCount: number,
) {
  const { perRow, max } = model.steps;
  const scenarios = model.scenarios.length;
  const steps = rowCount * scenarios * perRow;
  const fits = Math.floor(max / Math.max(1, scenarios * perRow));
  return new ScenarioError(
    "max_steps",
    new FormulaError(
      "too_many_steps",
      `${count(rowCount)} rows × ${String(scenarios)} scenarios × ${String(perRow)} steps a row is ${count(steps)} formula steps, more than max_steps ${count(max)}.`,
      0,
    ),
    {
      value: steps,
      rule: `A scenario block takes at most max_steps formula steps (default ${count(SCENARIO_STEPS.default)}, at most ${count(SCENARIO_STEPS.max)}): series.max_rows × scenarios × the nodes of every row formula and each aggregate of an output.`,
      suggestion:
        fits >= SCENARIO_ROWS.min
          ? `Set series.max_rows to ${String(fits)}, or take fewer scenarios or shorter row formulas.`
          : "Take fewer scenarios or shorter row formulas.",
    },
  );
}

/**
 * The refusal of a page whose scenario blocks may take more steps together
 * than `max_scenario_steps` allows, or null when they fit (D8). `total` is
 * the sum of each block's declared steps.
 */
export function tooManyPageSteps(total: number, ceiling: number) {
  if (total <= ceiling) return null;
  return new ScenarioError(
    "max_scenario_steps",
    new FormulaError(
      "too_many_steps",
      `The page's scenario blocks may take ${count(total)} formula steps together, more than max_scenario_steps ${count(ceiling)}.`,
      0,
    ),
    {
      value: total,
      rule: `A page's scenario blocks take at most max_scenario_steps formula steps together (default ${count(SCENARIO_PAGE_STEPS.default)}, at most ${count(SCENARIO_PAGE_STEPS.max)}): the sum of every block's series.max_rows × scenarios × steps a row.`,
      suggestion:
        total <= SCENARIO_PAGE_STEPS.max
          ? `Set max_scenario_steps to ${count(total)} on the page.`
          : `Lower series.max_rows or max_steps on the page's scenario blocks so they total at most ${count(SCENARIO_PAGE_STEPS.max)}.`,
    },
  );
}

/**
 * The scenario block's model from its inputs, as the page file or the built
 * catalog holds them. Every formula is parsed and its names checked in
 * order; a ScenarioError names the first that cannot work. `mb check`
 * refuses the same page first, so a built page never fails here.
 */
export function scenarioModel(
  inputs: Readonly<Record<string, unknown>>,
): ScenarioModel {
  const series = recordOf(inputs.series);
  const metrics = listOf(series.metrics).flatMap(
    (each) => metricName(each) ?? [],
  );
  const declaredInputs = listOf(inputs.inputs).flatMap(
    (each): ScenarioInput[] => {
      const entry = recordOf(each);
      const name = text(entry.name);
      if (name === null) return [];
      const fallback = entry.default;
      const metric = isRecord(fallback) ? metricName(fallback.metric) : null;
      const number = numeric(fallback);
      const min = numeric(entry.min);
      const max = numeric(entry.max);
      const step = numeric(entry.step);
      return [
        {
          name,
          label: text(entry.label) ?? name,
          format: text(entry.format),
          default: metric !== null ? { metric } : (number ?? 0),
          ...(min !== undefined && { min }),
          ...(max !== undefined && { max }),
          ...(step !== undefined && { step }),
        },
      ];
    },
  );
  const scope = {
    series: new Set(metrics.map((each) => each.metric)),
    inputs: new Set(declaredInputs.map((each) => each.name)),
    rows: new Set<string>(),
    outputs: new Set<string>(),
  };
  const parse = (field: string, formula: string) => {
    try {
      return parseFormula(formula);
    } catch (error) {
      if (error instanceof FormulaError) throw new ScenarioError(field, error);
      throw error;
    }
  };
  const rows = Object.entries(recordOf(inputs.rows)).map(
    ([name, formula]): ScenarioFormula => {
      const field = `rows.${name}`;
      const node = parse(field, text(formula) ?? "");
      const problem = formulaProblem(node, "row", scope);
      if (problem !== null) throw new ScenarioError(field, problem);
      scope.rows.add(name);
      return { name, formula: text(formula) ?? "", node };
    },
  );
  const outputs = listOf(inputs.outputs).flatMap(
    (each, index): ScenarioOutput[] => {
      const entry = recordOf(each);
      const name = text(entry.name);
      const formula = text(entry.formula);
      if (name === null || formula === null) return [];
      const field = `outputs.${String(index)}.formula`;
      const node = parse(field, formula);
      const problem = formulaProblem(node, "output", scope);
      if (problem !== null) throw new ScenarioError(field, problem);
      scope.outputs.add(name);
      return [
        {
          name,
          formula,
          node,
          label: text(entry.label) ?? name,
          format: text(entry.format),
        },
      ];
    },
  );
  const declaredScenarios = listOf(inputs.scenarios).flatMap(
    (each): Scenario[] => {
      const entry = recordOf(each);
      const name = text(entry.name);
      if (name === null) return [];
      return [
        {
          name,
          label: text(entry.label) ?? name,
          inputs: Object.fromEntries(
            Object.entries(recordOf(entry.inputs)).flatMap(([key, value]) => {
              const number = numeric(value);
              return number === undefined ? [] : [[key, number]];
            }),
          ),
        },
      ];
    },
  );
  const chart = recordOf(inputs.chart);
  const scenarioLine = text(chart.scenario_line);
  const maxRows = numeric(series.max_rows);
  const maxSteps = numeric(inputs.max_steps);
  const model: ScenarioModel = {
    series: {
      by: text(series.by) ?? "",
      dataset: text(series.dataset),
      metrics,
      maxRows:
        maxRows === undefined
          ? SCENARIO_ROWS.default
          : Math.max(SCENARIO_ROWS.min, Math.min(SCENARIO_ROWS.max, maxRows)),
    },
    inputs: declaredInputs,
    scenarios: declaredScenarios.length
      ? declaredScenarios
      : [{ name: "base", label: "Base", inputs: {} }],
    rows,
    outputs,
    chart:
      scenarioLine === null
        ? null
        : {
            lines: listOf(chart.lines).flatMap((each) => text(each) ?? []),
            scenarioLine,
          },
    steps: {
      perRow: stepsPerRow(rows, outputs),
      max:
        maxSteps === undefined
          ? SCENARIO_STEPS.default
          : Math.max(
              SCENARIO_STEPS.min,
              Math.min(SCENARIO_STEPS.max, maxSteps),
            ),
    },
  };
  // mb check refuses the same block first (pages.scenario_steps); this keeps
  // a page that skipped it from blocking a process for seconds.
  if (declaredSteps(model) > model.steps.max)
    throw tooManySteps(model, model.series.maxRows);
  return model;
}

/** A declared format as `formatValue` reads it: `currency` is the brand's currency. */
export const scenarioFormat = (format: string | null) =>
  format === "currency" ? "[$]#,##0.00" : format;

/** One row of the series: its `by` value and each metric's value. */
export type SeriesRow = {
  by: unknown;
  values: ReadonlyMap<string, Value>;
};

/**
 * One scenario's input values: the declared defaults (a metric default's
 * value from `metricDefaults`, by input name), then the scenario's own, then
 * the reader's edits.
 */
export function scenarioInputs(
  model: Pick<ScenarioModel, "inputs">,
  scenario: Pick<Scenario, "inputs">,
  metricDefaults: ReadonlyMap<string, Value>,
  edits: Readonly<Record<string, number>> = {},
): Map<string, Value> {
  const values = new Map<string, Value>();
  for (const input of model.inputs) {
    const declared =
      typeof input.default === "number"
        ? input.default
        : (metricDefaults.get(input.name) ?? null);
    const own = Object.hasOwn(scenario.inputs, input.name)
      ? scenario.inputs[input.name]
      : undefined;
    const edit = Object.hasOwn(edits, input.name)
      ? edits[input.name]
      : undefined;
    values.set(input.name, edit ?? own ?? declared);
  }
  return values;
}

/** A scenario worked out: each row column's values, and each output's value. */
export type ScenarioResult = {
  columns: Map<string, Value[]>;
  outputs: Map<string, Value>;
};

/**
 * Works one scenario out over the series' rows with its input values. A
 * series too long for `max_steps` across every scenario is refused before
 * any step (D8).
 */
export function evaluateScenario(
  model: Pick<
    ScenarioModel,
    "series" | "scenarios" | "rows" | "outputs" | "steps"
  >,
  series: readonly SeriesRow[],
  inputs: ReadonlyMap<string, Value>,
): ScenarioResult {
  if (
    series.length * model.scenarios.length * model.steps.perRow >
    model.steps.max
  )
    throw tooManySteps(model, series.length);
  const columns = new Map<string, Value[]>();
  for (const metric of model.series.metrics)
    columns.set(
      metric.metric,
      series.map((row) => row.values.get(metric.metric) ?? null),
    );
  for (const row of model.rows) columns.set(row.name, []);
  series.forEach((_, index) => {
    const value = (name: string): Value => {
      const column = columns.get(name);
      if (column !== undefined) return column[index] ?? null;
      return inputs.get(name) ?? null;
    };
    for (const row of model.rows)
      columns.get(row.name)?.push(evaluateRow(row.node, value));
  });
  const outputs = new Map<string, Value>();
  for (const output of model.outputs)
    outputs.set(
      output.name,
      evaluateOutput(
        output.node,
        (name) =>
          outputs.has(name)
            ? (outputs.get(name) ?? null)
            : (inputs.get(name) ?? null),
        (name) => columns.get(name) ?? [],
        series.length,
      ),
    );
  return { columns, outputs };
}
