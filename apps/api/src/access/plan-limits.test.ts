import {
  type PlanExpressionOperand,
  PlanExpression,
  PlanExpressionValue,
  PlanExpressionVariable,
  type Value,
} from "@cerbos/core";
import { expect, it } from "vitest";
import type { Plan } from "./authorize.js";
import { beside, passing, readPlan, withOwnBounds } from "./plan-limits.js";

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
  ).toEqual(
    said(
      limit("<", 1000),
      limit("in", ["DK", "SE"], "row.country"),
      limit("==", "DK", "row.country"),
    ),
  );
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

it("keeps what is certain beside a rule about something else", () => {
  expect(
    read(call("and", most(1000), call("startsWith", country, known("D")))),
  ).toEqual({ allowed: true, limits: [limit("<=", 1000)], more: true });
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
