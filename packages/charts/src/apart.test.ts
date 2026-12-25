import { expect, it } from "vitest";
import { joinApart, type ApartAnswer } from "./apart.js";

type Column = { name: string; isMeasure: boolean; semantic_type?: string };
type Answer = ApartAnswer<Column, string | null, { field: string }>;
const answer = (
  by: string[],
  measures: string[],
  records: (string | null)[][],
  more: Partial<Answer> = {},
): Answer => ({
  columns: [
    ...by.map((name) => ({ name, isMeasure: false })),
    ...measures.map((name) => ({ name, isMeasure: true })),
  ],
  result: { fields: [...by, ...measures], records },
  has_more: false,
  next_cursor: null,
  ...more,
});

it("puts each measure back in its place, with every row any answer holds", () => {
  const whole = joinApart(
    [
      answer(
        ["order"],
        ["spend", "ratio"],
        [
          ["a", "9", "1"],
          ["c", "9", null],
        ],
      ),
      answer(
        ["order"],
        ["cost"],
        [
          ["b", "4"],
          ["c", "5"],
          [null, "6"],
        ],
      ),
    ],
    [[0, 2], [1]],
    "explore { }",
  );
  expect(whole?.result).toStrictEqual({
    fields: ["order", "spend", "cost", "ratio"],
    records: [
      ["a", "9", null, "1"],
      ["b", null, "4", null],
      ["c", "9", "5", null],
      [null, null, "6", null],
    ],
  });
  expect(whole?.columns.map(({ name }) => name)).toEqual(whole?.result.fields);
});

it("fills a repeated total into every row of the others and adds none", () => {
  const spend = answer(
    ["order"],
    ["spend"],
    [
      ["a", "9"],
      ["b", "9"],
      ["c", "9"],
    ],
  );
  // The total alone has no row for the orders that name no order.
  const cost = answer(
    ["order"],
    ["cost"],
    [
      ["b", "4"],
      [null, "5"],
    ],
  );
  const rows = (answers: Answer[], repeats: (number[] | undefined)[]) =>
    joinApart(
      answers,
      answers.map((_, at) => [at]),
      "",
      repeats,
    )?.result.records;
  expect(rows([spend, cost], [[], undefined])).toEqual([
    ["b", "9", "4"],
    [null, "9", "5"],
  ]);
  // A total that is empty stays empty.
  expect(
    rows([answer(["order"], ["spend"], []), cost], [[], undefined]),
  ).toEqual([
    ["b", null, "4"],
    [null, null, "5"],
  ]);
});

it("fills a total by the breakdowns that split it", () => {
  const by = ["day", "order"];
  const join = (spend: [string, string, string][]) =>
    joinApart(
      [
        answer(by, ["spend"], spend),
        answer(
          by,
          ["cost"],
          [
            ["1", "a", "4"],
            ["1", null, "5"],
            ["2", "b", "6"],
            ["3", "c", "7"],
          ],
        ),
      ],
      [[0], [1]],
      "",
      [[0], undefined],
    )?.result.records;
  expect(
    join([
      ["1", "a", "9"],
      ["2", "b", "8"],
      ["2", "z", "8"],
    ]),
  ).toEqual([
    ["1", "a", "9", "4"],
    ["1", null, "9", "5"],
    ["2", "b", "8", "6"],
    // Nothing was spent on the third day.
    ["3", "c", null, "7"],
  ]);
  // Two totals for one day: the order splits it after all.
  expect(
    join([
      ["1", "a", "9"],
      ["1", "b", "8"],
    ]),
  ).toBeUndefined();
});

