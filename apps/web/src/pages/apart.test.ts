import { expect, it } from "vitest";
import { ApiError } from "../api/client";
import { askedApart } from "./apart";
import type { QueryAnswer } from "./page-read";

const refused = (code: string) => new ApiError(400, code, "Not together");
const FIELDS = [
  { name: "orders.id", alias: "order" },
  { name: "spend", alias: "spend" },
  { name: "cost | where(shops.shop == 'A, B')", alias: "cost" },
];
const AQL = `explore { dimensions { order: orders.id } measures { spend: spend, cost: cost | where(shops.shop == 'A, B') } filters { orders.day >= @2026-11-01 } }`;
const answer = (name: string, records: (string | null)[][]) =>
  ({
    columns: [
      { name: "order", isMeasure: false },
      { name, isMeasure: true },
    ],
    result: { fields: ["order", name], records },
    has_more: false,
    next_cursor: null,
    result_id: "result-1",
    warnings: [],
  }) as unknown as QueryAnswer;

it("asks a block's measures one by one where one query would answer them wrong", async () => {
  const asked: string[] = [];
  const whole = await askedApart(AQL, FIELDS, (aql) => {
    asked.push(aql);
    if (aql === AQL) return Promise.reject(refused("measures_not_together"));
    return Promise.resolve(
      aql.includes("{ spend: spend }")
        ? answer("spend", [["a", "9"]])
        : answer("cost", [["b", "4"]]),
    );
  });
  expect(asked.slice(1)).toEqual([
    "explore { dimensions { order: orders.id } measures { spend: spend } filters { orders.day >= @2026-11-01 } }",
    "explore { dimensions { order: orders.id } measures { cost: cost | where(shops.shop == 'A, B') } filters { orders.day >= @2026-11-01 } }",
  ]);
  expect(whole.result.records).toEqual([
    ["a", "9", null],
    ["b", null, "4"],
  ]);
  // No stored result holds the joined rows, so no link names one.
  expect(whole).toMatchObject({ result_id: null, joined: true });
});

it("leaves any other refusal, and one it cannot take apart, as it is", async () => {
  const asks = async (code: string, fields: typeof FIELDS) => {
    let asked = 0;
    await expect(
      askedApart(AQL, fields, () => {
        asked += 1;
        return Promise.reject(refused(code));
      }),
    ).rejects.toMatchObject({ kind: code });
    return asked;
  };
  expect(await asks("invalid_query", FIELDS)).toBe(1);
  expect(await asks("measures_not_together", [])).toBe(1);
});
