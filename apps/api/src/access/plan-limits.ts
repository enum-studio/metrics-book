import type { PlanExpressionOperand } from "@cerbos/core";
import type { AttributeValue, Plan } from "./authorize.js";

/** How a stated value is compared, as Cerbos compares it. */
export const LIMIT_OPS = ["<", "<=", ">", ">=", "==", "!=", "in"] as const;
type Scalar = string | number | boolean;

/** One condition that must hold: a typed field, a column or a total against a value. */
export type PlainLimit = {
  /** `fields.<name>`, `row.<column>` or `totals.<name>`. */
  subject: string;
  op: (typeof LIMIT_OPS)[number];
  value: Scalar | Scalar[];
};

/** What was read of a plan. */
export type PlanReading = {
  /** False where no value could pass. */
  allowed: boolean;
  limits: PlainLimit[];
  /** Cerbos left a condition that is not among the limits. */
  more: boolean;
};

export const NO_LIMIT: PlanReading = { allowed: true, limits: [], more: false };
export const DENIED: PlanReading = { allowed: false, limits: [], more: false };
/** Something decides, and nothing certain can be said of it. */
export const UNREAD: PlanReading = { allowed: true, limits: [], more: true };

/** Every name a whole subject has in a plan, and nothing shorter or longer. */
const SUBJECT =
  /^(?:request\.resource|R)\.attr\.((?:fields|row|totals)\.[A-Za-z_]\w*)$/u;

const COMPARISONS = {
  lt: "<",
  le: "<=",
  gt: ">",
  ge: ">=",
  eq: "==",
  ne: "!=",
} as const;
/** The same comparison read from the other side. */
const TURNED = {
  "<": ">",
  "<=": ">=",
  ">": "<",
  ">=": "<=",
  "==": "==",
  "!=": "!=",
} as const;

const isScalar = (value: unknown): value is Scalar =>
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value));

const subjectOf = (node: PlanExpressionOperand | undefined) =>
  node !== undefined && "name" in node
    ? SUBJECT.exec(node.name)?.[1]
    : undefined;

/** The values of a list, written whole or one by one; undefined for another. */
function listOf(node: PlanExpressionOperand | undefined): Scalar[] | undefined {
  if (node === undefined || "name" in node) return undefined;
  const values: unknown =
    "value" in node
      ? node.value
      : node.operator === "list"
        ? node.operands.map((each) => ("value" in each ? each.value : null))
        : undefined;
  return Array.isArray(values) && values.every(isScalar) ? values : undefined;
}

/** A comparison of one open value with a known one. */
function plain(node: PlanExpressionOperand): PlainLimit | undefined {
  if (!("operator" in node) || node.operands.length !== 2) return undefined;
  const [left, right] = node.operands;
  if (node.operator === "in") {
    const subject = subjectOf(left);
    const value = listOf(right);
    return subject === undefined || value === undefined
      ? undefined
      : { subject, op: "in", value };
  }
  if (!Object.hasOwn(COMPARISONS, node.operator)) return undefined;
  const written = COMPARISONS[node.operator as keyof typeof COMPARISONS];
  const first = subjectOf(left);
  const subject = first ?? subjectOf(right);
  const known = first === undefined ? left : right;
  if (subject === undefined || known === undefined || !("value" in known))
    return undefined;
  const { value } = known;
  const op = first === undefined ? TURNED[written] : written;
  // Text and dates have an order too, which is not a size to state.
  if (!isScalar(value) || (/[<>]/u.test(op) && typeof value !== "number"))
    return undefined;
  return { subject, op, value };
}

/** Whether the limit is a most. */
export const isUpper = ({ op }: PlainLimit) => op === "<" || op === "<=";
const isLower = ({ op }: PlainLimit) => op === ">" || op === ">=";

/** Whether bound a lets through less than b, both of one direction. */
export function tighter(a: PlainLimit, b: PlainLimit): boolean {
  if (a.value === b.value) return !a.op.endsWith("=") && b.op.endsWith("=");
  return isUpper(a) ? a.value < b.value : a.value > b.value;
}

function flat(operator: string, node: PlanExpressionOperand) {
  const found: PlanExpressionOperand[] = [];
  const walk = (each: PlanExpressionOperand) => {
    if ("operator" in each && each.operator === operator)
      each.operands.forEach(walk);
    else found.push(each);
  };
  walk(node);
  return found;
}

