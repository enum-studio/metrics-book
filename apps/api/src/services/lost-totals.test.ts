import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { z } from "zod";
import { joinApart } from "@metrics-book/charts";
import { answerApart, MeasuresApart } from "./apart-answer.js";
import { lostTotals } from "./lost-totals.js";
import { measuresApart, ServiceError, type QueryAnswer } from "./query.js";
import { WorkBudget, WorkSpent } from "./shared-lists.js";

// SQL the pinned anfra compiled, which test_shared_lists_against_anfra.py holds
// it to, with whether its answer is right.
const cases = z
  .object({
    totals: z.array(
      z.object({
        why: z.string(),
        measures: z.array(z.string()),
        breakdowns: z.array(z.string()),
        together: z.boolean(),
        sql: z.string(),
      }),
    ),
  })
  .parse(
    JSON.parse(
      readFileSync(
        new URL("../../test/shared-lists-cases.json", import.meta.url),
        "utf8",
      ),
    ),
  ).totals;
const budget = () => new WorkBudget(500_000);

it.each(cases)("$why: together $together", async (each) => {
  const lost = await lostTotals(each.sql, budget());
  if (each.together) expect(lost).toBeUndefined();
  else {
    if (lost === "unread") throw new Error("This SQL can be read");
    expect(lost?.names).toHaveLength(each.measures.length);
    expect(lost?.groups.flat().sort()).toEqual(
      each.measures.map((_, at) => at),
    );
    expect(lost?.groups).toHaveLength(2);
    // A total beside others would be there in their rows alone.
    const totals = each.measures.flatMap((name, at) =>
      ["spend", "spend_in_a"].includes(name) ? [at] : [],
    );
    // A day splits the spend and an order does not.
    const splitBy = each.breakdowns.flatMap((field, at) =>
      field === "dates.day" ? [at] : [],
    );
    expect(lost?.repeats).toEqual(totals.length > 0 ? [splitBy] : []);
    if (totals.length > 0) expect(lost?.groups.at(-1)).toEqual(totals);
  }
});

const wrong = () => {
  const found = cases.find(({ together }) => !together);
  if (!found) throw new Error("No case is wrong in one query");
  return found;
};

it("says when it cannot read SQL with a full join, and stops at its budget", async () => {
  for (const sql of [
    // No row comes after a total, or no other measure brings one.
    "select 1",
    "select a.x, max(a.y), max(b.y) from a cross join (select 2 as y) b group by a.x",
    "select a.x, max(b.y) from a full join (select 1 as x, 2 as y) b on a.x = b.x group by 1",
  ])
    expect(await lostTotals(sql, budget())).toBeUndefined();
  for (const sql of [
    "select a.x, max(a.y), max(b.y) from a full join (select 1 as x, 2 as y) b on a.x = b.x group by 1",
    "select a.x, max(a.y), max(b.y) from a full join b on a.x = b.x group by a.x",
    "select a.x, a.y, b.y from a full join b on a.x = b.x",
  ])
    expect(await lostTotals(sql, budget())).toBe("unread");
  await expect(lostTotals(wrong().sql, new WorkBudget(10))).rejects.toThrow(
    WorkSpent,
  );
});

it("asks totals that different breakdowns split apart", async () => {
  // Beside spend by day, a budget was empty on a day without orders.
  expect(
    await lostTotals(
      "select coalesce(a.day, s.day, b.day), coalesce(a.id, b.id), max(g.m) as budget, max(s.m) as spend, max(a.m) as big_sales, max(b.m) as small_orders from a cross join g full join s on a.day = s.day full join b on coalesce(a.day, s.day) = b.day and a.id = b.id group by 1, 2",
      budget(),
    ),
  ).toMatchObject({ groups: [[2, 3], [0], [1]], repeats: [[], [0]] });
});

const AQL = `explore { dimensions { order: orders.id } measures { spend, small: small_orders | where(shops.shop == 'A, B'), big_sales } filters { orders.day >= @2026-11-01 } sorts { small desc, order asc } }`;
const GROUPS = [
  ["spend", "big_sales"],
  ["small: small_orders | where(shops.shop == 'A, B')"],
];

