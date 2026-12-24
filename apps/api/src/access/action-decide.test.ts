import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { assertUnitImports } from "../../test/unit-project.js";
import {
  admit,
  type Asked,
  type CountedTotals,
  type Press,
  type Sources,
  submit,
} from "./action-decide.js";
import type { AttributeValue, Authorizer, Decision } from "./authorize.js";
import type { CatalogAction } from "./page-catalog.js";
import { ServiceError } from "../services/service-error.js";

// The answers themselves are held through the route, on Postgres and Cerbos
// (services/action-answers_security_test.ts). Here is what no answer shows: which
// question said no, and that nothing is read before its turn.

const action: CatalogAction = {
  name: "refund_order",
  label: "Refund",
  entity: "orders.order_id",
  roles: ["support"],
  policy: "refund",
  decide_on: {
    fields: ["amount"],
    row: ["orders.status", "orders.currency"],
    totals: ["refunded"],
  },
  totals: { refunded: { sum: "amount", per: "person", within: "1d" } },
  fields: [
    {
      name: "amount",
      type: "number",
      min: 0,
      required: true,
      unit: { column: "currency" },
    },
    { name: "market", type: "text", within: "markets" },
    { name: "note", type: "text", min: 3 },
  ],
  target: { connection: "shop", operation: "refund" },
};
const person: Press["principal"] = {
  kind: "person",
  id: "u1",
  roles: ["support"],
  attributes: { markets: ["DK"] },
  via: "browser",
  client_id: null,
};
const yes: Decision = { allowed: true, outputs: [] };
const no: Decision = { allowed: false, outputs: [] };

type Case = {
  run?: boolean;
  query?: boolean;
  fields?: Record<string, unknown>;
  again?: true;
  row?: Record<string, AttributeValue> | null;
  counted?: CountedTotals;
  decision?: Decision;
  /** The fields its policy decides on. */
  deciding?: string[];
};
/** One press through both stages: what was read, in order, and how it ended. */
async function decide({
  run = true,
  query = true,
  fields = {},
  again,
  row = { status: "open", currency: "EUR" },
  counted = { totals: { refunded: 10 } },
  decision = yes,
  deciding = ["amount"],
}: Case) {
  const read: string[] = [];
  const reads = <T>(name: string, value: T) => {
    read.push(name);
    return Promise.resolve(value);
  };
  const authorizer: Authorizer = {
    hasAdminPermission: () => Promise.resolve(false),
    authorize: (_who, _action, resources) =>
      reads(
        "run",
        resources.map(({ kind }) => (kind === "action" ? run : query)),
      ),
    ask: () => reads("policy", decision),
  };
  const sources: Sources<Asked> = {
    datasets: () => reads("datasets", [{ name: "orders", attr: {} }]),
    typed: () =>
      reads("typed", { fields: { amount: 10, market: "DK", ...fields } }),
    ready: () => reads("ready", null),
    row: () => reads("row", row),
    email: () => reads("email", "ida@example.com"),
  };
  const made = await admit(
    {
      principal: person,
      action: {
        ...action,
        decide_on: { ...action.decide_on, fields: deciding },
      },
      type: undefined,
      ...(again && { again }),
    },
    sources,
    authorizer,
  );
  const end =
    made.refused === undefined
      ? await submit(made, () => reads("totals", counted), authorizer)
      : made;
  return { read, end };
}

const WHO = ["datasets", "run"];
const TYPED = [...WHO, "typed"];
const ROW = [...TYPED, "ready", "row"];
const POLICY = [...ROW, "totals", "email", "policy"];
it.each<[string, Case, string | null, string[]]>([
  ["role", { run: false, query: false }, "run_not_allowed", WHO],
  ["role", { query: false }, "dataset_not_queryable", WHO],
  ["field", { fields: { amuont: 1 } }, "actions.field_unknown", TYPED],
  ["field", { fields: { market: null } }, "actions.field_required", TYPED],
  [
    "field",
    { fields: { market: null }, again: true },
    "actions.field_required",
    TYPED,
  ],
  ["field", { fields: { note: "no" } }, "records.field_out_of_range", TYPED],
  [
    "within",
    { fields: { market: "SE" }, row: null },
    "actions.outside_within",
    [...TYPED, "ready"],
  ],
  ["row", { row: null }, "row_not_queryable", ROW],
  ["missing_value", { row: { status: "open" } }, "unit_missing", ROW],
  [
    "missing_value",
    { row: { currency: "EUR" }, decision: no },
    "submit_not_allowed",
    POLICY,
  ],
  ["policy", { decision: no }, "submit_not_allowed", POLICY],
  // They could have typed it, and a rule may have refused the rest.
  [
    "policy",
    { decision: no, deciding: ["amount", "note"] },
    "submit_not_allowed",
    POLICY,
  ],
])("a no by %s for %j", async (by, asked, reason, read) => {
  const made = await decide(asked);
  expect(made.end).toMatchObject({ by, reason });
  expect(made.read).toEqual(read);
});

it("names what its policy was asked about only where it was asked", async () => {
  const uncounted: CountedTotals = {
    refused: new ServiceError(400, "records.field_out_of_range", "No amount."),
    reason: "records.field_out_of_range",
    by: "field",
  };
  for (const each of [{ counted: uncounted }, { row: { status: "open" } }]) {
    const { end, read } = await decide(each);
    expect(read).not.toContain("policy");
    expect(end.refused).toBeDefined();
    expect(end).not.toHaveProperty("submitted");
  }
  for (const decision of [yes, no])
    expect((await decide({ decision })).end).toMatchObject({
      submitted: { policy: "refund", totals: ["refunded"] },
    });
});

it("is a yes once every question is asked, and a send that waits is not held to a text's length", async () => {
  for (const each of [{}, { fields: { note: "no" }, again: true as const }]) {
    const { end, read } = await decide(each);
    expect(end.refused).toBeUndefined();
    expect(end).toMatchObject({ units: { amount: "EUR" } });
    expect(read).toEqual(POLICY);
  }
});

it("names the rule whose sentence it gives, and none where no rule spoke", async () => {
  const said = await decide({
    decision: {
      allowed: false,
      outputs: [1, "Over 1,000 needs a lead."],
      sources: [
        "resource.action.vrefund#counts",
        "resource.action.vrefund#small",
      ],
    },
  });
  expect(said.end).toMatchObject({
    by: "policy",
    rule: "small",
    refused: { message: "Over 1,000 needs a lead." },
  });
  expect((await decide({ decision: no })).end).not.toHaveProperty("rule");
});

it("imports no database driver, and nothing that reads the environment", () => {
  // It refuses pg, the database's own modules and every package not on its list.
  const seen = new Set<string>();
  assertUnitImports(["src/access/action-decide.ts"], seen);
  expect(seen.size).toBeGreaterThan(5);
  for (const path of seen)
    expect([
      path,
      /\bprocess\b|\/config\.js"/u.exec(readFileSync(path, "utf8")),
    ]).toEqual([path, null]);
});

it("names the ceiling, not the action's policy, where only that said no", async () => {
  const made = await decide({
    decision: { allowed: false, outputs: [], byAssistantCeiling: true },
  });
  expect(made.end).toMatchObject({
    by: "assistant",
    reason: "assistant_not_allowed",
    refused: {
      code: "actions.refused",
      message: "Assistants may not do this here.",
    },
  });
});
