import {
  type PlanExpressionOperand,
  PlanExpression,
  PlanExpressionValue,
  PlanExpressionVariable,
  type Value,
} from "@cerbos/core";
import { expect, it } from "vitest";
import type { Plan } from "./authorize.js";
import {
  beside,
  leaveSomething,
  mustCompare,
  passing,
  readPlan,
  sameAsAny,
  withOwnBounds,
} from "./plan-limits.js";

/**
 * A condition as Cerbos sends it over HTTP. The shape is that of
 * PlanResourcesFilter.Expression.Operand in the installed @cerbos/api, and the
 * client turns it into these classes as its fromProtobuf.js does. Which of
 * these the pinned Cerbos sends for a rule is proven in
 * services/action-limits-shown_security_test.ts.
 */
type Wire =
  | { expression: { operator: string; operands: Wire[] } }
  | { value: Value }
  | { variable: string };
const received = (wire: Wire): PlanExpressionOperand =>
  "expression" in wire
    ? new PlanExpression(
        wire.expression.operator,
        wire.expression.operands.map(received),
      )
    : "value" in wire
      ? new PlanExpressionValue(wire.value)
      : new PlanExpressionVariable(wire.variable);

const call = (operator: string, ...operands: Wire[]): Wire => ({
  expression: { operator, operands },
});
const known = (value: Value): Wire => ({ value });
const amount: Wire = { variable: "request.resource.attr.fields.amount" };
const country: Wire = { variable: "request.resource.attr.row.country" };
const most = (value: number) => call("le", amount, known(value));
const danish = call("eq", country, known("DK"));
const read = (wire: Wire) => {
  const plan: Plan = { kind: "conditional", condition: received(wire) };
  return readPlan(plan);
};
const limit = (op: string, value: unknown, subject = "fields.amount") => ({
  subject,
  op,
  value,
});
const said = (...limits: unknown[]) => ({ allowed: true, limits, more: false });
const none = { allowed: true, limits: [], more: true };

it("reads plain comparisons that must all hold", () => {
  expect(read(most(1000))).toEqual(said(limit("<=", 1000)));
  expect(
    read(
      call(
        "and",
        call("lt", amount, known(1000)),
        call("and", call("in", country, known(["DK", "SE"])), danish),
        known(true),
      ),
    ),
  ).toEqual(said(limit("<", 1000), limit("==", "DK", "row.country")));
  expect(
    read(call("in", country, call("list", known("DK"), known("SE")))),
  ).toEqual(said(limit("in", ["DK", "SE"], "row.country")));
});

it.each([
  ["lt", ">"],
  ["le", ">="],
  ["gt", "<"],
  ["ge", "<="],
  ["eq", "=="],
  ["ne", "!="],
])("turns %s round where the value stands first", (operator, op) => {
  expect(read(call(operator, known(5), amount))).toEqual(said(limit(op, 5)));
});

it("states the tightest of bounds that must all hold", () => {
  const under = call("lt", amount, known(1000));
  expect(read(call("and", most(1000), most(500)))).toEqual(
    said(limit("<=", 500)),
  );
  for (const order of [
    [most(1000), under],
    [under, most(1000)],
  ])
    expect(read(call("and", ...order))).toEqual(said(limit("<", 1000)));
  expect(
    read(
      call(
        "and",
        call("ge", amount, known(1)),
        call("gt", amount, known(1)),
        most(9),
      ),
    ),
  ).toEqual(said(limit(">", 1), limit("<=", 9)));
});

const listed = (...values: number[]) => call("in", amount, known(values));
it("states only the listed values that every other limit lets through", () => {
  expect(read(call("and", most(1000), listed(50, 100)))).toEqual(
    said(limit("in", [50, 100])),
  );
  expect(
    read(
      call(
        "and",
        listed(5, 50, 100, 1000, 2000),
        call("lt", amount, known(1000)),
        call("gt", amount, known(5)),
        call("ne", amount, known(50)),
      ),
    ),
  ).toEqual(said(limit("in", [100])));
  expect(
    read(call("and", listed(50, 100), call("eq", amount, known(50)))),
  ).toEqual(said(limit("==", 50)));
  for (const rest of [
    listed(2000, 3000),
    call("eq", amount, known(2000)),
    call("and", listed(1, 2), listed(3)),
    call("and", call("eq", amount, known(1)), call("eq", amount, known(2))),
  ])
    expect(read(call("and", most(1000), rest))).toMatchObject({
      allowed: false,
      limits: [],
    });
});