/** One of several bounds of one subject, in one direction: the loosest. */
function loosest(node: PlanExpressionOperand): PlainLimit | undefined {
  if (!("operator" in node) || node.operator !== "or") return undefined;
  const [first, ...rest] = flat("or", node).map(plain);
  if (first === undefined) return undefined;
  let found = first;
  for (const each of rest) {
    if (
      each?.subject !== first.subject ||
      !((isUpper(first) && isUpper(each)) || (isLower(first) && isLower(each)))
    )
      return undefined;
    if (tighter(found, each)) found = each;
  }
  return found;
}

/** Every variable below a node, whatever is done with it. */
function names(node: PlanExpressionOperand): string[] {
  if ("name" in node) return [node.name];
  return "operands" in node ? node.operands.flatMap(names) : [];
}

/**
 * The conditions of a plan that can be stated exactly, and whether there are
 * others. A number is worse too high than missing, so a subject that appears
 * anywhere this does not read (an `or` with a column, a `not`, a function) has
 * no limit here at all, even where a plain comparison bounds it too.
 *
 * Any other name left open says nothing of any subject. A value of the person
 * is known unless they lack it, and then no press passes. What a write to a
 * record does (`does`) may choose between two limits.
 *
 * A total and the field it sums (`sums`) limit the same press, so one that is not
 * read leaves neither a number. Only a most of a total is read.
 */
export function readPlan(
  plan: Plan,
  sums: ReadonlyMap<string, string> = new Map(),
): PlanReading {
  const { allowed, limits, more } = readConditions(plan, sums);
  const left = allowed ? settled(limits) : null;
  return left === null ? DENIED : { allowed, limits: left, more };
}

/**
 * The same before the limits of one subject are made one: each condition as the
 * policy states it, so one that another person's values would loosen still shows.
 */
export function readConditions(
  plan: Plan,
  sums: ReadonlyMap<string, string> = new Map(),
): PlanReading {
  if (plan.kind === "denied") return DENIED;
  if (plan.kind !== "conditional")
    return plan.readsMore === true ? UNREAD : NO_LIMIT;
  const read: PlainLimit[] = [];
  const unread: string[] = [];
  let more = plan.readsMore === true;
  for (const node of flat("and", plan.condition)) {
    if ("value" in node && node.value === true) continue;
    if ("value" in node && node.value === false) return DENIED;
    const limit = plain(node) ?? loosest(node);
    if (
      limit !== undefined &&
      (isUpper(limit) || !limit.subject.startsWith("totals."))
    )
      read.push(limit);
    else {
      more = true;
      unread.push(...names(node));
    }
  }
  const hidden = new Set(unread.map((name) => SUBJECT.exec(name)?.[1]));
  if (hidden.has(undefined)) return UNREAD;
  const pairs = [...sums].map(
    ([total, field]) => [`totals.${total}`, `fields.${field}`] as const,
  );
  for (const [total, field] of pairs) if (hidden.has(total)) hidden.add(field);
  for (const [total, field] of pairs) if (hidden.has(field)) hidden.add(total);
  return {
    allowed: true,
    limits: read.filter(({ subject }) => !hidden.has(subject)),
    more,
  };
}

const HELD = /^(?:request\.principal|P)\.attr\.([A-Za-z_]\w*)$/u;

/**
 * Whether this is a map written out that holds nothing under `name`. Reading a
 * field a map lacks fails whoever asks, whichever map it is.
 */
const holdsNo = (node: PlanExpressionOperand, name: string): boolean =>
  "value" in node
    ? typeof node.value === "object" &&
      node.value !== null &&
      !Array.isArray(node.value) &&
      !Object.hasOwn(node.value, name)
    : "operator" in node &&
      node.operator === "struct" &&
      node.operands.every((entry) => {
        if (!("operator" in entry) || entry.operator !== "set-field")
          return false;
        const [key] = entry.operands;
        return key !== undefined && "value" in key && key.value !== name;
      });

/**
 * Whether the operand is this value of the person. Where they lack it, Cerbos
 * writes it as a field read from the map of the values they do have.
 */
