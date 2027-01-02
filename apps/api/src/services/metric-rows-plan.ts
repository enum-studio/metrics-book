import type { ShowDataset } from "../semantic/types.js";

/**
 * Which rows make up a metric, read from the definition anfra showed
 * (docs/specs/2026-12-16-rows-behind-a-number.md, R1). This is a reading of
 * the definition's text, never a proof: metric-rows.ts compares every list it
 * plans with the number itself and says so when the two differ.
 *
 * A definition written in a way this reading does not model has no list. It
 * never guesses one.
 */

/** Why a number has no list of rows. The words for each are in metric-rows.ts. */
export type NoRows =
  | "many_parts"
  | "share_of_total"
  | "other_period"
  | "running_total"
  | "nested_totals"
  | "conditional"
  | "not_modelled";

/** How the rows of a list relate to its number. */
export type How =
  "sum" | "count" | "distinct" | "average" | "median" | "lowest" | "highest";

/** A `where(field == max(field))`, whose value the list must be held to. */
export type Pin = { field: string; aql: string };
export type ModelPair = readonly [string, string];

export type RowList = {
  kind: "list";
  how: How;
  /** The model whose rows these are. */
  model: string;
  /** On a distinct count, the field whose values are counted. */
  counted: string | null;
  /** What one row adds, as one AQL expression. */
  aql: string;
  /**
   * The number the rows are compared with. It is `aql`, but for a number that
   * ignores some filters (`of_all`): grouped by row it would repeat its total
   * on every row, so the rows are those of the same number without that step.
   */
  number: string;
  /** The fields whose filters `of_all` leaves out; null where it may be any field. */
  ignores: string[] | null;
  /** Every field the value's own conditions name. */
  conditions: string[];
  /** The governed metric or measure this is, when it is one whole. */
  name: string | null;
  /** The governed metric or measure whose rows a condition keeps some of. */
  narrows: string | null;
  /** The plain field whose empty rows add nothing, when there is one. */
  present: string | null;
  /** On a count and a distinct count, the field it counts. */
  of: string | null;
  /** Every field the value reads: the field a count counts is left out. */
  reads: string[];
  pins: Pin[];
  /**
   * The two models of every join the value sets for itself (with_relationships),
   * on or off; null where one is written in a way this reading cannot place.
   */
  switches: ModelPair[] | null;
  /**
   * The steps that pick the rows, in order, to count them by
   * (countOf); null where no one set of steps picks them.
   */
  steps: Step[] | null;
};
/** A `where` as its conditions, or another step as it is written. */
type Step = { where: string[] } | { text: string };
export type NoList = {
  kind: "none";
  why: NoRows;
  aql: string;
  name: string | null;
};
export type Part = RowList | NoList;
export type RowPlan = {
  /**
   * Every governed metric whose definition this plan was read from, the one
   * asked for first. The plan tells what each of them is built on.
   */
  metrics: string[];
} & (
  | {
      /** One list whose rows give the number itself. */
      kind: "whole";
      part: Part;
    }
  | {
      /** The number is worked out from these. */
      kind: "parts";
      parts: Part[];
    }
);

/** More parts than this is a report, not a number's two or three pieces. */
export const MAX_PARTS = 8;
const MAX_DEPTH = 24;

type Token = { text: string; kind: "word" | "value" | "mark"; at: number };
type Node =
  | { kind: "name"; name: string; from: number; to: number }
  | { kind: "value"; from: number; to: number }
  | {
      kind: "call";
      name: string;
      args: { label: string | null; node: Node }[];
      from: number;
      to: number;
    }
  | { kind: "pipe"; input: Node; call: Node; from: number; to: number }
  | {
      kind: "operation";
      operator: string;
      sides: Node[];
      from: number;
      to: number;
    };
type Call = Extract<Node, { kind: "call" }>;