it("states no bound at a value that is ruled out", () => {
  const not = (value: number) => call("ne", amount, known(value));
  expect(read(call("and", most(1000), not(1000)))).toEqual(
    said(limit("<", 1000)),
  );
  expect(read(call("and", most(1000), not(7), not(2000)))).toEqual(
    said(limit("<=", 1000), limit("!=", 7)),
  );
});

it("states the loosest of an `or` of upper bounds on one field alone", () => {
  const under = call("lt", amount, known(1000));
  expect(read(call("or", most(200), most(1000), most(500)))).toEqual(
    said(limit("<=", 1000)),
  );
  expect(read(call("or", under, most(1000)))).toEqual(said(limit("<=", 1000)));
  expect(read(call("or", most(200), call("or", under, most(3))))).toEqual(
    said(limit("<", 1000)),
  );
});

it.each<[string, Wire]>([
  ["an or with a column", call("or", most(200), danish)],
  [
    "an or of rules with a column each",
    call("or", call("and", danish, most(1000)), most(200)),
  ],
  ["bounds both ways", call("or", most(5), call("ge", amount, known(9)))],
  ["a not", call("not", call("gt", amount, known(200)))],
  ["a function", call("le", call("abs", amount), known(200))],
  ["a sum", call("lt", call("add", amount, known(1)), known(200))],
  [
    "two open values",
    call("le", amount, { variable: "request.resource.attr.row.total" }),
  ],
  [
    "a value of the person that is not there",
    call("le", amount, { variable: "request.principal.attr.refund_limit" }),
  ],
  [
    "a choice by what a write to a record does",
    call(
      "or",
      call(
        "and",
        call("eq", { variable: "request.resource.attr.does" }, known("update")),
        most(200),
      ),
      most(1000),
    ),
  ],
  [
    "all the fields",
    call("size", { variable: "request.resource.attr.fields" }),
  ],
  [
    "an index",
    call(
      "le",
      call(
        "index",
        { variable: "request.resource.attr.fields" },
        known("amount"),
      ),
      known(200),
    ),
  ],
  [
    "a deeper name",
    call("le", { variable: "R.attr.fields.amount.x" }, known(1)),
  ],
  ["a size of text", call("le", amount, known("1000"))],
  ["the field alone", amount],
])("states no number for a field that also stands in %s", (_, other) => {
  expect(read(other)).toEqual(none);
  expect(read(call("and", most(1000), other))).toMatchObject({
    more: true,
    limits: [],
  });
});

const total: Wire = { variable: "request.resource.attr.totals.refunded" };
const times: Wire = { variable: "request.resource.attr.totals.times" };
const cap = (value: number) => call("le", total, known(value));
/** `refunded` and `weekly` sum the amount, and `times` counts. */
const withTotals = (wire: Wire) =>
  readPlan(
    { kind: "conditional", condition: received(wire) },
    new Map([
      ["refunded", "amount"],
      ["weekly", "amount"],
    ]),
  );

it("reads the most of a total as that of a field", () => {
  expect(
    withTotals(call("and", most(1000), cap(5000), call("gt", known(3), times))),
  ).toEqual(
    said(
      limit("<=", 1000),
      limit("<=", 5000, "totals.refunded"),
      limit("<", 3, "totals.times"),
    ),
  );
  expect(withTotals(call("or", cap(200), cap(5000)))).toEqual(
    said(limit("<=", 5000, "totals.refunded")),
  );
});

it.each<[string, Wire]>([
  ["an or with a column", call("or", cap(5000), danish)],
  ["an or with the field", call("or", cap(5000), most(10))],
  ["a not", call("not", call("gt", total, known(5000)))],
  ["a least", call("ge", total, known(5))],
  ["a fixed value", call("eq", total, known(5))],
])("states no number for a total in %s, nor for its field", (_, other) => {
  // Neither its own plain bound nor another total of the field helps.
  const weekly = call(
    "le",
    { variable: "request.resource.attr.totals.weekly" },
    known(9),
  );
  expect(
    withTotals(
      call(
        "and",
        most(1000),
        cap(9000),
        weekly,
        other,
        call("le", times, known(2)),
      ),
    ),
  ).toEqual({
    allowed: true,
    limits: [limit("<=", 2, "totals.times")],
    more: true,
  });
});

