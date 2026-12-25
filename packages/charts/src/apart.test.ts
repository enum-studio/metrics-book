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

it("fills a repeated total into the others' rows and adds none", () => {
  const spend = answer(
    ["order"],
    ["spend"],
    [
      ["a", "9"],
      ["b", "9"],
      ["c", "9"],
    ],
  );
  const cost = answer(["order"], ["cost"], [["b", "4"]]);
  const rows = (answers: Answer[], repeats: boolean[]) =>
    joinApart(
      answers,
      answers.map((_, at) => [at]),
      "",
      repeats,
    )?.result.records;
  expect(rows([spend, cost], [true, false])).toEqual([["b", "9", "4"]]);
  // Where every answer only repeats, their rows are all there is.
  expect(rows([spend], [true])).toHaveLength(3);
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
