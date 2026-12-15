import { describe, expect, it } from "vitest";
import {
  flagShownTo,
  LINEAGE_UNTAGGED,
  lineageFlags,
  lineageUntaggedRefusal,
  nameRefusal,
} from "./lineage-untagged.js";
import type { ServiceError } from "./service-error.js";

describe("lineageFlags", () => {
  it("reads each flagged tag with its code, upstream column and suggestion", () => {
    expect(
      lineageFlags("orders.customer_email", ["pii"], {
        pii: {
          code: "policy_tags.lineage_untagged",
          origin: "shop.customers.email",
          suggestion: "mb tags apply pii shop.customers.email --downstream",
          relations: ["orders"],
        },
      }),
    ).toEqual([
      {
        column: "orders.customer_email",
        tag: "pii",
        code: "policy_tags.lineage_untagged",
        origin: "shop.customers.email",
        suggestion: "mb tags apply pii shop.customers.email --downstream",
        relations: ["orders"],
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

describe("flagShownTo", () => {
  const suggestion = "Tag it in stg_orders, payroll_snapshot.";
  const shownOf = (detail: Record<string, unknown>) => {
    const [flag] = lineageFlags("orders.email", ["pii"], {
      pii: { origin: "orders.email", ...detail },
    });
    if (!flag) throw new Error("no flag");
    return flagShownTo(flag, {
      shows: (name) => ["orders.email", "orders", "stg_orders"].includes(name),
      // The catalog holds no node for the snapshot, so it knows no such name.
      namesHidden: () => false,
    });
  };

  it("shows a suggestion only to a reader who sees every relation it lists", () => {
    expect(
      shownOf({ suggestion, relations: ["orders", "stg_orders"] }).suggestion,
    ).toBe(suggestion);
    for (const relations of [
      ["orders", "stg_orders", "snapshot.shop.payroll_snapshot"],
      undefined,
      null,
      [],
      "orders",
      { 0: "orders" },
      ["orders", 7],
    ]) {
      const shown = shownOf({ suggestion, relations });
      expect(shown.origin).toBe("orders.email");
      expect(shown.suggestion, JSON.stringify(relations)).not.toContain(
        "payroll",
      );
    }
  });

  it("shows no part of a hidden origin that the length limit cut", () => {
    const origin = `payroll_${"x".repeat(1010)}`;
    expect(
      shownOf({
        origin,
        suggestion: `mb tags apply pii ${origin} --downstream`,
        relations: ["orders"],
      }).suggestion,
    ).not.toContain("payroll");
  });

  it("keeps the standing advice of a flag that stores no suggestion", () => {
    expect(shownOf({}).suggestion).toContain("Run mb check in the project");
  });
});

describe("lineageUntaggedRefusal", () => {
  it("names the code, the column, the tag, the upstream column and the fix", () => {
    const [flag] = lineageFlags("orders.customer_email", ["pii"], {
      pii: {
        origin: "shop.customers.email",
        suggestion: "mb tags apply pii shop.customers.email --downstream",
        relations: ["orders"],
      },
    });
    if (!flag) throw new Error("no flag");
    const all = { shows: () => true, namesHidden: () => false };
    const refusal = lineageUntaggedRefusal(flag, undefined, all);
    expect(refusal).toMatchObject({
      status: 403,
      code: "policy_tags.lineage_untagged",
      field: "orders.customer_email",
      value: "pii",
      suggestion: "mb tags apply pii shop.customers.email --downstream",
    });
    expect(refusal.message).toContain("shop.customers.email");
    expect(lineageUntaggedRefusal(flag, "result_id", all).field).toBe(
      "result_id",
    );
  });

  it("names nothing until it is named for a reader, and only what they may see", async () => {
    const [flag] = lineageFlags("payroll.email", ["pii"], {
      pii: {
        origin: "shop.customers.email",
        suggestion: "mb tags apply pii payroll.email --upstream",
        relations: ["payroll"],
      },
    });
    if (!flag) throw new Error("no flag");
    const text = (error: ServiceError) =>
      JSON.stringify([
        error.message,
        error.field,
        error.rule,
        error.suggestion,
      ]);
    const thrown = lineageUntaggedRefusal(flag);
    expect(thrown).toMatchObject({ field: "aql", value: "pii" });
    expect(text(thrown)).not.toMatch(/payroll|customers/u);
    // The upstream is visible, the flagged column is not.
    const named = await nameRefusal(thrown, () =>
      Promise.resolve({
        shows: (name: string) => name === "shop.customers.email",
        namesHidden: () => false,
      }),
    );
    expect(named.message).toContain("shop.customers.email");
    expect(text(named)).not.toContain("payroll");
    // A suggestion can name the hidden column without its model.
    const [undeclared] = lineageFlags("orders.cost", ["pii"], {
      pii: {
        origin: "shop.customers.email",
        suggestion: "Declare cost under orders's columns, then run mb check.",
        relations: ["orders"],
      },
    });
    if (!undeclared) throw new Error("no flag");
    expect(
      text(
        lineageUntaggedRefusal(undeclared, "result_id", {
          shows: (name: string) => name === "shop.customers.email",
          namesHidden: () => false,
        }),
      ),
    ).not.toContain("cost");
    // The names could not be read: it stays as it was thrown.
    expect(
      await nameRefusal(thrown, () => Promise.reject(new Error("down"))),
    ).toBe(thrown);
    const other = new Error("another");
    expect(await nameRefusal(other, () => Promise.reject(other))).toBe(other);
  });
});