it("states no number for a total whose field is not read", () => {
  const odd = call("le", call("abs", amount), known(200));
  expect(withTotals(call("and", cap(5000), odd))).toEqual(none);
});

it("says whether any value passes several limits", () => {
  const under = { subject: "fields.amount", op: "<" as const, value: 5 };
  expect(leaveSomething([under, { ...under, op: ">=", value: 4 }])).toBe(true);
  expect(leaveSomething([under, { ...under, op: ">=", value: 5 }])).toBe(false);
});

it("keeps what is certain beside a rule about something else", () => {
  expect(
    read(call("and", most(1000), call("startsWith", country, known("D")))),
  ).toEqual({ allowed: true, limits: [limit("<=", 1000)], more: true });
});

it.each<[string, Wire]>([
  [
    "a value the person lacks",
    call("in", country, { variable: "request.principal.attr.markets" }),
  ],
  [
    "a value the person lacks, by its short name",
    call("eq", { variable: "P.attr.team" }, known("north")),
  ],
  [
    "what a write to a record does",
    call("eq", { variable: "request.resource.attr.does" }, known("update")),
  ],
])("states no number for anything beside a rule on %s", (_, other) => {
  for (const order of [
    [most(1000), other],
    [other, most(1000)],
  ])
    expect(read(call("and", ...order))).toEqual(none);
});

it("says that nothing passes, and never that everything does", () => {
  expect(readPlan({ kind: "denied" })).toEqual({
    allowed: false,
    limits: [],
    more: false,
  });
  expect(readPlan({ kind: "allowed" })).toEqual(said());
  for (const wire of [
    known(false),
    call("in", country, known([])),
    call("and", most(5), call("gt", amount, known(5))),
    call("and", most(5), call("ge", amount, known(6))),
  ])
    expect(read(wire)).toMatchObject({ allowed: false, limits: [] });
  expect(read(call("and", most(5), call("ge", amount, known(5))))).toEqual(
    said(limit("<=", 5), limit(">=", 5)),
  );
});

it("holds a limit to the field's own bounds", () => {
  const own = (bounds: { min?: number; max?: number }) =>
    withOwnBounds(read(most(1000)), new Map([["fields.amount", bounds]]));
  expect(own({ min: 1, max: 500 })).toEqual(said(limit("<=", 500)));
  expect(own({ min: 1, max: 5000 })).toEqual(said(limit("<=", 1000)));
  expect(own({ min: 1000 })).toEqual(said(limit("<=", 1000)));
  expect(own({ min: 1001 })).toMatchObject({ allowed: false, limits: [] });
  expect(
    withOwnBounds(read(danish), new Map([["fields.amount", { max: 5 }]])),
  ).toEqual(said(limit("==", "DK", "row.country")));
  const to500 = (wire: Wire) =>
    withOwnBounds(read(wire), new Map([["fields.amount", { max: 500 }]]));
  expect(to500(listed(100, 1000))).toEqual(said(limit("in", [100])));
  expect(to500(call("eq", amount, known(1000)))).toMatchObject({
    allowed: false,
    limits: [],
  });
});

it("finds a value that passes, and the next number past one", () => {
  for (const value of [1000, 0, -5, 4999.99, 9007199254740991]) {
    expect(beside(value, 1)).toBeGreaterThan(value);
    expect(beside(value, -1)).toBeLessThan(value);
  }
  const under = read(call("lt", amount, known(1000))).limits;
  expect(passing("fields.amount", "number", under)).toBeLessThan(1000);
  expect(passing("fields.amount", "number", read(most(9)).limits)).toBe(9);
  expect(passing("row.country", "text", read(danish).limits)).toBe("DK");
  expect(
    passing("row.country", "text", read(call("ne", country, known(""))).limits),
  ).toBe("-");
});

const planOf = (wire: Wire): Plan => ({
  kind: "conditional",
  condition: received(wire),
});
const ownLimit = call("le", amount, {
  variable: "request.principal.attr.refund_limit",
});

