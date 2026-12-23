import { describe, expect, it } from "vitest";
import {
  action,
  type CatalogAction,
  offeredAction,
} from "../access/page-catalog.js";
import { limitsAnswer } from "./action-limits-shown.js";

const DECLARED = {
  name: "refund",
  label: "Refund",
  entity: "orders.order_id",
  fields: [],
  target: { connection: "shop", operation: "refund" },
  roles: ["support"],
};
const NOTHING = { allowed: true, limits: [], more: false };

describe("an action's summary", () => {
  it("is carried to the limits answer and the offered action", () => {
    const summary = "This cannot be undone.";
    const declared = { ...DECLARED, summary };
    expect(limitsAnswer(declared, NOTHING, null, false).summary).toBe(summary);
    expect(offeredAction.strip().parse(declared).summary).toBe(summary);
  });

  it("is absent where the file has none", () => {
    expect(limitsAnswer(DECLARED, NOTHING, null, false)).not.toHaveProperty(
      "summary",
    );
    expect(offeredAction.strip().parse(DECLARED)).not.toHaveProperty("summary");
  });

  it.each(["Refunds {amount}.", "Two\nlines.", "One line.\n", "x".repeat(201)])(
    "refuses %j",
    (summary) => {
      expect(action.safeParse({ ...DECLARED, summary }).success).toBe(false);
    },
  );
});

describe("an action's done line", () => {
  it("is carried to the limits answer and the offered action", () => {
    const declared = { ...DECLARED, done: "Refund sent" };
    expect(limitsAnswer(declared, NOTHING, null, false).done).toBe(
      "Refund sent",
    );
    expect(offeredAction.strip().parse(declared).done).toBe("Refund sent");
  });

  it("is absent where the file has none", () => {
    expect(limitsAnswer(DECLARED, NOTHING, null, false)).not.toHaveProperty(
      "done",
    );
  });

  it.each(["Refunded {amount}", "Two\nlines", "Sent\n", "x".repeat(201), ""])(
    "refuses %j",
    (done) => {
      expect(action.safeParse({ ...DECLARED, done }).success).toBe(false);
    },
  );
});

describe("whose total a figure is of", () => {
  const declared: CatalogAction = {
    ...DECLARED,
    fields: [{ name: "amount", type: "number", unit: "DKK" }],
    totals: {
      mine: { sum: "amount", per: "person", within: "1d" },
      shared: { sum: "amount", per: "everyone", within: "1d" },
      my_times: { count: true, per: "person", within: "1d" },
      all_times: { count: true, per: "everyone", within: "1d" },
    },
  };
  const limits = Object.keys(declared.totals ?? {}).map((name) => ({
    subject: `totals.${name}`,
    op: "<=" as const,
    value: 100,
  }));
  const answer = (left: Record<string, number>) =>
    limitsAnswer(
      declared,
      { allowed: true, limits, more: false },
      null,
      true,
      new Map(Object.entries(left)),
    );

  it.each([
    [{ mine: 10, shared: 50, my_times: 1, all_times: 5 }, "person"],
    [{ mine: 50, shared: 10, my_times: 5, all_times: 1 }, "everyone"],
    // Others may take from the shared one first, so a tie names it.
    [{ mine: 10, shared: 10, my_times: 1, all_times: 1 }, "everyone"],
  ])("says it for what is left of %j", (left, per) => {
    const said = answer(left);
    expect(said.fields[0]?.left?.per).toBe(per);
    expect(said.presses_per).toBe(per);
  });

  it("says none where no number of presses is told", () => {
    expect(answer({ mine: 50 })).not.toHaveProperty("presses_per");
  });
});
