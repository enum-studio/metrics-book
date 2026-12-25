import { expect, it } from "vitest";
import type { Authorizer, Question } from "../access/authorize.js";
import type { CatalogAction } from "../access/page-catalog.js";
import { type ActionCase, actionCase, decideCase } from "./action-cases.js";

// Whether it answers as the route does is held on Postgres and Cerbos
// (action-answers_security_test.ts). Here is what a case turns into.

const action: CatalogAction = {
  name: "refund_order",
  label: "Refund",
  entity: "orders.order_id",
  roles: ["support"],
  policy: "refund",
  decide_on: {
    fields: ["amount"],
    row: ["orders.status", "orders.currency"],
    totals: ["refunded", "times"],
  },
  totals: {
    refunded: { sum: "amount", per: "person", within: "1d" },
    times: { count: true, per: "person", within: "1d" },
  },
  fields: [
    {
      name: "amount",
      type: "number",
      min: 0,
      required: true,
      unit: { column: "currency" },
    },
  ],
  target: { connection: "shop", operation: "refund" },
};
const made = (more: Partial<ActionCase> = {}): ActionCase => ({
  id: "1",
  action,
  person: {
    id: "ida",
    kind: "person",
    roles: ["support"],
    assigned: { markets: ["DK"] },
    email: null,
  },
  via: "browser",
  datasets: [{ name: "orders", attr: {} }],
  entity_key: "1001",
  fields: { amount: 0.2 },
  row: { status: "open", currency: " eur", country: "DK" },
  so_far: { refunded: 0.1 },
  ...more,
});

async function decide(asked: ActionCase, allowed = true) {
  const questions: Question[] = [];
  const authorizer: Authorizer = {
    hasAdminPermission: () => Promise.resolve(false),
    authorize: (_who, _what, resources) =>
      Promise.resolve(resources.map(() => true)),
    ask: (question) => {
      questions.push(question);
      return Promise.resolve({ allowed, outputs: [] });
    },
  };
  return { answer: await decideCase(asked, authorizer), questions };
}

it("asks with the test's row and totals, this press in them", async () => {
  const { answer, questions } = await decide(made());
  expect(answer).toEqual({ id: "1", allowed: true });
  expect(questions[0]?.resource.attr).toMatchObject({
    // The columns of decide_on alone, and the unit as the route reads it.
    row: { status: "open", currency: "EUR" },
    // Exact, as Postgres adds them, and one that is not named held nothing.
    totals: { refunded: 0.3, times: 1 },
  });
});

it.each([
  ["browser", "browser"],
  ["mb", "cli"],
  ["app", "api"],
] as const)("comes through %s as the door %s", async (via, door) => {
  const { questions } = await decide(made({ via }));
  expect(questions[0]?.principal.attr.via).toBe(door);
});

it("says which question refused, and with which sentence", async () => {
  expect((await decide(made(), false)).answer).toEqual({
    id: "1",
    allowed: false,
    by: "policy",
    reason: "submit_not_allowed",
    code: "actions.refused",
    message: "You may not run Refund with these values.",
  });
  expect(
    (await decide(made({ row: { currency: "EUR" } }), false)).answer,
  ).toMatchObject({ by: "missing_value" });
  expect((await decide(made({ fields: { amount: -1 } }))).answer).toMatchObject(
    { by: "field", code: "records.field_out_of_range" },
  );
});

it("asks an app's permission of a person, and never of a service account", async () => {
  const approve: CatalogAction = {
    name: "approve_order",
    label: "Approve order",
    roles: [],
    fields: [],
    target: {
      app: "purchasing",
      operation: "approve_order",
      label: "Purchasing",
      object: "purchase_order",
      permission: "edit_orders",
      roles: ["buyer"],
      sensitive: false,
      digest: "a".repeat(64),
    },
  };
  const { person } = made();
  const asked = made({
    action: approve,
    datasets: [],
    fields: {},
    row: {},
    so_far: {},
  });
  const questions: unknown[] = [];
  const holds: Authorizer = {
    hasAdminPermission: () => Promise.resolve(false),
    authorize: (_who, what, resources) => {
      questions.push([what, resources.map(({ kind, id }) => [kind, id])]);
      return Promise.resolve(resources.map(() => true));
    },
  };
  expect(await decideCase(asked, holds)).toEqual({ id: "1", allowed: true });
  expect(questions).toEqual([
    [
      { app_permission: ["hold"], action: ["submit"], dataset: ["query"] },
      [["app_permission", "purchasing.edit_orders"]],
    ],
  ]);
  const account = { ...person, kind: "service_account" as const };
  expect(await decideCase({ ...asked, person: account }, holds)).toMatchObject({
    allowed: false,
    by: "role",
    reason: "run_not_allowed",
  });
  expect(questions).toHaveLength(1);
});

it("is no answer where Cerbos gives none, and takes no key it does not know", async () => {
  const silent: Authorizer = {
    hasAdminPermission: () => Promise.resolve(false),
    authorize: () => Promise.reject(new Error("down")),
  };
  expect(await decideCase(made(), silent)).toEqual({
    id: "1",
    undecided: "run",
  });
  expect(actionCase.safeParse({ ...made(), rwo: {} }).success).toBe(false);
});
