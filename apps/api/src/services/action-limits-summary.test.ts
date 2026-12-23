import { describe, expect, it } from "vitest";
import { action, offeredAction } from "../access/page-catalog.js";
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
