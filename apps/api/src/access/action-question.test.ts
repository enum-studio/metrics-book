import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  type Asker,
  doorOf,
  refusalSentence,
  submitQuestion,
} from "./action-question.js";
import { runResources, runsOf } from "./action-runs.js";
import { cerbosPrincipal, cerbosResource } from "./authorize.js";
import type { CatalogAction } from "./page-catalog.js";
import type { Principal } from "./principal.js";

const action: CatalogAction = {
  name: "refund_order",
  label: "Refund",
  entity: "orders.order_id",
  roles: ["support"],
  policy: "refund",
  decide_on: {
    fields: ["amount", "partly", "reason", "day"],
    row: ["orders.status"],
  },
  fields: [
    { name: "amount", type: "number" },
    { name: "partly", type: "bool" },
    { name: "reason", type: "choice", options: ["late"] },
    { name: "day", type: "date" },
    { name: "note", type: "text" },
  ],
  target: { connection: "shop", operation: "refund" },
};
const person: Pick<Principal, "id" | "kind" | "roles" | "attributes"> = {
  id: "u1",
  kind: "person",
  roles: ["support"],
  attributes: { markets: ["DK"] },
};
const asker: Asker = {
  email: "ida@example.com",
  via: "browser",
  asked_via: "browser",
};
const ask = (
  typed: Record<string, unknown>,
  who = person,
  by = asker,
  of = action,
) =>
  submitQuestion(of, "refund", of.does ?? "update", who, by, typed, {
    status: "open",
  });

it("asks the action's own policy, with the values it decides on alone", () => {
  expect(
    ask({
      amount: 800,
      partly: false,
      reason: "late",
      day: "2026-12-23",
      note: "said on the phone",
    }),
  ).toEqual({
    action: "submit",
    principal: {
      id: "u1",
      roles: ["support"],
      attr: {
        markets: ["DK"],
        principal_kind: "person",
        email: "ida@example.com",
        via: "browser",
        asked_via: "browser",
      },
    },
    resource: {
      kind: "action",
      id: "refund_order",
      policyVersion: "refund",
      attr: {
        name: "refund_order",
        roles: ["support"],
        target_kind: "connection",
        does: "update",
        entity: "orders.order_id",
        connection: "shop",
        fields: {
          amount: 800,
          partly: false,
          reason: "late",
          day: "2026-12-23",
        },
        row: { status: "open" },
      },
    },
  });
});

it("leaves out a value that was not typed or has another type", () => {
  const fields = (typed: Record<string, unknown>) =>
    ask(typed).resource.attr.fields;
  expect(fields({})).toEqual({});
  expect(fields({ amount: null, partly: "true", reason: 4, day: [] })).toEqual(
    {},
  );
  expect(fields({ amount: "a lot" })).toEqual({});
  expect(fields({ amount: "" })).toEqual({});
  // A budget is sent as exact decimal text, and is a number all the same.
  expect(fields({ amount: "1000.50" })).toEqual({ amount: 1000.5 });
});

it("lets no assigned value stand in for who asks and through which door", () => {
  const posing = {
    ...person,
    attributes: {
      markets: ["DK"],
      email: ["boss@example.com"],
      via: ["browser"],
      asked_via: ["browser"],
      principal_kind: ["person"],
    },
  };
  const by: Asker = { email: null, via: "assistant", asked_via: "assistant" };
  expect(ask({}, posing).principal.attr).toMatchObject({
    email: "ida@example.com",
    via: "browser",
  });
  // Nobody without an address of their own has one.
  expect(ask({}, posing, by).principal.attr).toEqual({
    markets: ["DK"],
    principal_kind: "person",
    via: "assistant",
    asked_via: "assistant",
  });
  expect(
    ask({}, { ...posing, kind: "service_account" }).principal.attr,
  ).not.toHaveProperty("email");
});

it("says what an action about nothing, or on a record, is", () => {
  const bare: CatalogAction = {
    name: "look",
    label: "Look",
    does: "read",
    roles: ["support"],
    fields: [],
    target: { connections: ["shop", "books"], handler: "look" },
  };
  expect(ask({}, person, asker, bare).resource.attr).toEqual({
    name: "look",
    roles: ["support"],
    target_kind: "connection",
    does: "read",
    connection: "shop",
    fields: {},
    row: { status: "open" },
  });
  expect(
    ask({}, person, asker, { ...bare, target: { records: "note" } }).resource
      .attr,
  ).not.toHaveProperty("connection");
});

it("names the door", () => {
  const door = (
    via: Principal["via"],
    client_id: string | null = null,
    kind: Principal["kind"] = "person",
  ) => doorOf({ kind, via, client_id });
  expect(door("browser")).toBe("browser");
  expect(door("mcp", "a-connector")).toBe("assistant");
  expect(door("api", "mb-cli")).toBe("cli");
  expect(door("api", "another")).toBe("api");
  expect(door("api", "mb-cli", "service_account")).toBe("api");
});

it("passes on the rules' sentences and nothing else", () => {
  const said = (...outputs: unknown[]) =>
    refusalSentence({ allowed: false, outputs });
  expect(said()).toBeNull();
  expect(said({ matched: "DK" }, 4, " ")).toBeNull();
  expect(said("Over 1,000 needs a team lead.", 1)).toBe(
    "Over 1,000 needs a team lead.",
  );
  expect(said("Only open orders.", "Only open orders.", "Up to 1,000.")).toBe(
    "Only open orders. Up to 1,000.",
  );
});

// `mb actions can` puts the same questions together in Python and is held to the
// same cases (apps/cli/tests/writes/test_actions_can.py).
const shared = JSON.parse(
  readFileSync(
    new URL("../../test/action-questions.json", import.meta.url),
    "utf8",
  ),
) as {
  name: string;
  action: CatalogAction & { policy: string };
  does: "create" | "read" | "update" | "delete";
  principal: Principal;
  asker: Asker;
  typed: Record<string, unknown>;
  row: Record<string, string>;
  totals?: Record<string, number>;
  run: unknown;
  /** The question of the permission's own policy, where it has one. */
  narrowed?: unknown;
  submit: unknown;
}[];
it.each(shared)("asks what mb actions can asks: $name", (each) => {
  expect(
    runResources(each.action).map((resource) => ({
      principal: cerbosPrincipal(each.principal),
      resource: cerbosResource(resource),
      action: runsOf(each.action)[resource.kind]?.join(),
    })),
  ).toEqual([
    each.run,
    ...(each.narrowed === undefined ? [] : [each.narrowed]),
  ]);
  expect(
    submitQuestion(
      each.action,
      each.action.policy,
      each.does,
      each.principal,
      each.asker,
      each.typed,
      each.row,
      each.totals,
    ),
  ).toEqual(each.submit);
});