it("writes the queries to ask instead from the query itself", () => {
  const refusal = measuresApart(GROUPS, {}, AQL, "Why.", [[]]);
  expect(refusal.suggestion).toContain(
    "Take the rows from the first 1: the rest repeats a total",
  );
  const { queries } = refusal;
  // The web app's own blocks read the same groups from the refusal.
  expect(refusal.apart).toEqual([
    { places: [0, 2] },
    { places: [1], repeats: [] },
  ]);
  expect(queries.map(({ aql }) => aql.replaceAll(/\s+/g, " "))).toEqual([
    "explore { dimensions { order: orders.id } measures { spend, big_sales } filters { orders.day >= @2026-11-01 } sorts { order asc } }",
    "explore { dimensions { order: orders.id } measures { small: small_orders | where(shops.shop == 'A, B') } filters { orders.day >= @2026-11-01 } sorts { order asc } }",
  ]);
  // Measures in two blocks, a second explore, or one it does not find.
  for (const [groups, aql] of [
    [GROUPS, "explore { measures { spend } measures { big_sales } }"],
    [GROUPS, `${AQL} ${AQL}`],
    [[["spend"], ["other"]], AQL],
  ] as const)
    expect(measuresApart(groups, {}, aql).queries).toEqual([]);
});

const answered = (names: string[], records: (string | null)[][]) =>
  ({
    request_id: `request-${names.join("-")}`,
    csv_status: "pending",
    columns: ["order", ...names].map((name) => ({
      name,
      isMeasure: name !== "order",
    })),
    result: { fields: ["order", ...names], records },
    has_more: false,
    next_cursor: null,
    result_id: "result-1",
    link: "https://metrics.example.com/one-of-them",
    warnings: [{ code: "warnings_incomplete", suggestion: "Ask again." }],
  }) as unknown as QueryAnswer;

it("answers whole from the queries it asks apart", async () => {
  const asked: string[] = [];
  const counted: number[] = [];
  const answer = await answerApart(
    AQL,
    (aql) => {
      asked.push(aql);
      if (aql === AQL) return Promise.reject(measuresApart(GROUPS, {}, AQL));
      return Promise.resolve(
        aql.includes("small_orders")
          ? answered(["small"], [["b", "1"]])
          : answered(["spend", "big_sales"], [["a", "9", "100"]]),
      );
    },
    (queries) => counted.push(queries),
  );
  expect(asked).toHaveLength(3);
  expect(counted).toEqual([2]);
  expect(answer.result).toEqual({
    fields: ["order", "spend", "small", "big_sales"],
    // By the measure the question sorts by, which no query of a part does.
    records: [
      ["b", null, "1", null],
      ["a", "9", null, "100"],
    ],
  });
  expect(answer).toMatchObject({
    result_id: null,
    link: null,
    joined: true,
    total_rows: 2,
    warnings: [{ code: "warnings_incomplete" }],
  });
  expect(answer).not.toHaveProperty("csv_status");
});

it("stops at a bound, a refused part and any other refusal", async () => {
  const refusal = measuresApart(GROUPS, {}, AQL);
  const forbidden = new ServiceError(403, "forbidden", "No.");
  const whole = (aql: string) => aql === AQL;
  await expect(
    answerApart(
      AQL,
      () => Promise.reject(refusal),
      () => {
        throw forbidden;
      },
    ),
  ).rejects.toBe(forbidden);
  await expect(
    answerApart(AQL, (aql) => Promise.reject(whole(aql) ? refusal : forbidden)),
  ).rejects.toBe(forbidden);
  // Cut answers cannot be joined, so the first refusal stands.
  await expect(
    answerApart(AQL, (aql) =>
      whole(aql)
        ? Promise.reject(refusal)
        : Promise.resolve({
            ...answered(["spend", "big_sales"], []),
            has_more: true,
          }),
    ),
  ).rejects.toBeInstanceOf(MeasuresApart);
  expect(joinApart([], [], AQL)?.result.records).toEqual([]);
});
