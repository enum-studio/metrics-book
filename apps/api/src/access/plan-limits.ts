import type { PlanExpressionOperand } from "@cerbos/core";
import type { AttributeValue, Plan } from "./authorize.js";

/** How a stated value is compared, as Cerbos compares it. */
export const LIMIT_OPS = ["<", "<=", ">", ">=", "==", "!=", "in"] as const;
type Scalar = string | number | boolean;

/** One condition that must hold: a typed field or a column against a value. */
export type PlainLimit = {
  /** `fields.<name>` or `row.<column>`. */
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
  /^(?:request\.resource|R)\.attr\.((?:fields|row)\.[A-Za-z_]\w*)$/u;
/** The person is known, so what is left of them says nothing of a subject. */
const PERSON = /^(?:request\.principal|P)\./u;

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

const isUpper = ({ op }: PlainLimit) => op === "<" || op === "<=";
const isLower = ({ op }: PlainLimit) => op === ">" || op === ">=";

/** Whether bound a lets through less than b, both of one direction. */
function tighter(a: PlainLimit, b: PlainLimit): boolean {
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
 */
export function readPlan(plan: Plan): PlanReading {
  if (plan.kind === "denied") return DENIED;
  if (plan.kind !== "conditional") return NO_LIMIT;
  const read: PlainLimit[] = [];
  const unread: string[] = [];
  let more = false;
  for (const node of flat("and", plan.condition)) {
    if ("value" in node && node.value === true) continue;
    if ("value" in node && node.value === false) return DENIED;
    const limit = plain(node) ?? loosest(node);
    if (limit !== undefined) read.push(limit);
    else {
      more = true;
      unread.push(...names(node));
    }
  }
  const hidden = new Set<string>();
  for (const name of unread) {
    const subject = SUBJECT.exec(name)?.[1];
    if (subject !== undefined) hidden.add(subject);
    // All the fields at once, or a name of an unknown kind: it may be any.
    else if (!PERSON.test(name)) return UNREAD;
  }
  const limits = tightest(read.filter(({ subject }) => !hidden.has(subject)));
  return limits === null ? DENIED : { allowed: true, limits, more };
}

const sameSide = (a: PlainLimit, b: PlainLimit) =>
  a.subject === b.subject &&
  ((isUpper(a) && isUpper(b)) || (isLower(a) && isLower(b)));

/** Of the bounds of one subject in one direction the tightest; null where no value is left. */
function tightest(all: readonly PlainLimit[]): PlainLimit[] | null {
  const limits: PlainLimit[] = [];
  for (const limit of all) {
    const at = limits.findIndex((each) => sameSide(each, limit));
    const before = limits[at];
    if (before === undefined) limits.push(limit);
    else if (tighter(limit, before)) limits[at] = limit;
  }
  const nothingFits = limits.some((limit) => {
    if (Array.isArray(limit.value)) return limit.value.length === 0;
    const least = limits.find(
      (each) => each.subject === limit.subject && isLower(each),
    );
    if (!isUpper(limit) || least === undefined) return false;
    return (
      least.value > limit.value ||
      (least.value === limit.value && !(limit.op === "<=" && least.op === ">="))
    );
  });
  return nothingFits ? null : limits;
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
  const held = tightest([...reading.limits, ...bounds]);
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
