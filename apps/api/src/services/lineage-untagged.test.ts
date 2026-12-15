import { describe, expect, it } from "vitest";
import {
  LINEAGE_UNTAGGED,
  lineageFlags,
  lineageUntaggedRefusal,
} from "./lineage-untagged.js";

describe("lineageFlags", () => {
  it("reads each flagged tag with its code, upstream column and suggestion", () => {
    expect(
      lineageFlags("orders.customer_email", ["pii"], {
        pii: {
          code: "policy_tags.lineage_untagged",
          origin: "shop.customers.email",
          suggestion: "mb tags apply pii shop.customers.email --downstream",
        },
      }),
    ).toEqual([
      {
        column: "orders.customer_email",
        tag: "pii",
        code: "policy_tags.lineage_untagged",
        origin: "shop.customers.email",
        suggestion: "mb tags apply pii shop.customers.email --downstream",
        carried: false,
      },
    ]);
  });

  it("is carried down only where the lineage step says so", () => {
    for (const [written, carried] of [
      ["down", true],
      [undefined, false],
      [true, false],
      ["up", false],
    ] as const)
      expect(
        lineageFlags("orders.email", ["pii"], { pii: { carried: written } }),
      ).toMatchObject([{ carried }]);
    expect(lineageFlags("orders.email", ["pii"], null)).toMatchObject([
      { carried: false },
    ]);
  });

  it("reads no flag from a node without one", () => {
    expect(lineageFlags("orders.id", null, null)).toEqual([]);
    expect(lineageFlags("orders.id", undefined, undefined)).toEqual([]);
    expect(lineageFlags("orders.id", [], {})).toEqual([]);
  });

  it("fails closed on a value of any other shape", () => {
    for (const written of ["pii", { pii: true }, 7, true])
      expect(lineageFlags("orders.email", written, null)).toMatchObject([
        { tag: "unknown", code: LINEAGE_UNTAGGED },
      ]);
    expect(lineageFlags("orders.email", [3], "detail")).toMatchObject([
      { tag: "unknown", origin: "an upstream column" },
    ]);
  });
});

describe("lineageUntaggedRefusal", () => {
  it("names the code, the column, the tag, the upstream column and the fix", () => {
    const [flag] = lineageFlags("orders.customer_email", ["pii"], {
      pii: {
        origin: "shop.customers.email",
        suggestion: "mb tags apply pii shop.customers.email --downstream",
      },
    });
    if (!flag) throw new Error("no flag");
    const refusal = lineageUntaggedRefusal(flag);
    expect(refusal).toMatchObject({
      status: 403,
      code: "policy_tags.lineage_untagged",
      field: "orders.customer_email",
      value: "pii",
      suggestion: "mb tags apply pii shop.customers.email --downstream",
    });
    expect(refusal.message).toContain("shop.customers.email");
    expect(lineageUntaggedRefusal(flag, "result_id").field).toBe("result_id");
  });
});