const TOKEN =
  /(?<space>\s+|\/\/[^\n]*|--[^\n]*|\/\*[\s\S]*?\*\/)|(?<text>'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")|(?<date>@\([^()]*\)|@[\w:.+-]+)|(?<number>\d+(?:\.\d+)?)|(?<word>[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)|(?<mark>==|!=|<=|>=|[-+*/<>|(),:[\]])/uy;

const UNIT = /^(?:year|quarter|month|week|day|hour|minute|second)s?$/u;

/** Thrown inside the reading only: the text is not one it models. */
class Unread extends Error {}

function tokens(text: string): Token[] {
  const found: Token[] = [];
  const scan = new RegExp(TOKEN.source, TOKEN.flags);
  while (scan.lastIndex < text.length) {
    const at = scan.lastIndex;
    const groups = scan.exec(text)?.groups;
    if (groups === undefined) throw new Unread();
    if (groups.space !== undefined) continue;
    const value = groups.text ?? groups.date ?? groups.number;
    if (value !== undefined) found.push({ text: value, kind: "value", at });
    else if (groups.word !== undefined)
      found.push({
        text: groups.word,
        kind: ["true", "false", "null"].includes(groups.word)
          ? "value"
          : "word",
        at,
      });
    else found.push({ text: groups.mark ?? "", kind: "mark", at });
  }
  return found;
}

// Weakest first. A pipe takes everything before it in its bracket or
// argument, so it is weaker than all of these.
const LEVELS: readonly (readonly string[])[] = [
  ["or"],
  ["and"],
  ["==", "!=", "<", ">", "<=", ">=", "is", "in", "not", "like", "ilike"],
  ["+", "-"],
  ["*", "/"],
];

function parse(text: string): Node {
  const list = tokens(text);
  let next = 0;
  const end = () => {
    const last = list[next - 1];
    return last === undefined ? 0 : last.at + last.text.length;
  };
  const peek = (mark: string) => {
    const token = list[next];
    return token?.kind !== "value" && token?.text === mark;
  };
  const take = (mark: string) => {
    if (!peek(mark)) return false;
    next++;
    return true;
  };
  const need = (mark: string) => {
    if (!take(mark)) throw new Unread();
  };
  let depth = 0;
  const deeper = <T>(read: () => T): T => {
    if (++depth > 200) throw new Unread();
    const value = read();
    depth--;
    return value;
  };
  const expression = (): Node =>
    deeper(() => {
      let node = level(0);
      while (take("|")) {
        const call = primary();
        if (call.kind !== "call") throw new Unread();
        node = {
          kind: "pipe",
          input: node,
          call,
          from: node.from,
          to: call.to,
        };
      }
      return node;
    });
  const level = (at: number): Node => {
    const operators = LEVELS[at];
    if (operators === undefined) return primary();
    let node = level(at + 1);
    for (;;) {
      const operator = operators.find(peek);
      if (operator === undefined) return node;
      next++;
      // `is not null` and `not in` are one comparison.
      while (["is", "not"].includes(operator) && (take("not") || take("in")));
      const right = level(at + 1);
      node = {
        kind: "operation",
        operator,
        sides: [node, right],
        from: node.from,
        to: right.to,
      };
    }
  };
  const primary = (): Node => {
    const token = list[next];
    if (token === undefined) throw new Unread();
    const from = token.at;
    if (token.kind === "value") {
      next++;
      // `-1 year`, as interval() writes a span.
      if (UNIT.test(list[next]?.text ?? "")) next++;
      return { kind: "value", from, to: end() };
    }
    if (take("(")) {
      const inner = expression();
      need(")");
      return { ...inner, from, to: end() };
    }
    if (take("[")) {
      const sides: Node[] = [];
      while (!peek("]")) {
        sides.push(expression());
        if (!take(",")) break;
      }
      need("]");
      return { kind: "operation", operator: "list", sides, from, to: end() };
    }
    if (take("-") || take("not")) {
      const inner = primary();
      return {
        kind: "operation",
        operator: token.text === "-" ? "negate" : "not",
        sides: [inner],
        from,
        to: end(),
      };
    }
    if (token.kind !== "word") throw new Unread();
    next++;
    if (!take("(")) return { kind: "name", name: token.text, from, to: end() };
    const args: Call["args"] = [];
    while (!peek(")")) {
      const label =
        list[next]?.kind === "word" && list[next + 1]?.text === ":"
          ? (list[next]?.text ?? null)
          : null;
      if (label !== null) next += 2;
      args.push({ label, node: expression() });
      if (!take(",")) break;
    }
    need(")");
    return { kind: "call", name: token.text, args, from, to: end() };
  };
  const node = expression();
  if (next !== list.length) throw new Unread();
  return node;
}

const AGGREGATES: Readonly<Record<string, How>> = {
  sum: "sum",
  count: "count",
  count_distinct: "distinct",
  avg: "average",
  average: "average",
  median: "median",
  min: "lowest",
  max: "highest",
};

/** What stays itself when each row's value is multiplied by a fixed number. */
const SCALES: ReadonlySet<How> = new Set(["sum", "average", "median"]);

/** Why a number that goes through one of these functions has no list. */
const NO_LIST: Readonly<Record<string, NoRows>> = {
  of_all_except: "share_of_total",
  percent_of_total: "share_of_total",
  relative_period: "other_period",
  exact_period: "other_period",
  previous: "other_period",
  next: "other_period",
  period_to_date: "running_total",
  trailing_period: "running_total",
  running_total: "running_total",
  moving_calculation: "running_total",
  window_sum: "running_total",
  window_avg: "running_total",
  window_count: "running_total",
  window_min: "running_total",
  window_max: "running_total",
  rank: "running_total",
  dimensionalize: "nested_totals",
  group: "nested_totals",
  select: "nested_totals",
  unique: "nested_totals",
  top: "nested_totals",
  bottom: "nested_totals",
  keep_grains: "nested_totals",
  grain: "nested_totals",
  case: "conditional",
  if: "conditional",
};

/** What an expression is, before it is laid out as a plan. */
type Shape =
  Part | { kind: "parts"; parts: Part[] } | { kind: "constant"; aql: string };

const additive = (shape: Shape): shape is RowList =>
  shape.kind === "list" && (shape.how === "sum" || shape.how === "count");
const partsOf = (shape: Shape): Part[] =>
  shape.kind === "parts"
    ? shape.parts
    : shape.kind === "constant"
      ? []
      : [shape];
const unique = <T>(values: readonly T[]) => [...new Set(values)];

/**
 * The plan of one metric. `keys` is each model's primary key field, so a
 * distinct count of a key is the count it is.
 */
export const planRows = (
  definition: ShowDataset,
  metric: string,
  keys: ReadonlyMap<string, string>,
): RowPlan => planOf(definition, metric, keys, false);

/** What only reshapes the numbers it is given: each row's, from that row's alone. */
const GUARDS: ReadonlySet<string> = new Set([
  "case",
  "round",
  "abs",
  "nullif",
  "safe_divide",
]);

/**
 * `planRows`, and for `rowFacts` alone also the numbers inside a guard, its
 * conditions too (`guarded`). They say what the number is made of. They are no
 * list of its rows, so the rows panel never reads a plan made this way.
 */
function planOf(
  definition: ShowDataset,
  metric: string,
  keys: ReadonlyMap<string, string>,
  guarded: boolean,
): RowPlan {
  const models = new Set((definition.models ?? []).map(({ name }) => name));
  const texts = new Map<string, string | undefined>([
    ...(definition.metrics ?? []).map(
      (field) => [field.name, field.definition] as const,
    ),
    ...(definition.models ?? []).flatMap((model) =>
      model.fields
        .filter((field) => field.role === "measure")
        .map(
          (field) => [`${model.name}.${field.name}`, field.definition] as const,
        ),
    ),
  ]);
  const written = new Map([
    ...texts,
    ...(definition.models ?? []).flatMap((model) =>
      model.fields.map(
        (field) => [`${model.name}.${field.name}`, field.definition] as const,
      ),
    ),
  ]);
  const governed = new Set((definition.metrics ?? []).map(({ name }) => name));
  const opened = new Set<string>();
  /** A definition's text, noted as read when it is a governed metric's. */
  const textOf = (name: string) => {
    if (governed.has(name)) opened.add(name);
    return texts.get(name);
  };
  const none = (why: NoRows, aql: string): NoList => ({
    kind: "none",
    why,
    aql,
    name: null,
  });

  const named = (name: string, depth: number): Shape => {
    const text = textOf(name);
    if (text === undefined || depth > MAX_DEPTH)
      return none("not_modelled", name);
    let shape: Shape;
    try {
      shape = read(parse(text), text, depth + 1);
    } catch (error) {
      if (!(error instanceof Unread)) throw error;
      shape = none("not_modelled", name);
    }
    return shape.kind === "list" || shape.kind === "none"
      ? {
          ...shape,
          name,
          ...(shape.kind === "list" && shape.number !== shape.aql
            ? { number: name }
            : { aql: name, number: name }),
        }
      : shape;
  };

  /**
   * Every `model.field` an expression names, measures followed to theirs. A
   * bare name that is no metric is a field this reading cannot place, so what
   * names one is not read at all.
   */
  const fieldsIn = (node: Node, depth = 0): string[] => {
    if (depth > MAX_DEPTH) throw new Unread();
    switch (node.kind) {
      case "value":
        return [];
      case "name": {
        const text = textOf(node.name);
        if (text !== undefined) return fieldsIn(parse(text), depth + 1);
        if (!node.name.includes(".")) throw new Unread();
        return [node.name];
      }
      case "call":
        return node.args.flatMap((arg) => fieldsIn(arg.node, depth + 1));
      case "pipe":
        return [
          ...fieldsIn(node.input, depth + 1),
          ...fieldsIn(node.call, depth + 1),
        ];
      case "operation":
        return node.sides.flatMap((side) => fieldsIn(side, depth + 1));
    }
  };

  /** The fields an expression names, or null where one cannot be placed. */
  const placed = (nodes: readonly Node[]): string[] | null => {
    try {
      return unique(nodes.flatMap((node) => fieldsIn(node)));
    } catch (error) {
      if (!(error instanceof Unread)) throw error;
      return null;
    }
  };

  const aggregate = (call: Call, text: string, over: string | null): Shape => {
    const aql =
      over === null
        ? text.slice(call.from, call.to)
        : `${over} | ${text.slice(call.from, call.to)}`;
    const how = AGGREGATES[call.name];
    const [first, second] = call.args.map((arg) => arg.node);
    if (how === undefined || first === undefined || call.args.length > 2)
      return none("not_modelled", aql);
    // sum(model, expression) and model | sum(expression).
    const source =
      over ??
      (first.kind === "name" && models.has(first.name) ? first.name : null);
    const value = source === null ? first : over === null ? second : first;
    if (value === undefined) return none("not_modelled", aql);
    if (source === null && second !== undefined)
      return none("not_modelled", aql);
    const field =
      value.kind === "name" && !texts.has(value.name) ? value.name : null;
    const fields = placed([value]);
    if (fields === null) return none("not_modelled", aql);
    // A total inside one is of other rows than the group's: rowFacts tells them apart.
    if (guarded && totals(value)) return none("nested_totals", aql);
    // An aggregate of an aggregate, or of anything that is no plain field.
    if (
      value.kind === "pipe" ||
      fields.length === 0 ||
      (field === null && hasCall(value, (name) => name in AGGREGATES))
    )
      return none("nested_totals", aql);
    if (source === null && field === null) return none("nested_totals", aql);
    const model = source ?? field?.split(".")[0] ?? "";
    if (!models.has(model)) return none("not_modelled", aql);
    const counts = how === "count" || how === "distinct";
    // One row per counted value only where the value is a field of its own.
    if (counts && field === null) return none("not_modelled", aql);
    const key = keys.get(model);
    const isKey =
      key !== undefined && field === `${model}.${key}` && source === null;
    return {
      kind: "list",
      how: how === "distinct" && isKey ? "count" : how,
      model,
      counted: how === "distinct" && !isKey ? field : null,
      aql,
      number: aql,
      ignores: [],
      conditions: [],
      name: null,
      narrows: null,
      present: isKey ? null : how === "sum" ? null : field,
      of: counts ? field : null,
      reads: counts ? [] : fields,
      pins: [],
      switches: switchesIn([value]),
      steps: [],
    };
  };

  /** The joins a with_relationships sets: `a.x > b.y`, or relationship(a.x > b.y, true). */
  const switchesOf = (call: Call): ModelPair[] | null => {
    const found: ModelPair[] = [];
    for (const { label, node } of call.args) {
      const join =
        node.kind === "call" && node.name === "relationship"
          ? node.args[0]?.node
          : node;
      const ends =
        label === null && join?.kind === "operation"
          ? join.sides.flatMap((side) =>
              side.kind === "name" ? [side.name.split(".")] : [],
            )
          : [];
      const [from, to] = ends;
      // A relationship named as a text does not say its models.
      if (from?.length !== 2 || to?.length !== 2 || ends.length !== 2)
        return null;
      found.push([from[0] ?? "", to[0] ?? ""]);
    }
    return found;
  };

  /**
   * The joins expressions set for themselves inside what they read, in their own
   * text or in that of a field they are built on.
   */
  const switchesIn = (
    nodes: readonly Node[],
    seen = new Set<string>(),
  ): ModelPair[] | null =>
    bothOf(
      nodes.flatMap((node) => [
        ...callsIn(node)
          .filter(({ name }) => name === "with_relationships")
          .map(switchesOf),
        ...namesIn(node).map((name) => {
          const text = written.get(name);
          if (text === undefined || seen.has(name)) return [];
          seen.add(name);
          try {
            return switchesIn([parse(text)], seen);
          } catch (error) {
            if (!(error instanceof Unread)) throw error;
            // A column's SQL joins nothing.
            return text.includes("with_relationships") ? null : [];
          }
        }),
      ]),
    );

  /** The `field == max(field)` conditions of a `where`. */
  const pinsOf = (call: Call, text: string): Pin[] =>
    call.args.flatMap(({ node }) => {
      if (node.kind !== "operation" || node.operator !== "==") return [];
      const [left, right] = node.sides;
      for (const [field, latest] of [
        [left, right],
        [right, left],
      ])
        if (
          field?.kind === "name" &&
          latest?.kind === "call" &&
          (latest.name === "max" || latest.name === "min") &&
          latest.args.length === 1 &&
          latest.args[0]?.node.kind === "name" &&
          latest.args[0].node.name === field.name
        )
          return [
            { field: field.name, aql: text.slice(latest.from, latest.to) },
          ];
      return [];
    });

  /** Whether a condition compares a total, which each row would answer anew. */
  const totals = (node: Node): boolean =>
    hasCall(
      node,
      (name) =>
        name in AGGREGATES ||
        (name in NO_LIST && NO_LIST[name] !== "conditional"),
    ) || namesIn(node).some((name) => texts.has(name));

  /** The fields whose filters an `of_all` leaves out, or null where it may be any. */
  const ignoredBy = (call: Call, text: string): string[] | null => {
    const named: string[] = [];
    for (const { label, node } of call.args) {
      const written = text.slice(node.from, node.to);
      // Its filters stay, and only the grain widens.
      if (label === "keep_filters" && written === "true") return [];
      if (label === "keep_filters" && written === "false") continue;
      // A whole model takes filters on other models with it.
      if (label !== null || node.kind !== "name" || !node.name.includes("."))
        return null;
      named.push(node.name);
    }
    return named.length === 0 ? null : named;
  };

  const piped = (part: Part, call: Call, text: string): Part => {
    const step = text.slice(call.from, call.to);
    // A pipe takes everything before it, so a sum of two keeps its brackets.
    const aql = `(${part.aql}) | ${step}`;
    if (part.kind === "none") return { ...part, aql, name: null };
    const where = call.name === "where";
    const number = `(${part.number}) | ${step}`;
    if (call.name === "of_all") {
      const ignored = ignoredBy(call, text);
      const ignores =
        ignored && part.ignores && unique([...part.ignores, ...ignored]);
      return { ...part, number, ignores, name: null };
    }
    const pins = where ? pinsOf(call, text) : [];
    let { reads, conditions } = part;
    if (where) {
      const fields = placed(call.args.map((arg) => arg.node));
      if (fields === null) return none("not_modelled", aql);
      reads = unique([...reads, ...fields]);
      conditions = unique([...conditions, ...fields]);
      // Only a latest or earliest value alone is one the rows can be held to.
      if (call.args.filter((arg) => totals(arg.node)).length > pins.length)
        return none("conditional", aql);
    }
    return {
      ...part,
      aql,
      number,
      name: null,
      narrows: where ? (part.name ?? part.narrows) : part.narrows,
      reads,
      conditions,
      switches: bothOf([
        part.switches,
        where
          ? switchesIn(call.args.map((arg) => arg.node))
          : call.name === "with_relationships"
            ? switchesOf(call)
            : [],
      ]),
      steps: part.steps && [
        ...part.steps,
        where
          ? {
              where: call.args.map(({ node }) =>
                text.slice(node.from, node.to),
              ),
            }
          : { text: step },
      ],
      pins: [
        ...part.pins.map((pin) => ({ ...pin, aql: `${pin.aql} | ${step}` })),
        ...pins,
      ],
    };
  };

  const combined = (aql: string, shapes: readonly Shape[]): Shape => {
    const lists = shapes.filter((shape) => shape.kind !== "constant");
    const [first] = lists;
    if (first === undefined) return { kind: "constant", aql };
    const numberOf = (shape: RowList) => shape.number !== shape.aql;
    // Sums and counts over one model add up row by row as they are written.
    if (
      lists.length === shapes.length &&
      additive(first) &&
      lists.every(
        (shape) =>
          additive(shape) &&
          shape.model === first.model &&
          !numberOf(shape) &&
          shape.pins.length === 0,
      )
    )
      return {
        ...first,
        how: "sum",
        aql,
        number: aql,
        name: null,
        narrows: null,
        present: null,
        of: null,
        conditions: unique(
          lists.flatMap((shape) => (additive(shape) ? shape.conditions : [])),
        ),
        // A count in a sum is read like any other value.
        reads: unique(
          lists.flatMap((shape) =>
            additive(shape)
              ? [...shape.reads, ...(shape.of === null ? [] : [shape.of])]
              : [],
          ),
        ),
        switches: bothOf(
          lists.map((shape) => (additive(shape) ? shape.switches : null)),
        ),
        steps: eitherOf(
          lists.map((shape) => (additive(shape) ? shape.steps : null)),
        ),
      };
    return { kind: "parts", parts: shapes.flatMap(partsOf) };
  };

  const madeOf = (aql: string, shapes: readonly Shape[]): Shape => {
    const parts = shapes.flatMap(partsOf);
    return parts.length === 0
      ? { kind: "constant", aql }
      : { kind: "parts", parts };
  };

  function read(node: Node, text: string, depth: number): Shape {
    if (depth > MAX_DEPTH) return none("not_modelled", text);
    const aql = text.slice(node.from, node.to);
    switch (node.kind) {
      case "value":
        return { kind: "constant", aql };
      case "name":
        return named(node.name, depth);
      case "operation": {
        const shapes = node.sides.map((side) => read(side, text, depth + 1));
        const [left, right] = shapes;
        switch (node.operator) {
          case "negate":
            // Less than no rows: the count is the part its rows come to.
            return left?.kind === "list" && left.how !== "sum"
              ? { kind: "parts", parts: [left] }
              : combined(aql, shapes);
          case "+":
          case "-":
            return combined(aql, shapes);
          case "*":
          case "/": {
            if (left === undefined || right === undefined)
              return none("not_modelled", aql);
            const scaled =
              right.kind === "constant"
                ? left
                : left.kind === "constant" && node.operator === "*"
                  ? right
                  : undefined;
            // A total times a fixed number is still the sum of its rows, and
            // an average or a median theirs. A count no longer is one, and
            // below 0 the lowest row gives the highest value.
            if (scaled !== undefined)
              return scaled.kind === "list" &&
                scaled.number === scaled.aql &&
                SCALES.has(scaled.how)
                ? { ...scaled, aql, number: aql, name: null, narrows: null }
                : scaled.kind === "constant"
                  ? { kind: "constant", aql }
                  : { kind: "parts", parts: partsOf(scaled) };
            return { kind: "parts", parts: shapes.flatMap(partsOf) };
          }
          default:
            // A comparison, or several of them, in a guard's condition.
            return guarded ? madeOf(aql, shapes) : none("not_modelled", aql);
        }
      }
      case "call": {
        if (guarded && GUARDS.has(node.name))
          return madeOf(
            aql,
            node.args.map((arg) => read(arg.node, text, depth + 1)),
          );
        const why = NO_LIST[node.name];
        if (why !== undefined) return none(why, aql);
        if (node.name in AGGREGATES) return aggregate(node, text, null);
        const shapes = () =>
          node.args.map((arg) => read(arg.node, text, depth + 1));
        if (node.name === "safe_divide" && node.args.length === 2)
          return { kind: "parts", parts: shapes().flatMap(partsOf) };
        if (node.name === "coalesce" && node.args.length === 2) {
          // The fallback of an empty total adds no row.
          const [value, fallback] = shapes();
          if (value !== undefined && fallback?.kind === "constant")
            return value;
        }
        return none("not_modelled", aql);
      }
      case "pipe": {
        const { input, call } = node;
        if (call.kind !== "call") return none("not_modelled", aql);
        const why = NO_LIST[call.name];
        if (why !== undefined) return none(why, aql);
        if (call.name in AGGREGATES)
          return input.kind === "name" && models.has(input.name)
            ? aggregate(call, text, input.name)
            : none("nested_totals", aql);
        if (!["where", "with_relationships", "of_all"].includes(call.name))
          return none("not_modelled", aql);
        const shape = read(input, text, depth + 1);
        if (shape.kind === "constant") return shape;
        return shape.kind === "parts"
          ? {
              kind: "parts",
              parts: shape.parts.map((part) => piped(part, call, text)),
            }
          : piped(shape, call, text);
      }
    }
  }

  const shape = named(metric, 0);
  const metrics = [...opened];
  if (shape.kind === "constant")
    return {
      kind: "whole",
      part: { ...none("not_modelled", metric), name: metric },
      metrics,
    };
  if (shape.kind !== "parts") return { kind: "whole", part: shape, metrics };
  // A metric divided by itself over another period, and the like, names one
  // part twice. It is listed once.
  const parts = [
    ...new Map(
      shape.parts.map((part) => [
        part.kind === "list" ? part.number : part.aql,
        part,
      ]),
    ).values(),
  ];
  // A total divided by itself without a filter is a share of a whole.
  const shared = parts.some(
    (part) =>
      part.kind === "list" &&
      part.number !== part.aql &&
      parts.some(
        (other) =>
          other.kind === "list" &&
          other.number === other.aql &&
          other.aql === part.aql,
      ),
  );
  if (shared)
    return {
      kind: "whole",
      part: { ...none("share_of_total", metric), name: metric },
      metrics,
    };
  const refused = parts.find((part) => part.kind === "none");
  if (parts.length === 0 || parts.length > MAX_PARTS)
    return {
      kind: "whole",
      part: {
        ...none(parts.length === 0 ? "not_modelled" : "many_parts", metric),
        name: metric,
      },
      metrics,
    };
  if (refused?.kind === "none" && parts.every((part) => part.kind === "none"))
    return {
      kind: "whole",
      part: { ...refused, aql: metric, name: metric },
      metrics,
    };
  return { kind: "parts", parts, metrics };
}

/** What a table's row menu may lead to, and every governed metric it was read from. */
export type RowFacts = { own: boolean; listed: boolean; metrics: string[] };

// A dataset's definitions are replaced, never changed, when anfra shows them
// again, so each metric is read once per definition object, not on every view.
const factsOf = new WeakMap<ShowDataset, Map<string, RowFacts>>();

/**
 * What a table's row menu may lead to (`row` of a page's metric descriptor).
 * `own`: the number of one group is what the metric gives when the page is
 * filtered to that group, so a trend or a split of the row is of that number.
 * It holds for sums, counts, averages and the like of rows, and what is worked
 * out from them, a guard such as `case(when: orders < 20, ...)` or `round`
 * included. A share, a running total, a step that leaves a filter out
 * (`of_all`), a latest day and anything this reading does not model do not say so.
 * `listed`: some list of rows is behind the number, so the api does not refuse
 * every one (NO_LIST).
 *
 * The same for every reader: whether this one may be told is the caller's to
 * ask, of each of `metrics`.
 */
export function rowFacts(definition: ShowDataset, metric: string): RowFacts {
  let known = factsOf.get(definition);
  if (known === undefined)
    factsOf.set(definition, (known = new Map<string, RowFacts>()));
  const kept = known.get(metric);
  if (kept !== undefined) return kept;
  const plan = planRows(definition, metric, new Map());
  const inside = planOf(definition, metric, new Map(), true);
  const facts = {
    own: everyPart(inside).every(
      (part) =>
        part.kind === "list" &&
        part.number === part.aql &&
        part.pins.length === 0,
    ),
    listed: everyPart(plan).some((part) => part.kind === "list"),
    metrics: unique([...plan.metrics, ...inside.metrics]),
  };
  known.set(metric, facts);
  return facts;
}
const everyPart = (plan: RowPlan) =>
  plan.kind === "whole" ? [plan.part] : plan.parts;

/** Every join one of these sets, or null where one of them cannot be read. */
const bothOf = (lists: readonly (ModelPair[] | null)[]): ModelPair[] | null =>
  lists.reduce((all, each) => all && each && [...all, ...each], []);

/** The steps that pick every row one of these picks, or null where none can be written. */
function eitherOf(lists: readonly (Step[] | null)[]): Step[] | null {
  const [first] = lists;
  if (first === undefined || first === null) return null;
  const same = JSON.stringify(first);
  if (lists.every((steps) => JSON.stringify(steps) === same)) return first;
  const conditions: string[] = [];
  for (const steps of lists) {
    if (steps === null) return null;
    const all: string[] = [];
    for (const step of steps) {
      if (!("where" in step)) return null;
      all.push(...step.where);
    }
    // One of them picks every row.
    if (all.length === 0) return [];
    conditions.push(`(${all.map((each) => `(${each})`).join(" and ")})`);
  }
  return [{ where: [conditions.join(" or ")] }];
}

/**
 * How many rows the list has with the columns of its own model alone, as one
 * AQL expression beside the number. A count's own value says it, and so does a
 * distinct count's. Null where it cannot be written.
 */
export function countOf(part: RowList, key: string): string | null {
  if (part.how === "count" || part.how === "distinct") return part.aql;
  if (part.steps === null) return null;
  const steps = [
    ...part.steps,
    ...(part.present === null
      ? []
      : [{ where: [`${part.present} is not null`] }]),
  ].map((step) =>
    "where" in step ? `where(${step.where.join(", ")})` : step.text,
  );
  return [`count(${key})`, ...steps].join(" | ");
}

/** Every name an expression writes. */
function namesIn(node: Node): string[] {
  switch (node.kind) {
    case "name":
      return [node.name];
    case "call":
      return node.args.flatMap((arg) => namesIn(arg.node));
    case "pipe":
      return [...namesIn(node.input), ...namesIn(node.call)];
    case "operation":
      return node.sides.flatMap(namesIn);
    case "value":
      return [];
  }
}

/** Every call an expression makes. */
function callsIn(node: Node): Call[] {
  switch (node.kind) {
    case "call":
      return [node, ...node.args.flatMap((arg) => callsIn(arg.node))];
    case "pipe":
      return [...callsIn(node.input), ...callsIn(node.call)];
    case "operation":
      return node.sides.flatMap(callsIn);
    default:
      return [];
  }
}

const hasCall = (node: Node, named: (name: string) => boolean): boolean =>
  callsIn(node).some(({ name }) => named(name));