function isHeld(
  node: PlanExpressionOperand | undefined,
  attribute: string,
): boolean {
  if (node === undefined) return false;
  if ("name" in node) return HELD.exec(node.name)?.[1] === attribute;
  if (!("operator" in node) || node.operator !== "get-field") return false;
  const [map, field] = node.operands;
  return (
    node.operands.length === 2 &&
    map !== undefined &&
    field !== undefined &&
    "name" in field &&
    field.name === attribute &&
    holdsNo(map, attribute)
  );
}

/**
 * Whether every press must compare the subject with this value of the person.
 * Where they lack it, that comparison holds for no press.
 */
export function mustCompare(
  plan: Plan,
  { subject, op }: Pick<PlainLimit, "subject" | "op">,
  attribute: string,
): boolean {
  if (plan.kind !== "conditional") return false;
  const isIt = (node: PlanExpressionOperand | undefined) =>
    isHeld(node, attribute);
  return flat("and", plan.condition).some((node) => {
    if (!("operator" in node) || node.operands.length !== 2) return false;
    const [left, right] = node.operands;
    if (node.operator === "in")
      return op === "in" && subjectOf(left) === subject && isIt(right);
    if (!Object.hasOwn(COMPARISONS, node.operator)) return false;
    const written = COMPARISONS[node.operator as keyof typeof COMPARISONS];
    return (
      (written === op && subjectOf(left) === subject && isIt(right)) ||
      (TURNED[written] === op && subjectOf(right) === subject && isIt(left))
    );
  });
}

/** Past this many ways to a yes, a plan is not compared with another. */
const MOST_WAYS = 64;

/** Each set of conditions that is enough for a yes; undefined where too many. */
function waysOf(node: PlanExpressionOperand): string[][] | undefined {
  if ("value" in node && typeof node.value === "boolean")
    return node.value ? [[]] : [];
  if (!("operator" in node) || !["and", "or"].includes(node.operator))
    return [[JSON.stringify(node)]];
  let ways: string[][] = node.operator === "and" ? [[]] : [];
  for (const operand of node.operands) {
    const more = waysOf(operand);
    if (more === undefined) return undefined;
    ways =
      node.operator === "or"
        ? [...ways, ...more]
        : ways.flatMap((way) => more.map((each) => [...way, ...each]));
    if (ways.length > MOST_WAYS) return undefined;
  }
  return ways;
}

/**
 * Whether the plan says yes exactly where one of the others does. The conditions
 * are compared as they are written, so a doubt is a no.
 */
export function sameAsAny(plan: Plan, others: readonly Plan[]): boolean {
  const ways = (each: Plan) =>
    each.kind === "conditional"
      ? waysOf(each.condition)
      : each.kind === "allowed"
        ? [[]]
        : [];
  const written = (all: string[][]) => {
    const sets = all.map((way) => new Set(way));
    // One that needs all that another needs, and more, adds nothing.
    return new Set(
      sets
        .filter(
          (way) =>
            !sets.some(
              (less) =>
                less.size < way.size && [...less].every((at) => way.has(at)),
            ),
        )
        .map((way) => JSON.stringify([...way].sort())),
    );
  };
  const whole = ways(plan);
  const parts = others.map(ways);
  if (whole === undefined || parts.includes(undefined)) return false;
  const a = written(whole);
  const b = written(parts.flatMap((each) => each ?? []));
  return a.size === b.size && [...a].every((way) => b.has(way));
}

const sameSide = (a: PlainLimit, b: PlainLimit) =>
  a.subject === b.subject &&
  ((isUpper(a) && isUpper(b)) || (isLower(a) && isLower(b)));

/** Whether one value passes one limit, as Cerbos compares them. */
function passes(value: PlainLimit["value"], limit: PlainLimit): boolean {
  if (Array.isArray(value)) return value.every((each) => passes(each, limit));
  const { op, value: held } = limit;
  if (Array.isArray(held)) return held.includes(value);
  if (op === "==") return value === held;
  if (op === "!=") return value !== held;
  if (typeof value !== "number" || typeof held !== "number") return false;
  if (value === held) return op.endsWith("=");
  return isUpper(limit) ? value < held : value > held;
}