it("adds a row for a total no other row has the value for", () => {
  const by = ["day", "order"];
  const join = (answers: Answer[], places: number[][], repeats: number[][]) =>
    joinApart(answers, places, "", [
      ...answers.slice(repeats.length).map(() => undefined),
      ...repeats,
    ])?.result.records;
  // What the engine answers in one query on 4 November: 8 of spend, no order.
  const lists = answer(
    by,
    ["big_sales", "small_orders"],
    [
      ["2026-11-03", "3", "80", null],
      ["2026-11-05", "5", null, "1"],
    ],
  );
  const spend = answer(
    by,
    ["spend"],
    [
      ["2026-11-03", "3", "7"],
      ["2026-11-04", null, "8"],
    ],
  );
  expect(join([lists, spend], [[1, 2], [0]], [[0]])).toEqual([
    ["2026-11-03", "3", "7", "80", null],
    ["2026-11-04", null, "8", null, null],
    ["2026-11-05", "5", null, null, "1"],
  ]);
  // A total nothing splits is in that row too, whichever comes first.
  const budget = answer(by, ["budget"], [["2026-11-03", "3", "50"]]);
  expect(
    join([lists, budget, spend], [[2, 3], [0], [1]], [[], [0]])?.[1],
  ).toEqual(["2026-11-04", null, "50", "8", null, null]);
  // It brings no row itself, as its CROSS JOIN with no rows answers none.
  const none = answer(by, ["big_sales", "small_orders"], []);
  expect(join([none, budget], [[1, 2], [0]], [[]])).toEqual([]);
  expect(join([none, spend], [[1, 2], [0]], [[0]])).toHaveLength(2);
});

it("takes the empty breakdown of an added row for no value of it", () => {
  const by = ["day", "shop", "order"];
  const join = (day: string | null) =>
    joinApart(
      [
        answer(by, ["cost"], []),
        answer(by, ["by_day"], [[day, null, null, "8"]]),
        // Spend that names no shop.
        answer(by, ["by_shop"], [["1", null, "a", "5"]]),
      ],
      [[0], [1], [2]],
      "",
      [undefined, [0], [1]],
    )?.result.records;
  expect(join("4")).toEqual([
    ["4", null, null, null, "8", null],
    [null, null, null, null, null, "5"],
  ]);
  // Two rows that read the same.
  expect(join(null)).toBeUndefined();
});

it("sorts added rows as the question does, and numbers as numbers", () => {
  const order = [
    { name: "size", isMeasure: false, semantic_type: "number" },
    { name: "m", isMeasure: true },
  ];
  const sorted = (aql: string) =>
    joinApart(
      [
        answer(["size"], ["m"], [["10", "1"]], { columns: order }),
        answer(["size"], ["m"], [["9", "1"]], { columns: order }),
      ],
      [[0], [1]],
      aql,
    )?.result.records.map(([size]) => size);
  expect(sorted("explore { }")).toEqual(["9", "10"]);
  expect(sorted("explore { sorts { size desc } }")).toEqual(["10", "9"]);
});

it("sorts by a measure once its rows are joined, those without it last", () => {
  const rows = joinApart(
    [
      answer(
        ["order"],
        ["cost"],
        [
          ["a", "9"],
          ["b", "10"],
          ["c", null],
        ],
      ),
      answer(["order"], ["sales"], [["d", "1"]]),
    ],
    [[0], [1]],
    "explore { sorts { cost desc } }",
  )?.result.records;
  expect(rows?.map(([order]) => order)).toEqual(["b", "a", "c", "d"]);
});

it("matches no rows it cannot be sure of", () => {
  const one = answer(["order"], ["spend"], [["a", "9"]]);
  const join = (other: Answer) => joinApart([one, other], [[0], [1]], "");
  expect(join(answer(["order"], ["cost"], [["a", "4"]]))).toBeDefined();
  for (const other of [
    answer(["order"], ["cost"], [["a", "4"]], { has_more: true }),
    answer(["order"], ["cost"], [["a", "4"]], { next_cursor: "more" }),
    // Two orders can read the same once their number is masked.
    answer(["order"], ["cost"], [["a", "4"]], {
      masked_fields: [{ field: "order" }],
    }),
    answer(
      ["order"],
      ["cost"],
      [
        ["a", "4"],
        ["a", "5"],
      ],
    ),
    answer(["shop"], ["cost"], [["a", "4"]]),
    answer(["order", "shop"], ["cost"], [["a", "b", "4"]]),
  ])
    expect(join(other)).toBeUndefined();
  // A masked measure is no key: its answer is joined and still says so.
  expect(
    join(
      answer(["order"], ["cost"], [["a", null]], {
        masked_fields: [{ field: "cost" }],
      }),
    )?.masked_fields,
  ).toEqual([{ field: "cost" }]);
});
