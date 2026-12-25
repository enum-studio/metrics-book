import { expect, it } from "vitest";
import { ApiError } from "../api/client";
import { askedApart } from "./apart";
import type { Refusal } from "@metrics-book/client";
import type { QueryAnswer } from "./page-read";

const refused = (code: string, apart?: Refusal["apart"]) =>
  new ApiError(400, code, "Not together", undefined, undefined, {
    field: null,
    value: null,
    rule: null,
    suggestion: null,
    ...(apart && { apart }),
  });
/** What the api's refusal says of `AQL`: spend repeats a total. */
const APART = [{ places: [1] }, { places: [0], repeats: [] }];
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
    warnings: [{ code: "warnings_incomplete" }],
  }) as unknown as QueryAnswer;

it("asks the queries the refusal names, and joins them as the page read does", async () => {
  const asked: string[] = [];
  const whole = await askedApart(AQL, FIELDS, (aql) => {
    asked.push(aql);
    if (aql === AQL)
      return Promise.reject(refused("measures_not_together", APART));
    return Promise.resolve(
      aql.includes("{ spend: spend }")
        ? answer("spend", [["a", "9"]])
        : answer("cost", [["b", "4"]]),
    );
  });
  expect(asked.slice(1)).toEqual([
    "explore { dimensions { order: orders.id } measures { cost: cost | where(shops.shop == 'A, B') } filters { orders.day >= @2026-11-01 } }",
    "explore { dimensions { order: orders.id } measures { spend: spend } filters { orders.day >= @2026-11-01 } }",
  ]);
  // No answer warns that the breakdown does not apply, as when a table has two
  // breakdowns: a total nothing splits still adds no row, and it is there in the row it
  // was not answered for.
  expect(whole.result.records).toEqual([["b", "9", "4"]]);
  // No stored result holds the joined rows, so no link names one.
  // Both parts warn of the same, which is said once.
  expect(whole).toMatchObject({
    result_id: null,
    joined: true,
    warnings: [{ code: "warnings_incomplete" }],
  });
});

it("leaves any other refusal, and one it cannot take apart, as it is", async () => {
  const asks = async (code: string, fields: typeof FIELDS) => {
    let asked = 0;
    await expect(
      askedApart(AQL, fields, () => {
        asked += 1;
        return Promise.reject(refused(code, asked === 1 ? APART : undefined));
      }),
    ).rejects.toMatchObject({ kind: code });
    return asked;
  };
  expect(await asks("invalid_query", FIELDS)).toBe(1);
  expect(await asks("measures_not_together", [])).toBe(1);
  // The parts are refused too, and name no queries of their own.
  expect(await asks("measures_not_together", FIELDS)).toBe(2);
});
