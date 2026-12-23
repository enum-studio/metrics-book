import { expect, it } from "vitest";
import { recordRefusal } from "./record-refusal.js";

it("says a refused field's name in words and keeps what a program reads", () => {
  expect(() =>
    recordRefusal("refund", {
      code: "records.field_scale",
      field: "refund_amount",
      value: 1.234,
      rule: "at most 2 decimal places",
    }),
  ).toThrow(
    expect.objectContaining({
      code: "records.field_scale",
      message: "Refund amount: at most 2 decimal places",
      field: "refund_amount",
      rule: "at most 2 decimal places",
    }) as Error,
  );
});