/** What is left of all the limits of one subject; null where no value is. */
function settledOne(own: readonly PlainLimit[]): PlainLimit[] | null {
  const listed = own.find(({ op }) => op === "==" || op === "in");
  if (listed !== undefined) {
    // The values themselves say it all, so no bound stands beside them.
    const { subject } = listed;
    const values = new Set(
      [listed.value]
        .flat()
        .filter((value) => own.every((limit) => passes(value, limit))),
    );
    const [first] = values;
    if (first === undefined) return null;
    return own.some(({ op }) => op === "==")
      ? [{ subject, op: "==", value: first }]
      : [{ subject, op: "in", value: [...values] }];
  }
  const tightest: PlainLimit[] = [];
  for (const limit of own) {
    if (limit.op === "!=") continue;
    const at = tightest.findIndex((each) => sameSide(each, limit));
    const before = tightest[at];
    if (before === undefined) tightest.push(limit);
    else if (tighter(limit, before)) tightest[at] = limit;
  }
  const not = own.filter(({ op }) => op === "!=");
  // At most 1,000 and not 1,000 is under 1,000.
  const bounds = tightest.map((limit) =>
    not.every((each) => each.value !== limit.value)
      ? limit
      : { ...limit, op: isUpper(limit) ? ("<" as const) : (">" as const) },
  );
  const most = bounds.find(isUpper);
  const least = bounds.find(isLower);
  if (
    most !== undefined &&
    least !== undefined &&
    (least.value > most.value ||
      (least.value === most.value && !(most.op === "<=" && least.op === ">=")))
  )
    return null;
  return [
    ...bounds,
    ...not.filter(({ value }) => bounds.every((each) => passes(value, each))),
  ];
}

/** Whether some value of each subject passes every one of its limits. */
export const leaveSomething = (limits: readonly PlainLimit[]): boolean =>
  settled(limits) !== null;

/** What is left of limits that must all hold; null where no value is left. */
export function settled(all: readonly PlainLimit[]): PlainLimit[] | null {
  const limits: PlainLimit[] = [];
  for (const subject of new Set(all.map((each) => each.subject))) {
    const own = settledOne(all.filter((each) => each.subject === subject));
    if (own === null) return null;
    limits.push(...own);
  }
  return limits;
}

/**
 * The reading held to the `min` and `max` of the action's own fields, which a
 * press must pass as well. A bound the policy does not state is not added: the
 * field says it already.
 */
export function withOwnBounds(
  reading: PlanReading,
  own: ReadonlyMap<string, { min?: number; max?: number }>,
): PlanReading {
  if (!reading.allowed) return reading;
  const bounds = [...own].flatMap(([subject, { min, max }]): PlainLimit[] =>
    reading.limits.some((each) => each.subject === subject)
      ? [
          ...(min === undefined
            ? []
            : [{ subject, op: ">=" as const, value: min }]),
          ...(max === undefined
            ? []
            : [{ subject, op: "<=" as const, value: max }]),
        ]
      : [],
  );
  const held = settled([...reading.limits, ...bounds]);
  if (held === null) return DENIED;
  return {
    ...reading,
    limits: held.filter(
      (limit) =>
        !bounds.includes(limit) ||
        reading.limits.some((each) => sameSide(each, limit)),
    ),
  };
}

/** The nearest number a double tells apart, above (1) or below (-1). */
export const beside = (value: number, way: 1 | -1): number =>
  value + way * Math.max(Number.EPSILON * Math.abs(value), Number.MIN_VALUE);

/** A number no limit of a real policy reaches. */
const HUGE = 1e15;

/** Values that pass every limit of their subject, as far as one can be found. */
export function passing(
  subject: string,
  kind: "number" | "bool" | "text",
  limits: readonly PlainLimit[],
): AttributeValue | undefined {
  const own = limits.filter((each) => each.subject === subject);
  const listed = own.find(({ op }) => op === "==" || op === "in")?.value;
  if (listed !== undefined) return Array.isArray(listed) ? listed[0] : listed;
  const bound = own.find(isUpper) ?? own.find(isLower);
  if (typeof bound?.value === "number")
    return bound.op.endsWith("=")
      ? bound.value
      : beside(bound.value, isUpper(bound) ? -1 : 1);
  const not = own.filter(({ op }) => op === "!=").map(({ value }) => value);
  const tries: Record<typeof kind, Scalar[]> = {
    number: [HUGE, HUGE + 1],
    bool: [true, false],
    text: ["", "-"],
  };
  return tries[kind].find((each) => !not.includes(each));
}