it("says that more rules apply where the policy reads more than the question", () => {
  expect(readPlan({ kind: "allowed", readsMore: true })).toEqual(none);
  expect(readPlan({ kind: "denied", readsMore: true }).allowed).toBe(false);
  expect(readPlan({ ...planOf(most(1000)), readsMore: true })).toEqual({
    ...said(limit("<=", 1000)),
    more: true,
  });
});

it("finds a comparison with a value of the person that every press must meet", () => {
  const of = { subject: "fields.amount", op: "<=" } as const;
  const needs = (wire: Wire) => mustCompare(planOf(wire), of, "refund_limit");
  expect(needs(ownLimit)).toBe(true);
  expect(needs(call("and", danish, ownLimit))).toBe(true);
  expect(needs(call("ge", { variable: "P.attr.refund_limit" }, amount))).toBe(
    true,
  );
  for (const other of [
    call("or", ownLimit, most(1000)),
    call("not", ownLimit),
    call("ge", amount, { variable: "P.attr.refund_limit" }),
    call("le", amount, { variable: "P.attr.team_limit" }),
    most(1000),
  ])
    expect(needs(other)).toBe(false);
  expect(mustCompare({ kind: "allowed" }, of, "refund_limit")).toBe(false);
});

// The pinned Cerbos writes a value the person lacks as a field of the map of
// those they have; action-rights_security_test.ts holds that against Cerbos.
it("knows a value the person lacks, as a field of the values they have", () => {
  const given = (...names: string[]) =>
    call(
      "struct",
      ...names.map((name) => call("set-field", known(name), known(1))),
    );
  const lacked = (map: Wire, field = "refund_limit") =>
    mustCompare(
      planOf(call("le", amount, call("get-field", map, { variable: field }))),
      limit("<=", 0) as Parameters<typeof mustCompare>[1],
      "refund_limit",
    );
  expect(lacked(given("markets"))).toBe(true);
  expect(lacked(given())).toBe(true);
  expect(lacked(known({ team_limit: 1 }))).toBe(true);
  // A field of another name, and a map that holds it or is not the values.
  expect(lacked(given("markets"), "team_limit")).toBe(false);
  expect(lacked(given("refund_limit"))).toBe(false);
  expect(lacked(known({ refund_limit: 1 }))).toBe(false);
  expect(lacked({ variable: "request.resource.attr.row" })).toBe(false);
  // Under an `or` or a `not` a press need not compare it.
  const own = call(
    "le",
    amount,
    call("get-field", given(), { variable: "refund_limit" }),
  );
  for (const other of [call("or", own, most(1000)), call("not", own)])
    expect(
      mustCompare(
        planOf(other),
        limit("<=", 0) as Parameters<typeof mustCompare>[1],
        "refund_limit",
      ),
    ).toBe(false);
});

it("tells whether a plan is what the others give between them", () => {
  const open = call("eq", { variable: "R.attr.row.status" }, known("open"));
  const support = planOf(call("and", danish, most(200)));
  const lead = planOf(call("and", open, most(1000)));
  const both = call(
    "or",
    call("and", most(1000), open),
    call("and", danish, most(200)),
  );
  expect(sameAsAny(planOf(both), [support, lead])).toBe(true);
  // A rule that both must meet, written once.
  expect(
    sameAsAny(planOf(call("and", open, call("or", danish, most(200)))), [
      planOf(call("and", open, danish)),
      planOf(call("and", open, most(200))),
    ]),
  ).toBe(true);
  // One that has no condition takes the other in.
  expect(sameAsAny({ kind: "allowed" }, [support, { kind: "allowed" }])).toBe(
    true,
  );
  expect(sameAsAny({ kind: "denied" }, [{ kind: "denied" }])).toBe(true);
  // Less than each, more than each, and something else.
  expect(sameAsAny({ kind: "denied" }, [support, lead])).toBe(false);
  expect(sameAsAny({ kind: "allowed" }, [support, lead])).toBe(false);
  expect(sameAsAny(planOf(call("or", both, most(9000))), [support, lead])).toBe(
    false,
  );
  // Too many ways to a yes to compare.
  const many = planOf(
    call(
      "and",
      ...Array.from({ length: 7 }, (_, at) =>
        call("or", most(at), call("eq", country, known(String(at)))),
      ),
    ),
  );
  expect(sameAsAny(many, [many])).toBe(false);
});
